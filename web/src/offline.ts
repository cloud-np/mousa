/**
 * Offline downloads: keeps this device's copy of the account's music in step with the
 * server, and hands the audio engine local object URLs for what is stored.
 *
 * The device's storage is a cache of what is about to be played, not a mirror of the account.
 * Only songs that are in one of the account's playlists are ever downloaded — a song queued
 * from Home or from a search that is in no playlist streams, and is never stored. Of those,
 * "the wanted set" (planWanted) is small: the next two tracks in play order (so a track change
 * never waits on the network), the current track and the next QUEUE_AHEAD of the queue. Not the
 * rest of the playing playlist, not every playlist: one playlist holds more than 1,000 songs,
 * several gigabytes that a phone cannot spare. Missing tracks never. Each track once, however
 * many lists hold it: the audio is stored by track id.
 *
 * What is kept follows from use (tidyStored). A stored track stays while it is wanted, or while
 * it is in a playlist and was used within the last KEEP_FOR_MS (14 days; used is the later of
 * the day it was saved and the day a play of it last started on this device — AudioMeta
 * `lastPlayedAt`). A playlist song not used for 14 days is deleted; it is downloaded again when
 * it comes round in a queue. A stored song in no playlist at all is deleted after 72 hours
 * (a playlist edit may be undone). Under storage pressure the least recently used song that is
 * not wanted goes first. The song playing now is never deleted, and with an incomplete picture
 * (no manifest or player state yet) nothing is.
 * "Remove download" (removeDownload) deletes a song for good until the next time a play of it
 * starts on this device: the removed ids are remembered here (device-wide, like the audio).
 * With auto-download off nothing is downloaded, not even the next song; what is stored still
 * plays, and expires by the same rules.
 *
 *  - Audio lives in IndexedDB (local-db.ts) as Blobs, shared by every account on the
 *    device. The stored set is mirrored in memory, so isCached() and objectUrlFor() answer
 *    synchronously — the audio engine swaps `src` in the same task (iOS background play).
 *  - One download at a time, in priority order, only while the server is reachable and
 *    the user has not paused it. A download that stops being wanted is abandoned at once.
 *  - The manifest (GET /api/sync/manifest) is kept as a per-account snapshot, so the plan
 *    holds and playlists open with the server out of reach.
 *  - Covers of stored tracks go to Cache Storage (`mousa-covers-v1`), where the service
 *    worker answers cover requests from. This module is the only writer of that cache, and
 *    a track's cover leaves it with the track.
 */
import { api, authHeaders, coverUrl, fetchWithTimeout, isNetworkError } from "./api.ts";
import type { PlayerState, SyncManifest, Track } from "./api.ts";
import { isReachable, onReachabilityChange, probeNow } from "./connectivity.ts";
import { isThisDevice } from "./device.ts";
import { localDb, type AudioMeta } from "./local-db.ts";
import { pickAdjacent, playOrderIndexOf, playOrderOf, upcomingTrackIds } from "./play-order.ts";

export interface OfflineSettings {
  /** download in the background at all (default true) */
  autoDownload: boolean;
  /** temporarily stop downloading (default false) */
  paused: boolean;
}

export interface OfflineStats {
  /** tracks stored on this device, and their bytes */
  cachedCount: number;
  cachedBytes: number;
  /** tracks the current policy wants on this device */
  wantedCount: number;
  /** wanted but not stored yet */
  pendingCount: number;
  /** the download in progress, if any */
  downloading: { trackId: number; title: string; receivedBytes: number; totalBytes: number } | null;
  /** navigator.storage.estimate(), when the browser has it */
  quotaBytes: number | null;
  usageBytes: number | null;
  /** navigator.storage.persisted() */
  persisted: boolean | null;
  /** why downloading stopped, if it did: "storage_full", "paused", "offline", "disabled" */
  blockedReason: string | null;
  settings: OfflineSettings;
}

// ---------------------------------------------------------------- tuning

const SETTINGS_KEY = "mousa.offline.settings";
/** Ids the user removed from this device, until a play of them starts again (device-wide). */
const REMOVED_KEY = "mousa.offline.removed";
/** The newest this many removed ids are remembered; a longer list would only grow storage. */
const REMOVED_CAP = 2000;
/** Playback that starts within this of the top of a track is a new play, not a resume. */
const NEW_PLAY_MAX_POSITION_MS = 5_000;
/** Shared with the service worker (web/public/sw.js), which serves covers from it. */
const COVERS_CACHE = "mousa-covers-v1";
const MANIFEST_SNAPSHOT = "manifest";
/** Tracks after the current one that get an object URL and download first. */
const UPCOMING = 2;
/** How much of the queue (in play order, after the current item) is wanted: the rest streams. */
export const QUEUE_AHEAD = 25;
/** How far ahead prepareAround looks for stored tracks when the next ones are not stored. */
const LOOKAHEAD = 200;
const SYNC_DEBOUNCE_MS = 2_000;
/** The manifest is re-read at most this often, unless something says it changed. */
const MANIFEST_MIN_INTERVAL_MS = 60_000;
/** Reasons that re-read the manifest at once, whatever its age: the user asked, or the app just started. */
const IMMEDIATE_FETCH_REASONS = new Set(["boot", "settings"]);
/**
 * Reasons that say the manifest changed, so it is re-read before MANIFEST_MIN_INTERVAL_MS —
 * but not more often than FORCED_MIN_INTERVAL_MS: during an import every finished track
 * changes a playlist, and each would otherwise fetch the whole manifest. Calls inside the
 * interval are coalesced into one trailing fetch.
 */
const SOON_FETCH_REASONS = new Set(["reconnect", "playlists"]);
const FORCED_MIN_INTERVAL_MS = 15_000;
/** IndexedDB did not open (yet): look again after this, doubling up to the max. */
const DB_RETRY_MIN_MS = 15_000;
const DB_RETRY_MAX_MS = 5 * 60_000;
/** Let the app's own first requests (player, home, the current stream) go first. */
const BOOT_DELAY_MS = 5_000;
/** A download that receives nothing for this long is dropped and retried. */
const STALL_TIMEOUT_MS = 30_000;
/** Attempts per track before it is set aside, and the waits between them. */
const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [5_000, 30_000];
/** How long a track that failed MAX_ATTEMPTS times is left alone. */
const GIVE_UP_MS = 30 * 60_000;
/** The server refused us (401/403): sign-in is being sorted out elsewhere; try again later. */
const AUTH_HOLD_MS = 60_000;
/** An object URL that left the window lives this long more: an <audio> element may hold it. */
const REVOKE_DELAY_MS = 60_000;
/** A stored track that is in no playlist is deleted after this long (or when space is needed). */
const UNWANTED_GRACE_MS = 72 * 60 * 60_000;
/** A stored playlist track not used (saved or started playing) for this long is deleted. */
export const KEEP_FOR_MS = 14 * 24 * 60 * 60_000;
/** Never fill more than this share of the browser's quota. */
const QUOTA_SHARE = 0.9;
/** Size to plan room for when the server did not say. */
const FALLBACK_SIZE = 10 * 1024 * 1024;
/** Download progress reaches listeners at most this often. */
const PROGRESS_INTERVAL_MS = 250;
const COVER_TIMEOUT_MS = 20_000;

const DEFAULT_SETTINGS: OfflineSettings = { autoDownload: true, paused: false };

/** For files the server could not type: Safari will not play an untyped object URL. */
const MIME_BY_EXTENSION: Record<string, string> = {
  flac: "audio/flac",
  m4a: "audio/mp4",
  mp4: "audio/mp4",
  aac: "audio/aac",
  mp3: "audio/mpeg",
  opus: "audio/ogg",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  webm: "audio/webm",
  wav: "audio/wav",
};

// ---------------------------------------------------------------- planning (pure)

export interface WantedPlan {
  /**
   * Track ids the device should fetch, most important first. No duplicates, never a missing
   * track, never one outside the playlists. Empty with auto-download off.
   */
  ids: number[];
  /** Priority tier of each id, parallel to `ids`: 1 next up, 2 current, 3 the queue ahead. */
  tiers: number[];
  /** What is known about each wanted track (size, type, title, cover). */
  tracks: Map<number, Track>;
  /**
   * Stored tracks that are wanted: what `ids` would be with auto-download on. They are never
   * deleted for being unused, so with auto-download off what is stored stays.
   */
  keep: Set<number>;
  /** Every track id in any of the account's playlists: the ones worth storing at all. */
  inPlaylist: Set<number>;
}

/**
 * Queue track ids in the order they will play, starting after the current item and going
 * round to the ones before it (repeat all, or "previous"). Without a known order (shuffle
 * on an older server) plain queue order.
 */
export function queueIdsInPlayOrder(state: PlayerState): number[] {
  const order = playOrderOf(state) ?? state.queue.map((item) => item.index);
  const byIndex = new Map(state.queue.map((item) => [item.index, item]));
  const at = playOrderIndexOf(state, order);
  const ids: number[] = [];
  const n = order.length;
  for (let k = 1; k <= n; k++) {
    const position = at < 0 ? k - 1 : (at + k) % n;
    const item = byIndex.get(order[position] as number);
    if (item) ids.push(item.track.id);
  }
  return ids;
}

/** How many queue items come after the current one in play order, without wrapping. */
function itemsAfterCurrent(state: PlayerState): number {
  const order = playOrderOf(state) ?? state.queue.map((item) => item.index);
  const at = playOrderIndexOf(state, order);
  return at < 0 ? order.length : order.length - 1 - at;
}

/**
 * The wanted set for one moment: of the tracks that are in a playlist (and not missing, and
 * not removed by the user on this device), the next UPCOMING in play order, the current track
 * and the next QUEUE_AHEAD of the queue. A track in several of these is wanted once, at the
 * first. Without `autoDownload` nothing is fetched (`ids` is empty) and `keep` still says what
 * would be. With no manifest nothing is known to be in a playlist, so nothing is wanted.
 * `removed` are ids the user removed from the device: not wanted until a play of them starts
 * again (the caller drops them from the set then). Pure: no storage, no network — the sync
 * manager decides what of it to fetch or keep.
 */
export function planWanted(input: {
  player: PlayerState | null;
  manifest: SyncManifest | null;
  settings: Pick<OfflineSettings, "autoDownload">;
  removed?: ReadonlySet<number>;
}): WantedPlan {
  const { player, manifest, settings } = input;
  const removed = input.removed ?? new Set<number>();
  // the player's copy of a track is the freshest; the manifest knows the rest
  const known = new Map<number, Track>();
  for (const track of manifest?.tracks ?? []) known.set(track.id, track);
  if (player) {
    for (const item of player.queue) known.set(item.track.id, item.track);
    if (player.track) known.set(player.track.id, player.track);
  }

  const plan: WantedPlan = { ids: [], tiers: [], tracks: new Map(), keep: new Set(), inPlaylist: new Set() };
  for (const playlist of manifest?.playlists ?? []) for (const id of playlist.trackIds) plan.inPlaylist.add(id);
  const add = (id: number, tier: number): void => {
    if (plan.keep.has(id) || !plan.inPlaylist.has(id) || removed.has(id)) return;
    const track = known.get(id);
    if (!track || track.missing) return;
    plan.keep.add(id);
    if (!settings.autoDownload) return;
    plan.tracks.set(id, track);
    plan.ids.push(id);
    plan.tiers.push(tier);
  };

  if (player) {
    for (const id of upcomingTrackIds(player, UPCOMING)) add(id, 1);
    if (player.track) add(player.track.id, 2);
    // what plays from here on: round the end only with repeat all — with repeat off, the items
    // before the current one already played and are not coming back on their own
    const queue = queueIdsInPlayOrder(player);
    const ahead = player.repeat !== "all" ? queue.slice(0, itemsAfterCurrent(player)) : queue;
    for (const id of ahead.slice(0, QUEUE_AHEAD)) add(id, 3);
  }
  return plan;
}

/** What markUnwanted does to the stored tracks (pure: see tidyStored). */
export interface StoredTidy {
  /** stored tracks in no playlist: start the grace period now */
  stamp: number[];
  /** stamped tracks that are wanted or back in a playlist and in use: clear the stamp */
  clear: number[];
  /** to delete: in no playlist past the grace period, or in a playlist but unused for KEEP_FOR_MS */
  expire: number[];
}

/** When a stored track was last used: saved, or a play of it started on this device. */
export function usedAt(meta: Pick<AudioMeta, "savedAt" | "lastPlayedAt">): number {
  return Math.max(meta.savedAt, meta.lastPlayedAt ?? 0);
}

/**
 * Which stored tracks to stamp, un-stamp, or delete. A wanted track (`keep`) stays. A track in
 * a playlist stays while it was used within `keepForMs` — the 14 days are its grace, so it
 * needs no stamp — and is deleted after. A track in no playlist is stamped, and deleted once
 * the stamp is `graceMs` old. `complete` false (the plan does not know the queue or the
 * playlists yet) stamps and deletes nothing, so a half-known plan never starts a clock or
 * costs a download; the track playing now is never deleted.
 */
export function tidyStored(
  metas: Iterable<Pick<AudioMeta, "id" | "unwantedSince" | "savedAt" | "lastPlayedAt">>,
  plan: { keep: ReadonlySet<number>; inPlaylist: ReadonlySet<number> },
  options: { complete: boolean; now: number; current: number | null; graceMs: number; keepForMs: number },
): StoredTidy {
  const tidy: StoredTidy = { stamp: [], clear: [], expire: [] };
  for (const meta of metas) {
    const stamped = meta.unwantedSince !== null;
    if (plan.keep.has(meta.id)) {
      if (stamped) tidy.clear.push(meta.id);
    } else if (plan.inPlaylist.has(meta.id)) {
      if (options.now - usedAt(meta) < options.keepForMs) {
        if (stamped) tidy.clear.push(meta.id);
      } else if (options.complete && meta.id !== options.current) {
        tidy.expire.push(meta.id);
      }
    } else if (options.complete) {
      if (!stamped) tidy.stamp.push(meta.id);
      else if (options.now - (meta.unwantedSince as number) >= options.graceMs && meta.id !== options.current) tidy.expire.push(meta.id);
    }
  }
  return tidy;
}

/**
 * A stored file is current when it was saved for the size the server reports now. The
 * version is that reported size, not the size of the bytes received: the database's size can
 * lag behind a file Lidarr retagged in place (the stream sends what is on disk), and a
 * version taken from the bytes would never match the plan, so the file would be fetched
 * again on every pass. A new reported size is a new file, and is fetched again.
 */
export function versionOf(track: Pick<Track, "fileSize">): string {
  return String(track.fileSize);
}

/**
 * Did the whole body arrive? Judged against the response's own length — the server's
 * database size can be stale (see versionOf) — and, without one (a chunked answer), anything
 * at all counts: a stalled or dropped connection is caught on its own.
 */
export function bodyComplete(received: number, expected: number | null): boolean {
  return expected !== null && expected > 0 ? received === expected : received > 0;
}

function mimeOf(track: Track): string {
  if (track.mime && /^(audio|video)\//.test(track.mime)) return track.mime;
  const name = track.fileName || track.filePath || "";
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  return MIME_BY_EXTENSION[extension] ?? (track.mime || "audio/mp4");
}

function isManifest(value: unknown): value is SyncManifest {
  const candidate = value as SyncManifest | null;
  return !!candidate && Array.isArray(candidate.playlists) && Array.isArray(candidate.tracks);
}

// ---------------------------------------------------------------- state

/** The signed-in account being synced; null: nothing is synced. */
let accountId: string | null = null;
/** Bumped on every account switch: async work begun for an older account drops its result. */
let accountEpoch = 0;
/** Bumped by removeAllDownloads(): a download that lands after it must not linger. */
let storeEpoch = 0;
let initialised = false;
/** IndexedDB works here; null until known. */
let dbAvailable: boolean | null = null;

/** Stored tracks by id — the in-memory mirror of `audio_meta`. */
const stored = new Map<number, AudioMeta>();
let storedLoaded = false;
/** Bumped whenever a track is stored or dropped (offlineRevision()). */
let revision = 0;

let settings: OfflineSettings | null = null;

/** Ids the user removed from this device (oldest first), loaded from REMOVED_KEY on first use. */
let removedIds: Set<number> | null = null;
/** The track whose play last started here, and whether this device was playing at the last frame. */
let playStartedFor: number | null = null;
let wasPlayingHere = false;

let manifest: SyncManifest | null = null;
let manifestTrackMap: Map<number, Track> | null = null;
let manifestFetchedAt = 0;

/** The player state prepareAround() last saw (what this device plays or is about to). */
let player: PlayerState | null = null;
/** prepareAround() has been called: until then the queue is unknown, so nothing is marked unwanted. */
let playerKnown = false;
/** Current track + the next UPCOMING (and the one before): the tracks that keep an object URL. */
let windowIds = new Set<number>();
/**
 * Tracks a press is likely to start next, outside the queue (warmTracks: the open list's first
 * song, its shuffle pick, the row under a finger): they keep an object URL too, so the tap that
 * starts one finds its source ready in the same task.
 */
let warmIds = new Set<number>();

/** Whether a track's object URL is kept open (the window, or warmed for a press). */
function keptOpen(trackId: number): boolean {
  return windowIds.has(trackId) || warmIds.has(trackId);
}
let planSignature = "";

function emptyPlan(): WantedPlan {
  return { ids: [], tiers: [], tracks: new Map(), keep: new Set(), inPlaylist: new Set() };
}

let plan: WantedPlan = emptyPlan();
/** The ids the plan fetches (plan.keep is what it protects from eviction). */
let wantedSet = new Set<number>();

const objectUrls = new Map<number, string>();
const creatingUrls = new Map<number, Promise<string | null>>();
const revokeTimers = new Map<number, ReturnType<typeof setTimeout>>();

interface Download {
  track: Track;
  tier: number;
  controller: AbortController;
  received: number;
  total: number;
  /** why we aborted it ourselves; null while it runs (or failed on its own) */
  abortReason: string | null;
}

/**
 * What a download cut short by the page being hidden had received, so the next attempt asks
 * for the rest (Range + If-Range: the server sends the whole file instead if it changed).
 */
interface PartialDownload {
  trackId: number;
  version: string;
  etag: string;
  blob: Blob;
}

let inflight: Download | null = null;
let partial: PartialDownload | null = null;
/** When the page was last hidden (0: not this run). iOS suspends a hidden page mid-download. */
let lastHiddenAt = 0;
let pumping = false;
let pumpAgain = false;
let wakeTimer: ReturnType<typeof setTimeout> | null = null;
let wakeTimerAt = 0;
/** Downloads wait until then (boot grace, or the server refused us). */
let holdUntil = 0;
let storageFull = false;
const failures = new Map<number, { count: number; retryAt: number }>();
/** Times a stored copy failed to play this run: a file that keeps breaking is set aside. */
const brokenCounts = new Map<number, number>();
/** Tracks whose cover was looked after this run. */
const coversChecked = new Set<number>();

let syncTimer: ReturnType<typeof setTimeout> | null = null;
let syncTimerAt = 0;
let bootTimer: ReturnType<typeof setTimeout> | null = null;
/** The next sync re-reads the manifest: "now" whatever its age, "soon" once FORCED_MIN_INTERVAL_MS is up. */
let forceFetch: "now" | "soon" | null = null;
let dbRetryDelay = DB_RETRY_MIN_MS;

let quotaBytes: number | null = null;
let usageBytes: number | null = null;
let persisted: boolean | null = null;
let persistAsked = false;

const listeners = new Set<() => void>();
let progressTimer: ReturnType<typeof setTimeout> | null = null;
let lastNotifyAt = 0;

function currentTrackId(): number | null {
  return player?.track?.id ?? null;
}

// ---------------------------------------------------------------- notifications

function notify(): void {
  if (progressTimer) clearTimeout(progressTimer);
  progressTimer = null;
  lastNotifyAt = Date.now();
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch (err) {
      console.error("[mousa] offline listener failed:", err);
    }
  }
}

/** Progress ticks arrive per network chunk; listeners hear of them at most 4 times a second. */
function notifyProgress(): void {
  if (progressTimer) return;
  const wait = lastNotifyAt + PROGRESS_INTERVAL_MS - Date.now();
  if (wait <= 0) {
    notify();
    return;
  }
  progressTimer = setTimeout(() => {
    progressTimer = null;
    notify();
  }, wait);
}

/** The stored set changed. */
function storedChanged(): void {
  revision++;
  notify();
}

/** Told whenever the set of stored tracks or the download progress changes. */
export function onOfflineChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Bumped only when a track is stored or dropped (not on progress ticks), so a listener can
 * tell "redraw the downloaded marks" from "redraw the progress bar".
 */
export function offlineRevision(): number {
  return revision;
}

// ---------------------------------------------------------------- settings

function readSettings(): OfflineSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      const saved = JSON.parse(raw) as Partial<OfflineSettings> | null;
      const pick = (key: keyof OfflineSettings): boolean =>
        typeof saved?.[key] === "boolean" ? (saved[key] as boolean) : DEFAULT_SETTINGS[key];
      return { autoDownload: pick("autoDownload"), paused: pick("paused") };
    }
  } catch {
    /* storage blocked, or not ours to read: the defaults */
  }
  return { ...DEFAULT_SETTINGS };
}

export function offlineSettings(): OfflineSettings {
  settings ??= readSettings();
  return { ...settings };
}

export function setOfflineSettings(patch: Partial<OfflineSettings>): void {
  const before = offlineSettings();
  const next = { ...before };
  for (const key of ["autoDownload", "paused"] as const) {
    if (typeof patch[key] === "boolean") next[key] = patch[key] as boolean;
  }
  settings = next;
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
  } catch {
    /* kept for this run only */
  }
  if (next.paused && !before.paused) abortDownload("paused");
  replan();
  requestSync("settings");
}

// ---------------------------------------------------------------- removed by the user

function removed(): Set<number> {
  if (removedIds) return removedIds;
  removedIds = new Set();
  try {
    const raw = localStorage.getItem(REMOVED_KEY);
    const saved = raw ? (JSON.parse(raw) as unknown) : null;
    if (Array.isArray(saved)) for (const id of saved.slice(-REMOVED_CAP)) if (Number.isInteger(id)) removedIds.add(id as number);
  } catch {
    /* storage blocked, or not ours to read: nothing removed */
  }
  return removedIds;
}

function saveRemoved(): void {
  const ids = removed();
  // the oldest go first, so a set kept for years does not grow without bound
  while (ids.size > REMOVED_CAP) ids.delete(ids.values().next().value as number);
  try {
    localStorage.setItem(REMOVED_KEY, JSON.stringify([...ids]));
  } catch {
    /* kept for this run only */
  }
}

/** Remember that the user removed these from the device: they are not downloaded again until played. */
function markRemoved(trackIds: Iterable<number>): void {
  const ids = removed();
  for (const id of trackIds) {
    ids.delete(id); // re-added last: the newest stay when the cap trims
    ids.add(id);
  }
  saveRemoved();
}

/**
 * A play of the current track just started on this device (the track changed, or playback
 * began again from the top): it is used now, and a removal of it is over. Called on every
 * player frame; it acts once per play. Returns whether the removed set changed.
 */
function noteNewPlay(state: PlayerState | null): boolean {
  const playingHere = !!state?.track && state.isPlaying && isThisDevice(state.activeDevice);
  const was = wasPlayingHere;
  wasPlayingHere = playingHere;
  if (!playingHere || !state?.track) return false;
  const id = state.track.id;
  // a resume after a pause is the same play; a restart from the top is a new one
  if (id === playStartedFor && (was || state.positionMs > NEW_PLAY_MAX_POSITION_MS)) return false;
  playStartedFor = id;
  const meta = stored.get(id);
  if (meta) {
    const next = { ...meta, lastPlayedAt: Date.now() };
    stored.set(id, next);
    void localDb.putAudioMeta(next).catch(() => undefined);
  }
  if (!removed().delete(id)) return false;
  saveRemoved();
  return true;
}

// ---------------------------------------------------------------- lifecycle

/** Start (or switch to) syncing for this account; null signs the sync out. Idempotent per account. */
export function startOffline(nextAccountId: string | null): void {
  if (nextAccountId === accountId) return;
  accountEpoch++;
  abortDownload("stopped");
  for (const timer of [syncTimer, bootTimer, wakeTimer]) if (timer) clearTimeout(timer);
  syncTimer = bootTimer = wakeTimer = null;
  forceFetch = null;
  partial = null;
  // the plan and manifest are the old account's; stored audio stays — it is not personal
  accountId = nextAccountId;
  manifest = null;
  manifestTrackMap = null;
  manifestFetchedAt = 0;
  failures.clear();
  storageFull = false;
  holdUntil = Date.now() + BOOT_DELAY_MS;
  replan();
  if (!nextAccountId) return;

  init();
  const epoch = accountEpoch;
  void localDb.getSnapshot<SyncManifest>(nextAccountId, MANIFEST_SNAPSHOT).then((snapshot) => {
    if (epoch !== accountEpoch || manifest || !isManifest(snapshot)) return;
    setManifest(snapshot);
    replan();
  });
  bootTimer = setTimeout(() => {
    bootTimer = null;
    requestSync("boot");
  }, Math.max(0, BOOT_DELAY_MS - SYNC_DEBOUNCE_MS));
}

/** Once per page: settings, connectivity, the stored list, the storage estimate. */
function init(): void {
  if (initialised) return;
  initialised = true;
  settings ??= readSettings();
  onReachabilityChange((reachable) => {
    if (reachable) {
      requestSync("reconnect");
    } else {
      abortDownload("offline");
      notify();
    }
  });
  if (typeof document !== "undefined") {
    if (document.visibilityState === "hidden") lastHiddenAt = Date.now();
    // iOS suspends a backgrounded page mid-download; pick up where the queue stands
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") void pump();
      else lastHiddenAt = Date.now();
    });
  }
  void loadStored().then(async () => {
    await refreshEstimate();
    await askForPersistence();
    notify();
  });
}

/**
 * Read the list of stored tracks into memory. IndexedDB that does not open (yet — WebKit can
 * leave an open request hanging; local-db.ts gives up on it after a moment) is asked again
 * later, with backoff: meanwhile nothing counts as stored and nothing downloads. Never throws.
 */
async function loadStored(): Promise<void> {
  try {
    if (!(await localDb.available())) {
      dbAvailable = false;
      // answer "not stored" at once rather than every lookup waiting on a database that is not there
      storedLoaded = true;
      notify();
      setTimeout(() => void loadStored(), dbRetryDelay);
      dbRetryDelay = Math.min(dbRetryDelay * 2, DB_RETRY_MAX_MS);
      return;
    }
    const metas = await localDb.audioMeta();
    for (const meta of metas) {
      if (meta && typeof meta.id === "number") stored.set(meta.id, meta);
    }
    dbAvailable = true;
  } catch (err) {
    console.error("[mousa] could not read the downloads on this device:", err);
  }
  storedLoaded = true;
  // object URLs prepareAround() asked for before the list was in
  for (const id of [...windowIds, ...warmIds]) if (stored.has(id) && !objectUrls.has(id)) void ensureObjectUrl(id);
  storedChanged();
  replan();
  void pruneCovers();
}

function setManifest(next: SyncManifest): void {
  manifest = next;
  manifestTrackMap = null;
}

/** Run sync() in `delay` ms — or sooner, if a sync is already due before then. */
function scheduleSync(delay: number): void {
  const at = Date.now() + delay;
  // joined, not restarted: a steady stream of calls must not postpone the sync forever
  if (syncTimer && syncTimerAt <= at) return;
  if (syncTimer) clearTimeout(syncTimer);
  syncTimerAt = at;
  syncTimer = setTimeout(() => {
    syncTimer = null;
    void sync();
  }, delay);
}

/**
 * Something the account holds may have changed (playlists, queue): re-plan soon (debounced).
 * "boot" and "settings" re-read the manifest at once; "playlists" and "reconnect" soon (see
 * SOON_FETCH_REASONS); anything else ("resume") only once it is MANIFEST_MIN_INTERVAL_MS old.
 */
export function requestSync(reason: string): void {
  if (!accountId) return;
  if (IMMEDIATE_FETCH_REASONS.has(reason)) forceFetch = "now";
  else if (SOON_FETCH_REASONS.has(reason) && forceFetch !== "now") forceFetch = "soon";
  // whatever failed may have failed for want of a connection, or of settings now changed
  if (reason === "reconnect" || reason === "settings") failures.clear();
  scheduleSync(SYNC_DEBOUNCE_MS);
}

async function sync(): Promise<void> {
  const account = accountId;
  if (!account) return;
  const epoch = accountEpoch;
  const force = forceFetch;
  forceFetch = null;
  const age = Date.now() - manifestFetchedAt;
  const due = force === "now" || age >= MANIFEST_MIN_INTERVAL_MS || (force === "soon" && age >= FORCED_MIN_INTERVAL_MS);
  if (!due && force === "soon" && isReachable()) {
    // fetched moments ago: once more when the interval is up, for every change until then
    forceFetch = "soon";
    scheduleSync(FORCED_MIN_INTERVAL_MS - age);
  }
  if (due && isReachable()) {
    manifestFetchedAt = Date.now();
    try {
      const fresh = await api.syncManifest();
      if (epoch !== accountEpoch) return;
      if (isManifest(fresh)) {
        setManifest(fresh);
        void localDb.putSnapshot(account, MANIFEST_SNAPSHOT, fresh);
      }
    } catch (err) {
      if (epoch !== accountEpoch) return;
      if (!isNetworkError(err)) console.warn("[mousa] could not read the offline manifest:", (err as Error).message);
    }
  }
  if (epoch !== accountEpoch) return;
  replan();
}

/**
 * Recompute the wanted set from what is known now, drop a download that is no longer
 * wanted (or that blocks a more urgent one), mark what nobody wants, and get going.
 */
function replan(): void {
  plan = accountId ? planWanted({ player, manifest, settings: offlineSettings(), removed: removed() }) : emptyPlan();
  wantedSet = new Set(plan.ids);
  storageFull = false; // a new plan tries again: space may have been freed meanwhile
  // the rest of a cut-short download is only worth holding on to while the track is wanted
  if (partial && !wantedSet.has(partial.trackId)) partial = null;
  if (inflight) {
    if (!wantedSet.has(inflight.track.id)) abortDownload("unwanted");
    else if (inflight.tier > 2 && urgentPending(inflight.track.id)) abortDownload("preempted");
  }
  markUnwanted();
  notify();
  void pump();
}

/** A next-up or current track still waits for its download (and may be tried now). */
function urgentPending(except: number): boolean {
  const now = Date.now();
  for (let i = 0; i < plan.ids.length && (plan.tiers[i] as number) <= 2; i++) {
    const id = plan.ids[i] as number;
    if (id === except || !needsDownload(id)) continue;
    if ((failures.get(id)?.retryAt ?? 0) > now) continue;
    return true;
  }
  return false;
}

function needsDownload(id: number): boolean {
  const track = plan.tracks.get(id);
  if (!track) return false;
  return stored.get(id)?.version !== versionOf(track);
}

// ---------------------------------------------------------------- eviction

/**
 * Apply tidyStored to the stored tracks: stamp the ones in no playlist, clear the stamp of
 * those wanted or in use again, delete the expired. Only with the full picture: no manifest
 * yet (fresh account, offline) or no player state would make every playlist track look unused.
 */
function markUnwanted(): void {
  if (!accountId || !storedLoaded) return;
  const now = Date.now();
  const { stamp, clear, expire } = tidyStored(stored.values(), plan, {
    complete: playerKnown && manifest !== null,
    now,
    current: currentTrackId(),
    graceMs: UNWANTED_GRACE_MS,
    keepForMs: KEEP_FOR_MS,
  });
  for (const id of clear) stored.set(id, { ...(stored.get(id) as AudioMeta), unwantedSince: null });
  for (const id of stamp) stored.set(id, { ...(stored.get(id) as AudioMeta), unwantedSince: now });
  const touched = [...clear, ...stamp];
  if (touched.length === 0 && expire.length === 0) return;
  void (async () => {
    for (const id of touched) {
      const latest = stored.get(id); // as it is when written, not as it was when stamped
      if (latest) await localDb.putAudioMeta(latest);
    }
    for (const id of expire) {
      if (!plan.keep.has(id) && id !== currentTrackId()) await deleteStored(id);
    }
  })().catch((err) => console.warn("[mousa] could not tidy the downloads:", (err as Error).message));
}

/** Delete one stored track: its bytes, its object URL (later, if in use) and its cover. */
async function deleteStored(id: number): Promise<void> {
  if (!stored.has(id)) return;
  stored.delete(id);
  await localDb.deleteAudio(id);
  dropObjectUrl(id, false);
  void deleteCover(id);
  storedChanged();
  void refreshEstimate();
}

/**
 * Free at least `bytes` by deleting tracks that are not wanted, the least recently used first
 * (the one playing now never). Returns what was freed. Only with the full picture: without a
 * manifest or player state nothing is known to be unwanted.
 */
async function evictUnwanted(bytes: number): Promise<number> {
  if (!playerKnown || manifest === null) return 0;
  const current = currentTrackId();
  const victims = [...stored.values()]
    .filter((meta) => meta.id !== current && !plan.keep.has(meta.id))
    .sort((a, b) => usedAt(a) - usedAt(b));
  let freed = 0;
  for (const victim of victims) {
    if (freed >= bytes) break;
    await deleteStored(victim.id);
    freed += victim.size;
  }
  return freed;
}

async function refreshEstimate(): Promise<{ quota: number; usage: number } | null> {
  try {
    const storage = typeof navigator === "undefined" ? undefined : navigator.storage;
    if (!storage?.estimate) return null;
    const { quota, usage } = await storage.estimate();
    if (typeof quota !== "number" || typeof usage !== "number" || quota <= 0) return null;
    if (quota !== quotaBytes || usage !== usageBytes) {
      quotaBytes = quota;
      usageBytes = usage;
      notifyProgress();
    }
    return { quota, usage };
  } catch {
    return null;
  }
}

/**
 * Is there room for `bytes` more within QUOTA_SHARE of the quota? Tracks that are not
 * wanted make room if needed. Without an estimate the answer is yes, and a QuotaExceededError from
 * the write says otherwise.
 */
async function makeRoom(bytes: number): Promise<boolean> {
  const estimate = await refreshEstimate();
  if (!estimate) return true;
  const over = estimate.usage + bytes - estimate.quota * QUOTA_SHARE;
  if (over <= 0) return true;
  const freed = await evictUnwanted(over);
  if (freed > 0) void refreshEstimate();
  return freed >= over;
}

function isFirefox(): boolean {
  return typeof navigator !== "undefined" && /firefox/i.test(navigator.userAgent);
}

/** Ask once per page not to be evicted — not on Firefox, where it is a permission prompt. */
async function askForPersistence(): Promise<void> {
  try {
    const storage = typeof navigator === "undefined" ? undefined : navigator.storage;
    if (!storage?.persisted) return;
    persisted = await storage.persisted();
    if (!persisted && !persistAsked && storage.persist && !isFirefox()) {
      persistAsked = true;
      persisted = await storage.persist();
    }
  } catch {
    /* not supported here */
  }
}

/** Ask the browser not to evict our storage (call from a user gesture: Firefox prompts). */
export async function requestPersistentStorage(): Promise<boolean> {
  try {
    const storage = typeof navigator === "undefined" ? undefined : navigator.storage;
    if (!storage?.persist) return false;
    persisted = await storage.persist();
    notify();
    return persisted;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- object URLs

/** Whether this track's audio is stored on this device (synchronous, from memory). */
export function isCached(trackId: number): boolean {
  return stored.has(trackId);
}

/**
 * A ready object URL for a stored track, or null. Synchronous so the audio engine can swap
 * `src` and call play() in the same task (iOS background playback). Only tracks inside the
 * window prepareAround() keeps (current + next few) have one.
 */
export function objectUrlFor(trackId: number): string | null {
  return objectUrls.get(trackId) ?? null;
}

/** As objectUrlFor, but reads the store if needed. Null when the track is not stored. */
export async function ensureObjectUrl(trackId: number): Promise<string | null> {
  const existing = objectUrls.get(trackId);
  if (existing) return existing;
  if (storedLoaded && !stored.has(trackId)) return null;
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return null;
  let pending = creatingUrls.get(trackId);
  if (!pending) {
    pending = createObjectUrl(trackId).finally(() => creatingUrls.delete(trackId));
    creatingUrls.set(trackId, pending);
  }
  return pending;
}

async function createObjectUrl(trackId: number): Promise<string | null> {
  const epoch = storeEpoch;
  try {
    const blob = await localDb.audioBlob(trackId);
    if (epoch !== storeEpoch || (storedLoaded && !stored.has(trackId))) return null;
    if (!blob) {
      if (stored.has(trackId)) {
        // metadata without its bytes: forget it, so the track is downloaded again
        console.warn(`[mousa] the stored copy of track ${trackId} is gone: downloading it again`);
        stored.delete(trackId);
        void localDb.deleteAudio(trackId);
        void deleteCover(trackId);
        storedChanged();
        replan();
      }
      return null;
    }
    const raced = objectUrls.get(trackId);
    if (raced) return raced;
    // Safari plays an object URL only when the Blob says what it is
    const mime = stored.get(trackId)?.mime || blob.type || "audio/mp4";
    const typed = blob.type === mime ? blob : new Blob([blob], { type: mime });
    const url = URL.createObjectURL(typed);
    objectUrls.set(trackId, url);
    if (!keptOpen(trackId)) scheduleRevoke(trackId);
    return url;
  } catch (err) {
    console.warn(`[mousa] could not open the stored copy of track ${trackId}:`, (err as Error).message);
    return null;
  }
}

/**
 * Revoke a track's URL once it has been out of the window for a while — unless it came
 * back, or is the current track (the <audio> element may still be reading it).
 */
function scheduleRevoke(trackId: number): void {
  if (revokeTimers.has(trackId)) return;
  revokeTimers.set(
    trackId,
    setTimeout(() => {
      revokeTimers.delete(trackId);
      if (keptOpen(trackId) || currentTrackId() === trackId) return;
      const url = objectUrls.get(trackId);
      if (!url) return;
      objectUrls.delete(trackId);
      URL.revokeObjectURL(url);
    }, REVOKE_DELAY_MS),
  );
}

/**
 * Take a URL out of service (its file was replaced or deleted). It is revoked after the
 * delay, and never while its track is current: playback of the old copy carries on.
 */
function retireUrl(url: string, trackId: number): void {
  const check = (): void => {
    if (currentTrackId() === trackId) setTimeout(check, REVOKE_DELAY_MS);
    else URL.revokeObjectURL(url);
  };
  setTimeout(check, REVOKE_DELAY_MS);
}

function dropObjectUrl(trackId: number, now: boolean): void {
  const url = objectUrls.get(trackId);
  const timer = revokeTimers.get(trackId);
  if (timer) clearTimeout(timer);
  revokeTimers.delete(trackId);
  if (!url) return;
  objectUrls.delete(trackId);
  if (now) URL.revokeObjectURL(url);
  else retireUrl(url, trackId);
}

/**
 * The player moved: prepare object URLs for the current track and the next few in play
 * order (revoking the rest), and move those tracks to the front of the download queue.
 */
export function prepareAround(state: PlayerState | null): void {
  player = state;
  playerKnown = true;
  const removalEnded = noteNewPlay(state);
  const next = new Set<number>();
  if (state?.track) next.add(state.track.id);
  if (state) {
    const ahead = upcomingTrackIds(state, LOOKAHEAD);
    // the next few in play order (online, one not stored yet simply streams)…
    for (const id of ahead.slice(0, UPCOMING)) next.add(id);
    // …and the next few that ARE stored: offline, an advance skips what is not on the
    // device and lands on one of these, and it has to find its URL ready (same task, iOS)
    let storedAhead = 0;
    for (const id of ahead) {
      if (storedAhead >= UPCOMING) break;
      if (!stored.has(id)) continue;
      next.add(id);
      storedAhead++;
    }
    // …and the one before it that is stored: "previous" (a swipe back) swaps in this task too
    const before = pickAdjacent(state, (item) => stored.has(item.track.id), { step: -1 });
    if (before) next.add(before.item.track.id);
  }
  windowIds = next;
  for (const id of objectUrls.keys()) if (!keptOpen(id)) scheduleRevoke(id);
  for (const id of windowIds) {
    const timer = revokeTimers.get(id);
    if (timer) clearTimeout(timer);
    revokeTimers.delete(id);
    if (!objectUrls.has(id) && (!storedLoaded || stored.has(id))) void ensureObjectUrl(id);
  }
  // re-plan only when what the plan reads changed: this runs on every player frame
  const signature = state
    ? `${state.track?.id ?? ""}|${state.queueIndex}|${state.repeat}|${state.shuffle}|${state.context ?? ""}|${queueIdsInPlayOrder(state).join(",")}`
    : "";
  if (signature === planSignature && !removalEnded) return;
  planSignature = signature;
  replan();
}

/**
 * Open the stored copies of tracks a press is likely to start (at most a handful): the open
 * list's first song and its shuffle pick when the list is shown, the row under a finger on
 * pointerdown — a ~100 ms head start on the tap. Opening a copy reads IndexedDB, which takes a
 * few milliseconds; a warmed one is ready, so the tap swaps the source in its own task. Each
 * call replaces the last one's set (pass `add` to keep it); a track no longer warm or in the
 * window is let go after the usual delay.
 */
export function warmTracks(ids: readonly number[], { add = false }: { add?: boolean } = {}): void {
  const next = new Set(add ? warmIds : []);
  for (const id of ids) if (stored.has(id) || !storedLoaded) next.add(id);
  // a bound: a finger moving down a list must not open every copy it passes over
  const kept = [...next].slice(-8);
  warmIds = new Set(kept);
  for (const id of objectUrls.keys()) if (!keptOpen(id)) scheduleRevoke(id);
  for (const id of warmIds) {
    const timer = revokeTimers.get(id);
    if (timer) clearTimeout(timer);
    revokeTimers.delete(id);
    if (!objectUrls.has(id) && (!storedLoaded || stored.has(id))) void ensureObjectUrl(id);
  }
}

// ---------------------------------------------------------------- downloader

function abortDownload(reason: string): void {
  if (!inflight || inflight.abortReason) return;
  inflight.abortReason = reason;
  inflight.controller.abort();
}

function canDownload(): boolean {
  return (
    accountId !== null &&
    dbAvailable === true &&
    storedLoaded &&
    !offlineSettings().paused &&
    isReachable() &&
    !storageFull
  );
}

/** Run pump() again at `at` (a retry falls due, a hold ends). */
function wakeAt(at: number): void {
  if (wakeTimer && wakeTimerAt <= at) return;
  if (wakeTimer) clearTimeout(wakeTimer);
  wakeTimerAt = at;
  wakeTimer = setTimeout(() => {
    wakeTimer = null;
    void pump();
  }, Math.max(0, at - Date.now()) + 50);
}

/** The most important wanted track that is not stored (in its current version) and may be tried now. */
function nextJob(): { track: Track; tier: number } | null {
  if (!canDownload()) return null;
  const now = Date.now();
  if (now < holdUntil) {
    wakeAt(holdUntil);
    return null;
  }
  let soonest = Infinity;
  for (let i = 0; i < plan.ids.length; i++) {
    const id = plan.ids[i] as number;
    if (!needsDownload(id)) continue;
    const retryAt = failures.get(id)?.retryAt ?? 0;
    if (retryAt > now) {
      soonest = Math.min(soonest, retryAt);
      continue;
    }
    return { track: plan.tracks.get(id) as Track, tier: plan.tiers[i] as number };
  }
  if (soonest < Infinity) wakeAt(soonest);
  return null;
}

/**
 * The download loop: one file at a time, most important first, then the covers. Only one
 * runs; a call while it runs makes it look again before it stops. Never throws.
 */
async function pump(): Promise<void> {
  if (pumping) {
    pumpAgain = true;
    return;
  }
  pumping = true;
  try {
    do {
      pumpAgain = false;
      for (;;) {
        const job = nextJob();
        if (!job) break;
        const epoch = accountEpoch;
        if (!(await makeRoom(job.track.fileSize || FALLBACK_SIZE))) {
          storageFull = true;
          console.warn("[mousa] storage is full: downloads stop here until space frees up");
          notify();
          break;
        }
        if (epoch !== accountEpoch) break;
        if (!wantedSet.has(job.track.id) || !needsDownload(job.track.id)) continue;
        const outcome = await download(job.track, job.tier);
        // suspended: the page went to the background; the visibilitychange listener resumes
        if (outcome === "blocked" || outcome === "suspended") break;
      }
      await cacheStoredCovers();
    } while (pumpAgain);
  } catch (err) {
    console.error("[mousa] offline downloads stopped:", err);
  } finally {
    pumping = false;
  }
}

/** Count a failed attempt: retry after a backoff, and after MAX_ATTEMPTS leave it alone for a while. */
function recordFailure(track: Track, why: string, giveUp = false): "failed" {
  const count = giveUp ? MAX_ATTEMPTS : (failures.get(track.id)?.count ?? 0) + 1;
  const delay = count >= MAX_ATTEMPTS ? GIVE_UP_MS : (RETRY_DELAYS_MS[count - 1] ?? GIVE_UP_MS);
  failures.set(track.id, { count, retryAt: Date.now() + delay });
  console.warn(
    `[mousa] download of track ${track.id} failed (${why}); ${count >= MAX_ATTEMPTS ? "skipping it for now" : "will retry"}`,
  );
  return "failed";
}

function isQuotaError(err: unknown): boolean {
  return (err as { name?: string } | null)?.name === "QuotaExceededError";
}

/**
 * The size of the whole file as an answer gives it: the total of a 206's Content-Range, else
 * Content-Length. Null when it does not say — or when the body is encoded, as its length is
 * then not the file's.
 */
function answeredSize(res: Response): number | null {
  const encoding = res.headers.get("content-encoding");
  if (encoding && encoding !== "identity") return null;
  const header = res.status === 206 ? /\/(\d+)\s*$/.exec(res.headers.get("content-range") ?? "")?.[1] : res.headers.get("content-length");
  const size = Number(header);
  return header && Number.isFinite(size) && size > 0 ? size : null;
}

/** Where a 206's bytes start in the file, or null. */
function rangeStart(res: Response): number | null {
  const start = /^bytes\s+(\d+)-/.exec(res.headers.get("content-range") ?? "")?.[1];
  return start === undefined ? null : Number(start);
}

type DownloadOutcome = "stored" | "failed" | "aborted" | "blocked" | "suspended";

/**
 * Fetch one track and store it. "blocked": storage is full or the server refused us, so
 * the loop should stop; "aborted": we cancelled it (or the connection went), not its fault;
 * "suspended": it died while the page was hidden (iOS suspends a backgrounded page, and its
 * connections with it) — not its fault either, and what had arrived is kept to resume from.
 */
async function download(track: Track, tier: number): Promise<DownloadOutcome> {
  const job: Download = { track, tier, controller: new AbortController(), received: 0, total: track.fileSize, abortReason: null };
  inflight = job;
  const writes = storeEpoch;
  const startedAt = Date.now();
  const version = versionOf(track);
  const resume = partial?.trackId === track.id && partial.version === version ? partial : null;
  partial = null;
  /** the body so far (after a resume, the earlier part first) */
  let chunks: BlobPart[] = [];
  let etag: string | null = null;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  const armStallTimer = (): void => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => abortDownload("stalled"), STALL_TIMEOUT_MS);
  };
  const wasHidden = (): boolean =>
    lastHiddenAt >= startedAt || (typeof document !== "undefined" && document.visibilityState === "hidden");
  /** Count no strike, and keep what arrived when the server can tell us whether it still holds. */
  const suspend = (): "suspended" => {
    if (chunks.length === 0) {
      // nothing came this time: what an earlier attempt kept still stands
      partial = resume;
    } else if (etag && !etag.startsWith("W/")) {
      // (a weak validator cannot vouch for byte ranges: without a strong one the next attempt starts over)
      partial = { trackId: track.id, version, etag, blob: new Blob(chunks) };
    }
    chunks = [];
    console.info(`[mousa] download of track ${track.id} cut short in the background: resuming later`);
    return "suspended";
  };
  notify();
  try {
    armStallTimer();
    const headers = authHeaders();
    if (resume) {
      headers.set("Range", `bytes=${resume.blob.size}-`);
      headers.set("If-Range", resume.etag);
    }
    const res = await fetchWithTimeout(
      `/api/tracks/${track.id}/stream`,
      { headers, credentials: "same-origin", cache: "no-store", signal: job.controller.signal },
      0,
    );
    // 206: the rest of a download the page lost hold of; 200: the whole file (the file
    // changed since — If-Range — or there was nothing to resume)
    const resumed = res.status === 206 && resume !== null && rangeStart(res) === resume.blob.size;
    if (res.status !== 200 && !resumed) {
      void res.body?.cancel().catch(() => undefined);
      if (res.status === 401 || res.status === 403) {
        // every other track would be refused too: wait for sign-in to be sorted out
        holdUntil = Date.now() + AUTH_HOLD_MS;
        wakeAt(holdUntil);
        console.warn(`[mousa] downloads held: the server refused them (HTTP ${res.status})`);
        return "blocked";
      }
      // gone from the server or its disk: no point retrying soon
      return recordFailure(track, `HTTP ${res.status}`, res.status === 404 || res.status === 410);
    }
    etag = res.headers.get("etag");
    const expected = answeredSize(res);
    if (expected) job.total = expected;
    if (resumed && resume) {
      chunks.push(resume.blob);
      job.received = resume.blob.size;
    }

    const mime = mimeOf(track);
    const reader = res.body?.getReader();
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        job.received += value.byteLength;
        armStallTimer();
        notifyProgress();
      }
    } else {
      const raw = await res.blob();
      chunks.push(raw);
      job.received += raw.size;
    }
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = null;
    if (job.abortReason) return "aborted";
    // checked against the answer's own length, not the database's (see versionOf)
    if (!bodyComplete(job.received, expected)) {
      if (wasHidden()) return suspend();
      return recordFailure(track, `received ${job.received} of ${expected ?? "?"} bytes`);
    }
    const blob = new Blob(chunks, { type: mime });
    // one copy in memory, not two: the parts go as soon as the Blob holds them
    chunks = [];

    const previous = stored.get(track.id);
    const savedAt = Date.now();
    const meta: AudioMeta = {
      id: track.id,
      version,
      size: blob.size,
      mime,
      savedAt,
      unwantedSince: null,
      // a song saved while it plays was used now; a new file for a known song keeps its history
      lastPlayedAt: track.id === currentTrackId() && wasPlayingHere ? savedAt : (previous?.lastPlayedAt ?? null),
    };
    try {
      await localDb.putAudio(meta, blob);
    } catch (err) {
      if (!isQuotaError(err)) return recordFailure(track, `could not store it: ${(err as Error).message}`);
      const freed = await evictUnwanted(blob.size);
      let saved = false;
      if (freed >= blob.size) {
        try {
          await localDb.putAudio(meta, blob);
          saved = true;
        } catch {
          /* still no room */
        }
      }
      if (!saved) {
        storageFull = true;
        console.warn("[mousa] storage is full: downloads stop here until space frees up");
        return "blocked";
      }
    }
    if (writes !== storeEpoch) {
      // everything was removed while this was on its way in
      await localDb.deleteAudio(track.id);
      return "aborted";
    }

    stored.set(track.id, meta);
    failures.delete(track.id);
    // a replaced file: the old URL serves whoever still plays it, the window gets the new one
    if (previous && previous.version !== meta.version) dropObjectUrl(track.id, false);
    if (keptOpen(track.id)) void ensureObjectUrl(track.id);
    storedChanged();
    void refreshEstimate();
    // not awaited: the next download need not wait on a picture (and this one's bytes can go)
    void cacheCover(track);
    return "stored";
  } catch (err) {
    if (job.abortReason && job.abortReason !== "stalled") return "aborted";
    // died (or went silent) while the page was in the background: no strike, resume later
    if (wasHidden()) return suspend();
    if (job.abortReason === "stalled") return recordFailure(track, `nothing received for ${STALL_TIMEOUT_MS / 1000} s`);
    // the request never reached the server: connectivity.ts finds out whether it is still
    // there (a probe) — waited for here, or the loop would try again at once, and again
    if (isNetworkError(err)) {
      await probeNow();
      return "aborted";
    }
    // the connection dropped mid-file: worth asking whether the server is still there
    void probeNow();
    return recordFailure(track, (err as Error).message || String(err));
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    if (inflight === job) inflight = null;
    notify();
  }
}

// ---------------------------------------------------------------- covers

function coverKey(trackId: number): string {
  return `/api/tracks/${trackId}/cover`;
}

function hasCacheStorage(): boolean {
  return typeof caches !== "undefined";
}

/** Put a stored track's cover in the covers cache (our own covers only: remote thumbnails are skipped). */
async function cacheCover(track: Track): Promise<void> {
  if (!track.artUrl || !hasCacheStorage()) return;
  coversChecked.add(track.id);
  try {
    const cache = await caches.open(COVERS_CACHE);
    const key = coverKey(track.id);
    if (await cache.match(key, { ignoreVary: true })) return;
    const source = coverUrl(track);
    if (!source || new URL(source, location.href).origin !== location.origin) return;
    // manual: a cover the server no longer has redirects to YouTube, which is not ours to keep
    const res = await fetchWithTimeout(source, { credentials: "same-origin", redirect: "manual" }, COVER_TIMEOUT_MS);
    if (!res.ok || res.type !== "basic" || res.redirected) return;
    // deleted while the picture was on its way: its cover must not outlive it
    if (!stored.has(track.id)) return;
    await cache.put(key, res);
  } catch (err) {
    coversChecked.delete(track.id); // try again later in the run
    if (!isNetworkError(err)) console.warn(`[mousa] could not keep the cover of track ${track.id}:`, (err as Error).message);
  }
}

/** Once per run, make sure every stored wanted track has its cover — when there is nothing to download. */
async function cacheStoredCovers(): Promise<void> {
  if (!hasCacheStorage()) return;
  const epoch = accountEpoch;
  for (const id of plan.ids) {
    if (pumpAgain || epoch !== accountEpoch || !canDownload() || Date.now() < holdUntil) return;
    if (coversChecked.has(id) || !stored.has(id)) continue;
    const track = plan.tracks.get(id);
    if (track?.artUrl) await cacheCover(track);
  }
}

/**
 * Drop cached covers whose track is not stored here (once per page, after the stored list is
 * in): a cover left behind by an interrupted delete, or by an older service worker that kept
 * every cover any page showed.
 */
async function pruneCovers(): Promise<void> {
  if (!hasCacheStorage() || dbAvailable !== true) return;
  try {
    const cache = await caches.open(COVERS_CACHE);
    for (const request of await cache.keys()) {
      const id = Number(/\/api\/tracks\/(\d+)\/cover$/.exec(new URL(request.url).pathname)?.[1]);
      if (!stored.has(id)) await cache.delete(request);
    }
  } catch {
    /* nothing to prune */
  }
}

async function deleteCover(trackId: number): Promise<void> {
  coversChecked.delete(trackId);
  if (!hasCacheStorage()) return;
  try {
    await (await caches.open(COVERS_CACHE)).delete(coverKey(trackId));
  } catch {
    /* nothing to delete */
  }
}

// ---------------------------------------------------------------- repairs

/** A stored file failed to play: drop it so it is downloaded again. */
export async function evictBroken(trackId: number): Promise<void> {
  console.warn(`[mousa] the stored copy of track ${trackId} does not play: downloading it again`);
  const times = (brokenCounts.get(trackId) ?? 0) + 1;
  brokenCounts.set(trackId, times);
  // a file that keeps breaking (or that this browser cannot decode) is not fetched in a loop
  if (times >= 2) failures.set(trackId, { count: MAX_ATTEMPTS, retryAt: Date.now() + GIVE_UP_MS });
  // the element already failed on it: nothing is playing it any more
  dropObjectUrl(trackId, true);
  await deleteStored(trackId);
  replan();
}

/**
 * Delete one downloaded song from this device (the "Remove download" menu item). It is not
 * downloaded again until a play of it starts on this device — also not for the play it is
 * removed in the middle of. Its object URL stays alive until the track changes, so it plays on
 * if it is the one playing.
 */
export async function removeDownload(trackId: number): Promise<void> {
  markRemoved([trackId]);
  if (inflight?.track.id === trackId) abortDownload("removed");
  if (partial?.trackId === trackId) partial = null;
  await deleteStored(trackId);
  replan();
}

/**
 * Delete every downloaded file on this device. Settings are left alone. What was stored is
 * remembered as removed (see removeDownload), so it does not come straight back; the rest of
 * what the plan wants starts downloading again. The current track's object URL stays alive
 * until the track changes, so what plays now carries on.
 */
export async function removeAllDownloads(): Promise<void> {
  markRemoved(inflight ? [...stored.keys(), inflight.track.id] : stored.keys());
  storeEpoch++;
  abortDownload("removed");
  partial = null;
  stored.clear();
  await localDb.clearAudio();
  for (const id of [...objectUrls.keys()]) dropObjectUrl(id, false);
  coversChecked.clear();
  failures.clear();
  brokenCounts.clear();
  if (hasCacheStorage()) {
    try {
      await caches.delete(COVERS_CACHE);
    } catch {
      /* nothing to delete */
    }
  }
  storedChanged();
  void refreshEstimate();
  replan();
}

// ---------------------------------------------------------------- stats and offline views

export function offlineStats(): OfflineStats {
  const current = offlineSettings();
  let cachedBytes = 0;
  for (const meta of stored.values()) cachedBytes += meta.size;
  let pendingCount = 0;
  for (const id of plan.ids) if (needsDownload(id)) pendingCount++;
  let blockedReason: string | null = null;
  if (!accountId || dbAvailable === false) blockedReason = "disabled";
  else if (current.paused) blockedReason = "paused";
  else if (pendingCount > 0 && !isReachable()) blockedReason = "offline";
  else if (pendingCount > 0 && storageFull) blockedReason = "storage_full";
  return {
    cachedCount: stored.size,
    cachedBytes,
    wantedCount: plan.ids.length,
    pendingCount,
    downloading: inflight
      ? {
          trackId: inflight.track.id,
          title: inflight.track.title,
          receivedBytes: inflight.received,
          totalBytes: inflight.total,
        }
      : null,
    quotaBytes,
    usageBytes,
    persisted,
    blockedReason,
    settings: current,
  };
}

/** Tracks the offline manifest knows (every track in the account's playlists), for offline views. Shared: do not modify. */
export function manifestTracks(): Map<number, Track> {
  if (!manifest) return new Map();
  manifestTrackMap ??= new Map(manifest.tracks.map((track) => [track.id, track]));
  return manifestTrackMap;
}

/** The account's playlists as the offline manifest last saw them, most recently changed first. */
export function manifestPlaylists(): { id: number; name: string; updatedAt: number; trackCount: number }[] {
  if (!manifest) return [];
  return [...manifest.playlists]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((playlist) => ({
      id: playlist.id,
      name: playlist.name,
      updatedAt: playlist.updatedAt,
      trackCount: playlist.trackIds.length,
    }));
}

/**
 * One of the account's playlists as the offline manifest last saw it (name and tracks in
 * playlist order), for opening a playlist with the server out of reach. Null if unknown.
 */
export function manifestPlaylist(id: number): { id: number; name: string; updatedAt: number; tracks: Track[] } | null {
  const playlist = manifest?.playlists.find((candidate) => candidate.id === id);
  if (!playlist) return null;
  const known = manifestTracks();
  const tracks: Track[] = [];
  for (const trackId of playlist.trackIds) {
    const track = known.get(trackId);
    if (track) tracks.push(track);
  }
  return { id: playlist.id, name: playlist.name, updatedAt: playlist.updatedAt, tracks };
}
