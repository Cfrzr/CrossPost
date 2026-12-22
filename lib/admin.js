// The admin panel's data, and "opening" someone's account.
//
// Opening an account sets a second signed cookie next to the admin's own login. The person's password is never
// used or shown. It starts view-only, ends by itself after an hour, and is written to a log that the person can
// see on their own Account page.
const crypto = require('crypto');
const fs = require('fs');
const { state, save, userConn } = require('./db');
const users = require('./users');
const twostep = require('./twostep');

const COOKIE = 'cp_open';
const LASTS_MS = 60 * 60_000;
const KEEP_LOG = 500;
const DAY = 24 * 60 * 60_000;

function log(admin, user, event) {
  (state.adminLog ||= []).unshift({ at: new Date().toISOString(), admin: admin.username, userId: user.id, username: user.username, event });
  state.adminLog.length = Math.min(state.adminLog.length, KEEP_LOG);
  save();
}
const logFor = (userId) => (state.adminLog || []).filter((e) => !userId || e.userId === userId).slice(0, 50);

// "open:" keeps these signatures from ever being usable as login cookies, and the other way round.
const signature = (sign, parts) => sign('open:' + parts.join('.'));

function token(sign, admin, user, changes) {
  const parts = [admin.id, admin.session || 0, user.id, changes ? 'changes' : 'view', Date.now() + LASTS_MS];
  return [...parts, signature(sign, parts)].join('.');
}

// The account `admin` has open right now: { user, changes }, or null.
function opened(sign, admin, value) {
  const parts = String(value || '').split('.');
  if (parts.length !== 6 || !admin.admin) return null;
  const sig = Buffer.from(parts.pop()), want = Buffer.from(signature(sign, parts));
  if (sig.length !== want.length || !crypto.timingSafeEqual(sig, want)) return null;
  const [adminId, session, userId, mode, expires] = parts;
  if (adminId !== admin.id || Number(session) !== (admin.session || 0) || !(Number(expires) > Date.now())) return null;
  const user = users.byId(userId);
  return user && !user.admin ? { user, changes: mode === 'changes' } : null;
}

// Remember when someone last used Crosspost (to the nearest 15 minutes, to avoid constant saving).
function seen(user) {
  if (Date.now() - (Date.parse(user.lastSeenAt) || 0) < 15 * 60_000) return;
  user.lastSeenAt = new Date().toISOString();
  save();
}

function overview(channelReady, channels) {
  const since = Date.now() - 30 * DAY;
  return state.users.map((u) => {
    const posts = state.posts.filter((p) => p.userId === u.id);
    const wfs = (state.workflows || []).filter((w) => w.userId === u.id);
    const c = userConn(u.id);
    const page = c.meta?.pages.find((p) => p.id === c.meta.selectedPageId);
    const accounts = { youtube: c.youtube?.account, facebook: page?.name, instagram: page?.ig?.username, tiktok: c.tiktok?.account };
    const count = { posted: 0, failed: 0, scheduled: posts.filter((p) => p.status === 'scheduled').length };
    const problems = [];
    let bytes = 0;
    for (const p of posts) {
      for (const f of [p.video, p.thumbnail]) if (f) try { bytes += fs.statSync(f.path).size; } catch { /* already cleaned up */ }
      const at = p.finishedAt || p.startedAt || p.createdAt;
      if (Date.parse(at) < since) continue;
      for (const [ch, r] of Object.entries(p.results)) {
        if (r.status === 'done') count.posted++;
        if (r.status === 'failed') { count.failed++; problems.push({ at: r.failedAt || at, channel: ch, title: p.title || p.video?.name || '', error: r.error, detail: r.detail || null }); }
      }
    }
    for (const w of wfs) if (w.lastError) problems.push({ at: w.lastRunAt || w.createdAt, workflow: w.name || 'Workflow', error: w.lastError, detail: w.lastErrorDetail || null });
    problems.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    return {
      ...users.publicUser(u),
      lastSeenAt: u.lastSeenAt || null,
      twoStep: twostep.isOn(u.id),
      signedUp: !!u.signedUp,
      channels: Object.fromEntries(Object.keys(channels).map((ch) => [ch, channelReady(ch, u.id) ? accounts[ch] || 'Connected' : null])),
      count, bytes,
      workflows: { total: wfs.length, on: wfs.filter((w) => w.enabled).length },
      problems: problems.slice(0, 5),
      problemCount: problems.length,
    };
  });
}

module.exports = { COOKIE, log, logFor, token, opened, seen, overview };
