/** Typed wrapper around the mousa HTTP API. */
import { noteHeard, reportNetworkFailure, reportServerDown, reportServerOk } from "./connectivity.ts";
import { thisDevice } from "./device.ts";
import type {
  DeviceInfo,
  DownloadJob,
  FriendsOverview,
  Gift,
  GiftEvent,
  GiftsOverview,
  GiftTheme,
  ImportJob,
  ImportJobTrack,
  PlayerState as WirePlayerState,
  NewGift,
  Person,
  PersonRef,
  Playlist,
  SearchResult,
  ThemeBackground,
  ThemeSettings,
  Visibility,
} from "../../server/src/types.ts";
import type { TrackSortKey } from "../../server/src/track-sort.ts";

export type { DeviceInfo, FriendsOverview, Gift, GiftEvent, GiftsOverview, GiftTheme, ImportJob, ImportJobTrack, NewGift, Person, PersonRef, Visibility };

/** Every /api/theme answer: the account's look (null: the default) and its background images. */
export interface ThemeAnswer {
  theme: ThemeSettings | null;
  backgrounds: ThemeBackground[];
}

/** GET /api/spotify/status — whether Connect Spotify is set up, and whether this account is linked. */
export interface SpotifyStatus {
  configured: boolean;
  connected: boolean;
  displayName: string | null;
  spotifyUserId: string | null;
  /** the exact URI to register in the Spotify dashboard for the address this page is on */
  redirectUri: string;
  scopes: string[];
}

/** One of the connected account's Spotify playlists (GET /api/spotify/playlists). */
export interface SpotifyPlaylistSummary {
  id: string;
  name: string;
  url: string;
  owner: string | null;
  ownedByMe: boolean;
  collaborative: boolean;
  trackCount: number;
  imageUrl: string | null;
  /** owned or collaborative: the whole list can be read; anything else only its first 100 */
  fullImport: boolean;
}

/** Which of a job's tracks to list: the ones needing a decision, failed downloads, or all. */
export type ImportTrackFilter = "review" | "failed" | "all";

export interface Track {
  id: number;
  videoId: string | null;
  title: string;
  rawTitle: string | null;
  artist: string;
  album: string | null;
  durationMs: number;
  filePath: string;
  fileName: string;
  fileSize: number;
  mime: string;
  thumbnailUrl: string | null;
  artUrl: string | null;
  channel: string | null;
  source: string;
  downloaded: boolean;
  addedAt: number;
  playCount: number;
  lastPlayedAt: number | null;
  /** Album tags, when the file has them (newer servers only — absent means unknown). */
  albumArtist?: string | null;
  trackNumber?: number | null;
  discNumber?: number | null;
  /** Lives in an external library (e.g. Lidarr): it can be played but not deleted here. */
  readOnly?: boolean;
  /** The file is temporarily gone from disk. It stays in playlists but cannot play. */
  missing?: boolean;
}

export interface QueueItem {
  index: number;
  track: Track;
}

/**
 * The player state as the client reads it. Newer servers add the real play order
 * (`playOrder`, queue indices in the order they will play — the shuffle permutation when
 * shuffle is on) and where in it we are; older ones leave them out, so both are optional
 * and every reader falls back to plain queue order.
 */
export interface PlayerState
  extends Omit<WirePlayerState, "track" | "queue" | "playOrder" | "playOrderIndex" | "queued" | "activeDevice" | "devices" | "autoplay"> {
  track: Track | null;
  queue: QueueItem[];
  playOrder?: number[];
  playOrderIndex?: number;
  /**
   * The songs the user queued, next after the current one (queue indices, in play order — see
   * ui.ts queueInPlayOrder). Older servers and queues made up on the device leave it out; a state
   * the device moved on by itself still lists the one it moved on to until the server answers.
   */
  queued?: number[];
  /** The device that plays the audio; older servers and offline snapshots may leave it out. */
  activeDevice?: DeviceInfo | null;
  /** The account's connected devices (also kept fresh by the SSE `devices` event). */
  devices?: DeviceInfo[];
  /** Autoplay (more songs when the queue runs out); older servers and offline queues leave it out. */
  autoplay?: boolean;
}

/** PUT /api/player/sync body. */
export interface PlayerSyncRequest {
  /** the session the device's queue came from (PlayerState.sessionId) */
  sessionId: string;
  trackId: number;
  queueIndex: number;
  positionMs: number;
  isPlaying: boolean;
  /** apply only while the server still holds the state with this updatedAt (a plain position correction) */
  ifUpdatedAt?: number;
}

/** GET /api/sync/manifest: the account's playlists (ids only) plus every track they reference. */
export interface SyncManifest {
  playlists: { id: number; name: string; updatedAt: number; trackIds: number[] }[];
  /** unique tracks referenced by those playlists (and, with ?library=1, the whole library) */
  tracks: Track[];
  /** with ?library=1: every playable library track id, newest first */
  libraryTrackIds?: number[];
}

/**
 * SSE `event: clock` — the 5-second heartbeat without the queue. It only moves the clock of
 * the state already held: apply it when `updatedAt` and `trackId` match what the client has,
 * otherwise a full frame was missed and GET /api/player is the way to catch up.
 */
export interface ClockFrame {
  updatedAt: number;
  trackId: number | null;
  queueIndex: number;
  isPlaying: boolean;
  positionMs: number;
  positionUpdatedAt: number;
  durationMs: number;
}

const TOKEN_KEY = "mousa.token";

/** Token comes from ?token=... (first visit) and is then kept in localStorage. */
export function initToken(): string {
  const fromUrl = new URL(window.location.href).searchParams.get("token");
  if (fromUrl) {
    localStorage.setItem(TOKEN_KEY, fromUrl);
    const clean = new URL(window.location.href);
    clean.searchParams.delete("token");
    window.history.replaceState({}, "", clean.toString());
  }
  return localStorage.getItem(TOKEN_KEY) ?? "";
}

export function token(): string {
  return localStorage.getItem(TOKEN_KEY) ?? "";
}

/**
 * Store a server token typed into the app. An installed home-screen app always starts at
 * "/" (the manifest's start_url carries no token), and on iOS it does not necessarily
 * share storage with Safari, so a token once given to Safari as ?token= may not be there.
 */
export function setToken(value: string): void {
  const trimmed = value.trim();
  if (trimmed) localStorage.setItem(TOKEN_KEY, trimmed);
  else localStorage.removeItem(TOKEN_KEY);
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

/**
 * The server could not be reached: the request failed at the network level, timed out, or
 * the reverse proxy answered 502/503/504 (the container is down). Callers treat it as
 * "offline", not as an error to show — connectivity.ts already knows and the UI says so.
 */
export class NetworkError extends Error {
  constructor(message = "the server cannot be reached", readonly status = 0) {
    super(message);
    this.name = "NetworkError";
  }
}

export function isNetworkError(err: unknown): err is NetworkError {
  return err instanceof NetworkError;
}

/** How long a request may take before it counts as "server unreachable". */
export const DEFAULT_TIMEOUT_MS = 12_000;

/** Headers that authenticate a plain fetch() the way request() does (the session cookie goes by itself). */
export function authHeaders(): Headers {
  const headers = new Headers();
  const current = token();
  if (current) headers.set("Authorization", `Bearer ${current}`);
  return headers;
}

/**
 * fetch() with a timeout, reporting reachability to connectivity.ts. A network failure, a
 * timeout or a 502–504 throws NetworkError; any other answer is returned as is. `timeoutMs`
 * 0 disables the timeout (for long downloads, which pass their own signal).
 */
export async function fetchWithTimeout(input: string, init: RequestInit = {}, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController();
  const outer = init.signal;
  if (outer) {
    if (outer.aborted) controller.abort();
    else outer.addEventListener("abort", () => controller.abort(), { once: true });
  }
  let timedOut = false;
  const timer = timeoutMs > 0 ? setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs) : null;
  let res: Response;
  try {
    res = await fetch(input, { ...init, signal: controller.signal });
  } catch (err) {
    if (outer?.aborted && !timedOut) throw err; // the caller cancelled: not a connectivity signal
    reportNetworkFailure();
    throw new NetworkError(timedOut ? "the server did not answer in time" : "the server cannot be reached");
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (isGatewayFailure(res)) {
    reportServerDown();
    throw new NetworkError(`the server is unavailable (HTTP ${res.status})`, res.status);
  }
  reportServerOk();
  return res;
}

/**
 * The body as text, given up on once nothing of it has arrived for `timeoutMs`. The headers
 * coming in says nothing about the rest: a phone losing its network in between left the request
 * hanging for as long as the browser cared to wait, and with it everything that waits its turn
 * (the player catching up, the hand-back after being offline, the polls).
 */
export async function readText(res: Response, timeoutMs: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return res.text();
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const silence = new Promise<never>((_, reject) => {
        if (timeoutMs > 0) timer = setTimeout(() => reject(new Error("the answer stopped coming in")), timeoutMs);
      });
      const { done, value } = await Promise.race([reader.read(), silence]).finally(() => {
        if (timer) clearTimeout(timer);
      });
      if (done) return text + decoder.decode();
      noteHeard();
      text += decoder.decode(value, { stream: true });
    }
  } catch (err) {
    void reader.cancel().catch(() => undefined);
    reportNetworkFailure();
    throw new NetworkError(`the server's answer was cut off (${(err as Error).message})`);
  }
}

/**
 * A 502–504 from the reverse proxy (the container is down or restarting), as opposed to one
 * of mousa's own error answers that happen to use those codes — 502 `spotify_error`, 503
 * `ytdlp_unavailable`. Ours are always JSON; nginx's error pages are HTML.
 */
export function isGatewayFailure(res: Response): boolean {
  if (res.status < 502 || res.status > 504) return false;
  return !(res.headers.get("Content-Type") ?? "").includes("application/json");
}

/**
 * Called when the server refuses a request for want of its server-wide token (401
 * "unauthorized" — not "sign in required", which is about accounts). The UI then asks for
 * the token, because an installed app has no ?token= in its start URL to learn it from.
 */
let unauthorizedHandler: (() => void) | null = null;
export function onServerTokenRejected(handler: () => void): void {
  unauthorizedHandler = handler;
}

/**
 * Called when the server refuses a request because nobody is signed in (401
 * "sign_in_required") — the session expired or was signed out in another tab. The app then
 * goes back to the sign-in page instead of piling up error toasts.
 */
let signInRequiredHandler: (() => void) | null = null;
export function onSignInRequired(handler: (() => void) | null): void {
  signInRequiredHandler = handler;
}

/** Readable text for error codes the server may send without a message of its own. */
const CODE_MESSAGES: Record<string, string> = {
  queue_full: "the queue is full — remove something first",
  read_only: "that track belongs to the external library and cannot be deleted here",
  ytdlp_unavailable: "yt-dlp is not available on the server, so nothing can be downloaded",
  unauthorized: "this server needs its access token",
  not_friends: "you can only send songs to your friends",
  already_opened: "they have already opened it",
};

async function request<T>(path: string, init: RequestInit = {}, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
  return (await requestFull<T>(path, init, timeoutMs)).body;
}

/** As request(), keeping the status: some answers differ only by it (201 created / 200 existing). */
async function requestFull<T>(path: string, init: RequestInit = {}, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<{ status: number; body: T }> {
  const headers = new Headers(init.headers);
  const current = token();
  if (current) headers.set("Authorization", `Bearer ${current}`);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  // which device asks: the player decides from it which one plays (header values are ASCII)
  headers.set("X-Mousa-Device", thisDevice.id);
  headers.set("X-Mousa-Device-Name", encodeURIComponent(thisDevice.name));

  const res = await fetchWithTimeout(path, { ...init, headers }, timeoutMs);
  if (res.status === 204) return { status: 204, body: undefined as T };
  const text = await readText(res, timeoutMs);
  let payload: unknown = null;
  if (text.trim()) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  if (!res.ok) {
    // {"error":{"code","message"}}; a bare {"error":"code"} is tolerated too
    const error = (payload as { error?: string | { code?: string; message?: string } } | null)?.error;
    const code = typeof error === "string" ? error : error?.code;
    if (res.status === 401 && code === "unauthorized") unauthorizedHandler?.();
    if (res.status === 401 && code === "sign_in_required") signInRequiredHandler?.();
    const fallback = (code && CODE_MESSAGES[code]) || `HTTP ${res.status}${code ? ` (${code})` : ""}`;
    if (typeof error === "string") throw new ApiError(res.status, error, fallback);
    throw new ApiError(res.status, code ?? "error", error?.message || fallback);
  }
  return { status: res.status, body: payload as T };
}

export const api = {
  // the Theme page (theme.ts), per account
  theme: () => request<ThemeAnswer>("/api/theme"),
  saveTheme: (theme: ThemeSettings) => request<ThemeAnswer>("/api/theme", { method: "PUT", body: JSON.stringify(theme) }),
  /** the picture itself is the body; a phone's upload of a large one takes a while */
  uploadBackground: (image: Blob) =>
    request<ThemeAnswer & { background: ThemeBackground }>(
      "/api/theme/backgrounds",
      { method: "POST", body: image, headers: { "Content-Type": image.type || "image/jpeg" } },
      120_000,
    ),
  deleteBackground: (id: string) => request<ThemeAnswer>(`/api/theme/backgrounds/${encodeURIComponent(id)}`, { method: "DELETE" }),
  health: () =>
    request<{
      ok: boolean;
      version: string;
      musicDir: string;
      ytdlpAvailable: boolean;
      ytdlpError?: string | null;
      spotifyApi: boolean;
      authRequired: boolean;
      dbTracks: number;
      scan?: {
        scanning: boolean;
        done: number;
        total: number;
        lastReport: { added: number; updated: number; removed: number; files: number } | null;
      };
    }>("/api/health"),

  tracks: (params: { q?: string; sort?: string; order?: string; limit?: number } = {}) => {
    const search = new URLSearchParams();
    if (params.q) search.set("q", params.q);
    if (params.sort) search.set("sort", params.sort);
    if (params.order) search.set("order", params.order);
    if (params.limit) search.set("limit", String(params.limit));
    return request<{ tracks: Track[]; total: number }>(`/api/tracks?${search}`);
  },
  /** One song (a download queued in an earlier visit that only kept its id). */
  track: (id: number) => request<Track>(`/api/tracks/${id}`),
  artists: () => request<{ artists: { name: string; trackCount: number; albumCount: number }[] }>("/api/artists"),

  // the server answers only once the whole scan is done, which can take minutes on a first run
  scan: () =>
    request<{ added: number; updated: number; removed: number; files: number }>("/api/library/scan", { method: "POST" }, 0),
  stats: () => request<{ tracks: number; playlists: number; bytes: number; downloadsActive: number }>("/api/stats"),
  /** This account's play history, newest first. */
  recent: (limit = 20) => request<{ tracks: Track[] }>(`/api/recent?limit=${limit}`),
  deleteTrack: (id: number, files = false) =>
    request<{ deleted: boolean }>(`/api/tracks/${id}?files=${files}`, { method: "DELETE" }),

  search: (q: string, limit = 15) =>
    request<{ query: string; results: SearchResult[] }>(`/api/search?q=${encodeURIComponent(q)}&limit=${limit}`, {}, 30_000),

  suggest: (q: string) => request<{ suggestions: string[] }>(`/api/suggest?q=${encodeURIComponent(q)}`),

  // the Discover page (discover.ts): library shelves, then YouTube Music shelves, lists and moods
  discover: <T>() => request<{ shelves: T[] }>("/api/discover"),
  discoverYoutube: <T>() => request<{ shelves: T[]; error: string | null }>("/api/discover/youtube", {}, 45_000),
  discoverList: <T>(playlistId: string, videoId: string | null = null) =>
    request<{ playlistId: string; items: T[] }>(
      `/api/discover/list?playlistId=${encodeURIComponent(playlistId)}${videoId ? `&videoId=${encodeURIComponent(videoId)}` : ""}`,
      {},
      30_000,
    ),
  discoverMood: <T>(params: string) =>
    request<{ title: string | null; shelves: T[] }>(`/api/discover/mood?params=${encodeURIComponent(params)}`, {}, 30_000),

  downloads: (status = "all") => request<{ jobs: DownloadJob[]; active: number }>(`/api/downloads?status=${status}`),
  download: (payload: { videoIds?: (string | { videoId: string; title?: string; artist?: string; thumbnailUrl?: string })[]; query?: string; playlistId?: number }) =>
    // `inLibrary`: songs already on the server, added to this account's library at once (no job)
    request<{ jobs: DownloadJob[]; inLibrary?: { videoId: string; trackId: number }[] }>("/api/downloads", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  cancelDownload: (id: number) => request<{ deleted: boolean }>(`/api/downloads/${id}`, { method: "DELETE" }),
  clearDownloads: (status = "all") =>
    request<{ cleared: number }>("/api/downloads/clear", { method: "POST", body: JSON.stringify({ status }) }),

  playlists: () => request<{ playlists: Playlist[] }>("/api/playlists"),
  /** `addedAt[i]`: when `tracks[i]` went into the playlist (an older server leaves it out) */
  playlist: (id: number) => request<{ playlist: Playlist; tracks: Track[]; addedAt?: number[] }>(`/api/playlists/${id}`),
  createPlaylist: (name: string, trackIds: number[] = []) =>
    request<Playlist>("/api/playlists", { method: "POST", body: JSON.stringify({ name, trackIds }) }),
  renamePlaylist: (id: number, name: string) =>
    request<Playlist>(`/api/playlists/${id}`, { method: "PATCH", body: JSON.stringify({ name }) }),
  deletePlaylist: (id: number) => request<{ deleted: boolean }>(`/api/playlists/${id}`, { method: "DELETE" }),
  // ---- playlist covers (covers.ts): the picture itself is the body; both answer the playlist
  uploadPlaylistCover: (id: number, image: Blob) =>
    request<Playlist>(`/api/playlists/${id}/cover`, { method: "POST", body: image, headers: { "Content-Type": image.type || "image/jpeg" } }, 60_000),
  resetPlaylistCover: (id: number) => request<Playlist>(`/api/playlists/${id}/cover`, { method: "DELETE" }),
  // ---- taste and Rewind (server/src/genres.ts, server/src/rewind.ts): this account's own
  taste: () => request<Taste>("/api/taste"),
  rewind: (range: RewindRange) =>
    request<Rewind>(`/api/rewind?range=${encodeURIComponent(range)}&tz=${new Date().getTimezoneOffset()}`, {}, 30_000),
  // ---- discover playlists (discover-playlists.ts): popular Spotify / YouTube playlists, own request
  discoverPlaylists: <T>() => request<{ shelves: T[] }>("/api/discover/playlists", {}, 60_000),
  discoverPlaylist: <T>(source: string, id: string) =>
    request<T>(`/api/discover/playlists/${encodeURIComponent(source)}/${encodeURIComponent(id)}`, {}, 45_000),
  addToPlaylist: (id: number, trackIds: number[]) =>
    request<{ added: number; skipped: number }>(`/api/playlists/${id}/tracks`, {
      method: "POST",
      body: JSON.stringify({ trackIds }),
    }),
  removeFromPlaylist: (id: number, trackId: number) =>
    request<{ deleted: boolean }>(`/api/playlists/${id}/tracks/${trackId}`, { method: "DELETE" }),
  reorderPlaylist: (id: number, trackIds: number[]) =>
    request<{ ok: boolean }>(`/api/playlists/${id}/order`, { method: "PUT", body: JSON.stringify({ trackIds }) }),

  // ---- whole-playlist imports (background jobs, a batch at a time)
  importJobs: () => request<{ jobs: ImportJob[] }>("/api/import/jobs"),
  /**
   * Start an import. `existing` is true when the server answered 200: this account already
   * has an active import of the same source, and that one is returned instead — or, with
   * `upgraded`, an earlier import that had only the first 100 tracks now reads the whole list
   * (Spotify connected), `added` more of them.
   */
  createImportJob: async (payload: { url?: string; text?: string; name?: string; likedSongs?: true; youtubePlaylistId?: string }) => {
    const { status, body } = await requestFull<{ job: ImportJob; upgraded?: boolean; added?: number }>(
      "/api/import/jobs",
      { method: "POST", body: JSON.stringify(payload) },
      120_000,
    );
    return { job: body.job, existing: status === 200, upgraded: body.upgraded === true, added: body.added ?? 0 };
  },
  importJob: (id: number, tracks: ImportTrackFilter = "review", offset = 0, limit = 50) =>
    request<{ job: ImportJob; tracks: ImportJobTrack[]; tracksTotal: number }>(
      `/api/import/jobs/${id}?tracks=${tracks}&offset=${offset}&limit=${limit}`,
    ),
  importJobAction: (id: number, action: "pause" | "resume" | "cancel") =>
    request<{ job: ImportJob }>(`/api/import/jobs/${id}/${action}`, { method: "POST" }),
  pickImportTrack: (id: number, choice: { position: number; videoId: string } | { position: number; skip: true }) =>
    request<{ job: ImportJob; track: ImportJobTrack }>(`/api/import/jobs/${id}/pick`, {
      method: "POST",
      body: JSON.stringify(choice),
    }),
  extendImportJob: (id: number, text: string) =>
    request<{ job: ImportJob; added: number }>(
      `/api/import/jobs/${id}/extend`,
      { method: "POST", body: JSON.stringify({ text }) },
      120_000,
    ),
  deleteImportJob: (id: number) => request<{ deleted: boolean }>(`/api/import/jobs/${id}`, { method: "DELETE" }),

  // ---- Connect Spotify (the tokens stay on the server)
  spotifyStatus: () => request<SpotifyStatus>("/api/spotify/status"),
  spotifyPlaylists: (offset = 0, limit = 50) =>
    request<{ playlists: SpotifyPlaylistSummary[]; total: number; likedSongs: { trackCount: number } | null }>(
      `/api/spotify/playlists?offset=${offset}&limit=${limit}`,
    ),
  spotifyDisconnect: () => request<{ connected: boolean }>("/api/spotify/link", { method: "DELETE" }),

  player: () => request<PlayerState>("/api/player"),
  /**
   * Start a list (or one track), or resume with no payload. `startIndex` left out under
   * shuffle starts on a random track; `shuffle` sets the mode in the same call; `keepOrder`
   * says `trackIds` are already in play order, so shuffle does not reorder them. `queued`: that
   * many tracks after the start are songs the user queued; left out, the songs already queued
   * stay queued, next after the start.
   */
  play: (
    payload: {
      trackId?: number;
      trackIds?: number[];
      context?: string | null;
      startIndex?: number;
      shuffle?: boolean;
      keepOrder?: boolean;
      queued?: number;
    } = {},
  ) => request<PlayerState>("/api/player/play", { method: "PUT", body: JSON.stringify(payload) }),
  /** `positionMs`: where this device's audio is, when it is the one playing (see audio.heardPositionIfPlayer). */
  pause: (positionMs?: number) =>
    request<PlayerState>("/api/player/pause", { method: "PUT", body: positionMs === undefined ? undefined : JSON.stringify({ positionMs }) }),
  toggle: (positionMs?: number) =>
    request<PlayerState>("/api/player/toggle", { method: "PUT", body: positionMs === undefined ? undefined : JSON.stringify({ positionMs }) }),
  /**
   * Move playback to a device — this one when `deviceId` is left out ("Listen here"). It
   * becomes the one device that plays; the others fall silent. `play` also resumes.
   */
  transfer: (payload: { deviceId?: string; play?: boolean; positionMs?: number } = {}) =>
    request<PlayerState>("/api/player/transfer", { method: "PUT", body: JSON.stringify(payload) }),
  seek: (positionMs: number) => request<PlayerState>("/api/player/seek", { method: "PUT", body: JSON.stringify({ positionMs }) }),
  next: () => request<PlayerState>("/api/player/next", { method: "PUT" }),
  /**
   * Report that a track played to its natural end. The server applies the repeat rules
   * and ignores a report for a track it has already moved past, so every open client can
   * send it without double-skipping. Older servers do not have it (404): their ticker
   * advances on its own, so the caller treats that as "nothing to do".
   */
  finished: (trackId: number, queueIndex: number) =>
    request<PlayerState>("/api/player/finished", { method: "PUT", body: JSON.stringify({ trackId, queueIndex }) }),
  /** This device's playback log (playback-log.ts), printed in the server's log under its name. */
  clientLog: (entries: { at: number; msg: string }[]) =>
    request<{ received: number }>("/api/client-log", { method: "POST", body: JSON.stringify({ entries }) }),
  /** `skip`: to the previous song even past its first seconds (a swipe), not a restart. */
  previous: (skip = false) =>
    request<PlayerState>("/api/player/previous", { method: "PUT", body: skip ? JSON.stringify({ skip }) : undefined }),
  volume: (volume: number) => request<PlayerState>("/api/player/volume", { method: "PUT", body: JSON.stringify({ volume }) }),
  /** Mute is its own flag, not volume = 0, so unmuting restores the previous level. */
  setMuted: (muted: boolean) => request<PlayerState>("/api/player/mute", { method: "PUT", body: JSON.stringify({ muted }) }),
  shuffle: (enabled: boolean) => request<PlayerState>("/api/player/shuffle", { method: "PUT", body: JSON.stringify({ enabled }) }),
  repeat: (mode: "off" | "all" | "one") => request<PlayerState>("/api/player/repeat", { method: "PUT", body: JSON.stringify({ mode }) }),
  /** pause the music after so many minutes, or when this song ends */
  sleep: (timer: { minutes: number } | { afterTrack: true } | { off: true }) =>
    request<PlayerState>("/api/player/sleep", { method: "PUT", body: JSON.stringify(timer) }),
  autoplay: (enabled: boolean) =>
    request<PlayerState>("/api/player/autoplay", { method: "PUT", body: JSON.stringify({ enabled }) }),
  /** one track, or several in that order (a playlist added to the queue) */
  queueAdd: (tracks: number | number[], next = false) =>
    request<PlayerState>("/api/player/queue", {
      method: "POST",
      body: JSON.stringify(typeof tracks === "number" ? { trackId: tracks, next } : { trackIds: tracks, next }),
    }),
  queueRemove: (index: number) => request<PlayerState>(`/api/player/queue/${index}`, { method: "DELETE" }),
  /** `keepCurrent`: the song that plays stays, as the only entry (the drawer's Clear); else everything stops */
  queueClear: (keepCurrent = false) =>
    request<PlayerState>("/api/player/queue/clear", { method: "POST", body: JSON.stringify({ keepCurrent }) }),
  /**
   * an upcoming entry in front of another (`before`, both QueueItem.index; null: to the end), in
   * play order; `queued`: whether it counts as queued right after the queued songs
   */
  queueMove: (index: number, before: number | null, trackId: number, queued?: boolean) =>
    request<PlayerState>("/api/player/queue/move", { method: "POST", body: JSON.stringify({ index, before, trackId, queued }) }),
  /** the upcoming entries sorted by a field (`desc`: the other way round), or turned round */
  queueSort: (by: TrackSortKey | "reverse", desc?: boolean) =>
    request<PlayerState>("/api/player/queue/sort", { method: "POST", body: JSON.stringify({ by, desc }) }),
  /**
   * Tell the server where this device's audio actually is: which queue item, how far in,
   * playing or not. Used to re-anchor the server clock to the audible device (it fell behind
   * while buffering) and to hand back what was played offline. 409 `session_changed` /
   * `queue_changed` / `track_unavailable`: the queue moved on elsewhere — take the server's state.
   */
  playerSync: (payload: PlayerSyncRequest) =>
    request<PlayerState>("/api/player/sync", { method: "PUT", body: JSON.stringify(payload) }),

  /** Everything this account's playlists hold, in one answer: lets playlists open with the server out of reach. */
  syncManifest: (includeLibrary = false) =>
    request<SyncManifest>(`/api/sync/manifest${includeLibrary ? "?library=1" : ""}`, {}, 30_000),

  /** Who the server thinks we are, plus which sign-in options are configured. */
  me: () =>
    request<{
      user: { id: string; name: string; email: string | null; username: string | null; image: string | null; isAnonymous: boolean; via: string } | null;
      signedIn: boolean;
      googleEnabled: boolean;
      requireLogin: boolean;
      /** the MOUSA_TOKEN gate lets this client through (true when the server has no token) */
      tokenAccepted?: boolean;
      /** people may create their own account (false: closed sign-up, accounts from the owner) */
      signUpEnabled?: boolean;
      /** an account signs in with a username as well as an email address */
      usernameEnabled?: boolean;
    }>("/api/me"),

  deviceTokens: () =>
    request<{ tokens: { id: string; label: string | null; createdAt: number; lastUsedAt: number | null }[] }>(
      "/api/device-tokens",
    ),
  createDeviceToken: (label: string) =>
    request<{ token: string; label: string; tokens: { id: string; label: string | null; createdAt: number; lastUsedAt: number | null }[] }>(
      "/api/device-tokens",
      { method: "POST", body: JSON.stringify({ label }) },
    ),
  revokeDeviceToken: (id: string) =>
    request<{ deleted: boolean; tokens: { id: string; label: string | null; createdAt: number; lastUsedAt: number | null }[] }>(
      `/api/device-tokens/${id}`,
      { method: "DELETE" },
    ),

  /** Set a new password for the signed-in account (no email, no current password). */
  changePassword: (newPassword: string) =>
    request<{ changed: boolean }>("/api/account/password", { method: "POST", body: JSON.stringify({ newPassword }) }),

  // ---- friends & sharing
  people: (q = "") => request<{ people: Person[] }>(`/api/people?q=${encodeURIComponent(q)}`),
  friends: () => request<FriendsOverview>("/api/friends"),
  requestFriend: (userId: string) =>
    request<{ status: "pending" | "accepted"; person: Person }>("/api/friends/requests", { method: "POST", body: JSON.stringify({ userId }) }),
  acceptFriend: (requestId: number) => request<{ ok: boolean }>(`/api/friends/requests/${requestId}/accept`, { method: "POST" }),
  declineFriend: (requestId: number) => request<{ ok: boolean }>(`/api/friends/requests/${requestId}/decline`, { method: "POST" }),
  unfriend: (userId: string) => request<{ ok: boolean }>(`/api/friends/${encodeURIComponent(userId)}`, { method: "DELETE" }),
  setVisibility: (id: number, visibility: Visibility) =>
    request<Playlist>(`/api/playlists/${id}/visibility`, { method: "PATCH", body: JSON.stringify({ visibility }) }),
  sharedPlaylists: () => request<{ playlists: Playlist[] }>("/api/shared/playlists"),
  followPlaylist: (id: number) => request<{ following: boolean }>(`/api/shared/playlists/${id}/follow`, { method: "POST" }),
  unfollowPlaylist: (id: number) => request<{ following: boolean }>(`/api/shared/playlists/${id}/follow`, { method: "DELETE" }),
  copyPlaylist: (id: number) => request<Playlist>(`/api/shared/playlists/${id}/copy`, { method: "POST", body: "{}" }),

  // ---- song gifts
  /** My sent and received gifts, newest first; `withUser` narrows them to one person. */
  gifts: (withUser?: string) => request<GiftsOverview>(`/api/gifts${withUser ? `?with=${encodeURIComponent(withUser)}` : ""}`),
  sendGift: (gift: NewGift) => request<Gift>("/api/gifts", { method: "POST", body: JSON.stringify(gift) }),
  /** Mark a gift sent to me opened (idempotent: the first open is what tells the sender). */
  openGift: (id: number) => request<Gift>(`/api/gifts/${id}/open`, { method: "POST" }),
  /** React to a gift sent to me; null takes the reaction back. */
  reactGift: (id: number, emoji: string | null) =>
    request<Gift>(`/api/gifts/${id}/reaction`, { method: "PUT", body: JSON.stringify({ emoji }) }),
  /** Take back a gift I sent, while it is still sealed. */
  unsendGift: (id: number) => request<{ ok: boolean }>(`/api/gifts/${id}`, { method: "DELETE" }),
};

/** Audio stream URL for the <audio> element (token in the query, no headers there). */
export function streamUrl(trackId: number): string {
  const current = token();
  // paced: sent as it is needed, not all at once (server/src/ranges.ts)
  return `/api/tracks/${trackId}/stream?pace=1${current ? `&token=${encodeURIComponent(current)}` : ""}`;
}

/** A search result's audio, relayed from YouTube without downloading it (preview.ts). */
export function previewUrl(videoId: string): string {
  const current = token();
  return `/api/youtube/${encodeURIComponent(videoId)}/audio${current ? `?token=${encodeURIComponent(current)}` : ""}`;
}

/** Cover art for a track: our own cached cover first, then the remote thumbnail. */
export function coverUrl(track: Pick<Track, "artUrl" | "thumbnailUrl">): string | null {
  if (track.artUrl) {
    const current = token();
    if (!current) return track.artUrl;
    // image requests carry no Authorization header, so the token rides in the query
    return `${track.artUrl}${track.artUrl.includes("?") ? "&" : "?"}token=${encodeURIComponent(current)}`;
  }
  return track.thumbnailUrl || null;
}

/** Media Session artwork is fetched by the OS (lock screen, car), so it needs absolute URLs. */
export function absoluteUrl(path: string): string {
  try {
    return new URL(path, window.location.href).href;
  } catch {
    return path;
  }
}

/**
 * Where "Connect Spotify" navigates. A top-level navigation carries no Authorization
 * header, so a stored server token rides in the query (the session cookie goes by itself).
 */
export function spotifyConnectUrl(): string {
  const current = token();
  return `/api/spotify/connect${current ? `?token=${encodeURIComponent(current)}` : ""}`;
}

export function playerEventsUrl(): string {
  const current = token();
  // EventSource sends no custom headers: the device names itself in the query
  const query = new URLSearchParams({ device: thisDevice.id, deviceName: thisDevice.name });
  if (current) query.set("token", current);
  return `/api/player/events?${query}`;
}

// ---------------------------------------------------------------- taste and Rewind (wire types)

export interface Taste {
  genres: { id: string; label: string; share: number }[];
  coverage: number;
  confident: boolean;
}

export type RewindRange = "4w" | "6m" | "year" | "all";

export interface Rewind {
  range: RewindRange;
  from: number;
  to: number;
  totals: { plays: number; minutes: number; tracks: number; artists: number; days: number };
  topTracks: { track: Track; plays: number; minutes: number }[];
  topArtists: { name: string; plays: number; minutes: number; tracks: number; artUrl: string | null; thumbnailUrl: string | null }[];
  topGenres: { id: string; label: string; share: number }[];
  genreCoverage: number;
  byHour: number[];
  byWeekday: number[];
  timeline: { label: string; plays: number }[];
  timelineUnit: "day" | "month";
  topDay: { date: string; plays: number } | null;
  longestStreak: number;
  firstPlay: { track: Track; at: number } | null;
}
