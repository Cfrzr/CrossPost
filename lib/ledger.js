// Posting history + duplicate protection.
//
// state.posted[userId][key][channel]  → fast "already posted?" lookups. Keys are a video's
//     file fingerprint ("hash:<sha256>") and/or its source ("tiktok:<id>", "scan:<platform>:<id>").
// state.history[userId] = [entry]     → the Videos tab. One entry per (video, channel) posting:
//     { videoKey, channel, at, url, externalId, origin: 'crosspost'|'scan'|'manual', title, caption, source, postId }
// state.exclusions[userId] = ["<videoKey>|<channel>"] → things you marked "Not posted"; scans won't re-add them.
const crypto = require('crypto');
const fs = require('fs');
const { state, save } = require('./db');

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

const videoKey = (post) => post.source?.key || (post.video?.hash ? 'hash:' + post.video.hash : 'post:' + post.id);

function keysFor(post) {
  const keys = [];
  if (post.video?.hash) keys.push('hash:' + post.video.hash);
  if (post.source?.key) keys.push(post.source.key);
  return keys;
}

const book = (userId) => ((state.posted ||= {})[userId] ||= {});
const hist = (userId) => ((state.history ||= {})[userId] ||= []);
const excl = (userId) => ((state.exclusions ||= {})[userId] ||= []);

function mark(userId, keys, channel, info) {
  const b = book(userId);
  for (const k of keys) (b[k] ||= {})[channel] = info;
}

function isPosted(userId, keys, channel) {
  const b = state.posted?.[userId];
  return !!b && keys.some((k) => b[k]?.[channel]);
}

// Called when Crosspost itself publishes successfully.
function record(post, channel, result = {}) {
  const at = result.at || new Date().toISOString();
  const key = videoKey(post);
  mark(post.userId, keysFor(post).length ? keysFor(post) : [key], channel, { at, postId: post.id });
  const h = hist(post.userId);
  if (!h.some((e) => e.postId === post.id && e.channel === channel)) {
    h.push({
      videoKey: key, channel, at, url: result.url || null, externalId: result.id || null, origin: 'crosspost', postId: post.id,
      title: post.title || '', caption: post.description || '', fileName: post.video?.name || '',
      source: post.source ? { type: post.source.type, url: post.source.url, workflowName: post.source.workflowName } : null,
    });
  }
  // A video you post again on purpose is no longer "excluded" there.
  const ex = excl(post.userId); const i = ex.indexOf(`${key}|${channel}`); if (i >= 0) ex.splice(i, 1);
  save();
}

// Rebuild history from existing posts (for posts made before the Videos tab existed).
function backfillHistory() {
  for (const post of state.posts || []) {
    for (const [ch, r] of Object.entries(post.results || {})) {
      if (r.status !== 'done' || !post.userId) continue;
      const h = hist(post.userId);
      if (h.some((e) => e.postId === post.id && e.channel === ch)) continue;
      h.push({ videoKey: videoKey(post), channel: ch, at: r.at || post.finishedAt || post.createdAt, url: r.url || null, externalId: r.id || null,
        origin: 'crosspost', postId: post.id, title: post.title || '', caption: post.description || '', fileName: post.video?.name || '',
        source: post.source ? { type: post.source.type, url: post.source.url, workflowName: post.source.workflowName } : null });
    }
  }
  save();
}

// ---- Manual controls ----
function videoMeta(userId, key) {
  return hist(userId).find((e) => e.videoKey === key) || null;
}

function removeEntries(userId, key, channel) {
  const h = hist(userId);
  for (let i = h.length - 1; i >= 0; i--) if (h[i].videoKey === key && h[i].channel === channel) h.splice(i, 1);
}

function markManual(userId, key, channel, { at, url } = {}) {
  const meta = videoMeta(userId, key);
  if (!meta) throw new Error('Unknown video');
  const when = at && !isNaN(Date.parse(at)) ? new Date(at).toISOString() : new Date().toISOString();
  removeEntries(userId, key, channel);
  hist(userId).push({ videoKey: key, channel, at: when, url: url || null, externalId: null, origin: 'manual', postId: null,
    title: meta.title, caption: meta.caption, fileName: meta.fileName, source: meta.source });
  mark(userId, [key], channel, { at: when, manual: true });
  const ex = excl(userId); const i = ex.indexOf(`${key}|${channel}`); if (i >= 0) ex.splice(i, 1);
  save();
}

// "Not posted": removes the record and the duplicate guard for this video on this platform.
function unmark(userId, key, channel) {
  const posts = (state.posts || []).filter((p) => p.userId === userId && videoKey(p) === key);
  const keys = new Set([key, ...posts.flatMap(keysFor)]);
  const b = book(userId);
  for (const k of keys) if (b[k]) { delete b[k][channel]; if (!Object.keys(b[k]).length) delete b[k]; }
  const stillKnown = hist(userId).some((e) => e.videoKey === key && e.channel !== channel);
  removeEntries(userId, key, channel);
  if (!excl(userId).includes(`${key}|${channel}`)) excl(userId).push(`${key}|${channel}`);
  save();
  return stillKnown;
}

// ---- Scan results ----
// groups: [{ key, items: [{platform,id,at,url,title,caption}] }]
function applyScan(userId, groups) {
  const h = hist(userId);
  // Drop the previous scan's findings (manual marks and Crosspost posts stay).
  const b = book(userId);
  for (const e of h.filter((e) => e.origin === 'scan')) {
    if (b[e.videoKey]?.[e.channel]?.scan) delete b[e.videoKey][e.channel];
  }
  for (let i = h.length - 1; i >= 0; i--) if (h[i].origin === 'scan') h.splice(i, 1);

  const ex = new Set(excl(userId));
  let added = 0;
  for (const g of groups) {
    const tiktokItem = g.items.find((i) => i.platform === 'tiktok');
    const base = g.items.find((i) => i.title) || g.items[0];
    for (const it of g.items) {
      if (ex.has(`${g.key}|${it.platform}`)) continue;
      if (h.some((e) => e.videoKey === g.key && e.channel === it.platform)) continue;            // already recorded
      if (h.some((e) => e.channel === it.platform && e.externalId && e.externalId === it.id)) continue;
      h.push({ videoKey: g.key, channel: it.platform, at: it.at, url: it.url || null, externalId: it.id, origin: 'scan', postId: null,
        title: base.title || '', caption: base.caption || it.caption || '', fileName: '',
        source: tiktokItem ? { type: 'tiktok', url: tiktokItem.url } : null });
      mark(userId, [g.key], it.platform, { at: it.at, scan: true });
      added++;
    }
  }
  save();
  return added;
}

function keyForExternal(userId, channel, externalId) {
  return hist(userId).find((e) => e.channel === channel && e.externalId === externalId)?.videoKey || null;
}

// ---- Videos tab ----
function videosFor(userId) {
  const groups = new Map();
  for (const e of hist(userId)) {
    const g = groups.get(e.videoKey) || { key: e.videoKey, title: '', caption: '', fileName: '', source: null, first: e.at, last: e.at, platforms: {} };
    g.title ||= e.title; g.caption ||= e.caption; g.fileName ||= e.fileName; g.source ||= e.source;
    if (e.at < g.first) g.first = e.at;
    if (e.at > g.last) g.last = e.at;
    const prev = g.platforms[e.channel];
    if (!prev || e.at < prev.at) g.platforms[e.channel] = { at: e.at, url: e.url || prev?.url || null, origin: e.origin, times: (prev?.times || 0) + 1 };
    else { prev.times += 1; prev.url ||= e.url; }
    groups.set(e.videoKey, g);
  }
  return [...groups.values()].sort((a, b) => b.last.localeCompare(a.last));
}

function forgetUser(userId) {
  for (const k of ['posted', 'history', 'exclusions', 'scanStatus']) if (state[k]) delete state[k][userId];
}

module.exports = { hashFile, record, isPosted, forgetUser, backfillHistory, videosFor, markManual, unmark, applyScan, keyForExternal };
