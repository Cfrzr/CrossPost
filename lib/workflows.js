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
const { explain } = require('./explain');

const CYCLE_MS = 5 * 60 * 1000;
const MAX_PER_CYCLE = 3;          // keeps any one cycle short
const DESTINATIONS = ['youtube', 'facebook', 'instagram'];

let hooks = null; // { createPost, runPost, channelReady, uploadDir }
const busy = new Set();

function init(h) {
  hooks = h;
  state.workflows ||= [];
  state.posted ||= {};
  // Items that were mid-download when the app stopped go back in the queue.
  for (const wf of state.workflows) for (const it of wf.items) if (it.status === 'downloading') it.status = 'queued';
  save();
  setTimeout(runAll, 30 * 1000);
  setInterval(runAll, CYCLE_MS);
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
    youtubePrivacy: ['public', 'unlisted', 'private'].includes(body.youtubePrivacy) ? body.youtubePrivacy : 'public',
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
      const remaining = wf.destinations.filter((d) => !ledger.isPosted(wf.userId, ['tiktok:' + v.id], d));
      if (!remaining.length) Object.assign(item, { status: 'skipped', note: 'Already posted to every selected platform' });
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
  const queued = wf.items.filter((i) => i.status === 'queued').sort((a, b) => a.postedAt.localeCompare(b.postedAt));
  const fresh = queued.find((i) => i.kind === 'new');
  if (fresh) return fresh;
  if (backlogUsedToday(wf) >= wf.dailyLimit) return null;
  return queued.find((i) => i.kind === 'backlog') || null;
}

function firstLine(text) {
  const line = String(text || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
  const noTags = line.replace(/(^|\s)#\S+/g, '').trim();
  return (noTags || line).slice(0, 100);
}

// ---- Download one TikTok and cross-post it ----
async function processItem(wf, item) {
  item.status = 'downloading';
  item.note = null; item.detail = null;
  if (item.kind === 'backlog') item.attemptDay = dayKey(wf.tz);
  save();

  let file;
  try {
    file = await ytdlp.downloadTikTok(item.url, hooks.uploadDir);
  } catch (e) {
    const { reason, detail } = explain(e.message);
    Object.assign(item, { status: 'failed', note: reason, detail });
    save();
    return;
  }

  const hash = await ledger.hashFile(file);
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
    options: { youtubePrivacy: wf.youtubePrivacy },
    source: { type: 'tiktok', key: 'tiktok:' + item.videoId, videoId: item.videoId, url: item.url, workflowId: wf.id, workflowName: wf.name },
  });
  const skipped = [...already.map((d) => `${d} (already posted)`), ...notConnected.map((d) => `${d} (not connected)`)];
  Object.assign(item, { status: 'posting', postId: post.id, note: skipped.length ? 'Skipped ' + skipped.join(', ') : null });
  save();

  await hooks.runPost(post);
  item.status = post.status === 'done' ? 'posted' : post.status === 'partial' ? 'partial' : 'failed';
  if (item.status !== 'posted') {
    const errs = Object.entries(post.results).filter(([, r]) => r.status === 'failed').map(([ch, r]) => `${ch}: ${r.error}`);
    item.note = [item.note, ...errs].filter(Boolean).join(' · ');
  }
  item.finishedAt = new Date().toISOString();
  save();
}

async function run(wf) {
  if (!wf.enabled || busy.has(wf.id) || !hooks) return;
  busy.add(wf.id);
  try {
    wf.lastRunAt = new Date().toISOString();
    await sync(wf);
    wf.lastError = null; wf.lastErrorDetail = null;
    save();
    for (let n = 0; n < MAX_PER_CYCLE; n++) {
      if (!state.workflows.includes(wf) || !wf.enabled) break; // deleted or paused mid-run
      const item = nextItem(wf);
      if (!item) break;
      await processItem(wf, item);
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

module.exports = { init, create, run, summary, DESTINATIONS };
