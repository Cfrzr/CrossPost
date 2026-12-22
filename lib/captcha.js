// "Are you human?" on the create-account page: Cloudflare Turnstile. On once both keys are set.
//   TURNSTILE_SITE_KEY    public, goes in the page
//   TURNSTILE_SECRET_KEY  private, only used here to check the answer with Cloudflare
const HOST = 'https://challenges.cloudflare.com';
const siteKey = () => String(process.env.TURNSTILE_SITE_KEY || '').trim();
const secretKey = () => String(process.env.TURNSTILE_SECRET_KEY || '').trim();
const on = () => !!(siteKey() && secretKey());
const state = () => (on() ? 'on' : siteKey() || secretKey() ? 'half' : 'off');

// The widget, put in place of <!--captcha--> on the page.
const html = () => (on() && /^[\w.-]+$/.test(siteKey())
  ? `<div class="cf-turnstile" data-sitekey="${siteKey()}" data-action="signup" data-size="flexible"></div>
      <script src="${HOST}/turnstile/v0/api.js" async defer></script>` : '');

// Why this answer isn't good enough, or null when Cloudflare says it's a person. No answer from Cloudflare is a no.
async function refuse(answer, ip) {
  if (!on()) return null;
  if (!answer) return 'Finish the “Verify you are human” check, then try again.';
  let d;
  try {
    const res = await fetch(HOST + '/turnstile/v0/siteverify', {
      method: 'POST',
      body: new URLSearchParams({ secret: secretKey(), response: answer, remoteip: ip }),
      signal: AbortSignal.timeout(10_000),
    });
    d = await res.json();
  } catch (e) {
    console.error('[captcha]', e.message);
    return 'The human check isn\'t answering right now. Try again in a minute.';
  }
  if (d.success === true && (!d.action || d.action === 'signup')) return null;
  const codes = d['error-codes'] || [];
  if (codes.some((c) => /secret/.test(c))) console.error('[captcha] Cloudflare refused TURNSTILE_SECRET_KEY:', codes.join(', '));
  return 'The human check didn\'t go through. Try it again.';
}

module.exports = { HOST, on, state, html, refuse };
