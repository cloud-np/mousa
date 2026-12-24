/**
 * HTTP API. Hand-written router (no framework): the route table below is the
 * complete surface documented in docs/API.md.
 */
import { existsSync, statSync } from "node:fs";
import { AUDIO_FORMAT, BUILD_ID, MUSIC_DIR, TOKEN, VERSION } from "./config.ts";
import { db } from "./db.ts";
import {
  artists as listArtists,
  currentScanState,
  deleteTrack,
  getTrack,
  getTrackByVideoId,
  getTracksByIds,
  inLibraryOf,
  listTracks,
  recentlyPlayed,
  scanLibrary,
  stats as libraryStats,
  TRACK_SORTS,
  type TrackSort,
} from "./library.ts";
import {
  addTracksToPlaylist,
  createPlaylist,
  deletePlaylist,
  findPlaylistByName,
  findPlaylistBySource,
  getPlaylist,
  getPlaylistAddedAt,
  getPlaylistTracks,
  listPlaylists,
  personRef,
  removeTrackFromPlaylist,
  reorderPlaylist,
  syncManifest,
  updatePlaylist,
} from "./playlists.ts";
import {
  activeCount,
  cancelJob,
  checkYtdlp,
  clearJobs,
  enqueueDownloads,
  listJobs,
  ytdlpAvailability,
} from "./downloads.ts";
import * as player from "./player.ts";
import { previewFile } from "./preview.ts";
import { playbackPace, rangedFile } from "./ranges.ts";
import { audioHead } from "./audio-head.ts";
import {
  bearerToken,
  createDeviceToken,
  googleConfigured,
  isDeviceToken,
  listDeviceTokens,
  LOCAL_USER_ID,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  NoPasswordAccountError,
  resolveUser,
  revokeDeviceToken,
  setPassword,
  SIGN_UP_ENABLED,
  type AuthUser,
} from "./auth.ts";
import { REQUIRE_LOGIN } from "./config.ts";
import { matchTracks, type MatchResult } from "./matcher.ts";
import {
  addBackground,
  backgroundFile,
  deleteBackground,
  getTheme,
  listBackgrounds,
  MAX_BACKGROUND_BYTES,
  parseTheme,
  resetTheme,
  saveTheme,
} from "./themes.ts";
import { searchYtMusic, suggest } from "./ytmusic.ts";
import { isTrackSortKey, TRACK_SORT_KEYS } from "./track-sort.ts";
import { libraryShelves, moodPage, youtubeList, youtubeShelves } from "./discover.ts";
import { isPlaylistId, playlistDetail, popularPlaylistShelves, rankForTaste, resolveYoutubePlaylist, type PlaylistSource } from "./discover-playlists.ts";
import { tasteOf } from "./genres.ts";
import { REWIND_RANGES, rewind, type RewindRange } from "./rewind.ts";
import { MAX_COVER_BYTES, playlistCoverFile, removePlaylistCover, resetPlaylistCover, setPlaylistCover } from "./playlist-covers.ts";
import {
  hasSpotifyCredentials,
  libraryArtist,
  parsePastedText,
  resolveSpotifyPlaylist,
  searchSpotifyPlaylist,
  SpotifyInputError,
  type ResolvedSpotifyPlaylist,
} from "./spotify.ts";
import { ytDlpVersion } from "./ytdlp.ts";
import * as social from "./social.ts";
import * as gifts from "./gifts.ts";
import { canonicalUrl, readSpotifyRef } from "./spotify.ts";
import {
  beginSpotifyConnect,
  browserOrigin,
  disconnectSpotify,
  finishSpotifyConnect,
  isSpotifyConnected,
  listSpotifyPlaylists,
  readLikedSongs,
  resolveSpotifyForUser,
  SpotifyApiError,
  spotifyConnectConfigured,
  SpotifyReconnectError,
  spotifyStatus,
} from "./spotify-connect.ts";
import {
  cancelImportJob,
  createImportJob,
  deleteImportJob,
  extendImportJob,
  findActiveImportJob,
  findEmbedTruncatedJob,
  getImportJob,
  listImportJobs,
  listImportJobTracks,
  pastedSourceKey,
  pauseImportJob,
  pickImportTrack,
  resumeImportJob,
  type TrackFilter,
  upgradeImportJob,
} from "./imports.ts";
import {
  asBool,
  asInt,
  asString,
  fail,
  HttpError,
  isPlainObject,
  json,
  log,
  readJson,
  iterateStream,
} from "./util.ts";
import type { DeviceInfo, DownloadStatus, ImportTrack, RepeatMode, SearchResult } from "./types.ts";

interface Ctx {
  req: Request;
  url: URL;
  params: Record<string, string>;
  /** The account this request belongs to, or the local fallback when nobody is signed in. */
  userId: string;
  /** The signed-in account, when there is one. */
  user: AuthUser | null;
}

type Handler = (ctx: Ctx) => Promise<Response> | Response;

interface Route {
  method: string;
  segments: string[];
  handler: Handler;
}

const routes: Route[] = [];

function on(method: string, pattern: string, handler: Handler): void {
  routes.push({ method, segments: pattern.split("/").filter(Boolean), handler });
}

/** A malformed escape (`/api/tracks/%E0%A4%A`) is the caller's mistake, not a 500. */
function decodeParam(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    fail(400, "invalid_path", `malformed percent-encoding in "${part}"`);
  }
}

function matchRoute(method: string, pathname: string): { handler: Handler; params: Record<string, string> } | null {
  const parts = pathname.split("/").filter(Boolean);
  let methodMismatch = false;
  for (const route of routes) {
    if (route.segments.length !== parts.length) continue;
    if (route.method !== method) {
      methodMismatch = true;
      continue;
    }
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < parts.length; i++) {
      const seg = route.segments[i] as string;
      const part = parts[i] as string;
      if (seg.startsWith(":")) params[seg.slice(1)] = decodeParam(part);
      else if (seg !== part) {
        ok = false;
        break;
      }
    }
    if (ok) return { handler: route.handler, params };
  }
  if (methodMismatch) fail(405, "method_not_allowed", `${method} is not supported for ${pathname}`);
  return null;
}

// ---------------------------------------------------------------- auth

/**
 * The MOUSA_TOKEN gate. The server token or a device token passes it, in either form:
 * `Authorization: Bearer …`, or `?token=…` for EventSource and media elements, which
 * cannot set headers. Who the caller *is* is resolveUser()'s job, not this one's.
 */
export function authorized(req: Request, url: URL): boolean {
  if (!TOKEN) return true;
  const header = req.headers.get("authorization");
  const presented = [
    header?.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : null,
    url.searchParams.get("token")?.trim() || null,
  ];
  return presented.some((token) => !!token && (token === TOKEN || isDeviceToken(token)));
}

// ---------------------------------------------------------------- library

on("GET", "/api/health", async () => {
  // re-probed periodically, so installing yt-dlp while the server runs is picked up
  const ytdlp = await ytdlpAvailability();
  const version = ytdlp.available ? (ytdlp.version ?? (await ytDlpVersion())) : null;
  return json({
    ok: true,
    version: VERSION,
    // the web client this server hands out (config.ts BUILD_ID)
    build: BUILD_ID,
    musicDir: MUSIC_DIR,
    dbTracks: (db.query("SELECT COUNT(*) AS n FROM tracks").get() as { n: number }).n,
    ytdlp: version,
    ytdlpAvailable: ytdlp.available,
    // why downloads are unavailable, when they are (null otherwise)
    ytdlpError: ytdlp.error,
    spotifyApi: hasSpotifyCredentials(),
    activeDownloads: activeCount(),
    audioFormat: AUDIO_FORMAT,
    authRequired: !!TOKEN,
    // lets a client tell "empty library" from "library scan still running"
    scan: currentScanState(),
  });
});

/**
 * A whole-number query parameter. Anything unparseable ("abc") falls back to the default
 * and fractions are truncated, instead of reaching SQLite as a 500 "datatype mismatch".
 */
function intParam(url: URL, name: string, fallback: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

/** `:id` of a track route; anything that is not a row id is simply not found. */
function trackIdParam(raw: string | undefined): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id < 1) fail(404, "not_found", "track not found");
  return id;
}

on("GET", "/api/tracks", ({ url, userId }) => {
  const sortParam = url.searchParams.get("sort") ?? "added";
  const sort = TRACK_SORTS.includes(sortParam as TrackSort) ? (sortParam as TrackSort) : "added";
  const result = listTracks({
    userId,
    q: url.searchParams.get("q") ?? undefined,
    sort,
    order: url.searchParams.get("order") === "asc" ? "asc" : url.searchParams.get("order") === "desc" ? "desc" : undefined,
    limit: intParam(url, "limit", 500),
    offset: intParam(url, "offset", 0),
  });
  return json(result);
});

on("GET", "/api/artists", ({ userId }) => json({ artists: listArtists(userId) }));

/**
 * This account's play history — the read side of what `recordPlay` has always written.
 */
on("GET", "/api/recent", ({ url, userId }) => {
  return json({ tracks: recentlyPlayed(userId, intParam(url, "limit", 20)) });
});

/**
 * Who am I? Open (like /api/health) so the UI can decide whether to show sign-in
 * before it has any credential.
 */
on("GET", "/api/me", async ({ req, url }) => {
  const resolved = await resolveUser(req);
  // The server token alone is not anybody: report no user, so a browser holding it still
  // signs in (or, with MOUSA_REQUIRE_LOGIN=0, starts its own guest session) instead of
  // sharing one.
  const user = resolved?.via === "legacy" ? null : resolved;
  return json({
    user,
    // the request carried the shared server token (and nothing more specific)
    tokenAccess: resolved?.via === "legacy",
    // the MOUSA_TOKEN gate would let this request through (always true without MOUSA_TOKEN),
    // so a client knows whether to ask for the server token before showing sign-in
    tokenAccepted: authorized(req, url),
    signedIn: !!user && !user.isAnonymous,
    // the UI shows "Continue with Google" only when this is true
    googleEnabled: googleConfigured(),
    // sign-up is closed (accounts come from the owner): the UI shows no "Create account"
    signUpEnabled: SIGN_UP_ENABLED,
    // an account can sign in with its username as well as its email address
    usernameEnabled: true,
    // sign-in is required before anything but these probes works; no guest sessions
    requireLogin: REQUIRE_LOGIN,
  });
});

on("GET", "/api/stats", ({ userId }) => json({ ...libraryStats(userId), downloadsActive: activeCount(userId) }));

// ---------------------------------------------------------------- device tokens

/**
 * Long-lived bearer tokens for clients that cannot run a browser sign-in — the Android
 * Automotive app. Only a real (non-anonymous) account may mint one, so the car is always
 * tied to an account the user can see and revoke.
 */
function requireRealAccount(user: AuthUser | null): AuthUser {
  if (!user) fail(401, "sign_in_required", "sign in to manage device tokens");
  if (user.isAnonymous) fail(403, "account_required", "sign in with a real account first");
  return user as AuthUser;
}

on("GET", "/api/device-tokens", ({ user }) => {
  const account = requireRealAccount(user);
  return json({ tokens: listDeviceTokens(account.id) });
});

on("POST", "/api/device-tokens", async ({ req, user }) => {
  const account = requireRealAccount(user);
  const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
  const label = typeof body.label === "string" ? body.label : "car";
  const token = createDeviceToken(account.id, label);
  // the value is shown exactly once, at creation time
  return json({ token, label, tokens: listDeviceTokens(account.id) }, { status: 201 });
});

on("DELETE", "/api/device-tokens/:id", ({ params, user }) => {
  const account = requireRealAccount(user);
  if (!revokeDeviceToken(account.id, params.id as string)) fail(404, "not_found", "token not found");
  return json({ deleted: true, tokens: listDeviceTokens(account.id) });
});

/**
 * Change the password of the account that is signed in. No email and no current password:
 * being signed in is the whole proof, and the app asks for the new password twice so a typo
 * cannot lock someone out. A device token works too (the car), which is why this is a mousa
 * route rather than Better Auth's change-password endpoint (that one needs a session cookie
 * and the current password).
 */
on("POST", "/api/account/password", async ({ req, user }) => {
  const account = requireRealAccount(user);
  const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
  const newPassword = typeof body.newPassword === "string" ? body.newPassword : "";
  // named here so the client can tell the two apart; setPassword repeats the check for its
  // own callers (seeding, scripts)
  if (newPassword.length < MIN_PASSWORD_LENGTH) {
    fail(400, "password_too_short", `a password needs at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (newPassword.length > MAX_PASSWORD_LENGTH) {
    fail(400, "password_too_long", `a password can be at most ${MAX_PASSWORD_LENGTH} characters`);
  }
  try {
    await setPassword(account.id, newPassword);
  } catch (err) {
    // a Google-only account has no password to change; anything else is a real failure
    if (err instanceof NoPasswordAccountError) fail(400, "no_password_account", err.message);
    throw err;
  }
  // never the password itself; the line is how "I changed it and now it fails" gets checked
  log("auth", `password changed for ${account.email ?? account.username ?? account.id}`);
  return json({ changed: true });
});

/**
 * Rescan the music folders. `?async=1` answers 202 at once and scans in the background —
 * what a Lidarr "On Import" webhook wants. A scan asked for while one runs is queued to
 * run once more afterwards, never dropped.
 */
on("POST", "/api/library/scan", async ({ url }) => {
  const async = url.searchParams.get("async");
  if (async !== null && !["0", "false", "no"].includes(async.toLowerCase())) {
    void scanLibrary();
    return json({ accepted: true, scan: currentScanState() }, { status: 202 });
  }
  return json(await scanLibrary());
});

on("GET", "/api/tracks/:id", ({ params }) => {
  const track = getTrack(trackIdParam(params.id));
  if (!track) fail(404, "not_found", "track not found");
  return json(track);
});

on("DELETE", "/api/tracks/:id", ({ params, url, userId }) => {
  const result = deleteTrack(trackIdParam(params.id), url.searchParams.get("files") === "true", userId);
  if (result === "not_found") fail(404, "not_found", "track not found");
  if (result === "read_only") {
    fail(409, "read_only", "this track lives in a read-only library folder; remove it there (e.g. in Lidarr)");
  }
  return json({ deleted: true });
});

function mimeForRange(trackMime: string): string {
  return trackMime || "audio/mp4";
}

/**
 * The file's size and its validators. The mtime is part of the ETag because Lidarr upgrades
 * and retags files in place — same track id, maybe even the same size, different bytes — and a
 * device resuming a cached partial download of the old file must not get the new one spliced on.
 */
function audioFileInfo(track: { id: number; filePath: string }): { size: number; etag: string; lastModified: string } {
  const stat = statSync(track.filePath);
  return {
    size: stat.size,
    etag: `"${track.id}-${stat.size}-${Math.trunc(stat.mtimeMs)}"`,
    lastModified: new Date(stat.mtimeMs).toUTCString(),
  };
}

/**
 * Audio bytes with full HTTP Range support — required for seeking on every client (ranges.ts).
 * `?pace=1`: for playing (or fetching ahead) rather than keeping — sent only somewhat faster
 * than it plays, so a skipped song does not go on filling the client's link, and an m4a without
 * the cover inside it, which keeps Chrome from starting (audio-head.ts). Its bytes differ from
 * the file's in that, so its ETag does too.
 */
on("GET", "/api/tracks/:id/stream", ({ req, params, url }) => {
  const track = getTrack(Number(params.id));
  if (!track) fail(404, "not_found", "track not found");
  if (!existsSync(track.filePath)) fail(410, "file_missing", "audio file is missing from disk");

  const { size, etag: fileTag, lastModified } = audioFileInfo(track);
  const pace = url.searchParams.get("pace") === "1" ? playbackPace(size, track.durationMs, audioHead(track.filePath, fileTag)) : undefined;
  const etag = pace ? fileTag.replace(/"$/, '-p"') : fileTag;
  return rangedFile(
    req,
    track.filePath,
    size,
    {
      "Content-Type": mimeForRange(track.mime),
      "Cache-Control": "private, max-age=3600",
      ETag: etag,
      "Last-Modified": lastModified,
    },
    etag,
    pace,
  );
});

on("HEAD", "/api/tracks/:id/stream", ({ params }) => {
  const track = getTrack(Number(params.id));
  if (!track) fail(404, "not_found", "track not found");
  if (!existsSync(track.filePath)) fail(410, "file_missing", "audio file is missing from disk");
  const { size, etag, lastModified } = audioFileInfo(track);
  return new Response(null, {
    status: 200,
    headers: {
      "Content-Type": mimeForRange(track.mime),
      "Accept-Ranges": "bytes",
      "Content-Length": String(size),
      ETag: etag,
      "Last-Modified": lastModified,
    },
  });
});

/**
 * A search result's audio, before (or instead of) downloading it: fetched by yt-dlp into a
 * short-lived cache (preview.ts, not the library) and served with Range. The web client's "Play"
 * on a song that is not in the library. 503 without yt-dlp; 502 `preview_failed` when YouTube
 * will not give the audio.
 */
on("GET", "/api/youtube/:videoId/audio", async ({ req, params }) => {
  const videoId = videoIdOf(params.videoId, "videoId");
  let status = await ytdlpAvailability();
  if (!status.available) status = await checkYtdlp();
  if (!status.available) fail(503, "ytdlp_unavailable", status.error ?? "yt-dlp is not available on this server");
  const audio = await previewFile(videoId);
  return rangedFile(req, audio.path, audio.size, { "Content-Type": audio.mime, "Cache-Control": "private, no-store" });
});

const IMAGE_TYPES: Record<string, string> = { png: "image/png", webp: "image/webp", gif: "image/gif" };

on("GET", "/api/tracks/:id/cover", ({ req, params }) => {
  const track = getTrack(trackIdParam(params.id));
  if (!track) fail(404, "not_found", "track not found");
  if (track.coverPath && existsSync(track.coverPath)) {
    // covers come from yt-dlp (jpg), a cover.jpg/.png beside the music, or embedded art
    const ext = track.coverPath.slice(track.coverPath.lastIndexOf(".") + 1).toLowerCase();
    return new Response(Bun.file(track.coverPath), {
      headers: { "Content-Type": IMAGE_TYPES[ext] ?? "image/jpeg", "Cache-Control": "private, max-age=86400" },
    });
  }
  // Fall back to proxying the YouTube thumbnail so clients can rely on our origin
  // (and so Android Automotive works without a second network path).
  if (track.thumbnailUrl) {
    return Response.redirect(track.thumbnailUrl, 307);
  }
  fail(404, "no_cover", "no cover art for this track");
});

// ---------------------------------------------------------------- search

/** Mark which search hits are already in the caller's library. */
function annotate(results: SearchResult[], userId: string): SearchResult[] {
  if (results.length === 0) return results;
  const ids = results.map((r) => r.videoId);
  const placeholders = ids.map(() => "?").join(",");
  const rows = db
    // a missing (temporarily absent) file is not "downloaded": offering the download again
    // lets it re-link to the same row
    .query(`SELECT id, video_id FROM tracks t WHERE missing = 0 AND ${inLibraryOf("t")} AND video_id IN (${placeholders})`)
    .all(userId, ...ids) as { id: number; video_id: string }[];
  const byVideo = new Map(rows.map((r) => [r.video_id, r.id]));
  return results.map((r) => {
    const trackId = byVideo.get(r.videoId) ?? null;
    return { ...r, downloaded: trackId !== null, trackId };
  });
}

on("GET", "/api/search", async ({ url, userId }) => {
  const query = url.searchParams.get("q") ?? "";
  // "?limit=abc" is NaN, which would clamp to NaN and slice nothing: an absent or
  // unreadable limit falls through to searchYtMusic's default (MOUSA_SEARCH_LIMIT)
  const requested = Number(url.searchParams.get("limit") || Number.NaN);
  const limit = Number.isFinite(requested) ? Math.min(40, Math.max(1, Math.trunc(requested))) : undefined;
  if (!query.trim()) return json({ query, results: [] });
  const results = await searchYtMusic(query, limit);
  return json({ query, results: annotate(results, userId) });
});

on("GET", "/api/suggest", async ({ url }) => {
  const query = url.searchParams.get("q") ?? "";
  return json({ suggestions: await suggest(query) });
});

// ---------------------------------------------------------------- discover

/** The Discover page's library shelves: this account's history, playlists and library. No network. */
on("GET", "/api/discover", ({ userId }) => json({ shelves: libraryShelves(userId) }));

/**
 * Its YouTube Music shelves, cached on the server. Fails soft: with YouTube out of reach this is
 * still a 200, with no shelves and the reason in `error`.
 */
on("GET", "/api/discover/youtube", async ({ userId }) => json(await youtubeShelves(userId)));

const YT_PLAYLIST_ID = /^[A-Za-z0-9_-]{2,120}$/;

/** The tracks of a YouTube Music album, playlist or radio, marked with what is already downloaded. */
on("GET", "/api/discover/list", async ({ url, userId }) => {
  const playlistId = (url.searchParams.get("playlistId") ?? "").trim();
  if (!YT_PLAYLIST_ID.test(playlistId)) fail(400, "invalid_field", "playlistId must be a YouTube playlist id");
  const rawVideo = url.searchParams.get("videoId");
  const videoId = rawVideo ? videoIdOf(rawVideo, "videoId") : null;
  const items = await youtubeList(playlistId, videoId, userId);
  if (!items) fail(502, "youtube_unavailable", "YouTube Music could not be reached");
  return json({ playlistId, items });
});

/** A moods & genres page: shelves of YouTube Music playlists. */
on("GET", "/api/discover/mood", async ({ url, userId }) => {
  const params = (url.searchParams.get("params") ?? "").trim();
  if (!/^[A-Za-z0-9_%=-]{4,300}$/.test(params)) fail(400, "invalid_field", "params must be a moods & genres id");
  const page = await moodPage(params, userId);
  if (!page) fail(502, "youtube_unavailable", "YouTube Music could not be reached");
  return json(page);
});

// ---- discover playlists (server/src/discover-playlists.ts) ----

/**
 * Popular Spotify and YouTube Music playlists, as shelves of cards. Its own request (Discover
 * loads it after the rest), cached for hours; a source that fails just has no shelves.
 */
on("GET", "/api/discover/playlists", async ({ userId }) =>
  // the same cached playlists for everyone, put in this account's order
  json({ shelves: rankForTaste(await popularPlaylistShelves(), tasteOf(userId)) }),
);

// ---- taste and Rewind (server/src/genres.ts, server/src/rewind.ts): this account's own only ----

/** The genres this account listens to, as Home shows them. */
on("GET", "/api/taste", ({ userId }) => json(tasteOf(userId)));

/** This account's listening over a period: top songs, artists, genres, when it listens. */
on("GET", "/api/rewind", ({ url, userId }) => {
  const raw = url.searchParams.get("range") ?? "year";
  if (!REWIND_RANGES.includes(raw as RewindRange)) fail(400, "invalid_field", `range must be one of ${REWIND_RANGES.join(", ")}`);
  return json(rewind(userId, raw as RewindRange, { tzOffsetMin: intParam(url, "tz", 0) }));
});

/** One of them for a preview: its tracks, marked with what this account already has. */
on("GET", "/api/discover/playlists/:source/:id", async ({ params, userId }) => {
  const source = params.source as PlaylistSource;
  if (source !== "spotify" && source !== "youtube") fail(400, "invalid_field", "source must be spotify or youtube");
  if (!isPlaylistId(source, params.id ?? "")) fail(400, "invalid_field", `id is not a ${source} playlist id`);
  const detail = await playlistDetail(source, params.id ?? "", userId);
  if (!detail) fail(502, "playlist_unavailable", `that ${source === "spotify" ? "Spotify" : "YouTube"} playlist could not be read`);
  return json(detail);
});

// ---------------------------------------------------------------- downloads

/** A YouTube video id: 11 characters of base64url. Anything else would only fail in yt-dlp. */
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

function videoIdOf(value: unknown, field: string): string {
  const videoId = asString(value, field).trim();
  if (!VIDEO_ID.test(videoId)) fail(400, "invalid_field", `${field} must be an 11-character YouTube video id`);
  return videoId;
}

on("POST", "/api/downloads", async ({ req, userId }) => {
  const body = await readJson(req);
  const playlistId = body.playlistId === undefined || body.playlistId === null ? null : asInt(body.playlistId, "playlistId");
  // only into the caller's own playlist; otherwise the track would silently go nowhere
  if (playlistId !== null && !getPlaylist(userId, playlistId)) fail(404, "not_found", "playlist not found");

  const videoIdsRaw = body.videoIds;
  const items: { videoId: string; title?: string; artist?: string; thumbnailUrl?: string | null; playlistId: number | null; userId: string }[] = [];

  if (Array.isArray(videoIdsRaw)) {
    for (const entry of videoIdsRaw) {
      if (typeof entry === "string") items.push({ videoId: videoIdOf(entry, "videoIds[]"), playlistId, userId });
      else if (entry && typeof entry === "object") {
        const obj = entry as Record<string, unknown>;
        items.push({
          videoId: videoIdOf(obj.videoId, "videoIds[].videoId"),
          title: typeof obj.title === "string" ? obj.title : undefined,
          artist: typeof obj.artist === "string" ? obj.artist : undefined,
          thumbnailUrl: typeof obj.thumbnailUrl === "string" ? obj.thumbnailUrl : null,
          playlistId,
          userId,
        });
      } else fail(400, "invalid_field", "videoIds[] must be video id strings or { videoId } objects");
    }
  }

  if (items.length === 0 && typeof body.query === "string" && body.query.trim()) {
    const results = await searchYtMusic(body.query, 1);
    const top = results[0];
    if (!top) fail(404, "no_match", `no YouTube Music result for "${body.query}"`);
    items.push({
      videoId: top.videoId,
      title: top.title,
      artist: top.artist,
      thumbnailUrl: top.thumbnailUrl,
      playlistId,
      userId,
    });
  }

  if (items.length === 0) fail(400, "invalid_body", "provide videoIds, or a query");

  // Tracks already in the library need no yt-dlp, so refuse only when something would
  // actually have to be downloaded — and before anything is linked or queued.
  if (items.some((item) => !getTrackByVideoId(item.videoId))) {
    let status = await ytdlpAvailability();
    // it may have been installed since the last probe
    if (!status.available) status = await checkYtdlp();
    if (!status.available) fail(503, "ytdlp_unavailable", status.error ?? "yt-dlp is not available on this server");
  }
  // songs already on the server need no job: they go straight into the caller's library
  const inLibrary = items.flatMap((item) => {
    const track = getTrackByVideoId(item.videoId);
    return track ? [{ videoId: item.videoId, trackId: track.id }] : [];
  });
  const jobs = enqueueDownloads(items);
  return json({ jobs, inLibrary });
});

on("GET", "/api/downloads", ({ url, userId }) => {
  const status = (url.searchParams.get("status") ?? "all") as DownloadStatus | "all";
  return json({ jobs: listJobs(userId, status), active: activeCount(userId) });
});

on("DELETE", "/api/downloads/:id", ({ params, userId }) => {
  const ok = cancelJob(Number(params.id), userId);
  if (!ok) fail(404, "not_found", "download not found");
  return json({ deleted: true });
});

on("POST", "/api/downloads/clear", async ({ req, userId }) => {
  const body = await readJson(req);
  const status = (body.status as DownloadStatus | "all" | undefined) ?? "all";
  return json({ cleared: clearJobs(userId, status) });
});

// ---------------------------------------------------------------- playlists

on("GET", "/api/playlists", ({ userId }) => json({ playlists: listPlaylists(userId) }));

on("POST", "/api/playlists", async ({ req, userId }) => {
  const body = await readJson(req);
  const name = asString(body.name ?? "New playlist", "name");
  const trackIds = Array.isArray(body.trackIds) ? (body.trackIds as unknown[]).map((v) => asInt(v, "trackIds[]")) : [];
  const playlist = createPlaylist(userId, {
    name,
    description: typeof body.description === "string" ? body.description : null,
    trackIds,
  });
  return json(playlist, { status: 201 });
});

on("GET", "/api/playlists/:id", ({ params, userId }) => {
  const playlist = getPlaylist(userId, Number(params.id));
  // not mine: a followed or shared playlist opens read-only (404 when it is not visible to me)
  if (!playlist) {
    const shared = social.getVisiblePlaylistWithTracks(userId, Number(params.id));
    if (!shared) fail(404, "not_found", "playlist not found");
    return json(shared);
  }
  // addedAt[i]: when tracks[i] went into this playlist
  return json({ playlist, tracks: getPlaylistTracks(playlist.id), addedAt: getPlaylistAddedAt(playlist.id) });
});

on("PATCH", "/api/playlists/:id", async ({ req, params, userId }) => {
  const body = await readJson(req);
  const playlist = updatePlaylist(userId, Number(params.id), {
    name: typeof body.name === "string" ? body.name : undefined,
    description: body.description === undefined ? undefined : body.description === null ? null : asString(body.description, "description"),
  });
  if (!playlist) fail(404, "not_found", "playlist not found");
  return json(playlist);
});

on("DELETE", "/api/playlists/:id", ({ params, userId }) => {
  if (!deletePlaylist(userId, Number(params.id))) fail(404, "not_found", "playlist not found");
  removePlaylistCover(Number(params.id));
  return json({ deleted: true });
});

// ---- playlist covers (server/src/playlist-covers.ts) ----

/** The image itself is the body (the client scales it down and re-encodes it first). Answers the playlist. */
on("POST", "/api/playlists/:id/cover", async ({ req, params, userId }) => {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_COVER_BYTES) {
    fail(413, "too_large", `a cover can be at most ${MAX_COVER_BYTES / 1024 / 1024} MB`);
  }
  return json(await setPlaylistCover(userId, Number(params.id), new Uint8Array(await req.arrayBuffer())));
});

/** The custom cover's bytes. A new upload changes `?v=` in cover_url, so a URL's bytes never change. */
on("GET", "/api/playlists/:id/cover", async ({ params, userId }) => {
  const file = await playlistCoverFile(userId, Number(params.id));
  if (!file) fail(404, "not_found", "this playlist has no custom cover");
  return new Response(Bun.file(file.path), {
    headers: { "Content-Type": file.mime, "Cache-Control": "private, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" },
  });
});

/** Back to the source's picture (an imported playlist) or none. Answers the playlist. */
on("DELETE", "/api/playlists/:id/cover", ({ params, userId }) => json(resetPlaylistCover(userId, Number(params.id))));

on("POST", "/api/playlists/:id/tracks", async ({ req, params, userId }) => {
  const body = await readJson(req);
  const playlistId = Number(params.id);
  if (!getPlaylist(userId, playlistId)) fail(404, "not_found", "playlist not found");
  if (!Array.isArray(body.trackIds)) fail(400, "invalid_body", "trackIds must be an array");
  const trackIds = (body.trackIds as unknown[]).map((v) => asInt(v, "trackIds[]"));
  const position = body.position === undefined || body.position === null ? null : asInt(body.position, "position");
  return json(addTracksToPlaylist(userId, playlistId, trackIds, position));
});

on("DELETE", "/api/playlists/:id/tracks/:trackId", ({ params, userId }) => {
  // owner only (a followed playlist is somebody else's)
  if (!getPlaylist(userId, Number(params.id))) fail(404, "not_found", "playlist not found");
  const ok = removeTrackFromPlaylist(Number(params.id), Number(params.trackId));
  if (!ok) fail(404, "not_found", "track is not in that playlist");
  return json({ deleted: true });
});

on("PUT", "/api/playlists/:id/order", async ({ req, params, userId }) => {
  const body = await readJson(req);
  if (!Array.isArray(body.trackIds)) fail(400, "invalid_body", "trackIds must be an array");
  const ordered = (body.trackIds as unknown[]).map((v) => asInt(v, "trackIds[]"));
  if (!reorderPlaylist(userId, Number(params.id), ordered)) fail(404, "not_found", "playlist not found");
  return json({ ok: true });
});

// ---- friends & sharing ----
// Documented in docs/API.md ("Friends & sharing"). Logic and access rules live in social.ts.

function playlistIdParam(raw: string | undefined): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id < 1) fail(404, "not_found", "playlist not found");
  return id;
}

on("GET", "/api/people", ({ url, userId }) => json({ people: social.listPeople(userId, url.searchParams.get("q") ?? "") }));

on("GET", "/api/friends", ({ userId }) => json(social.listFriends(userId)));

on("POST", "/api/friends/requests", async ({ req, userId }) => {
  const body = await readJson(req);
  const target = {
    userId: body.userId === undefined || body.userId === null ? undefined : asString(body.userId, "userId"),
    email: body.email === undefined || body.email === null ? undefined : asString(body.email, "email"),
  };
  if (!target.userId && !target.email) fail(400, "invalid_body", "pass userId or email");
  const result = social.requestFriend(userId, target);
  // the other side's open apps show the request (or the new friend) without a reload
  player.notifyFriends(userId, result.person.id);
  return json(result, { status: 201 });
});

on("POST", "/api/friends/requests/:id/accept", ({ params, userId }) => {
  const parties = social.requestParties(Number(params.id));
  if (!social.acceptRequest(userId, Number(params.id))) fail(404, "not_found", "no such request for you to accept");
  if (parties) player.notifyFriends(...parties);
  return json({ ok: true });
});

const declineRequest: Handler = ({ params, userId }) => {
  const parties = social.requestParties(Number(params.id));
  if (!social.dropRequest(userId, Number(params.id))) fail(404, "not_found", "no such pending request");
  if (parties) player.notifyFriends(...parties);
  return json({ ok: true });
};
on("POST", "/api/friends/requests/:id/decline", declineRequest);
on("DELETE", "/api/friends/requests/:id", declineRequest);

on("DELETE", "/api/friends/:userId", ({ params, userId }) => {
  if (!social.unfriend(userId, params.userId as string)) fail(404, "not_found", "you are not friends");
  player.notifyFriends(userId, params.userId as string);
  return json({ ok: true });
});

on("PATCH", "/api/playlists/:id/visibility", async ({ req, params, userId }) => {
  const body = await readJson(req);
  if (!social.isVisibility(body.visibility)) fail(400, "invalid_field", "visibility must be private, friends or network");
  const playlist = social.setVisibility(userId, playlistIdParam(params.id), body.visibility);
  if (!playlist) fail(404, "not_found", "playlist not found");
  return json(playlist);
});

on("GET", "/api/shared/playlists", ({ userId }) => json({ playlists: social.listShared(userId) }));

on("GET", "/api/shared/playlists/:id", ({ params, userId }) => {
  const shared = social.getVisiblePlaylistWithTracks(userId, playlistIdParam(params.id));
  if (!shared) fail(404, "not_found", "playlist not found");
  return json(shared);
});

on("POST", "/api/shared/playlists/:id/follow", ({ params, userId }) => {
  if (!social.follow(userId, playlistIdParam(params.id))) fail(404, "not_found", "playlist not found");
  return json({ following: true });
});

on("DELETE", "/api/shared/playlists/:id/follow", ({ params, userId }) => {
  social.unfollow(userId, playlistIdParam(params.id));
  return json({ following: false });
});

on("POST", "/api/shared/playlists/:id/copy", async ({ req, params, userId }) => {
  const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
  const copy = social.copyPlaylist(userId, playlistIdParam(params.id), typeof body.name === "string" ? body.name : undefined);
  if (!copy) fail(404, "not_found", "playlist not found");
  return json(copy, { status: 201 });
});

on("GET", "/api/users/:id/playlists", ({ params, userId }) => {
  const id = params.id as string;
  const person = social.listPeople(userId).find((p) => p.id === id) ?? null;
  if (id !== userId && !person) fail(404, "not_found", "no such person");
  return json({ person, playlists: social.listUserPlaylists(userId, id) });
});

// ---- song gifts ----
// Documented in docs/API.md ("Song gifts"). Logic and rules live in gifts.ts; the other side
// hears about each change live (`event: gifts` on /api/player/events).

function giftIdParam(raw: string | undefined): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id < 1) fail(404, "not_found", "gift not found");
  return id;
}

on("GET", "/api/gifts", ({ url, userId }) => json(gifts.listGifts(userId, url.searchParams.get("with"))));

on("POST", "/api/gifts", async ({ req, userId }) => {
  const gift = gifts.sendGift(userId, await readJson(req));
  player.notifyGifts(gift.to.id, { type: "received", giftId: gift.id, by: gift.from });
  return json(gift, { status: 201 });
});

on("POST", "/api/gifts/:id/open", ({ params, userId }) => {
  const opened = gifts.openGift(userId, giftIdParam(params.id));
  if (!opened) fail(404, "not_found", "gift not found");
  const { gift, firstOpen } = opened;
  if (firstOpen) player.notifyGifts(gift.from.id, { type: "opened", giftId: gift.id, by: gift.to });
  return json(gift);
});

on("PUT", "/api/gifts/:id/reaction", async ({ req, params, userId }) => {
  const id = giftIdParam(params.id);
  const body = await readJson(req);
  if (!("emoji" in body)) fail(400, "invalid_field", "emoji must be one emoji, or null");
  const reacted = gifts.reactToGift(userId, id, body.emoji);
  if (!reacted) fail(404, "not_found", "gift not found");
  const { gift, firstOpen, changed } = reacted;
  if (firstOpen) player.notifyGifts(gift.from.id, { type: "opened", giftId: gift.id, by: gift.to });
  if (changed) player.notifyGifts(gift.from.id, { type: "reacted", giftId: gift.id, by: gift.to });
  return json(gift);
});

on("DELETE", "/api/gifts/:id", ({ params, userId }) => {
  const result = gifts.unsendGift(userId, giftIdParam(params.id));
  if (result === "not_found") fail(404, "not_found", "gift not found");
  if (result === "opened") fail(409, "already_opened", "it was already opened");
  player.notifyGifts(result.recipientId, { type: "unsent", giftId: Number(params.id), by: personRef(userId) });
  return json({ ok: true });
});

// ---------------------------------------------------------------- offline sync

/**
 * What a device keeps to open this account's playlists without the server: every playlist
 * (track ids in order) and each track they hold, once, in one answer instead of a request
 * per playlist. `?library=1` adds the whole library.
 */
on("GET", "/api/sync/manifest", ({ url, userId }) => {
  const library = url.searchParams.get("library");
  const includeLibrary = library !== null && !["0", "false", "no"].includes(library.toLowerCase());
  return json(syncManifest(userId, includeLibrary));
});

// ---------------------------------------------------------------- spotify import

/** A match the reviewer settled on (auto-matched or picked from the alternatives). */
interface ImportSelection {
  position: number;
  match: SearchResult;
}

/** Keep only selections that name a real YouTube target, so a malformed body cannot queue junk. */
function readSelections(body: Record<string, unknown>): ImportSelection[] {
  const raw = body.selections;
  if (!Array.isArray(raw)) return [];
  const out: ImportSelection[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const { position, match } = entry as { position?: unknown; match?: unknown };
    if (typeof position !== "number" || !match || typeof match !== "object") continue;
    const videoId = (match as { videoId?: unknown }).videoId;
    if (typeof videoId !== "string" || !/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) continue;
    out.push({ position, match: match as SearchResult });
  }
  return out;
}

/**
 * Match the playlist's tracks against YouTube.
 *
 * Anything the reviewer already settled on is taken as given — that is what makes
 * an import land the tracks the user just reviewed instead of re-deciding them,
 * and it is why a reviewed import needs no yt-dlp work at all.
 */
async function buildImportPreview(
  refs: { position: number; title: string; artist: string; album: string | null; durationMs: number | null }[],
  selections: ImportSelection[] = [],
): Promise<ImportTrack[]> {
  const chosen = new Map(selections.map((selection) => [selection.position, selection.match]));
  const remaining = refs.filter((ref) => !chosen.has(ref.position));
  const matches = remaining.length > 0 ? await matchTracks(remaining, 3) : new Map<number, MatchResult>();
  const out: ImportTrack[] = [];
  for (const ref of refs) {
    const picked = chosen.get(ref.position);
    const result: MatchResult = picked
      ? { match: picked, confidence: 1, alternatives: [], unmatched: false }
      : (matches.get(ref.position) ?? { match: null, confidence: 0, alternatives: [], unmatched: true });
    const existing = result.match ? getTrackByVideoId(result.match.videoId) : null;
    const status: ImportTrack["status"] = existing
      ? "already-in-library"
      : result.match
        ? "matched"
        : result.alternatives.length > 0
          ? "ambiguous"
          : "unmatched";
    out.push({
      position: ref.position,
      title: ref.title,
      artist: ref.artist,
      album: ref.album,
      durationMs: ref.durationMs,
      status,
      confidence: result.confidence,
      match: result.match,
      alternatives: result.alternatives,
      trackId: existing?.id ?? null,
    });
  }
  return out;
}

/**
 * A link we cannot read is a bad request, not a server fault — without this it
 * would surface as a 500 "internal_error" and a stack trace in the log.
 */
async function readSpotifyLink(input: string): Promise<ResolvedSpotifyPlaylist> {
  try {
    return await resolveSpotifyPlaylist(input);
  } catch (err) {
    if (err instanceof SpotifyInputError) fail(400, "unreadable_link", err.message);
    throw err;
  }
}

on("GET", "/api/import/spotify/preview", async ({ url }) => {
  const target = url.searchParams.get("url") ?? url.searchParams.get("q") ?? "";
  if (!target.trim()) fail(400, "invalid_request", "pass ?url=https://open.spotify.com/playlist/...");
  const resolved = await readSpotifyLink(target);
  const tracks = await buildImportPreview(resolved.tracks);
  return json({
    name: resolved.name,
    description: resolved.description,
    coverUrl: resolved.coverUrl,
    sourceUrl: resolved.sourceUrl,
    via: resolved.via,
    truncated: resolved.truncated,
    truncatedReason: resolved.truncatedReason ?? null,
    total: tracks.length,
    matched: tracks.filter((t) => t.status === "matched" || t.status === "already-in-library").length,
    relativeUrl: resolved.sourceUrl,
    tracks,
  });
});

/**
 * Create the playlist, link what we already have, queue the rest.
 *
 * The playlist is only created once there is something to put in it, and the
 * reviewed selections decide the matches, so "Import N tracks" produces a
 * playlist holding those N tracks.
 */
async function runImport(
  userId: string,
  resolved: ResolvedSpotifyPlaylist,
  nameOverride?: string | null,
  selections: ImportSelection[] = [],
): Promise<{
  playlist: ReturnType<typeof createPlaylist>;
  matched: number;
  enqueued: number;
  alreadyInLibrary: number;
  unmatched: ImportTrack[];
}> {
  if (resolved.tracks.length === 0) fail(400, "empty_playlist", "that playlist has no tracks we could read");

  const name = nameOverride?.trim() || resolved.name;

  const preview = await buildImportPreview(resolved.tracks, selections);

  // Either we already have the track, or we have a match to download. If neither is
  // true for the whole playlist, say so — an empty playlist named after the source is
  // worse than a message ("imported it and nothing happened").
  const linked = preview.filter((entry) => entry.trackId !== null);
  const toQueue = preview
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => entry.trackId === null && entry.match !== null);
  if (linked.length === 0 && toQueue.length === 0) {
    fail(
      400,
      "nothing_to_import",
      "none of those tracks could be matched — pick a match for the ones that need review, " +
        "or paste an Exportify CSV (exportify.net) instead",
    );
  }
  // same rule as POST /api/downloads: refuse before touching any playlist, and only when
  // something would actually have to be downloaded
  if (toQueue.length > 0) {
    const status = await ytdlpAvailability();
    if (!status.available) fail(503, "ytdlp_unavailable", status.error ?? "yt-dlp is not available on this server");
  }

  // Re-importing the same source updates the existing playlist instead of duplicating
  // it. Pasted lists have no URL, so they fall back to matching on name + source.
  let playlist = resolved.sourceUrl ? findPlaylistBySource(userId, resolved.sourceUrl) : null;
  if (!playlist) playlist = findPlaylistByName(userId, name, resolved.source);
  if (!playlist) {
    playlist = createPlaylist(userId, {
      name,
      description: resolved.description,
      coverUrl: resolved.coverUrl,
      source: resolved.source,
      sourceUrl: resolved.sourceUrl,
    });
  }

  const existingIds = linked.map((entry) => entry.trackId as number);
  // The Spotify side is the clean metadata: its title/artist/album become the track's
  // tags instead of the raw YouTube title ("… (Official Video) ft. …"), which only
  // fills in when the reference is missing a field.
  const toDownload: Parameters<typeof enqueueDownloads>[0] = toQueue.map(({ entry, index }) => {
    const match = entry.match as SearchResult;
    const artist = entry.artist ? libraryArtist(entry.artist, entry.title) : "";
    return {
      videoId: match.videoId,
      title: entry.title || match.title,
      artist: artist || match.artist,
      thumbnailUrl: match.thumbnailUrl,
      hintTitle: entry.title || null,
      hintArtist: artist || null,
      hintAlbum: entry.album || null,
      playlistId: playlist.id,
      position: index,
      userId,
    };
  });

  if (existingIds.length > 0) addTracksToPlaylist(userId, playlist.id, existingIds);
  if (toDownload.length > 0) enqueueDownloads(toDownload);

  const unmatched = preview.filter((t) => t.status === "unmatched" || t.status === "ambiguous");
  log(
    "import",
    `${name}: ${preview.length} tracks (${resolved.via}${resolved.truncated ? ", truncated" : ""}), ` +
      `${toDownload.length} queued, ${existingIds.length} already here, ${unmatched.length} need review`,
  );

  return {
    playlist: getPlaylist(userId, playlist.id) as ReturnType<typeof createPlaylist>,
    matched: linked.length + toDownload.length,
    enqueued: toDownload.length,
    alreadyInLibrary: existingIds.length,
    unmatched,
  };
}

on("POST", "/api/import/spotify", async ({ req, userId }) => {
  const body = await readJson(req);

  if (typeof body.text === "string" && body.text.trim()) {
    const refs = parsePastedText(body.text);
    if (refs.length === 0) fail(400, "no_tracks", "could not read any tracks from that text");
    return json(
      await runImport(userId, {
        name: typeof body.name === "string" ? body.name : "Imported playlist",
        description: null,
        coverUrl: null,
        sourceUrl: null,
        source: "spotify",
        via: "pasted",
        truncated: false,
        tracks: refs,
      }),
    );
  }

  if (typeof body.url === "string" && body.url.trim()) {
    const resolved = await readSpotifyLink(body.url);
    const name = typeof body.name === "string" ? body.name : null;
    return json(await runImport(userId, resolved, name, readSelections(body)));
  }

  if (typeof body.query === "string" && body.query.trim()) {
    if (!hasSpotifyCredentials()) {
      fail(
        400,
        "spotify_search_unavailable",
        "searching Spotify by name needs SPOTIFY_CLIENT_ID/SPOTIFY_CLIENT_SECRET. " +
          "Paste the playlist link instead, or start the server with those variables set.",
      );
    }
    const found = await searchSpotifyPlaylist(body.query);
    if (!found) fail(404, "not_found", `no Spotify playlist matched "${body.query}"`);
    return json(await runImport(userId, found));
  }

  fail(400, "invalid_body", "provide { url }, { text } or { query }");
});

on("POST", "/api/import/spotify/text", async ({ req, userId }) => {
  const body = await readJson(req);
  const text = asString(body.text ?? "", "text");
  const refs = parsePastedText(text);
  if (refs.length === 0) fail(400, "no_tracks", "could not read any tracks from that text");
  return json(
    await runImport(userId, {
      name: typeof body.name === "string" ? body.name : "Imported playlist",
      description: null,
      coverUrl: null,
      sourceUrl: null,
      source: "spotify",
      via: "pasted",
      truncated: false,
      tracks: refs,
    }),
  );
});

// ---------------------------------------------------------------- whole-playlist imports

/**
 * A whole playlist (hundreds or thousands of tracks) as a background job that matches it
 * a batch at a time (imports.ts). Creating one only reads the list; the rest happens in
 * the worker, and the client polls the job. Jobs are per account: another account's id
 * is not found.
 */

/** `:id` of an import job; anything that is not a row id is simply not found. */
function jobIdParam(raw: string | undefined): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id < 1) fail(404, "not_found", "import not found");
  return id;
}

/** Reading a Spotify source failed: say whose fault, and what to do about it. */
function spotifyFailure(err: unknown): never {
  if (err instanceof SpotifyInputError) fail(400, "invalid_link", err.message);
  if (err instanceof SpotifyReconnectError) fail(400, "spotify_not_connected", err.message);
  if (err instanceof SpotifyApiError) {
    if (err.status === 403) fail(403, "not_allowlisted", err.message);
    fail(502, "spotify_error", err.message);
  }
  throw err;
}

on("POST", "/api/import/jobs", async ({ req, userId }) => {
  const body = await readJson(req);
  const name = typeof body.name === "string" ? body.name : null;
  let resolved: ResolvedSpotifyPlaylist;
  let source: "spotify" | "liked" | "pasted";
  let sourceKey: string;

  if (typeof body.text === "string" && body.text.trim()) {
    source = "pasted";
    sourceKey = pastedSourceKey(body.text);
    const active = findActiveImportJob(userId, sourceKey);
    if (active) return json({ job: active });
    const refs = parsePastedText(body.text);
    if (refs.length === 0) fail(400, "empty_playlist", "could not read any tracks from that text");
    resolved = {
      name: name?.trim() || "Imported playlist",
      description: null,
      coverUrl: null,
      sourceUrl: null,
      source: "spotify",
      via: "pasted",
      truncated: false,
      tracks: refs,
    };
  } else if (body.likedSongs === true) {
    source = "liked";
    sourceKey = "liked";
    const active = findActiveImportJob(userId, sourceKey);
    if (active) return json({ job: active });
    if (!spotifyConnectConfigured() || !isSpotifyConnected(userId)) {
      fail(400, "spotify_not_connected", "connect Spotify to import your Liked Songs");
    }
    resolved = await readLikedSongs(userId).catch(spotifyFailure);
  } else if (typeof body.url === "string" && body.url.trim()) {
    source = "spotify";
    const ref = await readSpotifyRef(body.url).catch(spotifyFailure);
    sourceKey = canonicalUrl(ref);
    // An earlier import of this link that got only the embed's first 100 tracks (active or
    // done): with Spotify connected now, the whole list may be readable (a playlist this
    // account owns or collaborates on). Then the rest is added to that job, 200 with
    // `upgraded: true`, instead of the job being returned as it is or started over.
    const partial = spotifyConnectConfigured() && isSpotifyConnected(userId) ? findEmbedTruncatedJob(userId, sourceKey) : null;
    // checked before reading the list: re-submitting a running import costs nothing
    const active = findActiveImportJob(userId, sourceKey);
    if (active && !partial) return json({ job: active });
    resolved = await resolveSpotifyForUser(userId, ref).catch(spotifyFailure);
    if (partial && resolved.via === "api" && resolved.tracks.length > 0) {
      const upgraded = upgradeImportJob(userId, partial.id, resolved);
      if (upgraded !== "not_found") return json({ ...upgraded, upgraded: true });
    }
    // still only partly readable: the running job as before, or a fresh import of a done one
    if (active) return json({ job: active });
  } else if (typeof body.youtubePlaylistId === "string" && body.youtubePlaylistId.trim()) {
    // ---- discover playlists: a YouTube Music playlist from Discover (server/src/discover-playlists.ts)
    const id = body.youtubePlaylistId.trim();
    source = "pasted";
    sourceKey = `youtube:${id}`;
    const active = findActiveImportJob(userId, sourceKey);
    if (active) return json({ job: active });
    const found = await resolveYoutubePlaylist(id);
    if (!found) fail(502, "playlist_unavailable", "that YouTube playlist could not be read");
    resolved = found;
  } else {
    fail(400, "invalid_body", "provide { url }, { text }, { youtubePlaylistId } or { likedSongs: true }");
  }

  if (resolved.tracks.length === 0) fail(400, "empty_playlist", "that playlist has no tracks we could read");
  return json({ job: createImportJob({ userId, resolved, source, sourceKey, name }) }, { status: 201 });
});

on("GET", "/api/import/jobs", ({ userId }) => json({ jobs: listImportJobs(userId) }));

const TRACK_FILTERS: TrackFilter[] = ["review", "all", "failed"];

on("GET", "/api/import/jobs/:id", ({ params, url, userId }) => {
  const job = getImportJob(userId, jobIdParam(params.id));
  if (!job) fail(404, "not_found", "import not found");
  const filter = (url.searchParams.get("tracks") ?? "review") as TrackFilter;
  if (!TRACK_FILTERS.includes(filter)) fail(400, "invalid_field", "tracks must be review, all or failed");
  const offset = Math.max(0, intParam(url, "offset", 0));
  const limit = Math.min(500, Math.max(1, intParam(url, "limit", 200)));
  const { tracks, total } = listImportJobTracks(job.id, filter, offset, limit);
  return json({ job, tracks, tracksTotal: total });
});

for (const [action, run] of [
  ["pause", pauseImportJob],
  ["resume", resumeImportJob],
  ["cancel", cancelImportJob],
] as const) {
  on("POST", `/api/import/jobs/:id/${action}`, ({ params, userId }) => {
    const job = run(userId, jobIdParam(params.id));
    if (!job) fail(404, "not_found", "import not found");
    return json({ job });
  });
}

on("POST", "/api/import/jobs/:id/pick", async ({ req, params, userId }) => {
  const id = jobIdParam(params.id);
  const body = await readJson(req);
  const position = asInt(body.position, "position");
  const choice =
    body.skip === true
      ? { skip: true as const }
      : body.videoId !== undefined
        ? { videoId: videoIdOf(body.videoId, "videoId") }
        : fail(400, "invalid_body", "provide { position, videoId } or { position, skip: true }");
  const result = pickImportTrack(userId, id, position, choice);
  if (result === "not_found") fail(404, "not_found", "import not found");
  if (result === "no_track") fail(400, "invalid_field", `this import has no track at position ${position}`);
  return json(result);
});

on("POST", "/api/import/jobs/:id/extend", async ({ req, params, userId }) => {
  const id = jobIdParam(params.id);
  const body = await readJson(req);
  const text = asString(body.text ?? "", "text");
  const refs = parsePastedText(text);
  if (refs.length === 0) fail(400, "empty_playlist", "could not read any tracks from that text");
  const result = extendImportJob(userId, id, refs);
  if (result === "not_found") fail(404, "not_found", "import not found");
  if (result === "mismatch") {
    fail(400, "invalid_field", "that list does not start like this playlist — export the same playlist with Exportify");
  }
  return json(result);
});

on("DELETE", "/api/import/jobs/:id", ({ params, userId }) => {
  const result = deleteImportJob(userId, jobIdParam(params.id));
  if (result === "not_found") fail(404, "not_found", "import not found");
  if (result === "active") fail(409, "job_active", "pause or cancel the import before deleting it");
  return json({ deleted: true });
});

// ---------------------------------------------------------------- connect spotify

/** A browser navigation (connect, callback) answers with a redirect, never a JSON error page. */
function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { Location: location, "Cache-Control": "no-store" } });
}

on("GET", "/api/spotify/status", ({ req, userId }) => json(spotifyStatus(userId, browserOrigin(req))));

on("GET", "/api/spotify/connect", ({ req, user }) => {
  if (!user || user.isAnonymous) return redirect("/?spotify_error=sign_in_required");
  if (!spotifyConnectConfigured()) return redirect("/?spotify_error=not_configured");
  return redirect(beginSpotifyConnect(user.id, browserOrigin(req)));
});

/**
 * Spotify sends the browser back here. Public (no session, no MOUSA_TOKEN): the PKCE state
 * stored at /connect is the credential, bound to the account that started the sign-in.
 */
on("GET", "/api/spotify/callback", async ({ req, url }) => {
  const outcome = await finishSpotifyConnect(url.searchParams);
  const target = outcome.error ? `/?spotify_error=${outcome.error}` : "/?spotify=connected";
  // back to the address the sign-in started from (127.0.0.1 stands in for localhost at Spotify)
  const back = outcome.returnOrigin && outcome.returnOrigin !== browserOrigin(req) ? outcome.returnOrigin : "";
  return redirect(`${back}${target}`);
});

on("DELETE", "/api/spotify/link", ({ userId }) => {
  disconnectSpotify(userId);
  return json({ connected: false });
});

on("GET", "/api/spotify/playlists", async ({ url, userId }) => {
  if (!spotifyConnectConfigured() || !isSpotifyConnected(userId)) {
    fail(400, "spotify_not_connected", "connect Spotify first");
  }
  const offset = Math.max(0, intParam(url, "offset", 0));
  const limit = Math.min(50, Math.max(1, intParam(url, "limit", 50)));
  return json(await listSpotifyPlaylists(userId, offset, limit).catch(spotifyFailure));
});

// ---------------------------------------------------------------- player

on("GET", "/api/player", ({ userId }) => json(player.getState(userId)));

/** Header values are ASCII: the client percent-encodes the name. */
function decodeName(value: string | null): string | null {
  if (value === null) return null;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** The device a player command came from (X-Mousa-Device / X-Mousa-Device-Name), if it said. */
function callerDevice(req: Request): DeviceInfo | null {
  return player.cleanDevice(req.headers.get("X-Mousa-Device"), decodeName(req.headers.get("X-Mousa-Device-Name")));
}

/**
 * How often an open event stream gets a `ping` event. A real event rather than an SSE comment,
 * because EventSource hides comments from JavaScript: a client that hears nothing for a few
 * pings knows the stream died (a phone switching networks often leaves it open but silent).
 */
const SSE_PING_MS = 15_000;

/**
 * The player's event stream: `hello` (the current web client's build) and `state` with the
 * full PlayerState on open, `state` on every change, `clock` (the position heartbeat, no
 * queue) while playing, `devices` when a device opens or closes the player, and `ping` to show
 * it is alive.
 */
on("GET", "/api/player/events", ({ req, url, userId }) => {
  const encoder = new TextEncoder();
  let unsubscribe: (() => void) | null = null;
  let ping: ReturnType<typeof setInterval> | null = null;
  let closed = false;
  let close: () => void = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      // the abort signal, cancel() and a failed write can each end the stream: tear down once
      close = () => {
        if (closed) return;
        closed = true;
        unsubscribe?.();
        unsubscribe = null;
        if (ping) clearInterval(ping);
        ping = null;
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };
      const write = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          close(); // client went away
        }
      };
      const event = (name: string, data: unknown) => write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
      const send = (frame: player.PlayerFrame) => {
        if (frame.kind === "clock") event("clock", frame.clock);
        else if (frame.kind === "devices") event("devices", frame.devices);
        else if (frame.kind === "friends") event("friends", {});
        else if (frame.kind === "gifts") event("gifts", frame.event);
        else event("state", frame.state);
      };
      // EventSource sends no custom headers: the device names itself in the query
      const device = player.cleanDevice(url.searchParams.get("device"), url.searchParams.get("deviceName"));
      unsubscribe = player.subscribe(userId, send, device);
      // which web client is current: an app still running an older one reloads (main.ts)
      event("hello", { build: BUILD_ID });
      send({ kind: "state", state: player.getState(userId) });
      ping = setInterval(() => event("ping", { t: Date.now() }), SSE_PING_MS);
      if (req.signal.aborted) close();
      else req.signal.addEventListener("abort", () => close(), { once: true });
    },
    cancel() {
      close();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
});

on("PUT", "/api/player/play", async ({ req, userId }) => {
  const body = await readJson(req);
  const options: player.PlayOptions = {};
  if (Array.isArray(body.trackIds)) {
    options.trackIds = (body.trackIds as unknown[]).map((v) => asInt(v, "trackIds[]"));
  }
  if (body.trackId !== undefined && body.trackId !== null) options.trackId = asInt(body.trackId, "trackId");
  if (body.context !== undefined) options.context = body.context === null ? null : asString(body.context, "context");
  if (body.startIndex !== undefined && body.startIndex !== null) options.startIndex = asInt(body.startIndex, "startIndex");
  if (body.keepOrder !== undefined) options.keepOrder = asBool(body.keepOrder, "keepOrder");
  if (body.queued !== undefined && body.queued !== null) options.queued = integerField(body.queued, "queued", 0);
  if (body.shuffle !== undefined && body.shuffle !== null) options.shuffle = asBool(body.shuffle, "shuffle");
  return json(player.play(userId, options, callerDevice(req)));
});

/** An optional `positionMs`: where the caller's audio is (see player.PauseOptions). */
async function heardPosition(req: Request): Promise<number | undefined> {
  const body = await readJson(req);
  if (body.positionMs === undefined || body.positionMs === null) return undefined;
  const positionMs = body.positionMs;
  if (typeof positionMs !== "number" || !Number.isFinite(positionMs) || positionMs < 0) {
    fail(400, "invalid_field", "positionMs must be a number of at least 0");
  }
  return positionMs;
}

on("PUT", "/api/player/pause", async ({ req, userId }) =>
  json(player.pause(userId, { positionMs: await heardPosition(req), caller: callerDevice(req) })),
);
on("PUT", "/api/player/toggle", async ({ req, userId }) =>
  json(player.toggle(userId, callerDevice(req), await heardPosition(req))),
);

/**
 * Move playback to a device: `deviceId` (one of the account's connected devices), or the
 * calling device when left out ("Listen here"). `play: true` also resumes a paused player;
 * `positionMs`, from the device that plays, is where its audio is (the new device starts there).
 */
on("PUT", "/api/player/transfer", async ({ req, userId }) => {
  const body = await readJson(req);
  const caller = callerDevice(req);
  let target: DeviceInfo | null;
  if (body.deviceId === undefined || body.deviceId === null || body.deviceId === caller?.id) {
    target = caller;
    if (!target) fail(400, "invalid_field", "name the device (X-Mousa-Device) or pass deviceId");
  } else {
    target = player.knownDevice(userId, asString(body.deviceId, "deviceId"));
    if (!target) fail(404, "device_not_found", "that device is not connected");
  }
  const resumeToo = body.play === undefined ? false : asBool(body.play, "play");
  let positionMs: number | undefined;
  if (body.positionMs !== undefined && body.positionMs !== null) {
    if (typeof body.positionMs !== "number" || !Number.isFinite(body.positionMs) || body.positionMs < 0) {
      fail(400, "invalid_field", "positionMs must be a number of at least 0");
    }
    positionMs = body.positionMs;
  }
  return json(player.transfer(userId, target, { play: resumeToo, positionMs, caller }));
});

on("PUT", "/api/player/seek", async ({ req, userId }) => {
  const body = await readJson(req);
  return json(player.seek(userId, asInt(body.positionMs, "positionMs")));
});

on("PUT", "/api/player/next", ({ userId }) => json(player.next(userId, true)));
/** `skip`: to the previous song even past its first seconds (see player.previous). */
on("PUT", "/api/player/previous", async ({ req, userId }) => {
  const body = await readJson(req);
  return json(player.previous(userId, { skip: body.skip === undefined ? false : asBool(body.skip, "skip") }));
});

/**
 * A client's audio reached the end of the current track. Unlike `next` this follows the
 * natural-end rules (repeat one restarts), and it is a no-op when the item it names is no
 * longer current, so a slow client reporting after the ticker already advanced skips nothing.
 */
on("PUT", "/api/player/finished", async ({ req, userId }) => {
  const body = await readJson(req);
  return json(player.finished(userId, asInt(body.trackId, "trackId"), asInt(body.queueIndex, "queueIndex"), callerDevice(req)));
});

/** Entries one POST /api/client-log may carry (a client sends more in turns), and how long each may be. */
export const CLIENT_LOG_MAX_ENTRIES = 100;
const CLIENT_LOG_MAX_CHARS = 400;

/**
 * The lines a device's playback log (POST /api/client-log) prints: one per entry, the device
 * first, then when it happened on the device, then what. Control characters are dropped, so an
 * entry cannot forge lines of its own (or colour the terminal); anything malformed is skipped.
 */
export function clientLogLines(entries: unknown, device: DeviceInfo | null): string[] {
  if (!Array.isArray(entries)) return [];
  const who = device ? `${device.name} (${device.id.slice(0, 8)})` : "unknown device";
  const lines: string[] = [];
  for (const entry of entries.slice(0, CLIENT_LOG_MAX_ENTRIES)) {
    if (!isPlainObject(entry) || typeof entry.msg !== "string") continue;
    const msg = entry.msg.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, CLIENT_LOG_MAX_CHARS);
    if (!msg) continue;
    const at = typeof entry.at === "number" && Number.isFinite(entry.at) && Math.abs(entry.at) < 8.64e15 ? new Date(entry.at).toISOString() : "?";
    lines.push(`${who} ${at} ${msg}`);
  }
  return lines;
}

/**
 * A device's playback log (web/src/playback-log.ts): what its audio engine did and why — a song
 * ended and the next one started from where, a stop, a stall, the server going out of reach,
 * the app going to the background — sent once the device can reach the server. Printed here
 * under the device's name, so the music stopping on a phone nobody was looking at can be
 * explained afterwards: `docker logs mousa 2>&1 | grep '\[playback\]'` (docs/PLAYBACK.md).
 * Nothing is stored.
 */
on("POST", "/api/client-log", async ({ req }) => {
  const body = await readJson(req);
  if (!Array.isArray(body.entries)) fail(400, "invalid_body", "entries must be an array");
  const lines = clientLogLines(body.entries, callerDevice(req));
  for (const line of lines) log("playback", line);
  return json({ received: lines.length });
});

/** A JSON integer of at least `min`. Unlike asInt, a fraction or a numeric string is refused, not truncated. */
function integerField(value: unknown, field: string, min: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    fail(400, "invalid_field", `${field} must be an integer of at least ${min}`);
  }
  return value;
}

/**
 * A device reports where its audio is: re-anchoring the server clock to what is audible,
 * confirming an advance it made by itself, or handing back what it played offline. 409
 * `session_changed` / `queue_changed` / `track_unavailable` mean the queue moved on
 * elsewhere, and the device should take the server's state (GET /api/player).
 */
on("PUT", "/api/player/sync", async ({ req, userId }) => {
  const body = await readJson(req);
  if (typeof body.sessionId !== "string" || !body.sessionId) {
    fail(400, "invalid_field", "sessionId must be a non-empty string");
  }
  const positionMs = body.positionMs;
  if (typeof positionMs !== "number" || !Number.isFinite(positionMs) || positionMs < 0) {
    fail(400, "invalid_field", "positionMs must be a number of at least 0");
  }
  if (typeof body.isPlaying !== "boolean") fail(400, "invalid_field", "isPlaying must be a boolean");
  return json(
    player.sync(userId, {
      sessionId: body.sessionId,
      trackId: integerField(body.trackId, "trackId", 1),
      queueIndex: integerField(body.queueIndex, "queueIndex", 0),
      positionMs,
      isPlaying: body.isPlaying,
      ifUpdatedAt: body.ifUpdatedAt === undefined || body.ifUpdatedAt === null ? undefined : integerField(body.ifUpdatedAt, "ifUpdatedAt", 0),
    }, callerDevice(req)),
  );
});

on("PUT", "/api/player/volume", async ({ req, userId }) => {
  const body = await readJson(req);
  const volume = Number(body.volume);
  if (!Number.isFinite(volume)) fail(400, "invalid_field", "volume must be a number 0..1");
  return json(player.setVolume(userId, volume));
});

/**
 * Mute keeps its own flag instead of being "volume = 0", so unmuting returns to the level
 * the listener had rather than a default. `volume` is deliberately left untouched here.
 */
on("PUT", "/api/player/mute", async ({ req, userId }) => {
  const body = await readJson(req);
  return json(player.setMuted(userId, asBool(body.muted, "muted")));
});

on("PUT", "/api/player/shuffle", async ({ req, userId }) => {
  const body = await readJson(req);
  return json(player.setShuffle(userId, asBool(body.enabled, "enabled")));
});

on("PUT", "/api/player/repeat", async ({ req, userId }) => {
  const body = await readJson(req);
  const mode = asString(body.mode, "mode");
  if (!["off", "all", "one"].includes(mode)) fail(400, "invalid_field", "mode must be off, all or one");
  return json(player.setRepeat(userId, mode as RepeatMode));
});

/** The sleep timer: `{"minutes": 30}`, `{"afterTrack": true}`, or `{"off": true}`. */
on("PUT", "/api/player/sleep", async ({ req, userId }) => {
  const body = await readJson(req);
  if (body.off === true) return json(player.setSleep(userId, null));
  if (body.afterTrack === true) return json(player.setSleep(userId, { afterTrack: true }));
  const minutes = body.minutes;
  if (typeof minutes !== "number" || !(minutes > 0) || minutes > player.MAX_SLEEP_MINUTES) {
    fail(400, "invalid_field", `minutes must be a number above 0 and at most ${player.MAX_SLEEP_MINUTES}`);
  }
  return json(player.setSleep(userId, { minutes }));
});

on("PUT", "/api/player/autoplay", async ({ req, userId }) => {
  const body = await readJson(req);
  return json(player.setAutoplay(userId, asBool(body.enabled, "enabled")));
});

on("POST", "/api/player/queue", async ({ req, userId }) => {
  const body = await readJson(req);
  const next = body.next === undefined ? false : asBool(body.next, "next");
  // several at once (a playlist added to the queue), in that order; or the one `trackId`
  if (body.trackIds !== undefined) {
    if (!Array.isArray(body.trackIds)) fail(400, "invalid_body", "trackIds must be an array");
    const trackIds = (body.trackIds as unknown[]).map((v) => asInt(v, "trackIds[]"));
    return json(player.queueAdd(userId, trackIds, next));
  }
  const trackId = asInt(body.trackId, "trackId");
  if (!getTrack(trackId)) fail(404, "not_found", "track not found");
  return json(player.queueAdd(userId, trackId, next));
});

on("POST", "/api/player/queue/clear", async ({ req, userId }) => {
  const body = await readJson(req);
  return json(player.queueClear(userId, { keepCurrent: body.keepCurrent === undefined ? false : asBool(body.keepCurrent, "keepCurrent") }));
});

on("POST", "/api/player/queue/move", async ({ req, userId }) => {
  const body = await readJson(req);
  return json(
    player.queueMove(userId, {
      index: integerField(body.index, "index", 0),
      before: body.before === undefined || body.before === null ? null : integerField(body.before, "before", 0),
      trackId: body.trackId === undefined ? undefined : asInt(body.trackId, "trackId"),
      queued: body.queued === undefined ? undefined : asBool(body.queued, "queued"),
    }),
  );
});

on("POST", "/api/player/queue/sort", async ({ req, userId }) => {
  const body = await readJson(req);
  const by = body.by;
  if (by !== "reverse" && !isTrackSortKey(by)) fail(400, "invalid_field", `by must be one of ${[...TRACK_SORT_KEYS, "reverse"].join(", ")}`);
  return json(player.queueSort(userId, by, body.desc === undefined ? undefined : asBool(body.desc, "desc")));
});

on("DELETE", "/api/player/queue/:index", ({ params, userId }) => {
  // Number() takes "0.5" and "-1"; only a plain slot number may reach the queue
  if (!/^\d+$/.test(params.index ?? "")) fail(400, "invalid_field", "index must be a non-negative integer");
  return json(player.queueRemove(userId, Number(params.index)));
});

// ---------------------------------------------------------------- theme (per account)

/** Every theme answer: the account's look (null: the default) and its background images. */
function themeAnswer(userId: string) {
  return { theme: getTheme(userId), backgrounds: listBackgrounds(userId) };
}

on("GET", "/api/theme", ({ userId }) => json(themeAnswer(userId)));

on("PUT", "/api/theme", async ({ req, userId }) => {
  saveTheme(userId, parseTheme(userId, await readJson(req)));
  return json(themeAnswer(userId));
});

on("DELETE", "/api/theme", ({ userId }) => {
  resetTheme(userId);
  return json(themeAnswer(userId));
});

/** The image itself is the body (the client scales it down and re-encodes it first). */
on("POST", "/api/theme/backgrounds", async ({ req, userId }) => {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BACKGROUND_BYTES) {
    fail(413, "too_large", `a background can be at most ${MAX_BACKGROUND_BYTES / 1024 / 1024} MB`);
  }
  const background = await addBackground(userId, new Uint8Array(await req.arrayBuffer()));
  return json({ background, ...themeAnswer(userId) }, { status: 201 });
});

on("GET", "/api/theme/backgrounds/:id", ({ params, userId }) => {
  const file = backgroundFile(userId, params.id ?? "");
  if (!file) fail(404, "not_found", "no such background");
  // a new upload gets a new id, so an id's bytes never change: cached for good (offline too)
  return new Response(Bun.file(file.path), {
    headers: { "Content-Type": file.mime, "Cache-Control": "private, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" },
  });
});

on("DELETE", "/api/theme/backgrounds/:id", ({ params, userId }) => {
  deleteBackground(userId, params.id ?? "");
  return json(themeAnswer(userId));
});

// ---------------------------------------------------------------- dispatch

/**
 * The only /api routes anyone may call, with no MOUSA_TOKEN and no account:
 *  - /api/health and /api/me, so a client can learn the server's configuration and its own
 *    auth state (sign-in required? Google configured? token accepted?) before it holds any
 *    credential;
 *  - /api/spotify/callback, where Spotify sends the browser back: the single-use OAuth state
 *    stored at /api/spotify/connect is its credential.
 * Everything else under /api passes the MOUSA_TOKEN gate (when set) and, with REQUIRE_LOGIN,
 * needs a real account — library, search, audio streams, covers, the SSE stream, downloads,
 * playlists, imports, the player, scans. Outside handleApi, also public: /api/auth/*
 * (better-auth's own sign-in/sign-out/session routes, index.ts; sign-up is closed) and the web shell
 * and static files (/, /app.js, /styles.css, /manifest.webmanifest, /sw.js, /icons/*).
 * Exact paths only: "/api/me/" or "/api//health" are not public.
 */
export const PUBLIC_API_PATHS: ReadonlySet<string> = new Set(["/api/health", "/api/me", "/api/spotify/callback"]);

/**
 * Gated routes a browser reaches by top-level navigation rather than fetch: refused for want
 * of an account, they redirect back into the app with the reason (as their own handlers do)
 * instead of leaving the person on a raw JSON page.
 */
const SIGN_IN_REDIRECTS: Readonly<Record<string, string>> = {
  "GET /api/spotify/connect": "/?spotify_error=sign_in_required",
};

export async function handleApi(req: Request, url: URL): Promise<Response> {
  try {
    const isPublic = PUBLIC_API_PATHS.has(url.pathname);
    if (!isPublic && !authorized(req, url)) {
      return json({ error: { code: "unauthorized", message: "missing or invalid token" } }, { status: 401 });
    }

    const user = await resolveUser(req);
    // A credential that does not resolve is a hard failure, whether it arrived as a header
    // or as ?token= (the form audio streams and EventSource use). Falling through to the
    // shared local bucket would look to a car whose token was revoked like "your playlists
    // vanished" instead of "sign in again". Checked before sign_in_required, so a revoked
    // device token says so with login required too.
    if (!isPublic && !user && bearerToken(req)) {
      return json(
        { error: { code: "invalid_token", message: "that token is not valid any more" } },
        { status: 401 },
      );
    }
    // No account, a guest account, or the shared server token on its own (the "local"
    // bucket): refused when sign-in is required. Device tokens resolve to their account.
    if (!isPublic && REQUIRE_LOGIN && (!user || user.isAnonymous)) {
      const back = SIGN_IN_REDIRECTS[`${req.method} ${url.pathname}`];
      if (back) return new Response(null, { status: 302, headers: { Location: back, "Cache-Control": "no-store" } });
      return json(
        { error: { code: "sign_in_required", message: "sign in to use this server" } },
        { status: 401 },
      );
    }
    // Without a session we still need a stable bucket for per-account data, so anonymous
    // and token-only callers share one local identity instead of writing to NULL.
    const userId = user?.id ?? LOCAL_USER_ID;

    const matched = matchRoute(req.method, url.pathname);
    if (!matched) fail(404, "not_found", `no route for ${req.method} ${url.pathname}`);
    return await matched.handler({ req, url, params: matched.params, userId, user });
  } catch (err) {
    if (err instanceof HttpError) {
      return json({ error: { code: err.code, message: err.message } }, { status: err.status });
    }
    log("api", `${req.method} ${url.pathname} failed:`, (err as Error).stack ?? (err as Error).message);
    return json({ error: { code: "internal_error", message: (err as Error).message } }, { status: 500 });
  }
}

export { iterateStream, getTracksByIds };
