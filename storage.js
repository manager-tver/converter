/*
  ConvertLab — Хранилище фото (Photo Vault)
  -------------------------------------------------------------------
  Полностью изолированная логика, не пересекающаяся с конвертером (app.js).
  Все файлы хранятся локально в IndexedDB браузера — без сервера, без
  учётных записей, без отправки в интернет.

  Ключевые особенности (выделение на фоне Mail / Google Drive):
  - Авто-сжатие при загрузке: фото тяжелее THRESHOLD_BYTES (5 МБ)
    перекодировываются в JPEG с пониженным качеством до TARGET_BYTES
    (~1 МБ) — при этом РАЗМЕРЫ (resolution) фото НЕ меняются, теряется
    только качество. Фото легче порога сохраняется как есть.
  - Изоляция пользователей: каждое фото привязано к локальному «имени
    пользователя» (хранится в localStorage). На разных устройствах
    у каждого браузер свой IndexedDB — пересечения нет. На общем устройстве
    разные имена видят только свои фото.
  - Persistence: фото переживают перезагрузку страницы (IndexedDB), но
    исчезают при очистке хранилища браузера — «временное» хранение.
  - Thumbnails: для списка генерируется миниатюра, полный blob скачивается.
*/

(function () {
  'use strict';

  // ---- Константы сжатия -----------------------------------------------------
  const THRESHOLD_BYTES = 5 * 1024 * 1024; // сжимать, если > 5 МБ
  const TARGET_BYTES = 1 * 1024 * 1024;   // стремимся к ~1 МБ
  const QUALITY_MIN = 0.1, QUALITY_MAX = 0.92;
  const THUMB_MAX = 240;                  // ширина миниатюры в px

  const DB_NAME = 'convertlab-storage';
  const DB_VERSION = 1;
  const STORE = 'photos';
  const USER_KEY = 'cl_storage_user';

  // ---- Утилиты -------------------------------------------------------------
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

  function getUser() {
    let u = '';
    try { u = localStorage.getItem(USER_KEY) || ''; } catch (_) {}
    return u.trim();
  }
  function setUser(name) {
    try { localStorage.setItem(USER_KEY, name.trim()); } catch (_) {}
  }

  // ---- IndexedDB -----------------------------------------------------------
  let _db = null;
  function openDB() {
    if (_db) return Promise.resolve(_db);
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => { _db = req.result; resolve(_db); };
      req.onerror = () => reject(req.error);
    });
  }
  function dbAdd(rec) {
    return openDB().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).add(rec);
      tx.oncomplete = () => resolve(rec);
      tx.onerror = () => reject(tx.error);
    }));
  }
  function dbDelete(id) {
    return openDB().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    }));
  }
  function dbClear(user) {
    return openDB().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      const req = user ? store.delete(user) : store.clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    }));
  }
  function dbList(user) {
    return openDB().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).getAll();
      req.onsuccess = () => {
        const all = req.result || [];
        // пользовательская изоляция: показываем только свои фото
        resolve(user ? all.filter((r) => r.user === user) : all);
      };
      req.onerror = () => reject(req.error);
    }));
  }

  // ---- Сжатие и миниатюры --------------------------------------------------
  function canvasToBlob(canvas, type, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Не удалось создать blob"))), type, quality);
    });
  }

  function loadImage(blob) {
    // createImageBitmap предпочтительно; с fallback на <img>
    if (window.createImageBitmap) {
      return createImageBitmap(blob).then((bmp) => {
        return { width: bmp.width, height: bmp.height, draw: (ctx) => ctx.drawImage(bmp, 0, 0), close: () => bmp.close && bmp.close() };
      }).catch(() => loadImageViaImg(blob));
    }
    return loadImageViaImg(blob);
  }
  function loadImageViaImg(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        resolve({ width: img.naturalWidth, height: img.naturalHeight, draw: (ctx) => ctx.drawImage(img, 0, 0), close: () => URL.revokeObjectURL(url) });
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Не удалось загрузить изображение")); };
      img.src = url;
    });
  }

  // Сжимаем фото до <= maxBytes, сохраняя размеры (resolution).
  // Бинарный поиск по качеству — берём максимальное качество, при котором
  // blob укладывается в лимит.
  async function compressImage(blob, maxBytes) {
    const img = await loadImage(blob);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d');
      // JPEG не поддерживает прозрачность — закрашиваем белым
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, img.width, img.height);
      img.draw(ctx);

      let lo = QUALITY_MIN, hi = QUALITY_MAX, best = null;
      // бинарный поиск: ~10 шагов хватает для точности
      for (let i = 0; i < 12 && lo <= hi; i++) {
        const q = (lo + hi) / 2;
        const out = await canvasToBlob(canvas, 'image/jpeg', q);
        if (out.size <= maxBytes) { best = out; lo = q + 0.02; }
        else { hi = q - 0.02; }
      }
      // если даже на минимальном качестве не укладывается — берём лучший
      return best || await canvasToBlob(canvas, 'image/jpeg', QUALITY_MIN);
    } finally {
      img.close && img.close();
    }
  }

  // Генерируем миниатюру (data URL) для отображения в списке.
  async function makeThumb(blob, maxW) {
    const img = await loadImage(blob);
    try {
      const scale = Math.min(1, maxW / img.width);
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      img.draw(ctx);
      return canvas.toDataURL('image/jpeg', 0.7);
    } finally {
      img.close && img.close();
    }
  }

  // ---- Управление загрузкой ------------------------------------------------
  async function handleFiles(files) {
    const user = getUser();
    if (!user) {
      toast('Сначала введите ваше имя для изоляции фото');
      $('storageUser') && $('storageUser').focus();
      return;
    }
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
        let originalSize = file.size;

        if (file.size > THRESHOLD_BYTES) {
          setProgress((done / list.length) * 100, `Сжатие ${file.name}…`);
          storedBlob = await compressImage(file, TARGET_BYTES);
          compressed = storedBlob.size < file.size;
        }

        const thumb = await makeThumb(storedBlob, THUMB_MAX);
        const rec = {
          id: 'p_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
          name: file.name.replace(/\.[^.]+$/, '') + '.jpg',
          blob: storedBlob,
          thumb: thumb,
          size: storedBlob.size,
          originalSize: originalSize,
          compressed: compressed,
          user: user,
          addedAt: Date.now()
        };
        await dbAdd(rec);
        ok++;
      } catch (e) {
        console.error('[storage] ошибка загрузки', file.name, e);
        toast(`❌ ${file.name}: не удалось загрузить`);
      }
    }
    setProgress(100, 'Готово');
    await render();
    if (ok) toast(`✅ Загрузили ${ok} фото` + (ok < list.length ? ` (${list.length - ok} провалено)` : ''));
  }

  async function downloadPhoto(rec) {
    const url = URL.createObjectURL(rec.blob);
    const a = document.createElement('a');
    a.href = url; a.download = rec.name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  async function deletePhoto(id) {
    await dbDelete(id);
    await render();
  }

  async function clearAll() {
    const user = getUser();
    if (!user) return;
    const recs = await dbList(user);
    if (!recs.length) return;
    if (!confirm(`Удалить все ${recs.length} фото? Это действие неотменяемо.`)) return;
    await dbClear(user);
    await render();
    toast('Очищено');
  }

  // ---- Отрисовка списка ----------------------------------------------------
  async function render() {
    const user = getUser();
    const wrap = $('storageList');
    const empty = $('storageEmpty');
    const count = $('storageCount');
    if (!wrap) return;

    let recs = [];
    try { recs = await dbList(user); } catch (e) { console.error('[storage]', e); }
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
      return `
        <div class="vault-item" data-id="${r.id}">
          <img class="vault-thumb" src="${r.thumb}" alt="${escapeHtml(r.name)}" loading="lazy">
          <div class="vault-meta">
            <strong title="${escapeHtml(r.name)}">${escapeHtml(r.name)}</strong>
            <span>${fmtSize(r.size)}${r.compressed ? ` <b class="vault-saved">• ${fmtSize(saved)} сэкономлено</b>` : ''}</span>
          </div>
          <div class="vault-actions">
            <button class="icon-btn vault-dl" data-id="${r.id}" title="Скачать">⬇</button>
            <button class="icon-btn vault-del" data-id="${r.id}" title="Удалить">🗑</button>
          </div>
        </div>`;
    }).join('');

    if (count) {
      const total = recs.reduce((a, r) => a + r.size, 0);
      count.textContent = `${recs.length} фото • ${fmtSize(total)}`;
    }
    updateStats(recs);

    // вешаем обработчики
    wrap.querySelectorAll('.vault-dl').forEach((b) => b.onclick = () => {
      const rec = recs.find((x) => x.id === b.dataset.id); if (rec) downloadPhoto(rec);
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

  // ---- Прогресс / toast ----------------------------------------------------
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

  // ---- Инициализация -------------------------------------------------------
  function init() {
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

    // кнопки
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
