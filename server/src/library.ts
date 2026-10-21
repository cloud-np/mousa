/**
 * Library: turn what is on disk into rows in `tracks`.
 *
 * Everything under MUSIC_DIR is the source of truth — files dropped in by hand
 * (or by an older copy of mousa) get picked up by scanLibrary(), and the
 * `[videoId]` suffix our downloader adds to filenames is parsed back out so a
 * re-scan can re-link a file to its YouTube origin.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { COVERS_DIR, MUSIC_DIR, FFMPEG } from "./config.ts";
import { db, toTrack, tx, type ExportTrack, type TrackRow } from "./db.ts";
import { log, sanitizeFilename, splitTitle } from "./util.ts";
import { removeFiles } from "./ytdlp.ts";

const AUDIO_EXTENSIONS = new Set([".m4a", ".mp3", ".opus", ".ogg", ".oga", ".webm", ".flac", ".wav", ".aac", ".mp4"]);

const MIME_BY_EXT: Record<string, string> = {
  ".m4a": "audio/mp4",
  ".mp4": "audio/mp4",
  ".aac": "audio/aac",
  ".mp3": "audio/mpeg",
  ".opus": "audio/opus",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".webm": "audio/webm",
  ".flac": "audio/flac",
  ".wav": "audio/wav",
};

export interface LocalProbe {
  durationMs: number;
  title: string | null;
  artist: string | null;
  album: string | null;
}

let ffprobeWarned = false;

/** Read duration/tags with ffprobe. Never throws: falls back to empty metadata. */
export async function probeLocal(filePath: string): Promise<LocalProbe> {
  const empty: LocalProbe = { durationMs: 0, title: null, artist: null, album: null };
  if (!existsSync(filePath)) return empty;
  try {
    const proc = Bun.spawn({
      cmd: [
        FFMPEG.replace(/ffmpeg$/, "ffprobe"),
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        filePath,
      ],
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, , code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) return empty;
    const parsed = JSON.parse(out) as {
      format?: { duration?: string; tags?: Record<string, string> };
    };
    const tags = parsed.format?.tags ?? {};
    const pick = (...keys: string[]): string | null => {
      for (const key of keys) {
        for (const [k, v] of Object.entries(tags)) {
          if (k.toLowerCase() === key && v?.trim()) return v.trim();
        }
      }
      return null;
    };
    return {
      durationMs: Math.round(Number(parsed.format?.duration ?? 0) * 1000) || 0,
      title: pick("title"),
      artist: pick("artist", "album_artist", "albumartist"),
      album: pick("album"),
    };
  } catch (err) {
    if (!ffprobeWarned) {
      ffprobeWarned = true;
      log("library", "ffprobe unavailable, using filename metadata:", (err as Error).message);
    }
    return empty;
  }
}

/** `Artist - Title [videoId].m4a` -> parts. */
export function parseFileName(fileName: string): { artist: string; title: string; videoId: string | null } {
  const stem = fileName.replace(/\.[^.]+$/, "");
  const videoMatch = stem.match(/\[([A-Za-z0-9_-]{6,20})\]\s*$/);
  const videoId = videoMatch?.[1] ?? null;
  const withoutId = videoMatch ? stem.slice(0, videoMatch.index).trim() : stem;
  const split = splitTitle(withoutId, null);
  return { artist: split.artist, title: split.title, videoId };
}

function walk(dir: string, out: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (name.startsWith(".")) continue; // .incoming and friends
    const full = join(dir, name);
    let isDir = false;
    try {
      isDir = statSync(full).isDirectory();
    } catch {
      continue;
    }
    if (isDir) walk(full, out);
    else out.push(full);
  }
  return out;
}

export interface ScanReport {
  added: number;
  updated: number;
  removed: number;
  files: number;
}

export interface ScanState {
  scanning: boolean;
  /** Files processed so far / total, so a client can tell a partial library from a final one. */
  done: number;
  total: number;
  lastReport: ScanReport | null;
  startedAt: number | null;
}

const idleScanState: ScanState = { scanning: false, done: 0, total: 0, lastReport: null, startedAt: null };
let scanState: ScanState = { ...idleScanState };

/** Lets /api/health tell clients whether the library they just read is complete. */
export function currentScanState(): ScanState {
  return { ...scanState };
}

/**
 * Reconcile the DB with the music folder.
 *
 * Concurrent calls are collapsed: a manual "Rescan" while the boot scan is running
 * would otherwise duplicate the ffprobe work and spam the log with unique-constraint
 * skips.
 */
export async function scanLibrary(): Promise<ScanReport> {
  if (scanState.scanning) return scanState.lastReport ?? { added: 0, updated: 0, removed: 0, files: 0 };

  const files = walk(MUSIC_DIR).filter((f) => AUDIO_EXTENSIONS.has(f.slice(f.lastIndexOf(".")).toLowerCase()));
  scanState = { scanning: true, done: 0, total: files.length, lastReport: scanState.lastReport, startedAt: Date.now() };

  let report: ScanReport = { added: 0, updated: 0, removed: 0, files: files.length };
  try {
    report = await reconcileLibrary(files);
  } catch (err) {
    // never leave the flag stuck on, or clients would treat the library as forever
    // partial and the next manual rescan would be swallowed
    log("library", "scan failed:", (err as Error).message);
  } finally {
    scanState = { scanning: false, done: files.length, total: files.length, lastReport: report, startedAt: null };
  }
  return report;
}

/** The actual reconciliation: probe new files, refresh stale ones, drop vanished ones. */
async function reconcileLibrary(files: string[]): Promise<ScanReport> {
  const seen = new Set<string>();
  let added = 0;
  let updated = 0;

  for (const file of files) {
    scanState.done++;
    seen.add(file);
    const stat = statSync(file);
    const existing = db.query("SELECT * FROM tracks WHERE file_path = ?").get(file) as TrackRow | null;

    if (existing) {
      if (existing.file_size !== stat.size) {
        db.query("UPDATE tracks SET file_size = ? WHERE id = ?").run(stat.size, existing.id);
        updated++;
      }
      // back-fill metadata that an older sync missed
      if (!existing.duration_ms || !existing.artist || !existing.title) {
        const probe = await probeLocal(file);
        const fallback = parseFileName(existing.file_name);
        db.query(
          `UPDATE tracks SET title = ?, artist = ?, album = ?, duration_ms = ?, thumbnail_url = COALESCE(thumbnail_url, ?)
           WHERE id = ?`,
        ).run(
          probe.title ?? existing.title ?? fallback.title,
          probe.artist ?? existing.artist ?? fallback.artist,
          probe.album ?? existing.album,
          probe.durationMs || existing.duration_ms,
          existing.video_id ? `https://i.ytimg.com/vi/${existing.video_id}/hqdefault.jpg` : null,
          existing.id,
        );
        updated++;
      }
      continue;
    }

    const probe = await probeLocal(file);
    const fallback = parseFileName(relative(MUSIC_DIR, file).split("/").pop() ?? file);
    const ext = file.slice(file.lastIndexOf(".")).toLowerCase();
    const cover = fallback.videoId && existsSync(join(COVERS_DIR, `${fallback.videoId}.jpg`))
      ? join(COVERS_DIR, `${fallback.videoId}.jpg`)
      : null;
    try {
      db.query(
        `INSERT INTO tracks
           (video_id, title, raw_title, artist, album, duration_ms, file_path, file_name, file_size,
            mime, thumbnail_url, cover_path, channel, source, added_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'local', ?)`,
      ).run(
        fallback.videoId,
        probe.title ?? fallback.title,
        probe.title ?? fallback.title,
        probe.artist ?? fallback.artist,
        probe.album,
        probe.durationMs,
        file,
        file.split("/").pop() ?? file,
        stat.size,
        MIME_BY_EXT[ext] ?? "audio/mpeg",
        fallback.videoId ? `https://i.ytimg.com/vi/${fallback.videoId}/hqdefault.jpg` : null,
        cover,
        null,
        Date.now(),
      );
      added++;
    } catch (err) {
      log("library", `skipped ${file}:`, (err as Error).message);
    }
  }

  // rows whose file disappeared
  let removed = 0;
  const rows = db.query("SELECT id, file_path FROM tracks").all() as { id: number; file_path: string }[];
  for (const row of rows) {
    if (!seen.has(row.file_path) && !existsSync(row.file_path)) {
      db.query("DELETE FROM tracks WHERE id = ?").run(row.id);
      removed++;
    }
  }
  if (added || updated || removed) log("library", `scan: +${added} ~${updated} -${removed} (${files.length} files)`);
  return { added, updated, removed, files: files.length };
}

export interface InsertTrackInput {
  videoId: string;
  title: string;
  rawTitle: string;
  artist: string;
  album: string | null;
  durationMs: number;
  filePath: string;
  fileName: string;
  fileSize: number;
  mime: string;
  thumbnailUrl: string | null;
  coverPath: string | null;
  channel: string | null;
  source?: string;
}

/** Insert (or return the existing row for) a downloaded track. */
export function upsertTrack(input: InsertTrackInput): ExportTrack {
  const existing = input.videoId
    ? (db.query("SELECT * FROM tracks WHERE video_id = ?").get(input.videoId) as TrackRow | null)
    : null;
  if (existing) return toTrack(existing);

  const byPath = db.query("SELECT * FROM tracks WHERE file_path = ?").get(input.filePath) as TrackRow | null;
  if (byPath) return toTrack(byPath);

  db.query(
    `INSERT INTO tracks
       (video_id, title, raw_title, artist, album, duration_ms, file_path, file_name, file_size,
        mime, thumbnail_url, cover_path, channel, source, added_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.videoId,
    input.title,
    input.rawTitle,
    input.artist,
    input.album,
    input.durationMs,
    input.filePath,
    input.fileName,
    input.fileSize,
    input.mime,
    input.thumbnailUrl,
    input.coverPath,
    input.channel,
    input.source ?? "youtube",
    Date.now(),
  );
  const row = db.query("SELECT * FROM tracks WHERE file_path = ?").get(input.filePath) as TrackRow;
  return toTrack(row);
}

export function getTrack(id: number): ExportTrack | null {
  const row = db.query("SELECT * FROM tracks WHERE id = ?").get(id) as TrackRow | null;
  return row ? toTrack(row) : null;
}

export function getTrackByVideoId(videoId: string): ExportTrack | null {
  const row = db.query("SELECT * FROM tracks WHERE video_id = ?").get(videoId) as TrackRow | null;
  return row ? toTrack(row) : null;
}

export function getTracksByIds(ids: number[]): ExportTrack[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => "?").join(",");
  const rows = db.query(`SELECT * FROM tracks WHERE id IN (${placeholders})`).all(...ids) as TrackRow[];
  const byId = new Map(rows.map((r) => [r.id, toTrack(r)]));
  return ids.map((id) => byId.get(id)).filter((t): t is ExportTrack => !!t);
}

export interface ListTracksOptions {
  q?: string;
  sort?: "added" | "title" | "artist" | "plays" | "duration";
  order?: "asc" | "desc";
  limit?: number;
  offset?: number;
}

export function listTracks(options: ListTracksOptions = {}): { tracks: ExportTrack[]; total: number } {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (options.q?.trim()) {
    where.push("(title LIKE ? OR artist LIKE ? OR album LIKE ?)");
    const like = `%${options.q.trim()}%`;
    params.push(like, like, like);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const sortMap = {
    added: "added_at",
    title: "title COLLATE NOCASE",
    artist: "artist COLLATE NOCASE",
    plays: "play_count",
    duration: "duration_ms",
  } as const;
  const sort = sortMap[options.sort ?? "added"];
  const order = (options.order ?? (options.sort === "added" ? "desc" : "asc")).toUpperCase() === "ASC" ? "ASC" : "DESC";
  const limit = Math.min(2000, Math.max(1, options.limit ?? 500));
  const offset = Math.max(0, options.offset ?? 0);

  const total = (db.query(`SELECT COUNT(*) AS n FROM tracks ${clause}`).get(...params) as { n: number }).n;
  const rows = db
    .query(`SELECT * FROM tracks ${clause} ORDER BY ${sort} ${order} LIMIT ? OFFSET ?`)
    .all(...params, limit, offset) as TrackRow[];
  return { tracks: rows.map(toTrack), total };
}

export function deleteTrack(id: number, deleteFilesFromDisk: boolean): boolean {
  const track = getTrack(id);
  if (!track) return false;
  tx(() => {
    db.query("DELETE FROM playlist_tracks WHERE track_id = ?").run(id);
    db.query("DELETE FROM play_history WHERE track_id = ?").run(id);
    db.query(
      "UPDATE downloads SET track_id = NULL WHERE track_id = ?",
      ).run(id);
    db.query("DELETE FROM tracks WHERE id = ?").run(id);
  });
  if (deleteFilesFromDisk) removeFiles(track.filePath, track.coverPath);
  return true;
}

/**
 * Note a play for one account.
 *
 * Play counts are per-user (that is what "recently played" and the recommended rows are
 * built from), and `tracks.play_count` stays as a global counter for the whole machine.
 */
export function recordPlay(userId: string, id: number): void {
  const now = Date.now();
  db.query("UPDATE tracks SET play_count = play_count + 1, last_played_at = ? WHERE id = ?").run(now, id);
  db.query("INSERT INTO play_history (track_id, played_at, user_id) VALUES (?, ?, ?)").run(id, now, userId);
  db.query(
    `INSERT INTO user_track_plays (user_id, track_id, play_count, last_played_at)
     VALUES (?, ?, 1, ?)
     ON CONFLICT(user_id, track_id) DO UPDATE SET
       play_count = play_count + 1,
       last_played_at = excluded.last_played_at`,
  ).run(userId, id, now);
  // keep history bounded
  db.query("DELETE FROM play_history WHERE id NOT IN (SELECT id FROM play_history ORDER BY played_at DESC LIMIT 5000)").run();
}

/**
 * Machine-level library size, plus the playlist count *for one account*.
 *
 * The library is shared but playlists are per-account, so counting them globally would
 * report playlists the caller cannot see (including legacy rows owned by nobody).
 */
export function stats(userId: string): { tracks: number; playlists: number; bytes: number; totalDurationMs: number } {
  const t = db.query("SELECT COUNT(*) AS n, COALESCE(SUM(file_size),0) AS b, COALESCE(SUM(duration_ms),0) AS d FROM tracks").get() as {
    n: number;
    b: number;
    d: number;
  };
  const p = db.query("SELECT COUNT(*) AS n FROM playlists WHERE user_id = ?").get(userId) as { n: number };
  return { tracks: t.n, playlists: p.n, bytes: t.b, totalDurationMs: t.d };
}

/** Total library size in bytes, used by the UI header. */
export function artists(): { name: string; trackCount: number; albumCount: number }[] {
  const rows = db
    .query(
      `SELECT artist AS name, COUNT(*) AS trackCount, COUNT(DISTINCT COALESCE(album,'')) AS albumCount
         FROM tracks WHERE artist <> '' GROUP BY artist COLLATE NOCASE ORDER BY artist COLLATE NOCASE`,
    )
    .all() as { name: string; trackCount: number; albumCount: number }[];
  return rows;
}

/**
 * What this account played most recently, newest first.
 *
 * `recordPlay` has always written per-account history — and signing in merges one
 * account's history into the other's — but nothing ever read it back, so the "recently
 * played" that the schema comment promises existed only in the database.
 */
export function recentlyPlayed(userId: string, limit = 20): ExportTrack[] {
  const bounded = Math.min(100, Math.max(1, limit));
  const rows = db
    .query(
      `SELECT t.* FROM user_track_plays p
         JOIN tracks t ON t.id = p.track_id
        WHERE p.user_id = ? AND p.play_count > 0
        ORDER BY COALESCE(p.last_played_at, 0) DESC, p.track_id DESC
        LIMIT ?`,
    )
    .all(userId, bounded) as TrackRow[];
  return rows.map(toTrack);
}

export { sanitizeFilename };
