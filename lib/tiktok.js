const { save, userConn } = require('./db');
const { count, json, form, sleep, readBody, filePart, fileSize, fit } = require('./http');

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

async function revoke(c, userId) {
  const token = await accessToken(userId).catch(() => c.access_token);
  const res = await fetch(`${API}/oauth/revoke/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form({ client_key: process.env.TIKTOK_CLIENT_KEY, client_secret: process.env.TIKTOK_CLIENT_SECRET, token }),
  });
  const body = await res.json().catch(() => ({}));
  return res.ok && (!body.error || body.error === 'ok');
}

async function accessToken(userId) {
  const c = userConn(userId).tiktok;
  if (!c) throw new Error('TikTok is not connected');
  if (Date.now() < c.expires_at - 60_000) return c.access_token;
  let tok;
  try {
    tok = await tokenRequest({ grant_type: 'refresh_token', refresh_token: c.refresh_token });
  } catch (e) {
    if (/invalid_grant|refresh.?token/i.test(e.message) && !c.refusedSince) { c.refusedSince = new Date().toISOString(); save(); } // see lib/upkeep.js
    throw new Error('TikTok sign-in expired — disconnect and reconnect TikTok');
  }
  delete c.refusedSince;
  Object.assign(c, {
    access_token: tok.access_token,
    refresh_token: tok.refresh_token || c.refresh_token,
    expires_at: Date.now() + tok.expires_in * 1000,
  });
  save();
  return c.access_token;
}

function parseBigIds(text) {
  try { return JSON.parse(text.replace(/([[:,]\s*)(\d{16,})(?=\s*[,\]}])/g, '$1"$2"')); } catch { return text; }
}

async function call(path, token, body, { bigIds = false } = {}) {
  const res = await fetch(`${API}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify(body || {}),
  });
  // Video ids are longer than JavaScript numbers can hold exactly, so read them as text.
  const out = bigIds ? parseBigIds(await res.text()) : await readBody(res);
  if (!res.ok || (out?.error?.code && out.error.code !== 'ok')) {
    const code = out?.error?.code;
    let msg = out?.error?.message || `HTTP ${res.status}`;
    if (code === 'unaudited_client_can_only_post_to_private_accounts') {
      msg = 'Your TikTok app is not audited yet, so your TikTok account must be set to Private and the post visibility must be "Only me".';
    }
    throw new Error(`TikTok: ${msg}${code ? ` (${code}${code === 'scope_not_authorized' ? (path.startsWith('/video/') ? ': video.list' : ': video.publish') : ''})` : ''}`);
  }
  return out.data;
}

async function publish(post, report = () => {}, commit = () => {}) {
  const token = await accessToken(post.userId);

  // Which visibility options does this account allow right now?
  const creator = await call('/post/publish/creator_info/query/', token);
  const allowed = creator.privacy_level_options || ['SELF_ONLY'];
  const wanted = post.options.tiktokPrivacy || 'PUBLIC_TO_EVERYONE';
  const privacy = allowed.includes(wanted) ? wanted : (allowed.includes('SELF_ONLY') ? 'SELF_ONLY' : allowed[0]);

  const size = fileSize(post.video);
  // TikTok rules: one chunk if <= 64MB, otherwise 5–64MB chunks (last one absorbs the remainder)
  const chunkSize = size <= 64 * 1024 * 1024 ? size : 10 * 1024 * 1024;
  const chunkCount = Math.max(1, Math.floor(size / chunkSize));

  const [caption, cut] = fit([post.title, post.description].filter(Boolean).join('\n\n'), 2200, 'TikTok');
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
    if (i === chunkCount - 1) commit({ publishId: init.publish_id }); // TikTok publishes by itself once it has the whole file
    const res = await fetch(init.upload_url, {
      method: 'PUT',
      headers: { 'Content-Type': post.video.mime, 'Content-Range': `bytes ${start}-${end}/${size}` },
      body: await filePart(post.video, start, end + 1),
    });
    if (!res.ok) throw Object.assign(new Error(`TikTok: chunk ${i + 1}/${chunkCount} upload failed (HTTP ${res.status})`), { status: res.status });
    report('uploading', ((end + 1) / size) * 100);
  }

  // Wait for TikTok to process and publish (up to ~10 min)
  report('processing');
  let videoId = null;
  for (let i = 0; i < 120; i++) {
    await sleep(5000);
    let s = {};
    try { s = await publishStatus(token, init.publish_id); } catch { /* a failed check says nothing about the post: ask again */ }
    if (s.status === 'PUBLISH_COMPLETE') { videoId = s.videoId; break; }
    if (s.status === 'FAILED') throw Object.assign(new Error(`TikTok: publishing failed — ${s.fail_reason || 'unknown reason'}`), { definitive: true });
    if (i === 119) throw new Error('TikTok: still processing after 10 minutes — check the TikTok app');
  }

  const notes = cut ? [cut] : [];
  if (privacy !== wanted) notes.push(`Posted as ${privacy.replace(/_/g, ' ').toLowerCase()} (TikTok didn't allow ${wanted.replace(/_/g, ' ').toLowerCase()} for this account/app).`);
  if (post.thumbnail) notes.push('TikTok API does not accept custom thumbnail images, so the thumbnail was skipped.');
  return { id: init.publish_id, videoId, url: null, warning: notes.join(' ') || null };
}

// `videoId` is the real TikTok id. TikTok only fills it in once a public post clears moderation.
async function publishStatus(token, publishId) {
  const s = await call('/post/publish/status/fetch/', token, { publish_id: publishId }, { bigIds: true });
  return { ...s, videoId: s.publicaly_available_post_id?.[0] ? String(s.publicaly_available_post_id[0]) : null }; // (TikTok's spelling)
}

// Did a post whose reply was lost (or that took too long) go out?
async function verify(post, { at, ref }) {
  const s = await publishStatus(await accessToken(post.userId), ref.publishId);
  if (s.status === 'PUBLISH_COMPLETE') return { state: 'posted', id: ref.publishId, videoId: s.videoId };
  if (s.status === 'FAILED') return { state: 'absent', sure: true };
  // Still waiting for bytes a day later: the file never fully arrived.
  return { state: s.status === 'PROCESSING_UPLOAD' && Date.now() - Date.parse(at) > 24 * 60 * 60_000 ? 'absent' : 'unknown' };
}

// One page (up to 20) of the user's public TikTok videos, newest first. Official Display API.
async function listVideos(userId, cursor, extra = '') {
  const token = await accessToken(userId);
  const fields = 'id,create_time,title,video_description,share_url,duration,cover_image_url' + extra;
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

// The newest public videos with their numbers. Used by the Performance tab.
async function stats(userId, max = 500) {
  const out = [];
  let cursor;
  while (out.length < max) {
    const data = await listVideos(userId, cursor, ',view_count,like_count,comment_count,share_count');
    for (const v of data.videos || []) out.push({ id: v.id, title: v.title || '', caption: v.video_description || '', at: new Date(v.create_time * 1000).toISOString(), url: v.share_url,
      views: count(v.view_count), likes: count(v.like_count), comments: count(v.comment_count), shares: count(v.share_count) });
    if (!data.has_more || !data.videos?.length) break;
    cursor = data.cursor;
  }
  return out;
}

module.exports = { revoke, stats, configured, authUrl, handleCallback, publish, verify, listVideos, listAllVideos };
