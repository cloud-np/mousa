/**
 * Mousa server entry point.
 *
 * Serves the API, the web client (bundled on the fly with Bun.build) and kicks off
 * the library scan, the download worker and the playlist-import worker.
 */
import { existsSync, statSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import {
  AUTH_RATE_LIMIT,
  BUILD_ID,
  BUNDLE_DIR,
  HOST,
  LIBRARY_DIRS,
  MUSIC_DIR,
  PORT,
  PRODUCTION,
  REQUIRE_LOGIN,
  TOKEN,
  VERSION,
  WEB_DIR,
} from "./config.ts";
import { handleApi } from "./api.ts";
import { ALLOWED_EMAIL_LIST, applyAdminRoles, ensureAuthTables, handleAuthRequest } from "./auth.ts";
import { seedUsersFromEnv } from "./seed.ts";
import { scanLibrary } from "./library.ts";
import { startDownloader } from "./downloads.ts";
import { startImportWorker } from "./imports.ts";
import { startTicker } from "./player.ts";
import { ytDlpVersion } from "./ytdlp.ts";
import { gzipJson, log } from "./util.ts";

const INDEX_HTML = join(WEB_DIR, "index.html");
const ENTRY_TS = join(WEB_DIR, "src", "main.ts");

let bundleCache: { js: string; at: number } | null = null;
let bundleInFlight: Promise<string | null> | null = null;
/** A build that never settles used to hang every later request forever. */
const BUNDLE_TIMEOUT_MS = 15_000;

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([work, expiry]).finally(() => clearTimeout(timer));
}

/**
 * Bundle the frontend on demand; re-bundle when sources change (dev friendliness).
 *
 * Two things matter beyond calling Bun.build:
 *  - only one build may be in flight. Every request for `/app.js` used to start its own
 *    build, so a burst of them raced each other — and one that never settled wedged the
 *    route permanently while the rest of the server stayed perfectly healthy (health and
 *    the static files answered instantly), which reads from a browser as "the app is gone".
 *  - a build that fails or hangs must be logged and must not be cached. The failure was
 *    silent before, so the only symptom was a client that never loaded.
 */
async function webBundle(): Promise<string | null> {
  if (bundleCache && Date.now() - bundleCache.at < 2000) return bundleCache.js;
  if (bundleInFlight) return bundleInFlight;

  bundleInFlight = (async () => {
    try {
      const build = await withTimeout(
        Bun.build({
          entrypoints: [ENTRY_TS],
          target: "browser",
          minify: false,
          sourcemap: "inline",
          define: { __MOUSA_VERSION__: JSON.stringify(VERSION), __MOUSA_BUILD__: JSON.stringify(BUILD_ID) },
        }),
        BUNDLE_TIMEOUT_MS,
      );
      if (!build) {
        log("web", `bundling timed out after ${BUNDLE_TIMEOUT_MS}ms — serving the last good bundle, if any`);
        return bundleCache?.js ?? null;
      }
      if (!build.success) {
        for (const message of build.logs) log("web", message.message);
        return bundleCache?.js ?? null;
      }
      const output = build.outputs[0];
      if (!output) {
        log("web", "bundling produced no output");
        return bundleCache?.js ?? null;
      }
      const js = await output.text();
      bundleCache = { js, at: Date.now() };
      return js;
    } catch (err) {
      log("web", `bundling failed: ${(err as Error).message}`);
      return bundleCache?.js ?? null;
    } finally {
      bundleInFlight = null;
    }
  })();
  return bundleInFlight;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Types Bun does not infer (or infers too loosely) for the installable-app files. */
const STATIC_TYPES: Record<string, string> = {
  webmanifest: "application/manifest+json",
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
};

/**
 * The app shell (styles, manifest, service worker) is revalidated on every load so a new
 * version shows up at once — the service worker is network-first for the same reason.
 * Icons change rarely and may be cached for a day.
 */
function staticHeaders(path: string): Record<string, string> {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  const headers: Record<string, string> = {};
  const type = STATIC_TYPES[ext];
  if (type) headers["Content-Type"] = type;
  if (path === "sw.js") {
    headers["Cache-Control"] = "no-cache";
    headers["Service-Worker-Allowed"] = "/";
  } else if (path.startsWith("icons/")) {
    headers["Cache-Control"] = "public, max-age=86400";
  } else {
    headers["Cache-Control"] = "no-cache";
  }
  return headers;
}

async function serveStatic(pathname: string, req: Request): Promise<Response | null> {
  if (pathname === "/" || pathname === "/index.html") {
    if (!existsSync(INDEX_HTML)) return new Response("web/index.html is missing", { status: 500 });
    return new Response(Bun.file(INDEX_HTML), {
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" },
    });
  }

  if (pathname === "/app.js" || pathname === "/main.js") {
    const js = await webBundle();
    if (js === null) return new Response("bundle failed, check server logs", { status: 500 });
    return new Response(js, {
      headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache" },
    });
  }

  // static assets under web/public
  const safe = pathname.replace(/^\/+/, "");
  if (safe && !safe.includes("..")) {
    const file = join(WEB_DIR, "public", safe);
    if (isFile(file)) {
      return new Response(Bun.file(file), { headers: staticHeaders(safe) });
    }
  }

  if (pathname === "/favicon.ico") {
    return new Response(null, { status: 204 });
  }
  void req;
  return null;
}

function localAddresses(): string[] {
  const out: string[] = [`http://localhost:${PORT}`];
  try {
    const interfaces = networkInterfaces();
    for (const list of Object.values(interfaces)) {
      for (const info of list ?? []) {
        if (!info.internal && info.family === "IPv4") out.push(`http://${info.address}:${PORT}`);
      }
    }
  } catch {
    /* ignore */
  }
  return out;
}

const server = Bun.serve({
  hostname: HOST,
  port: PORT,
  idleTimeout: 120,
  async fetch(req, srv) {
    const url = new URL(req.url);

    // better-auth owns everything under /api/auth/* (sign-in, social callbacks, anonymous
    // sessions, sign-out; sign-up is closed). It speaks plain Request -> Response, which
    // Bun.serve handles directly; the socket address feeds its rate limiter.
    if (url.pathname.startsWith("/api/auth/")) {
      return handleAuthRequest(req, srv.requestIP(req)?.address ?? null);
    }

    if (url.pathname.startsWith("/api/")) {
      // a long queue's state is a megabyte of JSON: gzipped when the client takes it (util.ts)
      return gzipJson(req, await handleApi(req, url));
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("method not allowed", { status: 405 });
    }

    const staticResponse = await serveStatic(url.pathname, req);
    if (staticResponse) return staticResponse;

    // SPA fallback: unknown non-API paths render the app shell
    if (existsSync(INDEX_HTML)) {
      return new Response(Bun.file(INDEX_HTML), {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" },
      });
    }
    return new Response("not found", { status: 404 });
  },
  error(err) {
    log("http", "unhandled error:", err.stack ?? err.message);
    return new Response(JSON.stringify({ error: { code: "internal_error", message: err.message } }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  },
});

async function main(): Promise<void> {
  log("mousa", `v${VERSION} listening on ${HOST}:${PORT}`);
  for (const address of localAddresses()) log("mousa", `  ${address}`);
  log("mousa", `music folder: ${MUSIC_DIR}`);
  for (const dir of LIBRARY_DIRS) log("mousa", `library folder (read-only): ${dir}`);
  if (TOKEN) log("mousa", "token auth ENABLED (Authorization: Bearer <token> or ?token=)");

  const version = await ytDlpVersion();
  if (!version) {
    log("mousa", "WARNING: yt-dlp not found on PATH — searching and downloading will not work.");
    log("mousa", "         install it with:  pacman -S yt-dlp   (or pipx install yt-dlp)");
  } else {
    log("mousa", `yt-dlp ${version}`);
  }

  startTicker();
  startDownloader();
  // whole-playlist imports carry on where they stopped
  startImportWorker();

  await ensureAuthTables();
  log(
    "mousa",
    `accounts ready (@cloud-np/auth${PRODUCTION ? ", production" : ""}): sign-up closed, ` +
      `${ALLOWED_EMAIL_LIST.length} allowlisted email(s) besides existing accounts`,
  );
  if (!AUTH_RATE_LIMIT) log("mousa", "WARNING: MOUSA_AUTH_RATE_LIMIT=0 — sign-in rate limiting is off (test setups only)");
  log(
    "mousa",
    REQUIRE_LOGIN
      ? "sign-in required: everything but the web shell, /api/health and /api/me needs an account"
      : "MOUSA_REQUIRE_LOGIN=0: guests may use the app without an account",
  );
  // MOUSA_SEED_USERS: create the configured accounts that are missing (never resets one)
  await seedUsersFromEnv().catch((err) => log("auth", `seeding accounts failed: ${(err as Error).message}`));
  // MOUSA_ADMIN_EMAILS (default: the first seeded email) get the admin role; never revoked
  try {
    applyAdminRoles();
  } catch (err) {
    log("auth", `giving the admin role failed: ${(err as Error).message}`);
  }

  const report = await scanLibrary();
  log(
    "mousa",
    `library: ${report.files} files on disk (${report.added} new, ${report.updated} refreshed, ` +
      `${report.relinked} re-linked, ${report.removed} newly missing, ${report.missing} missing in total)`,
  );
  log("mousa", "ready");
}

void main();

const shutdown = () => {
  log("mousa", "shutting down");
  server.stop(true);
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

export { server, BUNDLE_DIR };
