// Farzify Cam PWA Service Worker (installability + zero-interference for live camera/signaling)
const CACHE_NAME = 'farzify-cam-v1';

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  // Always go straight to local LAN server so WebRTC signaling & live updates are never stale
  return;
});
