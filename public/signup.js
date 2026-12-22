const $ = (id) => document.getElementById(id);
$('username').focus();
$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('err').hidden = true;
  $('go').disabled = true;
  try {
    const res = await fetch('/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: $('username').value, password: $('password').value, agree: $('agree').checked, website: $('website').value,
        captcha: document.querySelector('[name="cf-turnstile-response"]')?.value || undefined }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok) return location.replace('/');
    $('err').textContent = body.error || 'Something went wrong. Try again.';
  } catch { $('err').textContent = "Couldn't reach Crosspost. Check your connection and try again."; }
  window.turnstile?.reset(); // each answer works once, so a second try needs a new one
  $('err').hidden = false;
  $('go').disabled = false;
});
