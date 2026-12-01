/*
  ConvertLab — Хранилище фото (Photo Vault)
  -------------------------------------------------------------------
  Клиентская часть. Полностью изолирована от конвертера (app.js).

  Хранение — на GitHub (доступно из России, бесплатно):
  - Фото сжимаются в браузере (если > 5 МБ → ~1 МБ, размеры не меняются).
  - Загружаются в GitHub-репозиторий как файлы, через GitHub API.
  - Список / скачивание / удаление — тоже через GitHub API.
  - Авто-удаление через 24 часа — через GitHub Actions (крон, см.
    .github/workflows/vault-cleanup.yml), запускается сам.
  - Изоляция: фото в подпапке по имени пользователя — видите только свои.

  Настройки (сохраняются в localStorage):
  - GitHub токен (Personal Access Token, scope: repo)
  - Репозиторий (owner/repo, где хранятся фото)
  - Имя пользователя
*/

(function () {
  'use strict';

  // ---- Константы сжатия -----------------------------------------------------
  const THRESHOLD_BYTES = 3 * 1024 * 1024; // сжимать, если > 3 МБ
  const TARGET_BYTES = 512 * 1024;         // стремимся к ~0.5 МБ (быстрая загрузка с телефона)
  const QUALITY_MIN = 0.1, QUALITY_MAX = 0.92;
  const THUMB_MAX = 240;                  // ширина миниатюры в px

  const RETENTION_MS = 24 * 60 * 60 * 1000; // 24 часа
  const VAULT_DIR = 'vault';                 // папка фото в репозитории

  // ---- Ключи localStorage ----------------------------------------------------
  const TOKEN_KEY = 'cl_vault_token';
  const REPO_KEY = 'cl_vault_repo';
  const USER_KEY = 'cl_storage_user';

  // ---- Утилиты --------------------------------------------------------------
  const $ = (id) => document.getElementById(id);
  const fmtSize = (b) => {
    if (!b) return '0 Б';
    if (b < 1024) return b + ' Б';
    if (b < 1048576) return (b / 1024).toFixed(1) + ' КБ';
    return (b / 1048576).toFixed(2) + ' МБ';
  };
  const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  function getToken() { try { return (localStorage.getItem(TOKEN_KEY) || '').trim(); } catch (_) { return ''; } }
  function setToken(t) { try { localStorage.setItem(TOKEN_KEY, (t || '').trim()); } catch (_) {} }
  function getRepo() { try { return (localStorage.getItem(REPO_KEY) || '').trim().replace(/\/+$/, ''); } catch (_) { return ''; } }
  function setRepo(r) { try { localStorage.setItem(REPO_KEY, (r || '').trim().replace(/\/+$/, '')); } catch (_) {} }
  function getUser() { try { return (localStorage.getItem(USER_KEY) || '').trim(); } catch (_) { return ''; } }
  function setUser(name) { try { localStorage.setItem(USER_KEY, name.trim()); } catch (_) {} }

  // base64 из ArrayBuffer (эффективно, по кускам)
  function arrayBufferToBase64(buf) {
    const bytes = new Uint8Array(buf);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  // ---- Сжатие и миниатюры (в браузере) -----------------------------------------
  function canvasToBlob(canvas, type, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Не удалось создать blob"))), type, quality);
    });
  }
  function loadImage(blob) {
    if (window.createImageBitmap) {
      return createImageBitmap(blob).then((bmp) => ({
        width: bmp.width, height: bmp.height,
        draw: (ctx) => ctx.drawImage(bmp, 0, 0),
        close: () => bmp.close && bmp.close()
      })).catch(() => loadImageViaImg(blob));
    }
    return loadImageViaImg(blob);
  }
  function loadImageViaImg(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => resolve({
        width: img.naturalWidth, height: img.naturalHeight,
        draw: (ctx) => ctx.drawImage(img, 0, 0),
        close: () => URL.revokeObjectURL(url)
      });
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Не удалось загрузить изображение")); };
      img.src = url;
    });
  }
  async function compressImage(blob, maxBytes) {
    const img = await loadImage(blob);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = img.width; canvas.height = img.height;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, img.width, img.height);
      img.draw(ctx);
      let lo = QUALITY_MIN, hi = QUALITY_MAX, best = null;
      for (let i = 0; i < 12 && lo <= hi; i++) {
        const q = (lo + hi) / 2;
        const out = await canvasToBlob(canvas, 'image/jpeg', q);
        if (out.size <= maxBytes) { best = out; lo = q + 0.02; }
        else { hi = q - 0.02; }
      }
      return best || await canvasToBlob(canvas, 'image/jpeg', QUALITY_MIN);
    } finally { img.close && img.close(); }
  }
  async function makeThumb(blob, maxW) {
    const img = await loadImage(blob);
    try {
      const scale = Math.min(1, maxW / img.width);
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, w, h);
      img.draw(ctx);
      return canvas.toDataURL('image/jpeg', 0.7);
    } finally { img.close && img.close(); }
  }

  // ---- GitHub API ------------------------------------------------------------
  const API = 'https://api.github.com';
  function ghHeaders() {
    return {
      'Authorization': 'token ' + getToken(),
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
  }
  async function ghGet(path) {
    // no-store: не кэшировать в браузере — иначе удалённые фото
    // сохраняются в списке (GitHub Contents API может отдавать TTL-кэш).
    const r = await fetch(API + path, { headers: ghHeaders(), cache: 'no-store' });
    if (r.status === 401) throw new Error('Неверный GitHub-токен (проверьте токен)');
    if (r.status === 404) return null; // папка не существует — пусто
    if (r.status === 403) throw new Error('Лимит API GitHub (подождите или проверьте токен)');
    if (!r.ok) throw new Error((await ghErr(r)) || 'Ошибка запроса GitHub');
    return r.json();
  }
  async function ghPut(path, body) {
    const r = await fetch(API + path, {
      method: 'PUT',
      headers: { ...ghHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (r.status === 409) throw new Error('Файл уже существует');
    if (!r.ok) throw new Error((await ghErr(r)) || 'Ошибка загрузки в GitHub');
    return r.json();
  }
  async function ghDelete(path, body) {
    const r = await fetch(API + path, {
      method: 'DELETE',
      headers: { ...ghHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error((await ghErr(r)) || 'Ошибка удаления');
    return r.json();
  }
  async function ghErr(r) {
    try { const j = await r.json(); return j.message || ''; } catch (_) { return ''; }
  }

  // Имя пользователя -> ASCII-safe папка (base64). GitHub Contents API
  // некорректен с не-ASCII путями (кириллица), поэтому храним в ASCII.
  function slugUser(user) {
    try {
      const b = btoa(unescape(encodeURIComponent(String(user || ''))));
      const s = b.replace(/[^A-Za-z0-9_-]/g, '');
      if (s.length >= 2) return s;
    } catch (_) { /* ниже падение */ }
    let h = 5381;
    for (const ch of String(user || '')) h = ((h << 5) + h + ch.charCodeAt(0)) | 0;
    return 'u' + (h >>> 0).toString(36);
  }

  // Пут в репозитории для фото: vault/{user-ascii}/{sec}_{id}.jpg
  function photoPath(user, sec, id, thumb) {
    const name = (sec + '_' + id) + (thumb ? '_thumb.jpg' : '.jpg');
    return VAULT_DIR + '/' + slugUser(user) + '/' + name;
  }

  // Собрать список файлов папки пользователя. Сначала Contents API (он
  // свежее Trees API — Trees API может отдавать закэшированное дерево,
  // и удалённые фото сохранялись в списке). Если Contents пусто/404 —
  // падаем на Trees API (для старых percent-encoded папок).
  async function listFolder(user) {
    const repo = getRepo();
    const slug = slugUser(user);
    const encoded = encodeURIComponent(user);
    const prefixes = [VAULT_DIR + '/' + slug + '/', VAULT_DIR + '/' + encoded + '/'];

    // 1) Contents API по slug-папке (свежий список) — cache-buster, чтобы
    //    обходить TTL-кэш GitHub, после которого удалённые фото исчезали.
    let files = [];
    try {
      const data = await ghGet('/repos/' + repo + '/contents/' + VAULT_DIR + '/' + slug + '?cb=' + Date.now());
      if (Array.isArray(data) && data.length) {
        files = data.filter((f) => f && f.type === 'file' && f.sha &&
          f.path && f.path.endsWith('.jpg'));
      }
    } catch (_) { files = []; }

    // 2) Если пусто — Trees API (старые percent-encoded папки)
    if (!files.length) {
      const tree = await ghGet('/repos/' + repo + '/git/trees/main?recursive=1');
      if (tree && Array.isArray(tree.tree)) {
        files = tree.tree.filter((f) => f && f.type === 'blob' && f.sha &&
          prefixes.some((p) => f.path && f.path.startsWith(p)) &&
          f.path.endsWith('.jpg'));
      }
    }
    return files;
  }

  async function apiList(user) {
    const repo = getRepo();
    if (!repo) throw new Error('Не заполнен репозиторий');
    const files = await listFolder(user);

    const now = Date.now() / 1000;
    const threshold = now - RETENTION_MS / 1000;
    // группируем: полное фото + миниатюра
    const thumbs = {};
    const photos = [];
    for (const f of files) {
      const base = f.path.split('/').pop();
      if (base.endsWith('_thumb.jpg')) {
        thumbs[base.replace(/_thumb\.jpg$/, '.jpg')] = f;
      } else {
        photos.push(f);
      }
    }
    const out = [];
    for (const f of photos) {
      const name = f.path.split('/').pop();
      const sec = parseInt(String(name).split('_')[0], 10);
      // скрываем истекшие (крон их удалит)
      if (!sec || sec < threshold) continue;
      const thumbFile = thumbs[name];
      out.push({
        id: String(name).split('_')[1].replace('.jpg', ''),
        name,
        size: f.size || 0,
        sec,
        addedAt: sec * 1000,
        expiresAt: sec * 1000 + RETENTION_MS,
        thumb: thumbFile ? thumbFile.path : '',
        path: f.path,
        sha: f.sha,
      });
    }
    out.sort((a, b) => b.addedAt - a.addedAt);
    return out;
  }

  async function apiUpload(meta, file) {
    const repo = getRepo();
    const user = meta.user;
    const sec = Math.floor(Date.now() / 1000);
    const id = Math.random().toString(36).slice(2, 8);
    const base = (meta.name || 'photo').replace(/\.[^.]+$/, '') + '.jpg';

    // миниатюра
    let thumbB64 = '';
    try { thumbB64 = arrayBufferToBase64(await (await fetch(meta.thumbDataUrl)).arrayBuffer()); }
    catch (_) { thumbB64 = ''; }

    // загружаем полное фото
    const path = photoPath(user, sec, id, false);
    await ghPut('/repos/' + repo + '/contents/' + encodeURI(path), {
      message: 'vault: add photo',
      content: arrayBufferToBase64(await file.arrayBuffer()),
      branch: 'main',
    });
    // загружаем миниатюру
    if (thumbB64) {
      const thumbPath = photoPath(user, sec, id, true);
      try {
        await ghPut('/repos/' + repo + '/contents/' + encodeURI(thumbPath), {
          message: 'vault: add thumb',
          content: thumbB64,
          branch: 'main',
        });
      } catch (_) { /* миниатюра не критична */ }
    }
    return { id, sec, name: base, size: file.size };
  }

  async function apiDownload(rec) {
    // скачиваем через raw.githubusercontent.com (CORS-friendly, без токеная)
    const raw = 'https://raw.githubusercontent.com/' + getRepo() + '/main/' + rec.path;
    const url = rec.download_url || raw;
    let r;
    try {
      r = await fetch(url);
    } catch (_) {
      // падение на Contents API с токеном
      r = await fetch(API + '/repos/' + getRepo() + '/contents/' + encodeURI(rec.path) + '?ref=main', { headers: ghHeaders() });
    }
    if (!r.ok) throw new Error((await ghErr(r)) || 'Ошибка скачивания');
    const blob = await r.blob();
    const u = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = u; a.download = rec.name || 'photo.jpg';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(u), 1500);
  }

  // Скачать все фото последовательно (браузеры блокируют скачивание одного
  // blob-URL за другим, поэтому запускаем с задержкой между фото).
  async function downloadAll(recs) {
    if (!recs || !recs.length) { toast('Нет фото для скачивания'); return; }
    const btn = $('storageDownloadAll');
    const orig = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '⏳ Скачиваю…'; }
    let ok = 0, fail = 0;
    try {
      for (let i = 0; i < recs.length; i++) {
        const r = recs[i];
        setProgress(Math.round((i / recs.length) * 100), `Скачивание ${i + 1}/${recs.length}: ${r.name}`);
        try {
          await apiDownload(r);
          ok++;
        } catch (e) {
          fail++;
        }
        // пауза — дать браузеру обработать скачивание предыдущего blob
        await new Promise((res) => setTimeout(res, 350));
      }
      setProgress(100, 'Готово');
      if (fail === 0) toast(`✅ Скачано всех ${ok} фото`);
      else toast(`✅ Скачано ${ok}, не удалось ${fail}`);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = orig || '⬇ Скачать все'; }
      setTimeout(() => setProgress(0, ''), 1500);
    }
  }

  async function apiDeleteOne(rec) {
    const repo = getRepo();
    await ghDelete('/repos/' + repo + '/contents/' + encodeURI(rec.path), {
      message: 'vault: delete photo',
      sha: rec.sha,
      branch: 'main',
    });
  }

  // Список фото пользователя через Git Trees API (работает для старых и новых папок).
  async function listFiles(user) {
    // Используем listFolder: Contents API (свежий) + падение на Trees API.
    return listFolder(user);
  }

  // Очистка: удаляем все фото с ограниченной параллельностью + повтором
  // при ошибке (лимит API / сетевые чепухи). onProgress(done, total).
  async function apiClear(user, onProgress) {
    const repo = getRepo();
    const files = await listFiles(user);
    if (!files.length) return { removed: 0 };
    const total = files.length;
    let done = 0;
    let removed = 0;

    // Запускаем в пуле из CONCURRENCY запросов.
    const CONCURRENCY = 6;
    let idx = 0;
    async function worker() {
      while (idx < files.length) {
        const i = idx++;
        const f = files[i];
        const del = () => ghDelete('/repos/' + repo + '/contents/' + encodeURI(f.path), {
          message: 'vault: clear',
          sha: f.sha,
          branch: 'main',
        });
        try {
          await del();
          removed++;
        } catch (e) {
          // один повтор при ошибке (лимит/сетевой)
          try { await del(); removed++; }
          catch (_) { /* файл провален — продолжаем */ }
        }
        done++;
        if (onProgress) onProgress(done, total);
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, total) }, () => worker()));
    return { removed };
  }

  // ---- Загрузка --------------------------------------------------------------
  async function handleFiles(files) {
    const user = getUser();
    if (!user) { toast('Сначала введите ваше имя'); $('storageUser') && $('storageUser').focus(); return; }
    if (!getToken()) { toast('Сначала введите GitHub-токен'); $('storageToken') && $('storageToken').focus(); return; }
    if (!getRepo()) { toast('Сначала введите репозиторий (owner/repo)'); $('storageRepo') && $('storageRepo').focus(); return; }

    const list = Array.from(files).filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|heic|heif|gif|bmp)$/i.test(f.name));
    if (!list.length) { toast('Выберите фото (изображения)'); return; }

    setProgress(0, 'Загрузка…');
    let done = 0, ok = 0;
    for (const file of list) {
      done++;
      setProgress((done / list.length) * 100, `Загрузка ${done}/${list.length}: ${file.name}`);
      try {
        let storedBlob = file;
        let compressed = false;
        const originalSize = file.size;

        if (file.size > THRESHOLD_BYTES) {
          setProgress((done / list.length) * 100, `Сжатие ${file.name}…`);
          storedBlob = await compressImage(file, TARGET_BYTES);
          compressed = storedBlob.size < file.size;
        }

        const thumb = await makeThumb(storedBlob, THUMB_MAX);
        const base = file.name.replace(/\.[^.]+$/, '');
        await apiUpload({
          user,
          name: base + '.jpg',
          thumbDataUrl: thumb,
          originalSize,
          compressed,
        }, storedBlob);
        ok++;
      } catch (e) {
        console.error('[storage] ошибка загрузки', file.name, e);
        toast(`❌ ${file.name}: ${e.message || 'не удалось загрузить'}`);
      }
    }
    setProgress(100, 'Готово');
    await render();
    if (ok) toast(`✅ Загрузили ${ok} фото` + (ok < list.length ? ` (${list.length - ok} провалено)` : ''));
  }

  // ---- Удаление --------------------------------------------------------------
  // Мгновенно показываем пустой список (оптимистично), чтобы удалённые
  // фото исчезли со страницы сразу — без ожидания API-кэша GitHub.
  function showEmpty() {
    const wrap = $('storageList');
    const empty = $('storageEmpty');
    const count = $('storageCount');
    const dlAll = $('storageDownloadAll');
    if (wrap) wrap.innerHTML = '';
    if (empty) empty.hidden = false;
    if (count) count.textContent = '0 фото';
    if (dlAll) dlAll.disabled = true;
    updateStats([]);
  }

  async function deletePhoto(rec) {
    try {
      await apiDeleteOne(rec);
      showEmpty();          // мгновенно убрать с экрана
      await render();       // и переспросить свежий список
      toast('Фото удалено');
    }
    catch (e) { toast('❌ Не удалось удалить фото: ' + (e.message || '')); }
  }
  async function clearAll() {
    const user = getUser();
    if (!user) return;
    if (!confirm('Удалить все ваши фото? Это действие неотменяемо.')) return;
    const clearBtn = $('storageClearAll');
    if (clearBtn) { clearBtn.disabled = true; clearBtn.textContent = '⏳ Очистка…'; }
    setProgress(5, 'Подготовка…');
    try {
      const j = await apiClear(user, (done, total) => {
        // прогресс по реально завершённым файлам: 10%..90%
        const pct = 10 + Math.round((done / Math.max(1, total)) * 80);
        setProgress(pct, `Удаление ${done}/${total}…`);
      });
      setProgress(92, 'Обновление списка…');
      toast(`Очищено: ${j.removed || 0} фото`);
      showEmpty();          // мгновенно убрать все фото с экрана
      await render();       // и переспросить свежий список (cache-buster)
      setProgress(100, 'Готово');
    } catch (e) {
      toast('❌ Не удалось очистить: ' + (e.message || ''));
    } finally {
      if (clearBtn) { clearBtn.disabled = false; clearBtn.textContent = 'Очистить всё'; }
      setTimeout(() => setProgress(0, ''), 1500);
    }
  }

  // ---- Отрисовка списка ---------------------------------------------------------
  async function render() {
    const user = getUser();
    const wrap = $('storageList');
    const empty = $('storageEmpty');
    const count = $('storageCount');
    if (!wrap) return;

    if (!user || !getToken() || !getRepo()) {
      wrap.innerHTML = '';
      if (empty) empty.hidden = false;
      if (count) count.textContent = '0 фото';
      updateStats([]);
      return;
    }

    let recs = [];
    try { recs = await apiList(user); }
    catch (e) { console.error('[storage]', e); toast('❌ ' + (e.message || 'Не удалось загрузить список фото')); }

    if (!recs.length) {
      wrap.innerHTML = '';
      if (empty) empty.hidden = false;
      if (count) count.textContent = '0 фото';
      const dlAll = $('storageDownloadAll');
      if (dlAll) dlAll.disabled = true;
      updateStats([]);
      return;
    }
    if (empty) empty.hidden = true;
    const dlAll = $('storageDownloadAll');
    if (dlAll) dlAll.disabled = false;

    wrap.innerHTML = recs.map((r) => {
      const left = Math.max(0, Math.floor((r.expiresAt - Date.now()) / 3600000));
      return `
        <div class="vault-item" data-id="${escapeHtml(r.id)}">
          <img class="vault-thumb" src="${r.thumb ? 'https://raw.githubusercontent.com/' + getRepo() + '/main/' + r.thumb : ''}" alt="${escapeHtml(r.name)}" loading="lazy">
          <div class="vault-meta">
            <strong title="${escapeHtml(r.name)}">${escapeHtml(r.name)}</strong>
            <span>${fmtSize(r.size)}<br><span class="vault-left">⏱ осталось ${left} ч</span></span>
          </div>
          <div class="vault-actions">
            <button class="icon-btn vault-dl" data-id="${escapeHtml(r.id)}" data-name="${escapeHtml(r.name)}" title="Скачать">⬇</button>
            <button class="icon-btn vault-del" data-id="${escapeHtml(r.id)}" title="Удалить">🗑</button>
          </div>
        </div>`;
    }).join('');

    if (count) {
      const total = recs.reduce((a, r) => a + r.size, 0);
      count.textContent = `${recs.length} фото • ${fmtSize(total)}`;
    }
    updateStats(recs);

    wrap.querySelectorAll('.vault-dl').forEach((b) => b.onclick = () => {
      const rec = recs.find((x) => x.id === b.dataset.id);
      if (rec) apiDownload(rec).catch((e) => toast('❌ Не удалось скачать: ' + (e.message || '')));
    });
    wrap.querySelectorAll('.vault-del').forEach((b) => b.onclick = () => {
      const rec = recs.find((x) => x.id === b.dataset.id);
      if (rec) deletePhoto(rec);
    });
  }

  function updateStats(recs) {
    const el = $('storageStats');
    if (!el) return;
    if (!recs.length) { el.innerHTML = '<span>0 фото • 0 МБ сохранено</span>'; return; }
    const total = recs.reduce((a, r) => a + r.size, 0);
    el.innerHTML = `<span><b>${recs.length}</b> фото</span><span><b>${fmtSize(total)}</b> сохранено</span><span><b>24 ч</b> срок хранения</span>`;
  }

  // ---- Прогресс / toast ---------------------------------------------------------
  function setProgress(pct, text) {
    const wrap = $('storageProgress');
    if (!wrap) return;
    wrap.hidden = false;
    $('storageProgressFill').style.width = pct + '%';
    $('storageProgressText').textContent = text || '';
  }
  let _toastTimer = null;
  function toast(msg) {
    const t = $('toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(_toastTimer);
    _toastTimer = setTimeout(() => t.classList.remove('show'), 2800);
  }

  // ---- Инициализация ----------------------------------------------------------
  function init() {
    // GitHub-токен
    const tokenInput = $('storageToken');
    if (tokenInput) {
      tokenInput.value = getToken();
      tokenInput.addEventListener('change', () => {
        const v = tokenInput.value.trim();
        if (!v) { toast('Введите токен'); tokenInput.value = getToken(); return; }
        setToken(v);
        render();
        toast('Токен сохранён');
      });
    }

    // репозиторий
    const repoInput = $('storageRepo');
    if (repoInput) {
      repoInput.value = getRepo();
      repoInput.addEventListener('change', () => {
        const v = repoInput.value.trim();
        if (!v) { toast('Введите репозиторий'); repoInput.value = getRepo(); return; }
        if (!/^[^/\s]+\/[^/\s]+$/.test(v)) { toast('Формат: owner/repo'); repoInput.value = getRepo(); return; }
        setRepo(v);
        render();
        toast('Репозиторий сохранён');
      });
    }

    // имя пользователя
    const userInput = $('storageUser');
    if (userInput) {
      userInput.value = getUser();
      userInput.addEventListener('change', () => {
        const v = userInput.value.trim();
        if (!v) { toast('Введите имя'); userInput.value = getUser(); return; }
        setUser(v);
        render();
        toast('Имя сохранено — видите только свои фото');
      });
    }

    // кнопка выбора
    const browse = $('storageBrowse');
    const input = $('storageInput');
    const drop = $('storageDrop');
    if (browse && input) browse.onclick = () => input.click();
    if (drop && input) drop.onclick = () => input.click();
    if (input) input.onchange = (e) => { if (e.target.files && e.target.files.length) handleFiles(e.target.files); e.target.value = ''; };

    // drag & drop
    if (drop) {
      ['dragover', 'dragenter'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('drag'); }));
      ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('drag'); }));
      drop.addEventListener('drop', (e) => {
        const fs = e.dataTransfer && e.dataTransfer.files;
        if (fs && fs.length) handleFiles(fs);
      });
    }

    // кнопка очистки
    const clearBtn = $('storageClearAll');
    if (clearBtn) clearBtn.onclick = clearAll;

    // кнопка скачать все
    const dlAllBtn = $('storageDownloadAll');
    if (dlAllBtn) dlAllBtn.onclick = () => {
      apiList(getUser()).then(downloadAll).catch((e) => toast('❌ ' + (e.message || 'Не удалось загрузить список')));
    };

    // перезагрузка списка при возвращении на страницу
    document.addEventListener('visibilitychange', () => { if (!document.hidden) render(); });

    render();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
