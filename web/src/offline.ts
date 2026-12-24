/**
 * Downloads on this device: the songs someone chose to keep here, and the object URLs the
 * audio engine plays them from.
 *
 * Nothing is downloaded on its own. (The next song in the queue is fetched ahead into memory by
 * prefetch.ts, so a change of song needs no network — that is not a download: nothing is
 * stored, and it goes once it has played.) A song comes to the device only when someone asks for it:
 * a playlist's "Download all" (every song in it), or "Download" in a song's menu (right-click,
 * or press and hold on a phone). It stays until someone removes it — "Remove download" in its
 * menu, a playlist's "Remove downloads", or "Remove all downloads" in the account dialog. No
 * expiry and no eviction: a device that runs out of space stops downloading and says so.
 *
 * One copy per song. Audio is stored by the library's track id, which is unique per song (one
 * row per file on the server), so a song in several playlists is downloaded once and shows as
 * downloaded in every list that holds it. The queue of songs still to fetch is device-wide like
 * the audio, and kept in localStorage, so a reload carries on where it stopped.
 *
 *  - Audio lives in IndexedDB (local-db.ts) as Blobs, shared by every account on the
 *    device. The stored set is mirrored in memory, so isCached() and objectUrlFor() answer
 *    synchronously — the audio engine swaps `src` in the same task (iOS background play).
 *  - One download at a time, in queue order, only while the server is reachable. Several tabs
 *    of one browser share the queue and the store: one of them downloads (a Web Lock), each
 *    changes the queue as it is saved, and they tell each other what came and went.
 *  - The manifest (GET /api/sync/manifest) is kept as a per-account snapshot, so playlists open
 *    with the server out of reach (store.ts). It decides nothing about what is downloaded.
 *  - Covers of stored tracks go to Cache Storage (`mousa-covers-v1`), where the service
 *    worker answers cover requests from. This module is the only writer of that cache, and
 *    a track's cover leaves it with the track.
 *  - Audio the old automatic downloads stored (rows without `pinned`) is deleted at load: only
 *    what someone downloaded stays.
 */
import { api, ApiError, authHeaders, coverUrl, fetchWithTimeout, isNetworkError } from "./api.ts";
import type { PlayerState, SyncManifest, Track } from "./api.ts";
import { isReachable, noteHeard, onReachabilityChange, probeNow } from "./connectivity.ts";
import { localDb, type AudioMeta } from "./local-db.ts";
import { pickAdjacent, upcomingTrackIds } from "./play-order.ts";

export interface OfflineStats {
  /** songs downloaded to this device, and their bytes */
  cachedCount: number;
  cachedBytes: number;
  /** songs waiting to download, the one downloading now included */
  queuedCount: number;
  /** the download in progress, if any */
  downloading: { trackId: number; title: string; receivedBytes: number; totalBytes: number } | null;
  /** navigator.storage.estimate(), when the browser has it */
  quotaBytes: number | null;
  usageBytes: number | null;
  /** navigator.storage.persisted() */
  persisted: boolean | null;
  /** why downloading stopped, if it did: "storage_full", "offline", "disabled" */
  blockedReason: string | null;
}

// ---------------------------------------------------------------- tuning

/** The songs still to download, in order (device-wide, like the audio). */
const QUEUE_KEY = "mousa.downloads.queue";
/** What the old automatic downloads kept in localStorage: removed with them. */
const LEGACY_KEYS = ["mousa.offline.settings", "mousa.offline.removed"];
/** Shared with the service worker (web/public/sw.js), which serves covers from it. */
const COVERS_CACHE = "mousa-covers-v1";
const MANIFEST_SNAPSHOT = "manifest";
/** Tracks after the current one that keep an object URL ready. */
const UPCOMING = 2;
/** How far ahead prepareAround looks for stored tracks when the next ones are not stored. */
const LOOKAHEAD = 200;
const SYNC_DEBOUNCE_MS = 2_000;
/** The manifest is re-read at most this often, unless something says it changed. */
const MANIFEST_MIN_INTERVAL_MS = 60_000;
/** Reasons that re-read the manifest at once, whatever its age: the app just started. */
const IMMEDIATE_FETCH_REASONS = new Set(["boot"]);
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
/** A queue left from the last visit waits this long: the app's own first requests go first. */
const BOOT_DELAY_MS = 5_000;
/** A download that receives nothing for this long is dropped and retried. */
const STALL_TIMEOUT_MS = 30_000;
/** A download cut short with the page hidden is tried again after this, doubling up to the maximum. */
const SUSPENDED_RETRY_MIN_MS = 5_000;
const SUSPENDED_RETRY_MAX_MS = 5 * 60_000;
/** Attempts per track before it is set aside, and the waits between them. */
const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [5_000, 30_000];
/** How long a track that failed MAX_ATTEMPTS times is left alone. */
const GIVE_UP_MS = 30 * 60_000;
/** The server refused us (401/403): sign-in is being sorted out elsewhere; try again later. */
const AUTH_HOLD_MS = 60_000;
/** An object URL that left the window lives this long more: an <audio> element may hold it. */
const REVOKE_DELAY_MS = 60_000;
/** Never fill more than this share of the browser's quota. */
const QUOTA_SHARE = 0.9;
/** Size to plan room for when the server did not say. */
const FALLBACK_SIZE = 10 * 1024 * 1024;
/** Download progress reaches listeners at most this often. */
const PROGRESS_INTERVAL_MS = 250;
/** Held by the tab that downloads. */
const PUMP_LOCK = "mousa-downloads";
/** The tab that downloads says it is alive at most this often… */
const ALIVE_EVERY_MS = 5_000;
/** …and unheard for this long (suspended: a tab in the background on iOS), one in front takes over. */
const TAKEOVER_MS = 45_000;
const COVER_TIMEOUT_MS = 20_000;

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

// ---------------------------------------------------------------- pure parts

/** How a list of songs stands on this device: what a playlist's Download button says. */
export interface ListDownloadState {
  /** songs in the list that can be on the device: downloaded, or with a file to download */
  total: number;
  /** of those, downloaded */
  stored: number;
  /** of those, waiting for a download (or downloading now) */
  queued: number;
}

/**
 * Count a list's songs on this device, each once however often the list holds it. A song whose
 * file is missing on the server counts only when it is downloaded (it still plays from here).
 */
export function listDownloadState(
  tracks: readonly Pick<Track, "id" | "missing">[],
  isStored: (id: number) => boolean,
  isQueued: (id: number) => boolean,
): ListDownloadState {
  const state: ListDownloadState = { total: 0, stored: 0, queued: 0 };
  const seen = new Set<number>();
  for (const track of tracks) {
    if (seen.has(track.id)) continue;
    seen.add(track.id);
    if (isStored(track.id)) {
      state.total++;
      state.stored++;
    } else if (!track.missing) {
      state.total++;
      if (isQueued(track.id)) state.queued++;
    }
  }
  return state;
}

/**
 * The download queue after asking for `tracks`. A song that is neither downloaded nor queued
 * joins it once, however many times it is asked for (a song in two playlists is one
 * download); a missing file never. `first`: the asked songs go ahead of the rest, the ones
 * already queued with them — one song asked for on its own does not wait behind a
 * 1,000-song playlist.
 */
export function enqueue(
  queue: readonly number[],
  tracks: readonly Pick<Track, "id" | "missing">[],
  isStored: (id: number) => boolean,
  { first = false }: { first?: boolean } = {},
): { queue: number[]; added: number[] } {
  const queued = new Set(queue);
  const asked: number[] = [];
  const added: number[] = [];
  const seen = new Set<number>();
  for (const track of tracks) {
    if (seen.has(track.id) || track.missing || isStored(track.id)) continue;
    seen.add(track.id);
    asked.push(track.id);
    if (!queued.has(track.id)) added.push(track.id);
  }
  if (!first) return { queue: [...queue, ...added], added };
  const ahead = new Set(asked);
  return { queue: [...asked, ...queue.filter((id) => !ahead.has(id))], added };
}

/** A row the old automatic downloads stored, rather than a song someone downloaded. */
export function isLegacyCache(meta: Pick<AudioMeta, "pinned">): boolean {
  return meta.pinned !== true;
}

/**
 * Did the whole body arrive? Judged against the response's own length — the server's
 * database size can be stale (Lidarr retags files in place) — and, without one (a chunked
 * answer), anything at all counts: a stalled or dropped connection is caught on its own.
 */
export function bodyComplete(received: number, expected: number | null): boolean {
  return expected !== null && expected > 0 ? received === expected : received > 0;
}

/** The type to give a track's Blob: Safari will not play an untyped object URL. */
export function mimeOf(track: Track): string {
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

/** The signed-in account; null: signed out, and nothing downloads. */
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
/** Bumped whenever a track is stored or dropped, or the queue changes (offlineRevision()). */
let revision = 0;

/** Songs to download, in order (saved in QUEUE_KEY). A Set keeps insertion order. */
let queue = new Set<number>();
/** What the asker knew of each queued song (title, size, type, cover), until it is stored. */
const asked = new Map<number, Track>();

let manifest: SyncManifest | null = null;
let manifestTrackMap: Map<number, Track> | null = null;
let manifestFetchedAt = 0;

/** The player state prepareAround() last saw (what this device plays or is about to). */
let player: PlayerState | null = null;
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

const objectUrls = new Map<number, string>();
const creatingUrls = new Map<number, Promise<string | null>>();
const revokeTimers = new Map<number, ReturnType<typeof setTimeout>>();

interface Download {
  track: Track;
  controller: AbortController;
  received: number;
  total: number;
  /** why we aborted it ourselves; null while it runs (or failed on its own) */
  abortReason: string | null;
}

/**
 * What a download cut short — the page hidden, the connection gone — had received, so the next
 * attempt asks for the rest (Range + If-Range: the server sends the whole file instead if it
 * changed). Starting over each time, a big file never got through on a patchy connection.
 */
interface PartialDownload {
  trackId: number;
  etag: string;
  blob: Blob;
}

let inflight: Download | null = null;
let partial: PartialDownload | null = null;
/** When the page was last hidden (0: not this run). iOS suspends a hidden page mid-download. */
let lastHiddenAt = 0;
/** How long until a download cut short in the background is tried again there (doubles up to the maximum). */
let suspendedDelay = SUSPENDED_RETRY_MIN_MS;
let pumping = false;
let pumpAgain = false;
let wakeTimer: ReturnType<typeof setTimeout> | null = null;
let wakeTimerAt = 0;
/** A queue left from the last visit waits until then; a new ask does not. */
let bootHoldUntil = 0;
/** The server refused us: downloads wait until then. */
let authHoldUntil = 0;
let storageFull = false;
const failures = new Map<number, { count: number; retryAt: number }>();
/** Times a stored copy failed to play this run: a file that keeps breaking is not fetched again. */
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

// ---------------------------------------------------------------- other tabs

/** What tabs tell each other: a tab that downloads lives, or the stored songs changed. */
type TabMessage = "alive" | "stored";
const tabs = typeof BroadcastChannel === "function" && typeof document !== "undefined" ? new BroadcastChannel("mousa-downloads") : null;
let otherTabHeardAt = 0;
let toldAliveAt = 0;

function tellTabs(message: TabMessage): void {
  if (message === "alive") {
    if (Date.now() - toldAliveAt < ALIVE_EVERY_MS) return;
    toldAliveAt = Date.now();
  }
  tabs?.postMessage(message);
}

function listenToTabs(): void {
  if (tabs) {
    tabs.onmessage = (event: MessageEvent<TabMessage>) => {
      if (event.data === "alive") otherTabHeardAt = Date.now();
      else void refreshStored();
    };
  }
  // the queue, changed by another tab (this event is only for the others)
  if (typeof window !== "undefined") {
    window.addEventListener("storage", (event) => {
      if (event.key !== QUEUE_KEY) return;
      loadQueue();
      dropUnwanted();
      marksChanged();
      void pump();
    });
  }
}

/** Another tab stored songs or deleted some: the list as it is now. */
async function refreshStored(): Promise<void> {
  const before = revision;
  const metas = await localDb.audioMeta().catch(() => null);
  if (!metas) return;
  // something came or went here while the list was read: it may miss that
  if (revision !== before) return refreshStored();
  const now = new Set<number>();
  for (const meta of metas) {
    if (!meta || typeof meta.id !== "number" || isLegacyCache(meta)) continue;
    now.add(meta.id);
    stored.set(meta.id, meta);
  }
  for (const id of [...stored.keys()]) {
    if (now.has(id)) continue;
    stored.delete(id);
    dropObjectUrl(id, false);
  }
  marksChanged();
  void refreshEstimate();
}

/**
 * Run `work` with the downloads to this tab alone. Without Web Locks (plain http) every tab
 * downloads for itself, as before: the same song may then come twice, but is stored once.
 * `alive` says whether it still is this tab's: another one may have taken over.
 */
async function aloneInPump(work: (alive: () => boolean) => Promise<void>): Promise<void> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks) return work(() => true);
  const giveUp = new AbortController();
  let ours = true;
  let takeoverTimer: ReturnType<typeof setTimeout> | null = null;
  otherTabHeardAt = Date.now();
  const watch = (): void => {
    const quietFor = Date.now() - otherTabHeardAt;
    if (quietFor >= TAKEOVER_MS && document.visibilityState === "visible") return giveUp.abort("silent");
    takeoverTimer = setTimeout(watch, Math.max(1_000, TAKEOVER_MS - quietFor));
  };
  takeoverTimer = setTimeout(watch, TAKEOVER_MS);
  const run = async (): Promise<void> => {
    if (takeoverTimer) clearTimeout(takeoverTimer);
    takeoverTimer = null;
    await work(() => ours);
  };
  try {
    await locks.request(PUMP_LOCK, { signal: giveUp.signal }, run).catch((err: unknown) => {
      if (!giveUp.signal.aborted) throw err;
      return locks.request(PUMP_LOCK, { steal: true }, run);
    });
  } catch (err) {
    if ((err as Error)?.name !== "AbortError") throw err;
    ours = false;
    // a tab in front took over while this one was suspended: it has the queue now
    abortDownload("taken over");
  } finally {
    if (takeoverTimer) clearTimeout(takeoverTimer);
  }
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

/** What is on the device, or on its way, changed: the marks are redrawn. */
function marksChanged(): void {
  revision++;
  notify();
}

/** Told whenever the stored tracks, the queue or the download progress change. */
export function onOfflineChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Bumped only when a track is stored or dropped or the queue changes (not on progress ticks),
 * so a listener can tell "redraw the downloaded marks" from "redraw the progress bar".
 */
export function offlineRevision(): number {
  return revision;
}

// ---------------------------------------------------------------- the queue

/** The saved queue is this tab's own: false when it could not be saved (storage blocked or full). */
let queueSaved = true;

/** The queue as it is saved — by whichever tab changed it last. Read again before every change. */
function loadQueue(): void {
  if (!queueSaved) return;
  try {
    const raw = localStorage.getItem(QUEUE_KEY);
    const saved = raw ? (JSON.parse(raw) as unknown) : null;
    if (Array.isArray(saved)) queue = new Set(saved.filter((id): id is number => Number.isInteger(id)));
  } catch {
    /* storage blocked, or not ours to read: nothing queued */
  }
  try {
    for (const key of LEGACY_KEYS) localStorage.removeItem(key);
  } catch {
    /* nothing to tidy */
  }
}

function saveQueue(): void {
  try {
    localStorage.setItem(QUEUE_KEY, JSON.stringify([...queue]));
    queueSaved = true;
  } catch {
    // kept for this run only
    queueSaved = false;
  }
}

/** A download or a kept part of one that is not in the queue any more goes. */
function dropUnwanted(): void {
  if (inflight && !queue.has(inflight.track.id)) abortDownload("cancelled");
  if (partial && !queue.has(partial.trackId)) partial = null;
}

/** The queue changed: keep it, redraw the marks, and get going. */
function queueChanged(): void {
  saveQueue();
  marksChanged();
  void pump();
}

// ---------------------------------------------------------------- lifecycle

/** Start (or switch to) this account; null signs out, and downloading stops. Idempotent per account. */
export function startOffline(nextAccountId: string | null): void {
  if (nextAccountId === accountId) return;
  accountEpoch++;
  abortDownload("stopped");
  for (const timer of [syncTimer, bootTimer, wakeTimer]) if (timer) clearTimeout(timer);
  syncTimer = bootTimer = wakeTimer = null;
  forceFetch = null;
  partial = null;
  // the manifest is the old account's; downloads and their queue stay — they are the device's
  accountId = nextAccountId;
  manifest = null;
  manifestTrackMap = null;
  manifestFetchedAt = 0;
  failures.clear();
  storageFull = false;
  authHoldUntil = 0;
  bootHoldUntil = Date.now() + BOOT_DELAY_MS;
  notify();
  if (!nextAccountId) return;

  init();
  const epoch = accountEpoch;
  void localDb.getSnapshot<SyncManifest>(nextAccountId, MANIFEST_SNAPSHOT).then((snapshot) => {
    if (epoch !== accountEpoch || manifest || !isManifest(snapshot)) return;
    setManifest(snapshot);
    notify();
  });
  bootTimer = setTimeout(() => {
    bootTimer = null;
    requestSync("boot");
  }, Math.max(0, BOOT_DELAY_MS - SYNC_DEBOUNCE_MS));
  void pump();
}

/** Once per page: the queue, connectivity, the stored list, the storage estimate. */
function init(): void {
  if (initialised) return;
  initialised = true;
  loadQueue();
  listenToTabs();
  onReachabilityChange((reachable) => {
    if (reachable) {
      requestSync("reconnect");
      void pump();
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
 * Read the list of stored tracks into memory, deleting what the old automatic downloads left
 * (isLegacyCache). IndexedDB that does not open (yet — WebKit can leave an open request
 * hanging; local-db.ts gives up on it after a moment) is asked again later, with backoff:
 * meanwhile nothing counts as stored and nothing downloads. Never throws.
 */
async function loadStored(): Promise<void> {
  const legacy: number[] = [];
  let metas: AudioMeta[];
  try {
    metas = await localDb.audioMeta();
  } catch (err) {
    console.warn("[mousa] could not read the downloads on this device, trying again later:", (err as Error).message);
    dbAvailable = false;
    // answer "not stored" at once rather than every lookup waiting on a database that is not there
    storedLoaded = true;
    notify();
    setTimeout(() => void loadStored(), dbRetryDelay);
    dbRetryDelay = Math.min(dbRetryDelay * 2, DB_RETRY_MAX_MS);
    return;
  }
  for (const meta of metas) {
    if (!meta || typeof meta.id !== "number") continue;
    if (isLegacyCache(meta)) legacy.push(meta.id);
    else stored.set(meta.id, meta);
  }
  dbAvailable = true;
  storedLoaded = true;
  // a song downloaded since it was queued (another tab) needs no second download
  let tidied = false;
  for (const id of queue) {
    if (!stored.has(id)) continue;
    queue.delete(id);
    tidied = true;
  }
  if (tidied) saveQueue();
  // object URLs prepareAround() asked for before the list was in (a legacy copy's is retired)
  for (const id of legacy) dropObjectUrl(id, false);
  for (const id of [...windowIds, ...warmIds]) if (stored.has(id) && !objectUrls.has(id)) void ensureObjectUrl(id);
  marksChanged();
  if (legacy.length > 0) {
    console.info(`[mousa] removing ${legacy.length} song(s) the old automatic downloads left on this device`);
    await localDb.deleteAudios(legacy);
    void refreshEstimate();
  }
  void pruneCovers();
  void pump();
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
 * The account's playlists may have changed: re-read the manifest (debounced). "boot" re-reads
 * it at once; "playlists" and "reconnect" soon (see SOON_FETCH_REASONS); anything else
 * ("resume") only once it is MANIFEST_MIN_INTERVAL_MS old. A reconnect also retries the
 * downloads that failed, as they may have failed for want of a connection.
 */
export function requestSync(reason: string): void {
  if (!accountId) return;
  if (IMMEDIATE_FETCH_REASONS.has(reason)) forceFetch = "now";
  else if (SOON_FETCH_REASONS.has(reason) && forceFetch !== "now") forceFetch = "soon";
  if (reason === "reconnect") failures.clear();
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
  notify();
  void pump();
}

// ---------------------------------------------------------------- storage

/**
 * Delete stored tracks: their bytes, their object URLs (later, if in use) and their covers.
 * The caller redraws the marks (marksChanged) and refreshes the estimate once for the lot.
 */
async function deleteStored(ids: readonly number[]): Promise<void> {
  const gone = ids.filter((id) => stored.delete(id));
  if (gone.length === 0) return;
  for (const id of gone) {
    dropObjectUrl(id, false);
    void deleteCover(id);
  }
  // a device out of room may download again
  storageFull = false;
  await localDb.deleteAudios(gone);
  tellTabs("stored");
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
 * Is there room for `bytes` more within QUOTA_SHARE of the quota? Nothing is deleted to make
 * room: downloads stay until someone removes them. Without an estimate the answer is yes, and
 * a QuotaExceededError from the write says otherwise.
 */
async function hasRoom(bytes: number): Promise<boolean> {
  const estimate = await refreshEstimate();
  return !estimate || estimate.usage + bytes <= estimate.quota * QUOTA_SHARE;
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

/** Whether this track's audio is downloaded to this device (synchronous, from memory). */
export function isCached(trackId: number): boolean {
  return stored.has(trackId);
}

/** Whether this track waits for a download to this device (or is downloading now). */
export function isQueued(trackId: number): boolean {
  return queue.has(trackId) && !stored.has(trackId);
}

/** Whether this browser can keep downloads at all (no IndexedDB in a private window, say). */
export function canStoreDownloads(): boolean {
  return dbAvailable !== false && typeof indexedDB !== "undefined";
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
      const meta = stored.get(trackId);
      // (a database that cannot be read rejects instead: that is no proof the bytes are gone)
      if (meta) {
        // metadata without its bytes: forget it, and download the song again
        console.warn(`[mousa] the downloaded copy of track ${trackId} is gone: downloading it again`);
        await deleteStored([trackId]);
        if (meta.track) asked.set(trackId, meta.track);
        queue.add(trackId);
        queueChanged();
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
    console.warn(`[mousa] could not open the downloaded copy of track ${trackId}:`, (err as Error).message);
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
 * Take a URL out of service (its file was deleted). It is revoked after the delay, and never
 * while its track is current: playback of that copy carries on.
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
 * order that are downloaded, revoking the rest. Nothing is downloaded for it.
 */
export function prepareAround(state: PlayerState | null): void {
  player = state;
  const next = new Set<number>();
  if (state?.track) next.add(state.track.id);
  if (state) {
    const ahead = upcomingTrackIds(state, LOOKAHEAD);
    // the next few in play order (one not downloaded simply streams)…
    for (const id of ahead.slice(0, UPCOMING)) next.add(id);
    // …and the next few that ARE downloaded: offline, an advance skips what is not on the
    // device and lands on one of these, and it has to find its URL ready (same task, iOS)
    let storedAhead = 0;
    for (const id of ahead) {
      if (storedAhead >= UPCOMING) break;
      if (!stored.has(id)) continue;
      next.add(id);
      storedAhead++;
    }
    // …and the one before it that is downloaded: "previous" (a swipe back) swaps in this task too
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
  return accountId !== null && dbAvailable === true && storedLoaded && isReachable() && !storageFull;
}

/**
 * A download died with the page hidden. iOS has suspended the page then, and it goes on when the
 * app is opened (visibilitychange). But a page that plays music runs on behind a locked screen,
 * where nothing else would start the queue again: look after a while. (Frozen, the timer waits.)
 */
function retryInBackground(): void {
  wakeAt(Date.now() + suspendedDelay);
  suspendedDelay = Math.min(suspendedDelay * 2, SUSPENDED_RETRY_MAX_MS);
  void probeNow();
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

/** The first queued song that is not downloaded and may be tried now. */
function nextJob(): number | null {
  if (!canDownload()) return null;
  const now = Date.now();
  const hold = Math.max(bootHoldUntil, authHoldUntil);
  if (now < hold) {
    wakeAt(hold);
    return null;
  }
  let soonest = Infinity;
  for (const id of queue) {
    if (stored.has(id)) continue;
    const retryAt = failures.get(id)?.retryAt ?? 0;
    if (retryAt > now) {
      soonest = Math.min(soonest, retryAt);
      continue;
    }
    return id;
  }
  if (soonest < Infinity) wakeAt(soonest);
  return null;
}

/**
 * What is known of a queued song: what the asker passed, the manifest's copy, or the server's
 * (after a reload, a song downloaded on its own). "gone": it is no longer in the library;
 * null: the server could not be asked.
 */
async function trackFor(id: number): Promise<Track | "gone" | null> {
  const known = asked.get(id) ?? manifestTracks().get(id);
  if (known) return known;
  try {
    const track = await api.track(id);
    asked.set(id, track);
    return track;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return "gone";
    if (isNetworkError(err)) await probeNow();
    return null;
  }
}

/** Take a song off the queue for good (deleted from the library). */
function dropFromQueue(id: number, why: string): void {
  console.warn(`[mousa] not downloading track ${id}: ${why}`);
  loadQueue();
  queue.delete(id);
  asked.delete(id);
  failures.delete(id);
  queueChanged();
}

/**
 * The download loop: one file at a time, in queue order, then the covers. Only one runs; a
 * call while it runs makes it look again before it stops. Never throws.
 */
async function pump(): Promise<void> {
  if (pumping) {
    pumpAgain = true;
    return;
  }
  // nothing to do is found out without waiting for a tab that has
  if (nextJob() === null && !coversToCheck()) return;
  pumping = true;
  try {
    await aloneInPump(pumpAlone);
  } catch (err) {
    console.error("[mousa] downloads stopped:", err);
  } finally {
    pumping = false;
  }
  // asked again between the loop's last look and letting go of the lock
  if (pumpAgain) {
    pumpAgain = false;
    void pump();
  }
}

async function pumpAlone(alive: () => boolean): Promise<void> {
  do {
    pumpAgain = false;
    for (;;) {
      const id = alive() ? nextJob() : null;
      if (id === null) break;
      const epoch = accountEpoch;
      const track = await trackFor(id);
      if (epoch !== accountEpoch || !alive()) break;
      if (!queue.has(id) || stored.has(id)) continue;
      if (track === "gone") {
        dropFromQueue(id, "it is no longer in the library");
        continue;
      }
      if (!track) {
        recordFailure(id, "could not look it up");
        continue;
      }
      if (!(await hasRoom(track.fileSize || FALLBACK_SIZE))) {
        storageFull = true;
        console.warn("[mousa] storage is full: downloads stop here until space frees up");
        notify();
        break;
      }
      if (epoch !== accountEpoch || !alive()) break;
      if (!queue.has(id) || stored.has(id)) continue;
      const outcome = await download(track);
      if (outcome === "stored") suspendedDelay = SUSPENDED_RETRY_MIN_MS;
      if (outcome === "suspended") retryInBackground();
      if (outcome === "blocked" || outcome === "suspended") break;
    }
    await cacheStoredCovers();
  } while (pumpAgain && alive());
}

/** Count a failed attempt: retry after a backoff, and after MAX_ATTEMPTS leave it alone for a while. */
function recordFailure(trackId: number, why: string, giveUp = false): "failed" {
  const count = giveUp ? MAX_ATTEMPTS : (failures.get(trackId)?.count ?? 0) + 1;
  const delay = count >= MAX_ATTEMPTS ? GIVE_UP_MS : (RETRY_DELAYS_MS[count - 1] ?? GIVE_UP_MS);
  failures.set(trackId, { count, retryAt: Date.now() + delay });
  console.warn(
    `[mousa] download of track ${trackId} failed (${why}); ${count >= MAX_ATTEMPTS ? "trying again later" : "will retry"}`,
  );
  return "failed";
}

function isQuotaError(err: unknown): boolean {
  return (err as { name?: string } | null)?.name === "QuotaExceededError";
}

/**
 * The size of the whole file as an answer gives it: the total of a 206's Content-Range, else
 * Content-Length (X-File-Size where the server sends it at a pace). Null when it does not say — or when the body is encoded, as its length is
 * then not the file's.
 */
export function answeredSize(res: Response): number | null {
  const encoding = res.headers.get("content-encoding");
  if (encoding && encoding !== "identity") return null;
  const header = res.status === 206 ? /\/(\d+)\s*$/.exec(res.headers.get("content-range") ?? "")?.[1] : (res.headers.get("content-length") ?? res.headers.get("x-file-size"));
  const size = Number(header);
  return header && Number.isFinite(size) && size > 0 ? size : null;
}

/** Where a 206's bytes start in the file, or null. */
function rangeStart(res: Response): number | null {
  const start = /^bytes\s+(\d+)-/.exec(res.headers.get("content-range") ?? "")?.[1];
  return start === undefined ? null : Number(start);
}

/** An answer that is a web page or an error message, not a song: a login page in front of the server, a hotel's Wi-Fi. */
export function isNotAudio(res: Response): boolean {
  return /^(text\/|application\/(json|xhtml))/i.test(res.headers.get("content-type") ?? "");
}

type DownloadOutcome = "stored" | "failed" | "aborted" | "blocked" | "suspended";

/**
 * Fetch one track and store it. "blocked": storage is full or the server refused us, so
 * the loop should stop; "aborted": we cancelled it (or the connection went), not its fault;
 * "suspended": it died while the page was hidden (iOS suspends a backgrounded page, and its
 * connections with it) — not its fault either. However it was cut short, what had arrived is
 * kept to resume from, unless the song is no longer wanted.
 */
async function download(track: Track): Promise<DownloadOutcome> {
  const job: Download = { track, controller: new AbortController(), received: 0, total: track.fileSize, abortReason: null };
  inflight = job;
  const writes = storeEpoch;
  const startedAt = Date.now();
  const resume = partial?.trackId === track.id ? partial : null;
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
  /** Keep what arrived, when the server can tell us later whether it still holds. */
  const keepPart = (): void => {
    if (chunks.length === 0) {
      // nothing came this time: what an earlier attempt kept still stands
      partial = resume;
    } else if (etag && !etag.startsWith("W/")) {
      // (a weak validator cannot vouch for byte ranges: without a strong one the next attempt starts over)
      partial = { trackId: track.id, etag, blob: new Blob(chunks) };
    }
    chunks = [];
  };
  /** Died in the background: no strike. */
  const suspend = (): "suspended" => {
    keepPart();
    console.info(`[mousa] download of track ${track.id} cut short in the background: resuming later`);
    return "suspended";
  };
  /** Cut short in front: a strike — the first again if this attempt got further than the last one. */
  const cutShort = (why: string): "failed" => {
    if (job.received > (resume?.blob.size ?? 0)) failures.delete(track.id);
    keepPart();
    return recordFailure(track.id, why);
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
      // refused, or the server in trouble: that says nothing about the bytes held already
      if (res.status === 401 || res.status === 403 || res.status >= 500) keepPart();
      if (res.status === 401 || res.status === 403) {
        // every other track would be refused too: wait for sign-in to be sorted out
        authHoldUntil = Date.now() + AUTH_HOLD_MS;
        wakeAt(authHoldUntil);
        console.warn(`[mousa] downloads held: the server refused them (HTTP ${res.status})`);
        return "blocked";
      }
      // deleted from the library: it is not coming back
      if (res.status === 404) {
        dropFromQueue(track.id, "it is no longer in the library");
        return "failed";
      }
      // its file is gone from the server's disk (a drive unmounted?): no point retrying soon
      return recordFailure(track.id, `HTTP ${res.status}`, res.status === 410);
    }
    if (isNotAudio(res)) {
      void res.body?.cancel().catch(() => undefined);
      keepPart();
      authHoldUntil = Date.now() + AUTH_HOLD_MS;
      wakeAt(authHoldUntil);
      console.warn("[mousa] downloads held: something in front of the server answered with a page instead of the song");
      return "blocked";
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
        noteHeard();
        job.received += value.byteLength;
        tellTabs("alive");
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
    if (job.abortReason && job.abortReason !== "offline") return "aborted";
    // checked against the answer's own length, not the database's
    if (!bodyComplete(job.received, expected)) {
      const why = `received ${job.received} of ${expected ?? "?"} bytes`;
      // more than there is: nothing to go on from
      if (expected !== null && job.received > expected) return recordFailure(track.id, why);
      return wasHidden() ? suspend() : cutShort(why);
    }
    const blob = new Blob(chunks, { type: mime });
    // one copy in memory, not two: the parts go as soon as the Blob holds them
    chunks = [];

    const meta: AudioMeta = { id: track.id, size: blob.size, mime, savedAt: Date.now(), pinned: true, track };
    try {
      await localDb.putAudio(meta, blob);
    } catch (err) {
      if (!isQuotaError(err)) return recordFailure(track.id, `could not store it: ${(err as Error).message}`);
      // nothing is deleted to make room: what is here was asked for
      storageFull = true;
      console.warn("[mousa] storage is full: downloads stop here until space frees up");
      return "blocked";
    }
    if (writes !== storeEpoch || !queue.has(track.id)) {
      // removed or cancelled while this was on its way in
      await localDb.deleteAudios([track.id]);
      return "aborted";
    }

    stored.set(track.id, meta);
    tellTabs("stored");
    loadQueue();
    queue.delete(track.id);
    asked.delete(track.id);
    failures.delete(track.id);
    if (keptOpen(track.id)) void ensureObjectUrl(track.id);
    saveQueue();
    marksChanged();
    void refreshEstimate();
    // not awaited: the next download need not wait on a picture (and this one's bytes can go)
    void cacheCover(track);
    return "stored";
  } catch (err) {
    if (job.abortReason === "offline") keepPart();
    if (job.abortReason && job.abortReason !== "stalled") return "aborted";
    // died (or went silent) while the page was in the background: no strike, resume later
    if (wasHidden()) return suspend();
    if (job.abortReason === "stalled") return cutShort(`nothing received for ${STALL_TIMEOUT_MS / 1000} s`);
    // the request never reached the server: connectivity.ts finds out whether it is still
    // there (a probe) — waited for here, or the loop would try again at once, and again
    if (isNetworkError(err)) {
      keepPart();
      await probeNow();
      return "aborted";
    }
    // the connection dropped mid-file: worth asking whether the server is still there
    void probeNow();
    return cutShort((err as Error).message || String(err));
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

/** Once per run, make sure every downloaded song has its cover — when there is nothing to download. */
/** Whether a stored song's cover has not been looked after yet this run. */
function coversToCheck(): boolean {
  if (!hasCacheStorage() || !canDownload()) return false;
  for (const id of stored.keys()) if (!coversChecked.has(id)) return true;
  return false;
}

async function cacheStoredCovers(): Promise<void> {
  if (!hasCacheStorage()) return;
  const epoch = accountEpoch;
  for (const meta of [...stored.values()]) {
    if (pumpAgain || epoch !== accountEpoch || !canDownload() || Date.now() < Math.max(bootHoldUntil, authHoldUntil)) return;
    if (coversChecked.has(meta.id) || !stored.has(meta.id)) continue;
    if (meta.track?.artUrl) await cacheCover(meta.track);
    else coversChecked.add(meta.id);
  }
}

/**
 * Drop cached covers whose track is not stored here (once per page, after the stored list is
 * in): a cover left behind by an interrupted delete, or by the old automatic downloads.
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

// ---------------------------------------------------------------- what people ask for

/**
 * Download these songs to this device ("Download", a playlist's "Download all"): each one
 * not downloaded or queued yet joins the queue, once. `first` puts them ahead of what is
 * already queued. Asking again for a song that failed tries it again now. Returns how many
 * joined the queue.
 */
export function downloadTracks(tracks: readonly Track[], { first = false }: { first?: boolean } = {}): number {
  loadQueue();
  const next = enqueue([...queue], tracks, (id) => stored.has(id), { first });
  queue = new Set(next.queue);
  for (const track of tracks) {
    if (!queue.has(track.id)) continue;
    asked.set(track.id, track);
    failures.delete(track.id);
  }
  // asked for now: no waiting on the start-up grace, and a full device looks again
  bootHoldUntil = 0;
  storageFull = false;
  queueChanged();
  return next.added.length;
}

/** Stop downloading these songs (the ones not downloaded yet). Returns how many were waiting. */
export function cancelDownloads(ids: Iterable<number>): number {
  let count = 0;
  const list = [...ids];
  loadQueue();
  for (const id of list) {
    if (!queue.delete(id)) continue;
    asked.delete(id);
    failures.delete(id);
    if (!stored.has(id)) count++;
  }
  dropUnwanted();
  queueChanged();
  return count;
}

/** Stop every download that has not finished. Returns how many songs were waiting. */
export function cancelAllDownloads(): number {
  loadQueue();
  return cancelDownloads([...queue]);
}

/** Try the queue again now: space was freed outside the app, or a song failed for a while. */
export function retryDownloads(): void {
  storageFull = false;
  failures.clear();
  void pump();
  notify();
}

/**
 * Delete these songs from this device (a song's "Remove download", a playlist's "Remove
 * downloads"), and stop any of them still waiting. A song is stored once, so it goes from
 * every playlist that holds it. The object URL of the one playing stays alive until the track
 * changes, so it plays on. Returns how many were deleted and the bytes freed.
 */
export async function removeDownloads(ids: Iterable<number>): Promise<{ count: number; bytes: number }> {
  const list = [...ids];
  cancelDownloads(list);
  let bytes = 0;
  const gone = list.filter((id) => {
    const meta = stored.get(id);
    if (meta) bytes += meta.size;
    return !!meta;
  });
  await deleteStored(gone);
  marksChanged();
  void refreshEstimate();
  void pump();
  return { count: gone.length, bytes };
}

export async function removeDownload(trackId: number): Promise<void> {
  await removeDownloads([trackId]);
}

/**
 * Delete every download on this device and stop the queue. The current track's object URL
 * stays alive until the track changes, so what plays now carries on.
 */
export async function removeAllDownloads(): Promise<void> {
  storeEpoch++;
  queue.clear();
  asked.clear();
  saveQueue();
  abortDownload("removed");
  partial = null;
  stored.clear();
  await localDb.clearAudio();
  tellTabs("stored");
  for (const id of [...objectUrls.keys()]) dropObjectUrl(id, false);
  coversChecked.clear();
  failures.clear();
  brokenCounts.clear();
  storageFull = false;
  if (hasCacheStorage()) {
    try {
      await caches.delete(COVERS_CACHE);
    } catch {
      /* nothing to delete */
    }
  }
  marksChanged();
  void refreshEstimate();
}

/**
 * A downloaded copy failed to play: delete it, and download the song again — once. A file that
 * keeps breaking (or that this browser cannot decode) is not fetched in a loop: the second time
 * it is only deleted. With the server out of reach nothing is deleted: there is no other copy to
 * be had, and the browser also reports a file it could not get at just now as one it cannot play.
 * The copy is opened afresh the next time.
 */
export async function evictBroken(trackId: number): Promise<void> {
  if (!isReachable()) {
    console.warn(`[mousa] the downloaded copy of track ${trackId} did not play: kept, as the server is out of reach`);
    dropObjectUrl(trackId, true);
    return;
  }
  const times = (brokenCounts.get(trackId) ?? 0) + 1;
  brokenCounts.set(trackId, times);
  const meta = stored.get(trackId);
  // the element already failed on it: nothing is playing it any more
  dropObjectUrl(trackId, true);
  await deleteStored([trackId]);
  if (meta && times < 2) {
    console.warn(`[mousa] the downloaded copy of track ${trackId} does not play: downloading it again`);
    if (meta.track) asked.set(trackId, meta.track);
    loadQueue();
    queue = new Set([trackId, ...queue]);
  } else {
    console.warn(`[mousa] the downloaded copy of track ${trackId} does not play: removed from this device`);
  }
  queueChanged();
  void refreshEstimate();
}

// ---------------------------------------------------------------- stats and offline views

export function offlineStats(): OfflineStats {
  let cachedBytes = 0;
  for (const meta of stored.values()) cachedBytes += meta.size;
  let queuedCount = 0;
  for (const id of queue) if (!stored.has(id)) queuedCount++;
  let blockedReason: string | null = null;
  if (!accountId || dbAvailable === false) blockedReason = "disabled";
  else if (queuedCount > 0 && !isReachable()) blockedReason = "offline";
  else if (queuedCount > 0 && storageFull) blockedReason = "storage_full";
  return {
    cachedCount: stored.size,
    cachedBytes,
    queuedCount,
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
  };
}

/** The downloaded songs this device knows the details of, newest download first (offline views). */
export function storedTracks(): Track[] {
  return [...stored.values()]
    .filter((meta) => meta.track)
    .sort((a, b) => b.savedAt - a.savedAt)
    .map((meta) => meta.track as Track);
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
