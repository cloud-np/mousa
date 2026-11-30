/*
 * mousa service worker — the app shell, and covers.
 *
 * Shell: network first, so a new version of the app shows up on the next load. The cached
 * copy answers when the network fails, is slow (more than NETWORK_GRACE_MS — the network
 * request carries on and refreshes the cache when it lands) or answers 5xx: with the
 * container down nginx says 502, and the app (which can play downloaded music) is far more
 * use than that page. Once a load has fallen back like that, the other shell files are
 * answered from the cache straight away for a while (OFFLINE_HOLD_MS) — still refreshed from
 * the network in the background — instead of each waiting out NETWORK_GRACE_MS again: with
 * the server unreachable (Tailscale down, no connection) its requests hang rather than fail,
 * and those waits came on top of each other before the app could even start.
 *
 * Covers (GET /api/tracks/:id/cover): from the cache the download manager
 * (web/src/offline.ts) fills for downloaded tracks, keyed by the bare path — the ?token= of
 * the request is not part of the key. A miss goes to the network and is NOT kept: this
 * worker only reads that cache. offline.ts is its one writer, and deletes a track's cover
 * with the track — a worker keeping every cover any page showed would grow it without end,
 * and keep serving art that has since changed.
 *
 * Everything else under /api/ — player state, the SSE stream, audio (Range requests) — is
 * never touched: it goes straight to the network as if this worker did not exist.
 */
const SHELL_CACHE = "mousa-shell-v2";
const COVERS_CACHE = "mousa-covers-v1";
const NETWORK_GRACE_MS = 4000;
const OFFLINE_HOLD_MS = 20000;
/** Until when the shell is answered from the cache at once (a recent load found the network failing). */
let cacheFirstUntil = 0;
const COVER_PATH = /^\/api\/tracks\/\d+\/cover$/;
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
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  // only older shells go: the covers cache belongs to the downloads and outlives versions
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((key) => key.startsWith("mousa-shell-") && key !== SHELL_CACHE).map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

/** The cache key for a shell request: every app route is the same index.html. */
function shellKey(request, url) {
  if (request.mode === "navigate") return "/";
  if (SHELL.includes(url.pathname)) return url.pathname;
  return null;
}

/** A response worth keeping: a whole, successful answer from our own origin. */
function keepable(response) {
  return response.ok && response.type === "basic" && !response.redirected;
}

/**
 * Fetch a shell file and keep a good answer. The copy is taken as soon as the answer
 * arrives, before the page starts reading the body. Resolves to the response and the
 * promise of the cache write.
 */
function fetchShell(request, key) {
  return fetch(request).then((response) => {
    // the server answers again: the next load asks the network first, as usual
    if (response.status < 500) cacheFirstUntil = 0;
    let stored = Promise.resolve();
    if (keepable(response)) {
      const copy = response.clone();
      stored = caches
        .open(SHELL_CACHE)
        .then((cache) => cache.put(key, copy))
        .catch(() => undefined);
    }
    return { response, stored };
  });
}

async function shellResponse(network, key) {
  if (Date.now() < cacheFirstUntil) {
    const cached = await caches.match(key);
    if (cached) return cached;
  }
  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), NETWORK_GRACE_MS));
  const first = await Promise.race([network.catch(() => null), timeout]);
  if (first && first.response.status < 500) {
    cacheFirstUntil = 0;
    return first.response;
  }
  // failed, slow or 5xx: the cached copy if there is one
  cacheFirstUntil = Date.now() + OFFLINE_HOLD_MS;
  const cached = await caches.match(key);
  if (cached) return cached;
  if (first) return first.response;
  // nothing cached yet (first visit): the network is all there is, however slow
  try {
    return (await network).response;
  } catch {
    return Response.error();
  }
}

async function coverResponse(request, key) {
  const cache = await caches.open(COVERS_CACHE).catch(() => null);
  const cached = cache ? await cache.match(key, { ignoreVary: true }).catch(() => undefined) : undefined;
  if (cached) return cached;
  return fetch(request);
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.headers.has("range")) return;

  if (COVER_PATH.test(url.pathname)) {
    event.respondWith(coverResponse(request, url.pathname));
    return;
  }
  // never the rest of the API: live state, streams and audio must not be cached or delayed
  if (url.pathname.startsWith("/api/")) return;
  const key = shellKey(request, url);
  if (!key) return;

  const network = fetchShell(request, key);
  // keep the worker alive until a slow answer has refreshed the cache
  event.waitUntil(network.then(({ stored }) => stored, () => undefined));
  event.respondWith(shellResponse(network, key));
});
