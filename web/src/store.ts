/**
 * Tiny observable store. Views are plain functions; state changes re-render.
 *
 * Listeners are told which keys changed in the batch, so the renderer can leave alone
 * whatever does not depend on them — a player heartbeat or a downloads poll must not
 * rebuild the page someone is typing into.
 */
import type { DeviceInfo, DownloadJob, Playlist, SearchResult } from "../../server/src/types.ts";
import type { ImportJob, ImportJobTrack, ImportTrackFilter, PlayerState, Rewind as RewindData, RewindRange, SpotifyPlaylistSummary, SpotifyStatus, Taste, Track } from "./api.ts";
import { api, isNetworkError, NetworkError } from "./api.ts";
import { isReachable, onReachabilityChange, probeNow } from "./connectivity.ts";
import { localDb } from "./local-db.ts";
import type { DiscoverState } from "./discover.ts";
import type { FriendsState } from "./friends.ts";
import type { GiftsState } from "./gifts.ts";
import { manifestPlaylist, manifestTracks, requestSync, storedTracks } from "./offline.ts";
import { filterWords, trackMatches } from "./text-filter.ts";
import { isTrackSortKey, sortedIndices, type TrackSort } from "../../server/src/track-sort.ts";

/** A CSV / JSON export read from a file picker. */
export interface ImportFile {
  name: string;
  size: number;
  text: string;
}

export type ViewName = "discover" | "library" | "playlists" | "playlist" | "import" | "downloads" | "theme" | "friends" | "rewind" | "messages";
export type LibrarySort = "added" | "title" | "artist" | "plays" | "album";

export interface AppState {
  view: ViewName;
  library: Track[];
  libraryTotal: number;
  librarySort: LibrarySort;
  libraryFilter: string;
  /**
   * Home's own, unfiltered read of the library. It used to borrow the Library view's list,
   * so a filter typed there (or its 1000-row cap) silently changed what Home showed.
   */
  home: { tracks: Track[]; total: number; artists: { name: string; trackCount: number }[] };
  /** What this account played most recently, newest first. */
  recent: Track[];
  /** The genres this account listens to (GET /api/taste); null until known. Orders Home. */
  taste: Taste | null;
  /** The Rewind page (rewind.ts): the period shown and its numbers, per period as loaded. */
  rewind: { range: RewindRange; data: Partial<Record<RewindRange, RewindData>>; loading: boolean; error: string | null };
  playlists: Playlist[];
  /** `addedAt[i]`: when `tracks[i]` went into the playlist (absent from an older server or an offline copy) */
  currentPlaylist: { playlist: Playlist; tracks: Track[]; addedAt?: number[] } | null;
  /** Each playlist's "Sort by", kept on this device as Spotify keeps it; absent: its own (custom) order. */
  playlistSorts: Record<number, TrackSort>;
  /** What is typed in the open playlist's search (the rows it does not match are hidden); cleared for another playlist. */
  playlistFilter: string;
  searchQuery: string;
  searchResults: SearchResult[];
  /** the library's own songs that match the search box */
  searchLibrary: Track[];
  /** YouTube Music completions for what is in the search box. */
  searchSuggestions: string[];
  searchLoading: boolean;
  /**
   * A search result being listened to before it is downloaded (preview.ts): which one, and
   * whether its audio is still coming, playing or paused. Null when none is.
   */
  preview: { videoId: string; status: "loading" | "playing" | "paused" } | null;
  downloads: DownloadJob[];
  downloadsActive: number;
  player: PlayerState | null;
  queueOpen: boolean;
  /** The queue drawer's "Add songs" field: what is typed and the library's songs that match it. */
  queueSearch: { query: string; results: Track[]; loading: boolean };
  health: {
    ytdlpAvailable: boolean;
    /** Why yt-dlp is unusable, when the server says. */
    ytdlpError: string | null;
    spotifyApi: boolean;
    authRequired: boolean;
    musicDir: string;
    version: string;
  } | null;
  toast: { text: string; kind: "info" | "error" | "ok"; id: number; action?: ToastAction } | null;
  // ---- Import view: whole-playlist import jobs (imports.ts moves the data, import-view.ts draws it)
  /** This account's import jobs, newest first, as the last poll of GET /api/import/jobs saw them. */
  importJobs: ImportJob[];
  importJobsLoaded: boolean;
  /** The job to highlight (just started, or the existing one a re-submit landed on). */
  importFocus: number | null;
  /** Which start button is waiting on the server ("url", "text", "liked", "pl:<id>"), if any. */
  importBusy: string | null;
  importUrl: string;
  /** The pasted CSV, kept in state so a re-render can never wipe the textarea. */
  importText: string;
  /** Optional name for a pasted / uploaded list. */
  importName: string;
  /** A chosen CSV/JSON file, already read: a re-render cannot refill a file input. */
  importFile: ImportFile | null;
  /** The open "Add the rest" form of a truncated job (its typed text lives in importExtendText). */
  importExtend: { jobId: number; file: ImportFile | null; busy: boolean } | null;
  importExtendText: string;
  /** One-line notes under a job ("Added 1,400 tracks from the CSV"). */
  importNotes: Record<number, string>;
  /** The open review list: one job, one tab, one page. */
  importReview: {
    jobId: number;
    tab: Exclude<ImportTrackFilter, "all">;
    offset: number;
    tracks: ImportJobTrack[];
    total: number;
    loading: boolean;
    error: string | null;
  } | null;
  /** GET /api/spotify/status, once the Import view has asked (null: not known yet). */
  spotify: SpotifyStatus | null;
  spotifyError: string | null;
  /** The connected account's playlists, read page by page. */
  spotifyPlaylists: {
    items: SpotifyPlaylistSummary[];
    total: number;
    likedSongs: { trackCount: number } | null;
    loading: boolean;
    error: string | null;
  } | null;
  /**
   * The server says "playing" but this browser refused to start audio without a tap
   * (autoplay policy). The UI then offers "Tap to listen here" instead of pretending.
   */
  autoplayBlocked: boolean;
  /**
   * The song that should play here waits for the server (out of reach, and the device holds no
   * copy of it): it starts by itself once the server answers (audio.ts waitForServer).
   */
  waitingForServer: boolean;
  /** The account's devices with the player open (the server's list; for "Connect to a device"). */
  devices: DeviceInfo[];
  loading: boolean;
  /** connectivity.ts: false while the server cannot be reached (the app runs on its snapshots) */
  reachable: boolean;
  /** local-player.ts: the device is driving playback itself (offline, or reconciling after) */
  localMode: boolean;
  /** bumped whenever offline.ts stores or drops a track or its queue moves, so views can redraw "downloaded" marks */
  offlineRev: number;
  /** The Discover page: its shelves and the pages opened from it (discover.ts). */
  discover: DiscoverState;
  /** Bumped when the Theme page's markup has to change (theme.ts holds the theme itself). */
  themeRev: number;
  // ---- friends & sharing ----
  /** The Friends page: friends, requests and what is shared with me (friends.ts). */
  friends: FriendsState;
  // ---- song gifts ----
  /** Songs sent to and from me (gifts.ts); the Messages view and the badges draw from it. */
  gifts: GiftsState;
  /** The Messages view's open conversation (the other person's id); null: the list. */
  messagesWith: string | null;
}

const SORTS_KEY = "mousa.playlistSorts";

function loadPlaylistSorts(): Record<number, TrackSort> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(SORTS_KEY) ?? "{}");
    const sorts: Record<number, TrackSort> = {};
    if (stored && typeof stored === "object") {
      for (const [id, sort] of Object.entries(stored as Record<string, { by?: unknown; desc?: unknown }>)) {
        if (sort && isTrackSortKey(sort.by)) sorts[Number(id)] = { by: sort.by, desc: sort.desc === true };
      }
    }
    return sorts;
  } catch {
    return {};
  }
}

/** A playlist's "Sort by" (null: its own order), kept on this device. */
export function setPlaylistSort(id: number, sort: TrackSort | null): void {
  const sorts = { ...state.playlistSorts };
  if (sort) sorts[id] = sort;
  else delete sorts[id];
  try {
    localStorage.setItem(SORTS_KEY, JSON.stringify(sorts));
  } catch {
    // private mode: the sort lasts until the page closes
  }
  setState({ playlistSorts: sorts });
}

let shownCache: { data: AppState["currentPlaylist"]; sort: TrackSort | undefined; tracks: Track[] } | null = null;

/**
 * The open playlist's tracks in the order its page shows them: sorted by its "Sort by", or its
 * own order. A row, Play, "Add to queue" play them in this order, as in Spotify.
 */
export function shownPlaylistTracks(s: AppState = state): Track[] {
  const data = s.currentPlaylist;
  if (!data) return [];
  const sort = s.playlistSorts[data.playlist.id];
  if (!sort) return data.tracks;
  if (shownCache && shownCache.data === data && shownCache.sort === sort) return shownCache.tracks;
  // "Date added" means added to this playlist; an offline copy without those dates uses the library's
  const addedAt = data.addedAt?.length === data.tracks.length ? data.addedAt : null;
  const sortable = addedAt ? data.tracks.map((track, i) => ({ ...track, addedAt: addedAt[i] as number })) : data.tracks;
  const tracks = sortedIndices(sortable, sort).map((i) => data.tracks[i] as Track);
  shownCache = { data, sort, tracks };
  return tracks;
}

const state: AppState = {
  view: "discover",
  library: [],
  libraryTotal: 0,
  librarySort: "added",
  libraryFilter: "",
  home: { tracks: [], total: 0, artists: [] },
  recent: [],
  taste: null,
  rewind: { range: "4w", data: {}, loading: false, error: null },
  playlists: [],
  currentPlaylist: null,
  playlistSorts: loadPlaylistSorts(),
  playlistFilter: "",
  searchQuery: "",
  searchResults: [],
  searchLibrary: [],
  searchSuggestions: [],
  searchLoading: false,
  preview: null,
  downloads: [],
  downloadsActive: 0,
  player: null,
  queueOpen: false,
  queueSearch: { query: "", results: [], loading: false },
  health: null,
  toast: null,
  importJobs: [],
  importJobsLoaded: false,
  importFocus: null,
  importBusy: null,
  importUrl: "",
  importText: "",
  importName: "",
  importFile: null,
  importExtend: null,
  importExtendText: "",
  importNotes: {},
  importReview: null,
  spotify: null,
  spotifyError: null,
  spotifyPlaylists: null,
  autoplayBlocked: false,
  waitingForServer: false,
  devices: [],
  loading: false,
  reachable: true,
  localMode: false,
  offlineRev: 0,
  // the same as discover.ts's EMPTY_DISCOVER (not imported: discover.ts imports this module)
  discover: { library: null, libraryLocal: false, youtube: null, youtubeError: null, youtubeLoading: false, popular: null, popularLoading: false, filter: "all", stack: [] },
  themeRev: 0,
  // the same as friends.ts's EMPTY_FRIENDS (not imported: friends.ts imports this module)
  friends: { loaded: false, overview: null, shared: [] },
  // the same as gifts.ts's EMPTY_GIFTS (not imported: gifts.ts imports this module)
  gifts: { loaded: false, overview: null },
  messagesWith: null,
};

export type StateKey = keyof AppState;
type Listener = (state: AppState, changed: ReadonlySet<StateKey>) => void;
const listeners = new Set<Listener>();

export function getState(): AppState {
  return state;
}

export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

let scheduled = false;
let pending = new Set<StateKey>();

export function setState(patch: Partial<AppState>): void {
  Object.assign(state, patch);
  for (const key of Object.keys(patch)) pending.add(key as StateKey);
  if (scheduled) return;
  scheduled = true;
  // batch multiple setState calls in one tick
  queueMicrotask(() => {
    scheduled = false;
    const changed = pending;
    pending = new Set();
    for (const listener of listeners) listener(state, changed);
  });
}

/** A button on a toast ("Undo"): `run` is called inside the press, once. */
export interface ToastAction {
  label: string;
  run: () => void;
}

/** Long enough to read it, reach for the button and press it. */
const ACTION_TOAST_MS = 9000;

export function toast(text: string, kind: "info" | "error" | "ok" = "info", action?: ToastAction): void {
  const id = Date.now() + Math.random();
  setState({ toast: { text, kind, id, action } });
  setTimeout(() => {
    if (getState().toast?.id === id) setState({ toast: null });
  }, action ? ACTION_TOAST_MS : kind === "error" ? 6000 : 3500);
}

/**
 * Run an async action, surfacing failures as a toast instead of a blank UI. A NetworkError is
 * not one of them: the server is out of reach, the offline banner already says so once, and a
 * toast per click (or per poll) would only repeat it.
 */
export async function guard<T>(label: string, fn: () => T | Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (err) {
    if (isNetworkError(err)) {
      console.info(`[mousa] ${label}: ${err.message}`);
      return null;
    }
    toast(`${label}: ${(err as Error).message}`, "error");
    return null;
  }
}

/** The album a track belongs to: two "Greatest Hits" by different artists are two albums. */
export function albumKey(track: Track): string {
  return `${track.album?.trim() ?? ""}\n${track.albumArtist?.trim() ?? ""}`;
}

/** Album order (as the server's sort=album): album, album artist, disc, track. Unknowns last. */
export function compareAlbumOrder(a: Track, b: Track): number {
  const albumA = a.album?.trim() ?? "";
  const albumB = b.album?.trim() ?? "";
  if (!albumA !== !albumB) return albumA ? -1 : 1;
  const text = { sensitivity: "base", numeric: true } as const;
  const byAlbum = albumA.localeCompare(albumB, undefined, text);
  if (byAlbum !== 0) return byAlbum;
  const byAlbumArtist = (a.albumArtist?.trim() ?? "").localeCompare(b.albumArtist?.trim() ?? "", undefined, text);
  if (byAlbumArtist !== 0) return byAlbumArtist;
  const byDisc = (a.discNumber ?? 1) - (b.discNumber ?? 1);
  if (byDisc !== 0) return byDisc;
  const byTrack = (a.trackNumber ?? 1e9) - (b.trackNumber ?? 1e9);
  if (byTrack !== 0) return byTrack;
  return a.title.localeCompare(b.title, undefined, { sensitivity: "base", numeric: true });
}

// ---------------------------------------------------------------- snapshots

/**
 * Whose snapshots the refreshes below write (main sets it on boot and on every account
 * switch; null writes nothing). Each refresh notes it when it starts and writes only if it is
 * still the same when the answer lands, so a slow answer for the account being left can never
 * be stored as the next one's.
 */
let snapshotAccount: string | null = null;

export function setSnapshotAccount(id: string | null): void {
  if (id === snapshotAccount) return;
  snapshotAccount = id;
  // a throttled player write still waiting belongs to the account being left
  if (playerSaveTimer) clearTimeout(playerSaveTimer);
  playerSaveTimer = null;
  pendingPlayer = null;
  playerSavedKey = "";
  playerSavedQueue = null;
  playerSavedAt = 0;
}

function saveSnapshot(account: string | null, name: string, value: unknown): void {
  if (!account || account !== snapshotAccount) return;
  void localDb.putSnapshot(account, name, value);
}

/**
 * The moving clock alone is written at most this often. Every write is the whole state,
 * queue included (up to 1,000 tracks), and the SSE clock moves it every 5 s while playing.
 */
const PLAYER_SNAPSHOT_EVERY_MS = 30_000;
let playerSavedAt = 0;
/** The version, track and play/pause of the last player written. */
let playerSavedKey = "";
/** The queue of the last player written: clock frames keep the held one, a real change brings another. */
let playerSavedQueue: PlayerState["queue"] | null = null;
type HeldPlayer = { account: string; player: PlayerState; receivedAt: number };
/** The latest state not written yet, with when it arrived (its clock runs from then). */
let pendingPlayer: HeldPlayer | null = null;
/**
 * The latest state, written or not. Offline no new states arrive while a track plays on, so
 * hiding the page (and the 30 s tick while playing) writes this one again with the clock moved
 * on — or a reload would resume from where the last button press left it.
 */
let latestPlayer: HeldPlayer | null = null;
let playerSaveTimer: ReturnType<typeof setTimeout> | null = null;
let flushOnHide = false;

function playerKey(player: PlayerState): string {
  return `${player.updatedAt}:${player.track?.id ?? ""}:${player.isPlaying}:${player.volume}:${player.muted}`;
}

/**
 * Remember the player for the next start with the server out of reach (main calls this for
 * every state it applies). A real change — a new version from the server, another track,
 * play/pause, another queue (the local player keeps the version) — is written at once; the
 * moving clock at most every 30 s (the last one by a trailing write), and whatever is pending
 * when the page is hidden or unloaded — possibly the last chance before the OS kills it.
 */
export function rememberPlayer(player: PlayerState): void {
  const account = snapshotAccount;
  if (!account) return;
  if (!flushOnHide && typeof document !== "undefined") {
    flushOnHide = true;
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flushPlayer(true);
    });
    window.addEventListener("pagehide", () => flushPlayer(true));
    // Chromium drops an IndexedDB write started in pagehide on a reload (its transaction never
    // completes) but keeps one started in beforeunload — a desktop reload or tab close
    window.addEventListener("beforeunload", () => flushPlayer(true));
    // a phone playing in the background can be killed at any time: keep the position close
    setInterval(() => {
      if (latestPlayer?.player.isPlaying) flushPlayer(true);
    }, PLAYER_SNAPSHOT_EVERY_MS);
  }
  const now = Date.now();
  pendingPlayer = latestPlayer = { account, player, receivedAt: now };
  const changed = playerKey(player) !== playerSavedKey || player.queue !== playerSavedQueue;
  if (changed || now - playerSavedAt >= PLAYER_SNAPSHOT_EVERY_MS) {
    flushPlayer();
  } else if (!playerSaveTimer) {
    playerSaveTimer = setTimeout(flushPlayer, PLAYER_SNAPSHOT_EVERY_MS - (now - playerSavedAt));
  }
}

/** Write the pending state; `again` writes the latest one even if it was written already. */
function flushPlayer(again = false): void {
  if (playerSaveTimer) clearTimeout(playerSaveTimer);
  playerSaveTimer = null;
  const pending = pendingPlayer ?? (again ? latestPlayer : null);
  pendingPlayer = null;
  if (!pending) return;
  const { account, player, receivedAt } = pending;
  const now = Date.now();
  playerSavedAt = now;
  playerSavedKey = playerKey(player);
  playerSavedQueue = player.queue;
  // The snapshot comes back paused, so it has to hold where the music had got to by now. The
  // clock runs from when the state arrived (positionUpdatedAt is the server's clock, not ours).
  let positionMs = player.positionMs;
  if (player.isPlaying) positionMs += Math.max(0, now - receivedAt);
  if (player.durationMs > 0) positionMs = Math.min(positionMs, player.durationMs);
  saveSnapshot(account, "player", { ...player, positionMs, positionUpdatedAt: now });
}

/** Two playlist lists differ in what the offline manifest holds (a list, its tracks). */
function playlistsChanged(before: Playlist[], after: Playlist[]): boolean {
  const signature = (list: Playlist[]) =>
    list.map((p) => `${p.id}:${p.updatedAt}:${p.trackCount}`).sort().join(",");
  return signature(before) !== signature(after);
}

/** A fresh playlist list: snapshot it, and have the offline manifest re-read if anything moved. */
function notePlaylists(account: string | null, playlists: Playlist[]): void {
  if (playlistsChanged(state.playlists, playlists)) requestSync("playlists");
  saveSnapshot(account, "playlists", playlists);
}

// ---------------------------------------------------------------- reads

const TEXT_ORDER = { sensitivity: "base", numeric: true } as const;
const byText = (a: string | null | undefined, b: string | null | undefined) =>
  (a ?? "").localeCompare(b ?? "", undefined, TEXT_ORDER);

/** The server's orders (GET /api/tracks), for sorting here with the server out of reach. */
const LIBRARY_ORDER: Record<LibrarySort, (a: Track, b: Track) => number> = {
  added: (a, b) => b.addedAt - a.addedAt || b.id - a.id,
  title: (a, b) => byText(a.title, b.title) || a.id - b.id,
  artist: (a, b) => byText(a.artist, b.artist) || compareAlbumOrder(a, b) || a.id - b.id,
  plays: (a, b) => b.playCount - a.playCount || a.id - b.id,
  album: compareAlbumOrder,
};

/**
 * The Library with the server out of reach: Home's snapshot plus every track the offline
 * manifest knows (the account's playlists) and every song downloaded here, filtered and
 * sorted here as the server would.
 */
function knownTracks(): Track[] {
  const byId = new Map<number, Track>();
  for (const track of state.home.tracks) byId.set(track.id, track);
  for (const [id, track] of manifestTracks()) if (!byId.has(id)) byId.set(id, track);
  for (const track of storedTracks()) if (!byId.has(track.id)) byId.set(track.id, track);
  return [...byId.values()].filter((track) => !track.missing);
}

function offlineLibrary(): Pick<AppState, "library" | "libraryTotal"> {
  const words = filterWords(state.libraryFilter);
  const tracks = knownTracks().filter((track) => trackMatches(track, words));
  tracks.sort(LIBRARY_ORDER[state.librarySort]);
  return { library: tracks.slice(0, 1000), libraryTotal: tracks.length };
}

/** The library's songs that match a search, with or without the server: a title's before an artist's or album's. */
export async function searchLibrary(query: string, limit: number): Promise<Track[]> {
  const words = filterWords(query);
  if (words.length === 0) return [];
  let tracks: Track[] | null = null;
  if (isReachable()) {
    tracks = await api.tracks({ q: query.trim(), sort: "plays", order: "desc", limit: 200 }).then(
      (answer) => answer.tracks,
      (err) => {
        if (!isNetworkError(err)) throw err;
        return null;
      },
    );
  }
  tracks ??= knownTracks().filter((track) => trackMatches(track, words)).sort(LIBRARY_ORDER.plays);
  const inTitle = (track: Track) => Number(trackMatches({ title: track.title }, words));
  return tracks
    .map((track) => ({ track, first: inTitle(track) }))
    .sort((a, b) => b.first - a.first)
    .slice(0, limit)
    .map((entry) => entry.track);
}

export async function refreshLibrary(): Promise<void> {
  if (!isReachable()) {
    setState(offlineLibrary());
    return;
  }
  const sort = state.librarySort;
  let answer: { tracks: Track[]; total: number };
  try {
    answer = await api.tracks({
      q: state.libraryFilter || undefined,
      sort,
      order: sort === "added" || sort === "plays" ? "desc" : "asc",
      limit: 1000,
    });
  } catch (err) {
    if (!isNetworkError(err)) throw err;
    setState(offlineLibrary());
    return;
  }
  const { tracks, total } = answer;
  // A server without sort=album answers in its default order; sorting here makes the
  // view right either way (and is a no-op when the server already did it).
  if (sort === "album") tracks.sort(compareAlbumOrder);
  setState({ library: tracks, libraryTotal: total });
}

/** Home's data: newest additions and the artist list, never filtered. */
export async function refreshHome(): Promise<void> {
  // offline: Home keeps what it shows (the snapshot); the offline banner says why
  if (!isReachable()) return;
  const account = snapshotAccount;
  const [{ tracks, total }, artists] = await Promise.all([
    api.tracks({ sort: "added", order: "desc", limit: 1000 }),
    api.artists().then((r) => r.artists).catch(() => null),
  ]);
  let byArtist = artists?.map((a) => ({ name: a.name, trackCount: a.trackCount }));
  if (!byArtist) {
    const counts = new Map<string, number>();
    for (const track of tracks) if (track.artist) counts.set(track.artist, (counts.get(track.artist) ?? 0) + 1);
    byArtist = [...counts].map(([name, trackCount]) => ({ name, trackCount }));
  }
  byArtist = byArtist.filter((a) => a.name).sort((a, b) => b.trackCount - a.trackCount);
  const home = { tracks, total, artists: byArtist };
  setState({ home });
  saveSnapshot(account, "home", home);
}

export async function refreshPlaylists(): Promise<void> {
  if (!isReachable()) return;
  const account = snapshotAccount;
  const { playlists } = await api.playlists();
  notePlaylists(account, playlists);
  setState({ playlists });
}

/**
 * Re-read every playlist — the sidebar's track counts, the Playlists grid — and, when one
 * is open, its tracks as well, in a single update so the open playlist's header and its
 * sidebar entry can never disagree. Whatever adds or removes tracks (the picker, a
 * deleted track, a finished download) calls this rather than refreshing half of it.
 */
export async function refreshPlaylistData(): Promise<void> {
  if (!isReachable()) return;
  const account = snapshotAccount;
  const openId = state.currentPlaylist?.playlist.id;
  const [{ playlists }, open] = await Promise.all([
    api.playlists(),
    openId === undefined ? null : api.playlist(openId).catch(() => null),
  ]);
  notePlaylists(account, playlists);
  if (open) saveSnapshot(account, `playlist:${open.playlist.id}`, open);
  setState(open ? { playlists, currentPlaylist: open } : { playlists });
}

/** Re-read this account's play history (after a track changes, or on boot). */
export async function refreshRecent(): Promise<void> {
  if (!isReachable()) return;
  const account = snapshotAccount;
  const { tracks } = await api.recent();
  setState({ recent: tracks });
  saveSnapshot(account, "recent", tracks);
}

/** Re-read the genres this account listens to (Home's "Your sound", and how it orders). */
export async function refreshTaste(): Promise<void> {
  if (!isReachable()) return;
  const taste = await api.taste();
  // the same answer must not count as a change
  if (JSON.stringify(taste) === JSON.stringify(state.taste)) return;
  setState({ taste });
}

export async function refreshDownloads(): Promise<void> {
  // the download queue lives on the server: offline, the last list it gave stays as it was
  if (!isReachable()) return;
  const { jobs, active } = await api.downloads();
  // The poll runs every few seconds; an identical answer must not count as a change.
  if (active === state.downloadsActive && JSON.stringify(jobs) === JSON.stringify(state.downloads)) return;
  setState({ downloads: jobs, downloadsActive: active });
}

export async function openPlaylist(id: number): Promise<void> {
  const account = snapshotAccount;
  // a search typed in a playlist goes with leaving it; the same one, re-read where it is open, keeps it
  const filter = (shown: { playlist: Playlist }) =>
    state.view === "playlist" && state.currentPlaylist?.playlist.id === shown.playlist.id ? {} : { playlistFilter: "" };
  if (isReachable()) {
    try {
      const data = await api.playlist(id);
      saveSnapshot(account, `playlist:${id}`, data);
      setState({ ...filter(data), currentPlaylist: data, view: "playlist" });
      return;
    } catch (err) {
      if (!isNetworkError(err)) throw err;
    }
  }
  const stored = await offlinePlaylist(account, id);
  // not a NetworkError: someone asked for this playlist, so say why it does not open
  if (!stored) throw new Error("that playlist is not stored on this device yet");
  setState({ ...filter(stored), currentPlaylist: stored, view: "playlist" });
}

/**
 * A playlist with the server out of reach: as it was last opened on this device, or as the
 * offline manifest knows it when that is newer (or all there is). The manifest has only the
 * name and the tracks; the rest is taken from what the app last saw of the playlist, so it
 * reads as a whole Playlist.
 */
async function offlinePlaylist(account: string | null, id: number): Promise<{ playlist: Playlist; tracks: Track[] } | null> {
  const snapshot = account
    ? await localDb.getSnapshot<{ playlist: Playlist; tracks: Track[] }>(account, `playlist:${id}`)
    : null;
  const known = manifestPlaylist(id);
  if (snapshot && (!known || known.updatedAt <= snapshot.playlist.updatedAt)) return snapshot;
  if (!known) return null;
  const seen = snapshot?.playlist ?? state.playlists.find((playlist) => playlist.id === id);
  const playlist: Playlist = {
    id: known.id,
    name: known.name,
    description: seen?.description ?? null,
    coverUrl: seen?.coverUrl ?? null,
    source: seen?.source ?? "user",
    sourceUrl: seen?.sourceUrl ?? null,
    trackCount: known.tracks.length,
    totalDurationMs: known.tracks.reduce((sum, track) => sum + (track.durationMs || 0), 0),
    createdAt: seen?.createdAt ?? known.updatedAt,
    updatedAt: known.updatedAt,
    visibility: seen?.visibility ?? "private",
    ...(seen?.readOnly ? { readOnly: true, owner: seen.owner } : {}),
  };
  return { playlist, tracks: known.tracks };
}

async function awaitForScan(): Promise<void> {
  toast("The server is scanning your music folder — the library will fill in as it goes…", "info");
  for (let attempt = 0; attempt < 600; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const health = await api.health().catch(() => null);
    if (!health?.scan) return;
    if (!health.scan.scanning) {
      await refreshLibrary();
      await refreshHome();
      const added = health.scan.lastReport?.added ?? 0;
      toast(`Library scan finished — ${added} new track${added === 1 ? "" : "s"}`, "ok");
      return;
    }
  }
}

// ---------------------------------------------------------------- boot

type Health = Awaited<ReturnType<typeof api.health>>;

function applyHealth(health: Health): void {
  setState({
    health: {
      ytdlpAvailable: health.ytdlpAvailable,
      ytdlpError: health.ytdlpError ?? null,
      spotifyApi: health.spotifyApi,
      authRequired: health.authRequired,
      musicDir: health.musicDir,
      version: health.version,
    },
  });
  if (!health.ytdlpAvailable) toast("yt-dlp was not found — searching and downloading are disabled", "error");
  // a scan in flight means the library we are about to read is incomplete
  if (health.scan?.scanning) void awaitForScan();
}

/** How long the start waits for the snapshots before going on without them. */
const RESTORE_TIMEOUT_MS = 3_000;

/**
 * Draw what this device saw last, before any request: Home, history, playlists, and the
 * player (paused). Returns that player, or null when there is none.
 */
async function restoreSnapshots(account: string | null): Promise<PlayerState | null> {
  if (!account) return null;
  const reads = Promise.all([
    localDb.getSnapshot<AppState["home"]>(account, "home"),
    localDb.getSnapshot<Track[]>(account, "recent"),
    localDb.getSnapshot<Playlist[]>(account, "playlists"),
    localDb.getSnapshot<PlayerState>(account, "player"),
  ]);
  // The start waits on this, and IndexedDB can hang (local-db.ts bounds the open, not every
  // read): past the limit the app starts from the server alone, and the late reads are dropped
  // — drawn after the server's answers, they would put stale data over fresh.
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), RESTORE_TIMEOUT_MS));
  const snapshots = await Promise.race([reads, timeout]);
  if (!snapshots) {
    console.warn("[mousa] the saved snapshots did not load in time: starting without them");
    return null;
  }
  const [home, recent, playlists, player] = snapshots;
  if (account !== snapshotAccount) return null;
  const patch: Partial<AppState> = {};
  if (home) {
    patch.home = home;
    // the Library opens on "added", unfiltered: the same newest-first list Home keeps
    if (state.librarySort === "added" && !state.libraryFilter) {
      patch.library = home.tracks;
      patch.libraryTotal = home.total;
    }
  }
  if (recent) patch.recent = recent;
  if (playlists) patch.playlists = playlists;
  const paused = player ? { ...player, isPlaying: false } : null;
  if (paused && !state.player) patch.player = paused;
  setState(patch);
  return paused;
}

/**
 * Settles with "unreachable" when the server is found out of reach before `work` settles (at
 * once if it already is). A request to a server that does not answer can hang until its
 * timeout; once connectivity.ts knows, the start goes on from the snapshots instead.
 */
function whenUnreachable(work: Promise<unknown>): Promise<"unreachable"> {
  return new Promise((resolve) => {
    if (!isReachable()) {
      resolve("unreachable");
      return;
    }
    const stop = onReachabilityChange((reachable) => {
      if (!reachable) resolve("unreachable");
    });
    // still waiting after a moment: /api/health answers (or not) within 4 s, not 12
    const nudge = setTimeout(() => void probeNow(), 3000);
    void work.finally(() => {
      stop();
      clearTimeout(nudge);
    });
  });
}

/**
 * Start the app's data: the snapshots first, so the UI is there at once, then everything
 * from the server in parallel. Returns the player state for the caller to apply (through the
 * same path as every later update): the server's, or — with the server out of reach — the
 * remembered one, paused (the local player takes over from there); null when there is neither.
 */
export async function bootstrap(): Promise<PlayerState | null> {
  setState({ loading: true });
  const remembered = await restoreSnapshots(snapshotAccount);
  const shown = state.player;

  const offline = () => Promise.reject(new NetworkError());
  const labels = ["health", "player", "library", "home", "recent", "playlists", "downloads"];
  const player = isReachable() ? api.player() : offline();
  const fresh = Promise.allSettled([
    isReachable() ? api.health().then(applyHealth) : offline(),
    player,
    refreshLibrary(),
    refreshHome(),
    refreshRecent(),
    refreshPlaylists(),
    refreshDownloads(),
  ]);
  // what fails late is reported late; the server being out of reach is not reported at all
  void fresh.then((results) =>
    results.forEach((result, index) => {
      if (result.status === "rejected" && !isNetworkError(result.reason)) {
        toast(`${labels[index]}: ${(result.reason as Error).message}`, "error");
      }
    }),
  );

  const outcome = await Promise.race([fresh, whenUnreachable(fresh)]);
  setState({ loading: false });
  const answer = outcome === "unreachable" ? null : outcome[1];
  if (answer?.status === "fulfilled") {
    const fromServer = answer.value as PlayerState;
    // The remembered player drawn above must not stand in the way of the server's: applyPlayer
    // drops anything older than what is held. Nothing else has applied a state yet if it is
    // still the one drawn, so it is let go quietly — the caller applies the server's at once.
    if (shown && state.player === shown && fromServer.updatedAt < shown.updatedAt) state.player = null;
    return fromServer;
  }
  if (answer && !isNetworkError(answer.reason)) return null;
  return remembered;
}
