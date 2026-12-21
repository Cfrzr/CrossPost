// Turns raw platform errors into a plain-language reason + what to do.
// The raw message is kept separately as `detail` so nothing is lost.

const RULES = [
  [/scope_not_authorized|video\.list/i, 'Crosspost can\'t see your TikTok videos yet. Add the video.list scope in the TikTok portal, then Disconnect and Connect TikTok.'],
  [/yt-dlp: could not download the downloader/i, 'Crosspost couldn\'t install its TikTok downloader. It will try again on the next check.'],
  [/yt-dlp:.*(private|login|log in|cookies|403|10231|unavailable|not available)/i, 'TikTok wouldn\'t release this video. It may be private or TikTok is blocking the server. If it keeps happening, add TikTok cookies (see the guide).'],
  [/yt-dlp:/i, 'Couldn\'t download this video from TikTok (TikTok may have changed something). Retry later; the downloader updates itself.'],
  [/unaudited_client|private account/i, 'TikTok only allows private posts until your app is approved. Set your TikTok account to Private and choose "Only me".'],
  [/spam_risk_too_many_posts|too many posts/i, 'TikTok daily post limit reached for this account. Try again tomorrow.'],
  [/spam_risk_user_banned|banned/i, 'TikTok has blocked this account from posting through apps.'],
  [/sign-in expired|invalid_grant|access token|OAuthException.*(190|expired)|code.?190/i, 'Your login to this platform expired. Click Disconnect, then Connect.'],
  [/quotaExceeded|quota/i, "YouTube's daily upload limit for your app was reached. It resets at midnight Pacific time."],
  [/uploadLimitExceeded/i, 'YouTube says this channel has hit its own upload limit for now.'],
  [/youtubeSignupRequired/i, 'This Google account has no YouTube channel yet. Create one on youtube.com first.'],
  [/thumbnail/i, 'The video posted, but the thumbnail was rejected (YouTube needs a phone-verified channel for custom thumbnails).'],
  [/\(#10\)|\(#200\)|permission|not authorized|insufficient/i, "Crosspost doesn't have permission for this. Reconnect and tick every permission box."],
  [/no linked Instagram|no Instagram/i, 'The selected Facebook Page has no Instagram Business/Creator account linked to it.'],
  [/processing failed|status_code.*ERROR|2207026|video.*(format|codec|aspect|duration)/i, "The platform couldn't process this video. Use an MP4 (H.264, AAC audio), 9:16, 3 seconds to 15 minutes."],
  [/timed out|still processing/i, 'The platform is still processing the video. Check the app in a few minutes; it may appear on its own.'],
  [/file.*too large|413|exceeds/i, 'The video file is too large for this platform.'],
  [/fetch failed|ENOTFOUND|ECONNRESET|ETIMEDOUT|socket/i, "Couldn't reach the platform (network problem). Click Retry."],
  [/Interrupted/i, 'Crosspost restarted while this was posting. Click Retry.'],
  [/not connected/i, 'This channel was disconnected. Connect it again, then Retry.'],
];

function explain(message) {
  const raw = String(message || 'Unknown error');
  for (const [re, reason] of RULES) if (re.test(raw)) return { reason, detail: raw };
  return { reason: 'The platform rejected the post. See the details below.', detail: raw };
}

module.exports = { explain };
