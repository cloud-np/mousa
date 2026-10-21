/**
 * Download queue worker.
 *
 * Jobs are persisted so the queue survives a restart; N workers run at a time and
 * push progress into the `downloads` table, which the UI polls while anything is
 * active. A finished job inserts the track into the library and, when the job came
 * from a playlist import, links it into that playlist.
 */
import { MAX_PARALLEL_DOWNLOADS } from "./config.ts";
import { db } from "./db.ts";
import { getTrackByVideoId, upsertTrack } from "./library.ts";
import { addTracksToPlaylist } from "./playlists.ts";
import { downloadAudio, type DownloadHandle } from "./ytdlp.ts";
import { log } from "./util.ts";
import { toDownloadJob, type DownloadJob, type DownloadJobRow, type DownloadStatus } from "./types.ts";

const POLL_INTERVAL_MS = 700;

const running = new Map<number, DownloadHandle>();
let started = false;
let stopped = false;

export interface EnqueueInput {
  videoId: string;
  title?: string;
  artist?: string;
  thumbnailUrl?: string | null;
  hintTitle?: string | null;
  hintArtist?: string | null;
  hintAlbum?: string | null;
  playlistId?: number | null;
  position?: number | null;
  /** Who queued it — decides whose playlist the finished track lands in. */
  userId?: string;
}

const hints = new Map<number, { hintTitle: string | null; hintArtist: string | null; hintAlbum: string | null }>();

/** Add jobs to the queue, skipping ones that are already queued or in the library. */
export function enqueueDownloads(items: EnqueueInput[]): DownloadJob[] {
  const jobs: DownloadJob[] = [];
  const now = Date.now();
  for (const item of items) {
    if (!item.videoId) continue;

    const existing = getTrackByVideoId(item.videoId);
    if (existing) {
      // already have the audio: just link it into the target playlist
      if (item.playlistId && item.userId) addTracksToPlaylist(item.userId, item.playlistId, [existing.id]);
      continue;
    }

    const pending = db
      .query("SELECT * FROM downloads WHERE video_id = ? AND status IN ('queued','running') LIMIT 1")
      .get(item.videoId) as DownloadJobRow | null;
    if (pending) {
      if (item.playlistId) {
        db.query("UPDATE downloads SET playlist_id = ?, position = ? WHERE id = ?").run(
          item.playlistId,
          item.position ?? null,
          pending.id,
        );
      }
      jobs.push(toDownloadJob(pending));
      continue;
    }

    db.query(
      `INSERT INTO downloads (video_id, title, artist, thumbnail_url, status, progress, playlist_id, position, user_id, created_at)
       VALUES (?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?)`,
    ).run(
      item.videoId,
      item.title ?? "Unknown title",
      item.artist ?? "",
      item.thumbnailUrl ?? null,
      item.playlistId ?? null,
      item.position ?? null,
      item.userId ?? null,
      now,
    );
    const id = (db.query("SELECT last_insert_rowid() AS id").get() as { id: number }).id;
    hints.set(id, {
      hintTitle: item.hintTitle ?? null,
      hintArtist: item.hintArtist ?? null,
      hintAlbum: item.hintAlbum ?? null,
    });
    const row = db.query("SELECT * FROM downloads WHERE id = ?").get(id) as DownloadJobRow;
    jobs.push(toDownloadJob(row));
  }
  return jobs;
}

export function listJobs(status: DownloadStatus | "all" = "all", limit = 300): DownloadJob[] {
  const rows =
    status === "all"
      ? (db.query("SELECT * FROM downloads ORDER BY id DESC LIMIT ?").all(limit) as DownloadJobRow[])
      : (db
          .query("SELECT * FROM downloads WHERE status = ? ORDER BY id DESC LIMIT ?")
          .all(status, limit) as DownloadJobRow[]);
  return rows.map(toDownloadJob);
}

export function activeCount(): number {
  const row = db
    .query("SELECT COUNT(*) AS n FROM downloads WHERE status IN ('queued','running')")
    .get() as { n: number };
  return row.n;
}

export function cancelJob(id: number): boolean {
  const row = db.query("SELECT * FROM downloads WHERE id = ?").get(id) as DownloadJobRow | null;
  if (!row) return false;
  if (row.status === "running") {
    running.get(id)?.cancel();
    db.query("UPDATE downloads SET status = 'canceled', finished_at = ? WHERE id = ?").run(Date.now(), id);
    return true;
  }
  if (row.status === "queued") {
    db.query("UPDATE downloads SET status = 'canceled', finished_at = ? WHERE id = ?").run(Date.now(), id);
    return true;
  }
  db.query("DELETE FROM downloads WHERE id = ?").run(id);
  return true;
}

export function clearJobs(status: DownloadStatus | "all"): number {
  const res =
    status === "all"
      ? db.query("DELETE FROM downloads WHERE status IN ('done','error','canceled')").run()
      : db.query("DELETE FROM downloads WHERE status = ?").run(status);
  return res.changes;
}

function nextQueued(): DownloadJobRow | null {
  return db.query("SELECT * FROM downloads WHERE status = 'queued' ORDER BY id ASC LIMIT 1").get() as DownloadJobRow | null;
}

async function runJob(row: DownloadJobRow): Promise<void> {
  const id = row.id;
  const hint = hints.get(id);
  let lastUpdate = 0;
  let latestTitle = row.title;
  let latestArtist = row.artist;

  db.query("UPDATE downloads SET status = 'running', started_at = ?, progress = 0 WHERE id = ?").run(Date.now(), id);

  const handle = downloadAudio({
    videoId: row.video_id,
    hintTitle: hint?.hintTitle ?? null,
    hintArtist: hint?.hintArtist ?? null,
    hintAlbum: hint?.hintAlbum ?? null,
    onProgress: (update) => {
      const now = Date.now();
      if (now - lastUpdate < 400 && update.progress < 1) return;
      lastUpdate = now;
      db.query("UPDATE downloads SET progress = ?, speed = ?, eta = ? WHERE id = ?").run(
        update.progress,
        update.speed,
        update.eta,
        id,
      );
    },
    onTitle: (title, artist) => {
      latestTitle = title;
      latestArtist = artist;
    },
  });
  running.set(id, handle);

  try {
    const result = await handle.result;
    const track = upsertTrack({
      videoId: result.meta.videoId,
      title: result.title,
      rawTitle: result.meta.rawTitle,
      artist: result.artist,
      album: result.album,
      durationMs: result.meta.durationMs,
      filePath: result.filePath,
      fileName: result.fileName,
      fileSize: result.fileSize,
      mime: result.mime,
      thumbnailUrl: result.meta.thumbnailUrl,
      coverPath: result.coverPath,
      channel: result.meta.channel,
      source: "youtube",
    });
    if (row.playlist_id && row.user_id) {
      addTracksToPlaylist(row.user_id, row.playlist_id, [track.id], row.position ?? null);
    }
    db.query(
      "UPDATE downloads SET status = 'done', progress = 1, title = ?, artist = ?, speed = NULL, eta = NULL, track_id = ?, finished_at = ? WHERE id = ?",
    ).run(latestTitle, latestArtist, track.id, Date.now(), id);
    log("downloads", `done: ${latestArtist} - ${latestTitle}`);
  } catch (err) {
    const message = (err as Error).message || "download failed";
    const canceled = message === "canceled";
    db.query("UPDATE downloads SET status = ?, error = ?, speed = NULL, eta = NULL, finished_at = ? WHERE id = ?").run(
      canceled ? "canceled" : "error",
      canceled ? null : message.slice(0, 500),
      Date.now(),
      id,
    );
    if (!canceled) log("downloads", `failed ${row.video_id}: ${message}`);
  } finally {
    running.delete(id);
    hints.delete(id);
  }
}

/** Start the pool. Idempotent. */
export function startDownloader(): void {
  if (started) return;
  started = true;
  // Jobs left 'running' by a crash go back to the queue.
  db.query("UPDATE downloads SET status = 'queued', progress = 0 WHERE status = 'running'").run();

  const loop = async () => {
    while (!stopped) {
      while (running.size < MAX_PARALLEL_DOWNLOADS) {
        const row = nextQueued();
        if (!row) break;
        void runJob(row);
      }
      await Bun.sleep(POLL_INTERVAL_MS);
    }
  };
  void loop();
  log("downloads", `worker started (max ${MAX_PARALLEL_DOWNLOADS} parallel)`);
}

export function stopDownloader(): void {
  stopped = true;
  for (const handle of running.values()) handle.cancel();
}

/** Download exactly one video and wait for it: used by the API's sync path. */
export async function downloadOne(input: EnqueueInput): Promise<DownloadJob> {
  const [job] = enqueueDownloads([input]);
  if (!job) {
    const existing = getTrackByVideoId(input.videoId);
    if (existing) {
      return {
        id: -1,
        videoId: input.videoId,
        title: existing.title,
        artist: existing.artist,
        thumbnailUrl: existing.thumbnailUrl,
        status: "done",
        progress: 1,
        speed: null,
        eta: null,
        error: null,
        trackId: existing.id,
        playlistId: input.playlistId ?? null,
        position: input.position ?? null,
        createdAt: Date.now(),
        startedAt: Date.now(),
        finishedAt: Date.now(),
      };
    }
    throw new Error("could not enqueue download");
  }
  return job;
}
