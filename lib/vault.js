// Encrypts channel logins and two-step secrets before they're written to disk (AES-256-GCM).
//
// The key is ENCRYPTION_KEY if set (best: it's then kept apart from the data), otherwise a random one in
// `data-key` next to the data. Both are tried when reading, so ENCRYPTION_KEY can be added later.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function keys(dir, create) {
  const out = [];
  if (process.env.ENCRYPTION_KEY) out.push(crypto.createHash('sha256').update('crosspost-vault:' + process.env.ENCRYPTION_KEY).digest());
  const file = path.join(dir, 'data-key');
  let own = null;
  try { own = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (create && own?.length !== 32 && !out.length) {
    own = crypto.randomBytes(32);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, own.toString('hex'), { mode: 0o600 });
  }
  if (own?.length === 32) out.push(own);
  return out;
}

function lock(dir, value) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', keys(dir, true)[0], iv);
  const body = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), body.toString('base64')].join('.');
}

// Returns the value, or null when no key we have can open it.
function unlock(dir, text) {
  const [v, iv, tag, body] = String(text).split('.');
  if (v !== 'v1' || !body) return null;
  for (const key of keys(dir)) {
    try {
      const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
      d.setAuthTag(Buffer.from(tag, 'base64'));
      return JSON.parse(Buffer.concat([d.update(Buffer.from(body, 'base64')), d.final()]).toString('utf8'));
    } catch { /* try the next key */ }
  }
  return null;
}

module.exports = { lock, unlock };
