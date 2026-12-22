const CHANNELS = {
  youtube:   { label: 'YouTube',   short: 'YT', provider: 'youtube' },
  facebook:  { label: 'Facebook',  short: 'f',  provider: 'meta' },
  instagram: { label: 'Instagram', short: 'IG', provider: 'meta' },
  tiktok:    { label: 'TikTok',    short: 'TT', provider: 'tiktok' },
};
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let BRAND_LOGOS = {};
try { BRAND_LOGOS = JSON.parse(localStorage.getItem('crosspost.logos') || '{}'); } catch {}
// Official logo if one has been added to public/icons/brands, otherwise the text badge.
const badge = (ch, size = '') => {
  const logo = BRAND_LOGOS[ch];
  if (logo) {
    const alt = CHANNELS[ch].label;
    return logo.light === logo.dark
      ? `<span class="badge logo ${size}"><img src="${logo.light}" alt="${alt}" /></span>`
      : `<span class="badge logo ${size}"><img class="logo-light" src="${logo.light}" alt="${alt}" /><img class="logo-dark" src="${logo.dark}" alt="${alt}" /></span>`;
  }
  return `<span class="badge ${size} b-${ch}">${CHANNELS[ch].short}</span>`;
};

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

// Redraw only when something changed, and keep opened details open.
const drawn = new WeakMap();
function draw(el, html) {
  if (drawn.get(el) === html) return false;
  const open = new Set([...el.querySelectorAll('details[data-k][open]')].map((d) => d.dataset.k));
  el.innerHTML = html;
  drawn.set(el, html);
  for (const d of el.querySelectorAll('details[data-k]')) if (open.has(d.dataset.k)) d.open = true;
  return true;
}

async function api(path, opts = {}) {
  // X-Account: the account this tab is showing, so the server can refuse if it isn't the one that's open any more.
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json', ...(status?.user && { 'X-Account': status.user.id }) }, ...opts });
  if (res.status === 401) { location.href = '/login.html'; throw new Error('Signed out'); }
  const body = await res.json().catch(() => ({}));
  if (body.wrongAccount) showWrongAccount();
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

// ---------- Someone else's account, opened by an admin ----------
function renderOpenBar() {
  const by = status.openedBy;
  $('openBar').hidden = !by;
  if (!by) return;
  const name = status.user.username;
  $('openBar').classList.toggle('changes', by.changes);
  $('openText').textContent = by.changes
    ? `Changes are on in ${name}'s account. Anything you post goes to ${name}'s channels.`
    : `You're viewing ${name}'s account. Nothing can be changed.`;
  $('openChanges').textContent = by.changes ? 'Back to viewing only' : 'Allow changes';
}
function showWrongAccount() {
  $('openBar').hidden = false;
  $('openBar').classList.add('changes');
  $('openText').textContent = 'This tab is showing a different account from the one that\'s open now. Refresh to continue.';
  $('openChanges').textContent = 'Refresh';
  $('openChanges').dataset.refresh = '1';
  $('openReturn').hidden = true;
}
// Always start from a fresh page, so nothing typed or shown for one account carries over to the other.
const freshStart = (hash = '') => { location.hash = hash; location.reload(); };
$('openChanges').addEventListener('click', async (e) => {
  if (e.target.dataset.refresh) return location.reload();
  const on = !status.openedBy.changes, name = status.user.username;
  if (on && !confirm(`Allow changes in ${name}'s account? Posts, retries and workflows are real and go to ${name}'s channels. ${name} can see that you did this.`)) return;
  try { await api('/api/admin/changes', { method: 'POST', body: JSON.stringify({ on }) }); await loadStatus(); } catch (err) { toast(err.message, true); }
});
$('openReturn').addEventListener('click', async () => {
  try { await api('/api/admin/return', { method: 'POST' }); freshStart('admin'); } catch (err) { toast(err.message, true); }
});

$('noticeDismiss').addEventListener('click', async () => {
  try { await api('/api/notice/dismiss', { method: 'POST' }); $('notice').hidden = true; } catch (err) { toast(err.message, true); }
});

// ---------- Channels ----------
async function loadStatus() {
  status = await api('/api/status');
  const logosChanged = JSON.stringify(status.brandLogos || {}) !== JSON.stringify(BRAND_LOGOS);
  BRAND_LOGOS = status.brandLogos || {};
  try { localStorage.setItem('crosspost.logos', JSON.stringify(BRAND_LOGOS)); } catch {}
  if (logosChanged) { loadPosts(); loadWorkflows(); if (!$('videosView').hidden) renderVideos(); }
  $('who').hidden = !status.passwordProtected && !status.user?.admin;
  $('whoami').textContent = status.user ? status.user.username : '';
  $('adminBtn').hidden = !status.user?.admin;
  renderOpenBar();
  document.body.classList.toggle('must-agree', !!status.mustAgree);
  $('agreeView').hidden = !status.mustAgree;
  $('tempNotice').hidden = !status.temporaryStorage;
  $('notice').hidden = !status.notice;
  $('noticeText').textContent = (status.notice || '').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/, (t) => fmtTime(t));
  $('noticeDismiss').hidden = !status.user?.admin;
  const st = status.storage || {};
  $('spaceNotice').hidden = !st.low || !status.user?.admin;
  if (st.low) $('spaceText').textContent = `Storage is running low: ${fmtSize(st.free)} of ${fmtSize(st.total)} left. Remove failed posts you no longer need, or add space in Railway. When it's full, new uploads are turned away.`;
  renderConnections();
  renderTargets();
  renderWorkflowForm();
  renderQueueBtn();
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
    if (!configured[prov]) action = `<button class="small" disabled title="${status.user?.admin ? 'Add keys in Railway Variables' : 'This channel isn\'t available on Crosspost yet'}">${status.user?.admin ? 'Needs setup' : 'Coming soon'}</button>`;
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
  const name = { youtube: 'YouTube', tiktok: 'TikTok', meta: 'Facebook and Instagram' }[prov];
  if (!prov || !confirm(`Disconnect ${name}? Crosspost's access is cancelled and what it read from there is deleted. Workflows that use it are paused. Published videos stay up.`)) return;
  e.target.disabled = true;
  try {
    const { revoked } = await api('/api/connections/' + prov, { method: 'DELETE' });
    if (revoked) toast(`${name} disconnected ✓`);
    else toast(`Disconnected here, but ${name} didn't confirm. Remove Crosspost in your ${{ youtube: 'Google', tiktok: 'TikTok', meta: 'Facebook' }[prov]} account's app settings too.`, true);
  } catch (err) { toast(err.message, true); }
  loadStatus(); loadWorkflows();
});

$('pageSelect').addEventListener('change', async (e) => {
  await api('/api/meta/page', { method: 'POST', body: JSON.stringify({ pageId: e.target.value }) });
  loadStatus();
});

function renderTargets() {
  $('ytRights').hidden = !(status.ready.youtube && selected.has('youtube'));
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
  checkCaption();
});

// ---------- File pickers ----------
function fmtSize(b) { return b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : (b / 1e6).toFixed(1) + ' MB'; }

function setVideo(file) {
  if (!file || !file.type.startsWith('video/')) return toast('That doesn’t look like a video file', true);
  const st = status?.storage;
  if (st && file.size > st.maxUpload) return toast(`That video is ${fmtSize(file.size)}. The limit is ${fmtSize(st.maxUpload)}.`, true);
  if (st && st.room !== null && file.size > st.room) return toast(`Not enough storage for this video: ${fmtSize(st.room)} left.`, true);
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
  checkCaption();
});
$('title').addEventListener('input', checkCaption);

// Which selected channels would cut this caption short? (TikTok's limit covers the title too.)
function cutChannels() {
  const text = $('description').value.trim(), title = $('title').value.trim();
  const length = { youtube: text.length, instagram: text.length, tiktok: [title, text].filter(Boolean).join('\n\n').length };
  const limit = { youtube: 5000, instagram: 2200, tiktok: 2200 };
  return Object.keys(length).filter((ch) => selected.has(ch) && status?.ready[ch] && length[ch] > limit[ch])
    .map((ch) => `${CHANNELS[ch].label} (${(length[ch] - limit[ch]).toLocaleString()} over)`);
}
function checkCaption() {
  const cut = cutChannels();
  $('captionWarn').hidden = !cut.length;
  $('captionWarn').textContent = cut.length ? `Too long. The end will be cut off on ${cut.join(', ')}.` : '';
}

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
  renderQueueBtn();
});
// Only offered once you've set queue times (Workflows → Calendar).
function renderQueueBtn() {
  $('queueBtn').hidden = !status?.nextSlot || $('scheduleToggle').checked;
  if (status?.nextSlot) $('queueBtn').textContent = `Add to queue · ${fmtTime(status.nextSlot)}`;
}
let queueing = false;
$('queueBtn').addEventListener('click', () => { queueing = true; $('composer').requestSubmit(); queueing = false; });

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

  if (status?.openedBy && !status.openedBy.changes) return toast(`You're only viewing ${status.user.username}'s account. Click “Allow changes” at the top first.`, true);
  const cut = cutChannels();
  if (cut.length && !confirm(`Your caption is too long. The end will be cut off on ${cut.join(', ')}. Post it anyway?`)) return;

  const fd = new FormData();
  fd.append('video', videoFile);
  if (thumbFile) fd.append('thumbnail', thumbFile);
  fd.append('title', $('title').value);
  fd.append('description', $('description').value);
  fd.append('channels', JSON.stringify(targets));
  fd.append('youtubePrivacy', $('youtubePrivacy').value);
  fd.append('madeForKids', $('madeForKids').value);
  fd.append('tiktokPrivacy', $('tiktokPrivacy').value);
  const scheduling = $('scheduleToggle').checked && !queueing;
  if (queueing) fd.append('queue', '1');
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
  if (status?.user) xhr.setRequestHeader('X-Account', status.user.id);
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
    if (body.wrongAccount) showWrongAccount();
    if (xhr.status >= 400) {
      showUpload(100, `Upload rejected: ${body.error || 'HTTP ' + xhr.status}`, 'failed');
      return toast(body.error || 'Upload failed', true);
    }
    showUpload(100, body.scheduledAt ? `Saved. It will post ${fmtTime(body.scheduledAt)}.` : 'Received. Posting to each channel; follow it under Posts.', 'done');
    if (body.skippedDuplicates?.length) toast(`Skipped ${body.skippedDuplicates.map((c) => CHANNELS[c].label).join(', ')}: this exact video was already posted there.`);
    setTimeout(() => ($('uploadStatus').hidden = true), 6000);
    resetComposer();
    loadPosts();
    loadStatus().catch(() => {}); // the next queue time has moved on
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
const STAGE_LABEL = { waiting: 'Waiting for another post of this video', uploading: 'Uploading', processing: 'Processing', publishing: 'Publishing', done: 'Posted' };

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
  if (r.status === 'skipped') {
    return `<div class="stage">
      ${badge(ch, 'sm')}
      <div class="label"><b>${name}</b><span>Skipped</span></div>
      <span class="pct">✓</span>
      <div class="note">${esc(r.warning || 'Already posted there.')}</div>
    </div>`;
  }
  if (r.status === 'failed' && r.uncertain) {
    return `<div class="stage failed">
      ${badge(ch, 'sm')}
      <div class="label"><b>${name}</b><span>May already be posted</span></div>
      <span class="pct">?</span>
      <div class="why">
        <p>${esc(r.error)}</p>
        <div class="acts">
          <button class="small" data-act="resolve" data-id="${post.id}" data-ch="${ch}" data-posted="1">It's posted</button>
          <button class="small" data-act="resolve" data-id="${post.id}" data-ch="${ch}" data-kept="${post.filesKept ? 1 : ''}">${post.filesKept ? "It's not there, send it" : "It's not there"}</button>
        </div>
        ${r.detail ? `<details data-k="${post.id}-${ch}"><summary>Platform's message</summary><pre>${esc(r.detail)}</pre></details>` : ''}
      </div>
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
        ${r.detail ? `<details data-k="${post.id}-${ch}"><summary>Platform's message</summary><pre>${esc(r.detail)}</pre></details>` : ''}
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
    draw($('posts'), `<p class="empty">Nothing yet. Your posts and schedule appear here.</p>`);
  } else {
    draw($('posts'), posts.map((p) => {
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
            <div class="mono">${when}${p.source?.type === 'tiktok' ? ` · from TikTok via ${esc(p.source.workflowName || 'workflow')}` : ''}</div>
          </div>
          <div class="post-actions">${actions}</div>
        </div>
        <div class="stages">${p.channels.map((ch) => stageRow(ch, p.results[ch], p)).join('')}</div>
        ${p.filesExpired ? '<p class="mono">The video file was removed after 14 days. Upload it again to retry.</p>' : ''}
      </article>`;
    }).join(''));
  }
  // Poll fast while something is posting, slowly otherwise.
  clearTimeout(pollTimer);
  pollTimer = setTimeout(loadPosts, active ? 1500 : 8000);
}

$('posts').addEventListener('click', async (e) => {
  const { act, id, ch, posted, kept } = e.target.dataset;
  if (!act) return;
  try {
    if (act === 'resolve') {
      if (!posted && kept && !confirm(`Only send it if you've checked ${CHANNELS[ch].label} and the video isn't there. Send it now?`)) return;
      await api(`/api/posts/${id}/resolve`, { method: 'POST', body: JSON.stringify({ channel: ch, posted: !!posted }) });
    } else if (act === 'delete') {
      if (!confirm('Remove this post from the list? (Already-published videos stay up.)')) return;
      await api('/api/posts/' + id, { method: 'DELETE' });
    } else {
      await api(`/api/posts/${id}/${act}`, { method: 'POST' });
    }
    loadPosts();
  } catch (err) { toast(err.message, true); }
});

// ---------- Workflows ----------
const MODE_LABEL = { new: 'New videos', backlog: 'Past videos', both: 'New + past videos' };
const ITEM_LABEL = { queued: 'Queued', downloading: 'Downloading…', posting: 'Posting…', posted: 'Posted ✓', partial: 'Partly posted', failed: 'Failed', skipped: 'Skipped' };
const wfDests = new Set(['youtube', 'facebook', 'instagram']);
const openQueues = new Set();

function renderWorkflowForm() {
  if (!status) return;
  const tt = status.connections.tiktok;
  $('wfSource').innerHTML = tt ? `${badge('tiktok', 'sm')} TikTok · ${esc(tt.account)}` : 'Connect TikTok under Channels first. Workflows read your TikTok videos.';
  $('wfCreate').disabled = !tt;
  $('wfDests').innerHTML = ['youtube', 'facebook', 'instagram'].map((ch) => {
    const ok = status.ready[ch];
    const on = ok && wfDests.has(ch);
    return `<label class="chip ${on ? 'checked' : ''} ${ok ? '' : 'disabled'}" title="${ok ? '' : 'Connect this channel first'}">
      <input type="checkbox" value="${ch}" ${on ? 'checked' : ''} ${ok ? '' : 'disabled'} /> ${badge(ch, 'sm')} ${CHANNELS[ch].label}</label>`;
  }).join('');
}
$('wfDests').addEventListener('change', (e) => {
  e.target.checked ? wfDests.add(e.target.value) : wfDests.delete(e.target.value);
  renderWorkflowForm();
});

$('wfForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const destinations = [...wfDests].filter((c) => status.ready[c]);
  if (!destinations.length) return toast('Pick at least one platform to post to', true);
  try {
    await api('/api/workflows', { method: 'POST', body: JSON.stringify({
      name: $('wfName').value,
      mode: document.querySelector('input[name=wfMode]:checked').value,
      destinations,
      dailyLimit: $('wfDaily').value,
      timing: $('wfTiming').value,
      youtubePrivacy: $('wfYtPrivacy').value,
      madeForKids: $('wfMadeForKids').value === '1',
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    }) });
    $('wfForm').reset();
    $('newWorkflow').open = false;
    toast('Workflow created. Checking your TikTok now.');
    loadWorkflows();
  } catch (err) { toast(err.message, true); }
});

function wfRow(w) {
  const state = !w.enabled ? 'paused' : w.running ? 'checking' : 'active';
  const label = { paused: 'Paused', checking: 'Checking…', active: 'Active' }[state];
  const c = w.counts;
  const parts = [
    `<span><b>${c.posted}</b> posted</span>`,
    `<span><b>${c.queued}</b> queued</span>`,
    c.working ? `<span><b>${c.working}</b> in progress</span>` : '',
    c.partial ? `<span><b>${c.partial}</b> partly posted</span>` : '',
    c.failed ? `<span style="color:var(--fail)"><b>${c.failed}</b> failed</span>` : '',
    c.skipped ? `<span><b>${c.skipped}</b> skipped</span>` : '',
    w.mode !== 'new' ? `<span>past today <b>${w.backlogToday}/${w.dailyLimit}</b></span>` : '',
  ].join('');
  const queueOpen = openQueues.has(w.id);
  return `<article class="post" data-wf="${w.id}">
    <div class="post-head">
      <div>
        <div class="post-title">${esc(w.name)}<span class="pill st-${state}">${label}</span></div>
        <div class="mono">${MODE_LABEL[w.mode]}${w.mode !== 'new' ? ` · up to ${w.dailyLimit} past/day${w.timing === 'queue' ? ' at queue times' : ''}` : ''} · ${w.lastRunAt ? 'checked ' + fmtTime(w.lastRunAt) : 'not checked yet'}</div>
        <div class="wf-dests">${badge('tiktok', 'sm')}<span class="mono" style="align-self:center">→</span>${w.destinations.map((d) => badge(d, 'sm')).join('')}</div>
      </div>
      <div class="post-actions">
        <button class="small" data-wfact="toggle">${w.enabled ? 'Pause' : 'Resume'}</button>
        ${w.enabled ? `<button class="small" data-wfact="run">Check now</button>` : ''}
        ${w.mode !== 'new' ? `<button class="small" data-wfact="timing" data-to="${w.timing === 'queue' ? 'anytime' : 'queue'}">${w.timing === 'queue' ? 'Post through the day' : 'Use queue times'}</button>` : ''}
        <button class="small" data-wfact="queue">${queueOpen ? 'Hide videos' : 'Videos'}</button>
        <button class="small" data-wfact="delete">Delete</button>
      </div>
    </div>
    <div class="wf-counts mono">${parts}</div>
    ${w.lastError ? `<div class="stages"><div class="stage failed"><span></span><div class="why"><p>${esc(w.lastError)}</p>${w.lastErrorDetail ? `<details data-k="wf-${w.id}"><summary>Details</summary><pre>${esc(w.lastErrorDetail)}</pre></details>` : ''}</div></div></div>` : ''}
    ${queueOpen ? `<ul class="queue" id="queue-${w.id}"></ul>` : ''}
  </article>`;
}

const queueHtml = {}; // what each open list last showed, so a redraw doesn't flash "Loading…"
async function loadQueue(id) {
  const el = $('queue-' + id);
  if (!el) return;
  const items = await api(`/api/workflows/${id}/items`);
  const html = !items.length ? '<li class="mono">No TikTok videos found yet.</li>' : items.map((i) => {
    const acts = [
      i.status === 'queued' ? `<button class="small" data-item="skip" data-vid="${i.videoId}">Skip</button>` : '',
      ['failed', 'skipped', 'partial'].includes(i.status) ? `<button class="small" data-item="queue" data-vid="${i.videoId}">${i.status === 'skipped' ? 'Queue' : 'Try again'}</button>` : '',
      i.url ? `<a class="btn small" href="${esc(i.url)}" target="_blank" rel="noopener">TikTok ↗</a>` : '',
    ].join('');
    return `<li class="q-${i.status}">
      <div class="cap">${esc(i.caption || '(no caption)')}</div>
      <div class="acts">${acts}</div>
      <div class="meta mono">${new Date(i.postedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })} · ${i.kind === 'new' ? 'new' : 'past'} · ${ITEM_LABEL[i.status] || i.status}</div>
      ${i.note ? `<div class="note mono">${esc(i.note)}${i.retryAt ? ` Trying again after ${fmtTime(i.retryAt)}.` : ''}${i.detail ? ` <details data-k="${esc(i.videoId)}"><summary>Details</summary><pre>${esc(i.detail)}</pre></details>` : ''}</div>` : ''}
    </li>`;
  }).join('');
  queueHtml[id] = html;
  draw(el, html);
}

let wfTimer;
async function loadWorkflows() {
  let list;
  try { list = await api('/api/workflows'); } catch { return; }
  const posted = list.reduce((n, w) => n + w.counts.posted, 0);
  $('wfSummary').textContent = list.length ? `${list.length} workflow${list.length > 1 ? 's' : ''} · ${posted} videos cross-posted` : '';
  if (draw($('workflows'), list.map(wfRow).join(''))) {
    // The lists inside were redrawn too: put back what they showed, with the same details open.
    for (const id of openQueues) if ($('queue-' + id)) draw($('queue-' + id), queueHtml[id] || '<li class="mono">Loading…</li>');
  }
  if (!list.length && !loadWorkflows.offered) $('newWorkflow').open = true; // only the first time, so you can close it
  loadWorkflows.offered = true;
  for (const id of openQueues) loadQueue(id).catch(() => {});
  const busy = list.some((w) => w.running || w.counts.working);
  clearTimeout(wfTimer);
  wfTimer = setTimeout(loadWorkflows, busy ? 3000 : 15000);
}

$('workflows').addEventListener('click', async (e) => {
  const card = e.target.closest('[data-wf]');
  if (!card) return;
  const id = card.dataset.wf;
  const { wfact, item, vid } = e.target.dataset;
  try {
    if (wfact === 'timing') {
      const to = e.target.dataset.to;
      await api('/api/workflows/' + id, { method: 'PATCH', body: JSON.stringify({ timing: to }) });
      toast(to === 'queue' ? (calData?.queue.times.length ? 'Past videos now go out at your queue times' : 'Now add a queue time, or past videos will wait') : 'Past videos now go out through the day');
      if (to === 'queue' && !calData?.queue.times.length) $('queueTimes').open = true;
      loadCalendar();
    }
    if (wfact === 'toggle') {
      const paused = e.target.textContent.trim() === 'Resume';
      await api(`/api/workflows/${id}`, { method: 'PATCH', body: JSON.stringify({ enabled: paused }) });
    } else if (wfact === 'run') {
      await api(`/api/workflows/${id}/run`, { method: 'POST' });
      toast('Checking TikTok now…');
    } else if (wfact === 'queue') {
      openQueues.has(id) ? openQueues.delete(id) : openQueues.add(id);
    } else if (wfact === 'delete') {
      if (!confirm('Delete this workflow? Videos it already posted stay up, and they are still protected from being posted twice.')) return;
      await api(`/api/workflows/${id}`, { method: 'DELETE' });
      openQueues.delete(id);
    } else if (item) {
      await api(`/api/workflows/${id}/items/${vid}/${item}`, { method: 'POST' });
    } else return;
    loadWorkflows();
  } catch (err) { toast(err.message, true); }
});

// ---------- Light / dark theme ----------
const MOON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>';
const SUN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
const darkQuery = matchMedia('(prefers-color-scheme: dark)');
const currentTheme = () => document.documentElement.dataset.theme || (darkQuery.matches ? 'dark' : 'light');
function paintThemeButton() {
  const dark = currentTheme() === 'dark';
  $('themeBtn').innerHTML = dark ? SUN : MOON;
  $('themeBtn').setAttribute('aria-label', dark ? 'Switch to light mode' : 'Switch to dark mode');
}
$('themeBtn').addEventListener('click', () => {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('crosspost.theme', next); } catch {}
  paintThemeButton();
});
darkQuery.addEventListener('change', paintThemeButton); // follows the phone/computer setting until you choose
paintThemeButton();

// ---------- Tabs ----------
const TABS = ['post', 'workflows', 'videos', 'comments', 'performance', 'releases', 'account', 'admin'];
function showTab() {
  const wanted = location.hash.slice(1);
  let tab = TABS.includes(wanted) ? wanted : 'post';
  if (tab === 'admin' && status && !status.user?.admin) tab = 'post';
  document.querySelectorAll('.tab').forEach((t) => {
    t.classList.toggle('active', t.dataset.tab === tab);
    t.toggleAttribute('aria-current', t.dataset.tab === tab);
  });
  for (const t of TABS) $(t + 'View').hidden = t !== tab;
  if (tab === 'videos') loadVideos();
  if (tab === 'workflows') { loadWorkflows(); loadCalendar(); }
  if (tab === 'comments') loadComments();
  if (tab === 'performance') loadPerformance();
  if (tab === 'releases') loadReleases(true);
  if (tab === 'account') loadAccount();
  if (tab === 'admin') loadAdmin();
  window.scrollTo(0, 0);
}

// ---------- Release notes ----------
let releases = null;
async function loadReleases(viewing = false) {
  if (!releases) {
    try { releases = await api('/releases.json'); } catch { return; }
    $('releaseList').innerHTML = releases.map((r) => `<article class="release">
      <div><div class="ver">${esc(r.version)}</div><div class="mono">${new Date(r.date + 'T12:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}</div></div>
      <div><h3>${esc(r.title)}</h3><ul>${r.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul></div>
    </article>`).join('');
    $('relSummary').textContent = `Version ${releases[0].version}`;
  }
  const latest = releases[0].version;
  if (viewing) { try { localStorage.setItem('crosspost.seenRelease', latest); } catch {} }
  let seen = null; try { seen = localStorage.getItem('crosspost.seenRelease'); } catch {}
  $('relDot').hidden = seen === latest;
}
window.addEventListener('hashchange', showTab);

// ---------- Videos tab ----------
const PLATFORMS = ['youtube', 'facebook', 'instagram', 'tiktok'];
let videoCache = [];
const fmtDate = (iso) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

let scanTimer;
async function loadVideos() {
  let data;
  try { data = await api('/api/videos'); } catch { return; }
  videoCache = data.videos;
  renderScanStatus(data.scan);
  renderReview(data.review || []);
  clearTimeout(scanTimer);
  if (data.scan?.running) scanTimer = setTimeout(loadVideos, 2500);
  const per = Object.fromEntries(PLATFORMS.map((p) => [p, videoCache.filter((v) => v.platforms[p]).length]));
  $('videosSummary').textContent = videoCache.length
    ? `${videoCache.length} videos · ${PLATFORMS.filter((p) => per[p]).map((p) => `${per[p]} on ${CHANNELS[p].label}`).join(' · ')}`
    : '';
  renderVideos();
}

function renderReview(list) {
  $('reviewBox').hidden = !list.length;
  const side = (s) => `<div class="side">${badge(s.platform, 'sm')}<span>${esc(s.caption || '(no caption)')}</span>
    <span class="mono">${fmtDate(s.at)}${s.url ? ` · <a href="${esc(s.url)}" target="_blank" rel="noopener">view ↗</a>` : ''}</span></div>`;
  $('reviewBox').innerHTML = `<h3>${list.length} possible match${list.length === 1 ? '' : 'es'} to confirm</h3>
    <p>Are these the same video? Workflows hold them until you answer.</p>`
    + list.map((r) => `<div class="pair">${side(r.a)}${side(r.b)}
      <div class="acts"><button class="small" data-match="${esc(r.id)}" data-same="1">Same video</button><button class="small" data-match="${esc(r.id)}">Different</button></div></div>`).join('');
}
$('reviewBox').addEventListener('click', async (e) => {
  const { match, same } = e.target.dataset;
  if (!match) return;
  try { await api('/api/videos/match', { method: 'POST', body: JSON.stringify({ id: match, same: !!same }) }); loadVideos(); }
  catch (err) { toast(err.message, true); }
});

function renderScanStatus(s) {
  const btn = $('scanBtn');
  btn.disabled = !!s?.running;
  btn.textContent = s?.running ? 'Scanning…' : s ? 'Scan again' : 'Scan my channels';
  if (!s) return;
  if (s.running) { $('scanStatus').textContent = 'Reading your past posts on each platform… this can take a minute.'; return; }
  const found = Object.entries(s.platforms || {}).map(([p, r]) => r.error
    ? `<span class="err">${CHANNELS[p].label}: ${esc(r.error)}</span>`
    : `${r.found} on ${CHANNELS[p].label}`).join(' · ');
  $('scanStatus').innerHTML = `Last scan ${fmtTime(s.finishedAt)}: ${found || 'no connected channels'}. `
    + `${s.matched || 0} videos matched across platforms. Review rows tagged <b>found by scan</b>; fix any mistakes with Mark posted / Not posted.`
    + (s.error ? ` <span class="err">${esc(s.error)}</span>` : '');
}

$('scanBtn').addEventListener('click', async () => {
  try { await api('/api/videos/scan', { method: 'POST' }); setTimeout(loadVideos, 600); renderScanStatus({ running: true }); }
  catch (err) { toast(err.message, true); }
});

function renderVideos(force = false) {
  if (!force && $('videoTable').querySelector('.vedit')) return; // don't wipe a date or link being typed in
  const q = $('videoSearch').value.trim().toLowerCase();
  const [kind, val] = ($('videoFilter').value || ':').split(':');
  const rows = videoCache.filter((v) => {
    if (q && !`${v.title} ${v.caption} ${v.fileName}`.toLowerCase().includes(q)) return false;
    if (kind === 'missing' && v.platforms[val]) return false;
    if (kind === 'from' && v.source?.type !== val) return false;
    if (kind === 'origin' && !Object.values(v.platforms).some((p) => p.origin === val)) return false;
    return true;
  });
  if (!videoCache.length) {
    $('videoTable').innerHTML = '<p class="empty">No videos posted yet. Every video you post, by hand or through a workflow, shows up here with where and when it went out.</p>';
    return;
  }
  const head = `<div class="vrow vhead"><div>Video</div>${PLATFORMS.map((p) => `<div>${badge(p, 'sm')} ${CHANNELS[p].label}</div>`).join('')}</div>`;
  const body = rows.map((v) => {
    const name = v.title || (v.caption || '').split('\n')[0] || v.fileName || 'Untitled';
    const origin = v.source?.type === 'tiktok'
      ? `From TikTok${v.source.workflowName ? ' via ' + esc(v.source.workflowName) : ''}${v.source.url ? ` · <a href="${esc(v.source.url)}" target="_blank" rel="noopener">original ↗</a>` : ''}`
      : 'Uploaded in Crosspost';
    const cells = PLATFORMS.map((p) => {
      const d = v.platforms[p];
      const lbl = `<span class="lbl">${badge(p, 'sm')}</span>`;
      const ids = `data-key="${esc(v.key)}" data-ch="${p}"`;
      if (!d) return `<div class="vcell" ${ids}>${lbl}<span class="no mono">Not posted</span>
        <button class="link" data-vact="mark">Mark posted</button></div>`;
      const isSource = v.source?.type === p;
      const tag = d.origin === 'scan' && !isSource ? '<span class="tag scan">found by scan</span>' : d.origin === 'manual' ? '<span class="tag">marked by you</span>' : '';
      return `<div class="vcell" ${ids}>${lbl}<span class="yes">${fmtDate(d.at)}</span>
        <span class="mono">${d.url ? `<a href="${esc(d.url)}" target="_blank" rel="noopener">view ↗</a>` : 'posted ✓'}${d.times > 1 ? ` · ${d.times}×` : ''}</span>
        ${tag}<button class="link" data-vact="unmark">Not posted</button></div>`;
    }).join('');
    return `<div class="vrow"><div class="vmain"><div class="vtitle">${esc(name)}</div><div class="vsub mono">${origin}</div></div>${cells}</div>`;
  }).join('');
  $('videoTable').innerHTML = head + (body || '<p class="empty">No videos match.</p>');
}
$('videoTable').addEventListener('click', async (e) => {
  const act = e.target.dataset.vact;
  if (!act) return;
  const cell = e.target.closest('.vcell');
  const { key, ch } = cell.dataset;
  try {
    if (act === 'mark') {
      const today = new Date().toISOString().slice(0, 10);
      cell.innerHTML = `<span class="lbl">${badge(ch, 'sm')}</span><div class="vedit">
        <input type="date" value="${today}" max="${today}" aria-label="Date posted" />
        <input type="url" placeholder="Link (optional)" aria-label="Link to the post" />
        <div class="row"><button class="small" data-vact="save">Save</button><button class="small" data-vact="cancel">Cancel</button></div></div>`;
      cell.querySelector('input[type=url]').focus();
    } else if (act === 'save') {
      const [dateIn, urlIn] = cell.querySelectorAll('input');
      await api('/api/videos/mark', { method: 'POST', body: JSON.stringify({ key, channel: ch, at: dateIn.value ? dateIn.value + 'T12:00:00' : null, url: urlIn.value.trim() || null }) });
      toast(`Marked as posted on ${CHANNELS[ch].label}. Workflows won't post it there.`);
      cell.querySelector('.vedit').remove();
      loadVideos();
    } else if (act === 'cancel') {
      renderVideos(true);
    } else if (act === 'unmark') {
      if (!confirm(`Mark this video as NOT posted on ${CHANNELS[ch].label}? Crosspost will forget that post, and workflows may post the video there again.`)) return;
      await api('/api/videos/unmark', { method: 'POST', body: JSON.stringify({ key, channel: ch }) });
      loadVideos();
    }
  } catch (err) { toast(err.message, true); }
});

$('videoSearch').addEventListener('input', () => renderVideos(true));
$('videoFilter').addEventListener('change', () => renderVideos(true));

// ---------- Calendar (Workflows tab) ----------
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const clock = (iso) => new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const localInput = (d) => { const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; };
const startOfWeek = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate() - d.getDay());
const plusDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
let calWeek = startOfWeek(new Date());
let calData = null, calPicked = null, calDragging = null, calTimer;

async function loadCalendar() {
  clearTimeout(calTimer);
  const week = calWeek;
  try {
    const q = new URLSearchParams({ from: week.toISOString(), to: plusDays(week, 7).toISOString() });
    const data = await api('/api/calendar?' + q);
    if (week !== calWeek) return; // you've moved on to another week meanwhile
    calData = data;
    if (!calDragging) renderCalendar();
    renderQueueTimes();
  } catch (err) { toast(err.message, true); }
  calTimer = setTimeout(() => { if (!$('workflowsView').hidden) loadCalendar(); }, 20000);
}

const CAL_LABEL = { scheduled: '', planned: 'Planned', posting: 'Posting…', queued: 'Posting…', done: 'Posted', partial: 'Partly posted', failed: 'Failed' };
function calItem(e) {
  const label = CAL_LABEL[e.status] ?? e.status;
  const inner = `<span class="mono">${clock(e.at)}${label ? ' · ' + label : ''}</span><b>${esc(e.title || 'Untitled')}</b><span class="chans">${e.channels.map((c) => badge(c, 'sm')).join('')}</span>`;
  if (e.status === 'scheduled') return `<button type="button" class="cal-item scheduled ${calPicked === e.id ? 'picked' : ''}" draggable="true" data-id="${e.id}" title="Drag to move, or click to change">${inner}</button>`;
  return `<div class="cal-item ${e.status}" ${e.workflow ? `title="${esc(e.workflow)}"` : ''}>${inner}</div>`;
}
function renderCalendar() {
  const now = new Date(), todayKey = now.toDateString();
  const end = plusDays(calWeek, 6), f = (d, o) => d.toLocaleDateString(undefined, o);
  $('calRange').textContent = `${f(calWeek, { month: 'short', day: 'numeric' })} – ${f(end, { month: 'short', day: 'numeric', year: 'numeric' })}`;
  draw($('cal'), Array.from({ length: 7 }, (_, i) => {
    const day = plusDays(calWeek, i), key = day.toDateString();
    const on = (iso) => new Date(iso).toDateString() === key;
    const items = [...calData.entries.filter((e) => on(e.at)).map((e) => [e.at, calItem(e)]),
      ...calData.open.filter(on).map((s) => [s, `<div class="cal-open" data-slot="${s}">${clock(s)} · open</div>`])].sort((a, b) => a[0].localeCompare(b[0]));
    const past = plusDays(day, 1) <= now;
    return `<div class="cal-day ${key === todayKey ? 'today' : ''} ${past ? 'past' : ''} ${items.length ? '' : 'nothing'}" data-day="${localInput(day)}">
      <div class="cal-date">${DAYS[day.getDay()]} ${day.getDate()}</div>${items.map((x) => x[1]).join('')}</div>`;
  }).join(''));
  const picked = calPicked && calData.entries.find((e) => e.id === calPicked && e.status === 'scheduled');
  if (!picked) closeCalEdit();
}

function pickCal(id) {
  const e = calData.entries.find((x) => x.id === id);
  calPicked = id;
  $('calEditTitle').textContent = e.title || 'Untitled';
  $('calEditAt').value = localInput(new Date(e.at));
  $('calEdit').querySelector('[data-cal=queue]').hidden = !calData.queue.times.length;
  $('calEdit').hidden = false;
  renderCalendar();
}
function closeCalEdit() {
  $('calEdit').hidden = true;
  calPicked = null;
  $('cal').querySelector('.picked')?.classList.remove('picked');
}
async function movePost(id, body) {
  try {
    const { scheduledAt } = await api('/api/posts/' + id, { method: 'PATCH', body: JSON.stringify(body) });
    toast(`Moved to ${fmtTime(scheduledAt)}`);
    closeCalEdit();
    loadPosts();
    loadStatus().catch(() => {});
  } catch (err) { toast(err.message, true); }
  loadCalendar();
}

$('cal').addEventListener('click', (e) => { const b = e.target.closest('button[data-id]'); if (b) pickCal(b.dataset.id); });
$('calEdit').addEventListener('click', async (e) => {
  const act = e.target.dataset.cal, id = calPicked;
  if (!act) return;
  if (act === 'close') return closeCalEdit();
  if (act === 'save') {
    const when = new Date($('calEditAt').value);
    return isNaN(when) ? toast('Pick a time', true) : movePost(id, { scheduledAt: when.toISOString() });
  }
  if (act === 'queue') return movePost(id, { queue: true });
  try {
    if (act === 'now') {
      if (!confirm('Post this now?')) return;
      await api(`/api/posts/${id}/now`, { method: 'POST' });
    } else if (act === 'cancel') {
      if (!confirm('Cancel this post? The video is deleted from Crosspost.')) return;
      await api('/api/posts/' + id, { method: 'DELETE' });
    }
    closeCalEdit(); loadPosts(); loadCalendar(); loadStatus().catch(() => {});
  } catch (err) { toast(err.message, true); }
});

// Drag to another day (keeps the time) or onto an open queue time (takes its time).
$('cal').addEventListener('dragstart', (e) => {
  const b = e.target.closest?.('button[data-id]');
  if (!b) return;
  calDragging = b.dataset.id;
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', calDragging);
});
const dropZone = (e) => e.target.closest('.cal-open') || e.target.closest('.cal-day');
const clearOver = () => $('cal').querySelectorAll('.over').forEach((x) => x.classList.remove('over'));
$('cal').addEventListener('dragover', (e) => {
  const zone = calDragging && dropZone(e);
  if (!zone) return;
  e.preventDefault();
  if (!zone.classList.contains('over')) { clearOver(); zone.classList.add('over'); }
});
$('cal').addEventListener('dragend', () => { calDragging = null; clearOver(); });
$('cal').addEventListener('drop', (e) => {
  const zone = dropZone(e), id = calDragging;
  if (!zone || !id) return;
  e.preventDefault();
  calDragging = null; clearOver();
  const was = new Date(calData.entries.find((x) => x.id === id).at);
  let to;
  if (zone.dataset.slot) to = new Date(zone.dataset.slot);
  else { to = new Date(zone.dataset.day); to.setHours(was.getHours(), was.getMinutes(), 0, 0); }
  if (to.getTime() !== was.getTime()) movePost(id, { scheduledAt: to.toISOString() });
});
const goWeek = (d) => { calWeek = d; closeCalEdit(); loadCalendar(); };
$('calPrev').addEventListener('click', () => goWeek(plusDays(calWeek, -7)));
$('calNext').addEventListener('click', () => goWeek(plusDays(calWeek, 7)));
$('calToday').addEventListener('click', () => goWeek(startOfWeek(new Date())));

// ---- Queue times ----
const queueDays = new Set([1, 2, 3, 4, 5]);
function renderQueueDays() {
  $('queueDays').innerHTML = DAYS.map((d, i) => `<label class="chip ${queueDays.has(i) ? 'checked' : ''}"><input type="checkbox" value="${i}" ${queueDays.has(i) ? 'checked' : ''} />${d}</label>`).join('');
}
$('queueDays').addEventListener('change', (e) => { const d = Number(e.target.value); e.target.checked ? queueDays.add(d) : queueDays.delete(d); renderQueueDays(); });
const dayNames = (days) => ({ '0123456': 'Every day', '12345': 'Weekdays', '06': 'Weekends' })[days.join('')] || days.map((d) => DAYS[d]).join(', ');
const timeName = (t) => new Date(`2026-01-01T${t}:00`).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
function renderQueueTimes() {
  const { times, tz } = calData.queue;
  const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
  $('queueIntro').textContent = times.length
    ? `“Add to queue” on the Post tab takes the next open time. Workflows set to queue times fill the rest with past videos.${tz !== here ? ` Times are in ${tz.replace(/_/g, ' ')}.` : ''}`
    : 'Pick the times you like to post, such as weekdays at 6 PM. Then add videos to the queue and Crosspost spaces them out for you.';
  draw($('queueList'), times.map((t) => `<li><div class="grow"><span class="name">${timeName(t.time)}</span> <span class="mono">${dayNames(t.days)}</span></div><button class="small" type="button" data-drop="${t.id}">Remove</button></li>`).join(''));
}
async function saveQueue(times) {
  // Existing times keep their time zone; a first set of times uses the one you're in now.
  const tz = calData.queue.times.length ? calData.queue.tz : Intl.DateTimeFormat().resolvedOptions().timeZone;
  try { await api('/api/queue', { method: 'PUT', body: JSON.stringify({ tz, times }) }); await loadStatus(); } catch (err) { toast(err.message, true); }
  loadCalendar();
}
$('queueForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!calData) return;
  if (!queueDays.size) return toast('Pick at least one day', true);
  saveQueue([...calData.queue.times, { days: [...queueDays], time: $('queueTime').value }]);
});
$('queueList').addEventListener('click', (e) => { const id = e.target.dataset.drop; if (id) saveQueue(calData.queue.times.filter((t) => t.id !== id)); });
renderQueueDays();

// ---------- Performance tab ----------
let perf = null, perfTimer;
const short = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
const full = (n) => Number(n).toLocaleString();
const num = (n) => (n === null || n === undefined ? '<span class="none">–</span>' : `<span title="${full(n)}">${short.format(n)}</span>`);
const sum = (list, m) => { const have = list.map((c) => c[m]).filter((n) => n !== null && n !== undefined); return have.length ? have.reduce((a, b) => a + b, 0) : null; };
try { $('perfPeriod').value = localStorage.getItem('crosspost.perfPeriod') || '30'; } catch {}

async function loadPerformance(refresh = false) {
  clearTimeout(perfTimer);
  try {
    perf = refresh ? await api('/api/performance/refresh', { method: 'POST' }) : await api('/api/performance');
    // First visit: fetch the numbers without being asked. (An admin who is only viewing can't start that.)
    if (!perf.at && !perf.running && !refresh && !(status?.openedBy && !status.openedBy.changes)) return loadPerformance(true);
    renderPerformance();
  } catch (err) { toast(err.message, true); }
  if (perf?.running) perfTimer = setTimeout(loadPerformance, 2000);
}

function renderPerformance() {
  const days = Number($('perfPeriod').value);
  const since = days ? new Date(Date.now() - days * 86400000).toISOString() : '';
  const rows = perf.videos.filter((v) => v.at >= since);
  const channels = PLATFORMS.filter((p) => perf.platforms[p]);
  const cells = (p) => rows.map((v) => v.platforms[p]).filter(Boolean);

  $('perfRefresh').disabled = perf.running;
  $('perfRefresh').textContent = perf.running ? 'Updating…' : 'Refresh';
  $('perfAt').textContent = perf.at ? `Updated ${fmtTime(perf.at)}` : '';
  draw($('perfErrors'), channels.filter((p) => perf.platforms[p].error).map((p) => `<div class="stage failed perf-error">${badge(p, 'sm')}<div class="label"><b>${CHANNELS[p].label}</b><span>${perf.platforms[p].at ? 'Showing earlier numbers' : 'No numbers yet'}</span></div><span class="pct">✕</span>
    <div class="why"><p>${esc(perf.platforms[p].error)}</p><details data-k="perf-${p}"><summary>Platform's message</summary><pre>${esc(perf.platforms[p].detail)}</pre></details></div></div>`).join(''));

  const views = sum(rows.flatMap((v) => Object.values(v.platforms)), 'views');
  const likes = sum(rows.flatMap((v) => Object.values(v.platforms)), 'likes');
  $('perfViews').textContent = views === null ? '–' : short.format(views);
  $('perfSub').textContent = rows.length ? `views on ${rows.length} video${rows.length === 1 ? '' : 's'}${likes === null ? '' : ` · ${full(likes)} likes`}` : 'views';
  renderGrowth();

  if (!channels.length) {
    draw($('perfChannels'), `<p class="empty">${perf.running ? 'Getting your numbers…' : 'Connect a channel on the Post tab to see how your videos do.'}</p>`);
    draw($('perfVideos'), '<p class="empty">No videos yet.</p>');
    return;
  }
  const table = channels.map((p) => {
    const c = cells(p), withViews = c.filter((x) => x.views !== null && x.views !== undefined);
    return { p, count: c.length, views: sum(c, 'views'), avg: withViews.length ? sum(withViews, 'views') / withViews.length : null, likes: sum(c, 'likes'), comments: sum(c, 'comments'), shares: sum(c, 'shares') };
  });
  const top = Math.max(0, ...table.map((t) => t.avg || 0));
  const td = (label, html, cls = '') => `<td class="${cls}"><span class="lbl">${label}</span>${html}</td>`;
  const missing = channels.filter((p) => perf.platforms[p].noViews);
  draw($('perfChannels'), `<table class="ptable"><thead><tr><th>Channel</th><th class="avg">Average views per video</th><th>Videos</th><th>Views</th><th>Likes</th><th>Comments</th><th>Shares</th></tr></thead><tbody>
    ${table.map((t) => `<tr><td><span class="chan">${badge(t.p, 'sm')}${CHANNELS[t.p].label}</span></td>
      ${td('Average views', `${num(t.avg === null ? null : Math.round(t.avg))}${t.avg !== null && top ? `<div class="meter"><i style="width:${(t.avg / top) * 100}%"></i></div>` : ''}`, 'avg')}
      ${td('Videos', num(t.count))}${td('Views', num(t.views))}${td('Likes', num(t.likes))}${td('Comments', num(t.comments))}${td('Shares', num(t.shares))}</tr>`).join('')}</tbody></table>
    <p class="mono perf-note">Each platform counts a view its own way, so compare a channel with itself over time more than with the others. “–” means the platform doesn't give that number.${missing.length ? ` ${missing.map((p) => CHANNELS[p].label).join(' and ')} ${missing.length > 1 ? "aren't" : "isn't"} giving view counts; see “Performance” in the README for the extra Meta permissions.` : ''}</p>`);

  const by = $('perfSort').value;
  const score = (v) => (by === 'at' ? v.at : sum(Object.values(v.platforms), by) ?? -1);
  const sorted = [...rows].sort((a, b) => (score(a) < score(b) ? 1 : score(a) > score(b) ? -1 : 0));
  const LIMIT = 100;
  draw($('perfVideos'), !rows.length ? `<p class="empty">${perf.videos.length ? 'No videos in this period.' : perf.running ? 'Getting your numbers…' : 'No videos yet.'}</p>`
    : `${perf.scanned ? '' : '<p class="mono perf-note">To line up the same video across channels, run “Scan my channels” on the Videos tab once.</p>'}
    <table class="ptable"><thead><tr><th>Video</th>${channels.map((p) => `<th><span class="chan">${badge(p, 'sm')}${CHANNELS[p].label}</span></th>`).join('')}<th>Total views</th></tr></thead><tbody>
    ${sorted.slice(0, LIMIT).map((v) => {
      const list = channels.map((p) => v.platforms[p]?.views ?? -1), max = Math.max(...list);
      const several = list.filter((n) => n >= 0).length > 1;
      return `<tr><td><div class="title">${esc(v.title || 'Untitled')}</div><div class="mono">${fmtDate(v.at)}</div></td>${channels.map((p) => {
        const c = v.platforms[p], lbl = `<span class="lbl">${badge(p, 'sm')}</span>`;
        if (!c) return `<td>${lbl}<span class="none">Not posted</span></td>`;
        const n = num(c.views);
        return `<td>${lbl}<span class="${several && c.views === max && max > 0 ? 'best' : ''}">${c.url ? `<a href="${esc(c.url)}" target="_blank" rel="noopener">${n}</a>` : n}</span><div class="mono">${c.likes === null ? '' : `${short.format(c.likes)} likes`}</div></td>`;
      }).join('')}${td('Total', num(sum(Object.values(v.platforms), 'views')))}</tr>`;
    }).join('')}</tbody></table>${sorted.length > LIMIT ? `<p class="mono perf-note">Showing the first ${LIMIT} of ${sorted.length}. Pick a shorter period or another order to see others.</p>` : ''}`);
}

// What each platform gained per day, stacked. Builds up from the day Crosspost starts tracking.
function renderGrowth() {
  const known = Object.keys(perf.days).sort();
  const metric = $('perfMetric').value;
  if (!known.length) {
    draw($('perfChart'), '<p class="mono">What each platform gains per day will appear here as Crosspost tracks it, starting today.</p>');
    return;
  }
  const last = Date.parse(perf.today + 'T12:00:00Z');
  const list = Array.from({ length: 30 }, (_, i) => new Date(last - (29 - i) * 86400000).toISOString().slice(0, 10))
    .map((d) => ({ d, by: perf.days[d] || {}, tracked: d >= known[0] }))
    .map((x) => ({ ...x, n: PLATFORMS.reduce((a, p) => a + (x.by[p]?.[metric] || 0), 0) }));
  // Views a platform doesn't give are left out of the legend, not shown as zero.
  const shown = PLATFORMS.filter((p) => (perf.platforms[p] && !(metric === 'views' && perf.platforms[p].noViews)) || list.some((x) => x.by[p]?.[metric]));
  const max = Math.max(1, ...list.map((x) => x.n));
  const name = (d) => new Date(d + 'T12:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const week = (p) => list.slice(-7).reduce((a, x) => a + (x.by[p]?.[metric] || 0), 0);
  const order = [...shown].reverse(); // first platform at the bottom, like the legend starts with it
  draw($('perfChart'), `<div class="chart">
    <div class="bars" role="group" aria-label="${metric} gained per day on each platform, last 30 days">${list.map((x, i) => `<div class="day" ${x.tracked ? `tabindex="0" data-i="${i}" aria-label="${name(x.d)}: ${shown.map((p) => `${CHANNELS[p].label} ${full(x.by[p]?.[metric] || 0)}`).join(', ')}"` : ''}>
      ${order.filter((p) => x.by[p]?.[metric] > 0).map((p) => `<i class="c-${p}" style="height:${(x.by[p][metric] / max) * 100}%"></i>`).join('')}</div>`).join('')}</div>
    <div class="chart-foot mono"><span>${name(list[0].d)}</span><span>${short.format(max)} on the best day</span><span>Today</span></div>
    <div class="chart-tip" hidden></div></div>
    <div class="legend">${shown.map((p) => `<span><i class="c-${p}"></i><b>${CHANNELS[p].label}</b><span class="mono">+${short.format(week(p))} this week</span></span>`).join('')}</div>
    <details class="chart-days" data-k="chart-days"><summary class="mono">Show the numbers</summary><div><table class="ptable plain"><thead><tr><th>Day</th>${shown.map((p) => `<th>${CHANNELS[p].label}</th>`).join('')}<th>Total</th></tr></thead><tbody>
      ${[...list].reverse().filter((x) => x.tracked).map((x) => `<tr><td>${name(x.d)}</td>${shown.map((p) => `<td>${full(x.by[p]?.[metric] || 0)}</td>`).join('')}<td>${full(x.n)}</td></tr>`).join('')}</tbody></table></div></details>`);
  renderGrowth.tips = list.map((x) => `<b>${name(x.d)} · +${full(x.n)}</b>${shown.map((p) => `<div><i class="c-${p}"></i>${CHANNELS[p].label} +${full(x.by[p]?.[metric] || 0)}</div>`).join('')}`);
}
const tip = (e) => {
  const box = $('perfChart').querySelector('.chart-tip'), day = e.target.closest?.('.day[data-i]');
  if (!box) return;
  box.hidden = !day;
  if (day) { box.innerHTML = renderGrowth.tips[day.dataset.i]; box.style.left = Math.min(82, Math.max(18, ((Number(day.dataset.i) + .5) / 30) * 100)) + '%'; }
};
for (const ev of ['pointerover', 'focusin']) $('perfChart').addEventListener(ev, tip);
for (const ev of ['pointerleave', 'focusout']) $('perfChart').addEventListener(ev, () => { const b = $('perfChart').querySelector('.chart-tip'); if (b) b.hidden = true; });
$('perfRefresh').addEventListener('click', () => loadPerformance(true));
$('perfPeriod').addEventListener('change', () => { try { localStorage.setItem('crosspost.perfPeriod', $('perfPeriod').value); } catch {} if (perf) renderPerformance(); });
$('perfMetric').addEventListener('change', () => perf && renderGrowth());
$('perfSort').addEventListener('change', () => perf && renderPerformance());

// ---------- Comments ----------
let com = null;
const drafts = new Map(); // comment → what you've typed so far, so nothing is lost when the list is redrawn
const comKey = (i) => i.channel + ':' + i.id;

async function loadComments(fresh = false) {
  $('comRefresh').disabled = true;
  if (!com) $('comSummary').textContent = 'Reading your comments…';
  try { if (!status) await loadStatus(); com = await api('/api/comments' + (fresh ? '?fresh=1' : '')); renderComments(); }
  catch (err) { toast(err.message, true); if (!com) $('comSummary').textContent = ''; }
  $('comRefresh').disabled = false;
}

function comRow(i) {
  const k = comKey(i), name = CHANNELS[i.channel].label;
  const said = (r) => `<div class="com-said${r.mine ? ' mine' : ''}"><p><b>${esc(r.mine ? 'You' : r.author)}</b> <span class="mono">${fmtTime(r.at)}</span></p><p class="com-text">${esc(r.text)}</p></div>`;
  return `<li data-k="${esc(k)}">
    <p class="com-post">${badge(i.channel, 'sm')}${i.post.url ? `<a href="${esc(i.post.url)}" target="_blank" rel="noopener">${esc(i.post.title)}</a>` : esc(i.post.title)}</p>
    ${said(i)}${i.replies.length ? `<div class="com-replies">${i.replies.map(said).join('')}</div>` : ''}
    ${drafts.has(k) ? `<form class="com-form"><textarea rows="3" maxlength="2000" aria-label="Your reply to ${esc(i.author)}" placeholder="Reply as your ${name} account">${esc(drafts.get(k))}</textarea>
      <div class="acts"><button class="small com-send" type="submit">Send reply</button><button class="link" type="button" data-com="close">Cancel</button></div></form>`
    : `<div class="acts">${i.canReply === false ? '' : '<button class="small" type="button" data-com="open">Reply</button>'}
      ${i.waiting ? '<button class="small" type="button" data-com="done">Mark as done</button>' : i.replies.at(-1)?.mine || i.mine ? '' : '<button class="link" type="button" data-com="undo">Move back to waiting</button>'}
      ${i.url ? `<a class="com-link" href="${esc(i.url)}" target="_blank" rel="noopener">Open on ${name}</a>` : ''}</div>`}
  </li>`;
}

function renderComments() {
  const a = com.access, on = Object.keys(a).filter((c) => a[c] === 'on');
  const ask = [a.youtube === 'ask' && ['youtube', 'YouTube', 'youtube'], (a.facebook === 'ask' || a.instagram === 'ask') && ['meta', a.facebook !== 'ask' ? 'Instagram' : a.instagram === 'ask' ? 'Facebook and Instagram' : 'Facebook', 'facebook']].filter(Boolean);
  $('comAccess').innerHTML = ask.map(([prov, name, ch]) => `<div class="com-ask">${badge(ch, 'sm')}<p><b>${name}:</b> Crosspost needs your permission to read comments and send your replies.</p>${status.openedBy ? '' : `<a class="btn small" href="/auth/${prov}?comments=1">Allow</a>`}</div>`).join('')
    + Object.entries(com.errors).map(([ch, e]) => `<div class="com-ask">${badge(ch, 'sm')}<div><p><b>${CHANNELS[ch].label}:</b> ${esc(e.error)}</p><details data-k="com-${ch}"><summary>Details</summary><pre>${esc(e.detail)}</pre></details></div></div>`).join('');
  const waiting = com.items.filter((i) => i.waiting).length;
  $('comSummary').textContent = on.length ? `${waiting} waiting · checked ${fmtTime(com.at)}` : '';
  const show = $('comShow').value, ch = $('comChannel').value;
  const list = com.items.filter((i) => (show === 'all' || i.waiting || drafts.has(comKey(i))) && (!ch || i.channel === ch));
  const none = !Object.values(a).some((x) => x !== 'none') ? 'Connect YouTube, Facebook or Instagram on the Post tab to see comments here.'
    : !on.length ? 'Allow at least one channel above to see its comments.'
      : show === 'waiting' && com.items.length ? 'You\'re all caught up. Choose “All comments” to see the rest.' : 'No comments yet.';
  $('comList').innerHTML = list.map(comRow).join('') || `<li class="mono">${none}</li>`;
  $('comTiktok').innerHTML = com.tiktok ? `<div class="com-tiktok"><p>${badge('tiktok', 'sm')} <b>TikTok comments are answered on TikTok.</b> TikTok doesn't let Crosspost read or reply to them.</p>
    ${com.tiktok.length ? `<ul class="list">${com.tiktok.map((v) => `<li><div class="grow"><div class="name">${esc(v.title || 'TikTok video')}</div><div class="acct">${v.comments} comment${v.comments === 1 ? '' : 's'} · ${fmtDate(v.at)}</div></div><a class="btn small" href="${esc(v.url)}" target="_blank" rel="noopener">Open</a></li>`).join('')}</ul>` : ''}</div>` : '';
}

const comItem = (el) => { const k = el.closest('li[data-k]')?.dataset.k; return com.items.find((i) => comKey(i) === k); };
$('comList').addEventListener('click', async (e) => {
  const act = e.target.dataset.com, i = act && comItem(e.target);
  if (!i) return;
  const k = comKey(i);
  if (act === 'open') { drafts.set(k, ''); renderComments(); $('comList').querySelector(`li[data-k="${CSS.escape(k)}"] textarea`)?.focus(); }
  if (act === 'close') { if (drafts.get(k).trim() && !confirm('Discard this reply?')) return; drafts.delete(k); renderComments(); }
  if (act === 'done' || act === 'undo') {
    try { i.waiting = (await api('/api/comments/done', { method: 'POST', body: JSON.stringify({ channel: i.channel, id: i.id, done: act === 'done' }) })).waiting; renderComments(); }
    catch (err) { toast(err.message, true); }
  }
});
$('comList').addEventListener('input', (e) => { const i = comItem(e.target); if (i) drafts.set(comKey(i), e.target.value); });
$('comList').addEventListener('submit', async (e) => {
  e.preventDefault();
  const i = comItem(e.target), k = comKey(i), text = drafts.get(k).trim();
  if (!text) return toast('Write a reply first', true);
  const button = e.target.querySelector(".com-send");
  button.disabled = true; button.textContent = 'Sending…';
  try {
    Object.assign(i, await api('/api/comments/reply', { method: 'POST', body: JSON.stringify({ channel: i.channel, id: i.id, text }) }));
    drafts.delete(k);
    toast(`Reply posted on ${CHANNELS[i.channel].label} ✓`);
  } catch (err) { toast(err.message, true); }
  renderComments();
});
$('comRefresh').addEventListener('click', () => loadComments(true));
for (const id of ['comShow', 'comChannel']) $(id).addEventListener('change', () => com && renderComments());

// ---------- Account page ----------
const accessRow = (e, who) => `<li><div class="grow"><div class="name">${esc(who)}</div>
  <div class="acct">${{ changes: 'Turned on changes', 'two-step-off': 'Turned off two-step sign-in' }[e.event] || 'Opened to view'} · ${fmtTime(e.at)}</div></div></li>`;

async function loadAccount() {
  try {
    if (!status) await loadStatus();
    const owner = !status.openedBy && status.passwordProtected; // only the owner sees and changes how they sign in
    $('ownerArea').hidden = !owner;
    $('dataArea').hidden = !!status.openedBy;
    $('deleteForm').hidden = !owner || !!status.user?.admin;
    if (owner) renderSecurity(await api('/api/account'));
    const log = status.user?.admin ? [] : await api('/api/account/access');
    $('accessArea').hidden = !!status.user?.admin;
    $('accessList').innerHTML = log.map((e) => accessRow(e, e.admin)).join('') || '<li class="mono">Never.</li>';
  } catch (err) { toast(err.message, true); }
}

function renderSecurity(a) {
  $('deleteCode').hidden = !a.twoStep;
  $('signIns').innerHTML = a.signIns.map((s) => `<li><div class="grow"><div class="name">${esc(s.device)}</div><div class="acct">${fmtTime(s.at)}</div></div></li>`).join('') || '<li class="mono">Sign-ins from now on are listed here.</li>';
  const password = '<input type="password" name="password" aria-label="Your password" placeholder="Your password" autocomplete="current-password" required />';
  $('twoStep').innerHTML = a.twoStep
    ? `<p class="name">Two-step sign-in is on</p>
      <p class="mono">You need a code from your authenticator app each time you sign in. ${a.recoveryLeft} of 8 recovery codes left.</p>
      <details class="options"><summary>Turn it off</summary><form class="stack section-gap-s" data-step="off">${password}
        <input name="code" aria-label="Two-step code" placeholder="Two-step code" autocomplete="one-time-code" required />
        <div><button class="small" type="submit">Turn off</button></div></form></details>`
    : `<p class="name">Two-step sign-in</p>
      <p class="mono">After your password, you also type a code from an app on your phone, such as Google Authenticator. Someone who learns your password still can't get in.</p>
      <form class="stack" data-step="begin">${password}<div><button class="small" type="submit">Set it up</button></div></form>`;
}
$('twoStep').addEventListener('submit', async (e) => {
  e.preventDefault();
  const step = e.target.dataset.step;
  const body = JSON.stringify(Object.fromEntries(new FormData(e.target)));
  try {
    if (step === 'begin') {
      const s = await api('/api/account/two-step', { method: 'POST', body });
      $('twoStep').innerHTML = `<p class="name">Set up two-step sign-in</p>
        <p>Scan this with your authenticator app. On your phone, <a href="${esc(s.uri)}">open it in the app</a> or type the key.</p>
        <div class="qr" role="img" aria-label="QR code for your authenticator app">${s.qr}</div>
        <p class="mono">${esc(s.secret)}</p>
        <form class="stack" data-step="confirm"><input name="code" aria-label="The 6 digits it shows" placeholder="The 6 digits it shows" inputmode="numeric" autocomplete="one-time-code" required />
          <div><button class="small" type="submit">Turn on</button></div></form>`;
    }
    if (step === 'confirm') {
      const { recovery } = await api('/api/account/two-step/confirm', { method: 'POST', body });
      $('twoStep').innerHTML = `<p class="name">Two-step sign-in is on</p>
        <p>Save these recovery codes somewhere safe, away from your phone. Each one works once if you lose it. They aren't shown again.</p>
        <div class="codes">${recovery.map((c) => `<span>${esc(c)}</span>`).join('')}</div>
        <div><button class="small" type="button" data-copy="${esc(recovery.join('\n'))}">Copy codes</button></div>`;
    }
    if (step === 'off') { await api('/api/account/two-step/off', { method: 'POST', body }); toast('Two-step sign-in is off'); loadAccount(); }
  } catch (err) { toast(err.message, true); }
});
$('twoStep').addEventListener('click', async (e) => {
  if (!e.target.dataset.copy) return;
  try { await navigator.clipboard.writeText(e.target.dataset.copy); toast('Copied ✓'); } catch { toast('Couldn\'t copy. Write them down instead.', true); }
});
$('signOutOthers').addEventListener('click', async () => {
  try { await api('/api/account/sign-out-others', { method: 'POST' }); toast('Every other device is signed out ✓'); } catch (err) { toast(err.message, true); }
});
$('deleteForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!confirm('Delete your account and everything in it? This can\'t be undone.')) return;
  try {
    const { notRevoked } = await api('/api/account', { method: 'DELETE', body: JSON.stringify({ password: $('deletePass').value, code: $('deleteCode').value }) });
    if (notRevoked.length) alert('Your account is deleted. Some platforms didn\'t confirm that Crosspost\'s access was cancelled, so also remove Crosspost in the app settings of: ' + notRevoked.map((p) => ({ youtube: 'Google', tiktok: 'TikTok', meta: 'Facebook' }[p])).join(', ') + '.');
    location.href = '/about';
  } catch (err) { toast(err.message, true); }
});
$('agreeBtn').addEventListener('click', async () => {
  try { await api('/api/account/agree', { method: 'POST' }); await loadStatus(); showTab(); } catch (err) { toast(err.message, true); }
});

let beforeAccount = '#post';
$('accountBtn').addEventListener('click', () => {
  if (!['#account', '#admin'].includes(location.hash)) beforeAccount = location.hash || '#post';
  location.hash = 'account';
});
$('accountClose').addEventListener('click', () => (location.hash = beforeAccount));
$('adminBtn').addEventListener('click', () => (location.hash = 'admin'));

$('pwForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/account/password', { method: 'POST', body: JSON.stringify({ current: $('pwCurrent').value, next: $('pwNext').value }) });
    $('pwForm').reset();
    toast('Password updated ✓ Your other devices are signed out.');
  } catch (err) { toast(err.message, true); }
});

// ---------- Admin panel ----------
function userRow(u) {
  const you = u.id === status.user.id;
  const connected = Object.keys(CHANNELS).filter((ch) => u.channels[ch]);
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const facts = [`${u.count.posted} posted`, `${u.count.failed} failed`, `${u.count.scheduled} scheduled`,
    u.workflows.total ? `${u.workflows.on} of ${plural(u.workflows.total, 'workflow')} on` : 'no workflows', `${fmtSize(u.bytes)} stored`];
  const name = esc(u.username);
  return `<li class="user-row">
    <div>
      <div class="who-line"><div class="name">${name}${u.admin ? ' <span class="mono">· admin</span>' : ''}${you ? ' <span class="mono">· you</span>' : ''}</div>
        ${u.admin ? '' : `<button class="small" data-open="${u.id}">Impersonate</button>`}</div>
      <div class="acct">${u.lastSeenAt ? `Last here ${fmtTime(u.lastSeenAt)}` : 'Not seen yet'} · ${u.signedUp ? 'signed up' : 'added'} ${fmtDate(u.createdAt)} · two-step ${u.twoStep ? 'on' : 'off'}</div>
      <div class="user-chans">${connected.map((ch) => `<span class="chan">${badge(ch, 'sm')}${esc(u.channels[ch])}</span>`).join('') || '<span class="off">No channels connected</span>'}</div>
      <div class="acct section-gap-s">Last 30 days: ${facts.join(' · ')}</div>
    </div>
    <div class="acts">${you ? '' : `<button class="small" data-reset="${u.id}" data-name="${name}">Reset password</button>${u.twoStep && !u.admin ? `
      <button class="small" data-twostep="${u.id}" data-name="${name}">Turn off two-step</button>` : ''}
      <button class="small" data-remove="${u.id}" data-name="${name}">Remove</button>`}</div>
    ${u.problems.length ? `<details class="full" data-k="problems-${u.id}"><summary>${plural(u.problemCount, 'problem')} in the last 30 days</summary>
      ${u.problems.map((p) => `<div class="problem"><p><b>${esc(p.workflow || CHANNELS[p.channel]?.label)}</b>${p.title ? ` · ${esc(p.title)}` : ''} <span class="mono">${fmtTime(p.at)}</span></p>
        <p>${esc(p.error)}</p>${p.detail ? `<pre>${esc(p.detail)}</pre>` : ''}</div>`).join('')}
      ${u.problemCount > u.problems.length ? `<p class="mono">Showing the latest ${u.problems.length}. Open the account to see the rest.</p>` : ''}</details>` : ''}
  </li>`;
}

let adminTimer;
async function loadAdmin() {
  clearTimeout(adminTimer);
  try {
    if (!status) await loadStatus();
    if (!status.user?.admin) return showTab();
    const d = await api('/api/admin');
    const s = d.storage;
    $('adminSummary').textContent = `${d.users.length} ${d.users.length === 1 ? 'person' : 'people'}${s.total ? ` · ${fmtSize(s.free)} of ${fmtSize(s.total)} storage free` : ''}`;
    $('signUps').checked = d.signUps.on;
    $('signUpsNote').textContent = d.signUps.full ? `Crosspost is full (${d.signUps.max} people), so new accounts are closed until someone leaves.`
      : d.signUps.on ? 'The homepage shows “Create an account”. New people appear in the list above. '
        + { on: 'The human check is on.', half: 'The human check is off: Railway has only one of its two keys.', off: 'The human check is off until its two keys are added in Railway.' }[d.signUps.captcha] : 'Only people you add can sign in.';
    draw($('userList'), d.users.map(userRow).join(''));
    draw($('adminLog'), d.log.map((e) => accessRow(e, e.username)).join('') || '<li class="mono">None yet.</li>');
  } catch (err) { toast(err.message, true); }
  adminTimer = setTimeout(() => { if (!$('adminView').hidden) loadAdmin(); }, 15000);
}

$('userList').addEventListener('click', async (e) => {
  const { open, reset, remove, twostep, name } = e.target.dataset;
  try {
    if (open) { await api(`/api/admin/open/${open}`, { method: 'POST' }); freshStart('post'); }
    if (reset) {
      const pw = prompt(`New password for ${name} (12+ characters):`);
      if (!pw) return;
      await api(`/api/users/${reset}/password`, { method: 'POST', body: JSON.stringify({ password: pw }) });
      toast(`Password reset for ${name}`);
    }
    if (twostep) {
      if (!confirm(`Turn off two-step sign-in for ${name}? Do this only if ${name} asked you to, for example after losing a phone.`)) return;
      await api(`/api/users/${twostep}/two-step-off`, { method: 'POST' });
      toast(`Two-step sign-in is off for ${name}`);
      loadAdmin();
    }
    if (remove) {
      if (!confirm(`Remove ${name}? Their connections and post history are deleted. Videos already published stay up.`)) return;
      await api(`/api/users/${remove}`, { method: 'DELETE' });
      toast(`${name} removed`);
      loadAdmin();
    }
  } catch (err) { toast(err.message, true); }
});

$('signUps').addEventListener('change', async (e) => {
  try { await api('/api/admin/sign-ups', { method: 'POST', body: JSON.stringify({ on: e.target.checked }) }); } catch (err) { toast(err.message, true); }
  loadAdmin();
});

$('addUserForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const u = await api('/api/users', { method: 'POST', body: JSON.stringify({ username: $('newUser').value, password: $('newPass').value }) });
    $('addUserForm').reset();
    toast(`${u.username} can now sign in ✓`);
    loadAdmin();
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
  // Also looked for on a normal start: a video shared while signed out waits here until you've signed in.
  if (!('caches' in window)) return;
  try {
    if (!OPENED_FROM_SHARE && !(await caches.has('crosspost-share'))) return;
    const cache = await caches.open('crosspost-share');
    const [videoRes, metaRes] = await Promise.all([cache.match('/shared/video'), cache.match('/shared/meta')]);
    if (!OPENED_FROM_SHARE && !metaRes) return;
    const shared = metaRes ? await metaRes.json() : {};
    if (Date.now() - (shared.at || Date.now()) > 24 * 60 * 60_000) { await caches.delete('crosspost-share'); return; } // forgotten
    if (videoRes) {
      const blob = await videoRes.blob();
      const name = decodeURIComponent(videoRes.headers.get('X-File-Name') || 'shared-video.mp4');
      setVideo(new File([blob], name, { type: blob.type || 'video/mp4' }));
      toast('Video ready. Add a caption and post.');
    } else {
      toast('That share had no video in it', true);
    }
    if (metaRes) {
      const text = [shared.title, shared.text].filter(Boolean).join('\n');
      if (text && !$('description').value) { $('description').value = text; $('description').dispatchEvent(new Event('input')); }
    }
    await Promise.all([cache.delete('/shared/video'), cache.delete('/shared/meta')]);
  } catch (err) {
    toast('Could not open the shared video: ' + err.message, true);
  }
}

const statusReady = loadStatus().catch((e) => toast(e.message, true));
loadPosts();
loadWorkflows();
loadReleases();
showTab();
statusReady.then(() => status && !status.openedBy && receiveSharedVideo()); // only once we know you're signed in
