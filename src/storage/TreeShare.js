import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from '../config/supabase.js';
import { normalizeImageFile } from './PhotoStore.js';

/**
 * 分享用的云端存储：Supabase（PostgREST 直连，表 public.tree_shares）
 *
 * 为什么不再用「begin / upload / finish」多步协议：那套依赖自建 Edge Function，
 * 这里换成一行 JSON 直接落库，简单、少一个服务、也更好排查。
 * RLS 只开放 select / insert，任何人都改不了别人的树。
 */

export const MAX_SHARE_PHOTOS = 12;

const ENDPOINT = `${SUPABASE_URL}/rest/v1/tree_shares`;
const PHOTO_MAX_SIDE = 640;
const PHOTO_MAX_BYTES = 160 * 1024;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const headers = (extra = {}) => ({
  apikey: SUPABASE_PUBLISHABLE_KEY,
  Authorization: `Bearer ${SUPABASE_PUBLISHABLE_KEY}`,
  ...extra,
});

export function treeShareUrl(shareId, address = location.href) {
  const url = new URL(address);
  url.search = '';
  url.hash = '';
  if (shareId) url.searchParams.set('s', shareId);
  return url.href;
}

async function compressTreePhoto(url) {
  const source = await (await fetch(url)).blob();
  const { dataUrl } = await normalizeImageFile(source, {
    maxSide: PHOTO_MAX_SIDE,
    quality: 0.72,
    maxBytes: PHOTO_MAX_BYTES,
  });
  return dataUrl;
}

async function describeError(response) {
  const text = await response.text().catch(() => '');
  if (response.status === 413) return '照片太多了，请少选几张再分享';
  if (response.status === 401 || response.status === 403) return '分享服务拒绝了这次请求，请稍后重试';
  if (response.status >= 500) return '分享服务暂时不可用，请稍后重试';
  try {
    const parsed = JSON.parse(text);
    if (parsed?.message) return `分享失败：${parsed.message}`;
  } catch {}
  return '分享失败，请稍后重试';
}

/** 把选中的照片压小后一次性写进 Supabase，返回分享 id */
export async function createTreeShare(
  { greeting, blessing, themeId, photos = [] },
  { compress = compressTreePhoto, onProgress = () => {}, fetchImpl = fetch } = {}
) {
  if (!Array.isArray(photos) || photos.length > MAX_SHARE_PHOTOS) {
    throw new Error(`最多选择 ${MAX_SHARE_PHOTOS} 张照片`);
  }

  const prepared = [];
  for (const [index, url] of photos.entries()) {
    onProgress('正在整理照片 ' + (index + 1) + ' / ' + photos.length + '…');
    prepared.push(await compress(url));
  }

  const id = crypto.randomUUID();
  const snapshot = {
    greeting,
    themeId: themeId || null,
    blessing: blessing || null,
    photos: prepared,
    createdAt: new Date().toISOString(),
  };

  onProgress('正在发布圣诞树…');
  const response = await fetchImpl(ENDPOINT, {
    method: 'POST',
    headers: headers({ 'Content-Type': 'application/json', Prefer: 'return=minimal' }),
    body: JSON.stringify({ id, snapshot }),
  });
  if (!response.ok) throw new Error(await describeError(response));
  return id;
}

/** 读回一份分享；照片直接以 data URL 返回，PhotoWall 可以直接当纹理用 */
export async function readTreeShare(shareId, { fetchImpl = fetch } = {}) {
  if (!uuid.test(shareId || '')) throw new Error('分享链接无效，请扫描完整的二维码');

  const response = await fetchImpl(`${ENDPOINT}?id=eq.${shareId}&select=snapshot`, {
    headers: headers(),
  });
  if (!response.ok) {
    if (response.status === 404) throw new Error('此分享链接已失效，请重新分享');
    throw new Error('分享服务暂时不可用，请稍后重试');
  }

  const rows = await response.json().catch(() => []);
  const snapshot = Array.isArray(rows) ? rows[0]?.snapshot : null;
  if (!snapshot) throw new Error('此分享链接已失效，请重新分享');

  const list = Array.isArray(snapshot.photos) ? snapshot.photos : [];
  return {
    shareId,
    greeting: snapshot.greeting,
    themeId: snapshot.themeId,
    blessing: snapshot.blessing,
    photos: list.map((dataUrl, index) => ({ id: `${shareId}-${index}`, url: dataUrl })),
  };
}

/* ------------------------------------------------------------------
 * 这一版没有「管理分享」：RLS 只给了 insert / select，
 * 撤销、改名都要开放 update/delete，反而方便别人篡改你的树。
 * 保留同名导出只是为了让 TreeShareDialog 不必改 import。
 * ------------------------------------------------------------------ */

export function treeShareIdentity() {
  return null;
}

export async function requestTreeShare() {
  throw new Error('当前版本不支持云端管理分享');
}
