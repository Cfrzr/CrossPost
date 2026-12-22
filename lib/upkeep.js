// Once a day: keep what was read from the platforms fresh, and let go of what we may no longer keep.
// YouTube's rules: stored data is refreshed or deleted within 30 days, and access is checked again every 30 days.
const { state, userConn, pruneOldCopies } = require('./db');
const scanner = require('./scan');
const erase = require('./erase');

const DAY = 24 * 60 * 60_000;
const LIMIT = 25 * DAY;

async function run() {
  pruneOldCopies();
  for (const u of [...state.users]) {
    for (const p of ['youtube', 'tiktok']) {
      const since = Date.parse(userConn(u.id)[p]?.refusedSince);
      if (Date.now() - since > LIMIT) await erase.disconnect(u.id, p); // access was taken away at the platform
    }
    const last = state.scanStatus?.[u.id];
    if (last && !last.running && Object.keys(userConn(u.id)).length && Date.now() - (Date.parse(last.finishedAt) || 0) > LIMIT) await scanner.scan(u.id);
  }
}

function start() {
  const go = () => run().catch((e) => console.error('[upkeep]', e));
  setTimeout(go, 5 * 60_000);
  setInterval(go, DAY);
}

module.exports = { run, start };
