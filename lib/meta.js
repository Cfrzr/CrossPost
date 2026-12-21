// One Meta (Facebook) login covers both your Facebook Page and the
// Instagram professional account linked to it.
const fs = require('fs');
const { save, userConn } = require('./db');
const { json, form, sleep } = require('./http');

const V = () => process.env.META_GRAPH_VERSION || 'v25.0';
const G = () => `https://graph.facebook.com/${V()}`;

const SCOPES = [
  'pages_show_list',
  'pages_read_engagement',
  'pages_manage_posts',
  'instagram_basic',
  'instagram_content_publish',
  'business_management',
];

const configured = () => !!(process.env.META_APP_ID && process.env.META_APP_SECRET);

function authUrl(stateParam, redirectUri) {
  // Business-type apps using "Facebook Login for Business" log in with a configuration ID instead of scopes.
  const cfg = process.env.META_CONFIG_ID;
  return `https://www.facebook.com/${V()}/dialog/oauth?` + form({
    client_id: process.env.META_APP_ID,
    redirect_uri: redirectUri,
    state: stateParam,
    ...(cfg ? { config_id: cfg } : { scope: SCOPES.join(',') }),
    response_type: 'code',
  });
}

async function handleCallback(code, redirectUri, userId) {
  const short = await json('Facebook', await fetch(`${G()}/oauth/access_token?` + form({
    client_id: process.env.META_APP_ID,
    client_secret: process.env.META_APP_SECRET,
    redirect_uri: redirectUri,
    code,
  })));
  // Long-lived user token -> Page tokens that don't expire
  const long = await json('Facebook', await fetch(`${G()}/oauth/access_token?` + form({
    grant_type: 'fb_exchange_token',
    client_id: process.env.META_APP_ID,
    client_secret: process.env.META_APP_SECRET,
    fb_exchange_token: short.access_token,
  })));
  const pages = await json('Facebook', await fetch(`${G()}/me/accounts?` + form({
    fields: 'id,name,access_token,instagram_business_account{id,username}',
    limit: 100,
    access_token: long.access_token,
  })));
  const list = (pages.data || []).map((p) => ({
    id: p.id,
    name: p.name,
    access_token: p.access_token,
    ig: p.instagram_business_account
      ? { id: p.instagram_business_account.id, username: p.instagram_business_account.username }
      : null,
  }));
  if (!list.length) throw new Error('No Facebook Pages found. Make sure you picked your Page during login.');
  const conn = userConn(userId);
  const previous = conn.meta?.selectedPageId;
  conn.meta = {
    pages: list,
    selectedPageId: list.find((p) => p.id === previous)?.id || (list.find((p) => p.ig) || list[0]).id,
  };
  save();
}

function selectedPage(userId) {
  const m = userConn(userId).meta;
  if (!m) throw new Error('Facebook/Instagram is not connected');
  return m.pages.find((p) => p.id === m.selectedPageId) || m.pages[0];
}

// ---------- Facebook Page video ----------
async function publishFacebook(post, report = () => {}, commit = () => {}) {
  report('uploading');
  const page = selectedPage(post.userId);
  const body = new FormData();
  body.append('access_token', page.access_token);
  body.append('description', post.description);
  if (post.title) body.append('title', post.title);
  body.append('source', new Blob([await fs.promises.readFile(post.video.path)], { type: post.video.mime }), post.video.name);
  if (post.thumbnail) {
    body.append('thumb', new Blob([await fs.promises.readFile(post.thumbnail.path)], { type: post.thumbnail.mime }), post.thumbnail.name);
  }
  commit({ pageId: page.id }); // this one request uploads and publishes
  const out = await json('Facebook', await fetch(`https://graph-video.facebook.com/${V()}/${page.id}/videos`, { method: 'POST', body }));
  report('publishing');
  return { id: out.id, url: `https://www.facebook.com/${page.id}/videos/${out.id}` };
}

// Did a Facebook upload whose reply was lost go through? Look for it among the Page's newest videos.
async function verifyFacebook(post, { at, ref }) {
  const page = userConn(post.userId).meta?.pages.find((p) => p.id === ref.pageId);
  const wanted = (post.description || post.title || '').trim();
  if (!page || !wanted) return { state: 'unknown' }; // nothing to recognise it by
  const list = await json('Facebook', await fetch(`${G()}/${page.id}/videos?` + form({
    fields: 'id,title,description,created_time', limit: 25, access_token: page.access_token,
  })));
  const sent = Date.parse(at);
  const hit = (list.data || []).find((v) => {
    const t = Date.parse(v.created_time);
    return t >= sent - 5 * 60_000 && t <= sent + 60 * 60_000 && [v.description, v.title].some((s) => (s || '').trim() === wanted);
  });
  if (hit) return { state: 'posted', id: hit.id, url: `https://www.facebook.com/${page.id}/videos/${hit.id}` };
  return { state: Date.now() - sent > 10 * 60_000 ? 'absent' : 'unknown' };
}

// ---------- Instagram Reel ----------
async function publishInstagram(post, report = () => {}, commit = () => {}) {
  const page = selectedPage(post.userId);
  if (!page.ig) throw new Error(`The Facebook Page "${page.name}" has no linked Instagram professional account`);
  const token = page.access_token;
  const igId = page.ig.id;

  // 1. Create a Reel container with a resumable upload session
  const container = await json('Instagram', await fetch(`${G()}/${igId}/media`, {
    method: 'POST',
    body: form({
      media_type: 'REELS',
      upload_type: 'resumable',
      caption: post.description.slice(0, 2200),
      share_to_feed: 'true',
      access_token: token,
    }),
  }));

  // 2. Upload the video bytes
  report('uploading');
  const video = await fs.promises.readFile(post.video.path);
  await json('Instagram', await fetch(`https://rupload.facebook.com/ig-api-upload/${V()}/${container.id}`, {
    method: 'POST',
    headers: { Authorization: `OAuth ${token}`, offset: '0', file_size: String(video.length) },
    body: video,
  }));

  // 3. Wait for Instagram to finish processing (up to ~10 min)
  report('processing');
  for (let i = 0; i < 120; i++) {
    await sleep(5000);
    const s = await json('Instagram', await fetch(`${G()}/${container.id}?` + form({ fields: 'status_code,status', access_token: token })));
    if (s.status_code === 'FINISHED') break;
    if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new Error(`Instagram: processing failed — ${s.status || s.status_code}`);
    if (i === 119) throw new Error('Instagram: timed out waiting for the video to process');
  }

  // 4. Publish
  report('publishing');
  commit({ containerId: container.id, pageId: page.id });
  let pub;
  try {
    pub = await json('Instagram', await fetch(`${G()}/${igId}/media_publish`, {
      method: 'POST',
      body: form({ creation_id: container.id, access_token: token }),
    }));
  } catch (e) {
    e.checkAnyway = true; // Instagram can report an error for a Reel that did publish
    throw e;
  }
  let url = null;
  try {
    const m = await json('Instagram', await fetch(`${G()}/${pub.id}?` + form({ fields: 'permalink', access_token: token })));
    url = m.permalink;
  } catch { /* link is nice-to-have */ }

  const warning = post.thumbnail ? 'Instagram API only accepts cover images from a public URL, so your thumbnail was skipped (IG uses a frame from the video).' : null;
  return { id: pub.id, url, warning };
}

// Did a Reel whose reply was lost go out? Its container knows.
async function verifyInstagram(post, { ref }) {
  const page = userConn(post.userId).meta?.pages.find((p) => p.id === ref.pageId);
  if (!page) return { state: 'unknown' };
  const s = await json('Instagram', await fetch(`${G()}/${ref.containerId}?` + form({ fields: 'status_code', access_token: page.access_token })));
  if (s.status_code === 'PUBLISHED') return { state: 'posted' };
  return { state: ['FINISHED', 'ERROR', 'EXPIRED'].includes(s.status_code) ? 'absent' : 'unknown' };
}

// Follow Graph API paging until done (or `max` items).
async function graphAll(platform, url, max = 2000) {
  const out = [];
  let next = url;
  while (next && out.length < max) {
    const page = await json(platform, await fetch(next));
    out.push(...(page.data || []));
    next = page.paging?.next || null;
  }
  return out;
}

// Past Page videos and reels. Used by "Scan my channels".
async function listFacebookVideos(userId) {
  const page = selectedPage(userId);
  const q = form({ fields: 'id,title,description,created_time,permalink_url', limit: 100, access_token: page.access_token });
  const [videos, reels] = await Promise.all([
    graphAll('Facebook', `${G()}/${page.id}/videos?${q}`),
    graphAll('Facebook', `${G()}/${page.id}/video_reels?${q}`).catch(() => []),
  ]);
  const seen = new Set();
  return [...videos, ...reels].filter((v) => !seen.has(v.id) && seen.add(v.id)).map((v) => ({
    platform: 'facebook', id: v.id, title: v.title || '', caption: [v.title, v.description].filter(Boolean).join('\n'), at: v.created_time,
    url: v.permalink_url ? (v.permalink_url.startsWith('http') ? v.permalink_url : 'https://www.facebook.com' + v.permalink_url) : `https://www.facebook.com/${page.id}/videos/${v.id}`,
  }));
}

// Past Instagram Reels / videos. Used by "Scan my channels".
async function listInstagramVideos(userId) {
  const page = selectedPage(userId);
  if (!page.ig) return [];
  const q = form({ fields: 'id,caption,timestamp,permalink,media_type,media_product_type', limit: 100, access_token: page.access_token });
  const media = await graphAll('Instagram', `${G()}/${page.ig.id}/media?${q}`);
  return media.filter((m) => m.media_type === 'VIDEO' || m.media_product_type === 'REELS').map((m) => ({
    platform: 'instagram', id: m.id, title: '', caption: m.caption || '', at: m.timestamp, url: m.permalink,
  }));
}

module.exports = {
  listFacebookVideos, listInstagramVideos,
  configured, authUrl, handleCallback, selectedPage,
  facebook: { publish: publishFacebook, verify: verifyFacebook },
  instagram: { publish: publishInstagram, verify: verifyInstagram },
};
