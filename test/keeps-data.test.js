// Accounts and logins survive an update when Railway has a volume, whatever DATA_DIR says, and you're warned when it doesn't.
const { test } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { whereToSave } = require('../lib/db');
const root = path.join(__dirname, '..');
const rail = { RAILWAY_PROJECT_ID: 'p' };

test('where data is saved', () => {
  const app = path.join(root, 'data');
  const cases = [
    [{}, app, false],                                                                        // your own computer
    [{ DATA_DIR: '/srv/x' }, '/srv/x', false],                                               // another host
    [{ ...rail }, app, true], [{ ...rail, DATA_DIR: '/data' }, '/data', true],               // no volume: a folder name doesn't help
    [{ ...rail, RAILWAY_VOLUME_MOUNT_PATH: '/data', DATA_DIR: '/data' }, '/data', false],
    [{ ...rail, RAILWAY_VOLUME_MOUNT_PATH: '/data' }, '/data', false],                       // DATA_DIR forgotten
    [{ ...rail, RAILWAY_VOLUME_MOUNT_PATH: '/app/keep', DATA_DIR: '/data' }, '/app/keep', false], // pointing elsewhere
    [{ ...rail, RAILWAY_VOLUME_MOUNT_PATH: '/data', DATA_DIR: ' /data/app ' }, '/data/app', false],
    [{ ...rail, RAILWAY_VOLUME_MOUNT_PATH: '/data', DATA_DIR: '/database' }, '/data', false],
  ];
  for (const [env, dir, temporary] of cases) assert.deepEqual(whereToSave(env), { dir, temporary }, JSON.stringify(env));
});

// One "deploy": a fresh process, like Railway starts.
async function deploy(env, work) {
  const port = 21000 + Math.floor(Math.random() * 30000), base = `http://127.0.0.1:${port}`;
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(RAILWAY|DATA_DIR|SESSION)/.test(k)));
  const app = spawn(process.execPath, ['server.js'], { cwd: root, stdio: 'ignore', env: { ...clean, PORT: port, APP_PASSWORD: 'correct horse', BASE_URL: 'http://localhost', ...env } });
  try {
    for (let i = 0; ; i++) { try { await fetch(base + '/health'); break; } catch (e) { if (i > 100) throw e; await new Promise((r) => setTimeout(r, 50)); } }
    return await work(async (method, url, body, cookie = '') => {
      const r = await fetch(base + url, { method, redirect: 'manual', headers: { 'content-type': 'application/json', cookie }, body: body && JSON.stringify(body) });
      return { status: r.status, text: await r.text(), cookie: r.headers.getSetCookie()[0]?.split(';')[0], location: r.headers.get('location') };
    });
  } finally { app.kill(); await new Promise((r) => app.once('exit', r)); }
}

test('with a volume, you stay signed in and other people keep their accounts after an update', async () => {
  const env = { ...rail, RAILWAY_VOLUME_MOUNT_PATH: fs.mkdtempSync(path.join(os.tmpdir(), 'crosspost-vol-')), DATA_DIR: '/wrong/place' };
  const me = await deploy(env, async (call) => {
    assert.match((await call('GET', '/health')).text, /storage permanent/);
    const { cookie } = await call('POST', '/login', { username: 'cameron', password: 'correct horse', remember: '1' });
    assert.equal((await call('POST', '/api/users', { username: 'sam', password: 'blue canoe trip' }, cookie)).status, 200);
    return cookie;
  });
  await deploy(env, async (call) => {
    const status = await call('GET', '/api/status', null, me);
    assert.equal(status.status, 200);
    assert.equal(JSON.parse(status.text).temporaryStorage, false);
    assert.deepEqual(JSON.parse((await call('GET', '/api/admin', null, me)).text).users.map((u) => u.username), ['cameron', 'sam']);
    assert.equal((await call('POST', '/login', { username: 'sam', password: 'blue canoe trip' })).location, '/');
  });
});

test('without a volume, only the admin is warned', async () => {
  await deploy({ ...rail, DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'crosspost-tmp-')) }, async (call) => {
    assert.match((await call('GET', '/health')).text, /TEMPORARY/);
    const { cookie } = await call('POST', '/login', { username: 'cameron', password: 'correct horse' });
    await call('POST', '/api/users', { username: 'sam', password: 'blue canoe trip' }, cookie);
    const sam = (await call('POST', '/login', { username: 'sam', password: 'blue canoe trip' })).cookie;
    const warned = async (c) => JSON.parse((await call('GET', '/api/status', null, c)).text).temporaryStorage;
    assert.deepEqual([await warned(cookie), await warned(sam)], [true, false]);
  });
});
