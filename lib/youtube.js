const fs = require('fs');
const { save, userConn } = require('./db');
const { json, form, apiError } = require('./http');

const SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
];

const configured = () => !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);

function authUrl(stateParam, redirectUri) {
  return 'https://accounts.google.com/o/oauth2/v2/auth?' + form({
    client_id: process.env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPES.join(' '),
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
  const ch = await json('YouTube', await fetch(
    'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true',
    { headers: { Authorization: `Bearer ${tok.access_token}` } }
  ));
  const channel = ch.items?.[0];
  userConn(userId).youtube = {
    access_token: tok.access_token,
    refresh_token: tok.refresh_token,
    expires_at: Date.now() + tok.expires_in * 1000,
    account: channel ? channel.snippet.title : 'YouTube channel',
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
  if (!res.ok) throw new Error('YouTube sign-in expired — disconnect and reconnect YouTube');
  const tok = await res.json();
  c.access_token = tok.access_token;
  c.expires_at = Date.now() + tok.expires_in * 1000;
  save();
  return c.access_token;
}

async function publish(post, report = () => {}) {
  const token = await accessToken(post.userId);
  const video = await fs.promises.readFile(post.video.path);

  const title = (post.title || post.description.split('\n')[0] || 'Untitled').slice(0, 100);
  const metadata = {
    snippet: { title, description: post.description.slice(0, 5000), categoryId: '22' },
    status: {
      privacyStatus: post.options.youtubePrivacy || 'public',
      selfDeclaredMadeForKids: false,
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
        'X-Upload-Content-Length': String(video.length),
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
  for (let start = 0; start < video.length; start += CHUNK) {
    const end = Math.min(start + CHUNK, video.length) - 1;
    const res = await fetch(uploadUrl, {
      method: 'PUT',
      redirect: 'manual', // YouTube answers 308 "Resume Incomplete" between chunks
      headers: { 'Content-Type': post.video.mime, 'Content-Range': `bytes ${start}-${end}/${video.length}` },
      body: video.subarray(start, end + 1),
    });
    if (res.status === 308) { report('uploading', ((end + 1) / video.length) * 100); continue; }
    uploaded = await json('YouTube', res);
  }
  if (!uploaded?.id) throw new Error('YouTube: upload finished without a video ID');

  // 3. Custom thumbnail (needs a phone-verified channel; failure is non-fatal)
  report('publishing');
  let warning = null;
  if (post.thumbnail) {
    const img = await fs.promises.readFile(post.thumbnail.path);
    const t = await fetch(
      `https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${uploaded.id}`,
      { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': post.thumbnail.mime }, body: img }
    );
    if (!t.ok) warning = 'Video posted, but thumbnail was rejected: ' + (await apiError('YouTube', t)).message;
  }

  return { id: uploaded.id, url: `https://youtu.be/${uploaded.id}`, warning };
}

module.exports = { configured, authUrl, handleCallback, publish };
