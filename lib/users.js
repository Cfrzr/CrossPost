// User accounts: each user has their own connected channels and posts.
const crypto = require('crypto');
const { state, save } = require('./db');

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(String(pw), salt, 32).toString('hex')}`;
}

function checkPassword(pw, stored) {
  if (!stored) return false;
  const [salt, hash] = stored.split(':');
  const a = crypto.scryptSync(String(pw || ''), salt, 32);
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const clean = (name) => String(name || '').trim().toLowerCase();
const validName = (name) => /^[a-z0-9._-]{2,32}$/.test(name);

// First run (or upgrade from the single-user version): create the admin account
// from ADMIN_USERNAME / APP_PASSWORD and move existing connections + posts to it.
function ensureUsers() {
  state.users ||= [];
  state.connections ||= {};
  if (!state.users.length) {
    const admin = {
      id: crypto.randomUUID(),
      username: clean(process.env.ADMIN_USERNAME) || 'cameron',
      pass: process.env.APP_PASSWORD ? hashPassword(process.env.APP_PASSWORD) : null,
      admin: true,
      createdAt: new Date().toISOString(),
    };
    state.users.push(admin);
    const c = state.connections;
    if (c.youtube || c.meta || c.tiktok) {
      state.connections = { [admin.id]: { youtube: c.youtube, meta: c.meta, tiktok: c.tiktok } };
    }
    for (const p of state.posts) p.userId ||= admin.id;
    save();
  }
  // A local (no-password) install that later goes online: give the admin the APP_PASSWORD.
  const admin = state.users.find((u) => u.admin);
  if (admin && !admin.pass && process.env.APP_PASSWORD) {
    admin.pass = hashPassword(process.env.APP_PASSWORD);
    save();
  }
}

const byId = (id) => state.users.find((u) => u.id === id);
const byName = (name) => state.users.find((u) => u.username === clean(name));
const firstAdmin = () => state.users.find((u) => u.admin);
// `session` changes with the password and `pass` is a hash: neither ever leaves the server.
const publicUser = (u) => ({ id: u.id, username: u.username, admin: !!u.admin, createdAt: u.createdAt });

function createUser(username, password) {
  const name = clean(username);
  if (!validName(name)) throw new Error('Username: 2–32 characters, letters, numbers, . _ or -');
  if (byName(name)) throw new Error('That username is taken');
  if (String(password || '').length < 8) throw new Error('Password must be at least 8 characters');
  const u = { id: crypto.randomUUID(), username: name, pass: hashPassword(password), admin: false, createdAt: new Date().toISOString() };
  state.users.push(u);
  save();
  return u;
}

function setPassword(user, password) {
  if (String(password || '').length < 8) throw new Error('Password must be at least 8 characters');
  user.pass = hashPassword(password);
  user.session = (user.session || 0) + 1; // signs out every device that used the old password
  save();
}

module.exports = { ensureUsers, byId, byName, firstAdmin, publicUser, createUser, setPassword, checkPassword };
