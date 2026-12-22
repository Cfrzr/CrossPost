// Turns raw platform errors into a plain-language reason + what to do.
// The raw message is kept separately as `detail` so nothing is lost.
//
// Messages look like "YouTube: The user has exceeded… [uploadLimitExceeded] (HTTP 400)": the platform first
// and its own error code in brackets (see lib/http.js). Match on those where possible, most specific first.

const FORMAT = "The platform couldn't process this video. Use an MP4 (H.264, AAC audio), 9:16, 3 seconds to 15 minutes.";
const LOGIN = 'Your login to this platform expired. Click Disconnect, then Connect.';

const RULES = [
  // TikTok downloader
  [/^yt-dlp: could not download the downloader/i, 'Crosspost couldn\'t install its TikTok downloader. It will try again on the next check.'],
  [/^yt-dlp:.*(private|login|log in|cookies|403|10231|unavailable|not available)/i, 'TikTok wouldn\'t release this video. It may be private or TikTok is blocking the server. If it keeps happening, add TikTok cookies (see the guide).'],
  [/^yt-dlp:/i, 'Couldn\'t download this video from TikTok (TikTok may have changed something).'],

  // YouTube
  [/^YouTube:.*\[uploadLimitExceeded\]/i, "This YouTube channel has reached YouTube's own limit on uploads for now. Try again in 24 hours. Verifying the channel at youtube.com/verify can help."],
  [/^YouTube:.*\[(quotaExceeded|dailyLimitExceeded)\]/i, "Your Google app has used up its daily YouTube allowance. It resets at midnight Pacific time."],
  [/^YouTube:.*\[(rateLimitExceeded|userRateLimitExceeded)\]/i, 'YouTube is getting too many requests at once. Wait a few minutes, then Retry.'],
  [/^YouTube:.*\[youtubeSignupRequired\]/i, 'This Google account has no YouTube channel yet. Create one on youtube.com first.'],
  [/^YouTube:.*\[(invalidTitle|invalidDescription)\]/i, 'YouTube didn\'t accept the title or caption. Remove any < or > characters and post it again.'],
  [/^YouTube:.*\[(accessNotConfigured|SERVICE_DISABLED)\]/i, 'The YouTube Data API isn\'t turned on for your Google app. Enable it in Google Cloud, then Retry.'],

  [/^YouTube:.*\[(commentsDisabled|parentCommentNotFound|commentNotFound)\]/i, 'YouTube no longer accepts replies there. The comment may be gone, or comments are turned off for that video.'],

  // Instagram and Facebook (code/subcode)
  [/\[9\/2207042\]/, "Instagram's daily limit on posts made through apps was reached for this account. Try again tomorrow."],
  [/\[\d+\/2207051\]/, 'Instagram held this back as possible spam. Wait a while, or change the caption, then Retry.'],
  [/\[\d+\/2207050\]/, 'Instagram has restricted this account. Open the Instagram app and follow what it asks, then Retry.'],
  [/\[\d+\/2207026\]/, FORMAT],
  [/^(Instagram|Facebook):.*\[(4|17|32|613)(\/\d+)?\]/, 'Meta is getting too many requests from Crosspost. Wait an hour, then Retry.'],
  [/^(Instagram|Facebook):.*\[190(\/\d+)?\]/, LOGIN],
  [/^(Instagram|Facebook):.*\[(10|200)(\/\d+)?\]/, "Crosspost doesn't have permission for this. Reconnect and tick every permission box."],
  [/no linked Instagram|no Instagram/i, 'The selected Facebook Page has no Instagram Business/Creator account linked to it.'],

  // TikTok
  [/^TikTok:.*\(scope_not_authorized: video\.list\)/i, 'Crosspost can\'t see your TikTok videos yet. Add the video.list scope in the TikTok portal, then Disconnect and Connect TikTok.'],
  [/^TikTok:.*\(scope_not_authorized/i, 'Crosspost isn\'t allowed to post to TikTok yet. Add the video.publish scope in the TikTok portal, then Disconnect and Connect TikTok.'],
  [/^TikTok:.*unaudited_client/i, 'TikTok only allows private posts until your app is approved. Set your TikTok account to Private and choose "Only me".'],
  [/^TikTok:.*spam_risk_too_many_posts/i, 'TikTok daily post limit reached for this account. Try again tomorrow.'],
  [/^TikTok:.*spam_risk_user_banned/i, 'TikTok has blocked this account from posting through apps.'],
  [/^TikTok:.*reached_active_user_cap/i, 'Your TikTok app has reached its daily limit of people posting. Try again tomorrow.'],
  [/^TikTok:.*rate_limit_exceeded/i, 'TikTok is getting too many requests at once. Wait a few minutes, then Retry.'],

  // Any platform
  [/sign-in expired|invalid_grant|access.token/i, LOGIN],
  [/processing failed|status_code.*ERROR|video.*(format|codec|aspect|duration)/i, FORMAT],
  [/timed out|still processing/i, 'The platform is still processing the video. Check the app in a few minutes; it may appear on its own.'],
  [/file.*too large|HTTP 413/i, 'The video file is too large for this platform.'],
  [/permission|not authorized|insufficient/i, "Crosspost doesn't have permission for this. Reconnect and tick every permission box."],
  [/fetch failed|ENOTFOUND|ECONNRESET|ETIMEDOUT|socket/i, "Couldn't reach the platform (network problem). Click Retry."],
  [/ENOSPC/i, "Crosspost's storage is full. Remove failed posts you no longer need, or add space in Railway."],
  [/Interrupted/i, 'Crosspost restarted while this was posting. Click Retry.'],
  [/not connected/i, 'This channel was disconnected. Connect it again, then Retry.'],
  [/HTTP 5\d\d/i, 'The platform is having problems right now. Wait a few minutes, then Retry.'],
];

function explain(message) {
  const raw = String(message || 'Unknown error');
  for (const [re, reason] of RULES) if (re.test(raw)) return { reason, detail: raw };
  return { reason: 'The platform rejected the post. See the details below.', detail: raw };
}

module.exports = { explain };
