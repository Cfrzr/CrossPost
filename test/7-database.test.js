// Review item 7: a damaged data file is never replaced with an empty one.
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const root = path.join(__dirname, '..');
const good = JSON.stringify({ connections: { u: { youtube: { account: 'Me' } } }, posts: [{ id: 'p' }], users: [{ id: 'u' }] });
const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), 'crosspost-db-'));
const run = (dir, code) => spawnSync(process.execPath, ['-e', code], { cwd: root, env: { ...process.env, DATA_DIR: dir }, encoding: 'utf8' });
const SHOW = "const d=require('./lib/db');d.save();process.stdout.write(JSON.stringify({s:d.state,r:d.restored}))";
const withBackup = (dir, name = 'db-2026-12-20.json', text = good) => { fs.mkdirSync(path.join(dir, 'backups'), { recursive: true }); fs.writeFileSync(path.join(dir, 'backups', name), text); };

test('first run starts empty', () => {
  const out = JSON.parse(run(folder(), SHOW).stdout);
  assert.deepEqual(out.s.posts, []);
  assert.equal(out.r, null);
});

for (const [name, text] of [['cut short', good.slice(0, -20)], ['empty', ''], ['something else', '[]']]) {
  test(`damaged (${name}) with no backup: refuses to start and leaves the file alone`, () => {
    const dir = folder(), file = path.join(dir, 'db.json');
    fs.writeFileSync(file, text);
    const r = run(dir, SHOW);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Refusing to start/);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
  });
}

test('damaged with a backup: restores it and keeps the damaged file', () => {
  const dir = folder();
  withBackup(dir);
  withBackup(dir, 'db-2026-12-21.json', '{broken'); // a bad backup is passed over
  fs.writeFileSync(path.join(dir, 'db.json'), good.slice(0, -5));
  const out = JSON.parse(run(dir, SHOW).stdout);
  assert.equal(out.s.connections.u.youtube.account, 'Me');
  assert.ok(out.r.from);
  assert.equal(fs.readFileSync(path.join(dir, out.r.damagedFile), 'utf8'), good.slice(0, -5));
});

test('a missing file is restored from the backup too', () => {
  const dir = folder();
  withBackup(dir);
  assert.equal(JSON.parse(run(dir, SHOW).stdout).s.posts.length, 1);
});

test('backups are written, and only 7 are kept', () => {
  const dir = folder();
  fs.writeFileSync(path.join(dir, 'db.json'), good);
  for (let d = 1; d <= 9; d++) withBackup(dir, `db-2020-01-0${d}.json`);
  run(dir, SHOW);
  const files = fs.readdirSync(path.join(dir, 'backups')).sort();
  assert.equal(files.length, 7);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'backups', files.at(-1)), 'utf8')).posts.length, 1);
});

test('after a restore: workflows are paused, overdue posts are not re-sent, and you are told', async () => {
  const t = require('./helper');
  withBackup(t.dir, 'db-2026-12-20.json', JSON.stringify(t.seedData({
    posts: [{ id: 'due', userId: t.USER, status: 'scheduled', createdAt: new Date(t.now - t.day).toISOString(), scheduledAt: new Date(t.now - 60_000).toISOString(), title: 'Due', description: '',
      options: {}, video: { path: '/none', hash: 'h' }, channels: ['youtube'], results: { youtube: { status: 'pending' } } }],
    workflows: [{ id: 'w', userId: t.USER, enabled: true, mode: 'new', destinations: ['youtube'], createdAt: new Date().toISOString(), items: [] }],
  })));
  fs.writeFileSync(path.join(t.dir, 'db.json'), '{"posts": [');
  await t.start();
  assert.ok((await t.get('/api/posts'))[0].results.youtube.uncertain);
  assert.equal((await t.get('/api/workflows'))[0].enabled, false);
  assert.match((await t.get('/api/status')).notice, /restored the backup/);
  assert.equal((await t.api('POST', '/api/notice/dismiss')).status, 200);
  assert.equal((await t.get('/api/status')).notice, null);
});
