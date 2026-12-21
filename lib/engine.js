// Posting engine: sends a post to its channels without ever posting the same video twice.
//
// Each result: { status: pending|posting|done|skipped|failed, uncertain?, committed?, ... }
//   committed  saved just before the request that can make a video public. If the app stops or the
//              reply is lost after that, the video MAY be live, so the result becomes `uncertain`.
//   uncertain  never re-sent until the platform (or you) says whether it went out.
const crypto = require('crypto');
const fs = require('fs');
const { state, save, restored } = require('./db');
const youtube = require('./youtube');
const meta = require('./meta');
const tiktok = require('./tiktok');
const ledger = require('./ledger');
const { explain } = require('./explain');

const channels = {
  youtube: { api: youtube, provider: 'youtube', label: 'YouTube' },
  facebook: { api: meta.facebook, provider: 'meta', label: 'Facebook' },
  instagram: { api: meta.instagram, provider: 'meta', label: 'Instagram' },
  tiktok: { api: tiktok, provider: 'tiktok', label: 'TikTok' },
};

const RECHECK_MS = 5 * 60_000;
const SETTLE_MS = 60_000; // a platform may need a moment before a just-sent video shows up in checks
const running = new Set();
const finishedHooks = [];

function createPost({ userId, scheduledAt = null, title = '', description = '', options = {}, video, thumbnail = null, channels: targets, source = null }) {
  const post = {
    id: crypto.randomUUID(),
    userId,
    createdAt: new Date().toISOString(),
    scheduledAt,
    status: scheduledAt ? 'scheduled' : 'queued',
    title, description, options, video, thumbnail, source,
    channels: targets,
    results: Object.fromEntries(targets.map((c) => [c, { status: 'pending' }])),
  };
  state.posts.unshift(post);
  save();
  return post;
}

function removeFiles(post) {
  for (const f of [post.video, post.thumbnail]) if (f) fs.rm(f.path, { force: true }, () => {});
}

// ---- One sender at a time per video + channel ----
const inFlight = new Map();
async function claim(post, ch, onWait) {
  for (;;) {
    const names = ledger.keysFor(post).map((k) => `${post.userId}|${ch}|${k}`);
    const other = names.map((n) => inFlight.get(n)).find(Boolean);
    if (!other) {
      let done;
      const ticket = new Promise((r) => { done = r; });
      for (const n of names) inFlight.set(n, ticket);
      return () => { for (const n of names) if (inFlight.get(n) === ticket) inFlight.delete(n); done(); };
    }
    onWait();
    await other; // then look again: it may have been posted, or it may be our turn
  }
}

const settled = (r) => r.status === 'done' || r.status === 'skipped';

function markDone(post, ch, out) {
  const r = post.results[ch];
  Object.assign(r, { status: 'done', stage: 'done', progress: 100, url: out.url || null, id: out.id || null, videoId: out.videoId || null,
    warning: out.warning || null, error: null, detail: null, at: new Date().toISOString() });
  delete r.uncertain; delete r.committed;
  ledger.record(post, ch, r);
}

// Another post of the same video that may already have gone out on this channel.
function unresolvedTwin(post, ch) {
  const keys = new Set(ledger.keysFor(post));
  return state.posts.find((p) => p !== post && p.userId === post.userId && p.results[ch]?.uncertain && ledger.keysFor(p).some((k) => keys.has(k)));
}

// Ask the platform whether an uncertain post went out. Returns 'posted' | 'absent' | 'unknown'.
async function check(post, ch) {
  const r = post.results[ch];
  const c = r.committed;
  const label = channels[ch].label;
  let v = { state: 'unknown' };
  if (c?.ref) { try { v = await channels[ch].api.verify(post, c); } catch (e) { console.error(`[check ${post.id} → ${ch}]`, e.message); } }
  r.checkedAt = new Date().toISOString();
  if (v.state === 'posted') {
    markDone(post, ch, { ...v, warning: `The reply got lost, but ${label} confirms the video is there.` });
    return 'posted';
  }
  if (v.state === 'absent' && (v.sure || c.rejected || Date.now() - Date.parse(c.at) > SETTLE_MS)) {
    delete r.uncertain; delete r.committed;
    r.status = 'failed';
    r.error = c.rejected ? c.reason : `${label} confirms this video did not go out. It's safe to retry.`;
    save();
    return 'absent';
  }
  Object.assign(r, { status: 'failed', uncertain: true, error: `This may already be on ${label}: the reply got lost. Crosspost keeps checking and won't send it again until it knows.` });
  save();
  return 'unknown';
}

async function sendTo(post, ch, force) {
  const r = post.results[ch];
  if (settled(r)) return;
  const before = { status: r.status, error: r.error };
  Object.assign(r, { status: 'posting', stage: 'waiting', progress: null });
  const release = await claim(post, ch, save);
  try {
    if (r.uncertain && !force && (await check(post, ch)) !== 'absent') return;
    if (ledger.isPosted(post.userId, ledger.keysFor(post), ch)) {
      Object.assign(r, { status: 'skipped', error: null, detail: null, warning: 'Skipped: this video is already there.' });
      delete r.uncertain; delete r.committed;
      return;
    }
    const twin = !force && unresolvedTwin(post, ch);
    if (twin) {
      Object.assign(r, { status: 'failed', error: `Another post of this video may already be on ${channels[ch].label}. Settle that one first (“${twin.title || 'untitled'}”).`, detail: null });
      return;
    }

    delete r.uncertain; delete r.committed;
    Object.assign(r, { status: 'posting', stage: 'uploading', progress: 0, error: null, detail: null, warning: null, failedAt: null });
    save();
    // Live progress stays in memory (the posts API reads it directly); saved to disk only on stage changes.
    const report = (stage, progress = null) => {
      const changed = stage !== r.stage;
      r.stage = stage;
      r.progress = progress == null ? null : Math.max(0, Math.min(100, Math.round(progress)));
      if (changed) save();
    };
    const commit = (ref) => { r.committed = { at: new Date().toISOString(), ref }; save(); };
    try {
      markDone(post, ch, await channels[ch].api.publish(post, report, commit));
    } catch (e) {
      console.error(`[post ${post.id} → ${ch}]`, e);
      const { reason, detail } = explain(e.message);
      Object.assign(r, { status: 'failed', failedStage: r.stage, error: reason, detail, failedAt: new Date().toISOString() });
      const rejected = e.definitive || (e.status >= 400 && e.status < 500);
      if (r.committed && (!rejected || e.checkAnyway)) {
        r.uncertain = true;
        Object.assign(r.committed, { rejected, reason });
        await check(post, ch);
      } else delete r.committed;
    }
  } catch (e) {
    // Not a platform problem (e.g. the disk is full): keep whatever we knew.
    console.error(`[post ${post.id} → ${ch}] internal`, e);
    if (r.status === 'posting') Object.assign(r, { status: 'failed', error: before.error || explain(e.message).reason, detail: e.message });
  } finally {
    release();
  }
}

function finish(post) {
  const results = Object.values(post.results);
  const ok = results.filter(settled).length;
  post.status = ok === results.length ? 'done' : ok ? 'partial' : 'failed';
  post.finishedAt = new Date().toISOString();
  // Keep files around if anything failed so you can hit Retry; otherwise free the disk.
  if (post.status === 'done') removeFiles(post);
  save();
  for (const fn of finishedHooks) fn(post);
}

// only: send to just this channel. force: you confirmed it isn't live, so skip the "may be live" checks.
async function runPost(post, { only = null, force = false } = {}) {
  if (running.has(post.id)) return;
  running.add(post.id);
  try {
    post.status = 'posting';
    post.startedAt = new Date().toISOString();
    save();
    await Promise.all(post.channels.filter((ch) => !only || ch === only).map((ch) => sendTo(post, ch, force)));
    finish(post);
  } catch (e) {
    console.error(`[post ${post.id}]`, e);
    post.status = 'failed';
  } finally {
    running.delete(post.id);
  }
}

// Your answer to "did this one go out?"
function resolve(post, ch, posted) {
  if (!post.results[ch]?.uncertain || running.has(post.id)) throw new Error('This one is already settled');
  if (posted) { markDone(post, ch, { warning: 'Marked as posted by you.' }); finish(post); return; }
  if (!fs.existsSync(post.video.path)) { // nothing left to send: just settle it, so a new post of this video isn't held back
    const r = post.results[ch];
    delete r.uncertain; delete r.committed;
    r.error = 'Not posted. The video file has been cleaned up, so upload it again to post it.';
    finish(post);
    return;
  }
  runPost(post, { only: ch, force: true });
}

async function recheckUncertain() {
  for (const post of [...state.posts]) {
    const open = Object.keys(post.results || {}).filter((ch) => post.results[ch].uncertain);
    if (!open.length || running.has(post.id) || Date.now() - Date.parse(post.startedAt || post.createdAt) > 7 * 24 * 60 * 60_000) continue;
    running.add(post.id);
    try {
      let changed = false;
      for (const ch of open) if ((await check(post, ch)) !== 'unknown') changed = true;
      if (changed) finish(post);
    } catch (e) { console.error('[recheck]', e); } finally { running.delete(post.id); }
  }
}

// Startup: sort out anything the last run left unfinished.
function recover() {
  for (const post of state.posts) {
    if (restored && post.status === 'scheduled' && Date.parse(post.scheduledAt) <= Date.now()) {
      // The backup is older than the lost data, so this may have gone out already.
      for (const r of Object.values(post.results)) Object.assign(r, { status: 'failed', uncertain: true, committed: { at: post.scheduledAt }, error: 'Your data was restored from a backup, so this may already have been posted. Check the channel first.' });
      post.status = 'failed';
      continue;
    }
    if (post.status !== 'posting' && post.status !== 'queued') continue;
    for (const [ch, r] of Object.entries(post.results)) {
      if (r.status !== 'posting' && r.status !== 'pending') continue;
      const { reason } = explain('Interrupted');
      Object.assign(r, { status: 'failed', failedStage: r.stage || null, error: reason, detail: 'Interrupted: the app restarted while posting' });
      if (r.committed || r.uncertain) Object.assign(r, { uncertain: true, error: `The app restarted just as this was going out, so it may already be on ${channels[ch].label}. Checking…` });
    }
    post.status = Object.values(post.results).some(settled) ? 'partial' : 'failed';
  }
  save();
}

function start() {
  setTimeout(recheckUncertain, 5_000);
  setInterval(recheckUncertain, RECHECK_MS);
  // Scheduled posts missed while the app was off go out on the next start.
  setInterval(() => {
    const now = Date.now();
    for (const post of state.posts) if (post.status === 'scheduled' && new Date(post.scheduledAt).getTime() <= now) runPost(post);
  }, 20_000);
}

module.exports = { channels, createPost, runPost, resolve, recover, recheckUncertain, start, removeFiles, isRunning: (id) => running.has(id), onFinished: (fn) => finishedHooks.push(fn) };
