// Review item 1: a video posted from Crosspost must not be cross-posted again by a TikTok workflow.
const { test, before, beforeEach } = require('node:test');
const assert = require('node:assert');
const t = require('./helper');
const ALL = ['youtube', 'facebook', 'instagram', 'tiktok'];
const ONCE = { youtube: 1, facebook: 1, instagram: 1, tiktok: 1 };
let wf;
before(async () => { t.seed(); await t.start(); wf = await t.workflow('new', ['youtube', 'facebook', 'instagram']);
  // TikTok times are whole seconds: make the workflow clearly older than the videos in these tests.
  require('../lib/db').state.workflows[0].createdAt = new Date(t.now - t.day).toISOString(); });
beforeEach(t.reset);

test('recognised by the TikTok id', async () => {
  await t.upload(ALL, 'Lakeside walkthrough');
  await t.idle();
  assert.match(t.world.live.tiktok[0].id, /^\d{19}$/);
  await t.runWorkflow(wf.id);
  assert.deepEqual(t.counts(), ONCE);
});

test('recognised by caption and time when TikTok gives no id yet', async () => {
  t.world.tiktokGivesId = false;
  await t.upload(ALL, 'Winter camping setup tour');
  await t.idle();
  await t.runWorkflow(wf.id);
  assert.deepEqual(t.counts(), ONCE);
});

test('recognised while the original post is still going out', async () => {
  t.world.delay = 80;
  await t.upload(ALL, 'Campfire cooking tips');
  await t.until(() => t.world.tiktokFeed.length);
  await t.runWorkflow(wf.id);
  t.world.delay = 20;
  assert.deepEqual(t.counts(), ONCE);
});

test('still recognised after the post is removed from the list', async () => {
  t.world.tiktokGivesId = false;
  const { body } = await t.upload(ALL, 'Fishing dock at sunrise');
  await t.idle();
  await t.api('DELETE', '/api/posts/' + body.id);
  await t.runWorkflow(wf.id);
  assert.deepEqual(t.counts(), ONCE);
});

test('channels you left out are still filled in by the workflow, on the same row', async () => {
  await t.upload(['tiktok', 'youtube'], 'Trail map walkthrough');
  await t.idle();
  await t.runWorkflow(wf.id);
  assert.deepEqual(t.counts(), ONCE);
  const rows = (await t.get('/api/videos')).videos.filter((v) => v.title.startsWith('Trail map'));
  assert.equal(rows.length, 1);
  assert.equal(Object.keys(rows[0].platforms).length, 4);
});

test('a TikTok posted in the TikTok app is still cross-posted', async () => {
  t.world.tiktokFeed.push(t.tiktokVideo('7399999999999999999', 'Made in the app', Date.now() + 5000));
  await t.runWorkflow(wf.id);
  assert.deepEqual(t.counts(), { youtube: 1, facebook: 1, instagram: 1, tiktok: 0 });
});
