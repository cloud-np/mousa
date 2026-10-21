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
  positionMs: number;
  positionUpdatedAt: number;
  durationMs: number;
  volume: number;
  muted: boolean;
  shuffle: boolean;
  repeat: RepeatMode;
  context: string | null;
  queue: QueueItem[];
  queueIndex: number;
  updatedAt: number;
  sessionId: string;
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
