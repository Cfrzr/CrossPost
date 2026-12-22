// The security checklist (HTTPS, sign-in, cookies, access control, injection, validation, secrets), one test each.
const { test, before } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const t = require('./helper');
process.env.APP_PASSWORD = 'correct horse';

const root = path.join(__dirname, '..');
const PASS = 'blue canoe trip';
const call = async (cookie, method, url, body, headers = {}) => {
  const r = await t.realFetch(t.BASE + url, { method, redirect: 'manual', headers: { 'content-type': 'application/json', cookie: cookie || '', ...headers }, body: body && JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, body: json, text, location: r.headers.get('location'), cookie: r.headers.getSetCookie().find((c) => c.startsWith('crosspost='))?.split(';')[0], set: r.headers.getSetCookie() };
};
let ip = 0;
const login = async (username, password) => call(null, 'POST', '/login', { username, password }, { 'x-real-ip': '3.3.3.' + ++ip });
let me, sam, samId, state, app;

before(async () => {
  const salt = 'ab'.repeat(16); // an account from before Argon2
  const old = `${salt}:${crypto.scryptSync('an older password', salt, 32).toString('hex')}`;
  t.seed({
    users: [{ id: t.USER, username: 'cameron', admin: true, pass: null }, { id: 'old-1', username: 'olive', pass: old }],
    posts: [{ id: 'mine-1', userId: t.USER, status: 'scheduled', scheduledAt: new Date(Date.now() + 9e8).toISOString(), createdAt: new Date().toISOString(), title: 'Private plan', description: '', options: {}, video: { path: path.join(t.dir, 'x'), name: 'v', hash: 'h' }, channels: ['youtube'], results: { youtube: { status: 'pending' } } }],
    workflows: [{ id: 'wf-1', userId: t.USER, name: 'Mine', enabled: false, mode: 'new', destinations: ['youtube'], dailyLimit: 5, createdAt: new Date().toISOString(), tz: 'UTC', items: [{ videoId: '123', status: 'queued', kind: 'new', postedAt: new Date().toISOString(), caption: 'secret caption' }] }],
    history: { [t.USER]: [{ videoKey: 'tiktok:9', channel: 'tiktok', at: new Date().toISOString(), origin: 'manual', title: 'My history', caption: '' }] },
  });
  await t.start();
  state = require('../lib/db').state; app = require('../server').app;
  me = (await login('cameron', 'correct horse')).cookie;
  await call(me, 'POST', '/api/account/agree');
  samId = (await call(me, 'POST', '/api/users', { username: 'sam', password: PASS })).body.id;
  sam = (await login('sam', PASS)).cookie;
  await call(sam, 'POST', '/api/account/agree');
});

test('1. online: plain HTTP is sent to HTTPS, and 3. cookies are HttpOnly, Secure, SameSite and tied to this address', async () => {
  const port = 21000 + Math.floor(Math.random() * 30000), base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ['server.js'], { cwd: root, stdio: 'ignore', env: { ...process.env, PORT: port, DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'cp-https-')), BASE_URL: 'https://crosspost.example' } });
  try {
    for (let i = 0; ; i++) { try { await t.realFetch(base + '/health'); break; } catch (e) { if (i > 100) throw e; await t.wait(50); } }
    const go = (url, proto, o = {}) => t.realFetch(base + url, { redirect: 'manual', ...o, headers: { ...(proto && { 'x-forwarded-proto': proto }), 'content-type': 'application/json' } });
    const plain = await go('/login.html?a=1', 'http');
    assert.deepEqual([plain.status, plain.headers.get('location')], [308, 'https://crosspost.example/login.html?a=1']);
    assert.match((await go('//evil.example/x', 'http')).headers.get('location'), /^https:\/\/crosspost\.example\//);
    assert.equal((await go('/health')).status, 200); // the host's own check
    assert.match((await go('/', 'https')).headers.get('strict-transport-security'), /max-age=31536000/);
    const cookie = (await go('/login', 'https', { method: 'POST', body: JSON.stringify({ username: 'cameron', password: 'correct horse', remember: '1' }) })).headers.getSetCookie()[0];
    assert.match(cookie, /^__Host-crosspost=/);
    for (const flag of [/; HttpOnly/, /; Secure/, /; SameSite=Lax/, /; Path=\/(;|$)/]) assert.match(cookie, flag);
    assert.doesNotMatch(cookie, /Domain=/);
  } finally { server.kill(); await new Promise((r) => server.once('exit', r)); }
});

test('2. passwords are Argon2id; older ones are upgraded at the next sign-in', async () => {
  assert.match(state.users.find((u) => u.id === samId).pass, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  const olive = state.users.find((u) => u.id === 'old-1');
  assert.equal((await login('olive', 'wrong password')).location, '/login.html?error=1');
  assert.doesNotMatch(olive.pass, /argon2/);
  assert.equal((await login('olive', 'an older password')).location, '/');
  assert.match(olive.pass, /^\$argon2id\$/);
  assert.equal((await login('olive', 'an older password')).location, '/');
  assert.equal((await login('olive', 'wrong password')).location, '/login.html?error=1');
});

test('2. signing out ends the session on the server, and every sign-in gets a new one', async () => {
  const c = (await login('sam', PASS)).cookie;
  assert.equal((await call(c, 'GET', '/api/status')).status, 200);
  const again = (await call(c, 'POST', '/login', { username: 'sam', password: PASS })).cookie;
  assert.notEqual(again, c);
  assert.equal((await call(c, 'GET', '/api/status')).status, 401); // a cookie planted before signing in is useless after
  assert.equal((await call(again, 'POST', '/logout')).location, '/login.html');
  assert.equal((await call(again, 'GET', '/api/status')).status, 401); // even if someone kept a copy of the cookie
});

test('2. cookies from before the update keep working once, then become a session', async () => {
  const key = fs.readFileSync(path.join(t.dir, 'session-secret'), 'utf8');
  const make = (id, until, v = 0) => { const p = `${id}.${until}.${v}`; return `cp_session=${p}.${crypto.createHmac('sha256', key).update(p).digest('base64url')}`; };
  const r = await call(make(samId, Date.now() + 20 * t.day), 'GET', '/api/status');
  assert.equal(r.body.user.username, 'sam');
  assert.match(r.set.find((c) => c.startsWith('crosspost=')), /Expires=/); // still remembered
  assert.ok(r.set.some((c) => /^cp_session=;/.test(c)));
  assert.equal((await call(r.cookie, 'GET', '/api/status')).status, 200);
  for (const bad of [make(samId, Date.now() - 1), make(samId, Date.now() + t.day, 7), make(samId, Date.now() + t.day) + 'x']) assert.equal((await call(bad, 'GET', '/api/status')).status, 401);
});

const routes = () => app._router.stack.filter((l) => l.route).flatMap((l) => Object.keys(l.route.methods).map((m) => [m.toUpperCase(), l.route.path]));

test('4. every API address refuses visitors who are not signed in', async () => {
  const api = routes().filter(([, p]) => String(p).startsWith('/api') || String(p).startsWith('/auth'));
  assert.ok(api.length > 35, String(api.length));
  for (const [m, p] of api) {
    const r = await call(null, m, p.replace(/:\w+/g, 'mine-1'), m === 'GET' ? undefined : {});
    assert.ok(r.status === 401 || r.location === '/login.html', `${m} ${p} → ${r.status}`);
  }
});

test('4. knowing someone else\'s ids gets you nothing, and only an admin gets admin pages', async () => {
  const before = JSON.stringify([state.posts, state.workflows, state.history[t.USER]]);
  const tries = [
    ['POST', '/api/posts/mine-1/retry'], ['POST', '/api/posts/mine-1/now'], ['PATCH', '/api/posts/mine-1', { queue: true }], ['DELETE', '/api/posts/mine-1'],
    ['POST', '/api/posts/mine-1/resolve', { channel: 'youtube', posted: true }], ['PATCH', '/api/workflows/wf-1', { enabled: true }], ['POST', '/api/workflows/wf-1/run'],
    ['DELETE', '/api/workflows/wf-1'], ['GET', '/api/workflows/wf-1/items'], ['POST', '/api/workflows/wf-1/items/123/skip'], ['POST', '/api/videos/mark', { key: 'tiktok:9', channel: 'youtube' }],
  ];
  for (const [m, u, b] of tries) { const r = await call(sam, m, u, b); assert.ok([400, 404].includes(r.status), `${m} ${u} → ${r.status}`); }
  await call(sam, 'POST', '/api/videos/unmark', { key: 'tiktok:9', channel: 'tiktok' }); // only ever touches their own list
  assert.equal(JSON.stringify([state.posts, state.workflows, state.history[t.USER]]), before);
  for (const u of ['/api/posts', '/api/workflows', '/api/videos', '/api/account/export', '/api/status', '/api/performance']) assert.doesNotMatch((await call(sam, 'GET', u)).text, /Private plan|secret caption|My history/, u);
  for (const [m, p] of routes().filter(([, x]) => /^\/api\/(admin|users)/.test(x) && x !== '/api/admin/return')) {
    assert.equal((await call(sam, m, p.replace(':id', t.USER), m === 'GET' ? undefined : { on: true, username: 'x1', password: PASS })).status, 403, `${m} ${p}`);
  }
});

test('5. nothing sent in can run as code, a command or a query', async () => {
  for (const key of ['__proto__', 'constructor', 'prototype', "x' OR '1'='1", '{"$gt":""}', '../../etc/passwd']) {
    assert.equal((await call(sam, 'POST', '/api/videos/unmark', { key, channel: 'youtube' })).status, 400, key);
  }
  await call(sam, 'POST', '/login', JSON.parse('{"username":"sam","password":"x","__proto__":{"admin":true}}'));
  assert.equal({}.admin, undefined);
  for (const username of [{ $ne: null }, ['cameron'], "cameron' --"]) assert.equal((await call(null, 'POST', '/login', { username, password: { $ne: null } }, { 'x-real-ip': '4.4.4.4' })).location, '/login.html?error=1');
  const real = Object.assign({}, require('../lib/ytdlp'));
  delete require.cache[require.resolve('../lib/ytdlp')];
  const { downloadTikTok } = require('../lib/ytdlp');
  for (const url of ['--exec=touch /tmp/x', 'https://evil.example/', 'https://tiktok.com.evil.example/v', 'file:///etc/passwd']) await assert.rejects(downloadTikTok(url, t.dir), /isn't a TikTok address/);
  Object.assign(require('../lib/ytdlp'), real);
});

test('6. wrong types, lengths and formats are refused on the server', async () => {
  const bad = [
    ['POST', '/api/videos/mark', { key: 'tiktok:9', channel: 'myspace' }], ['POST', '/api/videos/mark', { key: 'tiktok:9', channel: 'youtube', url: 'javascript:alert(1)' }], ['POST', '/api/videos/mark', { key: ['a'], channel: 'youtube' }],
    ['PUT', '/api/queue', { tz: 'UTC', times: 'x' }], ['PUT', '/api/queue', { tz: { a: 1 }, times: [] }], ['PUT', '/api/queue', { tz: 'UTC', times: Array(101).fill({ days: [1], time: '10:00' }) }], ['PUT', '/api/queue', { tz: 'UTC', times: [{ days: ['x'], time: '10:00' }] }],
    ['POST', '/api/workflows', { destinations: 'youtube' }], ['POST', '/api/workflows', { destinations: ['tiktok'] }], ['POST', '/api/workflows', { destinations: ['youtube'], name: 'x'.repeat(5000) }], ['POST', '/api/workflows', { destinations: ['youtube'], tz: 5 }],
    ['POST', '/api/account/password', { current: 1, next: {} }], ['POST', '/api/account/password', { current: PASS, next: 'x'.repeat(100_000 - 100) }], ['POST', '/api/meta/page', { pageId: { a: 1 } }], ['GET', '/api/calendar?from[]=1&to=2'],
  ];
  for (const [m, u, b] of bad) { const r = await call(sam, m, u, b); assert.equal(r.status, 400, `${m} ${u} ${JSON.stringify(b)?.slice(0, 60)} → ${r.status}`); assert.ok(r.body.error); }
  assert.equal((await call(sam, 'POST', '/api/videos/match', { id: 'x'.repeat(200_000), same: true })).status, 413);
  assert.equal((await call(sam, 'POST', '/api/posts/' + 'x'.repeat(500) + '/now')).status, 404);
  const up = async (type, name, field = 'video') => { const fd = new FormData(); fd.append(field, new Blob(['v'], { type }), name); fd.append('channels', '["youtube"]'); const r = await t.realFetch(t.BASE + '/api/posts', { method: 'POST', headers: { cookie: me }, body: fd }); return [r.status, (await r.json()).error]; };
  const count = () => fs.readdirSync(path.join(t.dir, 'uploads')).length, start = count();
  assert.deepEqual(await up('text/html', 'x.html'), [400, "That isn't a video file"]);
  assert.deepEqual(await up('image/svg+xml', 'x.svg', 'thumbnail'), [400, 'The thumbnail must be PNG or JPG']);
  assert.equal((await up('video/mp4', 'x.mp4', 'other'))[0], 400);
  await t.wait(100);
  assert.equal(count(), start);
});

test('7. no keys in the code, none sent to browsers, and private files stay out of the repo', () => {
  const files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(files.filter((f) => /(^|\/)(\.env|db\.json|sessions\.json|session-secret|data-key)$|^data\//.test(f)), []);
  const KEYS = /GOCSPX-[\w-]{10,}|AIza[\w-]{30,}|EAA[A-Za-z0-9]{30,}|gh[pousr]_\w{30,}|github_pat_\w{20,}|sk-[\w-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY/;
  for (const f of files.filter((x) => !/\.(png|jpg)$/.test(x) && x !== 'test/checklist.test.js')) {
    const text = fs.readFileSync(path.join(root, f), 'utf8');
    assert.doesNotMatch(text, KEYS, f);
    if (f.startsWith('public/')) assert.doesNotMatch(text, /process\.env|_SECRET|access_token/, f);
    if (f === '.env.example') for (const line of text.split('\n')) assert.doesNotMatch(line, /^\w*(SECRET|KEY|PASSWORD|COOKIES|TOKEN)\w*=./, line);
  }
});
