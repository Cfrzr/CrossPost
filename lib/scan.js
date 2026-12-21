// "Scan my channels": reads past posts on every connected platform and groups the same video
// across platforms by caption text + post date. Platforms don't share the video files themselves,
// so matching is by text and date; anything it gets wrong can be fixed in the Videos tab.
const { state, save, userConn } = require('./db');
const youtube = require('./youtube');
const meta = require('./meta');
const tiktok = require('./tiktok');
const ledger = require('./ledger');
const { explain } = require('./explain');

const DAY = 86400000;

function tokens(text) {
  return new Set(String(text || '')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/#shorts?\b/g, ' ')
    .replace(/[^\p{L}\p{N}#\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1 || /\d/.test(w))); // keep numbers: "part 2" ≠ "part 3"
}

function similarity(a, b) {
  if (!a.size || !b.size) return 0;
  let both = 0;
  for (const w of a) if (b.has(w)) both++;
  return both / Math.min(a.size, b.size); // overlap: tolerant of one caption being a shortened version
}

// Returns a match score (higher is better) or 0 for "not the same video".
function matchScore(x, y) {
  const days = Math.abs(Date.parse(x.at) - Date.parse(y.at)) / DAY;
  const s = similarity(x.tok, y.tok);
  const small = Math.min(x.tok.size, y.tok.size);
  const ok = small < 3 ? s === 1 && days <= 2          // very short captions: identical and close in time
    : (s >= 0.8 && days <= 30) || (s >= 0.6 && days <= 7);
  return ok ? s - days / 1000 : 0;                    // prefer the closest date when captions tie
}

function cluster(items) {
  const sorted = items.map((i) => ({ ...i, tok: tokens(i.caption) })).sort((a, b) => a.at.localeCompare(b.at));
  const clusters = [];
  for (const it of sorted) {
    let best = null, bestScore = 0;
    for (const c of clusters) {
      if (c.items.some((m) => m.platform === it.platform)) continue; // one post per platform per video
      const score = Math.max(...c.items.map((m) => matchScore(m, it)));
      if (score > bestScore) { best = c; bestScore = score; }
    }
    if (best) best.items.push(it); else clusters.push({ items: [it] });
  }
  return clusters;
}

const running = new Set();

async function scan(userId) {
  if (running.has(userId)) return;
  running.add(userId);
  const status = ((state.scanStatus ||= {})[userId] = { running: true, startedAt: new Date().toISOString(), platforms: {}, matched: 0, added: 0 });
  save();
  try {
    const conn = userConn(userId);
    const sources = [];
    if (conn.tiktok) sources.push(['tiktok', () => tiktok.listAllVideos(userId)]);
    if (conn.youtube) sources.push(['youtube', () => youtube.listUploads(userId)]);
    if (conn.meta) sources.push(['facebook', () => meta.listFacebookVideos(userId)], ['instagram', () => meta.listInstagramVideos(userId)]);

    const all = [];
    await Promise.all(sources.map(async ([name, fn]) => {
      try {
        const list = (await fn()).filter((i) => i.at);
        status.platforms[name] = { found: list.length };
        all.push(...list);
      } catch (e) {
        status.platforms[name] = { found: 0, error: explain(e.message).reason, detail: e.message };
      }
    }));

    const groups = cluster(all).map((c) => {
      // Reuse an existing identity if Crosspost already knows one of these posts.
      const known = c.items.map((i) => ledger.keyForExternal(userId, i.platform, i.id)).find(Boolean);
      const tk = c.items.find((i) => i.platform === 'tiktok');
      const key = known || (tk ? 'tiktok:' + tk.id : `scan:${c.items[0].platform}:${c.items[0].id}`);
      return { key, items: c.items };
    });
    status.matched = groups.filter((g) => g.items.length > 1).length;
    status.videos = groups.length;
    status.added = ledger.applyScan(userId, groups);
  } catch (e) {
    status.error = explain(e.message).reason;
  } finally {
    status.running = false;
    status.finishedAt = new Date().toISOString();
    running.delete(userId);
    save();
  }
}

function statusFor(userId) {
  return state.scanStatus?.[userId] || null;
}

module.exports = { scan, statusFor, _cluster: cluster };
