// Workflows: watch a user's TikTok and automatically cross-post videos to their other channels.
//   mode "new"     → only videos posted on TikTok after the workflow was created
//   mode "backlog" → only older videos, oldest first, capped at `dailyLimit` per day
//   mode "both"    → both of the above (new videos are never held back by the daily cap)
// Every workflow runs on a cycle (every CYCLE_MS). Duplicates are skipped via the ledger.
const crypto = require('crypto');
const fs = require('fs');
const { state, save } = require('./db');
const tiktok = require('./tiktok');
const ytdlp = require('./ytdlp');
const ledger = require('./ledger');
const storage = require('./storage');
const queue = require('./queue');
const { explain } = require('./explain');

const CYCLE_MS = 5 * 60 * 1000;
const MAX_PER_CYCLE = 3;          // keeps any one cycle short
const RETRY_AFTER_MIN = [15, 60]; // a failed download is tried again after these waits, then given up
const PAUSE_AFTER = 3;            // downloads failing in a row: TikTok is probably blocking us, so take a break
const MIN_ROOM = 200 * 1024 * 1024; // don't start a download with less room than this
const PAUSE_MS = 60 * 60 * 1000;
const DESTINATIONS = ['youtube', 'facebook', 'instagram'];

let hooks = null; // { createPost, runPost, channelReady, uploadDir }
const HELD = 'Waiting for you: confirm a possible match in the Videos tab';
const busy = new Set();

function init(h) {
  hooks = h;
  state.workflows ||= [];
  state.posted ||= {};
  // Items that were in progress when the app stopped: downloads start over, posts take their post's outcome.
  for (const wf of state.workflows) {
    if (hooks.restored) { wf.enabled = false; wf.lastError = 'Paused: your data was restored from a backup. Run “Scan my channels”, then resume.'; }
    for (const it of wf.items) {
      if (it.status === 'downloading') it.status = 'queued';
      if (it.status !== 'posting') continue;
      const post = state.posts.find((p) => p.id === it.postId);
      if (post) settle(it, post);
      else Object.assign(it, { status: 'failed', note: 'The app restarted while this was posting. Try again.' });
    }
  }
  save();
  setTimeout(runAll, 30 * 1000);
  setInterval(runAll, CYCLE_MS);
}

// Copy a post's outcome onto its workflow item (also after a later Retry from the Posts list).
function settle(item, post) {
  const results = Object.entries(post.results);
  item.status = results.every(([, r]) => r.status === 'skipped') ? 'skipped'
    : { done: 'posted', partial: 'partial' }[post.status] || 'failed';
  const errs = results.filter(([, r]) => r.status === 'failed').map(([ch, r]) => `${ch}: ${r.error}`);
  item.note = [item.skipNote, ...(item.status === 'skipped' ? ['Already posted to every selected platform'] : errs)].filter(Boolean).join(' · ') || null;
  item.finishedAt = new Date().toISOString();
}

function onPostFinished(post) {
  for (const wf of state.workflows || []) for (const it of wf.items) if (it.postId === post.id) settle(it, post);
  save();
}

const dayKey = (tz, d = new Date()) => {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d); }
  catch { return d.toISOString().slice(0, 10); }
};

function backlogUsedToday(wf) {
  const today = dayKey(wf.tz);
  return wf.items.filter((i) => i.kind === 'backlog' && i.attemptDay === today).length;
}

function summary(wf) {
  const count = (s) => wf.items.filter((i) => i.status === s).length;
  const { items, ...rest } = wf;
  return {
    ...rest,
    running: busy.has(wf.id),
    counts: {
      total: items.length, queued: count('queued'), posted: count('posted'), partial: count('partial'),
      failed: count('failed'), skipped: count('skipped'), working: count('downloading') + count('posting'),
    },
    backlogToday: backlogUsedToday(wf),
  };
}

function create(userId, body) {
  const destinations = (Array.isArray(body.destinations) ? body.destinations : []).filter((d) => DESTINATIONS.includes(d));
  if (!destinations.length) throw new Error('Pick at least one platform to post to');
  const mode = ['new', 'backlog', 'both'].includes(body.mode) ? body.mode : 'new';
  const dailyLimit = Math.max(1, Math.min(20, parseInt(body.dailyLimit, 10) || 5));
  const wf = {
    id: crypto.randomUUID(),
    userId,
    name: String(body.name || '').trim().slice(0, 60) || 'TikTok → ' + destinations.map((d) => ({ youtube: 'YouTube', facebook: 'Facebook', instagram: 'Instagram' })[d]).join(', '),
    source: 'tiktok',
    mode,
    destinations,
    dailyLimit,
    timing: body.timing === 'queue' ? 'queue' : 'anytime', // when past videos go out (new ones always go right away)
    queueSince: new Date().toISOString(),
    youtubePrivacy: ['public', 'unlisted', 'private'].includes(body.youtubePrivacy) ? body.youtubePrivacy : 'public',
    madeForKids: body.madeForKids === true,
    tz: String(body.tz || 'UTC').slice(0, 60),
    enabled: true,
    createdAt: new Date().toISOString(),
    lastRunAt: null,
    lastError: null,
    lastErrorDetail: null,
    backfilled: false,
    items: [],
  };
  state.workflows.push(wf);
  save();
  run(wf); // first check right away
  return wf;
}

const remainingFor = (wf, id) => wf.destinations.filter((d) => !ledger.isPosted(wf.userId, ['tiktok:' + id], d));

// ---- Find TikTok videos (official API) ----
async function sync(wf) {
  const known = new Set(wf.items.map((i) => i.videoId));
  const startedAt = Date.parse(wf.createdAt);
  const fullScan = !wf.backfilled && wf.mode !== 'new';
  let cursor;
  for (let page = 0; page < (fullScan ? 200 : 3); page++) {
    const data = await tiktok.listVideos(wf.userId, cursor);
    let fresh = 0;
    for (const v of data.videos || []) {
      if (known.has(v.id)) continue;
      known.add(v.id);
      const posted = v.create_time * 1000;
      const isNew = posted >= startedAt;
      if ((wf.mode === 'new' && !isNew) || (wf.mode === 'backlog' && isNew)) continue;
      const item = {
        videoId: v.id,
        postedAt: new Date(posted).toISOString(),
        caption: v.video_description || v.title || '',
        url: v.share_url,
        cover: v.cover_image_url || null,
        kind: isNew ? 'new' : 'backlog',
        status: 'queued',
      };
      // Posted to TikTok by Crosspost itself? Then this ties it to the original video and where that already went.
      ledger.originOf(wf.userId, { id: v.id, caption: item.caption, at: item.postedAt, url: v.share_url });
      if (!remainingFor(wf, v.id).length) Object.assign(item, { status: 'skipped', note: 'Already posted to every selected platform' });
      wf.items.push(item);
      fresh++;
    }
    if (!data.has_more) { if (fullScan) wf.backfilled = true; break; }
    if (!fullScan && fresh === 0) break; // nothing new on the newest page: stop early
    cursor = data.cursor;
  }
  if (fullScan && !wf.backfilled && wf.mode !== 'new') wf.backfilled = true;
}

function nextItem(wf) {
  const waiting = wf.items.filter((i) => i.status === 'queued');
  for (const i of waiting) {
    const held = ledger.awaitingReview(wf.userId, i.videoId, remainingFor(wf, i.videoId));
    if (held) i.note = HELD; else if (i.note === HELD) i.note = null;
  }
  const now = Date.now();
  const queued = waiting.filter((i) => i.note !== HELD && !(Date.parse(i.retryAt) > now)).sort((a, b) => a.postedAt.localeCompare(b.postedAt));
  const fresh = queued.find((i) => i.kind === 'new');
  if (fresh) return fresh;
  if (backlogUsedToday(wf) >= wf.dailyLimit) return null;
  const past = queued.find((i) => i.kind === 'backlog') || null;
  if (past && wf.timing === 'queue') {
    past.slot = queue.takeDue(wf.userId, wf.queueSince);
    if (!past.slot) return null;
  }
  return past;
}

// Which past video is likely to fill each open slot: an estimate for the calendar, [{ at, wf, item }].
function planned(userId, slots) {
  const wfs = (state.workflows || []).filter((w) => w.userId === userId && w.enabled && w.timing === 'queue').map((wf) => ({
    wf, perDay: { [dayKey(wf.tz)]: backlogUsedToday(wf) },
    items: wf.items.filter((i) => i.status === 'queued' && i.kind === 'backlog' && i.note !== HELD).sort((a, b) => a.postedAt.localeCompare(b.postedAt)),
  }));
  const out = [], used = new Set();
  for (const at of slots) {
    for (const w of wfs) {
      const day = dayKey(w.wf.tz, new Date(at));
      while (w.items.length && used.has(w.items[0].videoId)) w.items.shift();
      if (!w.items.length || (w.perDay[day] || 0) >= w.wf.dailyLimit) continue;
      const item = w.items.shift();
      used.add(item.videoId);
      w.perDay[day] = (w.perDay[day] || 0) + 1;
      out.push({ at, wf: w.wf, item });
      break;
    }
  }
  return out;
}

function setTiming(wf, timing) {
  if (timing !== 'queue' && timing !== 'anytime') return;
  if (timing === 'queue' && wf.timing !== 'queue') wf.queueSince = new Date().toISOString();
  wf.timing = timing;
}

function firstLine(text) {
  const line = String(text || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
  const noTags = line.replace(/(^|\s)#\S+/g, '').trim();
  return (noTags || line).slice(0, 100);
}

// ---- Download one TikTok and cross-post it ----
async function processItem(wf, item) {
  item.note = null; item.detail = null; item.skipNote = null; item.retryAt = null;
  ledger.originOf(wf.userId, { id: item.videoId, caption: item.caption, at: item.postedAt, url: item.url });

  // Trying again: finish the earlier post first, so a video that may already be live is checked, not re-sent.
  const earlier = item.postId && state.posts.find((p) => p.id === item.postId);
  const unfinished = earlier ? earlier.channels.filter((c) => earlier.results[c].status === 'failed') : [];
  if (unfinished.length && fs.existsSync(earlier.video.path)) {
    item.status = 'posting';
    await hooks.runPost(earlier);
    settle(item, earlier);
    save();
    const open = remainingFor(wf, item.videoId).filter((d) => !unfinished.includes(d) && hooks.channelReady(d, wf.userId));
    if (!open.length) return; // otherwise a channel connected since then still needs it
  }
  if (!remainingFor(wf, item.videoId).length) {
    Object.assign(item, { status: 'skipped', note: 'Already posted to every selected platform' });
    save();
    return;
  }

  item.status = 'downloading';
  save();

  let file;
  try {
    file = await ytdlp.downloadTikTok(item.url, hooks.uploadDir);
  } catch (e) {
    const { reason, detail } = explain(e.message);
    item.tries = (item.tries || 0) + 1;
    const mins = RETRY_AFTER_MIN[item.tries - 1];
    Object.assign(item, mins
      ? { status: 'queued', retryAt: new Date(Date.now() + mins * 60_000).toISOString(), note: `Download failed (try ${item.tries} of ${RETRY_AFTER_MIN.length + 1}). ${reason}`, detail }
      : { status: 'failed', note: reason, detail });
    wf.downloadFails = (wf.downloadFails || 0) + 1;
    if (wf.downloadFails >= PAUSE_AFTER) {
      wf.waitUntil = new Date(Date.now() + PAUSE_MS).toISOString();
      wf.lastError = 'Several TikTok downloads failed in a row. Taking a break for an hour, then trying again.';
      wf.lastErrorDetail = detail;
    }
    save();
    return;
  }
  item.tries = 0; wf.downloadFails = 0;

  const hash = await ledger.hashFile(file);
  if (!state.workflows.includes(wf) || !wf.enabled || !wf.items.includes(item)) { // deleted, paused or disconnected during the download
    fs.rm(file, { force: true }, () => {});
    item.status = 'queued';
    save();
    return;
  }
  const keys = ['tiktok:' + item.videoId, 'hash:' + hash];
  const already = wf.destinations.filter((d) => ledger.isPosted(wf.userId, keys, d));
  const notConnected = wf.destinations.filter((d) => !already.includes(d) && !hooks.channelReady(d, wf.userId));
  const targets = wf.destinations.filter((d) => !already.includes(d) && !notConnected.includes(d));

  if (!targets.length) {
    fs.rm(file, { force: true }, () => {});
    const why = notConnected.length && !already.length ? `Not connected: ${notConnected.join(', ')}` : 'Already posted to every selected platform';
    Object.assign(item, { status: notConnected.length && !already.length ? 'failed' : 'skipped', note: why });
    save();
    return;
  }

  const stat = fs.statSync(file);
  const date = new Date(item.postedAt).toLocaleDateString('en-CA');
  const post = hooks.createPost({
    userId: wf.userId,
    title: firstLine(item.caption) || `TikTok video ${date}`,
    description: item.caption,
    video: { path: file, name: `tiktok-${item.videoId}.mp4`, mime: 'video/mp4', size: stat.size, hash },
    channels: targets,
    options: { youtubePrivacy: wf.youtubePrivacy, madeForKids: !!wf.madeForKids },
    source: { type: 'tiktok', key: 'tiktok:' + item.videoId, videoId: item.videoId, url: item.url, workflowId: wf.id, workflowName: wf.name },
  });
  const skipped = [...already.map((d) => `${d} (already posted)`), ...notConnected.map((d) => `${d} (not connected)`)];
  item.skipNote = skipped.length ? 'Skipped ' + skipped.join(', ') : null;
  if (item.kind === 'backlog') item.attemptDay = dayKey(wf.tz); // only videos that get as far as posting use a daily slot
  if (item.slot) queue.use(wf.userId, item.slot);
  Object.assign(item, { status: 'posting', postId: post.id, note: item.skipNote });
  save();

  await hooks.runPost(post);
  settle(item, post);
  save();
}

async function run(wf) {
  if (!wf.enabled || busy.has(wf.id) || !hooks) return;
  busy.add(wf.id);
  try {
    wf.lastRunAt = new Date().toISOString();
    await sync(wf);
    if (Date.parse(wf.waitUntil) > Date.now()) return; // new videos are noted, downloads wait
    wf.lastError = null; wf.lastErrorDetail = null; wf.waitUntil = null;
    save();
    for (let n = 0; n < MAX_PER_CYCLE; n++) {
      if (!state.workflows.includes(wf) || !wf.enabled) break; // deleted or paused mid-run
      if (Date.parse(wf.waitUntil) > Date.now()) break;
      const full = storage.refuse(MIN_ROOM);
      if (full) { wf.lastError = full.error; break; }
      const item = nextItem(wf);
      if (!item) break;
      try { await processItem(wf, item); }
      finally { if (item.slot) { queue.release(wf.userId, item.slot); delete item.slot; } }
    }
  } catch (e) {
    console.error(`[workflow ${wf.id}]`, e);
    const { reason, detail } = explain(e.message);
    wf.lastError = reason; wf.lastErrorDetail = detail;
  } finally {
    busy.delete(wf.id);
    save();
  }
}

function runAll() {
  for (const wf of state.workflows || []) run(wf);
}

module.exports = { planned, setTiming, init, create, run, summary, onPostFinished, DESTINATIONS };
