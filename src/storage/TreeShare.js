import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from '../config/supabase.js';
import { normalizeImageFile } from './PhotoStore.js';

export const MAX_SHARE_PHOTOS = 25;
const IDENTITY_KEY = 'galaxy_tree_share_identity';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const key = /^[a-f0-9]{64}$/;
const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
const secret = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const digest = async (bytes) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));

function stored(storage, name) {
  try {
    return JSON.parse(storage.getItem(name));
  } catch {
    return null;
  }
}

function save(storage, name, value) {
  try {
    storage.setItem(name, JSON.stringify(value));
  } catch {
    throw new Error('浏览器无法保存分享凭证，请允许使用本地存储后重试');
  }
}

export function treeShareIdentity(storage = localStorage) {
  const value = stored(storage, IDENTITY_KEY);
  return uuid.test(value?.browserId) && key.test(value?.browserKey) ? value : null;
}

export async function requestTreeShare(input) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  try {
    const response = await fetch(SUPABASE_URL + '/functions/v1/tree-share', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: SUPABASE_PUBLISHABLE_KEY },
      body: JSON.stringify({ protocolVersion: 1, ...input }),
      signal: controller.signal,
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || '分享服务暂时不可用，请稍后重试');
    return result;
  } catch (error) {
    if (controller.signal.aborted) throw new Error('分享请求超时，请重试');
    if (error instanceof TypeError) throw new Error('无法连接分享服务，请检查网络后重试');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function treeShareUrl(shareId, address = location.href) {
  const url = new URL(address);
  url.search = '';
  url.hash = '';
  if (shareId) url.searchParams.set('s', shareId);
  return url.href;
}

export async function readTreeShare(shareId, { request = requestTreeShare } = {}) {
  if (!uuid.test(shareId)) throw new Error('分享链接无效，请扫描完整的二维码');
  // iOS 上页面切到后台、或弱网时 fetch 会被系统直接中断（Safari 报 "Fetch is aborted"），
  // 用户看到的就是一片黑 + 一句英文。这里对「网络类」失败自动重试一次再判定失败。
  let snapshot;
  for (let attempt = 0; ; attempt += 1) {
    try {
      ({ snapshot } = await request({ action: 'read', shareId }));
      break;
    } catch (error) {
      const transient =
        error?.name === 'AbortError' ||
        error instanceof TypeError ||
        /abort|network|timeout|超时|无法连接|暂时无法/i.test(error?.message || '');
      if (attempt >= 1 || !transient) throw error;
      await new Promise((resolve) => setTimeout(resolve, 600));
    }
  }
  if (!Array.isArray(snapshot?.photos) || snapshot.photos.some((photo) => !photo.url)) {
    throw new Error('这份分享的照片暂时无法读取');
  }
  return snapshot;
}

async function compressTreePhoto(url) {
  const source = await (await fetch(url)).blob();
  const { dataUrl } = await normalizeImageFile(source, {
    maxSide: 900, quality: 0.7, maxBytes: 300 * 1024,
  });
  return dataUrl;
}

export async function createTreeShare({ greeting, blessing, themeId, photos = [] }, {
  storage = localStorage,
  compress = compressTreePhoto,
  request = requestTreeShare,
  onProgress = () => {},
} = {}) {
  if (!Array.isArray(photos) || photos.length > MAX_SHARE_PHOTOS) {
    throw new Error(`最多选择 ${MAX_SHARE_PHOTOS} 张照片`);
  }
  const manifest = { greeting, blessing, themeId, photos: [], files: [] };
  const images = new Map();
  for (const [index, url] of photos.entries()) {
    onProgress('正在整理照片 ' + (index + 1) + ' / ' + photos.length + '…');
    const dataUrl = await compress(url);
    const bytes = Uint8Array.from(atob(dataUrl.split(',')[1]), (char) => char.charCodeAt(0));
    const sha256 = await digest(bytes);
    let image = images.get(sha256);
    if (!image) {
      const file = { fileId: 'photo-' + (images.size + 1), bytes: bytes.length, sha256 };
      image = { file, dataUrl };
      images.set(sha256, image);
      manifest.files.push(file);
    }
    manifest.photos.push({ fileId: image.file.fileId });
  }

  let identity = treeShareIdentity(storage);
  if (!identity) {
    identity = { browserId: crypto.randomUUID(), browserKey: secret() };
    save(storage, IDENTITY_KEY, identity);
  }
  const manifestHash = await digest(new TextEncoder().encode(JSON.stringify(manifest)));
  const draftKey = 'galaxy_tree_share_pending:' + identity.browserId + ':' + manifestHash;
  let draft = stored(storage, draftKey);
  if (!uuid.test(draft?.shareId) || !key.test(draft?.managementKey)) {
    draft = { shareId: crypto.randomUUID(), managementKey: secret() };
    save(storage, draftKey, draft);
  }
  const auth = { ...identity, ...draft };

  try {
    onProgress('正在检查云端空间…');
    const { uploadedIds } = await request({ action: 'begin', ...auth, manifest });
    const uploaded = new Set(uploadedIds);
    for (const { file, dataUrl } of images.values()) {
      if (uploaded.has(file.fileId)) continue;
      onProgress('正在上传照片 ' + (uploaded.size + 1) + ' / ' + images.size + '…');
      await request({ action: 'upload', ...auth, fileId: file.fileId, dataUrl });
      uploaded.add(file.fileId);
    }
    onProgress('正在发布圣诞树…');
    const { shareId } = await request({ action: 'finish', ...auth });
    storage.removeItem(draftKey);
    return shareId;
  } catch (error) {
    if (['上传会话已关闭', '此分享链接已失效，请重新分享'].includes(error.message)) {
      storage.removeItem(draftKey);
    }
    throw error;
  }
}
