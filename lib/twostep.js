// Two-step sign-in: codes from an authenticator app (RFC 6238), and one-time recovery codes.
//   state.totp[userId] = { secret, last, recovery: [sha256, …] }   (encrypted on disk, see lib/vault.js)
const crypto = require('crypto');
const qr = require('qrcode-generator');
const { TOTP, Secret } = require('otpauth');
const { state, save } = require('./db');

const STEP = 30_000;
const setups = new Map(); // userId → { secret, at } until the first code is confirmed

const totp = (secret, label) => new TOTP({ issuer: 'Crosspost', label, algorithm: 'SHA1', digits: 6, period: 30, secret: Secret.fromBase32(secret) });
const stepNow = () => Math.floor(Date.now() / STEP);
const codeAt = (secret, step) => totp(secret).generate({ timestamp: step * STEP });
// The time step a code belongs to (one step either side is allowed for slow clocks), or null.
function stepOf(secret, code) {
  const off = /^\d{6}$/.test(code) ? totp(secret).validate({ token: code, window: 1 }) : null;
  return off === null ? null : stepNow() + off;
}

const digits = (v) => String(v || '').replace(/[\s-]/g, '');
const hash = (code) => crypto.createHash('sha256').update(digits(code).toLowerCase()).digest('hex');
const isOn = (userId) => !!state.totp?.[userId];

function begin(user) {
  const secret = new Secret({ size: 20 }).base32;
  setups.set(user.id, { secret, at: Date.now() });
  const uri = totp(secret, user.username).toString();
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

module.exports = { isOn, begin, confirm, check, off, recoveryLeft, _codeAt: codeAt, _stepNow: stepNow };
