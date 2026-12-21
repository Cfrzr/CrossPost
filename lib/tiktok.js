const fs = require('fs');
const { save, userConn } = require('./db');
const { json, form, sleep, readBody } = require('./http');

const API = 'https://open.tiktokapis.com/v2';
const configured = () => !!(process.env.TIKTOK_CLIENT_KEY && process.env.TIKTOK_CLIENT_SECRET);

function authUrl(stateParam, redirectUri) {
  return 'https://www.tiktok.com/v2/auth/authorize/?' + form({
    client_key: process.env.TIKTOK_CLIENT_KEY,
    // video.list lets workflows find your TikTok posts (official Display API).
    scope: process.env.TIKTOK_SCOPES || 'user.info.basic,video.publish,video.list',
    response_type: 'code',
    redirect_uri: redirectUri,
    state: stateParam,
  });
}

async function tokenRequest(params) {
  const tok = await json('TikTok', await fetch(`${API}/oauth/token/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form({ client_key: process.env.TIKTOK_CLIENT_KEY, client_secret: process.env.TIKTOK_CLIENT_SECRET, ...params }),
  }));
  if (tok.error && tok.error !== 'ok') throw new Error(`TikTok: ${tok.error_description || tok.error}`);
  return tok;
}

async function handleCallback(code, redirectUri, userId) {
  const tok = await tokenRequest({ code, grant_type: 'authorization_code', redirect_uri: redirectUri });
  let account = 'TikTok account';
  try {
    const u = await json('TikTok', await fetch(`${API}/user/info/?fields=open_id,display_name`, {
      headers: { Authorization: `Bearer ${tok.access_token}` },
    }));
    account = u.data?.user?.display_name || account;
  } catch { /* name is cosmetic */ }
  userConn(userId).tiktok = {
    access_token: tok.access_token,
    refresh_token: tok.refresh_token,
    expires_at: Date.now() + tok.expires_in * 1000,
    open_id: tok.open_id,
    account,
  };
  save();
}

async function accessToken(userId) {
  const c = userConn(userId).tiktok;
  if (!c) throw new Error('TikTok is not connected');
  if (Date.now() < c.expires_at - 60_000) return c.access_token;
  let tok;
  try {
    tok = await tokenRequest({ grant_type: 'refresh_token', refresh_token: c.refresh_token });
  } catch {
    throw new Error('TikTok sign-in expired — disconnect and reconnect TikTok');
  }
  Object.assign(c, {
    access_token: tok.access_token,
    refresh_token: tok.refresh_token || c.refresh_token,
    expires_at: Date.now() + tok.expires_in * 1000,
  });
  save();
  return c.access_token;
}

async function call(path, token, body) {
  const res = await fetch(`${API}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify(body || {}),
  });
  const out = await readBody(res);
  if (!res.ok || (out?.error?.code && out.error.code !== 'ok')) {
    const code = out?.error?.code;
    let msg = out?.error?.message || `HTTP ${res.status}`;
    if (code === 'unaudited_client_can_only_post_to_private_accounts') {
      msg = 'Your TikTok app is not audited yet, so your TikTok account must be set to Private and the post visibility must be "Only me".';
    }
    throw new Error(`TikTok: ${msg}${code ? ` (${code})` : ''}`);
  }
  return out.data;
}

async function publish(post, report = () => {}) {
  const token = await accessToken(post.userId);

  // Which visibility options does this account allow right now?
  const creator = await call('/post/publish/creator_info/query/', token);
  const allowed = creator.privacy_level_options || ['SELF_ONLY'];
  const wanted = post.options.tiktokPrivacy || 'PUBLIC_TO_EVERYONE';
  const privacy = allowed.includes(wanted) ? wanted : (allowed.includes('SELF_ONLY') ? 'SELF_ONLY' : allowed[0]);

  const video = await fs.promises.readFile(post.video.path);
  const size = video.length;
  // TikTok rules: one chunk if <= 64MB, otherwise 5–64MB chunks (last one absorbs the remainder)
  const chunkSize = size <= 64 * 1024 * 1024 ? size : 10 * 1024 * 1024;
  const chunkCount = Math.max(1, Math.floor(size / chunkSize));

  const caption = [post.title, post.description].filter(Boolean).join('\n\n').slice(0, 2200);
  const init = await call('/post/publish/video/init/', token, {
    post_info: {
      title: caption,
      privacy_level: privacy,
      disable_comment: false,
      disable_duet: false,
      disable_stitch: false,
    },
    source_info: { source: 'FILE_UPLOAD', video_size: size, chunk_size: chunkSize, total_chunk_count: chunkCount },
  });

  for (let i = 0; i < chunkCount; i++) {
    const start = i * chunkSize;
    const end = i === chunkCount - 1 ? size - 1 : start + chunkSize - 1;
    const res = await fetch(init.upload_url, {
      method: 'PUT',
      headers: { 'Content-Type': post.video.mime, 'Content-Range': `bytes ${start}-${end}/${size}` },
      body: video.subarray(start, end + 1),
    });
    if (!res.ok) throw new Error(`TikTok: chunk ${i + 1}/${chunkCount} upload failed (HTTP ${res.status})`);
    report('uploading', ((end + 1) / size) * 100);
  }

  // Wait for TikTok to process and publish (up to ~10 min)
  report('processing');
  for (let i = 0; i < 120; i++) {
    await sleep(5000);
    const s = await call('/post/publish/status/fetch/', token, { publish_id: init.publish_id });
    if (s.status === 'PUBLISH_COMPLETE') break;
    if (s.status === 'FAILED') throw new Error(`TikTok: publishing failed — ${s.fail_reason || 'unknown reason'}`);
    if (i === 119) throw new Error('TikTok: still processing after 10 minutes — check the TikTok app');
  }

  const notes = [];
  if (privacy !== wanted) notes.push(`Posted as ${privacy.replace(/_/g, ' ').toLowerCase()} (TikTok didn't allow ${wanted.replace(/_/g, ' ').toLowerCase()} for this account/app).`);
  if (post.thumbnail) notes.push('TikTok API does not accept custom thumbnail images, so the thumbnail was skipped.');
  return { id: init.publish_id, url: null, warning: notes.join(' ') || null };
}

// One page (up to 20) of the user's public TikTok videos, newest first. Official Display API.
async function listVideos(userId, cursor) {
  const token = await accessToken(userId);
  const fields = 'id,create_time,title,video_description,share_url,duration,cover_image_url';
  return call(`/video/list/?fields=${fields}`, token, cursor ? { max_count: 20, cursor } : { max_count: 20 });
}

// Every public TikTok video (all pages). Used by "Scan my channels".
async function listAllVideos(userId, max = 2000) {
  const out = [];
  let cursor;
  for (let i = 0; i < 200 && out.length < max; i++) {
    const data = await listVideos(userId, cursor);
    for (const v of data.videos || []) out.push({ platform: 'tiktok', id: v.id, title: v.title || '', caption: v.video_description || v.title || '',
      at: new Date(v.create_time * 1000).toISOString(), url: v.share_url });
    if (!data.has_more) break;
    cursor = data.cursor;
  }
  return out;
}

module.exports = { configured, authUrl, handleCallback, publish, listVideos, listAllVideos };
