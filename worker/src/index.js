/**
 * tree-share —— 圣诞树「分享」后端（Cloudflare Worker + KV）
 *
 * 协议和前端 src/storage/TreeShare.js 一一对应：
 *   POST /v1 {action:'begin',  shareId, managementKey, browserId, browserKey, manifest} -> {uploadedIds}
 *   POST /v1 {action:'upload', shareId, managementKey, fileId, dataUrl}
 *   POST /v1 {action:'finish', shareId, managementKey} -> {shareId}
 *   POST /v1 {action:'read',   shareId}                -> {snapshot}
 *   GET  /f/<shareId>/<fileId>                          -> 图片字节
 *
 * 设计取舍：
 * - shareId 是客户端生成的 UUID（122 bit 随机），当作「知道链接就能看」的凭据；
 *   managementKey 只有创建者持有，用来续传和发布。
 * - 照片按 data URL 存进 KV；单个分享上限 20MB，KV 单 key 上限 25MB，够用。
 * - 全部 key 90 天过期，不做「永久托管」。
 */

const MAX_PHOTOS = 25;
const MAX_SHARE_BYTES = 20 * 1024 * 1024;
const MAX_FILE_BYTES = 1.2 * 1024 * 1024;
const TTL_SECONDS = 60 * 60 * 24 * 90;
const SHARES_PER_DAY_PER_IP = 30;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS },
  });

const fail = (message, status = 400) => json({ error: message }, status);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FILE_RE = /^[a-zA-Z0-9_-]{1,40}$/;
const DATA_URL_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;

const text = (value, max) => (typeof value === 'string' ? value.slice(0, max).trim() : '');

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function sanitizeManifest(input) {
  if (!input || typeof input !== 'object') return null;
  const photos = Array.isArray(input.photos) ? input.photos.slice(0, MAX_PHOTOS) : [];
  const files = Array.isArray(input.files) ? input.files.slice(0, MAX_PHOTOS) : [];
  const cleanPhotos = [];
  for (const photo of photos) {
    if (!photo || !FILE_RE.test(String(photo.fileId || ''))) return null;
    cleanPhotos.push({ fileId: photo.fileId });
  }
  const cleanFiles = [];
  for (const file of files) {
    if (!file || !FILE_RE.test(String(file.fileId || ''))) return null;
    cleanFiles.push({ fileId: file.fileId });
  }
  const blessing = input.blessing && typeof input.blessing === 'object'
    ? {
        to: text(input.blessing.to, 40),
        lines: (Array.isArray(input.blessing.lines) ? input.blessing.lines : [])
          .slice(0, 6)
          .map((line) => text(line, 80))
          .filter(Boolean),
        sender: text(input.blessing.sender, 16),
        fireworkText: text(input.blessing.fireworkText, 24),
      }
    : null;
  return {
    greeting: text(input.greeting, 60) || 'Merry Christmas',
    themeId: text(input.themeId, 24) || 'classicEmerald',
    blessing,
    photos: cleanPhotos,
    files: cleanFiles,
  };
}

async function handleBegin(env, body) {
  const { shareId, managementKey } = body;
  if (!UUID_RE.test(shareId || '')) return fail('分享标识无效');
  if (typeof managementKey !== 'string' || managementKey.length < 16) return fail('管理凭证无效');

  const manifest = sanitizeManifest(body.manifest);
  if (!manifest) return fail('分享内容不合法');

  const sessionKey = `s:${shareId}`;
  const existing = await env.TREE_SHARE.get(sessionKey, { type: 'json' });
  const keyHash = await sha256Hex(managementKey);

  if (existing && existing.keyHash !== keyHash) return fail('无权更新此分享', 403);
  if (existing?.published) return fail('已发布分享不能取消', 409);

  // 每日限流（按 IP 计数，KV 计数器）
  if (!existing) {
    const ip = body.ipHint || 'unknown';
    const dayKey = `q:${ip}:${new Date().toISOString().slice(0, 10)}`;
    const used = Number((await env.TREE_SHARE.get(dayKey)) || 0);
    if (used >= SHARES_PER_DAY_PER_IP) return fail('今天的分享次数用完了，请明天再试', 429);
    await env.TREE_SHARE.put(dayKey, String(used + 1), { expirationTtl: 60 * 60 * 36 });
  }

  await env.TREE_SHARE.put(
    sessionKey,
    JSON.stringify({
      keyHash,
      bytes: existing?.bytes || 0,
      published: false,
      createdAt: existing?.createdAt || Date.now(),
    }),
    { expirationTtl: TTL_SECONDS }
  );
  // 先把清单存下来，finish 时用它生成快照
  await env.TREE_SHARE.put(`m:${shareId}`, JSON.stringify(manifest), { expirationTtl: TTL_SECONDS });

  const listed = await env.TREE_SHARE.list({ prefix: `f:${shareId}:`, limit: 100 });
  const uploadedIds = listed.keys.map((k) => k.name.slice(`f:${shareId}:`.length));
  return json({ uploadedIds });
}

async function handleUpload(env, body) {
  const { shareId, managementKey, fileId } = body;
  if (!UUID_RE.test(shareId || '')) return fail('分享标识无效');
  if (!FILE_RE.test(fileId || '')) return fail('照片标识无效');

  const session = await env.TREE_SHARE.get(`s:${shareId}`, { type: 'json' });
  if (!session) return fail('上传会话已关闭', 410);
  if (session.published) return fail('已发布分享不能取消', 409);
  if (session.keyHash !== (await sha256Hex(managementKey || ''))) return fail('无权更新此分享', 403);

  const dataUrl = body.dataUrl;
  if (typeof dataUrl !== 'string' || !DATA_URL_RE.test(dataUrl)) return fail('照片格式不支持');
  const bytes = Math.floor((dataUrl.length - dataUrl.indexOf(',') - 1) * 0.75);
  if (bytes > MAX_FILE_BYTES) return fail('单张照片太大了', 413);
  if (session.bytes + bytes > MAX_SHARE_BYTES) return fail('这次分享的照片总量超限', 413);

  await env.TREE_SHARE.put(`f:${shareId}:${fileId}`, dataUrl, { expirationTtl: TTL_SECONDS });
  await env.TREE_SHARE.put(
    `s:${shareId}`,
    JSON.stringify({ ...session, bytes: session.bytes + bytes }),
    { expirationTtl: TTL_SECONDS }
  );
  return json({ ok: true });
}

async function handleFinish(env, body) {
  const { shareId, managementKey } = body;
  if (!UUID_RE.test(shareId || '')) return fail('分享标识无效');
  const session = await env.TREE_SHARE.get(`s:${shareId}`, { type: 'json' });
  if (!session) return fail('上传会话已关闭', 410);
  if (session.keyHash !== (await sha256Hex(managementKey || ''))) return fail('无权管理此分享', 403);

  const manifest = await env.TREE_SHARE.get(`m:${shareId}`, { type: 'json' });
  if (!manifest) return fail('分享内容已失效，请重新分享', 410);

  const missing = [];
  for (const file of manifest.files) {
    const exists = await env.TREE_SHARE.get(`f:${shareId}:${file.fileId}`);
    if (!exists) missing.push(file.fileId);
  }
  if (missing.length) return fail('照片尚未全部上传', 409);

  await env.TREE_SHARE.put(`s:${shareId}`, JSON.stringify({ ...session, published: true }), {
    expirationTtl: TTL_SECONDS,
  });
  return json({ shareId });
}

async function handleRead(env, body, origin) {
  const { shareId } = body;
  if (!UUID_RE.test(shareId || '')) return fail('分享链接无效，请扫描完整的二维码');
  const session = await env.TREE_SHARE.get(`s:${shareId}`, { type: 'json' });
  const manifest = await env.TREE_SHARE.get(`m:${shareId}`, { type: 'json' });
  if (!session?.published || !manifest) return fail('此分享链接已失效，请重新分享', 404);

  const snapshot = {
    shareId,
    greeting: manifest.greeting,
    themeId: manifest.themeId,
    blessing: manifest.blessing,
    photos: manifest.photos.map((photo, index) => ({
      id: `${shareId}-${index}`,
      url: `${origin}/f/${shareId}/${photo.fileId}`,
    })),
  };
  return json({ snapshot });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    // 图片直读：GET /f/<shareId>/<fileId>
    const fileMatch = url.pathname.match(/^\/f\/([0-9a-fA-F-]{36})\/([a-zA-Z0-9_-]{1,40})$/);
    if (fileMatch && request.method === 'GET') {
      const dataUrl = await env.TREE_SHARE.get(`f:${fileMatch[1]}:${fileMatch[2]}`);
      if (!dataUrl) return new Response('not found', { status: 404, headers: CORS });
      const comma = dataUrl.indexOf(',');
      const mime = dataUrl.slice(5, dataUrl.indexOf(';')) || 'image/jpeg';
      const bytes = Uint8Array.from(atob(dataUrl.slice(comma + 1)), (c) => c.charCodeAt(0));
      return new Response(bytes, {
        headers: {
          'Content-Type': mime,
          'Cache-Control': 'public, max-age=86400',
          ...CORS,
        },
      });
    }

    if (url.pathname === '/v1' && request.method === 'POST') {
      let body;
      try {
        body = await request.json();
      } catch {
        return fail('请求体不是合法 JSON');
      }
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      body.ipHint = ip;
      try {
        switch (body.action) {
          case 'begin':
            return await handleBegin(env, body);
          case 'upload':
            return await handleUpload(env, body);
          case 'finish':
            return await handleFinish(env, body);
          case 'read':
            return await handleRead(env, body, url.origin);
          default:
            return fail('未知操作', 400);
        }
      } catch (error) {
        return fail(error?.message || '服务暂时不可用，请稍后重试', 500);
      }
    }

    if (url.pathname === '/health') return json({ ok: true });
    return fail('not found', 404);
  },
};
