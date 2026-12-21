const CHANNELS = {
  youtube:   { label: 'YouTube',   short: 'YT', provider: 'youtube' },
  facebook:  { label: 'Facebook',  short: 'f',  provider: 'meta' },
  instagram: { label: 'Instagram', short: 'IG', provider: 'meta' },
  tiktok:    { label: 'TikTok',    short: 'TT', provider: 'tiktok' },
};
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const badge = (ch) => `<span class="badge b-${ch}">${CHANNELS[ch].short}</span>`;

let status = null;
let videoFile = null;
let thumbFile = null;
const selected = new Set(JSON.parse(localStorage.getItem('crosspost.targets') || '["youtube","facebook","instagram","tiktok"]'));

// ---------- Toast ----------
let toastTimer;
function toast(msg, bad = false) {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast' + (bad ? ' bad' : '');
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), bad ? 7000 : 3500);
}

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
  if (res.status === 401) { location.href = '/login.html'; throw new Error('Signed out'); }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

// ---------- Connections ----------
async function loadStatus() {
  status = await api('/api/status');
  $('logoutForm').hidden = !status.passwordProtected;
  renderConnections();
  renderTargets();
}

function renderConnections() {
  const { configured, connections, ready } = status;
  const metaConn = connections.meta;
  const page = metaConn?.pages.find((p) => p.id === metaConn.selectedPageId);

  const tile = (ch) => {
    const prov = CHANNELS[ch].provider;
    const conn = connections[prov];
    let acct = 'Not connected';
    if (ch === 'youtube' || ch === 'tiktok') acct = conn ? conn.account : acct;
    if (ch === 'facebook' && page) acct = page.name;
    if (ch === 'instagram' && metaConn) acct = page?.ig ? '@' + page.ig : 'No IG linked to this Page';

    let btn;
    if (!configured[prov]) btn = `<button disabled title="Add keys to .env">Needs setup</button>`;
    else if (conn) btn = `<button data-disconnect="${prov}">Disconnect</button>`;
    else btn = `<a class="btn" href="/auth/${prov}">Connect</a>`;
    if (ch === 'instagram' && configured.meta) btn = conn ? `<button disabled>Uses Facebook login</button>` : `<a class="btn" href="/auth/meta">Connect</a>`;

    return `<div class="conn ${ready[ch] ? 'on' : ''}">
      <div class="conn-top">${badge(ch)} ${CHANNELS[ch].label} <span class="dot" style="margin-left:auto"></span></div>
      <div class="conn-acct" title="${esc(acct)}">${esc(acct)}</div>
      ${btn}
    </div>`;
  };
  $('connections').innerHTML = Object.keys(CHANNELS).map(tile).join('');

  const picker = $('pagePicker');
  if (metaConn && metaConn.pages.length > 1) {
    picker.hidden = false;
    $('pageSelect').innerHTML = metaConn.pages
      .map((p) => `<option value="${p.id}" ${p.id === metaConn.selectedPageId ? 'selected' : ''}>${esc(p.name)}${p.ig ? ' · @' + esc(p.ig) : ''}</option>`)
      .join('');
  } else picker.hidden = true;
}

$('connections').addEventListener('click', async (e) => {
  const prov = e.target.dataset.disconnect;
  if (!prov || !confirm('Disconnect this account?')) return;
  await api('/api/connections/' + prov, { method: 'DELETE' });
  loadStatus();
});

$('pageSelect').addEventListener('change', async (e) => {
  await api('/api/meta/page', { method: 'POST', body: JSON.stringify({ pageId: e.target.value }) });
  loadStatus();
});

function renderTargets() {
  $('targets').innerHTML = Object.keys(CHANNELS).map((ch) => {
    const ok = status.ready[ch];
    const on = ok && selected.has(ch);
    return `<label class="chip ${on ? 'checked' : ''} ${ok ? '' : 'disabled'}" title="${ok ? '' : 'Connect this channel first'}">
      <input type="checkbox" value="${ch}" ${on ? 'checked' : ''} ${ok ? '' : 'disabled'} /> ${badge(ch)} ${CHANNELS[ch].label}
    </label>`;
  }).join('');
}

$('targets').addEventListener('change', (e) => {
  const ch = e.target.value;
  e.target.checked ? selected.add(ch) : selected.delete(ch);
  localStorage.setItem('crosspost.targets', JSON.stringify([...selected]));
  renderTargets();
});

// ---------- File pickers ----------
function fmtSize(b) { return b > 1e9 ? (b / 1e9).toFixed(2) + ' GB' : (b / 1e6).toFixed(1) + ' MB'; }

function setVideo(file) {
  if (!file || !file.type.startsWith('video/')) return toast('That doesn’t look like a video file', true);
  videoFile = file;
  const v = $('videoPreview');
  v.src = URL.createObjectURL(file);
  v.hidden = false;
  v.onloadeddata = () => { v.currentTime = Math.min(1, v.duration / 2); };
  $('videoMeta').textContent = `${file.name} · ${fmtSize(file.size)}`;
  $('videoMeta').hidden = false;
  $('videoDrop').classList.add('has-file');
}

function setThumb(file) {
  if (file && !/^image\/(png|jpeg)$/.test(file.type)) return toast('Thumbnail must be PNG or JPG', true);
  thumbFile = file || null;
  const img = $('thumbPreview');
  img.hidden = !file;
  $('thumbClear').hidden = !file;
  $('thumbDrop').classList.toggle('has-file', !!file);
  if (file) img.src = URL.createObjectURL(file);
  else $('thumbInput').value = '';
}

function wireDrop(zone, input, setter) {
  input.addEventListener('change', () => input.files[0] && setter(input.files[0]));
  ['dragenter', 'dragover'].forEach((ev) => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach((ev) => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.remove('drag'); }));
  zone.addEventListener('drop', (e) => e.dataTransfer.files[0] && setter(e.dataTransfer.files[0]));
}
wireDrop($('videoDrop'), $('videoInput'), setVideo);
wireDrop($('thumbDrop'), $('thumbInput'), setThumb);
$('thumbClear').addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); setThumb(null); });

// ---------- Caption counter ----------
$('description').addEventListener('input', () => {
  const n = $('description').value.length;
  $('count').textContent = `${n} / 2200`;
  $('count').classList.toggle('over', n > 2200);
});

// ---------- Schedule toggle ----------
function defaultScheduleValue() {
  const d = new Date(Date.now() + 60 * 60 * 1000);
  d.setMinutes(0, 0, 0);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
$('scheduleToggle').addEventListener('change', (e) => {
  const on = e.target.checked;
  $('scheduleAt').hidden = !on;
  if (on && !$('scheduleAt').value) $('scheduleAt').value = defaultScheduleValue();
  $('submitBtn').textContent = on ? 'Schedule' : 'Post now';
});

// ---------- Submit ----------
$('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  const targets = [...selected].filter((c) => status.ready[c]);
  if (!videoFile) return toast('Add a video first', true);
  if (!targets.length) return toast('Pick at least one channel', true);
  if (targets.includes('youtube') && !$('title').value.trim() && !$('description').value.trim()) {
    return toast('YouTube needs a title (or at least a description)', true);
  }

  const fd = new FormData();
  fd.append('video', videoFile);
  if (thumbFile) fd.append('thumbnail', thumbFile);
  fd.append('title', $('title').value);
  fd.append('description', $('description').value);
  fd.append('channels', JSON.stringify(targets));
  fd.append('youtubePrivacy', $('youtubePrivacy').value);
  fd.append('tiktokPrivacy', $('tiktokPrivacy').value);
  if ($('scheduleToggle').checked) {
    const when = new Date($('scheduleAt').value);
    if (isNaN(when) || when < new Date()) return toast('Pick a schedule time in the future', true);
    fd.append('scheduledAt', when.toISOString());
  }

  const btn = $('submitBtn');
  btn.disabled = true;
  $('progress').hidden = false;
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/posts');
  xhr.upload.onprogress = (ev) => { if (ev.lengthComputable) $('progressBar').style.width = (ev.loaded / ev.total) * 100 + '%'; };
  xhr.onload = () => {
    btn.disabled = false;
    $('progress').hidden = true;
    $('progressBar').style.width = '0';
    let body = {};
    try { body = JSON.parse(xhr.responseText); } catch {}
    if (xhr.status >= 400) return toast(body.error || 'Upload failed', true);
    toast($('scheduleToggle').checked ? 'Scheduled ✓' : 'Posting to your channels…');
    resetComposer();
    loadPosts();
  };
  xhr.onerror = () => { btn.disabled = false; $('progress').hidden = true; toast('Upload failed — is the app still running?', true); };
  xhr.send(fd);
});

function resetComposer() {
  videoFile = null;
  $('videoInput').value = '';
  $('videoPreview').hidden = true;
  $('videoPreview').removeAttribute('src');
  $('videoMeta').hidden = true;
  $('videoDrop').classList.remove('has-file');
  setThumb(null);
  $('title').value = '';
  $('description').value = '';
  $('description').dispatchEvent(new Event('input'));
  $('scheduleToggle').checked = false;
  $('scheduleToggle').dispatchEvent(new Event('change'));
}

// ---------- Posts list ----------
const fmtTime = (iso) => new Date(iso).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const STATUS_LABEL = { scheduled: 'Scheduled', queued: 'Queued', posting: 'Posting', done: 'Posted', partial: 'Partly posted', failed: 'Failed' };

async function loadPosts() {
  const posts = await api('/api/posts');
  if (!posts.length) {
    $('posts').innerHTML = `<div class="empty">Nothing yet — your posts and schedule will show up here.</div>`;
    return;
  }
  $('posts').innerHTML = posts.map((p) => {
    const when = p.status === 'scheduled' ? `Goes out ${fmtTime(p.scheduledAt)}`
      : p.finishedAt ? `Finished ${fmtTime(p.finishedAt)}` : `Started ${fmtTime(p.startedAt || p.createdAt)}`;
    const results = p.channels.map((ch) => {
      const r = p.results[ch];
      const icon = r.status === 'done' ? '✓' : r.status === 'failed' ? '✕' : r.status === 'posting' ? '<span class="spin"></span>' : '•';
      const label = r.url ? `<a href="${esc(r.url)}" target="_blank" rel="noopener">${CHANNELS[ch].label} ↗</a>` : CHANNELS[ch].label;
      return `<span class="res ${r.status}">${badge(ch)} ${label} ${icon}</span>`;
    }).join('');
    const notes = p.channels.map((ch) => {
      const r = p.results[ch];
      if (r.error) return `<div class="err"><b>${CHANNELS[ch].label}:</b> ${esc(r.error)}</div>`;
      if (r.warning) return `<div class="warn"><b>${CHANNELS[ch].label}:</b> ${esc(r.warning)}</div>`;
      return '';
    }).join('');
    const actions = [
      p.status === 'scheduled' ? `<button data-act="now" data-id="${p.id}">Post now</button>` : '',
      (p.status === 'failed' || p.status === 'partial') && p.filesKept ? `<button data-act="retry" data-id="${p.id}">Retry failed</button>` : '',
      p.status !== 'posting' ? `<button data-act="delete" data-id="${p.id}" title="${p.status === 'scheduled' ? 'Cancel' : 'Remove from list'}">${p.status === 'scheduled' ? 'Cancel' : 'Remove'}</button>` : '',
    ].join('');
    return `<div class="post">
      <div class="post-head">
        <div>
          <div class="post-title">${esc(p.title || p.description.split('\n')[0] || p.videoName)}<span class="status-pill st-${p.status}">${STATUS_LABEL[p.status] || p.status}</span></div>
          <div class="post-when">${when}</div>
        </div>
        <div class="post-actions">${actions}</div>
      </div>
      <div class="results">${results}</div>
      ${notes ? `<div class="notes">${notes}</div>` : ''}
    </div>`;
  }).join('');
}

$('posts').addEventListener('click', async (e) => {
  const { act, id } = e.target.dataset;
  if (!act) return;
  try {
    if (act === 'delete') {
      if (!confirm('Remove this post from the list? (Already-published videos stay up.)')) return;
      await api('/api/posts/' + id, { method: 'DELETE' });
    } else {
      await api(`/api/posts/${id}/${act}`, { method: 'POST' });
    }
    loadPosts();
  } catch (err) { toast(err.message, true); }
});

// ---------- Boot ----------
(function handleRedirectMessages() {
  const q = new URLSearchParams(location.search);
  if (q.get('connected')) toast('Connected ✓');
  if (q.get('error')) toast(q.get('error'), true);
  if (q.toString()) history.replaceState(null, '', '/');
})();

loadStatus().catch((e) => toast(e.message, true));
loadPosts();
setInterval(loadPosts, 5000);
