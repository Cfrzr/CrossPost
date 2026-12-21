// Tiny JSON-file store. Fine for a single user.
const fs = require('fs');
const path = require('path');

// On a host like Railway, point DATA_DIR at a persistent volume (e.g. /data).
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'db.json');

function load() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    return { connections: {}, posts: [] };
  }
}

const state = load();

function save() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, FILE);
}

// Connections are stored per user: state.connections[userId] = { youtube, meta, tiktok }
function userConn(userId) {
  if (!userId) throw new Error('No user for this action');
  state.connections ||= {};
  return (state.connections[userId] ||= {});
}

module.exports = { state, save, DATA_DIR, userConn };
