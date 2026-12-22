// User accounts: each user has their own connected channels and posts.
const crypto = require('crypto');
const argon2 = require('@node-rs/argon2');
const { state, save } = require('./db');

// Argon2id, OWASP's first choice, with its recommended cost: 19 MiB of memory, 2 passes.
const COST = { algorithm: argon2.Algorithm.Argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 };
const hashPassword = (pw) => argon2.hashSync(String(pw), COST);

function checkPassword(pw, stored) {
  if (!stored || typeof pw !== 'string' || pw.length > 200) return false;
  if (stored.startsWith('$argon2')) { try { return argon2.verifySync(stored, pw); } catch { return false; } }
  // Saved before version 2.8 (scrypt). Replaced the next time that person signs in: see upgradePassword.
  const [salt, hash] = stored.split(':');
  const a = crypto.scryptSync(String(pw || ''), salt, 32);
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const MIN = 12;
function checkNew(password, username) {
  const pw = String(password || '');
  if (pw.length < MIN) throw new Error(`Password must be at least ${MIN} characters. A few unrelated words work well.`);
  const name = username.split('@')[0]; // the first part, when it's an email address
  if (name.length > 2 && pw.toLowerCase().includes(name)) throw new Error('Leave your username out of your password');
  if (new Set(pw.toLowerCase()).size < 5) throw new Error('That password is too easy to guess');
}

// Called with a password that was just checked.
function upgradePassword(user, pw) {
  if (user.pass.startsWith('$argon2')) return;
  user.pass = hashPassword(pw);
  save();
}

const clean = (name) => String(name || '').trim().toLowerCase();
const validName = (name) => /^[a-z0-9._-]{2,32}$/.test(name);
const validEmail = (name) => name.length <= 254 && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(name);
const RESERVED = ['admin', 'administrator', 'crosspost', 'support', 'help'];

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

function createUser(username, password, { signedUp = false } = {}) {
  const name = clean(username);
  if (!validName(name) && !validEmail(name)) throw new Error('Use an email address, or a username of 2–32 letters, numbers, . _ or -');
  if (byName(name) || (signedUp && RESERVED.includes(name))) throw new Error('That username or email is taken');
  checkNew(password, name);
  const u = { id: crypto.randomUUID(), username: name, pass: hashPassword(password), admin: false, createdAt: new Date().toISOString(), ...(signedUp && { signedUp }) };
  state.users.push(u);
  save();
  return u;
}

function setPassword(user, password) {
  checkNew(password, user.username);
  user.pass = hashPassword(password);
  user.session = (user.session || 0) + 1; // signs out every device that used the old password
  save();
}

// ---- Creating your own account from the homepage ----
const MAX_USERS = Number(process.env.MAX_USERS) || 99; // Google allows an unverified app fewer than 100 users
const signUpsOn = () => state.signUps?.on !== false;
const signUpsOpen = () => signUpsOn() && state.users.length < MAX_USERS;
function setSignUps(on) { state.signUps = { on }; save(); }

// The privacy policy and terms people have to agree to. Change the date when what they say changes.
const POLICY = '2026-12-21-comments';
const agreed = (u) => u.accepted?.version === POLICY;
function agree(u) { u.accepted = { version: POLICY, at: new Date().toISOString() }; save(); }
function signOutEverywhere(u) { u.session = (u.session || 0) + 1; save(); }

module.exports = { upgradePassword, signUpsOn, signUpsOpen, setSignUps, MAX_USERS, hashPassword, POLICY, agreed, agree, signOutEverywhere, ensureUsers, byId, byName, firstAdmin, publicUser, createUser, setPassword, checkPassword };
