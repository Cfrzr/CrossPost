require('dotenv').config();
const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

const { state, save, userConn, restored, temporary, sealBackups } = require('./lib/db');
const users = require('./lib/users');
const youtube = require('./lib/youtube');
const meta = require('./lib/meta');
const tiktok = require('./lib/tiktok');
const auth = require('./lib/auth');
const engine = require('./lib/engine');
const ledger = require('./lib/ledger');
const workflows = require('./lib/workflows');
const scanner = require('./lib/scan');
const storage = require('./lib/storage');
const admin = require('./lib/admin');
const queue = require('./lib/queue');
const stats = require('./lib/stats');
const twostep = require('./lib/twostep');
const erase = require('./lib/erase');
const upkeep = require('./lib/upkeep');
const guard = require('./lib/guard');
const captcha = require('./lib/captcha');
const comments = require('./lib/comments');
const { check, read, ID } = require('./lib/check');

const { wrap } = auth;
const { channels, createPost, runPost, removeFiles } = engine;

const PORT = process.env.PORT || 3000;
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');

// Connection providers: what you log in to. (Channels, where posts go, live in lib/engine.js.)
const providers = { youtube, meta, tiktok };
const { UPLOAD_DIR } = storage;
const upload = multer({
  // Only a video and a picture are ever accepted. They're stored under a random name and never sent back to a browser.
  fileFilter: (req, file, cb) => cb((file.fieldname === 'video' ? /^video\/[\w.+-]+$/ : /^image\/(png|jpeg)$/).test(file.mimetype) ? null
    : Object.assign(new Error(file.fieldname === 'video' ? 'That isn\'t a video file' : 'The thumbnail must be PNG or JPG'), { status: 400, shown: true }), true),
  limits: { fileSize: storage.info().maxUpload, files: 2, fields: 20, fieldSize: 100_000 },
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, crypto.randomUUID() + (/\.[a-z0-9]{1,5}$/.exec(file.originalname.toLowerCase())?.[0] || '')),
  }),
});

const ONLINE = BASE_URL.startsWith('https://');
if (ONLINE && !auth.enabled()) {
  console.error('\n  Refusing to start: set APP_PASSWORD before putting Crosspost online.\n');
  process.exit(1);
}

users.ensureUsers();

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(guard.headers(ONLINE && BASE_URL));
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: false, limit: '20kb' }));
for (const p of ['id', 'videoId']) app.param(p, (req, res, next, v) => (ID.test(v) ? next() : res.status(404).json({ error: 'Not found' })));
// Also says which version is live and whether data is kept, so a deploy can be checked from outside.
const { version } = require('./package.json');
app.get('/health', (req, res) => res.type('text/plain').send(`ok\nversion ${version}\nstorage ${temporary ? 'TEMPORARY: data is lost on every deploy, attach a volume' : 'permanent'}\n`));
// Public pages (no login): privacy policy, terms, and TikTok's site-ownership file.
// Share target fallback: if the service worker isn't active yet, just open the app.
app.post('/share', (req, res) => res.redirect(303, '/'));
app.use(guard.sameSite(BASE_URL));
app.get('/about', (req, res) => auth.sendPage(res, 'home.html'));
app.get('/privacy', (req, res) => res.sendFile(path.join(__dirname, 'public', 'privacy.html')));
app.get('/terms', (req, res) => res.sendFile(path.join(__dirname, 'public', 'terms.html')));
if (process.env.TIKTOK_VERIFY_FILE && process.env.TIKTOK_VERIFY_TEXT) {
  app.get('/' + process.env.TIKTOK_VERIFY_FILE, (req, res) => res.type('text/plain').send(process.env.TIKTOK_VERIFY_TEXT));
}
// Google Search Console's "HTML file" check: set GOOGLE_VERIFY_FILE to the file's name.
if (/^google[\w-]+\.html$/.test(process.env.GOOGLE_VERIFY_FILE || '')) {
  app.get('/' + process.env.GOOGLE_VERIFY_FILE, (req, res) => res.type('text/html').send('google-site-verification: ' + process.env.GOOGLE_VERIFY_FILE));
}

auth.install(app, { secureCookies: ONLINE }); // must come before static files and routes
app.use(express.static(path.join(__dirname, 'public')));

// ---------------- OAuth ----------------
const pending = new Map();
const providerFor = (name) => (Object.hasOwn(providers, name) ? providers[name] : null);
const redirectUri = (p) => `${BASE_URL}/auth/${p}/callback`;

app.get('/auth/:provider', (req, res) => {
  const p = providerFor(req.params.provider);
  if (!p) return res.status(404).send('Unknown provider');
  if (!p.configured()) return res.redirect('/?error=' + encodeURIComponent(`Add the ${req.params.provider} keys to your .env file first`));
  const s = crypto.randomBytes(16).toString('hex');
  for (const [k, v] of pending) if (Date.now() - v.at > 15 * 60_000) pending.delete(k);
  pending.set(s, { provider: req.params.provider, at: Date.now(), userId: req.user.id });
  res.redirect(p.authUrl(s, redirectUri(req.params.provider), { comments: req.query.comments === '1' }));
});

app.get('/auth/:provider/callback', async (req, res) => {
  const name = req.params.provider;
  const p = providerFor(name);
  const st = pending.get(req.query.state);
  pending.delete(req.query.state);
  try {
    if (!p) throw new Error('Unknown provider');
    if (req.query.error) throw new Error(String(req.query.error_description || req.query.error).slice(0, 300));
    if (!st || st.provider !== name || Date.now() - st.at > 15 * 60_000) throw new Error('Login session expired — try again');
    if (st.userId !== req.user.id) throw new Error('Signed-in user changed during login. Try again.');
    if (typeof req.query.code !== 'string' || req.query.code.length > 4000) throw new Error('The platform sent an incomplete answer. Try again.');
    await p.handleCallback(req.query.code, redirectUri(name), req.user.id);
    comments.forget(req.user.id);
    res.redirect('/?connected=' + name);
  } catch (e) {
    console.error(`[auth ${name}]`, e);
    res.redirect('/?error=' + encodeURIComponent(e.message));
  }
});

// ---------------- API ----------------
const adminOnly = (req, res, next) => (req.user?.admin ? next() : res.status(403).json({ error: 'Only the admin can do this' }));

function publicConnections(userId) {
  const c = userConn(userId);
  return {
    youtube: c.youtube ? { account: c.youtube.account } : null,
    tiktok: c.tiktok ? { account: c.tiktok.account } : null,
    meta: c.meta
      ? {
          selectedPageId: c.meta.selectedPageId,
          pages: c.meta.pages.map((p) => ({ id: p.id, name: p.name, ig: p.ig ? p.ig.username : null })),
        }
      : null,
  };
}

function channelReady(ch, userId) {
  if (ch === 'instagram') {
    try { return !!meta.selectedPage(userId).ig; } catch { return false; }
  }
  return !!userConn(userId)[channels[ch].provider];
}

// Official platform logos dropped into public/icons/brands (see the README there).
const BRAND_DIR = path.join(__dirname, 'public', 'icons', 'brands');
function brandLogos() {
  let files = [];
  try { files = fs.readdirSync(BRAND_DIR); } catch {}
  const pick = (name) => files.find((f) => /\.(svg|png|webp)$/i.test(f) && f.replace(/\.[^.]+$/, '').toLowerCase() === name);
  const out = {};
  for (const p of ['youtube', 'facebook', 'instagram', 'tiktok']) {
    const light = pick(p), dark = pick(p + '-dark');
    if (light || dark) out[p] = { light: '/icons/brands/' + (light || dark), dark: '/icons/brands/' + (dark || light) };
  }
  return out;
}

app.get('/api/status', (req, res) => {
  res.json({
    configured: { youtube: youtube.configured(), meta: meta.configured(), tiktok: tiktok.configured() },
    passwordProtected: auth.enabled(),
    storage: storage.infoFor(req.user),
    temporaryStorage: temporary && !!(req.admin || req.user).admin,
    brandLogos: brandLogos(),
    notice: state.notice || null,
    user: users.publicUser(req.user),
    mustAgree: auth.enabled() && !req.admin && !users.agreed(req.user),
    openedBy: req.admin ? { username: req.admin.username, changes: req.changes } : null,
    connections: publicConnections(req.user.id),
    nextSlot: queue.next(req.user.id),
    ready: Object.fromEntries(Object.keys(channels).map((c) => [c, channelReady(c, req.user.id)])),
  });
});

app.post('/api/notice/dismiss', adminOnly, (req, res) => { delete state.notice; save(); res.json({ ok: true }); });

app.post('/api/meta/page', check('metaPage'), (req, res) => {
  const m = userConn(req.user.id).meta;
  if (!m || !m.pages.some((p) => p.id === req.body.pageId)) return res.status(400).json({ error: 'Unknown page' });
  m.selectedPageId = req.body.pageId;
  save();
  res.json({ ok: true });
});

app.delete('/api/connections/:provider', wrap(async (req, res) => {
  if (!providerFor(req.params.provider)) return res.status(404).json({ error: 'Unknown provider' });
  const revoked = await erase.disconnect(req.user.id, req.params.provider);
  res.json({ ok: true, revoked });
}));

const ownPost = (req) => state.posts.find((p) => p.id === req.params.id && p.userId === req.user.id);

const fileInfo = (f) => f && { path: f.path, name: f.originalname, mime: f.mimetype, size: f.size };

// Turn away a file that won't fit before receiving it.
const checkRoom = (req, res, next) => {
  const no = storage.refuseFor(req.user, Math.max(0, (Number(req.headers['content-length']) || 0) - 100_000)); // minus the form fields
  if (!no) return next();
  res.set('Connection', 'close').status(no.status).json({ error: no.error });
};
const text = (v) => (typeof v === 'string' ? v.trim() : '');
const oneOf = (v, options) => (options.includes(v) ? v : options[0]);

app.post('/api/posts', checkRoom, upload.fields([{ name: 'video', maxCount: 1 }, { name: 'thumbnail', maxCount: 1 }]), wrap(async (req, res) => {
  const video = req.files?.video?.[0];
  const thumb = req.files?.thumbnail?.[0];
  const cleanup = () => [video, thumb].forEach((f) => f && fs.rm(f.path, { force: true }, () => {}));

  const { value, error } = read('post', req.body);
  if (error) { cleanup(); return res.status(400).json({ error }); }
  req.body = value;

  let targets;
  try { targets = JSON.parse(req.body.channels || '[]'); } catch { targets = []; }
  targets = Array.isArray(targets) ? [...new Set(targets)].filter((c) => typeof c === 'string' && Object.hasOwn(channels, c)) : [];

  if (!video) { cleanup(); return res.status(400).json({ error: 'Add a video' }); }
  if (!targets.length) { cleanup(); return res.status(400).json({ error: 'Pick at least one channel' }); }
  const notReady = targets.filter((c) => !channelReady(c, req.user.id));
  if (notReady.length) { cleanup(); return res.status(400).json({ error: `Not connected: ${notReady.join(', ')}` }); }

  let scheduledAt = null;
  if (req.body.scheduledAt) {
    const t = new Date(req.body.scheduledAt);
    if (isNaN(t) || t.getTime() < Date.now() - 60_000) { cleanup(); return res.status(400).json({ error: 'Pick a schedule time in the future' }); }
    scheduledAt = t.toISOString();
  }

  // Duplicate check: never post the exact same video file to the same platform twice.
  const videoInfo = fileInfo(video);
  videoInfo.hash = await ledger.hashFile(video.path);
  const duplicates = targets.filter((c) => ledger.isPosted(req.user.id, ['hash:' + videoInfo.hash], c));
  targets = targets.filter((c) => !duplicates.includes(c));
  if (!targets.length) {
    cleanup();
    return res.status(409).json({ error: `Already posted this exact video to ${duplicates.join(', ')}. Nothing new to post.` });
  }

  if (req.body.queue === '1') { // picked last, right before saving, so two uploads can't get the same slot
    scheduledAt = queue.next(req.user.id);
    if (!scheduledAt) { cleanup(); return res.status(400).json({ error: 'There\'s no open queue time. Add one under Workflows → Calendar.' }); }
  }

  const post = createPost({
    userId: req.user.id,
    scheduledAt,
    title: text(req.body.title),
    description: text(req.body.description),
    options: {
      youtubePrivacy: oneOf(req.body.youtubePrivacy, ['public', 'unlisted', 'private']),
      madeForKids: req.body.madeForKids === '1',
      tiktokPrivacy: oneOf(req.body.tiktokPrivacy, ['PUBLIC_TO_EVERYONE', 'FOLLOWER_OF_CREATOR', 'MUTUAL_FOLLOW_FRIENDS', 'SELF_ONLY']),
    },
    video: videoInfo,
    thumbnail: fileInfo(thumb),
    channels: targets,
  });
  if (!scheduledAt) runPost(post);
  res.json({ ok: true, id: post.id, scheduledAt, skippedDuplicates: duplicates });
}));

app.get('/api/posts', (req, res) => {
  res.json(state.posts.filter((p) => p.userId === req.user.id).map(({ video, thumbnail, ...p }) => ({
    ...p,
    results: Object.fromEntries(Object.entries(p.results).map(([ch, { committed, ...r }]) => [ch, r])),
    videoName: video?.name,
    hasThumbnail: !!thumbnail,
    filesKept: !!video && fs.existsSync(video.path),
  })));
});

app.post('/api/posts/:id/retry', (req, res) => {
  const post = ownPost(req);
  if (!post) return res.status(404).json({ error: 'Not found' });
  if (!fs.existsSync(post.video.path)) return res.status(400).json({ error: 'The video file was already cleaned up — post it again' });
  runPost(post);
  res.json({ ok: true });
});

// Your answer when Crosspost couldn't tell whether a video went out.
app.post('/api/posts/:id/resolve', check('resolve'), (req, res) => {
  const post = ownPost(req);
  const { channel, posted } = req.body || {};
  if (!post || !post.channels.includes(channel) || typeof posted !== 'boolean') return res.status(404).json({ error: 'Not found' });
  try { engine.resolve(post, channel, posted); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/posts/:id/now', (req, res) => {
  const post = ownPost(req);
  if (!post || post.status !== 'scheduled') return res.status(400).json({ error: 'Only scheduled posts can be sent now' });
  runPost(post);
  res.json({ ok: true });
});

// Move a scheduled post: to a time, or to the next open queue time.
app.patch('/api/posts/:id', check('movePost'), (req, res) => {
  const post = ownPost(req);
  if (!post) return res.status(404).json({ error: 'Not found' });
  if (post.status !== 'scheduled') return res.status(400).json({ error: 'This post has already gone out' });
  const t = req.body.queue === true ? queue.next(req.user.id) : req.body.scheduledAt;
  if (req.body.queue === true && !t) return res.status(400).json({ error: 'There\'s no open queue time' });
  const ms = typeof t === 'string' ? Date.parse(t) : NaN;
  if (!(ms > Date.now())) return res.status(400).json({ error: 'Pick a time in the future' });
  post.scheduledAt = new Date(ms).toISOString();
  save();
  res.json({ ok: true, scheduledAt: post.scheduledAt });
});

app.delete('/api/posts/:id', (req, res) => {
  const i = state.posts.findIndex((p) => p.id === req.params.id && p.userId === req.user.id);
  if (i === -1) return res.status(404).json({ error: 'Not found' });
  const post = state.posts[i];
  if (engine.isRunning(post.id)) return res.status(400).json({ error: 'Still posting — wait for it to finish' });
  removeFiles(post);
  state.posts.splice(i, 1);
  save();
  res.json({ ok: true });
});

// ---------------- Account & users ----------------

app.post('/api/account/password', check('changePassword'), wrap(async (req, res) => {
  const who = 'account:' + req.user.id;
  if (!auth.allowTry(who)) return res.status(429).json({ error: 'Too many wrong tries. Wait 15 minutes, then try again.' });
  if (!users.checkPassword(req.body.current, req.user.pass)) return res.status(400).json({ error: 'Current password is wrong' });
  auth.clearTries(who);
  try { users.setPassword(req.user, req.body.next); } catch (e) { return res.status(400).json({ error: e.message }); }
  await auth.renew(req); // this device stays signed in
  res.json({ ok: true });
}));

app.post('/api/account/agree', (req, res) => { users.agree(req.user); res.json({ ok: true }); });

app.get('/api/account', (req, res) => res.json({
  twoStep: twostep.isOn(req.user.id), recoveryLeft: twostep.recoveryLeft(req.user.id),
  signIns: state.signIns?.[req.user.id] || [], agreed: req.user.accepted || null,
}));

// Anything that changes how you sign in, or can't be undone, asks for your password again (and your code, if you use one).
function confirmed(req, res, { code = false } = {}) {
  const who = 'account:' + req.user.id;
  if (!auth.allowTry(who)) return void res.status(429).json({ error: 'Too many wrong tries. Wait 15 minutes, then try again.' });
  if (!users.checkPassword(req.body.password, req.user.pass)) return void res.status(400).json({ error: 'Your password is wrong' });
  if (code && twostep.isOn(req.user.id) && !twostep.check(req.user.id, req.body.code)) return void res.status(400).json({ error: "That two-step code isn't right" });
  auth.clearTries(who);
  return true;
}

app.post('/api/account/two-step', check('confirm'), (req, res) => {
  if (twostep.isOn(req.user.id)) return res.status(400).json({ error: 'Two-step sign-in is already on' });
  if (confirmed(req, res)) res.json(twostep.begin(req.user));
});
app.post('/api/account/two-step/confirm', check('code'), wrap(async (req, res) => {
  const who = 'account:' + req.user.id;
  if (!auth.allowTry(who)) return res.status(429).json({ error: 'Too many wrong tries. Wait 15 minutes, then try again.' });
  let recovery;
  try { recovery = twostep.confirm(req.user, req.body.code); } catch (e) { return res.status(400).json({ error: e.message }); }
  auth.clearTries(who);
  await auth.renew(req);
  res.json({ recovery });
}));
app.post('/api/account/two-step/off', check('confirm'), (req, res) => {
  if (confirmed(req, res, { code: true })) { twostep.off(req.user.id); res.json({ ok: true }); }
});
app.post('/api/account/sign-out-others', wrap(async (req, res) => { users.signOutEverywhere(req.user); await auth.renew(req); res.json({ ok: true }); }));

// A copy of everything kept about you, without passwords, channel logins or two-step secrets.
app.get('/api/account/export', (req, res) => {
  const id = req.user.id;
  const mine = (name) => state[name]?.[id] ?? null;
  res.set('Content-Disposition', 'attachment; filename="crosspost-data.json"').json({
    exportedAt: new Date().toISOString(),
    account: { ...users.publicUser(req.user), lastSeenAt: req.user.lastSeenAt || null, agreed: req.user.accepted || null, signIns: mine('signIns') },
    channels: publicConnections(id),
    posts: state.posts.filter((p) => p.userId === id).map(({ video, thumbnail, userId, ...p }) => ({ ...p, videoName: video?.name })),
    workflows: (state.workflows || []).filter((w) => w.userId === id).map(({ userId, ...w }) => w),
    history: mine('history'), queue: mine('queue'), possibleMatches: mine('review'), commentsMarkedDone: mine('commentsDone'), performance: stats.all(id),
    openedByAdmin: admin.logFor(id),
  });
});

app.delete('/api/account', check('confirm'), wrap(async (req, res) => {
  if (req.user.admin) return res.status(400).json({ error: "The admin account can't be deleted here, because nobody could manage Crosspost any more" });
  if (isPosting(req.user.id)) return res.status(400).json({ error: 'You have a post uploading right now. Try again shortly.' });
  if (!confirmed(req, res, { code: true })) return;
  const revoked = await erase.account(req.user.id, removeFiles);
  res.json({ ok: true, notRevoked: Object.keys(revoked).filter((p) => !revoked[p]) });
}));

// Who opened your account, and when.
app.get('/api/account/access', (req, res) => res.json(admin.logFor(req.user.id)));

// ---------------- Admin panel ----------------
app.get('/api/admin', adminOnly, (req, res) => res.json({ users: admin.overview(channelReady, channels), log: admin.logFor(), storage: storage.info(), signUps: { on: users.signUpsOn(), full: users.signUpsOn() && !users.signUpsOpen(), max: users.MAX_USERS, captcha: captcha.state() } }));
app.post('/api/admin/sign-ups', adminOnly, check('onOff'), (req, res) => { users.setSignUps(req.body.on === true); res.json({ ok: true }); });

app.post('/api/admin/open/:id', adminOnly, (req, res) => {
  const u = users.byId(req.params.id);
  if (!u) return res.status(404).json({ error: 'Not found' });
  if (u.admin) return res.status(400).json({ error: u.id === req.user.id ? 'This is your own account' : "Another admin's account can't be opened" });
  admin.log(req.user, u, 'opened');
  req.session.open = admin.opening(u, false);
  res.json({ ok: true });
});
app.post('/api/admin/changes', check('onOff'), (req, res) => {
  if (!req.admin) return res.status(403).json({ error: 'Open an account first' });
  const on = req.body.on === true;
  if (on && !req.changes) admin.log(req.admin, req.user, 'changes');
  req.session.open = admin.opening(req.user, on);
  res.json({ ok: true });
});
app.post('/api/admin/return', (req, res) => { delete req.session.open; res.json({ ok: true }); });

app.post('/api/users', adminOnly, check('addUser'), (req, res) => {
  try { res.json(users.publicUser(users.createUser(req.body.username, req.body.password))); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/users/:id/password', adminOnly, check('newPassword'), (req, res) => {
  const u = users.byId(req.params.id);
  if (!u) return res.status(404).json({ error: 'Not found' });
  try { users.setPassword(u, req.body.password); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

// For someone who lost their phone and their recovery codes.
app.post('/api/users/:id/two-step-off', adminOnly, (req, res) => {
  const u = users.byId(req.params.id);
  if (!u) return res.status(404).json({ error: 'Not found' });
  if (u.admin) return res.status(400).json({ error: "An admin's two-step sign-in can only be turned off by them" });
  twostep.off(u.id);
  admin.log(req.user, u, 'two-step-off');
  res.json({ ok: true });
});

const isPosting = (userId) => state.posts.some((p) => p.userId === userId && engine.isRunning(p.id));
app.delete('/api/users/:id', adminOnly, wrap(async (req, res) => {
  const u = users.byId(req.params.id);
  if (!u) return res.status(404).json({ error: 'Not found' });
  if (u.id === req.user.id) return res.status(400).json({ error: "You can't remove your own account" });
  if (isPosting(u.id)) return res.status(400).json({ error: 'They have a post uploading right now. Try again shortly.' });
  await erase.account(u.id, removeFiles);
  res.json({ ok: true });
}));

// ---------------- Videos (where each video has been posted) ----------------
app.get('/api/videos', (req, res) => res.json({
  videos: ledger.videosFor(req.user.id), scan: scanner.statusFor(req.user.id), review: ledger.reviews(req.user.id),
}));

app.post('/api/videos/match', check('match'), (req, res) => {
  const { id, same } = req.body || {};
  if (typeof id !== 'string' || typeof same !== 'boolean') return res.status(400).json({ error: 'Answer same or different' });
  try { ledger.decide(req.user.id, id, same); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/videos/scan', (req, res) => {
  scanner.scan(req.user.id); // runs in the background; the page polls /api/videos
  res.json({ ok: true });
});

const PLATFORM_IDS = ['youtube', 'facebook', 'instagram', 'tiktok'];
app.post('/api/videos/mark', check('mark'), (req, res) => {
  const { key, channel, at, url } = req.body || {};
  if (!PLATFORM_IDS.includes(channel)) return res.status(400).json({ error: 'Unknown platform' });
  if (url && !/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'The link must start with http:// or https://' });
  try { ledger.markManual(req.user.id, key, channel, { at, url }); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/videos/unmark', check('unmark'), (req, res) => {
  const { key, channel } = req.body || {};
  if (!PLATFORM_IDS.includes(channel)) return res.status(400).json({ error: 'Unknown platform' });
  ledger.unmark(req.user.id, key, channel);
  res.json({ ok: true });
});

// ---------------- Calendar & queue ----------------
app.get('/api/calendar', check('calendar', 'query'), (req, res) => {
  const from = Date.parse(req.query.from), to = Date.parse(req.query.to);
  if (!(to > from) || to - from > 45 * 24 * 60 * 60_000) return res.status(400).json({ error: 'Pick a shorter period' });
  const id = req.user.id, now = Date.now();
  const inside = (iso) => Date.parse(iso) >= from && Date.parse(iso) < to;
  const posts = state.posts.filter((p) => p.userId === id).map((p) => ({
    kind: 'post', id: p.id, status: p.status, at: p.status === 'scheduled' ? p.scheduledAt : p.finishedAt || p.startedAt || p.createdAt,
    title: p.title || (p.description || '').split('\n')[0] || p.video?.name || '', channels: p.channels, workflow: p.source?.workflowName || null,
  })).filter((p) => inside(p.at));
  // Planned from now on, not from the start of the week shown, so the order of videos is right.
  const open = to > now ? queue.open(id, now, to) : [];
  const plan = workflows.planned(id, open).filter((x) => inside(x.at)).map(({ at, wf, item }) => ({
    kind: 'planned', id: item.videoId, status: 'planned', at, title: (item.caption || '').split('\n')[0], channels: wf.destinations, workflow: wf.name }));
  const filled = new Set(plan.map((x) => x.at));
  const { tz, times } = queue.mine(id);
  res.json({ entries: [...posts, ...plan].sort((a, b) => a.at.localeCompare(b.at)), open: open.filter((s) => inside(s) && !filled.has(s)), queue: { tz, times } });
});

app.put('/api/queue', check('queueTimes'), (req, res) => {
  try { queue.setTimes(req.user.id, req.body || {}); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

// ---------------- Performance ----------------
app.get('/api/performance', (req, res) => res.json(stats.overview(req.user.id)));
app.post('/api/performance/refresh', (req, res) => {
  if (stats.canRefresh(req.user.id)) stats.refresh(req.user.id).catch((e) => console.error('[stats]', e));
  res.json(stats.overview(req.user.id));
});

// ---------------- Comments ----------------
app.get('/api/comments', wrap(async (req, res) => res.json(await comments.inbox(req.user.id, { fresh: req.query.fresh === '1' }))));
app.post('/api/comments/reply', check('reply'), wrap(async (req, res) => res.json(await comments.reply(req.user.id, req.body))));
app.post('/api/comments/done', check('commentDone'), (req, res) => res.json(comments.setDone(req.user.id, req.body)));

// ---------------- Workflows ----------------
const ownWorkflow = (req) => (state.workflows || []).find((w) => w.id === req.params.id && w.userId === req.user.id);

app.get('/api/workflows', (req, res) => {
  res.json((state.workflows || []).filter((w) => w.userId === req.user.id).map(workflows.summary));
});

app.post('/api/workflows', check('newWorkflow'), (req, res) => {
  if (!userConn(req.user.id).tiktok) return res.status(400).json({ error: 'Connect TikTok first. Workflows read your TikTok videos.' });
  try { res.json(workflows.summary(workflows.create(req.user.id, req.body))); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.patch('/api/workflows/:id', check('changeWorkflow'), (req, res) => {
  const wf = ownWorkflow(req);
  if (!wf) return res.status(404).json({ error: 'Not found' });
  if (typeof req.body.enabled === 'boolean') wf.enabled = req.body.enabled;
  workflows.setTiming(wf, req.body.timing);
  if (req.body.dailyLimit != null) wf.dailyLimit = Math.max(1, Math.min(20, parseInt(req.body.dailyLimit, 10) || wf.dailyLimit));
  save();
  if (wf.enabled) workflows.run(wf);
  res.json(workflows.summary(wf));
});

app.post('/api/workflows/:id/run', (req, res) => {
  const wf = ownWorkflow(req);
  if (!wf) return res.status(404).json({ error: 'Not found' });
  if (!wf.enabled) return res.status(400).json({ error: 'Resume the workflow first' });
  workflows.run(wf);
  res.json({ ok: true });
});

app.delete('/api/workflows/:id', (req, res) => {
  const wf = ownWorkflow(req);
  if (!wf) return res.status(404).json({ error: 'Not found' });
  state.workflows = state.workflows.filter((w) => w !== wf);
  save();
  res.json({ ok: true });
});

app.get('/api/workflows/:id/items', (req, res) => {
  const wf = ownWorkflow(req);
  if (!wf) return res.status(404).json({ error: 'Not found' });
  res.json([...wf.items].sort((a, b) => b.postedAt.localeCompare(a.postedAt)));
});

app.post('/api/workflows/:id/items/:videoId/:action', (req, res) => {
  const wf = ownWorkflow(req);
  const item = wf?.items.find((i) => i.videoId === req.params.videoId);
  if (!item) return res.status(404).json({ error: 'Not found' });
  if (['downloading', 'posting'].includes(item.status)) return res.status(400).json({ error: 'This video is being processed right now' });
  if (req.params.action === 'skip') Object.assign(item, { status: 'skipped', note: 'Skipped by you' });
  else if (req.params.action === 'queue') { Object.assign(item, { status: 'queued', note: null, detail: null, tries: 0, retryAt: null }); wf.waitUntil = null; wf.downloadFails = 0; }
  else return res.status(400).json({ error: 'Unknown action' });
  save();
  res.json({ ok: true });
});

// ---------------- Errors ----------------
// Every error in a route ends up here, so one bad request can't take the app down.
app.use((err, req, res, next) => {
  let status = err.status || err.statusCode || 500;
  let message = 'That request wasn\'t valid';
  if (err instanceof multer.MulterError) {
    status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    message = err.code === 'LIMIT_FILE_SIZE' ? storage.refuse(Infinity).error : 'The upload form wasn\'t valid';
  } else if (err.code === 'ENOSPC') {
    status = 507; message = 'Crosspost\'s storage is full. Remove failed posts you no longer need, or add space in Railway.';
  } else if (status >= 500) {
    message = 'Something went wrong in Crosspost. Try again.';
  }
  if (err.shown) message = err.message;
  if (status >= 500) console.error(`[${req.method} ${req.path}]`, err);
  if (res.headersSent) return next(err);
  res.status(status).json({ error: message });
});
process.on('unhandledRejection', (err) => console.error('[unhandled]', err));

// ---------------- Startup ----------------
sealBackups();
if (process.env.TWO_STEP_RESET) { // the way back in for an admin who lost their phone and their recovery codes
  const u = users.byName(process.env.TWO_STEP_RESET);
  if (u && twostep.isOn(u.id)) twostep.off(u.id);
}
if (restored) {
  state.notice = `Your data file was damaged, so Crosspost restored the backup from ${restored.from}. Anything after that may be missing. Workflows are paused: run “Scan my channels” before you resume them.`;
}
engine.recover();
scanner.recover();
ledger.backfillHistory();
engine.onFinished(workflows.onPostFinished);
workflows.init({ createPost, runPost, channelReady, uploadDir: UPLOAD_DIR, restored });
engine.start();
storage.start(engine.isRunning);
stats.start();
upkeep.start();

if (temporary) console.error('\n  WARNING: no volume is attached, so accounts, logins and posts are lost on every deploy.\n  Railway: right-click the service → Attach volume → mount path /data\n');

// With a password set, accept outside connections (needed on a host); otherwise stay local-only.
const HOST = auth.enabled() ? '0.0.0.0' : '127.0.0.1';
app.listen(PORT, HOST, () => {
  console.log(`\n  Crosspost is running → ${BASE_URL}${auth.enabled() ? ' (password protected)' : ''}\n`);
});

module.exports = { app };
