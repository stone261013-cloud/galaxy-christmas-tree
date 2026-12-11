import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_SHARE_PHOTOS, createTreeShare, readTreeShare, treeShareUrl } from '../src/storage/TreeShare.js';
import { MAX_PHOTOS, sanitizeManifest, validateJpeg } from '../supabase/functions/tree-share/validation.mjs';
import { handleTreeShareAction } from '../supabase/functions/tree-share/handler.mjs';

const VALID_JPEG =
  'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcvJik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9Pjv/2wBDAQoLCw4NDhwQEBw7KCIoOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozv/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AIyAD//Z';

const photoA = 'data:image/jpeg;base64,YWJj';
const photoB = 'data:image/jpeg;base64,ZGVm';
const greeting = '给朋友的圣诞树';
const snapshot = { greeting, blessing: { to: '给你', lines: ['圣诞快乐'] }, themeId: 'auroraIce' };
const settings = { storage: newStorage(), compress: async (url) => url };

function newStorage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
}


test('publishes the tree as a single row and compresses each photo first', async () => {
  const posts = [];
  const fetchImpl = async (url, init) => {
    posts.push({ url, body: JSON.parse(init.body), headers: init.headers });
    return { ok: true, status: 201, text: async () => '' };
  };
  const compressed = [];
  const shareId = await createTreeShare({ ...snapshot, photos: [photoA, photoB] }, {
    compress: async (url) => { compressed.push(url); return 'data:image/jpeg;base64,c21hbGw='; },
    fetchImpl,
  });
  assert.match(shareId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.deepEqual(compressed, [photoA, photoB]);
  assert.equal(posts.length, 1);
  assert.match(posts[0].url, /\/rest\/v1\/tree_shares$/);
  assert.equal(posts[0].body.id, shareId);
  assert.equal(posts[0].body.snapshot.greeting, greeting);
  assert.equal(posts[0].body.snapshot.themeId, 'auroraIce');
  assert.deepEqual(posts[0].body.snapshot.blessing, snapshot.blessing);
  assert.equal(posts[0].body.snapshot.photos.length, 2);
  assert.ok(posts[0].headers.apikey, '必须带 apikey');
});

test('refuses more photos than the limit before touching the network', async () => {
  let called = false;
  await assert.rejects(
    createTreeShare({ ...snapshot, photos: new Array(MAX_SHARE_PHOTOS + 1).fill(photoA) }, {
      compress: async () => photoA,
      fetchImpl: async () => { called = true; return { ok: true, status: 201, text: async () => '' }; },
    }),
    new RegExp('最多选择 ' + MAX_SHARE_PHOTOS + ' 张照片')
  );
  assert.equal(called, false);
});

test('reads a share back as data URLs and keeps the GitHub Pages subpath in links', async () => {
  const shareId = '95c39200-6ebb-4ee8-8fd1-fc323b236d3b';
  assert.equal(
    treeShareUrl(shareId, 'https://example.com/galaxy-christmas-tree/?old=1#photos'),
    'https://example.com/galaxy-christmas-tree/?s=' + shareId
  );
  const fetchImpl = async (url) => {
    assert.match(url, new RegExp('id=eq\\.' + shareId));
    assert.match(url, /select=snapshot/);
    return {
      ok: true,
      status: 200,
      json: async () => [{
        snapshot: { greeting, themeId: 'auroraIce', blessing: snapshot.blessing, photos: [photoA, photoB] },
      }],
    };
  };
  const read = await readTreeShare(shareId, { fetchImpl });
  assert.equal(read.greeting, greeting);
  assert.equal(read.themeId, 'auroraIce');
  assert.deepEqual(read.photos, [
    { id: shareId + '-0', url: photoA },
    { id: shareId + '-1', url: photoB },
  ]);
});

test('reports friendly errors for a malformed id or a missing share', async () => {
  await assert.rejects(readTreeShare('not-a-uuid', {}), /分享链接无效/);
  await assert.rejects(
    readTreeShare('95c39200-6ebb-4ee8-8fd1-fc323b236d3b', {
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => [] }),
    }),
    /此分享链接已失效/
  );
  await assert.rejects(
    readTreeShare('95c39200-6ebb-4ee8-8fd1-fc323b236d3b', {
      fetchImpl: async () => ({ ok: false, status: 500 }),
    }),
    /分享服务暂时不可用/
  );
});


test('begin filters out missing storage objects from uploadedIds and keeps existing ones', async () => {
  const shareId = '95c39200-6ebb-4ee8-8fd1-fc323b236d3b';
  const browserId = '12345678-1234-4234-8234-123456789abc';
  const key64 = 'a'.repeat(64);
  const refs = [
    { file_id: 'photo-1', object_id: 'obj-1' },
    { file_id: 'photo-2', object_id: 'obj-2' },
  ];
  const objs = [
    { id: 'obj-1', storage_path: 'u/missing.jpg' },
    { id: 'obj-2', storage_path: 'u/present.jpg' },
  ];

  const db = {
    async rpc() {
      return {
        data: { shareId, newBytes: 0, uploadedIds: ['photo-1', 'photo-2'], reusedIds: ['photo-1', 'photo-2'] },
        error: null,
      };
    },
    from(table) {
      const rows = table === 'tree_share_object_refs' ? refs : objs;
      return {
        select() {
          return {
            eq() { return this; },
            in() { return Promise.resolve({ data: rows, error: null }); },
          };
        },
      };
    },
    storage: {
      from() {
        return {
          async createSignedUrls(paths) {
            return {
              data: paths.map((p) =>
                p === 'u/present.jpg'
                  ? { path: p, signedUrl: 'https://example.test/present', error: null }
                  : { path: p, signedUrl: null, error: 'Object not found' }
              ),
              error: null,
            };
          },
        };
      },
    },
  };

  const result = await handleTreeShareAction(
    {
      protocolVersion: 1,
      action: 'begin',
      browserId,
      browserKey: key64,
      shareId,
      managementKey: key64,
      manifest: {
        greeting: 'Hi',
        blessing: { to: '', lines: [] },
        themeId: 'pinkGold',
        photos: [{ fileId: 'photo-1' }, { fileId: 'photo-2' }],
        files: [
          { fileId: 'photo-1', bytes: 100, sha256: 'a'.repeat(64) },
          { fileId: 'photo-2', bytes: 100, sha256: 'b'.repeat(64) },
        ],
      },
    },
    db,
    'c'.repeat(64)
  );

  assert.deepEqual(result.uploadedIds, ['photo-2']);
  assert.deepEqual(result.reusedIds, ['photo-2']);
});

test('upload skips existing storage object when ready, and repairs missing object without double-charging', async () => {
  const shareId = '95c39200-6ebb-4ee8-8fd1-fc323b236d3b';
  const browserId = '12345678-1234-4234-8234-123456789abc';
  const key64 = 'a'.repeat(64);
  let uploadCalls = 0;
  let rpcActions = [];
  const presentPaths = new Set(['u/present.jpg']);

  const db = {
    async rpc(_name, { p_action }) {
      rpcActions.push(p_action);
      return {
        data: { ready: true, path: presentPaths.has('u/repaired.jpg') ? 'u/present.jpg' : 'u/repaired.jpg' },
        error: null,
      };
    },
    storage: {
      from() {
        return {
          async createSignedUrls(paths) {
            return {
              data: paths.map((p) =>
                presentPaths.has(p)
                  ? { path: p, signedUrl: 'https://example.test/ok', error: null }
                  : { path: p, signedUrl: null, error: 'Object not found' }
              ),
              error: null,
            };
          },
          async upload(path) {
            uploadCalls++;
            presentPaths.add(path);
            return { error: null };
          },
        };
      },
    },
  };

  // Missing object gets repaired via upload
  const repaired = await handleTreeShareAction(
    {
      protocolVersion: 1,
      action: 'upload',
      browserId,
      browserKey: key64,
      shareId,
      managementKey: key64,
      fileId: 'photo-1',
      dataUrl: VALID_JPEG,
    },
    db
  );
  assert.equal(repaired.repaired, true);
  assert.equal(uploadCalls, 1);
  assert.deepEqual(rpcActions, ['upload-start']);

  // Existing object is skipped
  const reused = await handleTreeShareAction(
    {
      protocolVersion: 1,
      action: 'upload',
      browserId,
      browserKey: key64,
      shareId,
      managementKey: key64,
      fileId: 'photo-1',
      dataUrl: VALID_JPEG,
    },
    db
  );
  assert.equal(reused.reused, true);
  assert.equal(uploadCalls, 1);
});

function buildSegment(marker, payload) {
  const length = payload.length + 2;
  return [0xff, marker, (length >> 8) & 0xff, length & 0xff, ...payload];
}

function buildDqt(tableId = 0) {
  return buildSegment(0xdb, [tableId, ...new Array(64).fill(16)]);
}

function buildDht(tableClass, tableId) {
  const counts = new Array(16).fill(0);
  counts[0] = 1;
  return buildSegment(0xc4, [(tableClass << 4) | tableId, ...counts, 0x00]);
}

function buildSof(marker, { width = 10, height = 10, quantizer = 0 } = {}) {
  return buildSegment(marker, [
    8,
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    1,
    1,
    0x11,
    quantizer,
  ]);
}

function buildSos({ table = 0x00, ss = 0, se = 63, ahAl = 0 } = {}) {
  return buildSegment(0xda, [1, 1, table, ss, se, ahAl]);
}

function toJpegDataUrl(bytes) {
  return 'data:image/jpeg;base64,' + Buffer.from(bytes).toString('base64');
}

test('validateJpeg accepts SOF0 before DQT and trailing 0xFF fill bytes before EOI', async () => {
  const sofBeforeDqt = toJpegDataUrl([
    0xff, 0xd8,
    ...buildSof(0xc0),
    ...buildDqt(0),
    ...buildDht(0, 0),
    ...buildDht(1, 0),
    ...buildSos(),
    0x00, 0x00,
    0xff, 0xd9,
  ]);
  const res1 = await validateJpeg(sofBeforeDqt);
  assert.ok(res1.bytes instanceof Uint8Array);
  assert.match(res1.sha256, /^[a-f0-9]{64}$/);

  const withFillBeforeEoi = toJpegDataUrl([
    0xff, 0xd8,
    ...buildDqt(0),
    ...buildSof(0xc0),
    ...buildDht(0, 0),
    ...buildDht(1, 0),
    ...buildSos(),
    0x00, 0xff, 0xff, 0xd9,
  ]);
  const res2 = await validateJpeg(withFillBeforeEoi);
  assert.ok(res2.bytes.length > 0);
});

test('validateJpeg accepts progressive JPEG (SOF2) partial DC-only and AC-only scans', async () => {
  const progressive = toJpegDataUrl([
    0xff, 0xd8,
    ...buildDqt(0),
    ...buildSof(0xc2),
    ...buildDht(0, 0),
    ...buildSos({ table: 0x00, ss: 0, se: 0, ahAl: 0 }),
    0x00,
    ...buildDht(1, 0),
    ...buildSos({ table: 0x00, ss: 1, se: 63, ahAl: 0 }),
    0x00,
    0xff, 0xd9,
  ]);
  const res = await validateJpeg(progressive);
  assert.ok(res.bytes.length > 0);
});

test('validateJpeg rejects missing DQT before SOS, quantizer > 3, and dimensions > 900px', async () => {
  const missingDqt = toJpegDataUrl([
    0xff, 0xd8,
    ...buildSof(0xc0),
    ...buildDht(0, 0),
    ...buildDht(1, 0),
    ...buildSos(),
    0x00,
    0xff, 0xd9,
  ]);
  await assert.rejects(validateJpeg(missingDqt), /JPEG 扫描组件无效/);

  const invalidQuantizer = toJpegDataUrl([
    0xff, 0xd8,
    ...buildDqt(0),
    ...buildSof(0xc0, { quantizer: 4 }),
    ...buildDht(0, 0),
    ...buildDht(1, 0),
    ...buildSos(),
    0x00,
    0xff, 0xd9,
  ]);
  await assert.rejects(validateJpeg(invalidQuantizer), /JPEG 图像组件无效/);

  const oversized = toJpegDataUrl([
    0xff, 0xd8,
    ...buildDqt(0),
    ...buildSof(0xc0, { width: 901, height: 100 }),
    ...buildDht(0, 0),
    ...buildDht(1, 0),
    ...buildSos(),
    0x00,
    0xff, 0xd9,
  ]);
  await assert.rejects(validateJpeg(oversized), /照片尺寸需在 900px 以内/);
});


test('handleTreeShareAction read with zero photos returns empty photos without signing URLs', async () => {
  const shareId = '95c39200-6ebb-4ee8-8fd1-fc323b236d3b';
  let signedCalled = false;
  const db = {
    from() {
      return {
        select() { return this; },
        eq() { return this; },
        async maybeSingle() {
          return {
            data: {
              updated_at: '2026-12-04T00:00:00Z',
              snapshot: {
                version: 1,
                greeting: 'Hi',
                blessing: { to: '', lines: [] },
                themeId: 'classicEmerald',
                photos: [],
                objects: {},
              },
            },
            error: null,
          };
        },
      };
    },
    storage: {
      from() {
        return {
          async createSignedUrls() {
            signedCalled = true;
            throw new Error('should not be called');
          },
        };
      },
    },
  };

  const result = await handleTreeShareAction({ action: 'read', shareId }, db);
  assert.equal(signedCalled, false);
  assert.deepEqual(result.snapshot.photos, []);
});

test('sanitizeManifest rejects empty photos paired with non-empty files', () => {
  assert.throws(
    () =>
      sanitizeManifest(
        {
          photos: [],
          files: [{ fileId: 'photo-1', bytes: 100, sha256: 'a'.repeat(64) }],
        },
        '95c39200-6ebb-4ee8-8fd1-fc323b236d3b'
      ),
    /不符合要求/
  );
});

test('client caps shares at 12 photos while the server manifest keeps 25', async () => {
  assert.equal(MAX_SHARE_PHOTOS, 12);
  assert.equal(MAX_PHOTOS, 25);

  const shareId = '95c39200-6ebb-4ee8-8fd1-fc323b236d3b';
  const makeFiles = (count) =>
    Array.from({ length: count }, (_, i) => ({
      fileId: `photo-${i + 1}`,
      bytes: 100,
      sha256: i.toString(16).padStart(64, '0'),
    }));
  const makePhotos = (count) =>
    Array.from({ length: count }, (_, i) => ({ fileId: `photo-${i + 1}` }));

  const valid = sanitizeManifest(
    { greeting, blessing: snapshot.blessing, themeId: 'classicEmerald', photos: makePhotos(25), files: makeFiles(25) },
    shareId
  );
  assert.equal(valid.photos.length, 25);

  assert.throws(
    () =>
      sanitizeManifest(
        { greeting, blessing: snapshot.blessing, themeId: 'classicEmerald', photos: makePhotos(26), files: makeFiles(26) },
        shareId
      ),
    /25 张上限/
  );
});

test('handleTreeShareAction begin enforces 25 active cloud photos per user while allowing reuse', async () => {
  const shareId = '95c39200-6ebb-4ee8-8fd1-fc323b236d3b';
  const browserId = '12345678-1234-4234-8234-123456789abc';
  const key64 = 'a'.repeat(64);

  const owned = Array.from({ length: 20 }, (_, i) => ({
    sha256: `e${i.toString(16).padStart(63, '0')}`,
  }));

  const makeDb = () => ({
    async rpc() {
      return { data: { shareId, newBytes: 500, uploadedIds: [], reusedIds: [] }, error: null };
    },
    from(table) {
      return {
        select() { return this; },
        eq() { return this; },
        in() {
          return Promise.resolve({
            data: table === 'tree_share_objects' ? owned : [],
            error: null,
          });
        },
      };
    },
  });

  const makeBeginInput = (files) => ({
    protocolVersion: 1,
    action: 'begin',
    browserId,
    browserKey: key64,
    shareId,
    managementKey: key64,
    manifest: {
      greeting: 'Hi',
      blessing: { to: '', lines: [] },
      themeId: 'classicEmerald',
      photos: files.map((f) => ({ fileId: f.fileId })),
      files,
    },
  });

  // 20 existing + 6 new = 26 -> rejected
  const sixNew = Array.from({ length: 6 }, (_, i) => ({
    fileId: `new-${i + 1}`,
    bytes: 100,
    sha256: `f${i.toString(16).padStart(63, '0')}`,
  }));
  await assert.rejects(
    handleTreeShareAction(makeBeginInput(sixNew), makeDb(), 'c'.repeat(64)),
    /最多可上传 25 张照片/
  );

  // 20 existing + 5 new = 25 -> allowed
  const fiveNew = sixNew.slice(0, 5);
  const okNew = await handleTreeShareAction(makeBeginInput(fiveNew), makeDb(), 'c'.repeat(64));
  assert.equal(okNew.shareId, shareId);

  // 20 existing + 6 reused hashes = 20 total -> allowed
  const reusedSix = owned.slice(0, 6).map((row, i) => ({
    fileId: `reuse-${i + 1}`,
    bytes: 100,
    sha256: row.sha256,
  }));
  const okReuse = await handleTreeShareAction(makeBeginInput(reusedSix), makeDb(), 'c'.repeat(64));
  assert.equal(okReuse.shareId, shareId);
});
