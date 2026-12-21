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

function record(post, channel) {
  const book = ((state.posted ||= {})[post.userId] ||= {});
  for (const k of keysFor(post)) (book[k] ||= {})[channel] = { at: new Date().toISOString(), postId: post.id };
  save();
}

function isPosted(userId, keys, channel) {
  const book = state.posted?.[userId];
  return !!book && keys.some((k) => book[k]?.[channel]);
}

function forgetUser(userId) {
  if (state.posted) delete state.posted[userId];
}

module.exports = { hashFile, record, isPosted, forgetUser };
