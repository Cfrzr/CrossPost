// Username + password login using a signed, HttpOnly cookie that carries the user id.
// Login is required whenever APP_PASSWORD is set (always, when online).
// Without APP_PASSWORD (running on your own computer) everyone is the admin user.
const crypto = require('crypto');
const users = require('./users');

const COOKIE = 'cp_session';
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // stay signed in for 30 days

const enabled = () => !!process.env.APP_PASSWORD;
const secret = () => process.env.SESSION_SECRET || crypto.createHash('sha256').update('crosspost:' + process.env.APP_PASSWORD).digest('hex');
const sign = (value) => crypto.createHmac('sha256', secret()).update(value).digest('base64url');

function makeToken(userId) {
  const payload = `${userId}.${Date.now() + MAX_AGE_MS}`;
  return `${payload}.${sign(payload)}`;
}

function userFromToken(token) {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [userId, expires, sig] = parts;
  const expected = sign(`${userId}.${expires}`);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  if (Number(expires) < Date.now()) return null;
  return users.byId(userId) || null; // deleted users are signed out
}

function readCookie(req) {
  const raw = req.headers.cookie || '';
  const m = raw.split(';').map((s) => s.trim()).find((s) => s.startsWith(COOKIE + '='));
  return m ? decodeURIComponent(m.slice(COOKIE.length + 1)) : null;
}

function install(app, { secureCookies }) {
  if (!enabled()) {
    app.use((req, res, next) => { req.user = users.firstAdmin(); next(); });
    return;
  }

  const attrs = (maxAge) => `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secureCookies ? '; Secure' : ''}`;

  app.post('/login', async (req, res) => {
    const user = users.byName(req.body.username);
    if (!user || !users.checkPassword(req.body.password, user.pass)) {
      await new Promise((r) => setTimeout(r, 1000)); // slow down guessing
      return res.redirect('/login.html?error=1');
    }
    res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(makeToken(user.id))}; ${attrs(MAX_AGE_MS / 1000)}`);
    res.redirect('/');
  });

  app.post('/logout', (req, res) => {
    res.setHeader('Set-Cookie', `${COOKIE}=; ${attrs(0)}`);
    res.redirect('/login.html');
  });

  // Everything else requires a signed-in user.
  app.use((req, res, next) => {
    const open = ['/login.html', '/login', '/styles.css', '/health', '/manifest.webmanifest', '/sw.js'];
    if (open.includes(req.path) || req.path.startsWith('/icons/')) return next();
    const user = userFromToken(readCookie(req));
    if (user) { req.user = user; return next(); }
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Signed out. Refresh the page.' });
    res.redirect('/login.html');
  });
}

module.exports = { install, enabled };
