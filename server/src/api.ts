/**
 * HTTP API. Hand-written router (no framework): the route table below is the
 * complete surface documented in docs/API.md.
 */
import { existsSync, statSync } from "node:fs";
import { AUDIO_FORMAT, MUSIC_DIR, TOKEN, VERSION } from "./config.ts";
import { db } from "./db.ts";
import {
  artists as listArtists,
  currentScanState,
  deleteTrack,
  getTrack,
  getTrackByVideoId,
  getTracksByIds,
  listTracks,
  recentlyPlayed,
  scanLibrary,
  stats as libraryStats,
} from "./library.ts";
import {
  addTracksToPlaylist,
  createPlaylist,
  deletePlaylist,
  findPlaylistByName,
  findPlaylistBySource,
  getPlaylist,
  getPlaylistTracks,
  listPlaylists,
  removeTrackFromPlaylist,
  reorderPlaylist,
  updatePlaylist,
} from "./playlists.ts";
import {
  activeCount,
  cancelJob,
  clearJobs,
  enqueueDownloads,
  listJobs,
} from "./downloads.ts";
import * as player from "./player.ts";
import {
  bearerToken,
  createDeviceToken,
  googleConfigured,
  listDeviceTokens,
  LOCAL_USER_ID,
  resolveUser,
  revokeDeviceToken,
  type AuthUser,
} from "./auth.ts";
import { REQUIRE_LOGIN } from "./config.ts";
import { matchTracks, type MatchResult } from "./matcher.ts";
import { searchYtMusic, suggest } from "./ytmusic.ts";
import {
  hasSpotifyCredentials,
  parsePastedText,
  resolveSpotifyPlaylist,
  searchSpotifyPlaylist,
  SpotifyInputError,
  type ResolvedSpotifyPlaylist,
} from "./spotify.ts";
import { ytDlpVersion } from "./ytdlp.ts";
import {
  asBool,
  asInt,
  asString,
  fail,
  HttpError,
  json,
  log,
  readJson,
  iterateStream,
} from "./util.ts";
import type { DownloadStatus, ImportTrack, RepeatMode, SearchResult } from "./types.ts";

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
      if (seg.startsWith(":")) params[seg.slice(1)] = decodeURIComponent(part);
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

export function authorized(req: Request, url: URL): boolean {
  if (!TOKEN) return true;
  const header = req.headers.get("authorization");
  if (header?.startsWith("Bearer ") && header.slice(7) === TOKEN) return true;
  if (url.searchParams.get("token") === TOKEN) return true;
  // EventSource cannot set headers, so the stream endpoints also accept the query token
  return false;
}

// ---------------------------------------------------------------- library

on("GET", "/api/health", async () => {
  const version = await ytDlpVersion();
  return json({
    ok: true,
    version: VERSION,
    musicDir: MUSIC_DIR,
    dbTracks: (db.query("SELECT COUNT(*) AS n FROM tracks").get() as { n: number }).n,
    ytdlp: version,
    ytdlpAvailable: version !== null,
    spotifyApi: hasSpotifyCredentials(),
    activeDownloads: activeCount(),
    audioFormat: AUDIO_FORMAT,
    authRequired: !!TOKEN,
    // lets a client tell "empty library" from "library scan still running"
    scan: currentScanState(),
  });
});

on("GET", "/api/tracks", ({ url }) => {
  const sortParam = url.searchParams.get("sort") ?? "added";
  const sort = (["added", "title", "artist", "plays", "duration"] as const).includes(sortParam as never)
    ? (sortParam as "added" | "title" | "artist" | "plays" | "duration")
    : "added";
  const result = listTracks({
    q: url.searchParams.get("q") ?? undefined,
    sort,
    order: url.searchParams.get("order") === "asc" ? "asc" : url.searchParams.get("order") === "desc" ? "desc" : undefined,
    limit: Number(url.searchParams.get("limit") ?? 500),
    offset: Number(url.searchParams.get("offset") ?? 0),
  });
  return json(result);
});

on("GET", "/api/artists", () => json({ artists: listArtists() }));

/**
 * This account's play history — the read side of what `recordPlay` has always written.
 */
on("GET", "/api/recent", ({ url, userId }) => {
  const limit = Number(url.searchParams.get("limit") ?? 20);
  return json({ tracks: recentlyPlayed(userId, Number.isFinite(limit) ? limit : 20) });
});

/**
 * Who am I? Open (like /api/health) so the UI can decide whether to show sign-in
 * before it has any credential.
 */
on("GET", "/api/me", async ({ req }) => {
  const user = await resolveUser(req);
  return json({
    user,
    signedIn: !!user && !user.isAnonymous,
    googleEnabled: googleConfigured(),
    requireLogin: REQUIRE_LOGIN,
  });
});

on("GET", "/api/stats", ({ userId }) => json({ ...libraryStats(userId), downloadsActive: activeCount() }));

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

on("POST", "/api/library/scan", async () => json(await scanLibrary()));

on("GET", "/api/tracks/:id", ({ params }) => {
  const track = getTrack(Number(params.id));
  if (!track) fail(404, "not_found", "track not found");
  return json(track);
});

on("DELETE", "/api/tracks/:id", ({ params, url }) => {
  const ok = deleteTrack(Number(params.id), url.searchParams.get("files") === "true");
  if (!ok) fail(404, "not_found", "track not found");
  return json({ deleted: true });
});

function mimeForRange(trackMime: string): string {
  return trackMime || "audio/mp4";
}

/** Audio bytes with full HTTP Range support — required for seeking on every client. */
on("GET", "/api/tracks/:id/stream", ({ req, params }) => {
  const track = getTrack(Number(params.id));
  if (!track) fail(404, "not_found", "track not found");
  if (!existsSync(track.filePath)) fail(410, "file_missing", "audio file is missing from disk");

  const size = statSync(track.filePath).size;
  const file = Bun.file(track.filePath);
  const type = mimeForRange(track.mime);
  const baseHeaders: Record<string, string> = {
    "Content-Type": type,
    "Accept-Ranges": "bytes",
    "Cache-Control": "public, max-age=3600",
    ETag: `"${track.id}-${size}"`,
  };

  const range = req.headers.get("range");
  if (range) {
    const match = range.match(/bytes=(\d*)-(\d*)/);
    if (match) {
      const hasStart = match[1] !== "";
      const hasEnd = match[2] !== "";
      let start = hasStart ? Number(match[1]) : 0;
      let end = hasEnd ? Number(match[2]) : size - 1;
      if (!hasStart && hasEnd) {
        // suffix range: last N bytes
        start = Math.max(0, size - Number(match[2]));
        end = size - 1;
      }
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= size) {
        return new Response("range not satisfiable", {
          status: 416,
          headers: { "Content-Range": `bytes */${size}` },
        });
      }
      end = Math.min(end, size - 1);
      return new Response(file.slice(start, end + 1), {
        status: 206,
        headers: {
          ...baseHeaders,
          "Content-Range": `bytes ${start}-${end}/${size}`,
          "Content-Length": String(end - start + 1),
        },
      });
    }
  }

  return new Response(file, {
    status: 200,
    headers: { ...baseHeaders, "Content-Length": String(size) },
  });
});

on("HEAD", "/api/tracks/:id/stream", ({ params }) => {
  const track = getTrack(Number(params.id));
  if (!track) fail(404, "not_found", "track not found");
  if (!existsSync(track.filePath)) fail(410, "file_missing", "audio file is missing from disk");
  const size = statSync(track.filePath).size;
  return new Response(null, {
    status: 200,
    headers: {
      "Content-Type": mimeForRange(track.mime),
      "Accept-Ranges": "bytes",
      "Content-Length": String(size),
    },
  });
});

on("GET", "/api/tracks/:id/cover", ({ req, params }) => {
  const track = getTrack(Number(params.id));
  if (!track) fail(404, "not_found", "track not found");
  if (track.coverPath && existsSync(track.coverPath)) {
    return new Response(Bun.file(track.coverPath), {
      headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400" },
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

/** Mark which search hits are already in the library. */
function annotate(results: SearchResult[]): SearchResult[] {
  if (results.length === 0) return results;
  const ids = results.map((r) => r.videoId);
  const placeholders = ids.map(() => "?").join(",");
  const rows = db
    .query(`SELECT id, video_id FROM tracks WHERE video_id IN (${placeholders})`)
    .all(...ids) as { id: number; video_id: string }[];
  const byVideo = new Map(rows.map((r) => [r.video_id, r.id]));
  return results.map((r) => {
    const trackId = byVideo.get(r.videoId) ?? null;
    return { ...r, downloaded: trackId !== null, trackId };
  });
}

on("GET", "/api/search", async ({ url }) => {
  const query = url.searchParams.get("q") ?? "";
  const limit = Math.min(40, Math.max(1, Number(url.searchParams.get("limit") ?? 15)));
  if (!query.trim()) return json({ query, results: [] });
  const results = await searchYtMusic(query, limit);
  return json({ query, results: annotate(results) });
});

on("GET", "/api/suggest", async ({ url }) => {
  const query = url.searchParams.get("q") ?? "";
  return json({ suggestions: await suggest(query) });
});

// ---------------------------------------------------------------- downloads

on("POST", "/api/downloads", async ({ req }) => {
  const body = await readJson(req);
  const playlistId = body.playlistId === undefined || body.playlistId === null ? null : asInt(body.playlistId, "playlistId");

  const videoIdsRaw = body.videoIds;
  const items: { videoId: string; title?: string; artist?: string; thumbnailUrl?: string | null; playlistId: number | null; position?: number | null }[] = [];

  if (Array.isArray(videoIdsRaw)) {
    for (const entry of videoIdsRaw) {
      if (typeof entry === "string") items.push({ videoId: entry, playlistId });
      else if (entry && typeof entry === "object") {
        const obj = entry as Record<string, unknown>;
        const videoId = asString(obj.videoId, "videoIds[].videoId");
        items.push({
          videoId,
          title: typeof obj.title === "string" ? obj.title : undefined,
          artist: typeof obj.artist === "string" ? obj.artist : undefined,
          thumbnailUrl: typeof obj.thumbnailUrl === "string" ? obj.thumbnailUrl : null,
          playlistId,
        });
      }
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
    });
  }

  if (items.length === 0) fail(400, "invalid_body", "provide videoIds, or a query");
  const jobs = enqueueDownloads(items);
  return json({ jobs });
});

on("GET", "/api/downloads", ({ url }) => {
  const status = (url.searchParams.get("status") ?? "all") as DownloadStatus | "all";
  return json({ jobs: listJobs(status), active: activeCount() });
});

on("DELETE", "/api/downloads/:id", ({ params }) => {
  const ok = cancelJob(Number(params.id));
  if (!ok) fail(404, "not_found", "download not found");
  return json({ deleted: true });
});

on("POST", "/api/downloads/clear", async ({ req }) => {
  const body = await readJson(req);
  const status = (body.status as DownloadStatus | "all" | undefined) ?? "all";
  return json({ cleared: clearJobs(status) });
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
  if (!playlist) fail(404, "not_found", "playlist not found");
  return json({ playlist, tracks: getPlaylistTracks(playlist.id) });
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
  return json({ deleted: true });
});

on("POST", "/api/playlists/:id/tracks", async ({ req, params, userId }) => {
  const body = await readJson(req);
  const playlistId = Number(params.id);
  if (!getPlaylist(userId, playlistId)) fail(404, "not_found", "playlist not found");
  if (!Array.isArray(body.trackIds)) fail(400, "invalid_body", "trackIds must be an array");
  const trackIds = (body.trackIds as unknown[]).map((v) => asInt(v, "trackIds[]"));
  const position = body.position === undefined || body.position === null ? null : asInt(body.position, "position");
  return json(addTracksToPlaylist(userId, playlistId, trackIds, position));
});

on("DELETE", "/api/playlists/:id/tracks/:trackId", ({ params }) => {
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
  const toDownload: { videoId: string; title: string; artist: string; thumbnailUrl: string | null; playlistId: number; position: number; userId: string }[] =
    toQueue.map(({ entry, index }) => ({
      videoId: (entry.match as SearchResult).videoId,
      title: (entry.match as SearchResult).title,
      artist: (entry.match as SearchResult).artist,
      thumbnailUrl: (entry.match as SearchResult).thumbnailUrl,
      playlistId: playlist.id,
      position: index,
      userId,
    }));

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

// ---------------------------------------------------------------- player

on("GET", "/api/player", ({ userId }) => json(player.getState(userId)));

on("GET", "/api/player/events", ({ req, userId }) => {
  const encoder = new TextEncoder();
  let unsubscribe: (() => void) | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: string, data: unknown) => {
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          /* client went away */
        }
      };
      send("state", player.getState(userId));
      unsubscribe = player.subscribe(userId, (state) => send("state", state));
      heartbeat = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(": keep-alive\n\n"));
        } catch {
          /* ignore */
        }
      }, 15_000);
      req.signal.addEventListener("abort", () => {
        unsubscribe?.();
        if (heartbeat) clearInterval(heartbeat);
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      });
    },
    cancel() {
      unsubscribe?.();
      if (heartbeat) clearInterval(heartbeat);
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
  return json(player.play(userId, options));
});

on("PUT", "/api/player/pause", ({ userId }) => json(player.pause(userId)));
on("PUT", "/api/player/toggle", ({ userId }) => json(player.toggle(userId)));

on("PUT", "/api/player/seek", async ({ req, userId }) => {
  const body = await readJson(req);
  return json(player.seek(userId, asInt(body.positionMs, "positionMs")));
});

on("PUT", "/api/player/next", ({ userId }) => json(player.next(userId, true)));
on("PUT", "/api/player/previous", ({ userId }) => json(player.previous(userId)));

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

on("POST", "/api/player/queue", async ({ req, userId }) => {
  const body = await readJson(req);
  const trackId = asInt(body.trackId, "trackId");
  if (!getTrack(trackId)) fail(404, "not_found", "track not found");
  return json(player.queueAdd(userId, trackId, body.next === undefined ? false : asBool(body.next, "next")));
});

on("POST", "/api/player/queue/clear", ({ userId }) => json(player.queueClear(userId)));

on("DELETE", "/api/player/queue/:index", ({ params, userId }) =>
  json(player.queueRemove(userId, Number(params.index))),
);

// ---------------------------------------------------------------- dispatch

export async function handleApi(req: Request, url: URL): Promise<Response> {
  try {
    // /api/health and /api/me stay open so clients can probe config and auth state
    // before they hold any credential
    const isPublic = url.pathname === "/api/health" || url.pathname === "/api/me";
    if (!isPublic && !authorized(req, url)) {
      return json({ error: { code: "unauthorized", message: "missing or invalid token" } }, { status: 401 });
    }

    const user = await resolveUser(req);
    if (!isPublic && REQUIRE_LOGIN && (!user || user.isAnonymous)) {
      return json(
        { error: { code: "sign_in_required", message: "sign in to use this server" } },
        { status: 401 },
      );
    }
    // A credential that does not resolve is a hard failure, whether it arrived as a header
    // or as ?token= (the form audio streams and EventSource use). Falling through to the
    // shared local bucket would look to a car whose token was revoked like "your playlists
    // vanished" instead of "sign in again".
    if (!isPublic && !user && bearerToken(req)) {
      return json(
        { error: { code: "invalid_token", message: "that token is not valid any more" } },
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
