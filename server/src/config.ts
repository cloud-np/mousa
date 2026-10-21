import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { mkdirSync } from "node:fs";

const HOME = homedir();

/** repo root (server/..) */
export const ROOT = resolve(import.meta.dir, "..", "..");

export const VERSION = "1.0.0";

/** Where downloaded audio lives. */
export const MUSIC_DIR = process.env.MOUSA_MUSIC_DIR ?? join(HOME, "Music", "mousa");
/** Partial downloads land here, then get renamed into MUSIC_DIR atomically. */
export const INCOMING_DIR = join(MUSIC_DIR, ".incoming");
/** DB + cached cover art + logs. */
export const DATA_DIR = process.env.MOUSA_DATA_DIR ?? join(HOME, ".local", "share", "mousa");
export const COVERS_DIR = join(DATA_DIR, "covers");
export const DB_PATH = join(DATA_DIR, "mousa.db");
export const SEARCH_CACHE_PATH = join(DATA_DIR, "search-cache.json");

export const WEB_DIR = join(ROOT, "web");
export const PUBLIC_DIR = join(WEB_DIR, "public");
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

/** Browse-enabled YouTube Music search endpoint (yt-dlp understands these URLs). */
export const YTM_SEARCH = "https://music.youtube.com/search?q=";
/** Fallback: plain YouTube search, used when YouTube Music returns too little. */
export const YT_SEARCH = "ytsearch";

export const SPOTIFY_CLIENT_ID = process.env.SPOTIFY_CLIENT_ID ?? "";
export const SPOTIFY_CLIENT_SECRET = process.env.SPOTIFY_CLIENT_SECRET ?? "";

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
/** Require a real (non-anonymous) account for library and playback endpoints. */
export const REQUIRE_LOGIN = process.env.MOUSA_REQUIRE_LOGIN === "1";

function clampInt(raw: string | undefined, dflt: number, min: number, max: number): number {
  const n = raw === undefined ? dflt : Number(raw);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

for (const dir of [MUSIC_DIR, INCOMING_DIR, DATA_DIR, COVERS_DIR, BUNDLE_DIR]) {
  mkdirSync(dir, { recursive: true });
}
