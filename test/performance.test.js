// The Performance tab: numbers per platform, lined up per video, and what was gained each day.
const { test, before, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const t = require('./helper');
let state, stats, ledger;
before(async () => { t.seed(); await t.start(); ({ state } = require('../lib/db')); stats = require('../lib/stats'); ledger = require('../lib/ledger'); });
beforeEach(() => { t.reset(); stats.forgetUser(t.USER); state.posts = []; for (const k of ['posted', 'history', 'links', 'scanStatus']) state[k] = {}; state.connections = t.connections(); });
const refresh = async () => { await stats.refresh(t.USER); return t.get('/api/performance'); };
const gained = (d) => Object.fromEntries(Object.entries(d.days[d.today] || {}).map(([p, x]) => [p, x.views]));
const live = (p, id, at = new Date().toISOString()) => t.world.live[p].push({ id, title: 'V ' + id, caption: 'V ' + id, at });

test('one video posted everywhere is one row with four sets of numbers', async () => {
  await t.upload(['youtube', 'facebook', 'instagram', 'tiktok'], 'Lakeside');
  await t.idle();
  for (const [p, n] of [['youtube', 10], ['facebook', 20], ['instagram', 30], ['tiktok', 40]]) t.world.stats[t.world.live[p][0].id] = { views: n, likes: n / 10 };
  const d = await refresh();
  assert.equal(d.videos.length, 1);
  assert.equal(d.videos[0].title, 'Lakeside');
  assert.deepEqual(Object.fromEntries(Object.entries(d.videos[0].platforms).map(([p, c]) => [p, [c.views, c.likes]])), { youtube: [10, 1], facebook: [20, 2], instagram: [30, 3], tiktok: [40, 4] });
  assert.ok(Object.values(d.platforms).every((p) => !p.error && !p.noViews));
});

test('without the extra Meta permissions you still get likes, and are told views are missing', async () => {
  live('facebook', 'fbA'); live('instagram', 'igA');
  t.world.stats = { fbA: { likes: 7 }, igA: { likes: 8 } }; t.world.metaViews = false;
  const d = await refresh();
  const cell = (p) => d.videos.find((v) => v.platforms[p]).platforms[p];
  assert.deepEqual([cell('facebook').views, cell('facebook').likes], [null, 7]);
  assert.deepEqual([cell('instagram').views, cell('instagram').likes], [null, 8]);
  assert.ok(d.platforms.facebook.noViews && d.platforms.instagram.noViews && !d.platforms.facebook.error);
});

test('daily gains count growth and new videos, but not the first look, old videos or deletions', async () => {
  live('youtube', 'a', '2026-01-01T00:00:00Z'); t.world.stats.a = { views: 1000 };
  assert.deepEqual(gained(await refresh()), {});
  t.world.stats.a.views = 1050;
  await t.wait(20);
  live('youtube', 'b'); t.world.stats.b = { views: 30 };                                 // new since last time
  live('youtube', 'old', '2025-01-01T00:00:00Z'); t.world.stats.old = { views: 99999 };  // e.g. made public again, or another account
  assert.equal(gained(await refresh()).youtube, 80);
  t.world.live.youtube = t.world.live.youtube.filter((v) => v.id !== 'a');
  const d = await refresh();
  assert.equal(gained(d).youtube, 80);
  assert.equal(d.videos.length, 2);
});

test('when a platform fails, its last numbers stay and nothing is double-counted afterwards', async () => {
  live('youtube', 'a'); t.world.stats.a = { views: 5 };
  await refresh();
  state.connections[t.USER].youtube.expires_at = 0;
  const bad = await refresh();
  assert.ok(bad.platforms.youtube.error);
  assert.equal(bad.videos[0].platforms.youtube.views, 5);
  state.connections[t.USER].youtube.expires_at = 9e15;
  t.world.stats.a.views = 9;
  assert.equal(gained(await refresh()).youtube, 4);
});

test('refresh works from the page, but not over and over', async () => {
  live('youtube', 'a');
  await t.api('POST', '/api/performance/refresh');
  const d = await t.until(async () => { const x = await t.get('/api/performance'); return x.at && !x.running && x; });
  await t.api('POST', '/api/performance/refresh');
  assert.equal((await t.get('/api/performance')).at, d.at);
});

test('numbers survive a restart, and go when the channel or person goes', async () => {
  live('youtube', 'a');
  await refresh();
  const f = path.join(t.dir, 'stats', t.USER + '.json');
  assert.ok(JSON.parse(fs.readFileSync(f, 'utf8')).videos['youtube:a']);
  delete state.connections[t.USER].youtube;
  assert.equal((await refresh()).videos.length, 0);
  stats.forgetUser(t.USER);
  assert.ok(!fs.existsSync(f));
});
