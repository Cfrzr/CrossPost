// Encryption, two-step sign-in, browser protections, agreeing to the policy, and deleting what people ask to have deleted.
const { test, before } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const t = require('./helper');
process.env.APP_PASSWORD = 'correct horse';
process.env.TIKTOK_CLIENT_KEY = 'key';

// The platforms' "take this app off my account" addresses.
const revoked = [];
const world = global.fetch;
let refuse = false;
global.fetch = async (url, o = {}) => {
  if (!/oauth2\.googleapis\.com\/revoke|\/oauth\/revoke\/|\/me\/permissions/.test(url)) return world(url, o);
  revoked.push(String(url).includes('google') ? 'google:' + o.body.get('token') : String(url).includes('tiktok') ? 'tiktok:' + o.body.get('token') : 'meta');
  return refuse ? t.json({ error: 'server_error' }, 503) : t.json({});
};

const jar = (r, old = {}) => { const j = { ...old }; for (const c of r.headers.getSetCookie()) { const [k, v] = c.split(';')[0].split('='); if (v) j[k] = v; else delete j[k]; } return j; };
const call = async (cookies, method, url, body, headers = {}) => {
  const r = await t.realFetch(t.BASE + url, { method, redirect: 'manual', headers: { 'content-type': 'application/json', cookie: Object.entries(cookies).map((x) => x.join('=')).join('; '), ...headers }, body: body && JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, body: json, text, headers: r.headers, cookies: jar(r, cookies), location: r.headers.get('location') };
};
let ip = 0;
const login = (username, password, extra) => call({}, 'POST', '/login', { username, password, ...extra }, { 'x-real-ip': '9.9.9.' + ++ip });
const PASS = 'blue canoe trip';
const files = () => [path.join(t.dir, 'db.json'), ...fs.readdirSync(path.join(t.dir, 'backups')).map((f) => path.join(t.dir, 'backups', f))];
const onDisk = () => files().map((f) => fs.readFileSync(f, 'utf8').replace(/"sealed": "[^"]*"/, '')).join('\n'); // the encrypted part is random letters

let me, state, db, twostep;
async function person(name) { // a new person with every channel connected and some history on each
  const { id } = (await call(me, 'POST', '/api/users', { username: name, password: PASS })).body;
  const c = (await login(name, PASS)).cookies;
  await call(c, 'POST', '/api/account/agree');
  state.connections[id] = JSON.parse(JSON.stringify(t.connections()[t.USER]).replaceAll('"yt"', `"secret-yt-${name}"`).replaceAll('"tt"', `"secret-tt-${name}"`).replaceAll('"Me"', `"${name} TV"`).replaceAll('"me"', `"${name}"`).replaceAll('"pg"', `"pg-${name}"`));
  const e = (channel, origin, title) => ({ videoKey: `${channel}:${origin}`, channel, at: new Date().toISOString(), url: 'https://x', externalId: channel + origin, origin, title, caption: '' });
  state.history[id] = [e('youtube', 'scan', `${name}-scanned-yt`), e('youtube', 'crosspost', `${name}-own-yt`), e('tiktok', 'scan', `${name}-scanned-tt`)];
  state.posted[id] = { 'scan:youtube:1': { youtube: { at: 'x', scan: true } }, 'hash:1': { youtube: { at: 'x', postId: 'p' }, tiktok: { at: 'x', scan: true } } };
  db.save();
  return { id, c };
}

before(async () => {
  t.seed({ users: [{ id: t.USER, username: 'cameron', admin: true, pass: null }] });
  await t.start();
  db = require('../lib/db'); state = db.state; twostep = require('../lib/twostep');
  state.history ||= {}; state.posted ||= {};
  me = (await login('cameron', 'correct horse')).cookies;
});

test('nothing can be connected, posted or changed before agreeing', async () => {
  assert.equal((await call(me, 'GET', '/api/status')).body.mustAgree, true);
  assert.match((await call(me, 'GET', '/auth/youtube')).location, /Agree/);
  assert.equal((await call(me, 'POST', '/api/videos/scan')).status, 403);
  assert.equal((await call(me, 'POST', '/api/account/agree')).status, 200);
  assert.equal((await call(me, 'GET', '/api/status')).body.mustAgree, false);
  assert.equal((await call(me, 'PUT', '/api/queue', { tz: 'UTC', times: [] })).status, 200);
});

test('channel logins and two-step secrets are never readable on disk, backups included', async () => {
  assert.ok(state.connections[t.USER].youtube.access_token);
  state.connections[t.USER].youtube.access_token = 'secret-of-mine';
  state.totp = { ghost: { secret: 'TOTPSECRET', last: 0, recovery: [] } };
  db.save(); fs.writeFileSync(path.join(t.dir, 'backups', 'db-2026-01-01.json'), JSON.stringify(t.seedData()));
  db.sealBackups();
  assert.doesNotMatch(onDisk(), /secret-of-mine|TOTPSECRET|access_token/);
  assert.equal(fs.statSync(path.join(t.dir, 'data-key')).mode & 0o777, 0o600);
  // A fresh start reads them back; a start with the wrong key stops without touching anything.
  const load = (env = {}) => spawnSync(process.execPath, ['-e', "const {state}=require('./lib/db');console.log(JSON.stringify(state.connections))"], { cwd: path.join(__dirname, '..'), encoding: 'utf8', env: { ...process.env, ...env } });
  assert.match(load().stdout, /secret-of-mine/);
  const key = path.join(t.dir, 'data-key'), saved = fs.readFileSync(key), before = onDisk();
  fs.rmSync(key);
  const no = load();
  assert.equal(no.status, 1); assert.match(no.stderr, /Refusing to start/); assert.equal(onDisk(), before); assert.equal(fs.existsSync(key), false);
  assert.equal(load({ RESET_LOGINS: '1' }).stdout.trim(), '{}');
  fs.writeFileSync(key, saved);
  assert.match(load({ ENCRYPTION_KEY: 'added later' }).stdout, /secret-of-mine/);
  delete state.totp.ghost;
});

test('pages carry browser protections, and other websites cannot make changes', async () => {
  const { headers } = await call({}, 'GET', '/');
  assert.match(headers.get('content-security-policy'), /script-src 'self';.*frame-ancestors 'none'/);
  assert.equal(headers.get('x-content-type-options'), 'nosniff');
  assert.equal(headers.get('x-powered-by'), null);
  const add = (h) => call(me, 'POST', '/api/account/agree', {}, h).then((r) => r.status);
  assert.deepEqual([await add({ origin: 'https://evil.example' }), await add({ origin: 'null' }), await add({ 'sec-fetch-site': 'cross-site' }), await add({ origin: t.BASE }), await add({ origin: 'http://localhost' })], [403, 403, 403, 200, 200]);
});

test('no page has inline scripts, which the browser would now refuse to run', () => {
  const dir = path.join(__dirname, '..', 'public');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.html'))) {
    const html = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)|\son[a-z]+=/i, f);
  }
});

test('the homepage, policy and terms are public; the app is not', async () => {
  const home = await call({}, 'GET', '/');
  assert.equal(home.status, 200);
  assert.match(home.text, /href="\/privacy"/);
  assert.match(home.text, /YouTube/);
  for (const u of ['/privacy', '/terms', '/about', '/theme.js', '/home.js', '/login.js', '/demo.js', '/signup.html', '/signup.js']) assert.equal((await call({}, 'GET', u)).status, 200, u);
  for (const u of ['/app.js', '/index.html', '/?shared=1', '/releases.json']) assert.equal((await call({}, 'GET', u)).location, '/login.html', u);
  assert.match((await call(me, 'GET', '/')).text, /id="composer"/);
  const privacy = (await call({}, 'GET', '/privacy')).text;
  for (const must of [/YouTube API Services/, /policies\.google\.com\/privacy/, /security\.google\.com\/settings\/security\/permissions|myaccount\.google\.com\/(permissions|connections)/, /Limited Use/]) assert.match(privacy, must);
  assert.match((await call({}, 'GET', '/terms')).text, /youtube\.com\/t\/terms/);
});

test('short and guessable passwords are refused', async () => {
  const add = async (username, password) => (await call(me, 'POST', '/api/users', { username, password })).status;
  assert.deepEqual([await add('pat', 'short one'), await add('pat', 'pat likes boats'), await add('pat', 'aaaaaaaaaaaaaa')], [400, 400, 400]);
});

test('two-step sign-in: the known test values, then the whole way through', async () => {
  // RFC 6238, appendix B (SHA-1, last six digits)
  for (const [time, code] of [[59, '287082'], [1111111109, '081804'], [20000000000, '353130']]) assert.equal(twostep._codeAt('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', Math.floor(time / 30)), code);

  const { id, c } = await person('ann');
  assert.equal((await call(c, 'POST', '/api/account/two-step', { password: 'wrong' })).status, 400);
  const setup = (await call(c, 'POST', '/api/account/two-step', { password: PASS })).body;
  assert.match(setup.qr, /^<svg/);
  assert.equal((await login('ann', PASS)).location, '/'); // not on until a code has been confirmed
  const secret = setup.secret.replaceAll(' ', '');
  const code = (shift = 0) => twostep._codeAt(secret, twostep._stepNow() + shift);
  assert.equal((await call(c, 'POST', '/api/account/two-step/confirm', { code: '000' })).status, 400);
  const used = code(); // kept, because codes change every 30 seconds and that can happen mid-test
  const on = await call(c, 'POST', '/api/account/two-step/confirm', { code: used });
  assert.equal(on.body.recovery.length, 8);
  assert.equal((await call(c, 'GET', '/api/status')).status, 401);  // other devices are signed out
  assert.equal((await call(on.cookies, 'GET', '/api/status')).status, 200); // this one isn't
  assert.doesNotMatch(onDisk(), new RegExp(secret));

  const step = await login('ann', PASS);
  assert.equal(step.location, '/login.html?step=code');
  assert.equal((await call(step.cookies, 'GET', '/api/status')).status, 401); // the password alone gets you nowhere
  assert.match((await call(step.cookies, 'POST', '/login/code', { code: '123' })).location, /error=code/);
  assert.match((await call(step.cookies, 'POST', '/login/code', { code: used })).location, /error=code/); // a used code
  const good = code(1);
  const inside = await call(step.cookies, 'POST', '/login/code', { code: good });
  assert.equal(inside.location, '/');
  assert.equal((await call(inside.cookies, 'GET', '/api/status')).status, 200);
  assert.match((await call(step.cookies, 'POST', '/login/code', { code: good })).location, /error=late/); // that half-finished sign-in is over
  const again = async (c) => (await call((await login('ann', PASS)).cookies, 'POST', '/login/code', { code: c })).location;
  assert.match(await again(good), /error=code/);

  const spare = on.body.recovery[0];
  assert.equal(await again(spare.toUpperCase()), '/');
  assert.match(await again(spare), /error=code/); // once only
  assert.equal((await call(inside.cookies, 'GET', '/api/account')).body.recoveryLeft, 7);

  for (let i = 0; i < 12; i++) twostep.check(id, 'x');
  assert.equal((await call(inside.cookies, 'POST', '/api/account/two-step/off', { password: PASS, code: 'nope' })).status, 400);
  assert.equal((await call(me, 'POST', `/api/users/${id}/two-step-off`)).status, 200); // lost phone: the admin helps
  assert.equal((await login('ann', PASS)).location, '/');
});

test('guessing the second step locks after 10 tries', async () => {
  const { id } = await person('bob');
  state.totp[id] = { secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', last: 0, recovery: [] };
  const { cookies } = await login('bob', PASS);
  const to = await Promise.all(Array.from({ length: 30 }, () => call(cookies, 'POST', '/login/code', { code: '000001' }).then((r) => r.location)));
  assert.equal(to.filter((x) => /locked/.test(x)).length, 20);
});

test('disconnecting tells the platform, and deletes what was read from it, backups included', async () => {
  const { id, c } = await person('cat');
  fs.copyFileSync(path.join(t.dir, 'db.json'), path.join(t.dir, 'backups', 'db-2026-01-02.json'));
  state.workflows.push({ id: 'w-cat', userId: id, name: 'w', enabled: true, destinations: ['youtube'], items: [], createdAt: new Date().toISOString() });
  revoked.length = 0;
  assert.deepEqual((await call(c, 'DELETE', '/api/connections/youtube')).body, { ok: true, revoked: true });
  assert.deepEqual(revoked, ['google:secret-yt-cat']);
  assert.equal(state.connections[id].youtube, undefined);
  assert.doesNotMatch(onDisk(), /cat-scanned-yt/);
  assert.match(onDisk(), /cat-own-yt/); // what Crosspost posted stays, so it's never sent twice
  assert.match(onDisk(), /cat-scanned-tt/);
  assert.deepEqual(state.posted[id], { 'hash:1': { youtube: { at: 'x', postId: 'p' }, tiktok: { at: 'x', scan: true } } });
  assert.equal(state.workflows.find((w) => w.id === 'w-cat').enabled, false);
  refuse = true;
  assert.equal((await call(c, 'DELETE', '/api/connections/tiktok')).body.revoked, false); // still deleted here, and they're told
  refuse = false;
  assert.equal(state.connections[id].tiktok, undefined);
});

test('two people on one channel: one disconnecting does not cut off the other', async () => {
  const [a, b] = [await person('dan'), await person('eve')];
  state.connections[b.id].youtube.account = state.connections[a.id].youtube.account;
  revoked.length = 0;
  await call(a.c, 'DELETE', '/api/connections/youtube');
  assert.deepEqual(revoked, []);
  assert.ok(state.connections[b.id].youtube);
});

test('people can download their data, and delete their account and everything in it', async () => {
  const { id, c } = await person('fay');
  const copy = await call(c, 'GET', '/api/account/export');
  assert.match(copy.headers.get('content-disposition'), /attachment/);
  assert.match(copy.text, /fay-own-yt/);
  assert.doesNotMatch(copy.text, /secret-|access_token|"pass"|"session"/);
  fs.copyFileSync(path.join(t.dir, 'db.json'), path.join(t.dir, 'backups', 'db-2026-01-03.json'));
  assert.equal((await call(c, 'DELETE', '/api/account', { password: 'wrong' })).status, 400);
  // An admin who has the account open can do none of this.
  const open = (await call((await call(me, 'POST', `/api/admin/open/${id}`)).cookies, 'POST', '/api/admin/changes', { on: true })).cookies;
  for (const [m, u] of [['GET', '/api/account/export'], ['GET', '/api/account'], ['DELETE', '/api/account'], ['POST', '/api/account/two-step'], ['POST', '/api/account/agree']]) assert.equal((await call(open, m, u, m === 'GET' ? undefined : { password: PASS })).status, 403, u);
  assert.equal((await call(open, 'GET', '/api/account/access')).status, 200);
  revoked.length = 0;
  assert.deepEqual((await call(c, 'DELETE', '/api/account', { password: PASS })).body.ok, true);
  assert.ok(revoked.includes('google:secret-yt-fay') && revoked.includes('tiktok:secret-tt-fay'));
  assert.doesNotMatch(onDisk(), new RegExp(`fay|${id}`));
  assert.equal((await call(c, 'GET', '/api/status')).status, 401);
  assert.equal((await call(me, 'DELETE', '/api/account', { password: 'correct horse' })).status, 400); // the last admin stays
});

test('access taken away at the platform: its data goes after 25 days', async () => {
  const { id } = await person('gus');
  state.connections[id].youtube.refusedSince = new Date(Date.now() - 26 * t.day).toISOString();
  await require('../lib/upkeep').run();
  assert.equal(state.connections[id].youtube, undefined);
  assert.ok(state.connections[id].tiktok);
});

test('anyone can create an account with a username or an email, and only once', async () => {
  let n = 0;
  const join = (body, headers = {}) => call({}, 'POST', '/signup', { username: 'new-' + ++n, password: PASS, agree: true, ...body }, { 'x-real-ip': '8.8.8.' + n, ...headers });
  const ok = await join({ username: ' Hana@Example.com ' });
  assert.equal(ok.status, 200);
  const s = (await call(ok.cookies, 'GET', '/api/status')).body;
  assert.deepEqual([s.user.username, s.user.admin, s.mustAgree], ['hana@example.com', false, false]);
  assert.equal((await login('HANA@example.com', PASS)).location, '/');
  assert.equal((await call(ok.cookies, 'GET', '/api/admin')).status, 403);
  assert.equal((await join({ username: 'ivy' })).status, 200);
  for (const bad of [{ username: 'ivy' }, { username: 'IVY ' }, { username: 'hana@example.com' }, { username: 'admin' }, { username: 'a b' }, { username: 'x@y' }, { username: '<b>@x.com' }, { username: { a: 1 } },
    { password: 'short' }, { username: 'hana2@example.com', password: 'hana2 likes tea' }, { agree: false }, { agree: 'yes' }, { website: 'http://spam' }, { admin: true, username: '' }]) assert.equal((await join(bad)).status, 400, JSON.stringify(bad));
  const extra = await join({ admin: true, signedUp: false });
  assert.equal((await call(extra.cookies, 'GET', '/api/status')).body.user.admin, false);
});

test('new accounts are limited per connection, and to a share of the space', async () => {
  const join = (username) => call({}, 'POST', '/signup', { username, password: PASS, agree: true }, { 'x-real-ip': '7.1.1.1' });
  const got = []; for (const u of ['j1', 'j2', 'j3', 'j4']) got.push((await join(u)).status);
  assert.deepEqual(got, [200, 200, 200, 429]);
  const storage = require('../lib/storage'), real = storage.space;
  storage.space = () => ({ free: 400e6, total: 400e6 });
  try {
    const j = state.users.find((u) => u.username === 'j1'), added = state.users.find((u) => u.username === 'gus');
    assert.equal(storage.refuseFor(j, 90e6), null);
    assert.equal(storage.refuseFor(j, 110e6).status, 507);
    assert.equal(storage.refuseFor(added, 110e6), null); // people the admin added aren't held to it
  } finally { storage.space = real; }
});

test('the admin can close sign-ups: the links go, and so does the way in', async () => {
  assert.match((await call({}, 'GET', '/')).text, /Create an account/);
  const { c } = await person('kim');
  assert.equal((await call(c, 'POST', '/api/admin/sign-ups', { on: false })).status, 403);
  assert.equal((await call(me, 'POST', '/api/admin/sign-ups', { on: false })).status, 200);
  for (const u of ['/', '/about', '/login.html']) assert.doesNotMatch((await call({}, 'GET', u)).text, /Create an account|signup\.html/, u);
  assert.equal((await call({}, 'GET', '/signup.html')).location, '/login.html?error=closed');
  assert.equal((await call({}, 'POST', '/signup', { username: 'late', password: PASS, agree: true })).status, 403);
  await call(me, 'POST', '/api/admin/sign-ups', { on: true });
  assert.equal((await call({}, 'GET', '/signup.html')).status, 200);
});
