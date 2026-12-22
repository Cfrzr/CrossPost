// The homepage demo: looks like posting, sends nothing.
const $ = (id) => document.getElementById(id);
const NAMES = { youtube: 'YouTube', facebook: 'Facebook', instagram: 'Instagram', tiktok: 'TikTok' };
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
const picked = () => [...$('demoChips').querySelectorAll('input:checked')].map((i) => i.value);
let timer = null, finished = false;
const rowsFor = (channels, text) => channels.map((c) => `<li><span class="badge logo sm"><img src="/icons/brands/${c}.png" alt="" /></span>
    <span class="name">${NAMES[c]}</span><div class="progress"><div class="bar"></div></div><span class="mono">${text}</span></li>`).join('');

function lock(on) { for (const el of $('demo').querySelectorAll('input, button')) el.disabled = on; }
function reset() {
  finished = false;
  $('demoList').innerHTML = rowsFor(picked(), 'Ready');
  $('demoSay').textContent = '';
  $('demoGo').textContent = 'Post now';
}

$('demoChips').addEventListener('change', (e) => {
  e.target.closest('.chip').classList.toggle('checked', e.target.checked);
  reset();
});

$('demo').addEventListener('submit', (e) => {
  e.preventDefault();
  if (finished) return reset();
  const channels = picked();
  if (!channels.length) { $('demoSay').textContent = 'Pick at least one channel.'; return; }
  clearInterval(timer);
  lock(true);
  $('demoSay').textContent = `Posting “${$('demoText').value.trim() || 'Untitled'}”`;
  $('demoList').innerHTML = rowsFor(channels, '0%');
  const rows = [...$('demoList').children].map((li, i) => ({ li, at: 0, step: calm ? 100 : 4 + ((i * 3) % 5) }));
  timer = setInterval(() => {
    for (const r of rows) {
      if (r.at >= 100) continue;
      r.at = Math.min(100, r.at + r.step);
      r.li.querySelector('.bar').style.width = r.at + '%';
      r.li.querySelector('.mono').textContent = r.at < 100 ? r.at + '%' : 'Posted';
      if (r.at === 100) r.li.querySelector('.progress').classList.add('done');
    }
    if (rows.some((r) => r.at < 100)) return;
    clearInterval(timer);
    lock(false);
    finished = true;
    $('demoSay').textContent = channels.length === 1 ? `Done. It's on ${NAMES[channels[0]]}.` : `Done. One upload, ${channels.length} channels.`;
    $('demoGo').textContent = 'Start over';
  }, 120);
});

reset();
