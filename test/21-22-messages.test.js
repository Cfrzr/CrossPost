// Review items 21 and 22: captions that get cut, and error messages that name the right problem.
const { test, before, beforeEach } = require('node:test');
const assert = require('node:assert');
const t = require('./helper');
const { explain } = require('../lib/explain');
before(async () => { t.seed(); await t.start(); });
beforeEach(t.reset);

test('a caption cut on Instagram and TikTok says so on the post', async () => {
  const fd = new FormData();
  fd.append('video', new Blob(['long'], { type: 'video/mp4' }), 'v.mp4');
  fd.append('channels', '["youtube","instagram","tiktok"]');
  fd.append('description', 'x'.repeat(2300));
  await t.realFetch(t.BASE + '/api/posts', { method: 'POST', body: fd });
  const [post] = await t.idle();
  assert.equal(t.world.live.instagram[0].caption.length, 2200);
  assert.match(post.results.instagram.warning, /cut to Instagram's limit of 2,200/);
  assert.match(post.results.tiktok.warning, /cut to TikTok's limit/);
  assert.equal(post.results.youtube.warning, null);
});

const cases = [
  ['youtube', 400, { error: { code: 400, message: 'The user has exceeded the number of videos they may upload.', errors: [{ reason: 'uploadLimitExceeded' }] } }, /YouTube channel has reached/],
  ['youtube', 403, { error: { code: 403, message: 'The request cannot be completed because you have exceeded your quota.', errors: [{ reason: 'quotaExceeded' }] } }, /Google app has used up/],
  ['instagram', 400, { error: { message: 'Application request limit reached: quota', code: 9, error_subcode: 2207042 } }, /Instagram's daily limit/],
  ['instagram', 400, { error: { message: 'Error validating access token', code: 190, error_subcode: 460 } }, /login to this platform expired/],
];
for (const [ch, status, body, expected] of cases) {
  test(`${ch}: ${body.error.errors?.[0].reason || body.error.code + '/' + body.error.error_subcode}`, async () => {
    t.world.errors[ch] = [status, body];
    const { body: { id } } = await t.upload([ch], 'E' + Math.random());
    const post = (await t.idle()).find((p) => p.id === id);
    assert.match(post.results[ch].error, expected);
    assert.ok(post.results[ch].detail.includes(body.error.message));
    if (ch === 'instagram') assert.doesNotMatch(post.results[ch].error, /YouTube/);
  });
}

test('TikTok names the permission that is missing', () => {
  assert.match(explain('TikTok: no (scope_not_authorized: video.list)').reason, /see your TikTok videos/);
  assert.match(explain('TikTok: no (scope_not_authorized: video.publish)').reason, /post to TikTok/);
});
