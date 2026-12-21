// Review item 4: when a reply is lost, check whether the video went out before sending it again.
const { test, before, beforeEach } = require('node:test');
const assert = require('node:assert');
const t = require('./helper');
let state, engine;
before(async () => { t.seed(); await t.start(); ({ state } = require('../lib/db')); engine = require('../lib/engine'); });
beforeEach(t.reset);
const one = async (ch, title) => { const { body } = await t.upload([ch], title); await t.idle(); return state.posts.find((p) => p.id === body.id); };
const retry = async (post) => { await t.api('POST', `/api/posts/${post.id}/retry`); await t.wait(30); await t.idle(); };
const later = (post, ch, minutes) => { post.results[ch].committed.at = new Date(Date.now() - minutes * 60_000).toISOString(); };

for (const ch of ['youtube', 'instagram', 'tiktok', 'facebook']) {
  test(`${ch}: it went out but the reply was lost`, async () => {
    t.world.fail[ch] = 'lost';
    const post = await one(ch, 'Lost reply on ' + ch);
    assert.equal(post.results[ch].status, 'done'); // the platform was asked and confirmed it
    assert.equal(t.world.live[ch].length, 1);
  });
}

test('youtube: it never arrived, so Retry sends it', async () => {
  t.world.fail.youtube = 'dropped';
  const post = await one('youtube', 'Never arrived');
  assert.equal(post.results.youtube.status, 'failed');
  assert.ok(!post.results.youtube.uncertain);
  t.world.fail = {};
  await retry(post);
  assert.equal(post.results.youtube.status, 'done');
  assert.equal(t.world.live.youtube.length, 1);
});

test('a plain rejection stays a plain failure', async () => {
  t.world.fail = { youtube: 'rejected', instagram: 'rejected' };
  for (const ch of ['youtube', 'instagram']) {
    const post = await one(ch, 'Rejected on ' + ch);
    assert.equal(post.results[ch].status, 'failed');
    assert.ok(!post.results[ch].uncertain);
    assert.match(post.results[ch].detail, /Bad video/);
  }
});

test('when nobody knows yet, Retry and other posts of the video are held back', async () => {
  t.world.fail.facebook = 'dropped';
  const post = await one('facebook', 'Unclear');
  assert.ok(post.results.facebook.uncertain);
  t.world.fail = {};
  await retry(post);
  assert.ok(post.results.facebook.uncertain);
  const again = await one('facebook', 'Unclear'); // same file uploaded again
  assert.match(again.results.facebook.error, /Settle that one first/);
  assert.equal(t.world.live.facebook.length, 0);
  // Ten minutes later it still isn't on the Page: Facebook never got it, so Retry works.
  later(post, 'facebook', 11);
  await retry(post);
  assert.equal(post.results.facebook.status, 'done');
  assert.equal(t.world.live.facebook.length, 1);
});

test('the background check settles it by itself', async () => {
  t.world.fail.facebook = 'dropped';
  const post = await one('facebook', 'Slow to show');
  t.world.live.facebook.push({ id: 'fbX', title: 'Slow to show', caption: '', at: new Date().toISOString() });
  await engine.recheckUncertain();
  assert.equal(post.results.facebook.status, 'done');
  assert.equal(post.status, 'done');
});

test('you can answer it yourself', async () => {
  for (const posted of [true, false]) {
    t.reset(); t.world.fail.facebook = 'dropped';
    const post = await one('facebook', 'Answer ' + posted);
    t.world.fail = {};
    await t.api('POST', `/api/posts/${post.id}/resolve`, { channel: 'facebook', posted });
    await t.wait(30); await t.idle();
    assert.equal(post.results.facebook.status, 'done');
    assert.equal(t.world.live.facebook.length, posted ? 0 : 1);
  }
});

test('internal check details are not sent to the page', async () => {
  t.world.fail.facebook = 'dropped';
  await one('facebook', 'Private bits');
  assert.ok((await t.get('/api/posts')).every((p) => Object.values(p.results).every((r) => !('committed' in r))));
});
