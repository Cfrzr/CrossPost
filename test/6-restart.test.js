// Review item 6 (and 4): what a restart in the middle of things leaves behind.
const { test, before } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const t = require('./helper');
const at = new Date(t.now - 5 * 60_000).toISOString();
const file = path.join(t.dir, 'v.mp4');
const post = (id, results, extra = {}) => ({ id, userId: t.USER, createdAt: at, startedAt: at, status: 'posting', title: id, description: '', options: {},
  video: { path: file, name: 'v.mp4', mime: 'video/mp4', hash: id }, channels: Object.keys(results), results, ...extra });
const item = (videoId, status, postId) => ({ videoId, postId, status, kind: 'backlog', postedAt: at, caption: videoId, url: 'https://tiktok/' + videoId });
const find = async (id) => (await t.get('/api/posts')).find((p) => p.id === id);

before(async () => {
  fs.writeFileSync(file, 'video');
  t.seed({
    posts: [
      post('early', { youtube: { status: 'posting', stage: 'uploading' } }, { source: { type: 'tiktok', key: 'tiktok:1' } }),
      post('late', { instagram: { status: 'posting', stage: 'publishing', committed: { at, ref: { containerId: 'box1', pageId: 'pg' } } } }),
    ],
    workflows: [{ id: 'w', userId: t.USER, enabled: false, mode: 'backlog', destinations: ['youtube'], dailyLimit: 5, createdAt: at, backfilled: true,
      items: [item('1', 'posting', 'early'), item('2', 'downloading'), item('3', 'posting', 'gone')] }],
    scanStatus: { [t.USER]: { running: true, startedAt: at, platforms: {} } },
  });
  await t.start();
});

test('workflow videos are released', async () => {
  const items = Object.fromEntries((await t.get('/api/workflows/w/items')).map((i) => [i.videoId, i.status]));
  assert.deepEqual(items, { 1: 'failed', 2: 'queued', 3: 'failed' });
  assert.equal((await t.api('POST', '/api/workflows/w/items/3/queue')).status, 200);
});

test('a scan that was cut off can be started again', async () => {
  const { scan } = await t.get('/api/videos');
  assert.equal(scan.running, false);
  assert.match(scan.error, /restarted/);
});

test('a post cut off early can simply be retried, and updates its workflow video', async () => {
  assert.ok(!(await find('early')).results.youtube.uncertain);
  await t.api('POST', '/api/posts/early/retry');
  await t.wait(50); await t.idle();
  assert.equal(t.world.live.youtube.length, 1);
  assert.equal((await t.get('/api/workflows/w/items')).find((i) => i.videoId === '1').status, 'posted');
});

test('a post cut off while going live is not re-sent blindly', async () => {
  assert.ok((await find('late')).results.instagram.uncertain);
});
