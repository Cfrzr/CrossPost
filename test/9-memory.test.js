// Review item 9: videos are sent from disk in pieces, and arrive intact.
const { test } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const t = require('./helper');

const MB = 1024 * 1024, SIZE = 300 * MB + 12345;
test('300 MB to four channels stays far below the size of the video, and every byte arrives', async () => {
  const file = path.join(t.dir, 'big.mp4');
  const want = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'w');
  for (let left = SIZE; left > 0;) { const b = crypto.randomBytes(Math.min(left, 8 * MB)); want.update(b); fs.writeSync(fd, b); left -= b.length; }
  fs.closeSync(fd);
  const expected = want.digest('hex');

  // A real server receives the uploads, so real sockets and buffers are measured. It runs in its own process.
  const { spawn } = require('child_process');
  const sink = spawn(process.execPath, ['-e', `
    const http=require('http'),crypto=require('crypto');const S={};
    const s=http.createServer((q,r)=>{ if(q.url==='/sums') return r.end(JSON.stringify(Object.fromEntries(Object.entries(S).map(([k,v])=>[k,{n:v.n,sum:v.h.copy().digest('hex')}]))));
      const k=q.url.slice(1), fb=k==='facebook'; S[k]??={n:0,h:crypto.createHash('sha256')};
      if(q.headers['transfer-encoding']) { r.statusCode=500; return r.end('no length'); } let head=fb?Buffer.alloc(0):null, seen=0; const add=b=>{S[k].h.update(b);S[k].n+=b.length};
      q.on('data',b=>{ if(head!==null){ head=Buffer.concat([head,b]); const i=head.indexOf('name="source"'); if(i<0) return; const j=head.indexOf('\\r\\n\\r\\n',i); if(j<0) return; b=head.subarray(j+4); head=null; }
        if(fb){ const left=${SIZE}-S[k].n; b=b.subarray(0,left);} add(b); });
      q.on('end',()=>r.end('ok')); });
    s.listen(0,'127.0.0.1',()=>console.log(s.address().port));`], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise((r) => sink.stdout.once('data', (d) => r(Number(d))));
  const base = `http://127.0.0.1:${port}`;

  const id = '7300000000000000001';
  global.fetch = async (url, o = {}) => {
    const { hostname, pathname } = new URL(String(url));
    const to = async (name) => { const r = await t.realFetch(`${base}/${name}`, { ...o, method: 'POST' }); assert.equal(await r.text(), 'ok'); };
    if (pathname === '/upload/youtube/v3/videos') return t.json({}, 200, { location: 'https://yt.session/1' });
    if (hostname === 'yt.session') { await to('youtube'); const [, end, size] = o.headers['Content-Range'].match(/-(\d+)\/(\d+)/); return Number(end) === size - 1 ? t.json({ id: 'v' }) : t.json('', 308); }
    if (hostname === 'graph-video.facebook.com') { await to('facebook'); return t.json({ id: 'f' }); }
    if (hostname === 'rupload.facebook.com') { assert.equal(o.headers.file_size, String(SIZE)); await to('instagram'); return t.json({ success: true }); }
    if (hostname === 'tt.upload') { await to('tiktok'); return t.json('', 201); }
    if (pathname.endsWith('/ig/media')) return t.json({ id: 'box' });
    if (pathname.endsWith('/box')) return t.json({ status_code: 'FINISHED' });
    if (pathname.endsWith('/media_publish')) return t.json({ id: 'ig1' });
    if (pathname.endsWith('/ig1')) return t.json({ permalink: 'x' });
    if (pathname.includes('creator_info')) return t.json({ data: { privacy_level_options: ['PUBLIC_TO_EVERYONE'] } });
    if (pathname.includes('/video/init/')) return t.json({ data: { publish_id: 'p', upload_url: 'https://tt.upload/1' } });
    return t.json({ data: { status: 'PUBLISH_COMPLETE', publicaly_available_post_id: [id] }, error: { code: 'ok' } });
  };
  t.seed();
  require('../lib/http').sleep = () => t.wait(5);
  const engine = require('../lib/engine');
  const post = engine.createPost({ userId: t.USER, title: 'Big', video: { path: file, name: 'big.mp4', mime: 'video/mp4', size: SIZE, hash: 'x' }, channels: ['youtube', 'facebook', 'instagram', 'tiktok'] });

  global.gc?.();
  const before = process.memoryUsage().rss;
  let peak = before;
  const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 10);
  await engine.runPost(post);
  clearInterval(timer);
  const sums = await (await t.realFetch(base + '/sums')).json();
  sink.kill();
  assert.deepEqual(Object.values(post.results).map((r) => r.error || r.status), ['done', 'done', 'done', 'done']);
  for (const ch of post.channels) assert.deepEqual(sums[ch], { n: SIZE, sum: expected }, ch);
  const grew = Math.round((peak - before) / MB);
  process.stderr.write(`# memory grew by ${grew} MB while sending 4 × 300 MB\n`);
  assert.ok(grew < 230, `memory grew by ${grew} MB`);
});
