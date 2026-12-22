// Small JSON-file store with crash-safe writes and rolling backups.
//
//   db.json                    → the live data
//   backups/db-YYYY-MM-DD.json → refreshed hourly while the app is in use, last 7 days kept
//
// A damaged db.json is never overwritten: it is set aside as db.damaged-<time>.json and the newest
// good backup is used instead. With no usable backup the app refuses to start.
//
// Channel logins and two-step secrets are encrypted in every one of these files (`sealed`, see lib/vault.js).
const fs = require('fs');
const path = require('path');
const vault = require('./vault');

// Railway replaces the app's own disk on every deploy; only an attached volume is kept. Railway says where the
// volume is, so use it even when DATA_DIR is missing or points somewhere else by mistake.
function whereToSave(env) {
  const wanted = String(env.DATA_DIR || '').trim();
  const volume = String(env.RAILWAY_VOLUME_MOUNT_PATH || '').trim();
  const onRailway = !!(env.RAILWAY_PROJECT_ID || env.RAILWAY_ENVIRONMENT_ID || env.RAILWAY_ENVIRONMENT || volume);
  if (volume) {
    const inside = wanted && !path.relative(volume, path.resolve(wanted)).startsWith('..');
    return { dir: inside ? path.resolve(wanted) : volume, temporary: false };
  }
  return { dir: wanted || path.join(__dirname, '..', 'data'), temporary: onRailway };
}
const { dir: DATA_DIR, temporary } = whereToSave(process.env);
const FILE = path.join(DATA_DIR, 'db.json');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const KEEP_BACKUPS = 7;
const BACKUP_EVERY_MS = 60 * 60 * 1000;

const SECRET = ['connections', 'totp'];
const LOCKED = 'the channel logins in it are encrypted with a key Crosspost doesn\'t have';

function parse(text) {
  const data = JSON.parse(text);
  if (data?.sealed) {
    const open = vault.unlock(DATA_DIR, data.sealed);
    if (!open && process.env.RESET_LOGINS !== '1') throw Object.assign(new Error(LOCKED), { locked: true });
    delete data.sealed;
    Object.assign(data, open || { connections: {}, totp: {} });
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.posts) || !data.connections || typeof data.connections !== 'object') {
    throw new Error('the contents are not Crosspost data');
  }
  return data;
}
function serialize(data) {
  const secrets = Object.fromEntries(SECRET.map((k) => [k, data[k] || {}]));
  return JSON.stringify({ ...data, connections: {}, totp: undefined, sealed: vault.lock(DATA_DIR, secrets) }, null, 2);
}

const backupFiles = () => {
  try { return fs.readdirSync(BACKUP_DIR).filter((f) => /^db-\d{4}-\d\d-\d\d\.json$/.test(f)).sort().reverse(); } catch { return []; }
};

let restored = null; // { from, damagedFile } when this start had to fall back to a backup

function load() {
  let text = null, problem = null;
  try {
    text = fs.readFileSync(FILE, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e; // e.g. no permission: stop rather than risk starting empty
    if (!backupFiles().length) return { connections: {}, posts: [] }; // genuinely the first run
    problem = 'db.json is missing';
  }
  if (text !== null) {
    try { return parse(text); } catch (e) {
      if (e.locked) {
        console.error(`\n  Refusing to start: ${LOCKED}.\n  Nothing has been changed. Put back the ENCRYPTION_KEY variable (or the data-key file) that was used before.`
          + '\n  If it\'s gone for good, set RESET_LOGINS=1 for one start: everyone reconnects their channels, and two-step sign-in is turned off.\n');
        process.exit(1);
      }
      problem = 'db.json is damaged (' + e.message + ')';
    }
  }

  let damagedFile = null;
  if (text !== null) {
    damagedFile = `db.damaged-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    fs.copyFileSync(FILE, path.join(DATA_DIR, damagedFile));
  }
  for (const name of backupFiles()) {
    try {
      const file = path.join(BACKUP_DIR, name);
      const data = parse(fs.readFileSync(file, 'utf8'));
      restored = { from: fs.statSync(file).mtime.toISOString(), damagedFile };
      console.error(`\n  ${problem}. Restored the backup from ${restored.from}.\n`);
      return data;
    } catch { /* that backup is unusable too: try an older one */ }
  }
  console.error(`\n  Refusing to start: ${problem}, and there is no usable backup.`
    + `\n  Nothing has been overwritten. Repair ${FILE}, or move it away to start fresh.\n`);
  process.exit(1);
}

const state = load();

function writeSafely(file, text) {
  const tmp = file + '.tmp';
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

let lastBackup = 0;
function backup(text) {
  if (Date.now() - lastBackup < BACKUP_EVERY_MS) return;
  lastBackup = Date.now();
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    writeSafely(path.join(BACKUP_DIR, `db-${new Date().toISOString().slice(0, 10)}.json`), text);
    for (const old of backupFiles().slice(KEEP_BACKUPS)) fs.rmSync(path.join(BACKUP_DIR, old), { force: true });
  } catch (e) {
    console.error('[backup] could not write a backup:', e.message);
  }
}

function save() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const text = serialize(state);
  writeSafely(FILE, text);
  backup(text);
}

// Applies a change (a deletion) to the backups too.
function eachBackup(change) {
  for (const name of backupFiles()) {
    const file = path.join(BACKUP_DIR, name);
    try {
      const data = parse(fs.readFileSync(file, 'utf8'));
      change(data);
      writeSafely(file, serialize(data));
    } catch (e) {
      if (e.locked) continue;
      fs.rmSync(file, { force: true }); // unreadable, so of no use as a backup, and it may hold what should be gone
    }
  }
}
// Backups from before logins were encrypted.
function sealBackups() {
  const plain = (f) => { try { return !fs.readFileSync(path.join(BACKUP_DIR, f), 'utf8').includes('"sealed"'); } catch { return false; } };
  if (backupFiles().some(plain)) eachBackup(() => {});
}
// Nothing deleted may live on in an old copy for more than a week.
function pruneOldCopies() {
  const old = Date.now() - KEEP_BACKUPS * 24 * 60 * 60_000;
  const tidy = (dir, names) => { for (const f of names) { const p = path.join(dir, f); if (fs.statSync(p).mtimeMs < old) fs.rmSync(p, { force: true }); } };
  try {
    tidy(DATA_DIR, fs.readdirSync(DATA_DIR).filter((f) => f.startsWith('db.damaged-')));
    tidy(BACKUP_DIR, backupFiles().slice(1)); // always keep the newest
  } catch (e) { console.error('[backup] could not tidy up:', e.message); }
}

// Connections are stored per user: state.connections[userId] = { youtube, meta, tiktok }
function userConn(userId) {
  if (!userId) throw new Error('No user for this action');
  state.connections ||= {};
  return (state.connections[userId] ||= {});
}

module.exports = { whereToSave, temporary, state, save, DATA_DIR, userConn, restored, eachBackup, sealBackups, pruneOldCopies };
