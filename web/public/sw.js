/*
 * mousa service worker — app shell only.
 *
 * Network first, so a new version of the app shows up on the next load; the cached copy
 * is only a fallback for when the server cannot be reached. Everything under /api/ —
 * player state, the SSE stream, audio (Range requests) and covers — is never touched:
 * it goes straight to the network as if this worker did not exist.
 */
const CACHE = "mousa-shell-v1";
const SHELL = [
  "/",
  "/app.js",
  "/styles.css",
  "/manifest.webmanifest",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

/** The cache key for a shell request: every app route is the same index.html. */
function shellKey(request, url) {
  if (request.mode === "navigate") return "/";
  if (SHELL.includes(url.pathname)) return url.pathname;
  return null;
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // never the API: live state, streams and audio must not be cached or delayed
  if (url.pathname.startsWith("/api/")) return;
  if (request.headers.has("range")) return;
  const key = shellKey(request, url);
  if (!key) return;

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok && response.type === "basic") {
          const copy = response.clone();
          void caches.open(CACHE).then((cache) => cache.put(key, copy));
        }
        return response;
      })
      .catch(async () => {
        const cached = await caches.match(key);
        return cached ?? Response.error();
      }),
  );
});
