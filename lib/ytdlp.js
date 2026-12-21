// Downloads TikTok videos (without the watermark) using yt-dlp, an open-source downloader.
// NOTE: TikTok's official API does not provide video files outside the EEA/UK, so this step
// is unofficial. It can break when TikTok changes its site; yt-dlp updates itself every 3 days.
const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./db');

const BIN_DIR = path.join(DATA_DIR, 'bin');
const BIN = path.join(BIN_DIR, 'yt-dlp');
const RELEASE = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux';
const UPDATE_EVERY_MS = 3 * 24 * 60 * 60 * 1000;

function run(bin, args, timeout = 10 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const tail = String(stderr || err.message).trim().split('\n').filter(Boolean).slice(-2).join(' ');
        return reject(new Error('yt-dlp: ' + tail));
      }
      resolve(String(stdout));
    });
  });
}

let ready = null;
function ensureBinary() {
  if (process.env.YTDLP_PATH) return Promise.resolve(process.env.YTDLP_PATH);
  if (ready) return ready;
  ready = (async () => {
    fs.mkdirSync(BIN_DIR, { recursive: true });
    if (!fs.existsSync(BIN)) {
      const res = await fetch(RELEASE);
      if (!res.ok) throw new Error(`yt-dlp: could not download the downloader (HTTP ${res.status})`);
      fs.writeFileSync(BIN, Buffer.from(await res.arrayBuffer()));
      fs.chmodSync(BIN, 0o755);
    } else if (Date.now() - fs.statSync(BIN).mtimeMs > UPDATE_EVERY_MS) {
      await run(BIN, ['-U'], 2 * 60 * 1000).catch(() => {});
      const now = new Date();
      fs.utimesSync(BIN, now, now);
    }
    return BIN;
  })();
  ready.catch(() => { ready = null; });
  return ready;
}

// Returns the path of the downloaded .mp4 inside outDir.
async function downloadTikTok(url, outDir) {
  const bin = await ensureBinary();
  const id = crypto.randomUUID();
  const args = [
    '--no-playlist', '--no-progress', '--no-warnings', '--no-part',
    '-f', 'b[format_note!*=watermark]/b',   // prefer the clean (no watermark) version
    '-o', path.join(outDir, id + '.%(ext)s'),
    '--print', 'after_move:filepath',
  ];
  // Optional: TikTok cookies (Netscape format) if TikTok starts blocking the server.
  let cookieFile = null;
  if (process.env.TIKTOK_COOKIES) {
    cookieFile = path.join(BIN_DIR, 'tiktok-cookies.txt');
    fs.writeFileSync(cookieFile, process.env.TIKTOK_COOKIES.replace(/\\n/g, '\n'));
    args.push('--cookies', cookieFile);
  }
  args.push(url);
  const out = await run(bin, args);
  const file = out.trim().split('\n').pop();
  if (!file || !fs.existsSync(file)) throw new Error('yt-dlp: download finished but no file was saved');
  return file;
}

module.exports = { downloadTikTok, ensureBinary };
