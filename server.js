require('dotenv').config();
const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

const { state, save, DATA_DIR, userConn } = require('./lib/db');
const users = require('./lib/users');
const youtube = require('./lib/youtube');
const meta = require('./lib/meta');
const tiktok = require('./lib/tiktok');
const auth = require('./lib/auth');
const { explain } = require('./lib/explain');
const ledger = require('./lib/ledger');
const workflows = require('./lib/workflows');
const scanner = require('./lib/scan');

const PORT = process.env.PORT || 3000;
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');

// Connection providers (what you log in to) vs. channels (where posts go)
const providers = { youtube, meta, tiktok };
const channels = {
  youtube: { publish: youtube.publish, provider: 'youtube' },
  facebook: { publish: meta.facebook.publish, provider: 'meta' },
  instagram: { publish: meta.instagram.publish, provider: 'meta' },
  tiktok: { publish: tiktok.publish, provider: 'tiktok' },
};

const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, crypto.randomUUID() + path.extname(file.originalname).toLowerCase()),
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
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.get('/health', (req, res) => res.send('ok'));
// Public pages (no login): privacy policy, terms, and TikTok's site-ownership file.
// Share target fallback: if the service worker isn't active yet, just open the app.
app.post('/share', (req, res) => res.redirect(303, '/'));
app.get('/privacy', (req, res) => res.sendFile(path.join(__dirname, 'public', 'privacy.html')));
app.get('/terms', (req, res) => res.sendFile(path.join(__dirname, 'public', 'terms.html')));
if (process.env.TIKTOK_VERIFY_FILE && process.env.TIKTOK_VERIFY_TEXT) {
  app.get('/' + process.env.TIKTOK_VERIFY_FILE, (req, res) => res.type('text/plain').send(process.env.TIKTOK_VERIFY_TEXT));
}

auth.install(app, { secureCookies: ONLINE }); // must come before static files and routes
app.use(express.static(path.join(__dirname, 'public')));

// ---------------- OAuth ----------------
const pending = new Map();
const redirectUri = (p) => `${BASE_URL}/auth/${p}/callback`;

app.get('/auth/:provider', (req, res) => {
  const p = providers[req.params.provider];
  if (!p) return res.status(404).send('Unknown provider');
  if (!p.configured()) return res.redirect('/?error=' + encodeURIComponent(`Add the ${req.params.provider} keys to your .env file first`));
  const s = crypto.randomBytes(16).toString('hex');
  pending.set(s, { provider: req.params.provider, at: Date.now(), userId: req.user.id });
  res.redirect(p.authUrl(s, redirectUri(req.params.provider)));
});

app.get('/auth/:provider/callback', async (req, res) => {
  const name = req.params.provider;
  const p = providers[name];
  const st = pending.get(req.query.state);
  pending.delete(req.query.state);
  try {
    if (!p) throw new Error('Unknown provider');
    if (req.query.error) throw new Error(req.query.error_description || req.query.error);
    if (!st || st.provider !== name || Date.now() - st.at > 15 * 60_000) throw new Error('Login session expired — try again');
    if (st.userId !== req.user.id) throw new Error('Signed-in user changed during login. Try again.');
    await p.handleCallback(req.query.code, redirectUri(name), req.user.id);
    res.redirect('/?connected=' + name);
  } catch (e) {
    console.error(`[auth ${name}]`, e);
    res.redirect('/?error=' + encodeURIComponent(e.message));
  }
});

// ---------------- API ----------------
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
    brandLogos: brandLogos(),
    user: users.publicUser(req.user),
    connections: publicConnections(req.user.id),
    ready: Object.fromEntries(Object.keys(channels).map((c) => [c, channelReady(c, req.user.id)])),
  });
});

app.post('/api/meta/page', (req, res) => {
  const m = userConn(req.user.id).meta;
  if (!m || !m.pages.some((p) => p.id === req.body.pageId)) return res.status(400).json({ error: 'Unknown page' });
  m.selectedPageId = req.body.pageId;
  save();
  res.json({ ok: true });
});

app.delete('/api/connections/:provider', (req, res) => {
  delete userConn(req.user.id)[req.params.provider];
  save();
  res.json({ ok: true });
});

const ownPost = (req) => state.posts.find((p) => p.id === req.params.id && p.userId === req.user.id);

function createPost({ userId, scheduledAt = null, title = '', description = '', options = {}, video, thumbnail = null, channels: targets, source = null }) {
  const post = {
    id: crypto.randomUUID(),
    userId,
    createdAt: new Date().toISOString(),
    scheduledAt,
    status: scheduledAt ? 'scheduled' : 'queued',
    title, description, options, video, thumbnail, source,
    channels: targets,
    results: Object.fromEntries(targets.map((c) => [c, { status: 'pending' }])),
  };
  state.posts.unshift(post);
  save();
  return post;
}

const fileInfo = (f) => f && { path: f.path, name: f.originalname, mime: f.mimetype, size: f.size };

function removeFiles(post) {
  for (const f of [post.video, post.thumbnail]) if (f) fs.rm(f.path, { force: true }, () => {});
}

app.post('/api/posts', upload.fields([{ name: 'video', maxCount: 1 }, { name: 'thumbnail', maxCount: 1 }]), async (req, res) => {
  const video = req.files?.video?.[0];
  const thumb = req.files?.thumbnail?.[0];
  const cleanup = () => [video, thumb].forEach((f) => f && fs.rm(f.path, { force: true }, () => {}));

  let targets;
  try { targets = JSON.parse(req.body.channels || '[]'); } catch { targets = []; }
  targets = targets.filter((c) => channels[c]);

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

  const post = createPost({
    userId: req.user.id,
    scheduledAt,
    title: (req.body.title || '').trim(),
    description: (req.body.description || '').trim(),
    options: {
      youtubePrivacy: req.body.youtubePrivacy || 'public',
      tiktokPrivacy: req.body.tiktokPrivacy || 'PUBLIC_TO_EVERYONE',
    },
    video: videoInfo,
    thumbnail: fileInfo(thumb),
    channels: targets,
  });
  if (!scheduledAt) runPost(post);
  res.json({ ok: true, id: post.id, skippedDuplicates: duplicates });
});

app.get('/api/posts', (req, res) => {
  res.json(state.posts.filter((p) => p.userId === req.user.id).map(({ video, thumbnail, ...p }) => ({
    ...p,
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

app.post('/api/posts/:id/now', (req, res) => {
  const post = ownPost(req);
  if (!post || post.status !== 'scheduled') return res.status(400).json({ error: 'Only scheduled posts can be sent now' });
  runPost(post);
  res.json({ ok: true });
});

app.delete('/api/posts/:id', (req, res) => {
  const i = state.posts.findIndex((p) => p.id === req.params.id && p.userId === req.user.id);
  if (i === -1) return res.status(404).json({ error: 'Not found' });
  const post = state.posts[i];
  if (running.has(post.id)) return res.status(400).json({ error: 'Still posting — wait for it to finish' });
  removeFiles(post);
  state.posts.splice(i, 1);
  save();
  res.json({ ok: true });
});

// ---------------- Account & users ----------------
const adminOnly = (req, res, next) => (req.user?.admin ? next() : res.status(403).json({ error: 'Only the admin can do this' }));

app.post('/api/account/password', (req, res) => {
  if (!users.checkPassword(req.body.current, req.user.pass)) return res.status(400).json({ error: 'Current password is wrong' });
  try { users.setPassword(req.user, req.body.next); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/api/users', adminOnly, (req, res) => res.json(state.users.map(users.publicUser)));

app.post('/api/users', adminOnly, (req, res) => {
  try { res.json(users.publicUser(users.createUser(req.body.username, req.body.password))); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/users/:id/password', adminOnly, (req, res) => {
  const u = users.byId(req.params.id);
  if (!u) return res.status(404).json({ error: 'Not found' });
  try { users.setPassword(u, req.body.password); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.delete('/api/users/:id', adminOnly, (req, res) => {
  const u = users.byId(req.params.id);
  if (!u) return res.status(404).json({ error: 'Not found' });
  if (u.id === req.user.id) return res.status(400).json({ error: "You can't remove your own account" });
  if (state.posts.some((p) => p.userId === u.id && running.has(p.id))) return res.status(400).json({ error: 'They have a post uploading right now. Try again shortly.' });
  for (const p of state.posts.filter((p) => p.userId === u.id)) removeFiles(p);
  state.posts = state.posts.filter((p) => p.userId !== u.id);
  delete state.connections[u.id];
  state.workflows = (state.workflows || []).filter((w) => w.userId !== u.id);
  ledger.forgetUser(u.id);
  state.users = state.users.filter((x) => x.id !== u.id);
  save();
  res.json({ ok: true });
});

// ---------------- Videos (where each video has been posted) ----------------
app.get('/api/videos', (req, res) => res.json({ videos: ledger.videosFor(req.user.id), scan: scanner.statusFor(req.user.id) }));

app.post('/api/videos/scan', (req, res) => {
  scanner.scan(req.user.id); // runs in the background; the page polls /api/videos
  res.json({ ok: true });
});

const PLATFORM_IDS = ['youtube', 'facebook', 'instagram', 'tiktok'];
app.post('/api/videos/mark', (req, res) => {
  const { key, channel, at, url } = req.body || {};
  if (!PLATFORM_IDS.includes(channel)) return res.status(400).json({ error: 'Unknown platform' });
  if (url && !/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'The link must start with http:// or https://' });
  try { ledger.markManual(req.user.id, key, channel, { at, url }); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/videos/unmark', (req, res) => {
  const { key, channel } = req.body || {};
  if (!PLATFORM_IDS.includes(channel)) return res.status(400).json({ error: 'Unknown platform' });
  ledger.unmark(req.user.id, key, channel);
  res.json({ ok: true });
});

// ---------------- Workflows ----------------
const ownWorkflow = (req) => (state.workflows || []).find((w) => w.id === req.params.id && w.userId === req.user.id);

app.get('/api/workflows', (req, res) => {
  res.json((state.workflows || []).filter((w) => w.userId === req.user.id).map(workflows.summary));
});

app.post('/api/workflows', (req, res) => {
  if (!userConn(req.user.id).tiktok) return res.status(400).json({ error: 'Connect TikTok first. Workflows read your TikTok videos.' });
  try { res.json(workflows.summary(workflows.create(req.user.id, req.body))); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.patch('/api/workflows/:id', (req, res) => {
  const wf = ownWorkflow(req);
  if (!wf) return res.status(404).json({ error: 'Not found' });
  if (typeof req.body.enabled === 'boolean') wf.enabled = req.body.enabled;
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
  else if (req.params.action === 'queue') Object.assign(item, { status: 'queued', note: null, detail: null });
  else return res.status(400).json({ error: 'Unknown action' });
  save();
  res.json({ ok: true });
});

// ---------------- Posting engine ----------------
const running = new Set();

async function runPost(post) {
  if (running.has(post.id)) return;
  running.add(post.id);
  post.status = 'posting';
  post.startedAt = new Date().toISOString();
  save();

  await Promise.all(post.channels.map(async (ch) => {
    const r = post.results[ch];
    if (r.status === 'done') return;
    Object.assign(r, { status: 'posting', stage: 'uploading', progress: 0, error: null, detail: null, warning: null, failedAt: null });
    save();
    // Live progress: kept in memory (the posts API reads it directly); saved to disk only on stage changes.
    const report = (stage, progress = null) => {
      const changed = stage !== r.stage;
      r.stage = stage;
      r.progress = progress == null ? null : Math.max(0, Math.min(100, Math.round(progress)));
      if (changed) save();
    };
    try {
      const out = await channels[ch].publish(post, report);
      Object.assign(r, { status: 'done', stage: 'done', progress: 100, url: out.url || null, id: out.id || null, warning: out.warning || null, at: new Date().toISOString() });
      ledger.record(post, ch, r);
    } catch (e) {
      console.error(`[post ${post.id} → ${ch}]`, e);
      const { reason, detail } = explain(e.message);
      Object.assign(r, { status: 'failed', failedStage: r.stage, error: reason, detail, failedAt: new Date().toISOString() });
    }
    save();
  }));

  const results = Object.values(post.results);
  const done = results.filter((r) => r.status === 'done').length;
  post.status = done === results.length ? 'done' : done ? 'partial' : 'failed';
  post.finishedAt = new Date().toISOString();
  // Keep files around if anything failed so you can hit Retry; otherwise free the disk.
  if (post.status === 'done') removeFiles(post);
  running.delete(post.id);
  save();
}

// Anything that was mid-upload when the app closed gets marked as failed (Retry will pick it up).
for (const post of state.posts) {
  if (post.status === 'posting' || post.status === 'queued') {
    for (const r of Object.values(post.results)) {
      if (r.status === 'posting' || r.status === 'pending') Object.assign(r, { status: 'failed', failedStage: r.stage || null, error: explain('Interrupted').reason, detail: 'Interrupted: the app restarted while posting' });
    }
    post.status = Object.values(post.results).some((r) => r.status === 'done') ? 'partial' : 'failed';
  }
}
save();

// Scheduler: check every 20 seconds. Scheduled posts missed while the app was off go out on next start.
setInterval(() => {
  const now = Date.now();
  for (const post of state.posts) {
    if (post.status === 'scheduled' && new Date(post.scheduledAt).getTime() <= now) runPost(post);
  }
}, 20_000);

ledger.backfillHistory();
workflows.init({ createPost, runPost, channelReady, uploadDir: UPLOAD_DIR });

// With a password set, accept outside connections (needed on a host); otherwise stay local-only.
const HOST = auth.enabled() ? '0.0.0.0' : '127.0.0.1';
app.listen(PORT, HOST, () => {
  console.log(`\n  Crosspost is running → ${BASE_URL}${auth.enabled() ? ' (password protected)' : ''}\n`);
});
