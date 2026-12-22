// Username + password login using a signed, HttpOnly cookie that carries the user id.
// Login is required whenever APP_PASSWORD is set (always, when online).
// Without APP_PASSWORD (running on your own computer) everyone is the admin user.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { DATA_DIR, state, save } = require('./db');
const users = require('./users');
const admin = require('./admin');
const twostep = require('./twostep');

const COOKIE = 'cp_session';
const STEP_COOKIE = 'cp_step';                 // password was right, waiting for the two-step code
const STEP_MS = 10 * 60_000;
const REMEMBER_MS = 30 * 24 * 60 * 60 * 1000; // "Remember me": stay signed in for 30 days
const SHORT_MS = 24 * 60 * 60 * 1000;         // otherwise until the browser closes, a day at most

// Lets an async route report its errors to the error handler instead of stopping the app.
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const NOBODY = users.hashPassword(crypto.randomBytes(16).toString('hex')); // so an unknown username takes as long as a known one

const enabled = () => !!process.env.APP_PASSWORD;

// Cookies are signed with a random key kept next to the data, never with anything derived from a password.
let key = null;
function secret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  if (key) return key;
  const file = path.join(DATA_DIR, 'session-secret');
  try { key = fs.readFileSync(file, 'utf8').trim(); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (!key || key.length < 32) {
    key = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(file, key, { mode: 0o600 });
  }
  return key;
}
const sign = (value) => crypto.createHmac('sha256', secret()).update(value).digest('base64url');

// user.session goes up when the password changes, which makes older cookies invalid.
function makeToken(user, lasts) {
  const payload = `${user.id}.${Date.now() + lasts}.${user.session || 0}`;
  return `${payload}.${sign(payload)}`;
}

function userFromToken(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 4) return null;
  const [userId, expires, session, sig] = parts;
  const expected = sign(`${userId}.${expires}.${session}`);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  if (!(Number(expires) > Date.now())) return null;
  const user = users.byId(userId); // deleted users are signed out
  return user && Number(session) === (user.session || 0) ? user : null;
}

// "step:" keeps this from ever being usable as a login cookie, and the other way round.
function stepToken(user, remember) {
  const payload = [user.id, Date.now() + STEP_MS, user.session || 0, remember ? 1 : 0].join('.');
  return `${payload}.${sign('step:' + payload)}`;
}
function fromStep(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 5) return null;
  const sig = Buffer.from(parts.pop()), want = Buffer.from(sign('step:' + parts.join('.')));
  if (sig.length !== want.length || !crypto.timingSafeEqual(sig, want) || !(Number(parts[1]) > Date.now())) return null;
  const user = users.byId(parts[0]);
  return user && Number(parts[2]) === (user.session || 0) ? { user, remember: parts[3] === '1' } : null;
}

// ---- Recent sign-ins, shown on your Account page ----
function device(agent) {
  const a = String(agent || '');
  const on = /iPhone|iPad/.test(a) ? 'iPhone or iPad' : /Android/.test(a) ? 'Android' : /Windows/.test(a) ? 'Windows' : /Mac OS X/.test(a) ? 'Mac' : /Linux/.test(a) ? 'Linux' : 'unknown device';
  const by = /Edg/.test(a) ? 'Edge' : /Firefox|FxiOS/.test(a) ? 'Firefox' : /Chrome|CriOS/.test(a) ? 'Chrome' : /Safari/.test(a) ? 'Safari' : 'A browser';
  return `${by} on ${on}`;
}
function noteSignIn(req, user) {
  const list = ((state.signIns ||= {})[user.id] ||= []);
  list.unshift({ at: new Date().toISOString(), device: device(req.headers['user-agent']) });
  list.length = Math.min(list.length, 10);
  save();
}

// ---- Wrong passwords: 10 tries, then locked for 15 minutes ----
const MAX_TRIES = 10;
const LOCK_MS = 15 * 60_000;
const tries = new Map(); // who → { count, until }

// Counts a try up front, so many guesses sent at the same moment are all counted. False = locked out.
function allowTry(who) {
  const now = Date.now();
  if (tries.size > 5000) for (const [k, t] of tries) if (t.until < now) tries.delete(k);
  let t = tries.get(who);
  if (!t || t.until < now) tries.set(who, t = { count: 0, until: now + LOCK_MS });
  if (t.count >= MAX_TRIES) return false;
  t.count++;
  if (t.count === MAX_TRIES) t.until = now + LOCK_MS;
  return true;
}
const clearTries = (who) => tries.delete(who);

// Railway sets X-Real-IP itself and replaces any copy a visitor sends.
const visitor = (req) => {
  const ip = String(req.headers['x-real-ip'] || req.socket.remoteAddress || '');
  return ip.includes(':') && !ip.includes('.') ? ip.split(':').slice(0, 4).join(':') : ip; // one home = one IPv6 block
};

// Public pages. The parts about creating an account are left out while that's turned off.
function sendPage(res, name) {
  let html = fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');
  if (!users.signUpsOpen()) html = html.replace(/<!--signup-->[\s\S]*?<!--\/signup-->/g, '');
  res.set('Vary', 'Cookie').set('Cache-Control', 'no-cache').type('html').send(html);
}

// New accounts from one connection: 3 a day.
const DAILY = 3;
const created = new Map(); // who → [times]
function mayCreate(who) {
  const since = Date.now() - 24 * 60 * 60_000;
  for (const [k, times] of created) { const left = times.filter((t) => t > since); if (left.length) created.set(k, left); else created.delete(k); }
  return (created.get(who) || []).length < DAILY;
}

function readCookie(req, name = COOKIE) {
  const raw = req.headers.cookie || '';
  const m = raw.split(';').map((s) => s.trim()).find((s) => s.startsWith(name + '='));
  try { return m ? decodeURIComponent(m.slice(name.length + 1)) : null; } catch { return null; }
}

// ---- An admin looking at someone else's account (see lib/admin.js) ----
// From here on req.user is the person whose account is open, and req.admin the real admin.
const LEAVE = ['/api/admin/return', '/logout'];
const NEVER = ['/api/account', '/auth/', '/api/connections/']; // stays with the owner, whatever the mode
const BEFORE_AGREEING = ['/api/account/', '/api/admin/', '/api/users', '/api/notice/'];

function openAccount(req, res, next) {
  const open = admin.opened(sign, req.user, readCookie(req, admin.COOKIE));
  if (open) { req.admin = req.user; req.user = open.user; req.changes = open.changes; }
  else admin.seen(req.user);

  if (LEAVE.includes(req.path)) return next();
  // A tab left open from before an account was opened (or closed) must not post to the wrong person's channels.
  const shown = req.headers['x-account'];
  // Nothing may be connected, posted or changed before someone has agreed to the current policy and terms.
  const where = req.path.toLowerCase();
  const starting = /^\/auth\/[^/]+\/?$/.test(where);
  const reading = ['GET', 'HEAD'].includes(req.method);
  if (shown && shown !== req.user.id) return res.status(409).json({ error: 'This tab is showing a different account. Refresh the page.', wrongAccount: true });
  if (enabled() && !users.agreed(req.user) && (starting || (!reading && !BEFORE_AGREEING.some((p) => where.startsWith(p))))) {
    const error = open ? `${req.user.username} hasn't agreed to the privacy policy and terms yet.` : 'Agree to the privacy policy and terms first.';
    return starting ? res.redirect('/?error=' + encodeURIComponent(error)) : res.status(403).json({ error });
  }
  if (!open) return next();

  // Express ignores letter case in addresses, so compare the same way.
  const never = NEVER.some((p) => where.startsWith(p)) && where.replace(/\/$/, '') !== '/api/account/access';
  if (never) {
    const error = `Only ${req.user.username} can change their sign-in and account, or connect and disconnect channels.`;
    return where.startsWith('/auth/') ? res.redirect('/?error=' + encodeURIComponent(error)) : res.status(403).json({ error });
  }
  if (!reading && !req.changes && where !== '/api/admin/changes') {
    return res.status(403).json({ error: `You're only viewing ${req.user.username}'s account. Click “Allow changes” at the top first.` });
  }
  next();
}

function install(app, { secureCookies }) {
  const attrs = `Path=/; HttpOnly; SameSite=Lax${secureCookies ? '; Secure' : ''}`;
  const stepGone = `${STEP_COOKIE}=; ${attrs}; Max-Age=0`;
  const closeCookie = `${admin.COOKIE}=; ${attrs}; Max-Age=0`;
  module.exports.open = (res, by, user, changes) => res.append('Set-Cookie', `${admin.COOKIE}=${encodeURIComponent(admin.token(sign, by, user, changes))}; ${attrs}`);
  module.exports.close = (res) => res.append('Set-Cookie', closeCookie);

  if (!enabled()) {
    app.use((req, res, next) => { req.user = users.firstAdmin(); openAccount(req, res, next); });
    return;
  }

  const signIn = (res, user, remember) => res.append('Set-Cookie',
    `${COOKIE}=${encodeURIComponent(makeToken(user, remember ? REMEMBER_MS : SHORT_MS))}; ${attrs}${remember ? `; Max-Age=${REMEMBER_MS / 1000}` : ''}`);
  // A new cookie for this device after a password change, remembered only if the old one was.
  module.exports.renew = (req, res) => signIn(res, req.user, Number(readCookie(req)?.split('.')[1]) - Date.now() > SHORT_MS);

  app.post('/login', wrap(async (req, res) => {
    const who = visitor(req);
    if (!allowTry(who)) return res.redirect('/login.html?error=locked');
    const user = users.byName(req.body.username);
    if (!users.checkPassword(req.body.password, user?.pass || NOBODY) || !user) {
      await new Promise((r) => setTimeout(r, 1000)); // slow down guessing
      return res.redirect('/login.html?error=1');
    }
    clearTries(who);
    if (twostep.isOn(user.id)) {
      res.append('Set-Cookie', `${STEP_COOKIE}=${stepToken(user, !!req.body.remember)}; ${attrs}; Max-Age=${STEP_MS / 1000}`);
      return res.redirect('/login.html?step=code');
    }
    signIn(res, user, !!req.body.remember);
    noteSignIn(req, user);
    module.exports.close(res);
    res.redirect('/');
  }));

  app.post('/login/code', wrap(async (req, res) => {
    const step = fromStep(readCookie(req, STEP_COOKIE));
    if (!step) return res.redirect('/login.html?error=late');
    const who = 'code:' + step.user.id;
    if (!allowTry(who)) return res.redirect('/login.html?step=code&error=locked');
    if (twostep.isOn(step.user.id) && !twostep.check(step.user.id, req.body.code)) {
      await new Promise((r) => setTimeout(r, 1000));
      return res.redirect('/login.html?step=code&error=code');
    }
    clearTries(who);
    signIn(res, step.user, step.remember);
    noteSignIn(req, step.user);
    module.exports.close(res);
    res.append('Set-Cookie', stepGone);
    res.redirect('/');
  }));

  app.post('/signup', (req, res) => {
    const no = (status, error) => res.status(status).json({ error });
    const who = visitor(req), b = req.body || {};
    if (!users.signUpsOpen()) return no(403, 'New accounts are closed right now.');
    if (b.website) return no(400, 'That didn\'t work. Try again.'); // a hidden field only a robot fills in
    if (!allowTry('signup:' + who)) return no(429, 'Too many tries. Wait 15 minutes, then try again.');
    if (!mayCreate(who)) return no(429, 'Too many new accounts from your connection today. Try again tomorrow.');
    if (typeof b.username !== 'string' || typeof b.password !== 'string') return no(400, 'Fill in both boxes');
    if (b.agree !== true) return no(400, 'Tick the box to agree to the privacy policy and terms');
    let user;
    try { user = users.createUser(b.username, b.password, { signedUp: true }); } catch (e) { return no(400, e.message); }
    created.set(who, [...(created.get(who) || []), Date.now()]);
    clearTries('signup:' + who);
    users.agree(user);
    signIn(res, user, true);
    noteSignIn(req, user);
    module.exports.close(res);
    res.json({ ok: true });
  });

  app.post('/logout', (req, res) => {
    res.setHeader('Set-Cookie', [`${COOKIE}=; ${attrs}; Max-Age=0`, closeCookie]);
    res.redirect('/login.html');
  });

  // Everything else requires a signed-in user.
  app.use((req, res, next) => {
    const open = ['/login.html', '/login', '/login.js', '/theme.js', '/home.js', '/demo.js', '/signup.js', '/styles.css', '/health', '/manifest.webmanifest', '/sw.js'];
    if (req.path === '/login.html') return sendPage(res, 'login.html');
    if (req.path === '/signup.html' && users.signUpsOpen()) return next();
    if (open.includes(req.path) || req.path.startsWith('/icons/')) return next();
    const user = userFromToken(readCookie(req));
    if (user) { req.user = user; return openAccount(req, res, next); }
    // The public homepage. A video shared from a phone goes straight to signing in.
    if (req.path === '/' && !('shared' in req.query)) return sendPage(res, 'home.html');
    if (req.path === '/signup.html') return res.redirect('/login.html?error=closed'); // only gets this far when closed
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Signed out. Refresh the page.' });
    res.redirect('/login.html');
  });
}

module.exports = { sendPage, wrap, install, enabled, allowTry, clearTries, renew: () => {} };
