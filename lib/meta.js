// One Meta (Facebook) login covers both your Facebook Page and the
// Instagram professional account linked to it.
const { save, userConn } = require('./db');
const { count, json, form, sleep, streamed, streamedForm, fileSize, fit } = require('./http');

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

// Only asked for when META_INSIGHTS=1, because Meta refuses the whole login if the app doesn't have them added.
const INSIGHT_SCOPES = ['read_insights', 'pages_manage_engagement', 'instagram_manage_insights'];
// Reading comments and replying to them. Asked for when someone turns on comments. With a login configuration
// (META_CONFIG_ID), they have to be ticked in that configuration instead.
const COMMENT_SCOPES = ['pages_read_user_content', 'pages_manage_engagement', 'instagram_manage_comments'];
const scopes = (comments) => [...new Set([...SCOPES, ...(process.env.META_INSIGHTS === '1' ? INSIGHT_SCOPES : []), ...(comments ? COMMENT_SCOPES : [])])];

const configured = () => !!(process.env.META_APP_ID && process.env.META_APP_SECRET);

function authUrl(stateParam, redirectUri, { comments = false } = {}) {
  // Business-type apps using "Facebook Login for Business" log in with a configuration ID instead of scopes.
  const cfg = process.env.META_CONFIG_ID;
  return `https://www.facebook.com/${V()}/dialog/oauth?` + form({
    client_id: process.env.META_APP_ID,
    redirect_uri: redirectUri,
    state: stateParam,
    ...(cfg ? { config_id: cfg } : { scope: scopes(comments).join(',') }),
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
  const allowed = await fetch(`${G()}/me/permissions?` + form({ access_token: long.access_token })).then((r) => r.json()).catch(() => ({}));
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
    user_token: long.access_token, // only used to take Crosspost off the Facebook account when you disconnect
    granted: (allowed.data || []).filter((p) => p.status === 'granted').map((p) => p.permission),
    pages: list,
    selectedPageId: list.find((p) => p.id === previous)?.id || (list.find((p) => p.ig) || list[0]).id,
  };
  save();
}

async function revoke(m) {
  if (!m.user_token) return false;
  const res = await fetch(`${G()}/me/permissions?` + form({ access_token: m.user_token }), { method: 'DELETE' });
  return res.ok;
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
  const form = streamedForm([
    ['access_token', page.access_token],
    ['description', post.description],
    ['title', post.title || null],
    ['thumb', post.thumbnail],
    ['source', post.video],
  ]);
  commit({ pageId: page.id }); // this one request uploads and publishes
  const out = await json('Facebook', await fetch(`https://graph-video.facebook.com/${V()}/${page.id}/videos`, { method: 'POST', ...form }));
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

  const [caption, cut] = fit(post.description, 2200, 'Instagram');

  // 1. Create a Reel container with a resumable upload session
  const container = await json('Instagram', await fetch(`${G()}/${igId}/media`, {
    method: 'POST',
    body: form({
      media_type: 'REELS',
      upload_type: 'resumable',
      caption,
      share_to_feed: 'true',
      access_token: token,
    }),
  }));

  // 2. Upload the video bytes
  report('uploading');
  const video = streamed([post.video]);
  await json('Instagram', await fetch(`https://rupload.facebook.com/ig-api-upload/${V()}/${container.id}`, {
    ...video,
    method: 'POST',
    headers: { ...video.headers, Authorization: `OAuth ${token}`, offset: '0', file_size: String(fileSize(post.video)) },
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

  const thumb = post.thumbnail ? 'Instagram API only accepts cover images from a public URL, so your thumbnail was skipped (IG uses a frame from the video).' : null;
  return { id: pub.id, url, warning: [cut, thumb].filter(Boolean).join(' ') || null };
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

// ---- Numbers for the Performance tab ----
// What Meta gives depends on the app's permissions, so ask for the most first and settle for less.
async function best(tries, hasViews) {
  let result = null, error = null;
  for (const attempt of tries) {
    try {
      const list = await attempt();
      if (!list.length || list.some(hasViews)) return list;
      result ||= list;
    } catch (e) {
      if (e.status !== 400 && e.status !== 403) throw e; // not about permissions: a real problem
      error ||= e;
    }
  }
  if (result) return result;
  throw error;
}

async function facebookStats(userId, max = 500) {
  const page = selectedPage(userId);
  const read = (extra) => async () => {
    const q = form({ fields: 'id,title,description,created_time,permalink_url' + extra, limit: 25, access_token: page.access_token });
    const videos = await graphAll('Facebook', `${G()}/${page.id}/videos?${q}`, max);
    const reels = await graphAll('Facebook', `${G()}/${page.id}/video_reels?${q}`, max).catch(() => []);
    const seen = new Set();
    return [...videos, ...reels].filter((v) => !seen.has(v.id) && seen.add(v.id));
  };
  const views = (v) => {
    const m = Object.fromEntries((v.video_insights?.data || []).map((i) => [i.name, count(i.values?.[0]?.value)]));
    return m.fb_reels_total_plays ?? m.blue_reels_play_count ?? m.total_video_views ?? null;
  };
  const people = ',likes.limit(0).summary(true),comments.limit(0).summary(true)';
  const list = await best([read(people + ',video_insights{name,values}'), read(people), read('')], (v) => views(v) !== null);
  return list.map((v) => ({
    id: v.id, title: v.title || '', caption: v.description || '', at: v.created_time && new Date(v.created_time).toISOString(),
    url: v.permalink_url ? (v.permalink_url.startsWith('http') ? v.permalink_url : 'https://www.facebook.com' + v.permalink_url) : `https://www.facebook.com/${page.id}/videos/${v.id}`,
    views: views(v), likes: count(v.likes?.summary?.total_count), comments: count(v.comments?.summary?.total_count), shares: null,
  }));
}

async function instagramStats(userId, max = 500) {
  const page = selectedPage(userId);
  const read = (extra) => async () => {
    const q = form({ fields: 'id,caption,timestamp,permalink,media_type,media_product_type,like_count,comments_count' + extra, limit: 50, access_token: page.access_token });
    return (await graphAll('Instagram', `${G()}/${page.ig.id}/media?${q}`, max)).filter((m) => m.media_type === 'VIDEO' || m.media_product_type === 'REELS');
  };
  const views = (m) => count(m.total_views_count ?? m.insights?.data?.find((i) => i.name === 'views')?.values?.[0]?.value);
  const list = await best([read(',total_views_count,shares_count'), read(',insights.metric(views){name,values}'), read('')], (m) => views(m) !== null);
  return list.map((m) => ({ id: m.id, title: '', caption: m.caption || '', at: m.timestamp && new Date(m.timestamp).toISOString(), url: m.permalink,
    views: views(m), likes: count(m.like_count), comments: count(m.comments_count), shares: count(m.shares_count) }));
}

// ---- Comments ----
async function listFacebookComments(userId) {
  const page = selectedPage(userId);
  const who = 'id,message,created_time,from{id,name}';
  const posts = await graphAll('Facebook', `${G()}/${page.id}/posts?` + form({
    fields: `id,message,permalink_url,created_time,comments.limit(50).order(reverse_chronological).filter(toplevel){${who},permalink_url,can_comment,like_count,comments.limit(50){${who}}}`,
    limit: 25, access_token: page.access_token }), 50);
  const one = (c) => ({ id: c.id, author: c.from?.id === page.id ? page.name : c.from?.name || 'Someone on Facebook', text: c.message || '(a picture or sticker)', at: new Date(c.created_time).toISOString(), likes: c.like_count || 0, mine: c.from?.id === page.id });
  return posts.flatMap((p) => (p.comments?.data || []).map((c) => ({ ...one(c), canReply: c.can_comment !== false, url: c.permalink_url || p.permalink_url || null,
    replies: (c.comments?.data || []).map(one), post: { title: (p.message || 'Your post').split('\n')[0].slice(0, 140), url: p.permalink_url || null } })));
}
async function listInstagramComments(userId) {
  const page = selectedPage(userId);
  if (!page.ig) return [];
  const who = 'id,text,timestamp,username,like_count';
  const media = await graphAll('Instagram', `${G()}/${page.ig.id}/media?` + form({
    fields: `id,caption,permalink,timestamp,comments_count,comments.limit(50){${who},replies.limit(50){${who}}}`, limit: 25, access_token: page.access_token }), 50);
  const one = (c) => ({ id: c.id, author: c.username ? '@' + c.username : 'Someone on Instagram', text: c.text || '', at: new Date(c.timestamp).toISOString(), likes: c.like_count || 0, mine: !!c.username && c.username === page.ig.username });
  return media.flatMap((m) => (m.comments?.data || []).map((c) => ({ ...one(c), canReply: true, url: m.permalink || null,
    replies: (c.replies?.data || []).map(one), post: { title: (m.caption || 'Your post').split('\n')[0].slice(0, 140), url: m.permalink || null } })));
}
const send = (platform, edge) => async (userId, id, text) => {
  await json(platform, await fetch(`${G()}/${encodeURIComponent(id)}/${edge}`, { method: 'POST', body: form({ message: text, access_token: selectedPage(userId).access_token }), signal: AbortSignal.timeout(30_000) }));
};

module.exports = { listFacebookComments, listInstagramComments, replyFacebook: send('Facebook', 'comments'), replyInstagram: send('Instagram', 'replies'), revoke,
  facebookStats, instagramStats,
  listFacebookVideos, listInstagramVideos,
  configured, authUrl, handleCallback, selectedPage,
  facebook: { publish: publishFacebook, verify: verifyFacebook },
  instagram: { publish: publishInstagram, verify: verifyInstagram },
};
