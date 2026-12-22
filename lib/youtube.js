const fs = require('fs');
const { save, userConn } = require('./db');
const { count, json, form, apiError, filePart, fileSize, fit } = require('./http');

const SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
];

const configured = () => !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);

// Lets Crosspost read comments and post replies. Only asked for when someone turns on comments.
const COMMENTS_SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';

function authUrl(stateParam, redirectUri, { comments = false } = {}) {
  return 'https://accounts.google.com/o/oauth2/v2/auth?' + form({
    client_id: process.env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: [...SCOPES, ...(comments ? [COMMENTS_SCOPE] : [])].join(' '),
    include_granted_scopes: 'true', // reconnecting later keeps what was allowed before
    access_type: 'offline',
    prompt: 'consent',
    state: stateParam,
  });
}

async function handleCallback(code, redirectUri, userId) {
  const tok = await json('YouTube', await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: form({
      code,
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }),
  }));
  if (tok.scope && !SCOPES.every((s) => tok.scope.split(' ').includes(s))) {
    throw new Error('YouTube: both boxes need to be ticked on Google\'s screen. Connect again and allow both.');
  }
  const ch = await json('YouTube', await fetch(
    'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true',
    { headers: { Authorization: `Bearer ${tok.access_token}` } }
  ));
  const channel = ch.items?.[0];
  if (!channel) throw new Error('That Google account has no YouTube channel. Connect again and pick the account or channel you post from, or create a channel on YouTube first.');
  userConn(userId).youtube = {
    access_token: tok.access_token,
    refresh_token: tok.refresh_token,
    expires_at: Date.now() + tok.expires_in * 1000,
    account: channel.snippet.title,
    scopes: String(tok.scope || '').split(' ').filter(Boolean),
  };
  save();
}

async function accessToken(userId) {
  const c = userConn(userId).youtube;
  if (!c) throw new Error('YouTube is not connected');
  if (Date.now() < c.expires_at - 60_000) return c.access_token;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: form({
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: c.refresh_token,
      grant_type: 'refresh_token',
    }),
  });
  if (!res.ok) {
    const { error } = await res.json().catch(() => ({}));
    if (error === 'invalid_grant' && !c.refusedSince) { c.refusedSince = new Date().toISOString(); save(); } // access was taken away: see lib/upkeep.js
    throw new Error('YouTube sign-in expired — disconnect and reconnect YouTube');
  }
  const tok = await res.json();
  delete c.refusedSince;
  c.access_token = tok.access_token;
  c.expires_at = Date.now() + tok.expires_in * 1000;
  save();
  return c.access_token;
}

// Takes Crosspost off the person's Google account.
async function revoke(c) {
  const res = await fetch('https://oauth2.googleapis.com/revoke', { method: 'POST', body: form({ token: c.refresh_token || c.access_token }) });
  if (res.ok) return true;
  const { error } = await res.json().catch(() => ({}));
  return error === 'invalid_token'; // it had already stopped working
}

const titleFor = (post) => (post.title || post.description.split('\n')[0] || 'Untitled').slice(0, 100);

async function publish(post, report = () => {}, commit = () => {}) {
  const token = await accessToken(post.userId);
  const size = fileSize(post.video);

  const title = titleFor(post);
  const [description, cut] = fit(post.description, 5000, 'YouTube');
  const metadata = {
    snippet: { title, description, categoryId: '22' },
    status: {
      privacyStatus: post.options.youtubePrivacy || 'public',
      selfDeclaredMadeForKids: !!post.options.madeForKids,
    },
  };

  // 1. Start a resumable upload session
  const init = await fetch(
    'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Length': String(size),
        'X-Upload-Content-Type': post.video.mime,
      },
      body: JSON.stringify(metadata),
    }
  );
  if (!init.ok) throw await apiError('YouTube', init);
  const uploadUrl = init.headers.get('location');

  // 2. Send the file in 8 MB chunks so progress can be reported
  const CHUNK = 8 * 1024 * 1024; // must be a multiple of 256 KB
  let uploaded = null;
  for (let start = 0; start < size; start += CHUNK) {
    const end = Math.min(start + CHUNK, size) - 1;
    if (end === size - 1) commit({ uploadUrl, size }); // the last piece creates the video
    const res = await fetch(uploadUrl, {
      method: 'PUT',
      redirect: 'manual', // YouTube answers 308 "Resume Incomplete" between chunks
      headers: { 'Content-Type': post.video.mime, 'Content-Range': `bytes ${start}-${end}/${size}` },
      body: await filePart(post.video, start, end + 1),
    });
    if (res.status === 308) { report('uploading', ((end + 1) / size) * 100); continue; }
    uploaded = await json('YouTube', res);
  }
  if (!uploaded?.id) throw new Error('YouTube: upload finished without a video ID');

  // 3. Custom thumbnail (needs a phone-verified channel; failure is non-fatal)
  report('publishing');
  let warning = null;
  if (post.thumbnail) {
    try {
      const img = await fs.promises.readFile(post.thumbnail.path);
      const t = await fetch(
        `https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${uploaded.id}`,
        { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': post.thumbnail.mime }, body: img }
      );
      if (!t.ok) throw await apiError('YouTube', t);
    } catch (e) { warning = 'Video posted, but thumbnail was rejected: ' + e.message; }
  }

  return { id: uploaded.id, url: `https://youtu.be/${uploaded.id}`, warning: [warning, cut].filter(Boolean).join(' ') || null };
}

// Did an upload whose reply was lost go through? The upload session itself knows.
async function verify(post, { at, ref }) {
  const token = await accessToken(post.userId);
  const res = await fetch(ref.uploadUrl, {
    method: 'PUT', redirect: 'manual',
    headers: { Authorization: `Bearer ${token}`, 'Content-Range': `bytes */${ref.size}` },
  });
  if (res.ok) { const v = await res.json(); return v.id ? { state: 'posted', id: v.id, url: `https://youtu.be/${v.id}` } : { state: 'unknown' }; }
  if (res.status === 308) return { state: 'absent', sure: true }; // YouTube never got the whole file
  if (res.status !== 404) return { state: 'unknown' };
  // The session has expired: look through the newest uploads instead.
  const sent = Date.parse(at);
  const hit = (await listUploads(post.userId, 50)).find((v) => v.title.trim() === titleFor(post).trim() && Math.abs(Date.parse(v.at) - sent) < 60 * 60_000);
  return hit ? { state: 'posted', id: hit.id, url: hit.url } : { state: Date.now() - sent > 10 * 60_000 ? 'absent' : 'unknown' };
}

// All of the channel's uploads (title, description, date, link). Used by "Scan my channels".
async function listUploads(userId, max = 2000) {
  const token = await accessToken(userId);
  const auth = { headers: { Authorization: `Bearer ${token}` } };
  const ch = await json('YouTube', await fetch('https://www.googleapis.com/youtube/v3/channels?part=contentDetails&mine=true', auth));
  const playlist = ch.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  if (!playlist) return [];
  const out = [];
  let pageToken = '';
  do {
    const page = await json('YouTube', await fetch(
      `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet,contentDetails&maxResults=50&playlistId=${playlist}${pageToken ? '&pageToken=' + pageToken : ''}`, auth));
    for (const it of page.items || []) {
      const id = it.contentDetails?.videoId;
      if (!id) continue;
      out.push({ platform: 'youtube', id, title: it.snippet?.title || '', caption: `${it.snippet?.title || ''}\n${it.snippet?.description || ''}`,
        at: it.contentDetails?.videoPublishedAt || it.snippet?.publishedAt, url: `https://youtu.be/${id}` });
    }
    pageToken = page.nextPageToken || '';
  } while (pageToken && out.length < max);
  return out;
}

// The newest uploads with their numbers. Used by the Performance tab.
async function stats(userId, max = 500) {
  const list = (await listUploads(userId, max)).slice(0, max);
  const token = await accessToken(userId);
  const found = new Map();
  for (let i = 0; i < list.length; i += 50) {
    const page = await json('YouTube', await fetch('https://www.googleapis.com/youtube/v3/videos?' + form({ part: 'statistics', maxResults: 50, id: list.slice(i, i + 50).map((v) => v.id).join(',') }),
      { headers: { Authorization: `Bearer ${token}` } }));
    for (const v of page.items || []) found.set(v.id, v.statistics || {});
  }
  return list.filter((v) => found.has(v.id)).map(({ id, title, at, url }) => {
    const s = found.get(id);
    return { id, title, at, url, views: count(s.viewCount), likes: count(s.likeCount), comments: count(s.commentCount), shares: null };
  });
}

// ---- Comments ----
const MAX_THREADS = 200;
async function listComments(userId) {
  const auth = { headers: { Authorization: `Bearer ${await accessToken(userId)}` } };
  const get = async (what, q) => json('YouTube', await fetch(`https://www.googleapis.com/youtube/v3/${what}?` + form(q), auth));
  const me = (await get('channels', { part: 'id', mine: true })).items?.[0]?.id;
  if (!me) return [];
  const one = (c) => ({ id: c.id, author: c.snippet.authorDisplayName || 'Someone', text: c.snippet.textDisplay || '', at: c.snippet.publishedAt, likes: c.snippet.likeCount || 0, mine: c.snippet.authorChannelId?.value === me });
  const threads = [];
  let pageToken;
  do {
    const page = await get('commentThreads', { part: 'snippet,replies', allThreadsRelatedToChannelId: me, order: 'time', maxResults: 100, textFormat: 'plainText', pageToken });
    threads.push(...(page.items || []));
    pageToken = page.nextPageToken;
  } while (pageToken && threads.length < MAX_THREADS);
  // Long threads come with only some of their replies: get the rest, so your own reply isn't missed.
  const short = threads.filter((t) => t.snippet.totalReplyCount > (t.replies?.comments?.length || 0)).slice(0, 25);
  await Promise.all(short.map(async (t) => {
    const all = await get('comments', { part: 'snippet', parentId: t.id, maxResults: 100, textFormat: 'plainText' }).catch(() => null);
    if (all?.items?.length) t.replies = { comments: all.items };
  }));
  const titles = new Map();
  const ids = [...new Set(threads.map((t) => t.snippet.videoId).filter(Boolean))];
  for (let i = 0; i < ids.length; i += 50) for (const v of (await get('videos', { part: 'snippet', id: ids.slice(i, i + 50).join(','), maxResults: 50 })).items || []) titles.set(v.id, v.snippet?.title);
  return threads.map((t) => {
    const video = t.snippet.videoId;
    return { ...one(t.snippet.topLevelComment), id: t.id, canReply: t.snippet.canReply !== false, replies: (t.replies?.comments || []).map(one),
      post: { title: titles.get(video) || 'Your channel', url: video ? `https://www.youtube.com/watch?v=${video}` : null }, url: video ? `https://www.youtube.com/watch?v=${video}&lc=${t.id}` : null };
  });
}
async function replyComment(userId, id, text) {
  await json('YouTube', await fetch('https://www.googleapis.com/youtube/v3/comments?part=snippet', {
    method: 'POST',
    headers: { Authorization: `Bearer ${await accessToken(userId)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ snippet: { parentId: id, textOriginal: text } }),
    signal: AbortSignal.timeout(30_000),
  }));
}

module.exports = { COMMENTS_SCOPE, listComments, replyComment, revoke, stats, configured, authUrl, handleCallback, publish, verify, listUploads };
