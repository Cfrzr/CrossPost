// Runs the real server in this process against simulated platforms: every outgoing request is answered
// here, nothing reaches the internet. Each test FILE gets its own process, data folder and server.
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crosspost-test-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
Object.assign(process.env, { DATA_DIR: dir, PORT: String(20000 + (process.pid % 30000)), BASE_URL: 'http://localhost', APP_PASSWORD: '' });
console.error = () => {}; console.log = () => {};

const BASE = `http://127.0.0.1:${process.env.PORT}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const now = Date.now();
const USER = 'user-1';

const connections = () => ({ [USER]: {
  youtube: { access_token: 'yt', expires_at: 9e15, account: 'Me' },
  tiktok: { access_token: 'tt', expires_at: 9e15, account: 'me' },
  meta: { selectedPageId: 'pg', pages: [{ id: 'pg', name: 'Page', access_token: 'fb', ig: { id: 'ig', username: 'me' } }] },
} });
const seedData = (extra = {}) => ({ users: [{ id: USER, username: 'cameron', admin: true }], connections: connections(), posts: [], ...extra });
const seed = (extra) => fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify(seedData(extra)));

// ---- The simulated platforms ----
const world = {
  live: { youtube: [], facebook: [], instagram: [], tiktok: [] }, // what an audience would see
  tiktokFeed: [],      // what the TikTok video list returns
  fail: {},            // channel → 'lost' (goes live, reply lost) | 'dropped' (never arrives) | 'rejected' (4xx)
  tiktokGivesId: true, // public id available straight away?
  delay: 20,
  errors: {},          // channel → [status, body] sent instead of the upload's normal reply
  stats: {},           // video id → { views, likes, comments, shares }
  metaViews: true,     // does the Meta app have the permissions for view counts?
  downloadFails: 0,    // how many TikTok downloads fail next
};
const json = (body, status = 200, headers) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
let n = 0;
const sessions = new Map();
const lostReply = () => { throw new TypeError('fetch failed'); };

function publish(channel, item) {
  const mode = world.fail[channel];
  if (mode === 'rejected') return 'rejected';
  if (mode === 'dropped') lostReply();
  world.live[channel].push({ ...item, at: new Date().toISOString() });
  if (mode === 'lost') { delete world.fail[channel]; return 'lost'; }
}

const realFetch = global.fetch;
global.fetch = async (url, o = {}) => {
  url = String(url);
  if (url.startsWith(BASE)) return realFetch(url, o);
  await wait(world.delay);
  const { hostname, pathname, searchParams } = new URL(url);
  const q = (k) => (o.body instanceof URLSearchParams ? o.body.get(k) : searchParams.get(k));

  // YouTube
  if (pathname === '/upload/youtube/v3/videos' && world.errors.youtube) return json(world.errors.youtube[1], world.errors.youtube[0]);
  if (pathname === '/upload/youtube/v3/videos') {
    const id = 'yt' + ++n;
    sessions.set(id, { title: JSON.parse(o.body).snippet.title });
    return json({}, 200, { location: 'https://yt.session/' + id });
  }
  if (hostname === 'yt.session') {
    const id = pathname.slice(1), s = sessions.get(id);
    if (o.headers['Content-Range'].startsWith('bytes */')) return s.live ? json({ id }) : json('', 308);
    const r = publish('youtube', { id, title: s.title });
    if (r === 'rejected') return json({ error: { message: 'Bad video' } }, 400);
    s.live = true;
    return r === 'lost' ? lostReply() : json({ id });
  }
  if (pathname === '/youtube/v3/channels') return json({ items: [{ contentDetails: { relatedPlaylists: { uploads: 'UP' } } }] });
  if (pathname === '/youtube/v3/playlistItems') {
    return json({ items: world.live.youtube.map((v) => ({ snippet: { title: v.title, description: v.caption || '' }, contentDetails: { videoId: v.id, videoPublishedAt: v.at } })) });
  }
  if (pathname === '/youtube/v3/videos') return json({ items: q('id').split(',').filter((id) => id).map((id) => { const s = world.stats[id] || {}; return { id, statistics: { viewCount: String(s.views || 0), likeCount: String(s.likes || 0), commentCount: '0' } }; }) });
  // Facebook
  const wants = searchParams.get('fields') || '';
  if (!world.metaViews && /video_insights|total_views_count|insights\.metric/.test(wants)) return json({ error: { message: 'Missing permission', code: 200 } }, 403);
  if (pathname.endsWith('/pg/videos') && o.method === 'POST') {
    const sent = await new Response(o.body, { headers: o.headers }).formData(); // a real parser checks the form
    if (!sent.get('source').size) throw new Error('empty video');
    const id = 'fb' + ++n;
    const r = publish('facebook', { id, title: sent.get('title') || '', caption: sent.get('description') });
    return r === 'rejected' ? json({ error: { message: 'Bad video' } }, 400) : r === 'lost' ? lostReply() : json({ id });
  }
  if (pathname.endsWith('/pg/videos')) return json({ data: world.live.facebook.map((v) => ({ id: v.id, title: v.title, description: v.caption, created_time: v.at, ...(wants.includes('likes') && { likes: { summary: { total_count: world.stats[v.id]?.likes || 0 } } }), ...(wants.includes('video_insights') && { video_insights: { data: [{ name: 'fb_reels_total_plays', values: [{ value: world.stats[v.id]?.views || 0 }] }] } }) })) });
  if (pathname.endsWith('/pg/video_reels')) return json({ data: [] });
  // Instagram
  if (hostname === 'rupload.facebook.com') return json({ success: true });
  if (pathname.endsWith('/ig/media') && o.method === 'POST') { const id = 'box' + ++n; sessions.set(id, { caption: q('caption') }); return json({ id }); }
  if (pathname.endsWith('/ig/media')) return json({ data: world.live.instagram.map((v) => ({ id: v.id, caption: v.caption, timestamp: v.at, media_type: 'VIDEO', like_count: world.stats[v.id]?.likes || 0, comments_count: 0, ...(wants.includes('total_views_count') && { total_views_count: world.stats[v.id]?.views || 0 }) })) });
  if (pathname.endsWith('/ig/media_publish')) {
    if (world.errors.instagram) return json(world.errors.instagram[1], world.errors.instagram[0]);
    const box = sessions.get(q('creation_id'));
    const id = 'ig' + ++n;
    const r = publish('instagram', { id, caption: box.caption });
    if (r === 'rejected') return json({ error: { message: 'Bad video' } }, 400);
    box.live = true;
    return r === 'lost' ? lostReply() : json({ id });
  }
  if (/\/box\d+$/.test(pathname)) return json({ status_code: sessions.get(pathname.split('/').pop()).live ? 'PUBLISHED' : 'FINISHED' });
  if (/\/ig\d+$/.test(pathname)) return json({ permalink: 'https://instagram.com/x' });
  // TikTok
  if (pathname.endsWith('/creator_info/query/')) return json({ data: { privacy_level_options: ['PUBLIC_TO_EVERYONE', 'SELF_ONLY'] } });
  if (pathname.endsWith('/publish/video/init/')) {
    const id = 'pub' + ++n;
    sessions.set(id, { caption: JSON.parse(o.body).post_info.title });
    return json({ data: { publish_id: id, upload_url: 'https://tt.upload/' + id } });
  }
  if (hostname === 'tt.upload') {
    const s = sessions.get(pathname.slice(1));
    s.videoId = '73000000000000' + String(10000 + ++n); // too long for a JavaScript number, like the real ones
    const r = publish('tiktok', { id: s.videoId, caption: s.caption });
    world.tiktokFeed.push(tiktokVideo(s.videoId, s.caption, Date.now()));
    return r === 'lost' ? lostReply() : json('', 201);
  }
  if (pathname.endsWith('/status/fetch/')) {
    const s = sessions.get(JSON.parse(o.body).publish_id);
    return json(`{"data":{"status":"${s.videoId ? 'PUBLISH_COMPLETE' : 'PROCESSING_UPLOAD'}","publicaly_available_post_id":[${world.tiktokGivesId && s.videoId ? s.videoId : ''}]},"error":{"code":"ok"}}`);
  }
  if (pathname.endsWith('/video/list/')) return json({ data: { videos: [...world.tiktokFeed].reverse().map((v) => ({ ...v, ...(wants.includes('view_count') && { view_count: world.stats[v.id]?.views || 0, like_count: world.stats[v.id]?.likes || 0, comment_count: 0, share_count: 1 }) })), has_more: false }, error: { code: 'ok' } });
  throw new Error('Unexpected request in test: ' + url);
};
const tiktokVideo = (id, caption, at) => ({ id: String(id), create_time: Math.floor(at / 1000), video_description: caption, share_url: 'https://tiktok/' + id });
const day = 86400000;

// ---- Start the server and talk to it ----
async function start() {
  const http = require('../lib/http');
  http.sleep = () => wait(5); // platforms are "processed" quickly here
  require('../lib/ytdlp').downloadTikTok = async (url, out) => {
    await wait(20);
    if (world.downloadFails > 0) { world.downloadFails--; throw new Error('yt-dlp: ERROR: Unable to extract webpage video data'); }
    const f = path.join(out, `dl-${++n}.mp4`);
    fs.writeFileSync(f, 're-encoded ' + url); // TikTok re-encodes, so the file never matches the original
    return f;
  };
  require('../server');
  for (let i = 0; i < 100; i++) { try { await realFetch(BASE + '/health'); return; } catch { await wait(20); } }
  throw new Error('server did not start');
}
const api = async (method, url, body) => {
  const r = await realFetch(BASE + url, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const get = async (url) => (await api('GET', url)).body;
async function upload(channels, title, bytes = title) {
  const fd = new FormData();
  fd.append('video', new Blob([bytes], { type: 'video/mp4' }), 'my.mp4');
  fd.append('channels', JSON.stringify(channels));
  fd.append('title', title);
  const r = await realFetch(BASE + '/api/posts', { method: 'POST', body: fd });
  return { status: r.status, body: await r.json() };
}
async function until(check, what = 'condition') {
  for (let i = 0; i < 300; i++) { const v = await check(); if (v) return v; await wait(20); }
  throw new Error('Timed out waiting for ' + what);
}
const idle = () => until(async () => {
  const [posts, wfs] = [await get('/api/posts'), await get('/api/workflows')];
  return posts.every((p) => !['posting', 'queued'].includes(p.status)) && wfs.every((w) => !w.running) && posts;
}, 'everything to finish');
const counts = () => Object.fromEntries(Object.entries(world.live).map(([k, v]) => [k, v.length]));
async function workflow(mode, destinations) { return (await api('POST', '/api/workflows', { mode, destinations })).body; }
async function runWorkflow(id) { await api('POST', `/api/workflows/${id}/run`); await wait(50); return idle(); }
async function scan() { await api('POST', '/api/videos/scan'); return until(async () => { const d = await get('/api/videos'); return !d.scan.running && d; }, 'scan'); }
function reset() { for (const k of Object.keys(world.live)) world.live[k] = []; world.tiktokFeed = []; world.fail = {}; world.errors = {}; world.downloadFails = 0; world.stats = {}; world.metaViews = true; world.tiktokGivesId = true; }

module.exports = { BASE, realFetch, json, dir, USER, world, seed, seedData, connections, start, api, get, upload, until, idle, counts, workflow, runWorkflow, scan, reset, tiktokVideo, wait, now, day };
