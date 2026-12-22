// The Comments tab: comments on your own posts from every channel, and your replies.
//
// Comments are other people's words, so they are read when you open the tab, kept in memory for a few minutes, and never
// written to disk. All that's saved is which threads you marked as done: state.commentsDone[userId] = { "youtube:ID": time }.
const { state, save, userConn } = require('./db');
const youtube = require('./youtube');
const meta = require('./meta');
const stats = require('./stats');
const { explain } = require('./explain');

const KEEP_MS = 10 * 60_000;
const FRESH_MS = 30_000; // Refresh does nothing sooner than this
const MAX_DONE = 2000;
const cache = new Map();   // userId → { at, items, errors }
const loading = new Map(); // userId → the load that's running, shared by every tab that asks
const sending = new Set();

const SOURCES = {
  youtube: { list: youtube.listComments, reply: youtube.replyComment },
  facebook: { list: meta.listFacebookComments, reply: meta.replyFacebook },
  instagram: { list: meta.listInstagramComments, reply: meta.replyInstagram },
};
const keyOf = (i) => `${i.channel}:${i.id}`;

// 'none' (not connected) | 'ask' (connected, but not allowed to handle comments) | 'on'
function access(userId) {
  const c = userConn(userId);
  let page = null;
  try { page = c.meta && meta.selectedPage(userId); } catch { /* no Page picked */ }
  const can = (list, need) => (need.every((s) => (list || []).includes(s)) ? 'on' : 'ask');
  return {
    youtube: c.youtube ? can(c.youtube.scopes, [youtube.COMMENTS_SCOPE]) : 'none',
    facebook: page ? can(c.meta.granted, ['pages_read_user_content', 'pages_manage_engagement']) : 'none',
    instagram: page?.ig ? can(c.meta.granted, ['instagram_manage_comments']) : 'none',
  };
}

const lastOf = (i) => i.replies.at(-1) || i;
const waiting = (userId, i) => !lastOf(i).mine && !(state.commentsDone?.[userId]?.[keyOf(i)] >= lastOf(i).at);

async function load(userId) {
  const may = access(userId);
  const items = [], errors = {};
  await Promise.all(Object.entries(SOURCES).map(async ([channel, s]) => {
    if (may[channel] !== 'on') return;
    try {
      for (const i of await s.list(userId)) items.push({ ...i, channel, replies: i.replies.sort((a, b) => a.at.localeCompare(b.at)) });
    } catch (e) {
      const { reason, detail } = explain(e.message);
      errors[channel] = { error: /rejected the post/.test(reason) ? 'The comments couldn\'t be read. See the details below.' : reason, detail };
    }
  }));
  const found = { at: Date.now(), items, errors };
  if (state.users.some((u) => u.id === userId)) cache.set(userId, found);
  return found;
}

async function get(userId, { fresh = false } = {}) {
  const have = cache.get(userId);
  if (have && Date.now() - have.at < (fresh ? FRESH_MS : KEEP_MS)) return have;
  if (!loading.has(userId)) loading.set(userId, load(userId).finally(() => loading.delete(userId)));
  return loading.get(userId);
}

async function inbox(userId, opts) {
  const { at, items, errors } = await get(userId, opts);
  const may = access(userId);
  // Only what the connected channels still allow, in case one was disconnected meanwhile.
  const list = items.filter((i) => may[i.channel] === 'on')
    .map((i) => ({ ...i, waiting: waiting(userId, i), last: lastOf(i).at }))
    .sort((a, b) => b.last.localeCompare(a.last));
  const videos = Object.entries(stats.all(userId).videos).filter(([k, v]) => k.startsWith('tiktok:') && v.comments > 0)
    .map(([, v]) => ({ title: v.title, url: v.url, at: v.at, comments: v.comments })).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 10);
  return { at: new Date(at).toISOString(), access: may, errors, items: list, tiktok: userConn(userId).tiktok ? videos : null };
}

// Only a comment from your own inbox can be answered, never any id someone sends.
const find = (userId, channel, id) => cache.get(userId)?.items.find((i) => i.channel === channel && i.id === id);
const fail = (status, message) => Object.assign(new Error(message), { status, shown: true });

async function reply(userId, { channel, id, text }) {
  const item = find(userId, channel, id);
  if (!item) throw fail(409, 'That comment isn\'t loaded any more. Refresh the list, then reply again.');
  if (access(userId)[channel] !== 'on') throw fail(400, 'Crosspost isn\'t allowed to reply there any more. Connect the channel again.');
  if (item.canReply === false) throw fail(400, 'This comment can\'t be replied to.');
  const words = text.trim();
  if (!words) throw fail(400, 'Write a reply first');
  const busy = `${userId}|${keyOf(item)}`;
  if (sending.has(busy)) throw fail(409, 'Your reply is already being sent.');
  if (lastOf(item).mine && lastOf(item).text === words) throw fail(409, 'You already posted that reply.'); // a double click, for one
  sending.add(busy);
  try {
    await SOURCES[channel].reply(userId, id, words);
  } catch (e) {
    // The platform never answered: the reply may be up. Sending it again by itself could post it twice.
    if (!e.status && /fetch failed|timed? ?out|aborted|socket|ECONN/i.test(e.message)) {
      cache.delete(userId);
      throw fail(502, 'The platform didn\'t confirm your reply, so it may or may not be posted. Refresh to check before sending it again.');
    }
    const { reason } = explain(e.message);
    throw fail(400, /rejected the post/.test(reason) ? `The platform refused this reply: ${e.message.slice(0, 200)}` : reason.replace(/, then Retry|\. Click Retry/, ''));
  } finally { sending.delete(busy); }
  item.replies.push({ author: 'You', text: words, at: new Date().toISOString(), mine: true });
  return { ...item, waiting: false, last: lastOf(item).at };
}

function setDone(userId, { channel, id, done }) {
  const item = find(userId, channel, id);
  if (!item) throw fail(409, 'That comment isn\'t loaded any more. Refresh the list.');
  const mine = ((state.commentsDone ||= {})[userId] ||= {});
  if (done) mine[keyOf(item)] = lastOf(item).at; else delete mine[keyOf(item)];
  const keys = Object.keys(mine);
  if (keys.length > MAX_DONE) for (const k of keys.slice(0, keys.length - MAX_DONE)) delete mine[k];
  save();
  return { waiting: waiting(userId, item) };
}

const forget = (userId) => cache.delete(userId);
setInterval(() => { for (const [k, v] of cache) if (Date.now() - v.at > KEEP_MS) cache.delete(k); }, 60_000).unref();

module.exports = { inbox, reply, setDone, forget, access };
