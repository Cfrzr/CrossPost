// Review items 11-14: password guessing, old sessions, the cookie key, and malformed requests.
const { test, before } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const t = require('./helper');
process.env.APP_PASSWORD = 'correct horse';
delete process.env.SESSION_SECRET;

const post = (url, body, headers = {}) => t.realFetch(t.BASE + url, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
async function login(password, ip = '1.1.1.1', username = 'cameron') {
  const r = await post('/login', { username, password }, { 'x-real-ip': ip });
  return { to: r.headers.get('location'), cookie: r.headers.get('set-cookie')?.split(';')[0] };
}
const status = async (cookie) => (await t.realFetch(t.BASE + '/api/status', { headers: { cookie } })).status;
let me;
before(async () => {
  t.seed({ users: [{ id: t.USER, username: 'cameron', admin: true, pass: null }] });
  await t.start();
  me = (await login('correct horse')).cookie;
  await post('/api/account/agree', {}, { cookie: me });
});

test('60 guesses at once: only 10 are checked, and then even the right password waits', async () => {
  const all = await Promise.all(Array.from({ length: 60 }, (_, i) => login('guess' + i, '6.6.6.6')));
  assert.equal(all.filter((r) => r.to === '/login.html?error=1').length, 10);
  assert.equal(all.filter((r) => r.to === '/login.html?error=locked').length, 50);
  assert.equal((await login('correct horse', '6.6.6.6')).to, '/login.html?error=locked');
  assert.equal((await login('correct horse', '2.2.2.2')).to, '/'); // you, somewhere else, are not locked out
});

test('signing in correctly clears earlier mistakes', async () => {
  for (let round = 0; round < 2; round++) {
    await Promise.all(Array.from({ length: 9 }, () => login('oops', '3.3.3.3')));
    assert.equal((await login('correct horse', '3.3.3.3')).to, '/');
  }
});

test('the cookie key is random, private, and survives a restart', () => {
  const file = path.join(t.dir, 'session-secret');
  const key = fs.readFileSync(file, 'utf8');
  assert.equal(key.length, 64);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const [, sid, sig] = decodeURIComponent(me.split('=')[1]).match(/^s:([^.]+)\.(.+)$/);
  assert.equal(sig, crypto.createHmac('sha256', key).update(sid).digest('base64').replace(/=+$/, ''));
  // The saved sessions can't be turned back into a cookie.
  const saved = fs.readFileSync(path.join(t.dir, 'sessions.json'), 'utf8');
  assert.ok(!saved.includes(sid));
  assert.equal(fs.statSync(path.join(t.dir, 'sessions.json')).mode & 0o777, 0o600);
});

test('changing the password signs out other devices, but not this one', async () => {
  const other = (await login('correct horse', '4.4.4.4')).cookie;
  const r = await post('/api/account/password', { current: 'correct horse', next: 'new password 1' }, { cookie: me });
  assert.equal(r.status, 200);
  const fresh = r.headers.get('set-cookie').split(';')[0];
  assert.deepEqual([await status(fresh), await status(me), await status(other)], [200, 401, 401]);
  me = fresh;
});

test('"Remember me" lasts 30 days; without it the cookie ends with the browser, or after a day', async () => {
  const days = () => { const s = Object.values(JSON.parse(fs.readFileSync(path.join(t.dir, 'sessions.json')))).at(-1); return (s.until - Date.now()) / t.day; };
  const sign = (extra) => post('/login', { username: 'cameron', password: 'new password 1', ...extra }, { 'x-real-ip': '7.7.7.7' });
  const lasts = (r) => (Date.parse(/Expires=([^;]+)/.exec(r.headers.get('set-cookie'))?.[1]) - Date.now()) / t.day;
  const on = await sign({ remember: '1' });
  assert.ok(lasts(on) > 29.9 && days() > 29.9);
  const off = await sign({});
  assert.doesNotMatch(off.headers.getSetCookie()[0], /Max-Age|Expires/);
  assert.ok(days() <= 1);
  // Changing the password keeps the choice made on that device.
  let current = 'new password 1';
  for (const want of [true, false]) {
    const cookie = (await sign({ password: current, ...(want && { remember: '1' }) })).headers.get('set-cookie').split(';')[0];
    const next = current + 'x';
    const changed = await post('/api/account/password', { current, next }, { cookie });
    assert.equal(/Expires/.test(changed.headers.get('set-cookie')), want);
    current = next; me = changed.headers.get('set-cookie').split(';')[0];
  }
});

test('an admin reset signs that person out', async () => {
  const sam = await (await post('/api/users', { username: 'sam', password: 'blue canoe trip' }, { cookie: me })).json();
  const hers = (await login('blue canoe trip', '5.5.5.5', 'sam')).cookie;
  assert.equal(await status(hers), 200);
  await post(`/api/users/${sam.id}/password`, { password: 'another one 1' }, { cookie: me });
  assert.equal(await status(hers), 401);
});

test('malformed requests get an error, and the app keeps running', async () => {
  const form = (fields) => { const fd = new FormData(); fd.append('video', new Blob(['v'], { type: 'video/mp4' }), 'v.mp4'); for (const [k, v] of fields) fd.append(k, v); return fd; };
  const up = (fields) => t.realFetch(t.BASE + '/api/posts', { method: 'POST', headers: { cookie: me }, body: form(fields) }).then((r) => r.status);
  assert.equal(await up([['channels', '{"a":1}']]), 400);
  assert.equal(await up([['channels', '["constructor"]']]), 400);
  assert.equal(await up([['channels', '["youtube"]'], ['title', 'a'], ['title', 'b'], ['youtubePrivacy', 'public']]), 400); // the same field twice
  assert.equal(await up([['channels', '["youtube"]'], ['title', 'a'], ['youtubePrivacy', 'nonsense']]), 400);
  assert.equal(await up([['channels', '["youtube"]'], ['title', 'a'], ['youtubePrivacy', 'public']]), 200);
  assert.equal((await post('/api/posts', 'x', { cookie: me, 'content-type': 'multipart/form-data; boundary=zz' })).status >= 400, true);
  const bad = await post('/api/videos/mark', '{not json', { cookie: me });
  assert.equal(bad.status, 400);
  assert.ok((await bad.json()).error);
  assert.equal((await t.realFetch(t.BASE + '/auth/constructor', { headers: { cookie: me } })).status, 404);
  assert.equal((await t.realFetch(t.BASE + '/api/status', { headers: { cookie: 'crosspost=%E0%A4%A; cp_session=%E0%A4%A' } })).status, 401);
  assert.ok((await t.realFetch(t.BASE + '/%E0%A4%A', { headers: { cookie: me } })).status < 500);
  await t.wait(300);
  assert.equal(await status(me), 200);
});
