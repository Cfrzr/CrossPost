// Performance: views, likes, comments and shares for every video, on every connected platform.
//
// Kept in its own file per person (stats/<user>.json) and not in db.json, because it's large, changes often and can
// always be fetched again. Only `days` (what was gained each day) builds up over time.
//   { at, platforms: { youtube: { at, error?, noViews? } }, videos: { "youtube:ID": {…} }, days: { "2026-12-21": { youtube: { views, likes } } } }
const fs = require('fs');
const path = require('path');
const { state, DATA_DIR, userConn } = require('./db');
const youtube = require('./youtube');
const meta = require('./meta');
const tiktok = require('./tiktok');
const ledger = require('./ledger');
const queue = require('./queue');
const { explain } = require('./explain');

const DIR = path.join(DATA_DIR, 'stats');
const EVERY_MS = 6 * 60 * 60_000;
const COOLDOWN_MS = 2 * 60_000;
const KEEP_DAYS = 400;
const running = new Set();
const cache = new Map();

const file = (userId) => path.join(DIR, `${userId}.json`);
const empty = () => ({ at: null, platforms: {}, videos: {}, days: {} });

function load(userId) {
  if (!cache.has(userId)) {
    let d = null;
    try { d = JSON.parse(fs.readFileSync(file(userId), 'utf8')); } catch { /* none yet, or damaged: start again */ }
    cache.set(userId, d && d.videos && d.days && d.platforms ? d : empty());
  }
  return cache.get(userId);
}
function store(userId, data) {
  fs.mkdirSync(DIR, { recursive: true });
  const tmp = file(userId) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmp, file(userId));
}

const today = (tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

function sources(userId) {
  const conn = userConn(userId);
  const out = [];
  if (conn.youtube) out.push(['youtube', () => youtube.stats(userId)]);
  if (conn.meta) {
    out.push(['facebook', () => meta.facebookStats(userId)]);
    let page = null;
    try { page = meta.selectedPage(userId); } catch { /* no Page picked */ }
    if (page?.ig) out.push(['instagram', () => meta.instagramStats(userId)]);
  }
  if (conn.tiktok) out.push(['tiktok', () => tiktok.stats(userId)]);
  return out;
}

async function refresh(userId) {
  if (running.has(userId)) return;
  running.add(userId);
  try {
    const data = load(userId);
    const now = new Date().toISOString();
    const list = sources(userId);
    const connected = new Set(list.map(([p]) => p));
    for (const p of Object.keys(data.platforms)) if (!connected.has(p)) delete data.platforms[p];
    for (const k of Object.keys(data.videos)) if (!connected.has(k.split(':')[0])) delete data.videos[k];

    await Promise.all(list.map(async ([p, get]) => {
      const last = data.platforms[p]?.at || null;
      try {
        const items = (await get()).filter((v) => v.at);
        if (!sources(userId).some(([x]) => x === p)) return; // disconnected meanwhile
        const old = {};
        for (const k of Object.keys(data.videos)) if (k.startsWith(p + ':')) { old[k] = data.videos[k]; delete data.videos[k]; }
        // What was gained since last time: growth of the videos we already knew, plus everything on brand-new ones.
        // Deleted videos, or a different account being connected, never show up as a loss or a jump.
        if (last) {
          const day = ((data.days[today(queue.mine(userId).tz)] ||= {})[p] ||= { views: 0, likes: 0 });
          for (const v of items) for (const m of ['views', 'likes']) {
            if (v[m] == null) continue;
            const before = old[`${p}:${v.id}`];
            if (before ? before[m] != null : v.at > last) day[m] += Math.max(0, v[m] - (before?.[m] || 0));
          }
        }
        for (const { id, title, caption, ...v } of items) data.videos[`${p}:${id}`] = { ...v, title: String(title || caption || '').split('\n').find((l) => l.trim())?.trim().slice(0, 140) || '' };
        data.platforms[p] = { at: now, noViews: items.length > 0 && items.every((v) => v.views == null) };
      } catch (e) {
        const { reason, detail } = explain(e.message); // the last numbers stay
        data.platforms[p] = { at: last, noViews: data.platforms[p]?.noViews, error: reason, detail };
      }
    }));
    for (const d of Object.keys(data.days).sort().slice(0, -KEEP_DAYS)) delete data.days[d];
    data.at = now;
    if (state.users.some((u) => u.id === userId)) store(userId, data); // not if they were removed meanwhile
  } finally { running.delete(userId); }
}

// One row per video, with its numbers side by side. Uses the same matches as the Videos tab.
function overview(userId) {
  const data = load(userId);
  const keyOf = new Map(), byUrl = new Map(), name = new Map();
  for (const e of ledger.entries(userId)) {
    if (e.externalId) keyOf.set(`${e.channel}:${e.externalId}`, e.videoKey);
    if (e.url) byUrl.set(`${e.channel}|${e.url}`, e.videoKey);
    if (e.title && !name.has(e.videoKey)) name.set(e.videoKey, e.title);
  }
  const rows = new Map();
  for (const [id, v] of Object.entries(data.videos)) {
    const p = id.slice(0, id.indexOf(':'));
    const key = keyOf.get(id) || byUrl.get(`${p}|${v.url}`) || (p === 'tiktok' && ledger.expand(userId, [id])[1]) || id;
    const row = rows.get(key) || { key, title: name.get(key) || '', at: v.at, platforms: {} };
    row.title ||= v.title;
    if (v.at > row.at) row.at = v.at;
    const cell = row.platforms[p];
    if (cell) { for (const m of ['views', 'likes', 'comments', 'shares']) if (v[m] != null) cell[m] = (cell[m] || 0) + v[m]; } // posted there twice
    else row.platforms[p] = { views: v.views, likes: v.likes, comments: v.comments, shares: v.shares, url: v.url, at: v.at };
    rows.set(key, row);
  }
  return {
    at: data.at, running: running.has(userId), platforms: data.platforms, days: data.days,
    today: today(queue.mine(userId).tz), scanned: !!state.scanStatus?.[userId], videos: [...rows.values()],
  };
}

const canRefresh = (userId) => !running.has(userId) && Date.now() - (Date.parse(load(userId).at) || 0) > COOLDOWN_MS;

function start() {
  const go = async () => {
    for (const u of [...state.users]) {
      try {
        if (sources(u.id).length && Date.now() - (Date.parse(load(u.id).at) || 0) > EVERY_MS) await refresh(u.id);
      } catch (e) { console.error('[stats]', e); }
    }
  };
  setTimeout(go, 2 * 60_000);
  setInterval(go, 30 * 60_000);
}

function dropPlatform(userId, gone) {
  const data = load(userId);
  for (const p of gone) {
    delete data.platforms[p];
    for (const k of Object.keys(data.videos)) if (k.startsWith(p + ':')) delete data.videos[k];
    for (const [d, by] of Object.entries(data.days)) { delete by[p]; if (!Object.keys(by).length) delete data.days[d]; }
  }
  store(userId, data);
}
const all = (userId) => load(userId);

function forgetUser(userId) { cache.delete(userId); fs.rmSync(file(userId), { force: true }); }

module.exports = { refresh, overview, canRefresh, start, forgetUser, dropPlatform, all };
