// Review item 3: posts of the same video running at the same moment only send it once.
const { test, before, beforeEach } = require('node:test');
const assert = require('node:assert');
const t = require('./helper');
before(async () => { t.seed(); await t.start(); });
beforeEach(t.reset);

test('two overlapping workflows', async () => {
  t.world.tiktokFeed.push(t.tiktokVideo(9, 'A past video', t.now - 9 * t.day));
  await Promise.all([t.workflow('backlog', ['youtube']), t.workflow('both', ['youtube'])]);
  await t.wait(100); await t.idle();
  assert.equal(t.world.live.youtube.length, 1);
});

test('two identical uploads', async () => {
  await Promise.all([t.upload(['youtube'], 'Twin'), t.upload(['youtube'], 'Twin')]);
  const posts = await t.idle();
  assert.equal(t.world.live.youtube.length, 1);
  assert.deepEqual(posts.filter((p) => p.title === 'Twin').map((p) => p.results.youtube.status).sort(), ['done', 'skipped']);
});

test('if the first one fails, the second still sends it', async () => {
  t.world.fail.youtube = 'rejected';
  const a = t.upload(['youtube'], 'Relay');
  await t.wait(30);
  const b = t.upload(['youtube'], 'Relay');
  await t.until(async () => (await t.get('/api/posts')).some((p) => p.title === 'Relay' && p.results.youtube.status === 'failed'));
  t.world.fail = {};
  await Promise.all([a, b]); await t.idle();
  assert.equal(t.world.live.youtube.length, 1);
});

test('a channel listed twice is only sent once', async () => {
  await t.upload(['youtube', 'youtube'], 'Double');
  await t.idle();
  assert.equal(t.world.live.youtube.length, 1);
});
