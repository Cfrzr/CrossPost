// Crosspost service worker: receives videos shared from the phone's gallery
// (Web Share Target) and hands them to the page. Everything else goes to the network.
const SHARE_CACHE = 'crosspost-share';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'POST' || url.pathname !== '/share') return;

  event.respondWith((async () => {
    const data = await event.request.formData();
    const file = data.get('video');
    const cache = await caches.open(SHARE_CACHE);
    if (file && file.size) {
      await cache.put('/shared/video', new Response(file, {
        headers: { 'Content-Type': file.type || 'video/mp4', 'X-File-Name': encodeURIComponent(file.name || 'shared-video.mp4') },
      }));
    }
    await cache.put('/shared/meta', new Response(JSON.stringify({
      title: data.get('title') || '',
      text: data.get('text') || '',
      at: Date.now(),
    }), { headers: { 'Content-Type': 'application/json' } }));
    return Response.redirect('/?shared=1', 303);
  })());
});
