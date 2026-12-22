// The human check on the create-account page.
const { test, before } = require('node:test');
const assert = require('node:assert');
const t = require('./helper');
process.env.APP_PASSWORD = 'correct horse';

const asked = [];
let answer = { success: true, action: 'signup' };
const world = global.fetch;
global.fetch = async (url, o) => {
  if (!String(url).startsWith('https://challenges.cloudflare.com/')) return world(url, o);
  asked.push(Object.fromEntries(o.body));
  if (answer === 'down') throw new TypeError('fetch failed');
  return t.json(answer);
};
let n = 0;
const join = async (extra) => {
  const r = await t.realFetch(t.BASE + '/signup', { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': '5.5.5.' + ++n }, body: JSON.stringify({ username: 'person-' + n, password: 'blue canoe trip', agree: true, ...extra }) });
  return [r.status, (await r.json()).error];
};
const page = (p) => t.realFetch(t.BASE + p);
const keys = (site, secret) => { process.env.TURNSTILE_SITE_KEY = site; process.env.TURNSTILE_SECRET_KEY = secret; };
before(async () => { keys('', ''); t.seed({ users: [{ id: t.USER, username: 'cameron', admin: true, pass: null }] }); await t.start(); });

test('without keys nothing changes, and nothing is loaded from Cloudflare', async () => {
  for (const [a, b] of [['', ''], ['site-key', ''], ['', 'secret']]) {
    keys(a, b);
    const r = await page('/signup.html');
    assert.doesNotMatch(await r.text(), /turnstile\/v0|cf-turnstile|<!--captcha/);
    assert.doesNotMatch(r.headers.get('content-security-policy'), /cloudflare/);
  }
  assert.deepEqual(await join(), [200, undefined]);
  assert.equal(asked.length, 0);
});

test('with keys, the page shows it, and only that page may load it', async () => {
  keys('site-key', 'very-secret');
  const r = await page('/signup.html'), html = await r.text();
  assert.match(html, /class="cf-turnstile" data-sitekey="site-key"/);
  assert.match(r.headers.get('content-security-policy'), /script-src 'self' https:\/\/challenges\.cloudflare\.com; frame-src https:\/\/challenges\.cloudflare\.com;/);
  assert.doesNotMatch(html, /very-secret/);
  for (const p of ['/', '/login.html', '/privacy']) assert.doesNotMatch((await page(p)).headers.get('content-security-policy'), /cloudflare/, p);
});

test('no account without a good answer, checked with Cloudflare by the server', async () => {
  const { state } = require('../lib/db');
  const people = () => state.users.length, start = people();
  assert.match((await join())[1], /Verify you are human/);
  assert.equal(asked.length, 0);
  answer = { success: false, 'error-codes': ['timeout-or-duplicate'] };
  assert.equal((await join({ captcha: 'used' }))[0], 400);
  answer = { success: true, action: 'something-else' };
  assert.equal((await join({ captcha: 'other' }))[0], 400);
  answer = 'down';
  assert.match((await join({ captcha: 'x' }))[1], /isn't answering/);
  assert.equal((await join({ captcha: 'x'.repeat(2049) }))[0], 400);
  assert.equal(people(), start);
  answer = { success: true, action: 'signup' };
  assert.deepEqual(await join({ captcha: 'good' }), [200, undefined]);
  assert.equal(people(), start + 1);
  assert.deepEqual(asked.at(-1), { secret: 'very-secret', response: 'good', remoteip: '5.5.5.' + n });
});
