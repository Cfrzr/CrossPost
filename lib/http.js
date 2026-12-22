// Small fetch helpers shared by the platform modules.
const crypto = require('crypto');
const fs = require('fs');

async function readBody(res) {
  const text = await res.text();
  try { return JSON.parse(text); } catch { return text; }
}

async function apiError(platform, res) {
  const body = await readBody(res);
  let msg =
    body?.error?.message ||
    body?.error_description ||
    (typeof body?.error === 'string' ? body.error : null) ||
    (typeof body === 'string' ? body.slice(0, 300) : JSON.stringify(body).slice(0, 300));
  // The platform's own error code, so lib/explain.js can tell similar-sounding errors apart.
  const e = body?.error;
  const code = e?.errors?.[0]?.reason || (e?.error_subcode ? `${e.code}/${e.error_subcode}` : e?.code !== res.status && e?.code) || '';
  return Object.assign(new Error(`${platform}: ${msg}${code ? ` [${code}]` : ''} (HTTP ${res.status})`), { status: res.status });
}

async function json(platform, res) {
  if (!res.ok) throw await apiError(platform, res);
  return readBody(res);
}

function form(obj) {
  return new URLSearchParams(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One piece of a file (end not included), for platforms that take a video in pieces.
async function filePart(file, start, end) {
  const handle = await fs.promises.open(file.path);
  try {
    const buf = Buffer.allocUnsafe(end - start);
    let got = 0;
    while (got < buf.length) {
      const { bytesRead } = await handle.read(buf, got, buf.length - got, start + got);
      if (!bytesRead) throw new Error('The video file is incomplete. Upload it again.');
      got += bytesRead;
    }
    return buf;
  } finally { await handle.close(); }
}

// Fetch options for sending files whole without loading them: read from disk only as fast as the network takes
// them. (A Blob or FormData body would read ahead and fill the memory.) `parts` are strings and { path } files.
function streamed(parts) {
  const length = parts.reduce((n, p) => n + (typeof p === 'string' ? Buffer.byteLength(p) : fileSize(p)), 0);
  const body = ReadableStream.from((async function* () {
    for (const p of parts) {
      if (typeof p === 'string') yield Buffer.from(p);
      else yield* fs.createReadStream(p.path, { highWaterMark: 256 * 1024 });
    }
  })());
  // Without `redirect: 'error'` and `window: null`, Node's fetch keeps a second copy of everything it sends, in
  // case it has to follow a redirect. These uploads never redirect. test/9-memory.test.js guards this.
  return { body, duplex: 'half', redirect: 'error', window: null, headers: { 'Content-Length': String(length) } };
}

// The same for a form: fields are [name, text] or [name, file].
function streamedForm(fields) {
  const boundary = 'crosspost-' + crypto.randomUUID();
  const parts = [];
  for (const [name, value] of fields) {
    if (value === undefined || value === null) continue;
    const isFile = typeof value === 'object';
    const filename = isFile ? `; filename="${String(value.name || 'file').replace(/[\r\n"\\]/g, '_')}"\r\nContent-Type: ${value.mime}` : '';
    parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"${filename}\r\n\r\n`, isFile ? value : String(value), '\r\n');
  }
  parts.push(`--${boundary}--\r\n`);
  const out = streamed(parts);
  out.headers['Content-Type'] = 'multipart/form-data; boundary=' + boundary;
  return out;
}
const fileSize = (file) => fs.statSync(file.path).size;

// Cut text to a platform's limit; returns [text, note or null].
function fit(text, max, platform) {
  if (text.length <= max) return [text, null];
  return [text.slice(0, max), `The caption was cut to ${platform}'s limit of ${max.toLocaleString('en-CA')} characters.`];
}

// A count from a platform: a number, or null when it isn't given.
const count = (v) => (v === undefined || v === null || v === '' || isNaN(v) ? null : Number(v));

module.exports = { count, filePart, streamed, streamedForm, fileSize, fit, apiError, json, form, sleep, readBody };
