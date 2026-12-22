// Queue times ("weekdays at 6 PM"), the slots they make, and what the calendar shows.
//
//   state.queue[userId] = { tz, times: [{ id, days: [0-6, Sunday first], time: "18:00" }], changedAt, used: [slot, …] }
//
// A slot is one moment, written as an ISO time. Posts you add to the queue take the next open slot. Workflows set
// to "queue times" fill a slot with a past video when its time comes and nothing else is scheduled there.
const crypto = require('crypto');
const { state, save } = require('./db');

const DAY = 24 * 60 * 60_000;
const AHEAD_DAYS = 90;
const GRACE_MS = 3 * 60 * 60_000; // how late a workflow may still fill a slot (downloads that need another try, a restart)
const reserved = new Set();       // `${userId}|${slot}` while a workflow is preparing a video for it

const mine = (userId) => state.queue?.[userId] || { tz: 'UTC', times: [], used: [] };

function validTz(tz) {
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; }
}

// The wall-clock date and time in `tz` at a moment, as a "UTC" timestamp that can be compared and subtracted.
function wall(tz, ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })
    .formatToParts(ms).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
}
// The moment when clocks in `tz` show `local`. Checked twice, because the offset can change on that very day.
function moment(tz, local) {
  let ms = local - (wall(tz, local) - local);
  ms = local - (wall(tz, ms) - Math.floor(ms / 60_000) * 60_000);
  return ms;
}

function slots(userId, from, to) {
  const { tz, times } = mine(userId);
  if (!times.length) return [];
  const out = new Set();
  const first = Math.floor(wall(tz, from) / DAY) * DAY - DAY;
  for (let day = first; day <= to + 2 * DAY; day += DAY) {
    const weekday = new Date(day).getUTCDay();
    for (const t of times) {
      if (!t.days.includes(weekday)) continue;
      const [h, m] = t.time.split(':').map(Number);
      const ms = moment(tz, day + (h * 60 + m) * 60_000);
      if (ms >= from && ms <= to) out.add(new Date(ms).toISOString());
    }
  }
  return [...out].sort();
}

const taken = (userId, slot) => reserved.has(`${userId}|${slot}`) || (mine(userId).used || []).includes(slot)
  || state.posts.some((p) => p.userId === userId && p.scheduledAt === slot);

const open = (userId, from, to) => slots(userId, from, to).filter((s) => !taken(userId, s));
const next = (userId) => open(userId, Date.now() + 60_000, Date.now() + AHEAD_DAYS * DAY)[0] || null;

function setTimes(userId, { tz, times }) {
  if (!validTz(tz) || !Array.isArray(times) || times.length > 50) throw new Error("Those queue times weren't valid");
  const seen = new Set();
  const clean = times.map((t) => {
    const days = [...new Set(Array.isArray(t?.days) ? t.days : [])].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort();
    if (!days.length) throw new Error('Pick at least one day');
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t.time)) throw new Error('Pick a time');
    return { id: crypto.randomUUID(), days, time: t.time };
  }).filter((t) => { const k = t.days + t.time; return !seen.has(k) && seen.add(k); }).sort((a, b) => a.time.localeCompare(b.time));
  (state.queue ||= {})[userId] = { tz, times: clean, changedAt: new Date().toISOString(), used: mine(userId).used || [] };
  save();
}

// ---- For workflows ----
// Takes the slot that's due now, if any. `since` stops a workflow from filling slots from before it was set to use them.
function takeDue(userId, since) {
  const now = Date.now();
  const from = Math.max(now - GRACE_MS, Date.parse(since) || 0, Date.parse(mine(userId).changedAt) || 0);
  const slot = open(userId, from, now)[0];
  if (slot) reserved.add(`${userId}|${slot}`);
  return slot || null;
}
const release = (userId, slot) => reserved.delete(`${userId}|${slot}`);
function use(userId, slot) {
  const q = mine(userId);
  q.used = [...(q.used || []).filter((s) => Date.now() - Date.parse(s) < 2 * DAY), slot];
}

const forgetUser = (userId) => { if (state.queue) delete state.queue[userId]; };

module.exports = { mine, slots, open, next, setTimes, takeDue, release, use, forgetUser };
