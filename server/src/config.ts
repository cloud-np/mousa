import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { log } from "./util.ts";

const HOME = homedir();

/** repo root (server/..) */
export const ROOT = resolve(import.meta.dir, "..", "..");

export const VERSION = "1.0.0";

/** Where downloaded audio lives. */
export const MUSIC_DIR = process.env.MOUSA_MUSIC_DIR ?? join(HOME, "Music", "mousa");
/** Partial downloads land here, then get renamed into MUSIC_DIR atomically. */
export const INCOMING_DIR = join(MUSIC_DIR, ".incoming");
/**
 * Extra music folders scanned alongside MUSIC_DIR but never written to — a Lidarr
 * library, say. Comma-separated absolute paths. MUSIC_DIR stays the only download
 * target; nothing in these folders is ever created, changed or deleted by mousa.
 */
export const LIBRARY_DIRS = parseLibraryDirs(process.env.MOUSA_LIBRARY_DIRS);
/** DB + cached cover art + logs. */
export const DATA_DIR = process.env.MOUSA_DATA_DIR ?? join(HOME, ".local", "share", "mousa");
export const COVERS_DIR = join(DATA_DIR, "covers");
/** Accounts' background images (the Theme page). */
export const BACKGROUNDS_DIR = join(DATA_DIR, "backgrounds");
export const DB_PATH = join(DATA_DIR, "mousa.db");
export const SEARCH_CACHE_PATH = join(DATA_DIR, "search-cache.json");

export const WEB_DIR = join(ROOT, "web");
export const PUBLIC_DIR = join(WEB_DIR, "public");

/**
 * Which web client this server hands out: a hash of the client's sources, baked into the
 * bundle (__MOUSA_BUILD__) and announced on the player's event stream. An installed app can
 * stay open for days on the bundle it started with — iOS resumes it from memory — so one
 * that hears another build reloads itself at the next quiet moment (main.ts). Taken once, at
 * start: a server that re-bundles edited sources in development keeps announcing the same.
 */
export const BUILD_ID = (() => {
  const hash = new Bun.CryptoHasher("sha256");
  const walk = (dir: string) => {
    let names: string[] = [];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|js|css|html)$/.test(name)) hash.update(`${path.slice(WEB_DIR.length)}\0`).update(readFileSync(path));
    }
  };
  walk(join(WEB_DIR, "src"));
  walk(PUBLIC_DIR);
  return hash.digest("hex").slice(0, 12);
})();
export const BUNDLE_DIR = join(DATA_DIR, "bundle");

export const HOST = process.env.MOUSA_HOST ?? "0.0.0.0";
export const PORT = Number(process.env.MOUSA_PORT ?? 8787);
/** Optional shared secret. Empty = local server trusts everyone on the LAN. */
export const TOKEN = process.env.MOUSA_TOKEN ?? "";

export const YTDLP = process.env.MOUSA_YTDLP ?? "yt-dlp";
export const FFMPEG = process.env.MOUSA_FFMPEG ?? "ffmpeg";
/** m4a = AAC, plays everywhere incl. Android Automotive and Safari. */
export const AUDIO_FORMAT = process.env.MOUSA_AUDIO_FORMAT ?? "m4a";
export const AUDIO_QUALITY = process.env.MOUSA_AUDIO_QUALITY ?? "256K";
export const MAX_PARALLEL_DOWNLOADS = clampInt(process.env.MOUSA_DOWNLOADS, 2, 1, 6);
/** Candidates pulled from YouTube when matching a Spotify track. */
export const MATCH_CANDIDATES = clampInt(process.env.MOUSA_MATCH_CANDIDATES, 8, 3, 20);
/** How many YouTube Music search results a /api/search returns. */
export const SEARCH_LIMIT = clampInt(process.env.MOUSA_SEARCH_LIMIT, 15, 1, 40);
export const SEARCH_CACHE_TTL_MS = clampInt(process.env.MOUSA_SEARCH_TTL, 10 * 60_000, 0, 24 * 3600_000);
/** How long the Discover page's YouTube Music shelves (home feed, charts, moods) are reused. */
export const DISCOVER_CACHE_TTL_MS = clampInt(process.env.MOUSA_DISCOVER_TTL, 30 * 60_000, 0, 24 * 3600_000);

/** Browse-enabled YouTube Music search endpoint (yt-dlp understands these URLs). */
export const YTM_SEARCH = "https://music.youtube.com/search?q=";
/** Fallback: plain YouTube search, used when YouTube Music returns too little. */
export const YT_SEARCH = "ytsearch";

export const SPOTIFY_CLIENT_ID = process.env.SPOTIFY_CLIENT_ID ?? "";
export const SPOTIFY_CLIENT_SECRET = process.env.SPOTIFY_CLIENT_SECRET ?? "";

/**
 * Whole-playlist imports work through their track list this many tracks at a time
 * (each track costs ~2 YouTube searches, and YouTube rate-limits per IP)...
 */
export const IMPORT_BATCH_SIZE = clampInt(process.env.MOUSA_IMPORT_BATCH_SIZE, 100, 5, 500);
/** ...and wait at least this long between two batches of the same import. */
export const IMPORT_PAUSE_MS = clampInt(process.env.MOUSA_IMPORT_PAUSE_MS, 15_000, 0, 3_600_000);

// ---------------------------------------------------------------- accounts
/** Google OAuth client (Google Cloud Console -> APIs & Services -> Credentials). */
export const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID ?? "";
export const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET ?? "";
export const GOOGLE_ENABLED = !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET);
/** Signing key for sessions. Generated and persisted on first run if unset. */
export const BETTER_AUTH_SECRET = process.env.BETTER_AUTH_SECRET ?? "";
/**
 * The URL clients actually reach this server on (used for OAuth redirects).
 * Set it to the LAN address when signing in from another device, e.g.
 * MOUSA_PUBLIC_URL=http://192.168.1.10:8787
 */
export const PUBLIC_URL = process.env.MOUSA_PUBLIC_URL ?? "";
/**
 * Require a real (non-anonymous) account for everything but the public routes, and refuse
 * anonymous (guest) sign-in. On by default; `MOUSA_REQUIRE_LOGIN=0` opts out and brings
 * back the guest flow (development, tests, an instance that wants it).
 */
export const REQUIRE_LOGIN = !["0", "false", "no", "off"].includes((process.env.MOUSA_REQUIRE_LOGIN ?? "").trim().toLowerCase());
/**
 * Accounts created at boot when missing: `email:password[,email2:password2]` (split on the
 * first `:`, so a password may contain one; entries are comma-separated). An existing
 * account is left alone — its password is never reset. See seed.ts.
 */
export const SEED_USERS = process.env.MOUSA_SEED_USERS ?? "";
/**
 * Emails that may hold an account besides the seeded ones (sign-up is closed): comma-separated,
 * matched case-insensitively. It is what lets someone's first "Continue with Google" create
 * their account. The MOUSA_SEED_USERS emails are always allowed too.
 */
export const ALLOWED_EMAILS = parseEmailList(process.env.MOUSA_ALLOWED_EMAILS);
/**
 * Accounts given the admin role at boot (comma-separated). Unset: the first MOUSA_SEED_USERS
 * email. Set but empty: nobody.
 */
export const ADMIN_EMAILS_RAW = process.env.MOUSA_ADMIN_EMAILS;
/**
 * A deployment, not a development box: MOUSA_PRODUCTION=1 (the compose file sets it) or
 * NODE_ENV=production. One-time codes are never logged, and the dev test accounts
 * (test@mousa.local) cannot exist.
 */
export const PRODUCTION =
  isTruthy(process.env.MOUSA_PRODUCTION) || (process.env.NODE_ENV ?? "").trim().toLowerCase() === "production";
/**
 * Better Auth's rate limiting on /api/auth (3 sign-in attempts per 10s per client, …). On by
 * default; MOUSA_AUTH_RATE_LIMIT=0 turns it off for test suites that sign in many times in a
 * row. Ignored (always on) in production.
 */
export const AUTH_RATE_LIMIT = PRODUCTION || !isFalsy(process.env.MOUSA_AUTH_RATE_LIMIT);

/**
 * Reverse proxies whose X-Forwarded-For names the client (comma-separated IPs or IPv4 CIDRs),
 * for rate limiting by the real address. Loopback (`tailscale serve`) is always trusted; add
 * nginx-proxy-manager's Docker address or network here when it sits in front.
 */
export const TRUSTED_PROXIES = (process.env.MOUSA_TRUSTED_PROXIES ?? "")
  .split(",")
  .map((entry) => entry.trim())
  .filter(Boolean);

export interface SeedAccount {
  email: string;
  password: string;
  name?: string;
}

/**
 * Parse `email:password[,email2:password2]` (MOUSA_SEED_USERS). Each entry is split on its
 * *first* `:`, so a password may contain `:` (but not `,`, which separates entries). Problems
 * are reported by entry number only: an entry that failed to parse may well be a password.
 */
export function parseSeedUsers(raw: string): { accounts: SeedAccount[]; errors: string[] } {
  const accounts: SeedAccount[] = [];
  const errors: string[] = [];
  const entries = raw.split(",");
  entries.forEach((entry, index) => {
    const trimmed = entry.trim();
    if (!trimmed) return;
    const colon = trimmed.indexOf(":");
    const email = colon > 0 ? trimmed.slice(0, colon).trim() : "";
    const password = colon > 0 ? trimmed.slice(colon + 1) : "";
    if (!email || !password) {
      errors.push(`entry ${index + 1} is not email:password`);
      return;
    }
    accounts.push({ email, password });
  });
  return { accounts, errors };
}

/** Comma-separated emails, trimmed and lower-cased, without blanks or duplicates. */
export function parseEmailList(raw: string | undefined): string[] {
  const out: string[] = [];
  for (const entry of (raw ?? "").split(",")) {
    const email = entry.trim().toLowerCase();
    if (email && !out.includes(email)) out.push(email);
  }
  return out;
}

function isTruthy(raw: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes((raw ?? "").trim().toLowerCase());
}

function isFalsy(raw: string | undefined): boolean {
  return ["0", "false", "no", "off"].includes((raw ?? "").trim().toLowerCase());
}

function parseLibraryDirs(raw: string | undefined): string[] {
  const out: string[] = [];
  for (const entry of (raw ?? "").split(",")) {
    const dir = entry.trim();
    if (!dir) continue;
    if (!isAbsolute(dir)) {
      log("config", `MOUSA_LIBRARY_DIRS: ignoring "${dir}" (not an absolute path)`);
      continue;
    }
    const abs = resolve(dir);
    if (abs !== resolve(MUSIC_DIR) && !out.includes(abs)) out.push(abs);
  }
  return out;
}

/** Is `path` the folder `dir` or somewhere below it? Purely lexical, never touches the disk. */
export function isInsideDir(path: string, dir: string): boolean {
  const root = resolve(dir);
  const target = resolve(path);
  return target === root || target.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * Does this file belong to a read-only library folder? Roots may nest (MUSIC_DIR inside
 * a library folder or the other way round), so the most specific root decides.
 */
export function isReadOnlyPath(path: string): boolean {
  const musicRoot = resolve(MUSIC_DIR);
  let best: string | null = null;
  for (const root of [musicRoot, ...LIBRARY_DIRS]) {
    if (isInsideDir(path, root) && (best === null || root.length > best.length)) best = root;
  }
  return best !== null && best !== musicRoot;
}

function clampInt(raw: string | undefined, dflt: number, min: number, max: number): number {
  const n = raw === undefined ? dflt : Number(raw);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

for (const dir of [MUSIC_DIR, INCOMING_DIR, DATA_DIR, COVERS_DIR, BACKGROUNDS_DIR, BUNDLE_DIR]) {
  mkdirSync(dir, { recursive: true });
}
