/** Shared API-shape types (mirrors docs/API.md). */

export interface SearchResult {
  videoId: string;
  title: string;
  rawTitle: string;
  artist: string;
  channel: string | null;
  durationMs: number;
  thumbnailUrl: string | null;
  downloaded: boolean;
  trackId: number | null;
  viewCount: number | null;
  /** "song" for the YouTube Music catalogue, "video" for user uploads. */
  kind: "song" | "video";
  score: number;
}

export interface Playlist {
  id: number;
  name: string;
  description: string | null;
  coverUrl: string | null;
  source: string;
  sourceUrl: string | null;
  trackCount: number;
  totalDurationMs: number;
  createdAt: number;
  updatedAt: number;
  // ---- friends & sharing ----
  /** who may see it: the owner's choice, private until they share it */
  visibility: Visibility;
  /** set on someone else's playlist (followed or browsed): it cannot be edited */
  readOnly?: boolean;
  /** the owner, on a playlist that is not mine */
  owner?: PersonRef;
  /** whether I follow it (shared playlist views) */
  following?: boolean;
}

export type Visibility = "private" | "friends" | "network";

/** A person as other accounts see them: never an email. */
export interface PersonRef {
  id: string;
  name: string;
  image: string | null;
}

export type Relationship = "none" | "friend" | "incoming" | "outgoing";

/** Another account and how it relates to me (GET /api/people, /api/friends). */
export interface Person extends PersonRef {
  relationship: Relationship;
  /** the friendship / pending request between us: accept, decline or cancel it by this id */
  requestId: number | null;
}

/** GET /api/friends */
export interface FriendsOverview {
  friends: (Person & { email: string | null; since: number })[];
  incoming: (Person & { createdAt: number })[];
  outgoing: (Person & { createdAt: number })[];
}

export type DownloadStatus = "queued" | "running" | "done" | "error" | "canceled";

export interface DownloadJob {
  id: number;
  videoId: string;
  title: string;
  artist: string;
  thumbnailUrl: string | null;
  status: DownloadStatus;
  progress: number;
  speed: string | null;
  eta: string | null;
  error: string | null;
  trackId: number | null;
  playlistId: number | null;
  position: number | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface DownloadJobRow {
  id: number;
  video_id: string;
  title: string;
  artist: string;
  thumbnail_url: string | null;
  status: DownloadStatus;
  progress: number;
  speed: string | null;
  eta: string | null;
  error: string | null;
  track_id: number | null;
  playlist_id: number | null;
  position: number | null;
  /** Which account queued the download; its playlist gets the finished track. */
  user_id: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  /** Spotify-side tags for the finished file (null for a plain search download). */
  hint_title?: string | null;
  hint_artist?: string | null;
  hint_album?: string | null;
}

export function toDownloadJob(row: DownloadJobRow): DownloadJob {
  return {
    id: row.id,
    videoId: row.video_id,
    title: row.title,
    artist: row.artist,
    thumbnailUrl: row.thumbnail_url,
    status: row.status,
    progress: row.progress,
    speed: row.speed,
    eta: row.eta,
    error: row.error,
    trackId: row.track_id,
    playlistId: row.playlist_id,
    position: row.position,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

export type RepeatMode = "off" | "all" | "one";

export interface QueueItem {
  index: number;
  track: import("./db.ts").ExportTrack;
}

export interface PlayerState {
  track: import("./db.ts").ExportTrack | null;
  isPlaying: boolean;
  /** While playing: the position at the moment this state was produced. */
  positionMs: number;
  /** While playing: the server clock at that same moment, so `positionMs` extrapolates from it. */
  positionUpdatedAt: number;
  durationMs: number;
  volume: number;
  muted: boolean;
  shuffle: boolean;
  repeat: RepeatMode;
  /** When the queue runs out (repeat off), more songs are picked and appended. */
  autoplay: boolean;
  context: string | null;
  queue: QueueItem[];
  queueIndex: number;
  /** Queue indices in the order they play (identity when shuffle is off). */
  playOrder: number[];
  /** Where the current item sits in `playOrder`; -1 when no track is loaded. */
  playOrderIndex: number;
  /**
   * The songs the user queued ("Add to queue", "Play next") that have not started yet, as
   * queue indices in the order they play: right after the current item in `playOrder`, ahead
   * of the rest of the list — Spotify's "Next in queue". Empty with nothing loaded.
   */
  queued: number[];
  /** Monotonic per account; bumps only on a real change, so older frames can be dropped. */
  updatedAt: number;
  /**
   * Paused by the server, not by anyone: the device that played was gone for too long. One that
   * is playing all the same (a phone back from a tunnel) goes on, and says so with PUT /sync.
   */
  pausedAway?: boolean;
  /** The sleep timer: the server's clock when the music pauses by itself, or null. */
  sleepAt?: number | null;
  /** The sleep timer, set to the end of the current song. */
  sleepAfterTrack?: boolean;
  sessionId: string;
  /**
   * The one device that plays the audio (Spotify Connect style); every other device signed in
   * to the account is a remote control. Null until a device has claimed playback.
   */
  activeDevice: DeviceInfo | null;
  /** The account's devices with the player open right now (event stream connected). */
  devices: DeviceInfo[];
}

/** A browser/app instance, named by itself (X-Mousa-Device / X-Mousa-Device-Name). */
export interface DeviceInfo {
  id: string;
  name: string;
}

/**
 * The SSE `clock` frame: the position heartbeat without the queue. It never describes a
 * change — `updatedAt` is the state's own — so it only moves the clock of a state a client
 * already holds, and a client whose `updatedAt`/`trackId` differ missed a full frame.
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

/** GET /api/sync/manifest: what a device needs to keep this account's music offline. */
export interface SyncManifest {
  /** the account's playlists, each with its track ids in playlist order */
  playlists: { id: number; name: string; updatedAt: number; trackIds: number[] }[];
  /** every track those playlists reference, once (and with `?library=1` the whole library) */
  tracks: import("./db.ts").ExportTrack[];
  /** with `?library=1`: every library track whose file is present, newest first */
  libraryTrackIds?: number[];
}

export interface ImportTrack {
  position: number;
  title: string;
  artist: string;
  album: string | null;
  durationMs: number | null;
  status: "matched" | "ambiguous" | "unmatched" | "already-in-library";
  confidence: number;
  match: SearchResult | null;
  alternatives: SearchResult[];
  trackId: number | null;
}

export type ImportJobStatus = "running" | "waiting" | "paused" | "done" | "canceled" | "error";

/** A whole-playlist import working through its list in the background (imports.ts). */
export interface ImportJob {
  id: number;
  /** the mousa playlist being filled (created or reused when the job started) */
  playlistId: number;
  name: string;
  /** pasted = Exportify CSV / JSON text */
  source: "spotify" | "liked" | "pasted";
  /** how the track list was read */
  via: "api" | "embed" | "pasted";
  sourceUrl: string | null;
  status: ImportJobStatus;
  /** tracks in the source list (known so far) */
  total: number;
  /** tracks matched so far — the cursor; each batch advances it by at most batchSize */
  processed: number;
  batchSize: number;
  counts: {
    /** matched to a YouTube video (download queued or done) */
    matched: number;
    alreadyInLibrary: number;
    /** ambiguous: candidates exist, needs a human pick */
    review: number;
    /** nothing usable found */
    unmatched: number;
    /** the user chose to skip */
    skipped: number;
    /** now actually in the playlist */
    placed: number;
  };
  /** this job's downloads still queued or running */
  pendingDownloads: number;
  /** matched tracks whose download failed or was canceled (pick them again to retry) */
  downloadsFailed: number;
  /** the source only gave part of the list (embed: first 100) */
  truncated: boolean;
  /** why, and how to get the rest */
  truncatedReason: string | null;
  /** when the next batch may start (pause between batches, rate-limit backoff) */
  nextBatchAt: number | null;
  /** why the job is "waiting" */
  waitingReason: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
}

export interface ImportJobTrack {
  /** 0-based position in the source list (= playlist order) */
  position: number;
  title: string;
  artist: string;
  album: string | null;
  durationMs: number | null;
  status: "pending" | "matched" | "already-in-library" | "ambiguous" | "unmatched" | "skipped";
  confidence: number;
  match: SearchResult | null;
  alternatives: SearchResult[];
  /** the library track, once it exists */
  trackId: number | null;
  /** in the playlist yet */
  placed: boolean;
  /** why a matched track never arrived (its download failed or was canceled); null otherwise */
  downloadError: string | null;
}

export interface SpotifyTrackRef {
  position: number;
  title: string;
  artist: string;
  album: string | null;
  durationMs: number | null;
  isrc?: string | null;
}

/** Raw metadata yt-dlp gives us for one video. */
export interface VideoMeta {
  videoId: string;
  rawTitle: string;
  uploader: string | null;
  channel: string | null;
  durationMs: number;
  thumbnailUrl: string | null;
  viewCount: number | null;
  webpageUrl: string | null;
  uploadDate: string | null;
}

// ---------------------------------------------------------------- the Theme page

/** The colours a theme sets, each "#rrggbb"; the stylesheet derives its other shades from them. */
export interface ThemeColors {
  bg: string;
  bgSoft: string;
  bgRaised: string;
  bgHover: string;
  line: string;
  text: string;
  textDim: string;
  accent: string;
  danger: string;
  warn: string;
}

/** How a background image fades into the colours: evenly, towards the bottom, at the edges. */
export type BackgroundFade = "even" | "bottom" | "vignette";

/** One account's look (GET / PUT /api/theme). */
export interface ThemeSettings {
  /** the preset the colours came from; null once they were changed by hand */
  preset: string | null;
  colors: ThemeColors;
  background: {
    /** one of the account's own backgrounds (ThemeBackground.id), or none */
    id: string | null;
    /** how much of the image shows, 0.05–1 */
    strength: number;
    /** in px, 0–30 */
    blur: number;
    fade: BackgroundFade;
  };
}

/** An image an account uploaded for its background (GET /api/theme/backgrounds/{id}). */
export interface ThemeBackground {
  id: string;
  type: string;
  bytes: number;
  createdAt: number;
}

// ---- song gifts ("send with love") ----
// Documented in docs/API.md ("Song gifts"). Logic and rules live in server/src/gifts.ts.

/** The look and animation a gift opens with. */
export type GiftTheme = "love" | "friends" | "family";

/** A song one person sent another, as either side sees it. */
export interface Gift {
  id: number;
  /** relative to the caller: "in" = sent to me, "out" = I sent it */
  direction: "in" | "out";
  from: PersonRef;
  to: PersonRef;
  track: import("./db.ts").ExportTrack;
  theme: GiftTheme;
  /** 0–3 emoji the sender picked; they become part of the opening animation */
  emojis: string[];
  /** the sender's short message ("" for none, at most 280 characters) */
  note: string;
  /** the part of the song to play: null start = from the beginning, null end = to the end */
  startMs: number | null;
  endMs: number | null;
  createdAt: number;
  /** when the recipient opened it; null while it is still sealed */
  openedAt: number | null;
  /** the recipient's emoji reaction, null for none */
  reaction: string | null;
  reactedAt: number | null;
}

/** GET /api/gifts */
export interface GiftsOverview {
  /** sent and received, newest first */
  gifts: Gift[];
  /** how many gifts sent to me are still sealed */
  unopened: number;
}

/** POST /api/gifts */
export interface NewGift {
  /** the recipient's user id: must be a friend */
  to: string;
  trackId: number;
  theme: GiftTheme;
  emojis?: string[];
  note?: string;
  startMs?: number | null;
  endMs?: number | null;
}

/**
 * The live `gifts` event (/api/player/events): something happened to a gift involving me.
 * received: someone sent me one; opened / reacted: the recipient of one I sent did that;
 * unsent: the sender took back one sent to me before I opened it.
 */
export interface GiftEvent {
  type: "received" | "opened" | "reacted" | "unsent";
  giftId: number;
  /** who did it */
  by: PersonRef;
}
