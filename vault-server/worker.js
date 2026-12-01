/**
 * ConvertLab — Хранилище фото (Photo Vault) — backend
 * ------------------------------------------------------------------
 * Cloudflare Worker + KV. Полностью на БЕСПЛАТНОМ тарифе:
 *   - Workers Free: 100 000 запросов/день
 *   - KV Free: 100 000 чтений/день, 1000 записей/день, 1 ГБ хранения
 * Ни карты, ни подписок R2, ни платного тарифа.
 *
 * Фото хранятся 24 часа, после чего крон (раз в час) их автоматически
 * удаляет — память всегда в порядке.
 *
 * API:
 *   POST   /photos                загрузить фото (multipart: file, user, name, thumb, originalSize, compressed)
 *   GET    /photos?user=...       список фото пользователя (с миниатюрами и метаданными)
 *   GET    /photos/{id}?user=...  скачать полное фото
 *   DELETE /photos/{id}?user=...  удалить одно фото
 *   DELETE /photos?user=...       удалить все фото пользователя
 *   CRON   каждый час              авто-удаление фото, истекших через 24 часа
 *
 * Ключи в KV:
 *   meta:{user}:{id}   — метаданные JSON (с миниатюрой)
 *   blob:{user}:{id}   — полное фото (байты)
 */

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': '*',
};

const RETENTION_MS = 24 * 60 * 60 * 1000; // 24 часа
const MAX_UPLOAD = 8 * 1024 * 1024;        // 8 МБ (защита от перегруза)
const CLEANUP_CAP = 2000;                  // максимум ключей за одн. прогон крона

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS },
  });
}

function err(status, message) {
  return json({ ok: false, error: message }, status);
}

function metaKey(user, id) { return `meta:${user}:${id}`; }
function blobKey(user, id) { return `blob:${user}:${id}`; }
// id — это UUID (без двоеточий), поэтому最后一个 двоеточие в ключе — разделитель
function idFromKey(key) { return key.slice(key.lastIndexOf(':') + 1); }

// ---- Загрузка --------------------------------------------------------------
// Лёгкая загрузка: файл приходит ТЕЛом запроса (без разбора multipart,
// что забирало лимит CPU на бесплатном тарифе Workers).
// Короткие метаданные — в query-параметрах, миниатюра — в заголовке
// (заголовки вмещают до ~16 КБ, что хватает для base64-миниатюры).
async function handleUpload(request, env) {
  const url = new URL(request.url);
  const user = String(url.searchParams.get('user') || '').trim();
  const name = String(url.searchParams.get('name') || 'photo.jpg').slice(0, 200);
  const originalSize = Number(url.searchParams.get('originalSize') || 0);
  const compressed = url.searchParams.get('compressed') === '1';
  const thumb = String(request.headers.get('x-vault-thumb') || '').slice(0, 150 * 1024);

  if (!user) return err(400, 'Нужен файл и имя пользователя');
  if (user.length > 40) return err(400, 'Имя слишком длинное');

  const ctype = request.headers.get('content-type') || '';
  if (ctype && !ctype.startsWith('image/')) {
    return err(400, 'Можно загружать только изображения');
  }

  const buf = await request.arrayBuffer();
  if (!buf || buf.byteLength === 0) return err(400, 'Файл пуст');
  if (buf.byteLength > MAX_UPLOAD) {
    return err(413, 'Файл слишком большой (максимум 8 МБ после сжатия)');
  }

  const id = crypto.randomUUID();
  const now = Date.now();
  const expiresAt = now + RETENTION_MS;

  const meta = {
    id, user, name, thumb,
    size: buf.byteLength,
    originalSize: originalSize || buf.byteLength,
    compressed: Boolean(compressed),
    addedAt: now,
    expiresAt,
  };

  await env.VAULT.put(metaKey(user, id), JSON.stringify(meta));
  await env.VAULT.put(blobKey(user, id), buf);

  return json({ ok: true, id, addedAt: now, expiresAt });
}

// ---- Список ---------------------------------------------------------------
async function handleList(env, user) {
  if (!user) return err(400, 'Укажите имя пользователя');
  const now = Date.now();

  const res = await env.VAULT.list({ prefix: `meta:${user}:` });
  const photos = [];
  for (const key of res.keys) {
    const raw = await env.VAULT.get(key);
    if (!raw) continue;
    try {
      const m = JSON.parse(raw);
      // скрытые истекшие фото не показываем (крон их удалит)
      if (m && m.expiresAt && m.expiresAt > now) photos.push(m);
    } catch (_) { /* пропускаем повреждённые записи */ }
  }
  photos.sort((a, b) => b.addedAt - a.addedAt);
  return json({ ok: true, photos });
}

// ---- Скачивание ------------------------------------------------------------
async function handleDownload(env, user, id) {
  if (!user || !id) return err(400, 'Укажите имя пользователя и id');
  const mk = metaKey(user, id);
  const raw = await env.VAULT.get(mk);
  if (!raw) return err(404, 'Фото не найдено');

  let meta;
  try { meta = JSON.parse(raw); } catch (_) { return err(500, 'Ошибка данных'); }

  if (!meta.expiresAt || meta.expiresAt < Date.now()) {
    // истекло — удаляем и говорим 404
    await env.VAULT.delete(mk);
    await env.VAULT.delete(blobKey(user, id));
    return err(404, 'Фото уже истекло и было удалено');
  }

  const blob = await env.VAULT.get(blobKey(user, id));
  if (!blob) return err(404, 'Фото не найдено');

  const fname = encodeURIComponent(meta.name || 'photo.jpg');
  return new Response(blob, {
    headers: {
      'Content-Type': 'image/jpeg',
      'Content-Disposition': `attachment; filename="${fname}"`,
      ...CORS,
    },
  });
}

// ---- Удаление одного --------------------------------------------------------
async function handleDeleteOne(env, user, id) {
  if (!user || !id) return err(400, 'Укажите имя пользователя и id');
  const mk = metaKey(user, id);
  const raw = await env.VAULT.get(mk);
  if (!raw) return err(404, 'Фото не найдено');
  await env.VAULT.delete(mk);
  await env.VAULT.delete(blobKey(user, id));
  return json({ ok: true });
}

// ---- Удаление всех фото пользователя ----------------------------------------
async function handleClear(env, user) {
  if (!user) return err(400, 'Укажите имя пользователя');
  const res = await env.VAULT.list({ prefix: `meta:${user}:` });
  let removed = 0;
  for (const key of res.keys) {
    const id = idFromKey(key);
    await env.VAULT.delete(key);
    await env.VAULT.delete(blobKey(user, id));
    removed++;
  }
  return json({ ok: true, removed });
}

// ---- Крон: авто-удаление истекших (24 часа) --------------------------------
async function cleanup(env) {
  const now = Date.now();
  const seen = new Set();
  let cursor;
  let removed = 0;
  do {
    const res = await env.VAULT.list({ prefix: 'meta:', cursor });
    for (const key of res.keys) {
      if (seen.has(key)) continue;
      seen.add(key);
      if (removed >= CLEANUP_CAP) break;
      const raw = await env.VAULT.get(key);
      if (!raw) continue;
      try {
        const m = JSON.parse(raw);
        if (m && m.expiresAt && m.expiresAt <= now) {
          const id = idFromKey(key);
          await env.VAULT.delete(key);
          await env.VAULT.delete(blobKey(m.user, id));
          removed++;
        }
      } catch (_) { /* пропускаем */ }
    }
    cursor = res.cursor;
  } while (cursor && removed < CLEANUP_CAP);
  console.log(`[vault] cleanup: удалено истекших фото — ${removed}`);
}

// ---- Маршрут ---------------------------------------------------------------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const user = String(url.searchParams.get('user') || '').trim();
    const parts = url.pathname.replace(/\/+$/, '').split('/').filter(Boolean);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    try {
      // POST /photos — загрузка
      if (request.method === 'POST' && parts.length === 1 && parts[0] === 'photos') {
        return await handleUpload(request, env);
      }
      // GET /photos — список
      if (request.method === 'GET' && parts.length === 1 && parts[0] === 'photos') {
        return await handleList(env, user);
      }
      // DELETE /photos — удалить все фото пользователя
      if (request.method === 'DELETE' && parts.length === 1 && parts[0] === 'photos') {
        return await handleClear(env, user);
      }
      // GET /photos/{id} — скачивание
      if (request.method === 'GET' && parts.length === 2 && parts[0] === 'photos') {
        return await handleDownload(env, user, parts[1]);
      }
      // DELETE /photos/{id} — удалить одно фото
      if (request.method === 'DELETE' && parts.length === 2 && parts[0] === 'photos') {
        return await handleDeleteOne(env, user, parts[1]);
      }

      if (parts.length === 0) {
        return json({
          ok: true,
          service: 'ConvertLab Photo Vault',
          endpoints: ['POST /photos', 'GET /photos', 'GET /photos/{id}', 'DELETE /photos/{id}', 'DELETE /photos'],
        });
      }
      return err(404, 'Неизвестный путь');
    } catch (e) {
      console.error('[vault] ошибка:', e);
      return err(500, 'Внутренняя ошибка сервера');
    }
  },

  async scheduled(event, env) {
    try {
      await cleanup(env);
    } catch (e) {
      console.error('[vault] ошибка крона:', e);
    }
  },
};
