// Review items 2 and 5: scan matches protect the TikTok id, and shared hashtags aren't a match.
const { test, before, beforeEach } = require('node:test');
const assert = require('node:assert');
const t = require('./helper');
const { state } = (t.seed(), require('../lib/db'));
const { _cluster } = require('../lib/scan');
const ago = (d) => t.now - d * t.day;
const iso = (d) => new Date(ago(d)).toISOString();
const yt = (id, title, d, caption = '') => t.world.live.youtube.push({ id, title, caption, at: iso(d) });
const tk = (id, caption, d) => t.world.tiktokFeed.push(t.tiktokVideo(id, caption, ago(d)));
const it = (platform, id, d, caption) => ({ platform, id, at: iso(d), caption });
const groups = (...items) => { const r = _cluster(items); return { sure: r.clusters.filter((c) => c.items.length > 1).length, ask: r.maybes.length }; };

before(t.start);
beforeEach(() => {
  t.reset();
  for (const k of ['posted', 'history', 'exclusions', 'links', 'review', 'decisions', 'scanStatus']) state[k] = {};
  state.workflows = []; state.posts = []; state.connections = t.connections();
});

test('scanning before TikTok is connected still protects the video afterwards', async () => {
  yt('Y1', 'Lakeside walkthrough at Pine Bay', 10); tk(55, 'Lakeside walkthrough at Pine Bay #camping', 10);
  const saved = state.connections[t.USER].tiktok;
  delete state.connections[t.USER].tiktok;
  await t.scan();
  state.connections[t.USER].tiktok = saved;
  const d = await t.scan();
  assert.equal(d.videos.length, 1);
  const wf = await t.workflow('backlog', ['youtube']);
  await t.runWorkflow(wf.id);
  assert.equal(t.world.live.youtube.length, 1);
});

test('matches saved by the previous version are extended at startup', () => {
  state.history[t.USER] = [{ videoKey: 'scan:youtube:Y1', channel: 'tiktok', externalId: '55', origin: 'scan', at: iso(9) }];
  state.posted[t.USER] = { 'scan:youtube:Y1': { youtube: { at: iso(9), scan: true } } };
  const ledger = require('../lib/ledger');
  ledger.backfillHistory();
  assert.ok(ledger.isPosted(t.USER, ['tiktok:55'], 'youtube'));
});

test('a manual mark survives when its row moves to the TikTok id, and "Not posted" sticks', async () => {
  yt('Y1', 'Lakeside walkthrough at Pine Bay', 10); tk(55, 'Lakeside walkthrough at Pine Bay', 10);
  const saved = state.connections[t.USER].tiktok; delete state.connections[t.USER].tiktok;
  await t.scan();
  await t.api('POST', '/api/videos/mark', { key: 'scan:youtube:Y1', channel: 'facebook' });
  state.connections[t.USER].tiktok = saved;
  let d = await t.scan();
  assert.deepEqual(Object.keys(d.videos[0].platforms).sort(), ['facebook', 'tiktok', 'youtube']);
  await t.api('POST', '/api/videos/unmark', { key: d.videos[0].key, channel: 'youtube' });
  d = await t.scan();
  assert.deepEqual(Object.keys(d.videos[0].platforms).sort(), ['facebook', 'tiktok']);
  assert.equal(require('../lib/ledger').isPosted(t.USER, ['tiktok:55'], 'youtube'), false);
});

test('a platform that cannot be read keeps its earlier matches', async () => {
  yt('Y1', 'Lakeside walkthrough at Pine Bay', 10); tk(55, 'Lakeside walkthrough at Pine Bay', 10);
  await t.scan();
  state.connections[t.USER].youtube.expires_at = 0; // its login now fails
  const d = await t.scan();
  assert.ok(d.scan.platforms.youtube.error);
  assert.ok(d.videos[0].platforms.youtube);
});

test('different videos with the same hashtags are not matched', () => {
  const tags = ' #camping #rvlife #outdoors #fyp #travel';
  assert.deepEqual(groups(it('tiktok', '1', 5, 'Sunrise coffee' + tags), it('youtube', '2', 4, 'Tent review' + tags)), { sure: 0, ask: 0 });
  assert.deepEqual(groups(it('tiktok', '1', 5, tags), it('youtube', '2', 4, tags)), { sure: 0, ask: 1 });
});

test('numbered parts stay apart; the same video still matches', () => {
  assert.deepEqual(groups(it('tiktok', '1', 5, 'Winter camping setup part 2'), it('youtube', '2', 4, 'Winter camping setup part 3')), { sure: 0, ask: 0 });
  assert.deepEqual(groups(it('tiktok', '1', 5, 'Winter camping setup tour 🏕️ #fyp'), it('youtube', '2', 4, 'Winter camping setup tour #Shorts\nMore at letscamp.ca')), { sure: 1, ask: 0 });
  assert.deepEqual(groups(it('tiktok', '1', 5, 'Visite du camping au bord du lac'), it('instagram', '2', 5, 'Visite du camping au bord du lac #quebec')), { sure: 1, ask: 0 });
});

test('an unclear match holds the video until you answer', async () => {
  yt('Y1', 'Setting up our canvas tent by the river', 12); tk(55, 'Setting up the big tent near a river', 10);
  let d = await t.scan();
  assert.equal(d.review.length, 1);
  const wf = await t.workflow('backlog', ['youtube']);
  await t.runWorkflow(wf.id);
  assert.equal(t.world.live.youtube.length, 1);
  assert.match((await t.get(`/api/workflows/${wf.id}/items`))[0].note, /confirm a possible match/);
  // "Different" releases it, and later scans don't ask again.
  await t.api('POST', '/api/videos/match', { id: d.review[0].id, same: false });
  d = await t.scan();
  assert.equal(d.review.length, 0);
  await t.runWorkflow(wf.id);
  assert.equal(t.world.live.youtube.length, 2);
});

test('confirming a match protects the video, also after another scan', async () => {
  yt('Y1', 'Setting up our canvas tent by the river', 12); tk(55, 'Setting up the big tent near a river', 10);
  const d = await t.scan();
  await t.api('POST', '/api/videos/match', { id: d.review[0].id, same: true });
  assert.equal((await t.get('/api/videos')).videos.length, 1);
  const again = await t.scan();
  assert.equal(again.videos.length, 1);
  assert.equal(again.review.length, 0);
  const wf = await t.workflow('backlog', ['youtube']);
  await t.runWorkflow(wf.id);
  assert.equal(t.world.live.youtube.length, 1);
});
