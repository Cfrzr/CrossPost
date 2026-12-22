# Crosspost

A personal, self-hosted multi-poster. Upload one video and its thumbnail, write one caption, and publish to **YouTube, Facebook, Instagram (Reels) and TikTok** now or on a schedule.

Runs on your own computer at `http://localhost:3000`. Your keys and logins never leave your machine.

---

## 1. Run it (5 minutes)

1. Install **Node.js 20 or newer** → https://nodejs.org (LTS).
2. Unzip this folder, open a terminal in it, and run:
   ```bash
   npm install
   cp .env.example .env      # Windows: copy .env.example .env
   npm start
   ```
3. Open **http://localhost:3000**.

Each channel shows **Needs setup** until you add its keys to `.env` (step 2 below). Restart with `npm start` after any `.env` change.

---

## 2. Connect each platform (one-time)

Every platform requires you to register a free "developer app" that you own. This is what gives Crosspost permission to post for you. It takes about 10–20 minutes per platform. Set up the ones you need now and add the rest later.

### YouTube
1. Go to https://console.cloud.google.com and create a project.
2. **APIs & Services → Library** → enable **YouTube Data API v3**.
3. **OAuth consent screen** → User type **External** → add your Google account as a **Test user**.
4. **Credentials → Create credentials → OAuth client ID**:
   - Type: **Web application**
   - Authorized redirect URI: `http://localhost:3000/auth/youtube/callback`
5. Copy the Client ID and Secret into `.env` (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`).
6. **Recommended:** on the consent screen, click **Publish app** (switch to *In production*). In *Testing* mode, Google logs you out every 7 days. After publishing you'll see a "Google hasn't verified this app" warning at login. Click **Advanced → Continue**; it's your own app.

> ⚠️ **Make your first test upload Unlisted** (Visibility options in the app). YouTube has historically locked API uploads from unaudited projects to Private, and Google's docs are currently inconsistent on whether that still applies. If your test video gets locked, apply through the free **YouTube API Services audit form** (https://support.google.com/youtube/contact/yt_api_form).
> Custom thumbnails need a phone-verified channel: https://youtube.com/verify

### Facebook + Instagram (one login covers both)
**Before you start:** your Instagram account must be a **Business or Creator** account linked to your Facebook Page (Instagram app → Settings → Account type / Linked accounts).

1. Go to https://developers.facebook.com → **My Apps → Create app** → choose type **Business**.
2. Add the **Facebook Login for Business** product.
   - Valid OAuth Redirect URI: `http://localhost:3000/auth/meta/callback`
3. **App settings → Basic** → copy the App ID and App Secret into `.env` (`META_APP_ID`, `META_APP_SECRET`).
4. **Facebook Login for Business → Configurations → Create**:
   - Access token type: **User access token**
   - Permissions: `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`, `instagram_basic`, `instagram_content_publish`, `business_management`
   - Copy the **Configuration ID** into `META_CONFIG_ID`.
5. **App settings → Basic:** add your privacy policy URL, then switch the app from **Development** to **Live**. In Development mode, Meta only shows what you post to people with a role on the app, so your followers wouldn't see it. For your own accounts you don't submit the app for review.
6. Click **Connect** in Crosspost and select your Page and Instagram account. If you manage several Pages, choose the posting Page from the dropdown.

### TikTok
1. Go to https://developers.tiktok.com → **Manage apps → Connect an app**.
2. Add the **Login Kit** and **Content Posting API** products. Turn on **Direct Post**.
3. Scopes: `user.info.basic`, `video.publish`, `video.list` (workflows and the scan need the last one).
4. Redirect URI: `http://localhost:3000/auth/tiktok/callback`.
   *If TikTok requires an https address,* run a free tunnel such as `ngrok http 3000`. Set `BASE_URL` in `.env` to the https URL it gives you, and use `https://<that-url>/auth/<platform>/callback` for **all** platforms' redirect URIs.
5. Copy the Client Key and Secret into `.env` (`TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET`).
6. While testing, use the app's **Sandbox** and add your TikTok account as a target user.

> ⚠️ **TikTok public posting needs approval.** Until TikTok audits your app, posts are forced to **Only me** and your TikTok account must be set to **Private** when posting. Once your posts work in private, submit the app for review in the TikTok portal (they want a short demo video of the app). After approval, Public posting works with no code changes.

---

## 3. Using it

- **Video:** drag it in (MP4 recommended; vertical 9:16 suits Reels, TikTok and Shorts).
- **Thumbnail (optional):** used by YouTube and Facebook. The Instagram and TikTok APIs don't accept uploaded cover images, so those use a frame from the video.
- **Title:** used by YouTube and Facebook. **Caption** goes to every channel (2,200-character limit on IG and TikTok).
- **Schedule:** toggle it on and pick a time. The app must be **running** at that time. If your computer was off, the post goes out the next time you start the app.
- **Posts list:** shows live status per channel, with links to the published posts. If one channel fails, **Retry failed** re-sends only that channel.

### Comments
The **Comments** tab reads comments from YouTube, Facebook and Instagram and sends your replies. Click **Allow** there once per platform. TikTok's app login has no comment permissions.
- **YouTube:** asks for `youtube.force-ssl`. Add that scope to the consent screen (Google Cloud > Google Auth Platform > Data Access).
- **Facebook and Instagram:** add `pages_read_user_content`, `pages_manage_engagement` and `instagram_manage_comments` to the Meta app. If you use `META_CONFIG_ID`, tick them in that login configuration too. Then click **Allow**.

### Workflows (automatic cross-posting from TikTok)
1. Connect TikTok with the `video.list` scope, plus the channels to post to.
2. **Videos → Scan my channels**, then answer any possible matches. This stops videos you already posted by hand from going out twice.
3. **Workflows → New workflow:** choose new videos, past videos or both. Past videos go out oldest first, up to your daily limit.

Crosspost checks TikTok every 5 minutes. A failed download is tried again after 15 minutes and after an hour. If 3 fail in a row, downloads pause for an hour.

### Calendar and queue
The Workflows tab shows your week. Drag a scheduled post to another day, or click it to change its time.

Under **Queue times**, add the times you like to post. **Add to queue** on the Post tab takes the next open one. A workflow set to **queue times** fills open ones with past videos; those show as "Planned", which is an estimate.

### Performance
Views, likes, comments and shares for the newest 500 videos per channel, updated every 6 hours. Views gained per day are counted from the first update on.

Facebook only gives view counts to apps with extra permissions. To get them: add `read_insights`, `pages_manage_engagement` and `instagram_manage_insights` to your Meta app, set `META_INSIGHTS=1`, then disconnect and reconnect Facebook. If your app uses a `META_CONFIG_ID`, add the permissions to that configuration instead.

### Admin panel
The admin account has an **Admin** page: who can sign in, their channels, recent results and problems.

**Impersonate** shows Crosspost as that person sees it. It starts view-only; **Allow changes** lets you post, retry and edit workflows for real on their channels. Only they can change their password or connect channels. It ends after an hour, and their Account page shows when it happened.

### Files and storage
Uploaded videos are kept in `data/uploads/` until every channel succeeds, then deleted automatically. Videos from failed posts are kept 14 days for Retry. Uploads are limited to 1 GB (change it with `MAX_UPLOAD_MB`). Your logins are stored in `data/db.json`, with copies from the last 7 days in `data/backups/`. The Performance numbers are in `data/stats/`. `data/session-secret` signs the login cookies. Keep all of these private.

## Running it online (Railway)
**Attach a volume first:** right-click the service → **Attach volume** → mount path `/data`. Railway replaces the app's own disk on every deploy, so without a volume all accounts, logins and posts are lost each time. Crosspost finds the volume by itself. `https://your-domain/health` shows the live version and whether storage is permanent.

Set these variables on the host: `APP_PASSWORD` (required: the app won't start online without it), `BASE_URL=https://your-domain`, plus your platform keys. Update every platform's redirect URI to `https://your-domain/auth/<youtube|meta|tiktok>/callback`. For the full walkthrough, see the "Put it online" section of the install guide.

## Limits worth knowing
| | Notes |
|---|---|
| YouTube | ~100 uploads/day default quota. Videos under 3 minutes in vertical format become Shorts automatically. |
| Facebook | Page video upload, 1 GB max with this method |
| Instagram | Posted as a Reel (also shared to feed). About 100 API posts per 24h. |
| TikTok | ~15 posts/day per account. Private-only until the app is audited. |

## Troubleshooting
- **"Sign-in expired"**: click Disconnect, then Connect.
- **Instagram tile says "No IG linked"**: the selected Facebook Page has no Business/Creator Instagram account attached. Link it in Meta Business Suite, then reconnect.
- **"Too many wrong tries"**: sign-in is locked for 15 minutes on that connection. Restarting the app clears it.
- **"May already be posted"**: the platform's reply got lost. Crosspost checks every 5 minutes; you can also answer it yourself.
- **"Refusing to start: db.json is damaged"**: there was no usable backup. Nothing was overwritten; repair the file or move it away.
- Errors appear under each post in the list, with the platform's own message.

## Tests
`npm test` runs the real app against simulated platforms (nothing is sent anywhere). Needs Node 22 or newer.
