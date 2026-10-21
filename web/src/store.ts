/**
 * Tiny observable store. Views are plain functions; state changes re-render.
 *
 * Listeners are told which keys changed in the batch, so the renderer can leave alone
 * whatever does not depend on them — a player heartbeat or a downloads poll must not
 * rebuild the page someone is typing into.
 */
import type { DownloadJob, Playlist, SearchResult } from "../../server/src/types.ts";
import type { ImportJob, ImportJobTrack, ImportTrackFilter, PlayerState, SpotifyPlaylistSummary, SpotifyStatus, Track } from "./api.ts";
import { api } from "./api.ts";

/** A CSV / JSON export read from a file picker. */
export interface ImportFile {
  name: string;
  size: number;
  text: string;
}

export type ViewName = "home" | "search" | "library" | "playlists" | "playlist" | "import" | "downloads";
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
  playlists: Playlist[];
  currentPlaylist: { playlist: Playlist; tracks: Track[] } | null;
  searchQuery: string;
  searchResults: SearchResult[];
  /** YouTube Music completions for what is in the search box. */
  searchSuggestions: string[];
  searchLoading: boolean;
  downloads: DownloadJob[];
  downloadsActive: number;
  player: PlayerState | null;
  queueOpen: boolean;
  health: {
    ytdlpAvailable: boolean;
    /** Why yt-dlp is unusable, when the server says. */
    ytdlpError: string | null;
    spotifyApi: boolean;
    authRequired: boolean;
    musicDir: string;
    version: string;
  } | null;
  toast: { text: string; kind: "info" | "error" | "ok"; id: number } | null;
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
  loading: boolean;
}

const state: AppState = {
  view: "home",
  library: [],
  libraryTotal: 0,
  librarySort: "added",
  libraryFilter: "",
  home: { tracks: [], total: 0, artists: [] },
  recent: [],
  playlists: [],
  currentPlaylist: null,
  searchQuery: "",
  searchResults: [],
  searchSuggestions: [],
  searchLoading: false,
  downloads: [],
  downloadsActive: 0,
  player: null,
  queueOpen: false,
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
  loading: false,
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

export function toast(text: string, kind: "info" | "error" | "ok" = "info"): void {
  const id = Date.now() + Math.random();
  setState({ toast: { text, kind, id } });
  setTimeout(() => {
    if (getState().toast?.id === id) setState({ toast: null });
  }, kind === "error" ? 6000 : 3500);
}

/** Run an async action, surfacing failures as a toast instead of a blank UI. */
export async function guard<T>(label: string, fn: () => T | Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (err) {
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

export async function refreshLibrary(): Promise<void> {
  const sort = state.librarySort;
  const { tracks, total } = await api.tracks({
    q: state.libraryFilter || undefined,
    sort,
    order: sort === "added" || sort === "plays" ? "desc" : "asc",
    limit: 1000,
  });
  // A server without sort=album answers in its default order; sorting here makes the
  // view right either way (and is a no-op when the server already did it).
  if (sort === "album") tracks.sort(compareAlbumOrder);
  setState({ library: tracks, libraryTotal: total });
}

/** Home's data: newest additions and the artist list, never filtered. */
export async function refreshHome(): Promise<void> {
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
  setState({ home: { tracks, total, artists: byArtist } });
}

export async function refreshPlaylists(): Promise<void> {
  const { playlists } = await api.playlists();
  setState({ playlists });
}

/**
 * Re-read every playlist — the sidebar's track counts, the Playlists grid — and, when one
 * is open, its tracks as well, in a single update so the open playlist's header and its
 * sidebar entry can never disagree. Whatever adds or removes tracks (the picker, a
 * deleted track, a finished download) calls this rather than refreshing half of it.
 */
export async function refreshPlaylistData(): Promise<void> {
  const openId = state.currentPlaylist?.playlist.id;
  const [{ playlists }, open] = await Promise.all([
    api.playlists(),
    openId === undefined ? null : api.playlist(openId).catch(() => null),
  ]);
  setState(open ? { playlists, currentPlaylist: open } : { playlists });
}

/** Re-read this account's play history (after a track changes, or on boot). */
export async function refreshRecent(): Promise<void> {
  const { tracks } = await api.recent();
  setState({ recent: tracks });
}

export async function refreshDownloads(): Promise<void> {
  const { jobs, active } = await api.downloads();
  // The poll runs every few seconds; an identical answer must not count as a change.
  if (active === state.downloadsActive && JSON.stringify(jobs) === JSON.stringify(state.downloads)) return;
  setState({ downloads: jobs, downloadsActive: active });
}

export async function openPlaylist(id: number): Promise<void> {
  const data = await api.playlist(id);
  setState({ currentPlaylist: data, view: "playlist" });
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

export async function bootstrap(): Promise<PlayerState | null> {
  setState({ loading: true });
  const health = await guard("health", () => api.health());
  if (health) {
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
  const player = await guard("player", () => api.player());
  await guard("library", () => refreshLibrary());
  await guard("home", () => refreshHome());
  await guard("recent", () => refreshRecent());
  await guard("playlists", () => refreshPlaylists());
  await guard("downloads", () => refreshDownloads());
  setState({ loading: false });
  // the caller applies it, through the same path as every later update
  return player;
}
