self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET' || !/^https?:/.test(request.url)) return;
  if (new URL(request.url).origin === self.location.origin) return;

  // HLS.js and dash.js use XHR or fetch, including for URLs without an extension.
  const media = request.destination === 'audio' || request.destination === 'video';
  if (request.destination !== '' && !media) return;
  // Rebuilding a no-CORS range request can drop the browser's Range header.
  if (media && request.mode === 'no-cors') return;

  event.respondWith(fetch(request, { cache: 'no-store' }));
});
