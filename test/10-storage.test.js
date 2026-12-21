// Review item 10: size limit, low-space warning, and cleaning up old videos.
const { test, before } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const t = require('./helper');
const MB = 1024 * 1024;
process.env.MAX_UPLOAD_MB = '1';
let storage, realSpace;
const ago = (d) => new Date(t.now - d * t.day).toISOString();
const up = path.join(t.dir, 'uploads');
const file = (name, d) => { const f = path.join(up, name); fs.writeFileSync(f, 'x'); fs.utimesSync(f, new Date(ago(d)), new Date(ago(d))); return { path: f, name, mime: 'video/mp4', hash: name }; };
const post = (id, status, d, result) => ({ id, userId: t.USER, createdAt: ago(d), finishedAt: status === 'scheduled' ? null : ago(d), scheduledAt: status === 'scheduled' ? ago(-1) : null,
  status, title: id, description: '', options: {}, video: file(id + '.mp4', d), channels: ['youtube'], results: { youtube: result } });

before(async () => {
  fs.mkdirSync(up, { recursive: true });
  const failed = { status: 'failed', error: 'no' };
  t.seed({ posts: [post('old', 'failed', 15, failed), post('recent', 'failed', 13, failed), post('waiting', 'scheduled', 40, { status: 'pending' }),
    post('unsure', 'failed', 15, { ...failed, uncertain: true, committed: { at: ago(15) } })] });
  file('cut-off.mp4', 2); file('in-progress.mp4', 0);
  await t.start();
  storage = require('../lib/storage'); realSpace = storage.space;
});

test('a file over the limit is turned away with a clear message', async () => {
  const r = await t.upload(['youtube'], 'Too big', Buffer.alloc(1.05 * MB));
  assert.equal(r.status, 413);
  assert.match(r.body.error, /The limit is 1 MB/);
  assert.equal((await t.upload(['youtube'], 'Fits', Buffer.alloc(0.9 * MB))).status, 200);
  await t.idle();
});

test('when the disk is nearly full: a warning, and uploads are refused before they are received', async () => {
  storage.space = () => ({ free: 50.2 * MB, total: 500 * MB });
  assert.equal((await t.get('/api/status')).storage.low, true);
  const r = await t.upload(['youtube'], 'No room', Buffer.alloc(0.8 * MB));
  assert.equal(r.status, 507);
  assert.match(r.body.error, /almost full/);
  storage.space = () => ({ free: 400 * MB, total: 500 * MB });
  assert.equal((await t.get('/api/status')).storage.low, false);
  storage.space = realSpace;
});

test('cleanup removes only what nobody needs', async () => {
  storage.sweep(() => false);
  assert.deepEqual(fs.readdirSync(up).sort(), ['in-progress.mp4', 'recent.mp4', 'waiting.mp4']);
  const old = (await t.get('/api/posts')).find((p) => p.id === 'old');
  assert.equal(old.filesKept, false);
  assert.equal(old.filesExpired, true);
});

test('an uncertain post whose video is gone can still be settled', async () => {
  assert.equal((await t.api('POST', '/api/posts/unsure/resolve', { channel: 'youtube', posted: false })).status, 200);
  const p = (await t.get('/api/posts')).find((x) => x.id === 'unsure');
  assert.ok(!p.results.youtube.uncertain);
  assert.match(p.results.youtube.error, /upload it again/);
});
