// Simple single-password login using a signed, HttpOnly cookie.
// Enabled whenever APP_PASSWORD is set (required when the app is online).
const crypto = require('crypto');

const COOKIE = 'cp_session';
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // stay signed in for 30 days

const enabled = () => !!process.env.APP_PASSWORD;
const secret = () => process.env.SESSION_SECRET || crypto.createHash('sha256').update('crosspost:' + process.env.APP_PASSWORD).digest('hex');

function sign(value) {
  return crypto.createHmac('sha256', secret()).update(value).digest('base64url');
}

function makeToken() {
  const expires = String(Date.now() + MAX_AGE_MS);
  return `${expires}.${sign(expires)}`;
}

function validToken(token) {
  if (!token) return false;
  const [expires, sig] = token.split('.');
  if (!expires || !sig) return false;
  const expected = sign(expires);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
  return Number(expires) > Date.now();
}

function readCookie(req) {
  const raw = req.headers.cookie || '';
  const m = raw.split(';').map((s) => s.trim()).find((s) => s.startsWith(COOKIE + '='));
  return m ? decodeURIComponent(m.slice(COOKIE.length + 1)) : null;
}

function passwordMatches(input) {
  const a = crypto.createHash('sha256').update(String(input || '')).digest();
  const b = crypto.createHash('sha256').update(process.env.APP_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

function install(app, { secureCookies }) {
  if (!enabled()) return;

  const cookieAttrs = `Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE_MS / 1000}${secureCookies ? '; Secure' : ''}`;

  app.post('/login', async (req, res) => {
    if (!passwordMatches(req.body.password)) {
      await new Promise((r) => setTimeout(r, 1000)); // slow down guessing
      return res.redirect('/login.html?error=1');
    }
    res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(makeToken())}; ${cookieAttrs}`);
    res.redirect('/');
  });

  app.post('/logout', (req, res) => {
    res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureCookies ? '; Secure' : ''}`);
    res.redirect('/login.html');
  });

  // Everything else requires a valid session.
  app.use((req, res, next) => {
    const open = ['/login.html', '/login', '/styles.css', '/health'];
    if (open.includes(req.path)) return next();
    if (validToken(readCookie(req))) return next();
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Signed out — refresh the page' });
    res.redirect('/login.html');
  });
}

module.exports = { install, enabled };
