/** Typed wrapper around the mousa HTTP API. */
import type {
  DownloadJob,
  ImportTrack,
  PlayerState,
  Playlist,
  SearchResult,
} from "../../server/src/types.ts";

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

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  const current = token();
  if (current) headers.set("Authorization", `Bearer ${current}`);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");

  const res = await fetch(path, { ...init, headers });
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let payload: unknown = null;
  if (text.trim()) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  if (!res.ok) {
    const error = (payload as { error?: { code?: string; message?: string } } | null)?.error;
    throw new ApiError(res.status, error?.code ?? "error", error?.message ?? `HTTP ${res.status}`);
  }
  return payload as T;
}

export const api = {
  health: () =>
    request<{
      ok: boolean;
      version: string;
      musicDir: string;
      ytdlpAvailable: boolean;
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

  scan: () => request<{ added: number; updated: number; removed: number; files: number }>("/api/library/scan", { method: "POST" }),
  stats: () => request<{ tracks: number; playlists: number; bytes: number; downloadsActive: number }>("/api/stats"),
  /** This account's play history, newest first. */
  recent: (limit = 20) => request<{ tracks: Track[] }>(`/api/recent?limit=${limit}`),
  deleteTrack: (id: number, files = false) =>
    request<{ deleted: boolean }>(`/api/tracks/${id}?files=${files}`, { method: "DELETE" }),

  search: (q: string, limit = 15) =>
    request<{ query: string; results: SearchResult[] }>(`/api/search?q=${encodeURIComponent(q)}&limit=${limit}`),

  suggest: (q: string) => request<{ suggestions: string[] }>(`/api/suggest?q=${encodeURIComponent(q)}`),

  downloads: (status = "all") => request<{ jobs: DownloadJob[]; active: number }>(`/api/downloads?status=${status}`),
  download: (payload: { videoIds?: (string | { videoId: string; title?: string; artist?: string; thumbnailUrl?: string })[]; query?: string; playlistId?: number }) =>
    request<{ jobs: DownloadJob[] }>("/api/downloads", { method: "POST", body: JSON.stringify(payload) }),
  cancelDownload: (id: number) => request<{ deleted: boolean }>(`/api/downloads/${id}`, { method: "DELETE" }),
  clearDownloads: (status = "all") =>
    request<{ cleared: number }>("/api/downloads/clear", { method: "POST", body: JSON.stringify({ status }) }),

  playlists: () => request<{ playlists: Playlist[] }>("/api/playlists"),
  playlist: (id: number) => request<{ playlist: Playlist; tracks: Track[] }>(`/api/playlists/${id}`),
  createPlaylist: (name: string, trackIds: number[] = []) =>
    request<Playlist>("/api/playlists", { method: "POST", body: JSON.stringify({ name, trackIds }) }),
  renamePlaylist: (id: number, name: string) =>
    request<Playlist>(`/api/playlists/${id}`, { method: "PATCH", body: JSON.stringify({ name }) }),
  deletePlaylist: (id: number) => request<{ deleted: boolean }>(`/api/playlists/${id}`, { method: "DELETE" }),
  addToPlaylist: (id: number, trackIds: number[]) =>
    request<{ added: number; skipped: number }>(`/api/playlists/${id}/tracks`, {
      method: "POST",
      body: JSON.stringify({ trackIds }),
    }),
  removeFromPlaylist: (id: number, trackId: number) =>
    request<{ deleted: boolean }>(`/api/playlists/${id}/tracks/${trackId}`, { method: "DELETE" }),
  reorderPlaylist: (id: number, trackIds: number[]) =>
    request<{ ok: boolean }>(`/api/playlists/${id}/order`, { method: "PUT", body: JSON.stringify({ trackIds }) }),

  importPreview: (url: string) =>
    request<{
      name: string;
      coverUrl: string | null;
      total: number;
      matched: number;
      /** Which reader produced this, and whether it hit its own ceiling. */
      via: "api" | "embed" | "pasted";
      truncated: boolean;
      tracks: ImportTrack[];
    }>(`/api/import/spotify/preview?url=${encodeURIComponent(url)}`),
  importSpotify: (payload: {
    url?: string;
    text?: string;
    query?: string;
    name?: string;
    /** Matches the reviewer settled on: the import uses these instead of re-deciding. */
    selections?: { position: number; match: SearchResult }[];
  }) =>
    request<{
      playlist: Playlist;
      matched: number;
      enqueued: number;
      alreadyInLibrary: number;
      unmatched: ImportTrack[];
    }>("/api/import/spotify", { method: "POST", body: JSON.stringify(payload) }),

  player: () => request<PlayerState>("/api/player"),
  play: (payload: { trackId?: number; trackIds?: number[]; context?: string | null; startIndex?: number } = {}) =>
    request<PlayerState>("/api/player/play", { method: "PUT", body: JSON.stringify(payload) }),
  pause: () => request<PlayerState>("/api/player/pause", { method: "PUT" }),
  toggle: () => request<PlayerState>("/api/player/toggle", { method: "PUT" }),
  seek: (positionMs: number) => request<PlayerState>("/api/player/seek", { method: "PUT", body: JSON.stringify({ positionMs }) }),
  next: () => request<PlayerState>("/api/player/next", { method: "PUT" }),
  previous: () => request<PlayerState>("/api/player/previous", { method: "PUT" }),
  volume: (volume: number) => request<PlayerState>("/api/player/volume", { method: "PUT", body: JSON.stringify({ volume }) }),
  /** Mute is its own flag, not volume = 0, so unmuting restores the previous level. */
  setMuted: (muted: boolean) => request<PlayerState>("/api/player/mute", { method: "PUT", body: JSON.stringify({ muted }) }),
  shuffle: (enabled: boolean) => request<PlayerState>("/api/player/shuffle", { method: "PUT", body: JSON.stringify({ enabled }) }),
  repeat: (mode: "off" | "all" | "one") => request<PlayerState>("/api/player/repeat", { method: "PUT", body: JSON.stringify({ mode }) }),
  queueAdd: (trackId: number, next = false) =>
    request<PlayerState>("/api/player/queue", { method: "POST", body: JSON.stringify({ trackId, next }) }),
  queueRemove: (index: number) => request<PlayerState>(`/api/player/queue/${index}`, { method: "DELETE" }),
  queueClear: () => request<PlayerState>("/api/player/queue/clear", { method: "POST" }),

  /** Who the server thinks we are, plus which sign-in options are configured. */
  me: () =>
    request<{
      user: { id: string; name: string; email: string | null; image: string | null; isAnonymous: boolean; via: string } | null;
      signedIn: boolean;
      googleEnabled: boolean;
      requireLogin: boolean;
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
};

/** Audio stream URL for the <audio> element (token in the query, no headers there). */
export function streamUrl(trackId: number): string {
  const current = token();
  return `/api/tracks/${trackId}/stream${current ? `?token=${encodeURIComponent(current)}` : ""}`;
}

export function coverUrl(track: Track): string | null {
  if (track.artUrl) {
    const current = token();
    return current ? `${track.artUrl}?token=${encodeURIComponent(current)}` : track.artUrl;
  }
  return track.thumbnailUrl;
}

export function playerEventsUrl(): string {
  const current = token();
  return `/api/player/events${current ? `?token=${encodeURIComponent(current)}` : ""}`;
}
