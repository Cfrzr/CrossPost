// Disk space: upload limits, the low-space warning, and cleaning up videos nobody needs any more.
const fs = require('fs');
const path = require('path');
const { state, save, DATA_DIR } = require('./db');

const MB = 1024 * 1024;
const DAY = 24 * 60 * 60_000;
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const MAX_UPLOAD = (Number(process.env.MAX_UPLOAD_MB) || 1024) * MB; // 1 GB is also Facebook's limit
const RESERVE = 50 * MB;       // always left free, so Crosspost can still save its own data
const KEEP_FAILED = 14 * DAY;  // videos of failed posts, kept for Retry
const KEEP_ORPHANS = DAY;      // files no post refers to, e.g. an upload that was cut off

// { free, total } in bytes, or null when the disk can't be measured.
function space() {
  try { const s = fs.statfsSync(DATA_DIR); return { free: s.bavail * s.bsize, total: s.blocks * s.bsize }; } catch { return null; }
}

function info() {
  const s = module.exports.space();
  if (!s) return { maxUpload: MAX_UPLOAD, room: null, low: false };
  const room = Math.max(0, s.free - RESERVE);
  return { maxUpload: MAX_UPLOAD, room, free: s.free, total: s.total, low: s.free < Math.min(1024 * MB, s.total * 0.2) };
}

const size = (b) => (b >= 1024 * MB ? (b / 1024 / MB).toFixed(1) + ' GB' : Math.round(b / MB) + ' MB');

// Why a file of this size can't be accepted, or null if it can.
function refuse(bytes) {
  const { maxUpload, room } = info();
  if (bytes > maxUpload) return { status: 413, error: `That file is too big. The limit is ${size(maxUpload)}.` };
  if (room !== null && bytes > room) return { status: 507, error: `Crosspost's storage is almost full (${size(room)} left). Remove failed posts you no longer need, or add space in Railway.` };
  return null;
}

// People who created their own account share the space: a quarter of it each at most, so nobody can fill it for everyone.
function infoFor(user) {
  const all = info();
  if (!user.signedUp || !all.total) return all;
  let used = 0;
  for (const p of state.posts) if (p.userId === user.id) for (const f of [p.video, p.thumbnail]) if (f) try { used += fs.statSync(f.path).size; } catch { /* already cleaned up */ }
  return { ...all, room: Math.min(all.room, Math.max(0, all.total / 4 - used)) };
}
function refuseFor(user, bytes) {
  const no = refuse(bytes);
  if (no || !user.signedUp) return no;
  const { room } = infoFor(user);
  if (room === null || bytes <= room) return null;
  return { status: 507, error: `You have ${size(room)} of space left. Videos are cleared once they're posted, so wait for scheduled posts to go out, or remove some.` };
}

function sweep(isRunning) {
  const now = Date.now();
  const needed = new Set();
  let removed = 0;
  for (const post of state.posts) {
    const files = [post.video, post.thumbnail].filter(Boolean);
    const over = ['failed', 'partial'].includes(post.status) && !isRunning(post.id)
      && now - Date.parse(post.finishedAt || post.startedAt || post.createdAt) > KEEP_FAILED;
    if (!over) { for (const f of files) needed.add(path.basename(f.path)); continue; }
    for (const f of files) if (fs.existsSync(f.path)) { fs.rmSync(f.path, { force: true }); removed++; post.filesExpired = true; }
  }
  for (const name of fs.readdirSync(UPLOAD_DIR)) {
    if (needed.has(name)) continue;
    const file = path.join(UPLOAD_DIR, name);
    try { if (now - fs.statSync(file).mtimeMs > KEEP_ORPHANS) { fs.rmSync(file, { force: true }); removed++; } } catch { /* already gone */ }
  }
  if (removed) save();
  return removed;
}

function start(isRunning) {
  const go = () => { try { sweep(isRunning); } catch (e) { console.error('[storage]', e); } };
  setTimeout(go, 60_000);
  setInterval(go, 60 * 60_000);
}

module.exports = { UPLOAD_DIR, space, info, infoFor, refuse, refuseFor, sweep, start };
