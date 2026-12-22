// Calendar, queue times, and workflows that post at queue times.
const { test, before, beforeEach } = require('node:test');
const assert = require('node:assert');
const t = require('./helper');
let state, queue;
const TZ = 'America/Toronto', H = 3600_000;
const every = [0, 1, 2, 3, 4, 5, 6];
const at = (iso) => new Date(iso).getTime();
const localNow = (ms) => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }).format(ms);
const setQueue = (times) => t.api('PUT', '/api/queue', { tz: TZ, times });
before(async () => { t.seed(); await t.start(); ({ state } = require('../lib/db')); queue = require('../lib/queue'); });
beforeEach(() => { t.reset(); state.posts = []; state.workflows = []; state.queue = {}; for (const k of ['posted', 'history', 'links']) state[k] = {}; });
async function add(title, extra = { queue: '1' }) {
  const fd = new FormData();
  fd.append('video', new Blob([title], { type: 'video/mp4' }), 'v.mp4'); fd.append('channels', '["youtube"]'); fd.append('title', title);
  for (const [k, v] of Object.entries(extra)) fd.append(k, v);
  const r = await t.realFetch(t.BASE + '/api/posts', { method: 'POST', body: fd });
  return { status: r.status, ...(await r.json()) };
}

test('slots follow the clock on the wall, also when it changes for daylight saving', () => {
  state.queue[t.USER] = { tz: TZ, times: [{ days: every, time: '18:00' }], used: [] };
  const s = queue.slots(t.USER, at('2026-03-07T00:00:00Z'), at('2026-03-10T00:00:00Z'));
  assert.deepEqual(s, ['2026-03-07T23:00:00.000Z', '2026-03-08T22:00:00.000Z', '2026-03-09T22:00:00.000Z']);
  state.queue[t.USER].times = [{ days: [1, 2, 3, 4, 5], time: '09:30' }]; // weekdays only
  assert.deepEqual(queue.slots(t.USER, at('2026-10-30T00:00:00Z'), at('2026-11-03T00:00:00Z')), ['2026-10-30T13:30:00.000Z', '2026-11-02T14:30:00.000Z']);
});

test('queued videos each take the next open slot, even when added at the same time', async () => {
  await setQueue([{ days: every, time: '08:00' }, { days: every, time: '18:00' }]);
  const three = await Promise.all(['One', 'Two', 'Three'].map((x) => add(x)));
  assert.equal(new Set(three.map((x) => x.scheduledAt)).size, 3);
  assert.deepEqual(three.map((x) => x.scheduledAt).sort(), queue.slots(t.USER, Date.now() + 60_000, Date.now() + 3 * t.day).slice(0, 3));
  assert.ok(three.every((x) => ['08:00', '18:00'].includes(localNow(at(x.scheduledAt)))));
  assert.equal(t.world.live.youtube.length, 0);
  await t.api('DELETE', '/api/posts/' + three[0].id); // cancelling frees the slot
  assert.equal((await add('Four')).scheduledAt, three[0].scheduledAt);
});

test('without queue times, adding to the queue is refused clearly', async () => {
  const r = await add('Nowhere');
  assert.equal(r.status, 400);
  assert.match(r.error, /no open queue time/);
});

test('bad queue times are refused', async () => {
  for (const times of [[{ days: [], time: '18:00' }], [{ days: [9], time: '18:00' }], [{ days: [1], time: '25:00' }], 'x', [null]]) assert.equal((await setQueue(times)).status, 400);
  assert.equal((await t.api('PUT', '/api/queue', { tz: 'Mars/Base', times: [] })).status, 400);
});

test('a scheduled post can be moved; past times and finished posts cannot', async () => {
  const p = await add('Move me', { scheduledAt: new Date(Date.now() + t.day).toISOString() });
  const to = new Date(Date.now() + 2 * t.day).toISOString();
  assert.equal((await t.api('PATCH', '/api/posts/' + p.id, { scheduledAt: to })).status, 200);
  assert.equal(state.posts[0].scheduledAt, to);
  for (const bad of [new Date(Date.now() - H).toISOString(), 'soon', null, 5, {}]) assert.equal((await t.api('PATCH', '/api/posts/' + p.id, { scheduledAt: bad })).status, 400);
  await setQueue([{ days: every, time: '12:00' }]);
  assert.equal((await t.api('PATCH', '/api/posts/' + p.id, { queue: true })).body.scheduledAt, queue.slots(t.USER, Date.now() + 60_000, Date.now() + 2 * t.day)[0]);
  await t.api('POST', `/api/posts/${p.id}/now`); await t.wait(30); await t.idle();
  assert.equal((await t.api('PATCH', '/api/posts/' + p.id, { scheduledAt: to })).status, 400);
});

async function slotWorkflow(limit = 5) {
  for (let i = 0; i < 3; i++) t.world.tiktokFeed.push(t.tiktokVideo(700 + i, 'Old video ' + i, t.now - (30 - i) * t.day));
  const { body } = await t.api('POST', '/api/workflows', { mode: 'backlog', destinations: ['youtube'], dailyLimit: limit, timing: 'queue' });
  await t.wait(50); await t.idle();
  return state.workflows.find((w) => w.id === body.id);
}
// A slot `ms` from now, by setting a queue time at that minute.
const slotAt = (ms) => { state.queue[t.USER] = { tz: TZ, times: [{ days: every, time: localNow(Date.now() + ms) }], used: [], changedAt: new Date(0).toISOString() }; };

test('a workflow at queue times waits for a slot, then fills it once, oldest first', async () => {
  slotAt(5 * H);
  const wf = await slotWorkflow();
  assert.equal(t.world.live.youtube.length, 0);
  wf.queueSince = new Date(0).toISOString();
  slotAt(-60_000); // its time has just come
  await t.runWorkflow(wf.id); await t.runWorkflow(wf.id);
  assert.deepEqual(t.world.live.youtube.map((v) => v.title), ['Old video 0']);
});

test('it does not fill slots from before it was switched on, or ones with a post of yours', async () => {
  slotAt(-60_000);
  const wf = await slotWorkflow(); // created after the slot
  assert.equal(t.world.live.youtube.length, 0);
  wf.queueSince = new Date(0).toISOString();
  const slot = queue.slots(t.USER, Date.now() - H, Date.now())[0];
  state.posts.push({ id: 'mine', userId: t.USER, scheduledAt: slot, createdAt: slot, status: 'done', channels: [], results: {}, video: { path: '/none' } });
  await t.runWorkflow(wf.id);
  assert.equal(t.world.live.youtube.length, 0);
});

test('two workflows share the slots, and a failed download leaves the slot for the next try', async () => {
  slotAt(5 * H);
  const a = await slotWorkflow(), b = await slotWorkflow();
  a.queueSince = b.queueSince = new Date(0).toISOString();
  slotAt(-60_000);
  t.world.downloadFails = 1;
  await Promise.all([t.api('POST', `/api/workflows/${a.id}/run`), t.api('POST', `/api/workflows/${b.id}/run`)]);
  await t.wait(50); await t.idle();
  await t.runWorkflow(a.id); await t.runWorkflow(b.id);
  assert.equal(t.world.live.youtube.length, 1);
});

test('new TikToks still go out right away', async () => {
  slotAt(5 * H);
  const { body } = await t.api('POST', '/api/workflows', { mode: 'both', destinations: ['youtube'], timing: 'queue' });
  await t.wait(50); await t.idle();
  t.world.tiktokFeed.push(t.tiktokVideo(801, 'Brand new', Date.now() + 5000));
  await t.runWorkflow(body.id);
  assert.equal(t.world.live.youtube.length, 1);
});

test('the calendar shows posts, planned videos and open slots, for you only', async () => {
  slotAt(5 * H);
  await slotWorkflow(1);
  const p = await add('My post');
  state.posts.push({ id: 'other', userId: 'someone', scheduledAt: p.scheduledAt, createdAt: p.scheduledAt, status: 'scheduled', title: 'Not yours', channels: [], results: {}, video: { path: '/none' } });
  const q = (a, b) => t.get(`/api/calendar?from=${new Date(a).toISOString()}&to=${new Date(b).toISOString()}`);
  const d = await q(Date.now() - t.day, Date.now() + 6 * t.day);
  assert.deepEqual(d.entries.map((e) => [e.kind, e.title]), [['post', 'My post'], ['planned', 'Old video 0'], ['planned', 'Old video 1'], ['planned', 'Old video 2']]);
  assert.equal(d.open.length, 2);
  // Looking further ahead starts from the right video.
  const later = await q(Date.now() + 2 * t.day, Date.now() + 6 * t.day);
  assert.equal(later.entries[0].title, 'Old video 1');
  assert.equal((await t.api('GET', '/api/calendar?from=x&to=y')).status, 400);
});
