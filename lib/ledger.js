// Posting history + duplicate protection.
//
// A video is known by one or more keys: its file fingerprint ("hash:<sha256>"), its TikTok id
// ("tiktok:<id>"), or, for videos only seen by a scan, "scan:<platform>:<id>".
//
// state.posted[userId][key][channel]  → "already posted?" lookups.
// state.links[userId][tiktokKey]=key  → a TikTok that Crosspost itself posted, tied to the original video.
// state.history[userId] = [entry]     → the Videos tab. One entry per (video, channel) posting:
//     { videoKey, channel, at, url, externalId, origin: 'crosspost'|'scan'|'manual', title, caption, source, postId }
// state.exclusions[userId] = ["<videoKey>|<channel>"] → marked "Not posted" by you; scans won't re-add them.
// state.review[userId] = [{ id, a, b }] → possible matches waiting for you to confirm.
// state.decisions[userId][pairId]     → your answers: 'same' | 'different'.
const crypto = require('crypto');
const fs = require('fs');
const { state, save } = require('./db');

const MIN = 60_000;

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

const per = (name, userId, empty) => ((state[name] ||= {})[userId] ||= empty);
const book = (u) => per('posted', u, {});
const hist = (u) => per('history', u, []);
const excl = (u) => per('exclusions', u, []);
const links = (u) => per('links', u, {});
const reviews = (u) => per('review', u, []);
const decisions = (u) => per('decisions', u, {});

// ---- Keys ----
const ownKeys = (post) => {
  const keys = [];
  if (post.video?.hash) keys.push('hash:' + post.video.hash);
  if (post.source?.key) keys.push(post.source.key);
  return keys.length ? keys : ['post:' + post.id];
};
const expand = (userId, keys) => [...new Set(keys.flatMap((k) => (links(userId)[k] ? [k, links(userId)[k]] : [k])))];
const keysFor = (post) => expand(post.userId, ownKeys(post));
const videoKey = (post) => {
  const k = post.source?.key || ownKeys(post)[0];
  return links(post.userId)[k] || k;
};

// Every key that stands for the video shown under `key` in the Videos tab.
function related(userId, key) {
  const out = new Set([key]);
  for (const [k, target] of Object.entries(links(userId))) if (target === key) out.add(k);
  for (const e of hist(userId)) if (e.videoKey === key && e.channel === 'tiktok' && /^\d+$/.test(e.externalId || '')) out.add('tiktok:' + e.externalId);
  for (const p of state.posts || []) if (p.userId === userId && videoKey(p) === key) for (const k of ownKeys(p)) out.add(k);
  return [...out];
}

function mark(userId, keys, channel, info) {
  const b = book(userId);
  for (const k of keys) {
    if (info.scan && b[k]?.[channel] && !b[k][channel].scan) continue; // never downgrade a certain record
    (b[k] ||= {})[channel] = info;
  }
}

function isPosted(userId, keys, channel) {
  const b = book(userId);
  return expand(userId, keys).some((k) => b[k]?.[channel]);
}

const allow = (userId, key, channel) => { const ex = excl(userId); const i = ex.indexOf(`${key}|${channel}`); if (i >= 0) ex.splice(i, 1); };

// ---- Recording ----
const entryFor = (post, channel, r, at) => ({
  videoKey: videoKey(post), channel, at, url: r.url || null, externalId: r.videoId || r.id || null, origin: 'crosspost', postId: post.id,
  title: post.title || '', caption: post.description || '', fileName: post.video?.name || '',
  source: post.source ? { type: post.source.type, url: post.source.url, workflowName: post.source.workflowName } : null,
});

// Called when Crosspost itself publishes successfully.
function record(post, channel, result = {}) {
  const at = result.at || new Date().toISOString();
  mark(post.userId, keysFor(post), channel, { at, postId: post.id });
  const h = hist(post.userId);
  if (!h.some((e) => e.postId === post.id && e.channel === channel)) h.push(entryFor(post, channel, result, at));
  allow(post.userId, videoKey(post), channel);
  if (channel === 'tiktok' && result.videoId) link(post.userId, videoKey(post), result.videoId);
  save();
}

// Startup: rebuild history for older posts, and extend older scan matches to cover the TikTok id too.
function backfillHistory() {
  for (const post of state.posts || []) {
    for (const [ch, r] of Object.entries(post.results || {})) {
      if (r.status !== 'done' || !post.userId) continue;
      if (hist(post.userId).some((e) => e.postId === post.id && e.channel === ch)) continue;
      if (excl(post.userId).includes(`${videoKey(post)}|${ch}`)) continue; // you said it isn't there
      hist(post.userId).push(entryFor(post, ch, r, r.at || post.finishedAt || post.createdAt));
    }
  }
  for (const userId of Object.keys(state.history || {})) {
    for (const e of hist(userId)) {
      const tk = 'tiktok:' + e.externalId;
      if (e.origin !== 'scan' || e.channel !== 'tiktok' || !e.externalId || tk === e.videoKey) continue;
      for (const [ch, info] of Object.entries(book(userId)[e.videoKey] || {})) mark(userId, [tk], ch, { at: info.at, scan: true });
    }
  }
  save();
}

// ---- Tying a TikTok to the Crosspost post that created it ----
// Moves everything known under `from` to `to`.
function rekey(userId, from, to, { scanToo = true } = {}) {
  if (from === to) return;
  const h = hist(userId);
  for (let i = h.length - 1; i >= 0; i--) {
    const e = h[i];
    if (e.videoKey !== from || (!scanToo && e.origin === 'scan')) continue;
    if (e.origin === 'scan' && h.some((o) => o.videoKey === to && o.channel === e.channel)) h.splice(i, 1);
    else e.videoKey = to;
  }
  for (const [ch, info] of Object.entries(book(userId)[from] || {})) if (scanToo || !info.scan) mark(userId, [to], ch, info);
  const ex = excl(userId);
  for (let i = 0; i < ex.length; i++) if (ex[i].startsWith(from + '|')) ex[i] = to + ex[i].slice(from.length);
  for (const [k, target] of Object.entries(links(userId))) if (target === from) links(userId)[k] = to;
}

function link(userId, key, tiktokId, url) {
  const tk = 'tiktok:' + tiktokId;
  if (tk === key || links(userId)[tk] === key) return;
  links(userId)[tk] = key;
  rekey(userId, tk, key);
  const e = hist(userId).find((x) => x.videoKey === key && x.channel === 'tiktok');
  if (e) { e.externalId = String(tiktokId); e.url ||= url || null; }
  save();
}

const plain = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
function sameCaption(a, b) {
  const x = plain(a), y = plain(b);
  if (x === y) return true;
  const [short, long] = x.length < y.length ? [x, y] : [y, x];
  return short.length >= 20 && long.startsWith(short); // platforms may cut long captions
}

// Which video is this TikTok? If Crosspost posted it, returns that video's key (and remembers the link).
// TikTok only reports the public id once a post clears moderation, so fall back to caption + time.
function originOf(userId, { id, caption, at, url }) {
  const tk = 'tiktok:' + id;
  if (links(userId)[tk]) return links(userId)[tk];
  const t = Date.parse(at);
  const linked = new Set(Object.values(links(userId)));
  const candidates = [];
  for (const e of hist(userId)) {
    if (e.channel !== 'tiktok' || e.origin !== 'crosspost') continue;
    if (e.externalId === String(id)) { link(userId, e.videoKey, id, url); return links(userId)[tk] || e.videoKey; }
    candidates.push({ key: e.videoKey, from: Date.parse(e.at) - 40 * MIN, to: Date.parse(e.at) + 60 * MIN, title: e.title, caption: e.caption });
  }
  for (const p of state.posts || []) {
    const r = p.results?.tiktok;
    if (p.userId !== userId || !r || !(r.status === 'posting' || r.uncertain)) continue;
    const start = Date.parse(r.committed?.at || p.startedAt || p.createdAt);
    candidates.push({ key: videoKey(p), from: start - 5 * MIN, to: start + 24 * 60 * MIN, title: p.title, caption: p.description });
  }
  const hit = candidates.find((c) => !linked.has(c.key) && c.key !== tk && t >= c.from && t <= c.to
    && sameCaption(caption, [c.title, c.caption].filter(Boolean).join('\n\n')));
  if (!hit) return null;
  link(userId, hit.key, id, url);
  return hit.key;
}

// ---- Manual controls ----
function removeEntries(userId, key, channel) {
  const h = hist(userId);
  for (let i = h.length - 1; i >= 0; i--) if (h[i].videoKey === key && h[i].channel === channel) h.splice(i, 1);
}

function markManual(userId, key, channel, { at, url } = {}) {
  const meta = hist(userId).find((e) => e.videoKey === key);
  if (!meta) throw new Error('Unknown video');
  const when = at && !isNaN(Date.parse(at)) ? new Date(at).toISOString() : new Date().toISOString();
  const keys = related(userId, key);
  removeEntries(userId, key, channel);
  hist(userId).push({ videoKey: key, channel, at: when, url: url || null, externalId: null, origin: 'manual', postId: null,
    title: meta.title, caption: meta.caption, fileName: meta.fileName, source: meta.source });
  mark(userId, keys, channel, { at: when, manual: true });
  allow(userId, key, channel);
  save();
}

// "Not posted": removes the record and the duplicate guard for this video on this platform.
function unmark(userId, key, channel) {
  const b = book(userId);
  for (const k of related(userId, key)) if (b[k]) { delete b[k][channel]; if (!Object.keys(b[k]).length) delete b[k]; }
  removeEntries(userId, key, channel);
  if (!excl(userId).includes(`${key}|${channel}`)) excl(userId).push(`${key}|${channel}`);
  save();
}

// ---- Scan results ----
// A previous scan's findings for one platform, used when that platform can't be read this time.
const previousScan = (userId, platform) => hist(userId)
  .filter((e) => e.origin === 'scan' && e.channel === platform && e.externalId)
  .map((e) => ({ platform, id: e.externalId, at: e.at, url: e.url, title: e.title, caption: e.caption }));

// The key for a group of matched posts. Certain identities win over ones only a scan has seen.
function groupKey(userId, items) {
  for (const it of items) if (it.platform === 'tiktok') { const o = originOf(userId, it); if (o) return o; }
  for (const it of items) {
    const known = hist(userId).find((e) => e.origin !== 'scan' && e.channel === it.platform && e.externalId === it.id);
    if (known) return known.videoKey;
  }
  const tk = items.find((i) => i.platform === 'tiktok');
  return tk ? 'tiktok:' + tk.id : `scan:${items[0].platform}:${items[0].id}`;
}

// groups: [{ key, items: [{platform,id,at,url,title,caption}] }]
function applyScan(userId, groups) {
  const h = hist(userId), b = book(userId);
  const live = new Set(groups.map((g) => g.key));
  const oldKey = new Map(h.filter((e) => e.origin === 'scan').map((e) => [e.channel + '|' + e.externalId, e.videoKey]));

  // Replace the previous scan's findings (manual marks and Crosspost posts stay).
  for (const [k, chans] of Object.entries(b)) {
    for (const ch of Object.keys(chans)) if (chans[ch].scan) delete chans[ch];
    if (!Object.keys(chans).length) delete b[k];
  }
  for (let i = h.length - 1; i >= 0; i--) if (h[i].origin === 'scan') h.splice(i, 1);

  let added = 0;
  for (const g of groups) {
    // The video may have been filed under another key last time: bring your manual changes along.
    for (const it of g.items) {
      const old = oldKey.get(it.platform + '|' + it.id);
      if (old && old !== g.key && !live.has(old)) rekey(userId, old, g.key, { scanToo: false });
    }
    const ex = new Set(excl(userId));
    const tk = g.items.find((i) => i.platform === 'tiktok');
    const base = g.items.find((i) => i.title) || g.items[0];
    const keys = [...new Set([g.key, ...(tk ? ['tiktok:' + tk.id] : [])])]; // workflows look videos up by TikTok id
    for (const it of g.items) {
      if (ex.has(`${g.key}|${it.platform}`)) continue;
      mark(userId, keys, it.platform, { at: it.at, scan: true });
      if (h.some((e) => e.channel === it.platform && (e.videoKey === g.key || (e.externalId && e.externalId === it.id)))) continue; // already recorded
      h.push({ videoKey: g.key, channel: it.platform, at: it.at, url: it.url || null, externalId: it.id, origin: 'scan', postId: null,
        title: base.title || '', caption: base.caption || it.caption || '', fileName: '',
        source: tk ? { type: 'tiktok', url: tk.url } : null });
      added++;
    }
    for (const [ch, info] of Object.entries(b[g.key] || {})) mark(userId, keys, ch, info.scan ? info : { at: info.at, scan: true });
  }
  save();
  return added;
}

// ---- Possible matches you need to confirm ----
const pairId = (x, y) => [`${x.platform}:${x.id}`, `${y.platform}:${y.id}`].sort().join('~');
const decision = (userId, x, y) => decisions(userId)[pairId(x, y)] || null;

function setReviews(userId, list) { per('review', userId, []); state.review[userId] = list; save(); }

function decide(userId, id, same) {
  const r = reviews(userId).find((x) => x.id === id);
  if (!r) throw new Error('That match was already answered');
  decisions(userId)[id] = same ? 'same' : 'different';
  if (same) {
    const [keep, drop] = r.b.key.startsWith('scan:') || !r.a.key.startsWith('scan:') ? [r.a.key, r.b.key] : [r.b.key, r.a.key];
    const keys = [...new Set([...related(userId, keep), ...related(userId, drop)])];
    rekey(userId, drop, keep);
    for (const [ch, info] of Object.entries(book(userId)[keep] || {})) mark(userId, keys, ch, info);
    for (const o of reviews(userId)) for (const side of [o.a, o.b]) if (side.key === drop) side.key = keep;
  }
  state.review[userId] = reviews(userId).filter((x) => x.id !== id && x.a.key !== x.b.key);
  save();
}

// Is this TikTok possibly already on one of these platforms, waiting for your answer?
function awaitingReview(userId, tiktokId, channels) {
  const tk = 'tiktok:' + tiktokId;
  return reviews(userId).some((r) => [[r.a, r.b], [r.b, r.a]].some(([x, y]) => (x.tiktok === tk || x.key === tk) && channels.includes(y.platform)));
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
  for (const k of ['posted', 'history', 'exclusions', 'links', 'review', 'decisions', 'scanStatus']) if (state[k]) delete state[k][userId];
}

const entries = (userId) => hist(userId);

module.exports = { entries, hashFile, record, isPosted, keysFor, expand, originOf, forgetUser, backfillHistory, videosFor, markManual, unmark,
  applyScan, previousScan, groupKey, pairId, decision, setReviews, reviews, decide, awaitingReview };
