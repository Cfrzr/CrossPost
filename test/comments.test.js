// The Comments tab, against simulated YouTube, Facebook and Instagram.
const { test, before, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const t = require('./helper');
Object.assign(process.env, { GOOGLE_CLIENT_ID: 'g', GOOGLE_CLIENT_SECRET: 's', META_APP_ID: 'm', META_APP_SECRET: 's' });

const FORCE = 'https://www.googleapis.com/auth/youtube.force-ssl';
const at = (min) => new Date(t.now - min * 60_000).toISOString().replace(/\.\d+Z/, 'Z');
let sent, mode, reads;
const yt = (id, author, text, min, me) => ({ id, snippet: { authorDisplayName: author, textDisplay: text, publishedAt: at(min), likeCount: 1, authorChannelId: { value: me ? 'ME' : 'x' } } });
const world = global.fetch;
global.fetch = async (url, o = {}) => {
  const u = new URL(url), p = u.pathname, post = o.method === 'POST';
  if (post && (p.endsWith('/comments') || p.endsWith('/replies'))) {
    if (mode === 'lost') throw new TypeError('fetch failed');
    if (mode === 'no') return t.json({ error: { message: 'Comments are off', errors: [{ reason: 'commentsDisabled' }] } }, 403);
    sent.push([p, typeof o.body === 'string' ? JSON.parse(o.body).snippet : Object.fromEntries(o.body)]);
    return t.json({ id: 'new' });
  }
  if (p === '/youtube/v3/channels') return t.json({ items: [{ id: 'ME' }] });
  if (p === '/youtube/v3/commentThreads') {
    reads++;
    if (mode === 'ytdown') return t.json({ error: { message: 'Oops', errors: [{ reason: 'quotaExceeded' }] } }, 403);
    const thread = (id, top, replies = [], total = replies.length) => ({ id, snippet: { videoId: 'v1', canReply: true, totalReplyCount: total, topLevelComment: top }, replies: { comments: replies } });
    return t.json({ items: [thread('yt.1', yt('yt.1', '@ann', '<b>Great</b> spot', 5)), thread('yt.2', yt('yt.2', '@bob', 'Where?', 50), [yt('r1', 'Me', 'Lake Diefenbaker', 40, true)]), thread('yt.3', yt('yt.3', '@cat', 'Long one', 60), [yt('r2', '@dan', 'same', 59)], 6)] });
  }
  if (p === '/youtube/v3/comments') return t.json({ items: [yt('r3', 'Me', 'Answered', 30, true), yt('r2', '@dan', 'same', 59)] });
  if (p === '/youtube/v3/videos') return t.json({ items: [{ id: 'v1', snippet: { title: 'Lake morning' } }] });
  if (p.endsWith('/pg/posts')) return t.json({ data: [{ id: 'pg_1', message: 'New video\nmore', permalink_url: 'https://facebook.com/1', comments: { data: [{ id: 'pg_1_9', message: 'Nice', created_time: at(3), from: { id: 'u9', name: 'Eve' }, can_comment: true }] } }] });
  if (p.endsWith('/ig/media') && !post && u.searchParams.get('fields').includes('replies')) return t.json({ data: [{ id: 'm1', caption: 'Sunset', permalink: 'https://instagram.com/1', comments: { data: [{ id: '178', text: 'wow', timestamp: at(2), username: 'finn' }, { id: '179', text: 'my own note', timestamp: at(90), username: 'me' }] } }] });
  return world(url, o);
};

let state;
const allow = () => { const c = state.connections[t.USER] = t.connections()[t.USER]; c.youtube.scopes = [FORCE]; c.meta.granted = ['pages_read_user_content', 'pages_manage_engagement', 'instagram_manage_comments']; };
before(async () => { t.seed(); await t.start(); state = require('../lib/db').state; });
beforeEach(() => { sent = []; mode = ''; reads = 0; state.commentsDone = {}; allow(); require('../lib/comments').forget(t.USER); });
const ids = (d, f = () => true) => d.items.filter(f).map((i) => i.id);

test('comments from every channel come together, newest first, and answered ones are not waiting', async () => {
  const d = await t.get('/api/comments');
  assert.deepEqual(ids(d), ['178', 'pg_1_9', 'yt.1', 'yt.3', 'yt.2', '179']);
  assert.deepEqual(ids(d, (i) => i.waiting), ['178', 'pg_1_9', 'yt.1']); // yt.3: your reply was among the ones YouTube left out
  const y = d.items.find((i) => i.id === 'yt.1');
  assert.deepEqual([y.channel, y.author, y.post.title], ['youtube', '@ann', 'Lake morning']);
  assert.equal(d.items.find((i) => i.id === 'pg_1_9').post.title, 'New video');
});

test('replies go to the right platform, once, and the comment stops waiting', async () => {
  await t.get('/api/comments');
  for (const [channel, id] of [['youtube', 'yt.1'], ['facebook', 'pg_1_9'], ['instagram', '178']]) {
    const r = await t.api('POST', '/api/comments/reply', { channel, id, text: '  Thanks!  ' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.waiting, false);
  }
  assert.deepEqual(sent.map(([p, b]) => [p.replace(/\/v\d+\.\d+/, ''), b.textOriginal || b.message]), [['/youtube/v3/comments', 'Thanks!'], ['/pg_1_9/comments', 'Thanks!'], ['/178/replies', 'Thanks!']]);
  assert.equal(sent[0][1].parentId, 'yt.1');
  assert.deepEqual(ids(await t.get('/api/comments'), (i) => i.waiting), []);
  assert.equal(reads, 1); // read once, not on every visit
});

test('only comments in your own inbox can be answered', async () => {
  await t.get('/api/comments');
  for (const [body, status] of [[{ channel: 'youtube', id: 'someone-elses', text: 'x' }, 409], [{ channel: 'facebook', id: 'yt.1', text: 'x' }, 409], [{ channel: 'tiktok', id: 'yt.1', text: 'x' }, 400], [{ channel: 'youtube', id: '../videos', text: 'x' }, 400], [{ channel: 'youtube', id: 'yt.1', text: '   ' }, 400], [{ channel: 'youtube', id: 'yt.1', text: 'x'.repeat(2001) }, 400]]) {
    assert.equal((await t.api('POST', '/api/comments/reply', body)).status, status, JSON.stringify(body).slice(0, 80));
  }
  assert.deepEqual(sent, []);
});

test('a double click sends one reply; a lost answer is never sent again by itself', async () => {
  await t.get('/api/comments');
  const go = () => t.api('POST', '/api/comments/reply', { channel: 'youtube', id: 'yt.1', text: 'Hi' });
  const two = await Promise.all([go(), go()]);
  assert.deepEqual(two.map((r) => r.status).sort(), [200, 409]);
  assert.equal(sent.length, 1);
  mode = 'lost';
  const r = await t.api('POST', '/api/comments/reply', { channel: 'instagram', id: '178', text: 'Hi' });
  assert.equal(r.status, 502);
  assert.match(r.body.error, /may or may not be posted/);
  mode = 'no'; await t.get('/api/comments');
  assert.match((await go()).body.error, /no longer accepts replies/);
});

test('"done" sticks until someone writes again, and comments are never written to disk', async () => {
  await t.get('/api/comments');
  assert.equal((await t.api('POST', '/api/comments/done', { channel: 'youtube', id: 'yt.1', done: true })).body.waiting, false);
  require('../lib/comments').forget(t.USER);
  assert.ok(!ids(await t.get('/api/comments'), (i) => i.waiting).includes('yt.1'));
  state.commentsDone[t.USER]['youtube:yt.1'] = at(100); // marked before the newest message
  assert.ok(ids(await t.get('/api/comments'), (i) => i.waiting).includes('yt.1'));
  assert.equal((await t.api('POST', '/api/comments/done', { channel: 'youtube', id: 'yt.1', done: false })).body.waiting, true);
  require('../lib/db').save();
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((f) => (f.isDirectory() ? walk(path.join(d, f.name)) : [path.join(d, f.name)]));
  for (const f of walk(t.dir)) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /@ann|Great<|finn|Nice/, f);
});

test('a channel that has not allowed comments is asked, not read; one failing leaves the others', async () => {
  delete state.connections[t.USER].youtube.scopes;
  state.connections[t.USER].meta.granted = ['instagram_manage_comments'];
  const d = await t.get('/api/comments');
  assert.deepEqual(d.access, { youtube: 'ask', facebook: 'ask', instagram: 'on' });
  assert.deepEqual([...new Set(d.items.map((i) => i.channel))], ['instagram']);
  assert.equal(reads, 0);
  allow(); mode = 'ytdown'; require('../lib/comments').forget(t.USER);
  const e = await t.get('/api/comments');
  assert.match(e.errors.youtube.error, /daily YouTube allowance/);
  assert.equal(e.items.filter((i) => i.channel !== 'youtube').length, 3);
});

test('the extra permission is only asked for when you turn comments on', async () => {
  const to = async (u) => decodeURIComponent((await t.realFetch(t.BASE + u, { redirect: 'manual' })).headers.get('location'));
  assert.ok(!(await to('/auth/youtube')).includes('force-ssl'));
  assert.ok((await to('/auth/youtube?comments=1')).includes('youtube.force-ssl'));
  assert.ok(!(await to('/auth/meta')).includes('instagram_manage_comments'));
  assert.ok((await to('/auth/meta?comments=1')).includes('instagram_manage_comments'));
});

test('disconnecting forgets that channel\'s comments', async () => {
  await t.get('/api/comments');
  await t.api('POST', '/api/comments/done', { channel: 'youtube', id: 'yt.1', done: true });
  await require('../lib/erase').disconnect(t.USER, 'youtube');
  assert.deepEqual(state.commentsDone[t.USER], {});
  const d = await t.get('/api/comments');
  assert.equal(d.access.youtube, 'none');
  assert.ok(!d.items.some((i) => i.channel === 'youtube'));
});
