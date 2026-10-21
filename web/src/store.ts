/** Tiny observable store. Views are plain functions; state changes re-render. */
import type { DownloadJob, PlayerState, Playlist, SearchResult } from "../../server/src/types.ts";
import type { Track } from "./api.ts";
import { api } from "./api.ts";

export type ViewName = "home" | "search" | "library" | "playlists" | "playlist" | "import" | "downloads";

export interface AppState {
  view: ViewName;
  library: Track[];
  libraryTotal: number;
  librarySort: "added" | "title" | "artist" | "plays";
  libraryFilter: string;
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
  health: { ytdlpAvailable: boolean; spotifyApi: boolean; authRequired: boolean; musicDir: string; version: string } | null;
  toast: { text: string; kind: "info" | "error" | "ok"; id: number } | null;
  importing: boolean;
  importPreview: {
    name: string;
    total: number;
    matched: number;
    via: "api" | "embed" | "pasted";
    truncated: boolean;
    tracks: import("../../server/src/types.ts").ImportTrack[];
  } | null;
  importUrl: string;
  loading: boolean;
}

/** Search results come straight from the API shape. */
type Track8<_K extends string> = import("../../server/src/types.ts").SearchResult[];

const state: AppState = {
  view: "home",
  library: [],
  libraryTotal: 0,
  librarySort: "added",
  libraryFilter: "",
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
  importing: false,
  importPreview: null,
  importUrl: "",
  loading: false,
};

type Listener = (state: AppState) => void;
const listeners = new Set<Listener>();

export function getState(): AppState {
  return state;
}

export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

let scheduled = false;

export function setState(patch: Partial<AppState>): void {
  Object.assign(state, patch);
  if (scheduled) return;
  scheduled = true;
  // batch multiple setState calls in one tick
  queueMicrotask(() => {
    scheduled = false;
    for (const listener of listeners) listener(state);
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

export async function refreshLibrary(): Promise<void> {
  const { tracks, total } = await api.tracks({
    q: state.libraryFilter || undefined,
    sort: state.librarySort,
    order: state.librarySort === "added" ? "desc" : "asc",
    limit: 1000,
  });
  setState({ library: tracks, libraryTotal: total });
}

export async function refreshPlaylists(): Promise<void> {
  const { playlists } = await api.playlists();
  setState({ playlists });
}

/** Re-read this account's play history (after a track changes, or on boot). */
export async function refreshRecent(): Promise<void> {
  const { tracks } = await api.recent();
  setState({ recent: tracks });
}

export async function refreshDownloads(): Promise<void> {
  const { jobs, active } = await api.downloads();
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
      const added = health.scan.lastReport?.added ?? 0;
      toast(`Library scan finished — ${added} new track${added === 1 ? "" : "s"}`, "ok");
      return;
    }
  }
}

export async function bootstrap(): Promise<void> {
  setState({ loading: true });
  const health = await guard("health", () => api.health());
  if (health) {
    setState({
      health: {
        ytdlpAvailable: health.ytdlpAvailable,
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
  if (player) setState({ player });
  await guard("library", () => refreshLibrary());
  await guard("recent", () => refreshRecent());
  await guard("playlists", () => refreshPlaylists());
  await guard("downloads", () => refreshDownloads());
  setState({ loading: false });
}
