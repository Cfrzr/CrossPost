// Browser protections sent with every page, and a check that changes come from Crosspost's own pages.
const captcha = require('./captcha');

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com", // inline: the width of progress bars
  'font-src https://fonts.gstatic.com',
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

// Only the create-account page may load anything from Cloudflare, and only when the human check is on.
const withCaptcha = CSP.replace("script-src 'self'", `script-src 'self' ${captcha.HOST}; frame-src ${captcha.HOST}`);

function headers(https) { // https: the site's own HTTPS address, or false when running on your computer
  return (req, res, next) => {
    // Hosts say how the visitor connected. Anything not over HTTPS is sent to the HTTPS address, never answered.
    if (https && req.headers['x-forwarded-proto'] === 'http') return res.redirect(308, new URL(req.originalUrl.replace(/^\/+/, '/'), https).href);
    const csp = captcha.on() && req.path === '/signup.html' ? withCaptcha : CSP;
    res.set({
      'Content-Security-Policy': https ? csp + '; upgrade-insecure-requests' : csp,
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
      'Cross-Origin-Opener-Policy': 'same-origin',
    });
    if (https) res.set('Strict-Transport-Security', 'max-age=31536000');
    if (/^\/(api|auth)\//i.test(req.path)) res.set('Cache-Control', 'no-store');
    next();
  };
}

// Another website can make your browser send a request here, but it can't hide where the request came from.
function sameSite(baseUrl) {
  const own = new URL(baseUrl).origin;
  return (req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const { origin, host } = req.headers;
    let ok = req.headers['sec-fetch-site'] !== 'cross-site';
    if (origin && origin !== own) { try { ok &&= new URL(origin).host === host; } catch { ok = false; } }
    if (ok) return next();
    res.status(403).json({ error: 'That request came from another website, so Crosspost ignored it.' });
  };
}

module.exports = { headers, sameSite };
