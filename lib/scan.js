// "Scan my channels": reads past posts on every connected platform and groups the same video
// across platforms by caption wording (not hashtags) + post date. Platforms don't share the video files themselves,
// so matching is by text and date; anything it gets wrong can be fixed in the Videos tab.
const { state, save, userConn } = require('./db');
const youtube = require('./youtube');
const meta = require('./meta');
const tiktok = require('./tiktok');
const ledger = require('./ledger');
const { explain } = require('./explain');

const DAY = 86400000;

const STOP = new Set(('a an and are at be but by for from has have how i in is it its me my of on or our so that the this to was we '
  + 'what when with you your au aux avec ce ces dans de des du en est et je la le les mon ma mes nous on ou par pour que qui sur un une vous').split(' '));

// Hashtags are kept apart from the words: many different videos share the same hashtags.
function parts(text) {
  const t = String(text || '').normalize('NFKC').toLowerCase().replace(/https?:\/\/\S+/g, ' ');
  const tags = new Set((t.match(/#[\p{L}\p{N}_]+/gu) || []).filter((h) => !/^#shorts?$/.test(h)));
  const words = new Set(t.replace(/#[\p{L}\p{N}_]+/gu, ' ').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/)
    .filter((w) => w && (/\d/.test(w) || (w.length > 1 && !STOP.has(w)))));
  return { words, tags, nums: new Set([...words].filter((w) => /\d/.test(w))) };
}

const shared = (a, b) => [...a].filter((w) => b.has(w)).length;
const within = (a, b) => shared(a, b) === Math.min(a.size, b.size);

// How likely are two posts the same video? { score, sure }, or null for "no".
// sure: treated as the same video. Not sure: you're asked, and workflows hold the video until you answer.
function compare(x, y) {
  const days = Math.abs(Date.parse(x.at) - Date.parse(y.at)) / DAY;
  const [a, b] = [x.p, y.p];
  const small = Math.min(a.words.size, b.words.size);
  if (a.nums.size && b.nums.size && !within(a.nums, b.nums)) return null; // "part 2" is not "part 3"
  const s = small ? shared(a.words, b.words) / small : 0;
  const identical = s === 1 && a.words.size === b.words.size;
  const near = 1 - days / 1000; // prefer the closest date when captions tie
  if (small >= 3) {
    // A wrong "sure" means a video is silently never posted, so nearly every word has to agree.
    if (small >= 5 ? s >= 0.9 && days <= 30 : s === 1 && days <= 7) return { score: s * near, sure: true };
    if ((s >= 0.8 && days <= 30) || (s >= 0.6 && days <= 14)) return { score: s * near, sure: false };
    return null;
  }
  if (small) {
    if (identical && days <= 2) return { score: near, sure: true };
    if ((identical && days <= 14) || (s === 1 && days <= 2)) return { score: near, sure: false };
    return null;
  }
  // Only hashtags (or nothing) to go on: never certain.
  const sameTags = a.tags.size > 0 && a.tags.size === b.tags.size && within(a.tags, b.tags);
  return sameTags && !a.words.size && !b.words.size && days <= 2 ? { score: near / 2, sure: false } : null;
}

// decide(x, y) → your earlier answer for a pair: 'same' | 'different' | null
function cluster(items, decide = () => null) {
  const sorted = items.map((i) => ({ ...i, p: parts(i.caption) })).sort((a, b) => a.at.localeCompare(b.at));
  const clusters = [];
  const maybes = [];
  for (const it of sorted) {
    let best = null, maybe = null;
    for (const c of clusters) {
      if (c.items.some((m) => m.platform === it.platform)) continue; // one post per platform per video
      const answers = c.items.map((m) => decide(m, it));
      if (answers.includes('different')) continue;
      const hits = c.items.map((m, i) => (answers[i] === 'same' ? { score: 10, sure: true, m } : { ...compare(m, it), m })).filter((h) => h.score);
      for (const h of hits) {
        if (h.sure && (!best || h.score > best.score)) best = { ...h, c };
        if (!h.sure && (!maybe || h.score > maybe.score)) maybe = { ...h, c };
      }
    }
    if (best) { best.c.items.push(it); continue; }
    const own = { items: [it] };
    clusters.push(own);
    if (maybe) maybes.push({ a: maybe.c, b: own, x: maybe.m, y: it });
  }
  // Drop suggestions that no longer make sense once all posts are placed.
  const open = maybes.filter(({ a, b }) => !a.items.some((m) => b.items.some((n) => n.platform === m.platform)));
  return { clusters, maybes: open };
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
    const read = new Set();
    await Promise.all(sources.map(async ([name, fn]) => {
      try {
        const list = (await fn()).filter((i) => i.at);
        if (!userConn(userId)[name === 'facebook' || name === 'instagram' ? 'meta' : name]) return; // disconnected meanwhile
        status.platforms[name] = { found: list.length };
        all.push(...list);
        read.add(name);
      } catch (e) {
        status.platforms[name] = { found: 0, error: explain(e.message).reason, detail: e.message };
      }
    }));

    // A platform we couldn't read this time keeps what the last scan found, so its videos stay protected.
    for (const name of ['tiktok', 'youtube', 'facebook', 'instagram']) if (!read.has(name)) all.push(...ledger.previousScan(userId, name));

    if (!state.users.some((u) => u.id === userId)) return; // account deleted meanwhile
    const { clusters, maybes } = cluster(all, (x, y) => ledger.decision(userId, x, y));
    for (const c of clusters) c.key = ledger.groupKey(userId, c.items);
    const groups = clusters.map(({ key, items }) => ({ key, items }));
    status.matched = groups.filter((g) => g.items.length > 1).length;
    status.videos = groups.length;
    status.added = ledger.applyScan(userId, groups);
    const side = (c, i) => ({ platform: i.platform, id: i.id, at: i.at, url: i.url || null, caption: String(i.caption || '').slice(0, 140), key: c.key,
      tiktok: c.items.filter((m) => m.platform === 'tiktok').map((m) => 'tiktok:' + m.id)[0] || null });
    ledger.setReviews(userId, maybes.filter((m) => m.a.key !== m.b.key).slice(0, 200)
      .map((m) => ({ id: ledger.pairId(m.x, m.y), a: side(m.a, m.x), b: side(m.b, m.y) })));
  } catch (e) {
    status.error = explain(e.message).reason;
  } finally {
    status.running = false;
    status.finishedAt = new Date().toISOString();
    running.delete(userId);
    if (!state.users.some((u) => u.id === userId)) ledger.forgetUser(userId);
    save();
  }
}

// Startup: a scan can't survive a restart, so don't leave its button stuck on "Scanning…".
function recover() {
  for (const s of Object.values(state.scanStatus || {})) {
    if (!s?.running) continue;
    Object.assign(s, { running: false, finishedAt: new Date().toISOString(), error: 'The app restarted during this scan. Run it again.' });
  }
  save();
}

function statusFor(userId) {
  return state.scanStatus?.[userId] || null;
}

module.exports = { scan, statusFor, recover, _cluster: cluster };
