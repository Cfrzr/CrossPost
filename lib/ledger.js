// Duplicate protection: remembers every video that was successfully posted, and where.
// A video is identified by its file fingerprint (SHA-256) and, for workflow videos, its source
// (e.g. "tiktok:<video id>"), so re-downloads of the same TikTok are recognised too.
const crypto = require('crypto');
const fs = require('fs');
const { state, save } = require('./db');

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

function keysFor(post) {
  const keys = [];
  if (post.video?.hash) keys.push('hash:' + post.video.hash);
  if (post.source?.key) keys.push(post.source.key);
  return keys;
}

// One identity per video: its source (e.g. the TikTok id) if it has one, else its file fingerprint.
const videoKey = (post) => post.source?.key || (post.video?.hash ? 'hash:' + post.video.hash : 'post:' + post.id);

function record(post, channel, result = {}) {
  const at = result.at || new Date().toISOString();
  const book = ((state.posted ||= {})[post.userId] ||= {});
  for (const k of keysFor(post)) (book[k] ||= {})[channel] = { at, postId: post.id };
  // Permanent history for the Videos tab (survives removing the post from the Posts list).
  const hist = ((state.history ||= {})[post.userId] ||= []);
  if (!hist.some((h) => h.postId === post.id && h.channel === channel)) {
    hist.push({
      videoKey: videoKey(post), postId: post.id, channel, at, url: result.url || null,
      title: post.title || '', caption: post.description || '', fileName: post.video?.name || '',
      source: post.source ? { type: post.source.type, url: post.source.url, workflowName: post.source.workflowName } : null,
    });
  }
  save();
}

// Rebuild history from existing posts the first time (for posts made before the Videos tab existed).
function backfillHistory() {
  state.history ||= {};
  for (const post of state.posts || []) {
    for (const [ch, r] of Object.entries(post.results || {})) {
      if (r.status !== 'done' || !post.userId) continue;
      const hist = (state.history[post.userId] ||= []);
      if (!hist.some((h) => h.postId === post.id && h.channel === ch)) {
        hist.push({ videoKey: videoKey(post), postId: post.id, channel: ch, at: r.at || post.finishedAt || post.createdAt, url: r.url || null,
          title: post.title || '', caption: post.description || '', fileName: post.video?.name || '',
          source: post.source ? { type: post.source.type, url: post.source.url, workflowName: post.source.workflowName } : null });
      }
    }
  }
  save();
}

// Videos tab: one entry per video, with every platform it's on and when.
function videosFor(userId) {
  const groups = new Map();
  for (const h of (state.history?.[userId] || [])) {
    const g = groups.get(h.videoKey) || { key: h.videoKey, title: '', caption: '', fileName: '', source: null, first: h.at, last: h.at, platforms: {} };
    g.title ||= h.title; g.caption ||= h.caption; g.fileName ||= h.fileName; g.source ||= h.source;
    if (h.at < g.first) g.first = h.at;
    if (h.at > g.last) g.last = h.at;
    const prev = g.platforms[h.channel];
    if (!prev || h.at < prev.at) g.platforms[h.channel] = { at: h.at, url: h.url, times: (prev?.times || 0) + 1 };
    else prev.times += 1;
    groups.set(h.videoKey, g);
  }
  return [...groups.values()].sort((a, b) => b.last.localeCompare(a.last));
}

function isPosted(userId, keys, channel) {
  const book = state.posted?.[userId];
  return !!book && keys.some((k) => book[k]?.[channel]);
}

function forgetUser(userId) {
  if (state.posted) delete state.posted[userId];
  if (state.history) delete state.history[userId];
}

module.exports = { hashFile, record, isPosted, forgetUser, backfillHistory, videosFor };
