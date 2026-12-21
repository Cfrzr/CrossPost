const CHANNELS = {
  youtube:   { label: 'YouTube',   short: 'YT', provider: 'youtube' },
  facebook:  { label: 'Facebook',  short: 'f',  provider: 'meta' },
  instagram: { label: 'Instagram', short: 'IG', provider: 'meta' },
  tiktok:    { label: 'TikTok',    short: 'TT', provider: 'tiktok' },
};
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const badge = (ch, size = '') => `<span class="badge ${size} b-${ch}">${CHANNELS[ch].short}</span>`;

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

// ---------- Channels ----------
async function loadStatus() {
  status = await api('/api/status');
  $('who').hidden = !status.passwordProtected;
  $('whoami').textContent = status.user ? status.user.username : '';
  renderConnections();
  renderTargets();
}

function renderConnections() {
  const { configured, connections, ready } = status;
  const metaConn = connections.meta;
  const page = metaConn?.pages.find((p) => p.id === metaConn.selectedPageId);

  $('connections').innerHTML = Object.keys(CHANNELS).map((ch) => {
    const prov = CHANNELS[ch].provider;
    const conn = connections[prov];
    let acct = 'Not connected';
    if ((ch === 'youtube' || ch === 'tiktok') && conn) acct = conn.account;
    if (ch === 'facebook' && page) acct = page.name;
    if (ch === 'instagram' && metaConn) acct = page?.ig ? '@' + page.ig : 'No Instagram linked to this Page';

    let action;
    if (!configured[prov]) action = `<button class="small" disabled title="Add keys in Railway Variables">Needs setup</button>`;
    else if (ch === 'instagram') action = conn ? `<span class="mono">via Facebook</span>` : `<a class="btn small" href="/auth/meta">Connect</a>`;
    else if (conn) action = `<button class="small" data-disconnect="${prov}">Disconnect</button>`;
    else action = `<a class="btn small" href="/auth/${prov}">Connect</a>`;

    return `<li class="${ready[ch] ? 'on' : ''}">
      ${badge(ch)}
      <div class="grow">
        <div class="name"><span class="dot"></span>${CHANNELS[ch].label}</div>
        <div class="acct" title="${esc(acct)}">${esc(acct)}</div>
      </div>
      ${action}
    </li>`;
  }).join('');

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
      <input type="checkbox" value="${ch}" ${on ? 'checked' : ''} ${ok ? '' : 'disabled'} /> ${badge(ch, 'sm')} ${CHANNELS[ch].label}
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
function fmtSize(b) { return b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : (b / 1e6).toFixed(1) + ' MB'; }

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

$('description').addEventListener('input', () => {
  const n = $('description').value.length;
  $('count').textContent = `${n} / 2200`;
  $('count').classList.toggle('over', n > 2200);
});

// ---------- Schedule ----------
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

// ---------- Submit with live upload progress ----------
function showUpload(pct, detail, state = '') {
  $('uploadStatus').hidden = false;
  $('uploadPct').textContent = Math.round(pct) + '%';
  $('uploadDetail').textContent = detail;
  $('uploadBar').style.width = pct + '%';
  $('uploadBar').parentElement.className = 'progress ' + state;
}

$('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  const targets = [...selected].filter((c) => status.ready[c]);
  if (!videoFile) return toast('Add a video first', true);
  if (!targets.length) return toast('Pick at least one channel', true);
  if (targets.includes('youtube') && !$('title').value.trim() && !$('description').value.trim()) {
    return toast('YouTube needs a title (or at least a caption)', true);
  }

  const fd = new FormData();
  fd.append('video', videoFile);
  if (thumbFile) fd.append('thumbnail', thumbFile);
  fd.append('title', $('title').value);
  fd.append('description', $('description').value);
  fd.append('channels', JSON.stringify(targets));
  fd.append('youtubePrivacy', $('youtubePrivacy').value);
  fd.append('tiktokPrivacy', $('tiktokPrivacy').value);
  const scheduling = $('scheduleToggle').checked;
  if (scheduling) {
    const when = new Date($('scheduleAt').value);
    if (isNaN(when) || when < new Date()) return toast('Pick a schedule time in the future', true);
    fd.append('scheduledAt', when.toISOString());
  }

  const btn = $('submitBtn');
  btn.disabled = true;
  const total = videoFile.size + (thumbFile?.size || 0);
  const started = Date.now();
  showUpload(0, `0 of ${fmtSize(total)}`);

  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/posts');
  xhr.upload.onprogress = (ev) => {
    if (!ev.lengthComputable) return;
    const secs = (Date.now() - started) / 1000;
    const rate = ev.loaded / Math.max(secs, 0.1);
    const left = (ev.total - ev.loaded) / Math.max(rate, 1);
    showUpload((ev.loaded / ev.total) * 100,
      `${fmtSize(ev.loaded)} of ${fmtSize(ev.total)} · ${fmtSize(rate)}/s · ${left > 1 ? Math.ceil(left) + 's left' : 'finishing'}`);
  };
  xhr.onload = () => {
    btn.disabled = false;
    let body = {};
    try { body = JSON.parse(xhr.responseText); } catch {}
    if (xhr.status === 401) return (location.href = '/login.html');
    if (xhr.status >= 400) {
      showUpload(100, `Upload rejected: ${body.error || 'HTTP ' + xhr.status}`, 'failed');
      return toast(body.error || 'Upload failed', true);
    }
    showUpload(100, scheduling ? 'Saved. It will post at the scheduled time.' : 'Received. Posting to each channel; follow it under Posts.', 'done');
    setTimeout(() => ($('uploadStatus').hidden = true), 6000);
    resetComposer();
    loadPosts();
  };
  xhr.onerror = () => {
    btn.disabled = false;
    showUpload(0, 'Upload failed: connection lost. Check your internet and try again.', 'failed');
    toast('Upload failed', true);
  };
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

// ---------- Posts with per-channel progress ----------
const fmtTime = (iso) => new Date(iso).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const STATUS_LABEL = { scheduled: 'Scheduled', queued: 'Queued', posting: 'Posting', done: 'Posted', partial: 'Partly posted', failed: 'Failed' };
const STAGE_LABEL = { uploading: 'Uploading', processing: 'Processing', publishing: 'Publishing', done: 'Posted' };

function stageRow(ch, r, post) {
  const name = CHANNELS[ch].label;
  if (r.status === 'done') {
    return `<div class="stage">
      ${badge(ch, 'sm')}
      <div class="label"><b>${name}</b><span>Posted ✓ ${r.url ? `· <a href="${esc(r.url)}" target="_blank" rel="noopener">view</a>` : ''}</span></div>
      <span class="pct">100%</span>
      <div class="progress done"><div class="bar" style="width:100%"></div></div>
      ${r.warning ? `<div class="note">${esc(r.warning)}</div>` : ''}
    </div>`;
  }
  if (r.status === 'failed') {
    const where = r.failedStage && STAGE_LABEL[r.failedStage] ? ` while ${STAGE_LABEL[r.failedStage].toLowerCase()}` : '';
    return `<div class="stage failed">
      ${badge(ch, 'sm')}
      <div class="label"><b>${name}</b><span>Failed${where}</span></div>
      <span class="pct">✕</span>
      <div class="why">
        <p>${esc(r.error || 'Unknown error')}</p>
        ${r.detail ? `<details><summary>Platform's message</summary><pre>${esc(r.detail)}</pre></details>` : ''}
      </div>
    </div>`;
  }
  if (r.status === 'posting') {
    const pct = r.progress;
    const known = typeof pct === 'number';
    return `<div class="stage">
      ${badge(ch, 'sm')}
      <div class="label"><b>${name}</b><span>${STAGE_LABEL[r.stage] || 'Working'}…</span></div>
      <span class="pct">${known ? pct + '%' : '<span class="spin"></span>'}</span>
      <div class="progress ${known ? '' : 'indeterminate'}"><div class="bar"${known ? ` style="width:${pct}%"` : ''}></div></div>
    </div>`;
  }
  return `<div class="stage">
    ${badge(ch, 'sm')}
    <div class="label"><b>${name}</b><span>${post.status === 'scheduled' ? 'Waiting for scheduled time' : 'Waiting'}</span></div>
    <span class="pct">·</span>
  </div>`;
}

let pollTimer;
async function loadPosts() {
  let posts;
  try { posts = await api('/api/posts'); } catch { return; }
  const failed = posts.filter((p) => p.status === 'failed' || p.status === 'partial').length;
  const active = posts.some((p) => p.status === 'posting' || p.status === 'queued');
  $('postsSummary').textContent = posts.length ? `${posts.length} total${failed ? ` · ${failed} with failures` : ''}` : '';

  if (!posts.length) {
    $('posts').innerHTML = `<p class="empty">Nothing yet. Your posts and schedule appear here.</p>`;
  } else {
    $('posts').innerHTML = posts.map((p) => {
      const when = p.status === 'scheduled' ? `Goes out ${fmtTime(p.scheduledAt)}`
        : p.finishedAt ? `Finished ${fmtTime(p.finishedAt)}` : `Started ${fmtTime(p.startedAt || p.createdAt)}`;
      const actions = [
        p.status === 'scheduled' ? `<button class="small" data-act="now" data-id="${p.id}">Post now</button>` : '',
        (p.status === 'failed' || p.status === 'partial') && p.filesKept ? `<button class="small" data-act="retry" data-id="${p.id}">Retry failed</button>` : '',
        p.status !== 'posting' ? `<button class="small" data-act="delete" data-id="${p.id}">${p.status === 'scheduled' ? 'Cancel' : 'Remove'}</button>` : '',
      ].join('');
      return `<article class="post">
        <div class="post-head">
          <div>
            <div class="post-title">${esc(p.title || p.description.split('\n')[0] || p.videoName)}<span class="pill st-${p.status}">${STATUS_LABEL[p.status] || p.status}</span></div>
            <div class="mono">${when}</div>
          </div>
          <div class="post-actions">${actions}</div>
        </div>
        <div class="stages">${p.channels.map((ch) => stageRow(ch, p.results[ch], p)).join('')}</div>
      </article>`;
    }).join('');
  }
  // Poll fast while something is posting, slowly otherwise.
  clearTimeout(pollTimer);
  pollTimer = setTimeout(loadPosts, active ? 1500 : 8000);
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

// ---------- Account panel ----------
async function openAccount() {
  $('accountPanel').hidden = false;
  $('adminArea').hidden = !status?.user?.admin;
  if (status?.user?.admin) await loadUsers();
  $('accountPanel').scrollIntoView({ behavior: 'smooth', block: 'start' });
}
$('accountBtn').addEventListener('click', openAccount);
$('accountClose').addEventListener('click', () => ($('accountPanel').hidden = true));

$('pwForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/account/password', { method: 'POST', body: JSON.stringify({ current: $('pwCurrent').value, next: $('pwNext').value }) });
    $('pwForm').reset();
    toast('Password updated ✓');
  } catch (err) { toast(err.message, true); }
});

async function loadUsers() {
  const list = await api('/api/users');
  $('userList').innerHTML = list.map((u) => `<li>
    <div class="grow">
      <div class="name">${esc(u.username)}${u.admin ? ' <span class="mono">· admin</span>' : ''}${u.id === status.user.id ? ' <span class="mono">· you</span>' : ''}</div>
      <div class="acct">Added ${fmtTime(u.createdAt)}</div>
    </div>
    ${u.id === status.user.id ? '' : `<button class="small" data-reset="${u.id}" data-name="${esc(u.username)}">Reset password</button>
    <button class="small" data-remove="${u.id}" data-name="${esc(u.username)}">Remove</button>`}
  </li>`).join('');
}

$('userList').addEventListener('click', async (e) => {
  const { reset, remove, name } = e.target.dataset;
  try {
    if (reset) {
      const pw = prompt(`New password for ${name} (8+ characters):`);
      if (!pw) return;
      await api(`/api/users/${reset}/password`, { method: 'POST', body: JSON.stringify({ password: pw }) });
      toast(`Password reset for ${name}`);
    }
    if (remove) {
      if (!confirm(`Remove ${name}? Their connections and post history are deleted. Videos already published stay up.`)) return;
      await api(`/api/users/${remove}`, { method: 'DELETE' });
      toast(`${name} removed`);
      loadUsers();
    }
  } catch (err) { toast(err.message, true); }
});

$('addUserForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const u = await api('/api/users', { method: 'POST', body: JSON.stringify({ username: $('newUser').value, password: $('newPass').value }) });
    $('addUserForm').reset();
    toast(`${u.username} can now sign in ✓`);
    loadUsers();
  } catch (err) { toast(err.message, true); }
});

// ---------- Boot ----------
const OPENED_FROM_SHARE = new URLSearchParams(location.search).has('shared');
(function handleRedirectMessages() {
  const q = new URLSearchParams(location.search);
  if (q.get('connected')) toast('Connected ✓');
  if (q.get('error')) toast(q.get('error'), true);
  if (q.toString()) history.replaceState(null, '', '/');
})();

// ---------- Home-screen app + shared videos ----------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

async function receiveSharedVideo() {
  if (!OPENED_FROM_SHARE || !('caches' in window)) return;
  try {
    const cache = await caches.open('crosspost-share');
    const [videoRes, metaRes] = await Promise.all([cache.match('/shared/video'), cache.match('/shared/meta')]);
    if (videoRes) {
      const blob = await videoRes.blob();
      const name = decodeURIComponent(videoRes.headers.get('X-File-Name') || 'shared-video.mp4');
      setVideo(new File([blob], name, { type: blob.type || 'video/mp4' }));
      toast('Video ready. Add a caption and post.');
    } else {
      toast('That share had no video in it', true);
    }
    if (metaRes) {
      const meta = await metaRes.json();
      const text = [meta.title, meta.text].filter(Boolean).join('\n');
      if (text && !$('description').value) { $('description').value = text; $('description').dispatchEvent(new Event('input')); }
    }
    await Promise.all([cache.delete('/shared/video'), cache.delete('/shared/meta')]);
  } catch (err) {
    toast('Could not open the shared video: ' + err.message, true);
  }
}

loadStatus().catch((e) => toast(e.message, true));
loadPosts();
receiveSharedVideo();
