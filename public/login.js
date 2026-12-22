const $ = (id) => document.getElementById(id);
const query = new URLSearchParams(location.search);
const error = query.get('error'), atCode = query.get('step') === 'code';
const LOCKED = 'Too many wrong tries. Wait 15 minutes, then try again.';
if (error === 'locked') $('err').textContent = LOCKED;
if (error === 'closed') $('err').textContent = 'New accounts are closed right now.';
if (error === 'late') $('err').textContent = 'That took too long. Sign in again.';
$('err').hidden = !error;
$('codeErr').hidden = !error;
$('codeErr').textContent = error === 'locked' ? LOCKED : "That code isn't right, or was already used. Try the next one.";
$('form').hidden = atCode;
$('codeForm').hidden = !atCode;

// Remember me also fills in your username next time (never the password).
try {
  if (localStorage.getItem('crosspost.remember') === 'off') $('remember').checked = false;
  $('username').value = localStorage.getItem('crosspost.username') || '';
} catch {}
(atCode ? $('code') : $('username').value ? $('password') : $('username')).focus();
$('form').addEventListener('submit', () => {
  const on = $('remember').checked;
  try {
    localStorage.setItem('crosspost.remember', on ? 'on' : 'off');
    if (on) localStorage.setItem('crosspost.username', $('username').value.trim());
    else localStorage.removeItem('crosspost.username');
  } catch {}
});
