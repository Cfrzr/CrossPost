// Review items 16 and 17: automatic download retries, daily slots, and remembering "Not posted".
const { test, before, beforeEach } = require('node:test');
const assert = require('node:assert');
const t = require('./helper');
let state;
before(async () => { t.seed(); await t.start(); ({ state } = require('../lib/db')); });
beforeEach(() => { t.reset(); state.workflows = []; });
const past = (id, d) => t.world.tiktokFeed.push(t.tiktokVideo(id, 'Past video ' + id, t.now - d * t.day));
const make = async (limit = 5) => { const { body } = await t.api('POST', '/api/workflows', { mode: 'backlog', destinations: ['youtube'], dailyLimit: limit }); await t.wait(50); await t.idle(); return state.workflows.find((w) => w.id === body.id); };
const due = (wf) => { for (const i of wf.items) if (i.retryAt) i.retryAt = new Date(0).toISOString(); };
const used = async () => (await t.get('/api/workflows'))[0].backlogToday;

test('a failed download is tried again later, without using a daily slot', async () => {
  past(101, 9); t.world.downloadFails = 1;
  const wf = await make();
  assert.equal(wf.items[0].status, 'queued');
  assert.match(wf.items[0].note, /try 1 of 3/);
  assert.equal(await used(), 0);
  await t.runWorkflow(wf.id); // too early
  assert.equal(t.world.live.youtube.length, 0);
  due(wf);
  await t.runWorkflow(wf.id);
  assert.equal(wf.items[0].status, 'posted');
  assert.equal(t.world.live.youtube.length, 1);
  assert.equal(await used(), 1);
});

test('it gives up after 3 tries, and "Try again" starts over', async () => {
  past(102, 9); t.world.downloadFails = 3;
  const wf = await make();
  for (let i = 0; i < 2; i++) { due(wf); wf.waitUntil = null; await t.runWorkflow(wf.id); }
  assert.equal(wf.items[0].status, 'failed');
  await t.api('POST', `/api/workflows/${wf.id}/items/102/queue`);
  await t.runWorkflow(wf.id);
  assert.equal(wf.items[0].status, 'posted');
});

test('when every download fails it takes a break instead of burning through the backlog', async () => {
  for (let i = 0; i < 12; i++) past(200 + i, 30 - i);
  t.world.downloadFails = 99;
  const wf = await make();
  await t.runWorkflow(wf.id); await t.runWorkflow(wf.id);
  assert.equal(99 - t.world.downloadFails, 3);
  assert.match(wf.lastError, /Taking a break/);
  assert.equal(wf.items.filter((i) => i.status === 'failed').length, 0);
});

test('a full disk holds the queue and says so', async () => {
  const storage = require('../lib/storage'), real = storage.space;
  storage.space = () => ({ free: 60 * 1024 * 1024, total: 500 * 1024 * 1024 });
  past(301, 9);
  const wf = await make();
  storage.space = real;
  assert.equal(wf.items[0].status, 'queued');
  assert.match(wf.lastError, /almost full/);
});

test('"Not posted" on a Crosspost video is still remembered after a restart', async () => {
  await t.upload(['youtube', 'facebook'], 'Remember me');
  await t.idle();
  const row = async () => Object.keys((await t.get('/api/videos')).videos.find((v) => v.title === 'Remember me').platforms);
  const { key } = (await t.get('/api/videos')).videos.find((v) => v.title === 'Remember me');
  await t.api('POST', '/api/videos/unmark', { key, channel: 'youtube' });
  require('../lib/ledger').backfillHistory(); // what a restart does
  assert.deepEqual(await row(), ['facebook']);
});
