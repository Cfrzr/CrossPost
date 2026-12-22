// Two-step sign-in: codes from an authenticator app (RFC 6238), and one-time recovery codes.
//   state.totp[userId] = { secret, last, recovery: [sha256, …] }   (encrypted on disk, see lib/vault.js)
const crypto = require('crypto');
const qr = require('qrcode-generator');
const { state, save } = require('./db');

const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP = 30_000;
const setups = new Map(); // userId → { secret, at } until the first code is confirmed

function base32(buf) {
  let bits = '', out = '';
  for (const b of buf) bits += b.toString(2).padStart(8, '0');
  for (let i = 0; i < bits.length; i += 5) out += A[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
  return out;
}
function bytes(text) {
  let bits = '';
  for (const c of text) bits += A.indexOf(c).toString(2).padStart(5, '0');
  return Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
}
function codeAt(secret, step) {
  const n = Buffer.alloc(8);
  n.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', bytes(secret)).update(n).digest();
  const o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0');
}
// The time step a code belongs to (one step either side is allowed for slow clocks), or null.
function stepOf(secret, code) {
  const now = Math.floor(Date.now() / STEP);
  for (const s of [now, now - 1, now + 1]) if (codeAt(secret, s) === code) return s;
  return null;
}

const digits = (v) => String(v || '').replace(/[\s-]/g, '');
const hash = (code) => crypto.createHash('sha256').update(digits(code).toLowerCase()).digest('hex');
const isOn = (userId) => !!state.totp?.[userId];

function begin(user) {
  const secret = base32(crypto.randomBytes(20));
  setups.set(user.id, { secret, at: Date.now() });
  const uri = `otpauth://totp/Crosspost:${encodeURIComponent(user.username)}?secret=${secret}&issuer=Crosspost`;
  const code = qr(0, 'M');
  code.addData(uri);
  code.make();
  return { secret: secret.match(/.{4}/g).join(' '), uri, qr: code.createSvgTag({ cellSize: 4, margin: 16, scalable: true }) };
}

function confirm(user, code) {
  const s = setups.get(user.id);
  if (!s || Date.now() - s.at > 15 * 60_000) throw new Error('That took too long. Start again.');
  const step = stepOf(s.secret, digits(code));
  if (step === null) throw new Error("That code isn't right. Check that your phone's clock is set automatically.");
  setups.delete(user.id);
  const codes = Array.from({ length: 8 }, () => crypto.randomBytes(5).toString('hex').replace(/(.{5})/, '$1-'));
  (state.totp ||= {})[user.id] = { secret: s.secret, last: step, recovery: codes.map(hash) };
  user.session = (user.session || 0) + 1; // devices that signed in with only a password have to sign in again
  save();
  return codes;
}

// Each code works once, whether it's from the app or a recovery code.
function check(userId, code) {
  const t = state.totp?.[userId];
  if (!t) return false;
  const text = digits(code);
  if (/^\d{6}$/.test(text)) {
    const step = stepOf(t.secret, text);
    if (step === null || step <= t.last) return false;
    t.last = step;
  } else {
    const i = t.recovery.indexOf(hash(text));
    if (i < 0) return false;
    t.recovery.splice(i, 1);
  }
  save();
  return true;
}
function off(userId) { if (state.totp) delete state.totp[userId]; save(); }
const recoveryLeft = (userId) => state.totp?.[userId]?.recovery.length ?? null;

module.exports = { isOn, begin, confirm, check, off, recoveryLeft, _codeAt: codeAt, _stepNow: () => Math.floor(Date.now() / STEP) };
