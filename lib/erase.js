// Deleting what people ask us to delete: a channel they disconnect, or their whole account.
// Everything is removed from the live data and from the backups straight away.
const { state, save, userConn, eachBackup } = require('./db');
const youtube = require('./youtube');
const tiktok = require('./tiktok');
const meta = require('./meta');
const stats = require('./stats');
const sessions = require('./sessions');
const comments = require('./comments');

const CHANNELS = { youtube: ['youtube'], tiktok: ['tiktok'], meta: ['facebook', 'instagram'] };
const PER_USER = ['connections', 'totp', 'posted', 'history', 'exclusions', 'links', 'review', 'decisions', 'scanStatus', 'queue', 'signIns', 'commentsDone'];

// What was read from a platform. Crosspost's own record of what you posted with it stays, so it isn't sent twice.
function dropPlatform(data, userId, provider) {
  const gone = CHANNELS[provider];
  if (data.connections?.[userId]) delete data.connections[userId][provider];
  for (const [key, chans] of Object.entries(data.posted?.[userId] || {})) {
    for (const ch of gone) if (chans[ch]?.scan) delete chans[ch];
    if (!Object.keys(chans).length) delete data.posted[userId][key];
  }
  if (data.history?.[userId]) data.history[userId] = data.history[userId].filter((e) => !(e.origin === 'scan' && gone.includes(e.channel)));
  if (data.review?.[userId]) data.review[userId] = data.review[userId].filter((r) => ![r.a, r.b].some((s) => gone.includes(s.platform)));
  for (const id of Object.keys(data.decisions?.[userId] || {})) if (gone.some((ch) => id.split('~').some((x) => x.startsWith(ch + ':')))) delete data.decisions[userId][id];
  for (const k of Object.keys(data.commentsDone?.[userId] || {})) if (gone.includes(k.split(':')[0])) delete data.commentsDone[userId][k];
  if (data.scanStatus?.[userId]?.platforms) for (const ch of gone) delete data.scanStatus[userId].platforms[ch];
  for (const wf of data.workflows || []) {
    if (wf.userId !== userId) continue;
    const source = provider === 'tiktok';
    if (!source && !wf.destinations.some((d) => gone.includes(d))) continue;
    // Reconnecting mustn't repost videos that only the deleted scan knew about.
    wf.enabled = false;
    wf.lastError = `Paused because ${{ youtube: 'YouTube', tiktok: 'TikTok', meta: 'Facebook' }[provider]} was disconnected. Reconnect it, run “Scan my channels”, then resume.`;
    wf.lastErrorDetail = null;
    if (source) {
      wf.items = wf.items.filter((i) => i.postId || i.status === 'skipped').map(({ caption, url, cover, ...i }) => ({ ...i, caption: '(removed)' }));
      wf.backfilled = false;
    }
  }
}

function dropUser(data, userId) {
  for (const k of PER_USER) if (data[k]) delete data[k][userId];
  data.posts = data.posts.filter((p) => p.userId !== userId);
  data.workflows = (data.workflows || []).filter((w) => w.userId !== userId);
  data.adminLog = (data.adminLog || []).filter((e) => e.userId !== userId);
  data.users = (data.users || []).filter((u) => u.id !== userId);
}

// Tells the platform the login is no longer wanted. Returns false when it couldn't be told.
async function revoke(userId, provider) {
  const c = userConn(userId)[provider];
  if (!c) return true;
  // Someone else here uses the same channel: taking Crosspost off it would cut them off too.
  const same = (x) => (provider === 'meta' ? x.pages.some((p) => c.pages.some((q) => q.id === p.id)) : x.account === c.account);
  if (Object.entries(state.connections).some(([id, x]) => id !== userId && x[provider] && same(x[provider]))) return true;
  try {
    if (provider === 'youtube') return await youtube.revoke(c);
    if (provider === 'tiktok') return await tiktok.revoke(c, userId);
    if (provider === 'meta') return await meta.revoke(c);
  } catch (e) { console.error(`[revoke ${provider}]`, e.message); }
  return false;
}

async function disconnect(userId, provider) {
  const revoked = await revoke(userId, provider);
  dropPlatform(state, userId, provider);
  save();
  eachBackup((data) => dropPlatform(data, userId, provider));
  stats.dropPlatform(userId, CHANNELS[provider]);
  comments.forget(userId);
  return revoked;
}

async function account(userId, removeFiles) {
  const revoked = {};
  for (const p of Object.keys(CHANNELS)) if (userConn(userId)[p]) revoked[p] = await revoke(userId, p);
  for (const p of state.posts) if (p.userId === userId) removeFiles(p);
  dropUser(state, userId);
  save();
  eachBackup((data) => dropUser(data, userId));
  stats.forgetUser(userId);
  sessions.forgetUser(userId);
  comments.forget(userId);
  return revoked;
}

module.exports = { disconnect, account, CHANNELS };
