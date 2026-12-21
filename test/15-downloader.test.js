// Review item 15: the TikTok downloader looks for updates before downloads, not only at startup.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const t = require('./helper');
const { ensureBinary } = require('../lib/ytdlp');
const bin = path.join(t.dir, 'bin', 'yt-dlp'), log = path.join(t.dir, 'updates');
const updates = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').length : 0);
const age = (days) => fs.utimesSync(bin, new Date(t.now - days * t.day), new Date(t.now - days * t.day));

test('installs once, then updates when it is over 3 days old while the app keeps running', async () => {
  let ok = false;
  global.fetch = async () => (ok ? new Response(`#!/bin/sh\necho "$@" >> ${log}\n[ ! -f ${t.dir}/offline ]\n`) : new Response('', { status: 503 }));
  await assert.rejects(ensureBinary(), /could not download/);
  ok = true;
  await Promise.all([ensureBinary(), ensureBinary()]);
  await ensureBinary();
  assert.equal(updates(), 0);
  age(4);
  await Promise.all([ensureBinary(), ensureBinary()]);
  await ensureBinary();
  assert.equal(updates(), 1);
  // GitHub can't be reached: keep the current version, and look again later that day.
  fs.writeFileSync(path.join(t.dir, 'offline'), '');
  age(4);
  await ensureBinary(); await ensureBinary();
  assert.equal(updates(), 2);
  const wait = 3 * t.day - (Date.now() - fs.statSync(bin).mtimeMs);
  assert.ok(wait > 5 * 3600_000 && wait < 7 * 3600_000);
});
