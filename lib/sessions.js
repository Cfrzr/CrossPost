// Who is signed in, kept on the server (express-session does the cookies; this is where it stores sessions).
//
// The browser only holds a random, signed id. Only a fingerprint of that id is saved here, so a copy of this file
// can't be used to sign in. Signing out deletes the session, so an old cookie is worth nothing afterwards.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const session = require('express-session');
const { DATA_DIR } = require('./db');

const FILE = path.join(DATA_DIR, 'sessions.json');
const HALF_DONE_MS = 10 * 60_000;
const mark = (sid) => crypto.createHash('sha256').update(sid).digest('hex');

let all = {}; // fingerprint → the session. A damaged file only means signing in again.
try { all = Object.assign(Object.create(null), JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch { all = Object.create(null); }

function write() {
  const now = Date.now();
  for (const [k, s] of Object.entries(all)) if (!(s.until > now)) delete all[k];
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(FILE + '.tmp', JSON.stringify(all), { mode: 0o600 });
  fs.renameSync(FILE + '.tmp', FILE);
}

class Store extends session.Store {
  get(sid, cb) {
    const s = all[mark(sid)];
    cb(null, s && s.until > Date.now() ? JSON.parse(JSON.stringify(s)) : null);
  }
  set(sid, s, cb) {
    try { all[mark(sid)] = { ...JSON.parse(JSON.stringify(s)), until: s.until || Date.now() + HALF_DONE_MS }; write(); cb?.(null); } catch (e) { cb?.(e); }
  }
  destroy(sid, cb) {
    try { if (all[mark(sid)]) { delete all[mark(sid)]; write(); } cb?.(null); } catch (e) { cb?.(e); }
  }
}

function forgetUser(userId) {
  for (const [k, s] of Object.entries(all)) if (s.user === userId) delete all[k];
  write();
}

module.exports = { Store, forgetUser };
