// The admin panel, and opening someone else's account.
const { test, before } = require('node:test');
const assert = require('node:assert');
const t = require('./helper');
process.env.APP_PASSWORD = 'correct horse';

const SAM = 'user-sam';
const jar = (r, old = {}) => { const j = { ...old }; for (const c of r.headers.getSetCookie()) { const [k, v] = c.split(';')[0].split('='); if (v) j[k] = v; else delete j[k]; } return j; };
const call = async (cookies, method, url, body, headers = {}) => {
  const r = await t.realFetch(t.BASE + url, { method, redirect: 'manual', headers: { 'content-type': 'application/json', cookie: Object.entries(cookies).map((x) => x.join('=')).join('; '), ...headers }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null), cookies: jar(r, cookies), location: r.headers.get('location') };
};
const login = async (username, password) => (await call({}, 'POST', '/login', { username, password })).cookies;
const upload = async (cookies, account) => {
  const fd = new FormData();
  fd.append('video', new Blob([String(Math.random())], { type: 'video/mp4' }), 'v.mp4'); fd.append('channels', '["youtube"]'); fd.append('title', 'Test');
  return (await t.realFetch(t.BASE + '/api/posts', { method: 'POST', headers: { cookie: Object.entries(cookies).map((x) => x.join('=')).join('; '), ...(account && { 'x-account': account }) }, body: fd })).status;
};
const who = async (c) => (await call(c, 'GET', '/api/status')).body;
let me, sam, state;

before(async () => {
  const conn = t.connections()[t.USER];
  t.seed({
    users: [{ id: t.USER, username: 'cameron', admin: true, pass: null }, { id: 'admin-2', username: 'second', admin: true, pass: null }],
    connections: { [t.USER]: conn, [SAM]: { youtube: { ...conn.youtube, account: 'Sam TV', access_token: 'secret-token' } } },
    posts: [{ id: 'p1', userId: SAM, createdAt: new Date().toISOString(), finishedAt: new Date().toISOString(), status: 'failed', title: 'Broken', description: '', options: {}, video: { path: '/none', name: 'v', hash: 'h' }, channels: ['youtube'], results: { youtube: { status: 'failed', error: 'It failed', detail: 'raw' } } }],
  });
  await t.start();
  ({ state } = require('../lib/db'));
  const users = require('../lib/users');
  users.createUser('sam', 'blue canoe trip').id = SAM;
  state.users.find((u) => u.username === 'sam').id = SAM;
  me = await login('cameron', 'correct horse');
  sam = await login('sam', 'blue canoe trip');
  for (const c of [me, sam]) assert.equal((await call(c, 'POST', '/api/account/agree')).status, 200);
});
// Opening belongs to one sign-in on the server, so each test signs in again.
const open = async () => (await call(await login('cameron', 'correct horse'), 'POST', `/api/admin/open/${SAM}`)).cookies;

test('the panel shows each person, and never a password or token', async () => {
  const { status, body } = await call(me, 'GET', '/api/admin');
  assert.equal(status, 200);
  const s = body.users.find((u) => u.id === SAM);
  assert.equal(s.channels.youtube, 'Sam TV');
  assert.equal(s.channels.tiktok, null);
  assert.equal(s.count.failed, 1);
  assert.equal(s.problems[0].error, 'It failed');
  assert.ok(s.lastSeenAt === null || Date.parse(s.lastSeenAt));
  assert.doesNotMatch(JSON.stringify(body), /secret-token|"pass"|access_token/);
});

test('only an admin can use it', async () => {
  for (const [m, u] of [['GET', '/api/admin'], ['POST', `/api/admin/open/${t.USER}`], ['POST', '/api/admin/open/' + SAM], ['POST', '/api/admin/changes']]) assert.equal((await call(sam, m, u, m === 'POST' ? { on: true } : undefined)).status, 403, u);
  // Nothing about it is in the cookie, so there is nothing to forge: a changed cookie is no cookie.
  const c = await open();
  assert.equal((await who(me)).openedBy, null); // the admin's other devices aren't affected
  assert.equal((await call({ crosspost: c.crosspost.slice(0, -3) + 'abc' }, 'GET', '/api/status')).status, 401);
});

test('admins, yourself and unknown people cannot be opened', async () => {
  assert.equal((await call(me, 'POST', '/api/admin/open/admin-2')).status, 400);
  assert.equal((await call(me, 'POST', '/api/admin/open/' + t.USER)).status, 400);
  assert.equal((await call(me, 'POST', '/api/admin/open/nobody')).status, 404);
});

test('opening shows their account, view-only', async () => {
  const c = await open();
  const s = await who(c);
  assert.equal(s.user.username, 'sam');
  assert.equal(s.connections.youtube.account, 'Sam TV');
  assert.deepEqual(s.openedBy, { username: 'cameron', changes: false });
  assert.equal((await call(c, 'GET', '/api/posts')).body[0].id, 'p1');
  assert.equal(await upload(c), 403);
  for (const [m, u] of [['POST', '/api/posts/p1/retry'], ['DELETE', '/api/posts/p1'], ['POST', '/api/workflows'], ['POST', '/api/videos/scan']]) assert.equal((await call(c, m, u, m === 'POST' ? {} : undefined)).status, 403, u);
  assert.ok(state.posts.some((p) => p.id === 'p1'));
});

test('with changes on, posts go to their channels; password and connections stay theirs', async () => {
  let c = (await call(await open(), 'POST', '/api/admin/changes', { on: true })).cookies;
  assert.equal((await who(c)).openedBy.changes, true);
  assert.equal(await upload(c, SAM), 200);
  assert.equal(state.posts.find((p) => p.title === 'Test').userId, SAM);
  assert.equal((await call(c, 'POST', '/api/account/password', { current: 'blue canoe trip', next: 'taken over 1' })).status, 403);
  assert.equal((await call(c, 'POST', '/API/Account/Password/', { current: 'blue canoe trip', next: 'taken over 1' })).status, 403);
  assert.equal((await call(c, 'DELETE', '/api/connections/youtube')).status, 403);
  assert.match((await call(c, 'GET', '/auth/youtube')).location, /^\/\?error=Only%20sam/);
  assert.match((await call(c, 'GET', '/AUTH/youtube')).location, /^\/\?error=Only%20sam/);
  assert.equal((await call(c, 'GET', '/api/admin')).status, 403); // no hopping from inside
  assert.ok(state.connections[SAM].youtube);
  c = (await call(c, 'POST', '/api/admin/changes', { on: false })).cookies;
  assert.equal(await upload(c, SAM), 403);
});

test('a tab still showing the other account is refused', async () => {
  const c = (await call(await open(), 'POST', '/api/admin/changes', { on: true })).cookies;
  assert.equal(await upload(c, t.USER), 409);
  const back = (await call(c, 'POST', '/api/admin/return', {}, { 'x-account': 'anything' })).cookies;
  assert.equal(await upload(back, SAM), 409);
  assert.equal((await who(back)).user.username, 'cameron');
});

test('it is logged where that person can see it, and does not count as them being here', async () => {
  const { status, body } = await call(sam, 'GET', '/api/account/access');
  assert.equal(status, 200);
  assert.ok(body.some((e) => e.event === 'opened' && e.admin === 'cameron'));
  assert.ok(body.some((e) => e.event === 'changes'));
  const u = state.users.find((x) => x.id === SAM);
  u.lastSeenAt = null;
  await who(await open());
  assert.equal(u.lastSeenAt, null);
  await who(sam);
  assert.ok(u.lastSeenAt);
});

test('it ends after an hour, on sign-out, and when the admin password changes', async () => {
  const c = await open();
  const real = Date.now;
  Date.now = () => real() + 61 * 60_000;
  try { assert.equal((await who(c)).user.username, 'cameron'); } finally { Date.now = real; }
  assert.deepEqual((await call(c, 'POST', '/logout')).cookies, {});
  const changed = await call(me, 'POST', '/api/account/password', { current: 'correct horse', next: 'new password 1' });
  assert.equal(changed.status, 200);
  assert.equal((await who(changed.cookies)).openedBy, null);
  assert.equal((await call(c, 'GET', '/api/status')).status, 401);
});
