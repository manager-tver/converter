/*
  ConvertLab — Хранилище фото (Photo Vault)
  -------------------------------------------------------------------
  Клиентская часть. Полностью изолирована от конвертера (app.js).
  Фото обрабатываются и сжимаются в браузере, а хранятся на общем
  сервере (Cloudflare Worker + KV, бесплатно, без карты):
  - Авто-сжатие при загрузке: фото тяжелее THRESHOLD_BYTES (5 МБ)
    перекодировываются в JPEG с пониженным качеством до TARGET_BYTES
    (~1 МБ) — размеры (resolution) НЕ меняются, теряется качество.
    Меньше порога — как есть.
  - Хранение 24 часа: сервер кроном удаляет истекшие фото.
  - Изоляция: фото привязаны к «имени пользователя». При том же
    имени на телефоне и ПК видите свои фото на любом устройстве.
  - Скачивание: с телефона/ПК любое устройство при том же имени.
  - Удаление: одно фото или все свои фото одной кнопкой.
*/

(function () {
  'use strict';

  // ---- Константы сжатия -----------------------------------------------------
  const THRESHOLD_BYTES = 5 * 1024 * 1024; // сжимать, если > 5 МБ
  const TARGET_BYTES = 1 * 1024 * 1024;   // стремимся к ~1 МБ
  const QUALITY_MIN = 0.1, QUALITY_MAX = 0.92;
  const THUMB_MAX = 240;                  // ширина миниатюры в px

  // ---- Ключи localStorage ----------------------------------------------------
  const ENDPOINT_KEY = 'cl_vault_endpoint';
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

  function getEndpoint() {
    let u = '';
    try { u = localStorage.getItem(ENDPOINT_KEY) || ''; } catch (_) {}
    return u.trim().replace(/\/+$/, ''); // убираем ведущие/последние слэши
  }
  function setEndpoint(url) {
    try { localStorage.setItem(ENDPOINT_KEY, (url || '').trim()); } catch (_) {}
  }
  function getUser() {
    let u = '';
    try { u = localStorage.getItem(USER_KEY) || ''; } catch (_) {}
    return u.trim();
  }
  function setUser(name) {
    try { localStorage.setItem(USER_KEY, name.trim()); } catch (_) {}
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

  // ---- HTTP-запросы к серверу -------------------------------------------------
  async function apiList(user) {
    const ep = getEndpoint();
    const r = await fetch(ep + '/photos?user=' + encodeURIComponent(user), { method: 'GET' });
    if (!r.ok) throw new Error((await safeErr(r)) || 'Ошибка запроса');
    const j = await r.json();
    if (!j.ok) throw new Error(j.error || 'Ошибка сервера');
    return j.photos || [];
  }
  async function apiUpload(meta, file) {
    const ep = getEndpoint();
    const q = new URLSearchParams({
      user: meta.user,
      name: meta.name,
      originalSize: String(meta.originalSize || 0),
      compressed: meta.compressed ? '1' : '0',
    });
    const r = await fetch(ep + '/photos?' + q.toString(), {
      method: 'POST',
      body: file,
      headers: {
        'Content-Type': 'image/jpeg',
        'x-vault-thumb': meta.thumb || '',
      },
    });
    if (!r.ok) throw new Error((await safeErr(r)) || 'Ошибка загрузки');
    const j = await r.json();
    if (!j.ok) throw new Error(j.error || 'Ошибка сервера');
    return j;
  }
  async function apiDeleteOne(id, user) {
    const ep = getEndpoint();
    const r = await fetch(ep + '/photos/' + encodeURIComponent(id) + '?user=' + encodeURIComponent(user), { method: 'DELETE' });
    if (!r.ok) throw new Error((await safeErr(r)) || 'Ошибка удаления');
    const j = await r.json();
    if (!j.ok) throw new Error(j.error || 'Ошибка сервера');
    return j;
  }
  async function apiClear(user) {
    const ep = getEndpoint();
    const r = await fetch(ep + '/photos?user=' + encodeURIComponent(user), { method: 'DELETE' });
    if (!r.ok) throw new Error((await safeErr(r)) || 'Ошибка удаления');
    const j = await r.json();
    if (!j.ok) throw new Error(j.error || 'Ошибка сервера');
    return j;
  }
  async function apiDownload(id, user, fname) {
    const ep = getEndpoint();
    const r = await fetch(ep + '/photos/' + encodeURIComponent(id) + '?user=' + encodeURIComponent(user));
    if (!r.ok) throw new Error((await safeErr(r)) || 'Ошибка скачивания');
    const blob = await r.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = fname;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }
  async function safeErr(r) {
    try { const j = await r.json(); return j.error || ''; } catch (_) { return ''; }
  }

  // ---- Загрузка --------------------------------------------------------------
  async function handleFiles(files) {
    const user = getUser();
    if (!user) { toast('Сначала введите ваше имя'); $('storageUser') && $('storageUser').focus(); return; }
    if (!getEndpoint()) { toast('Сначала введите адрес сервера хранилища'); $('storageEndpoint') && $('storageEndpoint').focus(); return; }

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
          thumb,
          originalSize,
          compressed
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
  async function deletePhoto(id) {
    try { await apiDeleteOne(id, getUser()); await render(); toast('Фото удалено'); }
    catch (e) { toast('❌ Не удалось удалить фото'); }
  }
  async function clearAll() {
    const user = getUser();
    if (!user) return;
    if (!confirm('Удалить все ваши фото? Это действие неотменяемо.')) return;
    try {
      const j = await apiClear(user);
      toast(`Очищено: ${j.removed || 0} фото`);
      await render();
    } catch (e) { toast('❌ Не удалось очистить'); }
  }

  // ---- Отрисовка списка ---------------------------------------------------------
  async function render() {
    const user = getUser();
    const wrap = $('storageList');
    const empty = $('storageEmpty');
    const count = $('storageCount');
    if (!wrap) return;

    if (!user || !getEndpoint()) {
      wrap.innerHTML = '';
      if (empty) empty.hidden = false;
      if (count) count.textContent = '0 фото';
      updateStats([]);
      return;
    }

    let recs = [];
    try { recs = await apiList(user); }
    catch (e) { console.error('[storage]', e); toast('❌ Не удалось загрузить список фото'); }

    recs.sort((a, b) => b.addedAt - a.addedAt);

    if (!recs.length) {
      wrap.innerHTML = '';
      if (empty) empty.hidden = false;
      if (count) count.textContent = '0 фото';
      updateStats([]);
      return;
    }
    if (empty) empty.hidden = true;

    wrap.innerHTML = recs.map((r) => {
      const saved = r.compressed ? Math.max(0, r.originalSize - r.size) : 0;
      const left = Math.max(0, Math.floor((r.expiresAt - Date.now()) / 3600000));
      return `
        <div class="vault-item" data-id="${escapeHtml(r.id)}">
          <img class="vault-thumb" src="${r.thumb || ''}" alt="${escapeHtml(r.name)}" loading="lazy">
          <div class="vault-meta">
            <strong title="${escapeHtml(r.name)}">${escapeHtml(r.name)}</strong>
            <span>${fmtSize(r.size)}${r.compressed ? ` • ${fmtSize(saved)} сэкономлено` : ''}<br><span class="vault-left">⏱ осталось ${left} ч</span></span>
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
      apiDownload(b.dataset.id, getUser(), b.dataset.name || 'photo.jpg')
        .catch((e) => toast('❌ Не удалось скачать'));
    });
    wrap.querySelectorAll('.vault-del').forEach((b) => b.onclick = () => deletePhoto(b.dataset.id));
  }

  function updateStats(recs) {
    const el = $('storageStats');
    if (!el) return;
    if (!recs.length) { el.innerHTML = '<span>0 фото • 0 МБ сохранено • 0 МБ сэкономлено</span>'; return; }
    const total = recs.reduce((a, r) => a + r.size, 0);
    const saved = recs.filter((r) => r.compressed).reduce((a, r) => a + Math.max(0, r.originalSize - r.size), 0);
    el.innerHTML = `<span><b>${recs.length}</b> фото</span><span><b>${fmtSize(total)}</b> сохранено</span><span><b class="vault-saved">${fmtSize(saved)}</b> сэкономлено сжатием</span>`;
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
    // адрес сервера
    const epInput = $('storageEndpoint');
    if (epInput) {
      epInput.value = getEndpoint();
      epInput.addEventListener('change', () => {
        const v = epInput.value.trim();
        if (!v) { toast('Введите адрес сервера'); epInput.value = getEndpoint(); return; }
        if (!/^https?:\/\//i.test(v)) { toast('Адрес должен начинаться с http:// или https://'); epInput.value = getEndpoint(); return; }
        setEndpoint(v);
        render();
        toast('Адрес сервера сохранён');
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
