/**
 * Whole-playlist imports: a persistent background job per imported list.
 *
 * Matching costs about two YouTube searches per track and YouTube rate-limits per IP, so a
 * playlist of hundreds or thousands of tracks cannot be matched inside one HTTP request.
 * Instead the whole source list is stored up front (one `import_job_tracks` row per
 * position, all `pending`) and a single worker works through it:
 *
 *  - One batch at a time across the whole server; runnable jobs take turns, oldest first
 *    — except that the import of a playlist someone is playing goes first.
 *  - A batch is the next `batch_size` pending positions, in order, matched with the
 *    importer's matcher and queued for download with the Spotify-side tags. A song another
 *    import already settled (settledMatch) takes that match instead of a new search, so a
 *    song two lists share is downloaded once and lands in both.
 *  - A job's next batch waits for both the pause (MOUSA_IMPORT_PAUSE_MS) and its download
 *    backlog to drop under half a batch, so it matches the next 100 while the last 100
 *    are still downloading.
 *  - A batch whose searches mostly *fail* (429, the bot check, no network) leaves those
 *    tracks pending and backs off exponentially (1, 2, 4 … 30 min); isolated failures are
 *    retried at the front of the next batch and given up after a few attempts.
 *  - Placement is a reconciliation on every tick, not a download callback: downloads
 *    finish in any order, and a track goes into the playlist once its audio is in the
 *    library, right after the nearest earlier track of the same job. So the playlist
 *    always follows the source order, whatever order the files arrive in. Job tracks are
 *    queued without a playlist target for exactly that reason.
 *
 * Everything lives in the database, so a restart resumes where it stopped.
 */
import { existsSync } from "node:fs";
import { IMPORT_BATCH_SIZE, IMPORT_PAUSE_MS } from "./config.ts";
import { db, tx } from "./db.ts";
import { enqueueDownloads, playingPlaylistIds, ytdlpAvailability } from "./downloads.ts";
import { getTrackByVideoId } from "./library.ts";
import { matchTrack, type MatchResult } from "./matcher.ts";
import {
  addTracksToPlaylist,
  createPlaylist,
  findPlaylistBySource,
  getPlaylist,
  removeTrackFromPlaylist,
} from "./playlists.ts";
import { libraryArtist, type ResolvedSpotifyPlaylist } from "./spotify.ts";
import { foldText, log, thumbFor } from "./util.ts";
import type { ImportJob, ImportJobStatus, ImportJobTrack, SearchResult, SpotifyTrackRef } from "./types.ts";

/** A track whose searches fail on their own (the rest of its batch fine) is given up after this many tries. */
const MAX_TRACK_ATTEMPTS = 3;

/** Two Spotify lengths of one song: an album track and its single differ by a second or two. */
const SAME_SONG_MS = 4000;

const ACTIVE: ImportJobStatus[] = ["running", "waiting", "paused"];

interface JobRow {
  id: number;
  user_id: string;
  playlist_id: number;
  name: string;
  source: ImportJob["source"];
  via: ImportJob["via"];
  source_url: string | null;
  source_key: string;
  status: ImportJobStatus;
  batch_size: number;
  truncated: number;
  truncated_reason: string | null;
  next_batch_at: number | null;
  waiting_reason: string | null;
  backoff_ms: number;
  error: string | null;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
}

interface TrackRow {
  job_id: number;
  position: number;
  title: string;
  artist: string;
  album: string | null;
  duration_ms: number | null;
  status: ImportJobTrack["status"];
  confidence: number;
  match_json: string | null;
  alternatives_json: string | null;
  video_id: string | null;
  track_id: number | null;
  placed: number;
  attempts: number;
  last_error: string | null;
}

function jobRow(id: number): JobRow | null {
  return db.query("SELECT * FROM import_jobs WHERE id = ?").get(id) as JobRow | null;
}

/** A job only its owner may see: another account's id is simply not found. */
function ownedJobRow(userId: string, id: number): JobRow | null {
  return db.query("SELECT * FROM import_jobs WHERE id = ? AND user_id = ?").get(id, userId) as JobRow | null;
}

type JobPatch = Partial<Pick<JobRow, "status" | "waiting_reason" | "next_batch_at" | "finished_at" | "error" | "backoff_ms">>;

/** Write only what changed, so `updatedAt` moves only on a real change. */
function patchJob(job: JobRow, patch: JobPatch): void {
  const entries = Object.entries(patch).filter(([key, value]) => job[key as keyof JobRow] !== value);
  if (entries.length === 0) return;
  const now = Date.now();
  db.query(`UPDATE import_jobs SET ${entries.map(([key]) => `${key} = ?`).join(", ")}, updated_at = ? WHERE id = ?`).run(
    ...entries.map(([, value]) => value as string | number | null),
    now,
    job.id,
  );
  Object.assign(job, patch, { updated_at: now });
}

// ---------------------------------------------------------------- reading

const EMPTY_COUNTS = { total: 0, processed: 0, matched: 0, alreadyInLibrary: 0, review: 0, unmatched: 0, skipped: 0, placed: 0 };
type Counts = typeof EMPTY_COUNTS & { pendingDownloads: number; downloadsFailed: number };

/** A matched, unplaced track has a download in flight... */
const DOWNLOADING = "EXISTS (SELECT 1 FROM downloads d WHERE d.video_id = t.video_id AND d.status IN ('queued','running'))";
/** ...or its audio is in the library (and is about to be placed)... */
const IN_LIBRARY = "EXISTS (SELECT 1 FROM tracks tr WHERE tr.video_id = t.video_id AND tr.missing = 0)";
/** ...or neither: its download failed or was canceled. */
const FAILED = `t.status = 'matched' AND t.placed = 0 AND NOT ${DOWNLOADING} AND NOT ${IN_LIBRARY}`;

function countsFor(jobIds: number[]): Map<number, Counts> {
  const out = new Map<number, Counts>();
  if (jobIds.length === 0) return out;
  for (const id of jobIds) out.set(id, { ...EMPTY_COUNTS, pendingDownloads: 0, downloadsFailed: 0 });
  const marks = jobIds.map(() => "?").join(",");
  const byStatus = db
    .query(
      `SELECT job_id, status, COUNT(*) AS n, SUM(placed) AS placed FROM import_job_tracks
        WHERE job_id IN (${marks}) GROUP BY job_id, status`,
    )
    .all(...jobIds) as { job_id: number; status: ImportJobTrack["status"]; n: number; placed: number }[];
  for (const row of byStatus) {
    const counts = out.get(row.job_id) as Counts;
    counts.total += row.n;
    counts.placed += row.placed ?? 0;
    if (row.status !== "pending") counts.processed += row.n;
    if (row.status === "matched") counts.matched += row.n;
    else if (row.status === "already-in-library") counts.alreadyInLibrary += row.n;
    else if (row.status === "ambiguous") counts.review += row.n;
    else if (row.status === "unmatched") counts.unmatched += row.n;
    else if (row.status === "skipped") counts.skipped += row.n;
  }
  const downloads = db
    .query(
      `SELECT t.job_id,
              SUM(CASE WHEN ${DOWNLOADING} THEN 1 ELSE 0 END) AS pending,
              SUM(CASE WHEN NOT ${DOWNLOADING} AND NOT ${IN_LIBRARY} THEN 1 ELSE 0 END) AS failed
         FROM import_job_tracks t
        WHERE t.job_id IN (${marks}) AND t.status = 'matched' AND t.placed = 0
        GROUP BY t.job_id`,
    )
    .all(...jobIds) as { job_id: number; pending: number; failed: number }[];
  for (const row of downloads) {
    const counts = out.get(row.job_id) as Counts;
    counts.pendingDownloads = row.pending ?? 0;
    counts.downloadsFailed = row.failed ?? 0;
  }
  return out;
}

function toJob(row: JobRow, counts: Counts): ImportJob {
  return {
    id: row.id,
    playlistId: row.playlist_id,
    name: row.name,
    source: row.source,
    via: row.via,
    sourceUrl: row.source_url,
    status: row.status,
    total: counts.total,
    processed: counts.processed,
    batchSize: row.batch_size,
    counts: {
      matched: counts.matched,
      alreadyInLibrary: counts.alreadyInLibrary,
      review: counts.review,
      unmatched: counts.unmatched,
      skipped: counts.skipped,
      placed: counts.placed,
    },
    pendingDownloads: counts.pendingDownloads,
    downloadsFailed: counts.downloadsFailed,
    truncated: !!row.truncated,
    truncatedReason: row.truncated_reason,
    nextBatchAt: row.next_batch_at,
    waitingReason: row.waiting_reason,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  };
}

/** Summaries only — a 1,500-track job is a few hundred bytes here; its tracks are paged separately. */
export function listImportJobs(userId: string): ImportJob[] {
  const rows = db.query("SELECT * FROM import_jobs WHERE user_id = ? ORDER BY id DESC").all(userId) as JobRow[];
  const counts = countsFor(rows.map((r) => r.id));
  return rows.map((row) => toJob(row, counts.get(row.id) as Counts));
}

export function getImportJob(userId: string, id: number): ImportJob | null {
  const row = ownedJobRow(userId, id);
  return row ? toJob(row, countsFor([row.id]).get(row.id) as Counts) : null;
}

function parseJson<T>(text: string | null, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/** Why a matched track never arrived: the latest download's error, or what happened to it. */
function downloadErrorOf(row: TrackRow): string | null {
  if (row.status !== "matched" || row.placed || !row.video_id) return null;
  const latest = db
    .query("SELECT status, error FROM downloads WHERE video_id = ? ORDER BY id DESC LIMIT 1")
    .get(row.video_id) as { status: string; error: string | null } | null;
  if (latest && (latest.status === "queued" || latest.status === "running")) return null;
  if (getTrackByVideoId(row.video_id)) return null;
  if (!latest) return "the download is gone — pick this track again to retry";
  if (latest.status === "canceled") return "the download was canceled — pick this track again to retry";
  if (latest.status === "error") return latest.error ?? "the download failed";
  return "the downloaded file is missing — pick this track again to retry";
}

function toTrack(row: TrackRow): ImportJobTrack {
  return {
    position: row.position,
    title: row.title,
    artist: row.artist,
    album: row.album,
    durationMs: row.duration_ms,
    status: row.status,
    confidence: row.confidence,
    match: parseJson<SearchResult | null>(row.match_json, null),
    alternatives: parseJson<SearchResult[]>(row.alternatives_json, []),
    trackId: row.track_id,
    placed: !!row.placed,
    downloadError: downloadErrorOf(row),
  };
}

export type TrackFilter = "review" | "all" | "failed";

const FILTERS: Record<TrackFilter, string> = {
  review: "t.status IN ('ambiguous','unmatched')",
  all: "1 = 1",
  failed: FAILED,
};

/** One page of a job's tracks in source order (default: the ones that need review). */
export function listImportJobTracks(
  jobId: number,
  filter: TrackFilter,
  offset: number,
  limit: number,
): { tracks: ImportJobTrack[]; total: number } {
  const where = `t.job_id = ? AND ${FILTERS[filter]}`;
  const total = (db.query(`SELECT COUNT(*) AS n FROM import_job_tracks t WHERE ${where}`).get(jobId) as { n: number }).n;
  const rows = db
    .query(`SELECT t.* FROM import_job_tracks t WHERE ${where} ORDER BY t.position LIMIT ? OFFSET ?`)
    .all(jobId, limit, offset) as TrackRow[];
  return { tracks: rows.map(toTrack), total };
}

function trackRow(jobId: number, position: number): TrackRow | null {
  return db.query("SELECT * FROM import_job_tracks WHERE job_id = ? AND position = ?").get(jobId, position) as TrackRow | null;
}

// ---------------------------------------------------------------- creating

/** The caller's job that is still working on this source, if any. */
export function findActiveImportJob(userId: string, sourceKey: string): ImportJob | null {
  const row = db
    .query(
      `SELECT * FROM import_jobs WHERE user_id = ? AND source_key = ? AND status IN ('running','waiting','paused')
        ORDER BY id DESC LIMIT 1`,
    )
    .get(userId, sourceKey) as JobRow | null;
  return row ? toJob(row, countsFor([row.id]).get(row.id) as Counts) : null;
}

/**
 * The caller's latest active or finished job for this source, when it holds only part of the
 * list because it was read through the public embed page (the first 100 tracks): a job a full
 * read can complete (upgradeImportJob) instead of starting the import over.
 */
export function findEmbedTruncatedJob(userId: string, sourceKey: string): ImportJob | null {
  const row = db
    .query(
      `SELECT * FROM import_jobs WHERE user_id = ? AND source_key = ? AND status IN ('running','waiting','paused','done')
        ORDER BY id DESC LIMIT 1`,
    )
    .get(userId, sourceKey) as JobRow | null;
  if (!row || !row.truncated || row.via !== "embed") return null;
  return toJob(row, countsFor([row.id]).get(row.id) as Counts);
}

/** "The same source" for a pasted list: its text, ignoring line endings and outer whitespace. */
export function pastedSourceKey(text: string): string {
  return `pasted:${new Bun.CryptoHasher("sha256").update(text.replace(/\r\n?/g, "\n").trim()).digest("hex")}`;
}

export interface NewImportJob {
  userId: string;
  resolved: ResolvedSpotifyPlaylist;
  source: ImportJob["source"];
  sourceKey: string;
  name?: string | null;
}

/**
 * Store a job and its whole track list, every position pending, and the playlist it
 * fills — the caller's playlist already linked to the same source when there is one.
 * Matching happens in the background.
 */
export function createImportJob(input: NewImportJob): ImportJob {
  const { userId, resolved } = input;
  const name = input.name?.trim() || resolved.name;
  const now = Date.now();
  const id = tx(() => {
    // Only a link identifies a playlist: a pasted list always gets a playlist of its own
    // (re-pasting while its job is still active returns that job instead).
    let playlist = resolved.sourceUrl ? findPlaylistBySource(userId, resolved.sourceUrl) : null;
    if (!playlist) {
      playlist = createPlaylist(userId, {
        name,
        description: resolved.description,
        coverUrl: resolved.coverUrl,
        source: resolved.source,
        sourceUrl: resolved.sourceUrl,
      });
    }
    db.query(
      `INSERT INTO import_jobs (user_id, playlist_id, name, source, via, source_url, source_key, status, batch_size,
                                truncated, truncated_reason, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)`,
    ).run(
      userId,
      playlist.id,
      name,
      input.source,
      resolved.via,
      resolved.sourceUrl,
      input.sourceKey,
      IMPORT_BATCH_SIZE,
      resolved.truncated ? 1 : 0,
      resolved.truncated ? (resolved.truncatedReason ?? "the source only gave part of the list") : null,
      now,
      now,
    );
    const jobId = (db.query("SELECT last_insert_rowid() AS id").get() as { id: number }).id;
    insertTracks(jobId, resolved.tracks, 0);
    return jobId;
  });
  log(
    "imports",
    `job ${id}: ${name} — ${resolved.tracks.length} tracks (${resolved.via}${resolved.truncated ? ", truncated" : ""}), ` +
      `batches of ${IMPORT_BATCH_SIZE}`,
  );
  wakeImportWorker();
  return getImportJob(userId, id) as ImportJob;
}

function insertTracks(jobId: number, refs: SpotifyTrackRef[], firstPosition: number): void {
  const insert = db.query(
    "INSERT INTO import_job_tracks (job_id, position, title, artist, album, duration_ms) VALUES (?, ?, ?, ?, ?, ?)",
  );
  refs.forEach((ref, i) => insert.run(jobId, firstPosition + i, ref.title, ref.artist ?? "", ref.album ?? null, ref.durationMs ?? null));
}

// ---------------------------------------------------------------- controls

/** Stop starting batches; downloads already queued carry on and still get placed. */
export function pauseImportJob(userId: string, id: number): ImportJob | null {
  const job = ownedJobRow(userId, id);
  if (!job) return null;
  if (job.status === "running" || job.status === "waiting") patchJob(job, { status: "paused", waiting_reason: null });
  return getImportJob(userId, id);
}

/** Carry on now: no pause, no backoff. A failed job is retried; a finished one is left alone. */
export function resumeImportJob(userId: string, id: number): ImportJob | null {
  const job = ownedJobRow(userId, id);
  if (!job) return null;
  if (job.status === "paused" || job.status === "error" || job.status === "waiting") {
    patchJob(job, { status: "running", waiting_reason: null, next_batch_at: null, backoff_ms: 0, error: null });
    wakeImportWorker();
  }
  return getImportJob(userId, id);
}

/** Stop matching for good. Downloads already queued still finish and get placed. */
export function cancelImportJob(userId: string, id: number): ImportJob | null {
  const job = ownedJobRow(userId, id);
  if (!job) return null;
  if (job.status !== "done" && job.status !== "canceled") {
    patchJob(job, { status: "canceled", waiting_reason: null, next_batch_at: null, finished_at: Date.now() });
    log("imports", `job ${id}: canceled`);
  }
  return getImportJob(userId, id);
}

/** Forget a finished or canceled job. The playlist stays. */
export function deleteImportJob(userId: string, id: number): "deleted" | "active" | "not_found" {
  const job = ownedJobRow(userId, id);
  if (!job) return "not_found";
  if (ACTIVE.includes(job.status)) return "active";
  db.query("DELETE FROM import_jobs WHERE id = ?").run(id);
  return "deleted";
}

/** Take a track back out of the playlist, unless another position of this job is the same track. */
function unplace(job: JobRow, row: TrackRow): void {
  if (!row.placed || row.track_id === null) return;
  const shared = db
    .query("SELECT 1 AS x FROM import_job_tracks WHERE job_id = ? AND position != ? AND placed = 1 AND track_id = ?")
    .get(job.id, row.position, row.track_id);
  if (!shared && getPlaylist(job.user_id, job.playlist_id)) removeTrackFromPlaylist(job.playlist_id, row.track_id);
}

/** A minimal search result for a video the reviewer named that the matcher never offered. */
function bareCandidate(row: TrackRow, videoId: string): SearchResult {
  return {
    videoId,
    title: row.title,
    rawTitle: row.title,
    artist: row.artist,
    channel: null,
    durationMs: row.duration_ms ?? 0,
    thumbnailUrl: thumbFor(videoId),
    downloaded: false,
    trackId: null,
    viewCount: null,
    kind: "video",
    score: 1,
  };
}

/**
 * The reviewer settles one position: a video (one of its candidates, or any other) is
 * queued and placed at that position, or the track is skipped. Picking again replaces an
 * earlier choice, in the playlist too.
 */
export function pickImportTrack(
  userId: string,
  id: number,
  position: number,
  choice: { videoId: string } | { skip: true },
): { job: ImportJob; track: ImportJobTrack } | "not_found" | "no_track" {
  const job = ownedJobRow(userId, id);
  if (!job) return "not_found";
  const row = trackRow(id, position);
  if (!row) return "no_track";

  tx(() => {
    unplace(job, row);
    if ("skip" in choice) {
      db.query("UPDATE import_job_tracks SET status = 'skipped', placed = 0, last_error = NULL WHERE job_id = ? AND position = ?").run(
        id,
        position,
      );
      return;
    }
    const current = parseJson<SearchResult | null>(row.match_json, null);
    const alternatives = parseJson<SearchResult[]>(row.alternatives_json, []);
    const picked = [current, ...alternatives].find((c) => c?.videoId === choice.videoId) ?? bareCandidate(row, choice.videoId);
    // the previous choice becomes an alternative again, so the pick can be undone
    const rest = [current, ...alternatives].filter((c): c is SearchResult => !!c && c.videoId !== picked.videoId);
    const existing = getTrackByVideoId(picked.videoId);
    db.query(
      `UPDATE import_job_tracks SET status = ?, confidence = 1, match_json = ?, alternatives_json = ?, video_id = ?,
              track_id = ?, placed = 0, attempts = 0, last_error = NULL
        WHERE job_id = ? AND position = ?`,
    ).run(
      existing ? "already-in-library" : "matched",
      JSON.stringify({ ...picked, score: 1 }),
      JSON.stringify(rest),
      picked.videoId,
      existing?.id ?? null,
      id,
      position,
    );
    if (!existing) enqueueFor(job.user_id, rowRef(row), picked);
  });
  // a finished job has work again until the pick lands; settle() puts it back to done
  if (job.status === "done") patchJob(job, { status: "running", finished_at: null });
  placeReadyTracks(id);
  return { job: getImportJob(userId, id) as ImportJob, track: toTrack(trackRow(id, position) as TrackRow) };
}

/** Two lists are the same playlist when most of the first tracks we have reappear near the top. */
function looksLikeSameList(jobId: number, refs: SpotifyTrackRef[]): boolean {
  const have = (db.query("SELECT title FROM import_job_tracks WHERE job_id = ? ORDER BY position LIMIT 10").all(jobId) as { title: string }[]).map(
    (r) => foldText(r.title),
  );
  if (have.length === 0) return true;
  const offered = new Set(refs.slice(0, 20).map((r) => foldText(r.title)));
  return have.filter((title) => offered.has(title)).length * 2 >= have.length;
}

/**
 * Add the rest of a truncated list from an Exportify CSV / JSON of the same playlist:
 * positions at or past the current total are appended. The job is then no longer
 * truncated, and a finished job carries on with the new tracks.
 */
export function extendImportJob(
  userId: string,
  id: number,
  refs: SpotifyTrackRef[],
): { job: ImportJob; added: number } | "not_found" | "mismatch" {
  const job = ownedJobRow(userId, id);
  if (!job) return "not_found";
  if (!looksLikeSameList(id, refs)) return "mismatch";
  const added = appendTracks(job, refs, { via: job.via, truncatedReason: null });
  log("imports", `job ${id}: ${added} more tracks from pasted text`);
  return { job: getImportJob(userId, id) as ImportJob, added };
}

/**
 * Complete a job that read only the embed's first 100 tracks (findEmbedTruncatedJob) with a
 * full read of the same playlist — through the Spotify API, now that the account is connected
 * and owns or collaborates on it. Same mechanism as extendImportJob: positions at or past the
 * current total are appended, the job takes the new read's `via` and truncation (normally
 * none), and a finished job carries on with the new tracks.
 */
export function upgradeImportJob(
  userId: string,
  id: number,
  resolved: ResolvedSpotifyPlaylist,
): { job: ImportJob; added: number } | "not_found" {
  const job = ownedJobRow(userId, id);
  if (!job) return "not_found";
  const added = appendTracks(job, resolved.tracks, {
    via: resolved.via,
    truncatedReason: resolved.truncated ? (resolved.truncatedReason ?? "the source only gave part of the list") : null,
  });
  log("imports", `job ${id}: read in full (${resolved.via}) — ${added} more tracks`);
  return { job: getImportJob(userId, id) as ImportJob, added };
}

/**
 * Append the positions of `refs` this job does not have yet, record how the list was read
 * (`truncatedReason` null: the job now holds the whole list), and put a finished job back to
 * work when there is something new. Returns how many tracks were added.
 */
function appendTracks(job: JobRow, refs: SpotifyTrackRef[], read: { via: JobRow["via"]; truncatedReason: string | null }): number {
  const total = (db.query("SELECT COUNT(*) AS n FROM import_job_tracks WHERE job_id = ?").get(job.id) as { n: number }).n;
  const extra = refs.slice(total);
  const now = Date.now();
  tx(() => {
    insertTracks(job.id, extra, total);
    db.query("UPDATE import_jobs SET via = ?, truncated = ?, truncated_reason = ?, updated_at = ? WHERE id = ?").run(
      read.via,
      read.truncatedReason === null ? 0 : 1,
      read.truncatedReason,
      now,
      job.id,
    );
  });
  Object.assign(job, { via: read.via, truncated: read.truncatedReason === null ? 0 : 1, truncated_reason: read.truncatedReason, updated_at: now });
  if (extra.length > 0 && (job.status === "done" || job.status === "canceled" || job.status === "error")) {
    patchJob(job, { status: "running", finished_at: null, error: null, next_batch_at: null, waiting_reason: null });
  }
  wakeImportWorker();
  return extra.length;
}

// ---------------------------------------------------------------- placement

function rowRef(row: Pick<TrackRow, "position" | "title" | "artist" | "album" | "duration_ms">): SpotifyTrackRef {
  return { position: row.position, title: row.title, artist: row.artist, album: row.album, durationMs: row.duration_ms };
}

/** Queue a job track's download with the Spotify-side tags — and no playlist target: placement is ours. */
function enqueueFor(userId: string, ref: SpotifyTrackRef, match: SearchResult): void {
  const artist = ref.artist ? libraryArtist(ref.artist, ref.title) : "";
  enqueueDownloads([
    {
      videoId: match.videoId,
      title: ref.title || match.title,
      artist: artist || match.artist,
      thumbnailUrl: match.thumbnailUrl,
      hintTitle: ref.title || null,
      hintArtist: artist || null,
      hintAlbum: ref.album || null,
      userId,
    },
  ]);
}

/**
 * Where a track at source `position` goes: right after the nearest earlier track of this
 * job that is in the playlist, else right before the nearest later one, else after
 * whatever the playlist already holds. For a playlist the job created this is exactly
 * "the number of this job's placed tracks with a smaller position"; it also stays right
 * when the playlist was reused or the user has edited it meanwhile.
 */
function insertionIndex(order: number[], placed: { position: number; trackId: number }[], position: number): number {
  const at = new Map(order.map((trackId, index) => [trackId, index]));
  let split = placed.findIndex((p) => p.position > position);
  if (split === -1) split = placed.length;
  for (let i = split - 1; i >= 0; i--) {
    const index = at.get((placed[i] as { trackId: number }).trackId);
    if (index !== undefined) return index + 1;
  }
  for (let i = split; i < placed.length; i++) {
    const index = at.get((placed[i] as { trackId: number }).trackId);
    if (index !== undefined) return index;
  }
  return order.length;
}

/**
 * Put every job track whose audio is now in the library into its playlist, in source
 * order. Runs on every tick, for every job whatever its status (a canceled job's queued
 * downloads still land), and right after a pick. Returns how many were placed.
 */
export function placeReadyTracks(jobId?: number): number {
  const ready = db
    .query(
      `SELECT t.job_id, t.position, tr.id AS track_id, tr.file_path
         FROM import_job_tracks t JOIN tracks tr ON tr.video_id = t.video_id AND tr.missing = 0
        WHERE t.placed = 0 AND t.status IN ('matched','already-in-library') ${jobId === undefined ? "" : "AND t.job_id = ?"}
        ORDER BY t.job_id, t.position`,
    )
    .all(...(jobId === undefined ? [] : [jobId])) as { job_id: number; position: number; track_id: number; file_path: string }[];
  if (ready.length === 0) return 0;

  let count = 0;
  const byJob = new Map<number, typeof ready>();
  for (const row of ready) {
    const rows = byJob.get(row.job_id);
    if (rows) rows.push(row);
    else byJob.set(row.job_id, [row]);
  }
  for (const [id, rows] of byJob) {
    const job = jobRow(id);
    if (!job || !getPlaylist(job.user_id, job.playlist_id)) continue;
    tx(() => {
      const order = (
        db.query("SELECT track_id FROM playlist_tracks WHERE playlist_id = ? ORDER BY position ASC, rowid ASC").all(job.playlist_id) as {
          track_id: number;
        }[]
      ).map((r) => r.track_id);
      const placed = (
        db
          .query("SELECT position, track_id FROM import_job_tracks WHERE job_id = ? AND placed = 1 AND track_id IS NOT NULL ORDER BY position")
          .all(id) as { position: number; track_id: number }[]
      ).map((r) => ({ position: r.position, trackId: r.track_id }));
      const mark = db.query("UPDATE import_job_tracks SET placed = 1, track_id = ? WHERE job_id = ? AND position = ?");
      for (const row of rows) {
        // what getTrackByVideoId means by "in the library": the file is really there
        if (!existsSync(row.file_path)) continue;
        const index = insertionIndex(order, placed, row.position);
        // a track already in the playlist (a repeat in the source, an earlier import) counts as placed
        const { added } = addTracksToPlaylist(job.user_id, job.playlist_id, [row.track_id], index);
        if (added > 0) order.splice(index, 0, row.track_id);
        mark.run(row.track_id, id, row.position);
        let split = placed.findIndex((p) => p.position > row.position);
        if (split === -1) split = placed.length;
        placed.splice(split, 0, { position: row.position, trackId: row.track_id });
        count++;
      }
    });
  }
  return count;
}

// ---------------------------------------------------------------- the worker

export interface ImportWorkerOptions {
  /** The matcher. Production passes the importer's own; tests inject one. */
  match: (ref: SpotifyTrackRef, cache: Map<string, MatchResult>) => Promise<MatchResult>;
  /** Minimum time between two batches of one job (MOUSA_IMPORT_PAUSE_MS). */
  pauseMs: number;
  pollMs: number;
  /** Tracks matched in parallel within a batch (same as POST /api/import/spotify). */
  concurrency: number;
  /** First rate-limit backoff; doubles per failed batch up to backoffMaxMs. */
  backoffBaseMs: number;
  backoffMaxMs: number;
  /** Whether yt-dlp can run; batches wait while it cannot. */
  ytdlpReady: () => Promise<{ available: boolean; error: string | null }>;
}

const DEFAULTS: ImportWorkerOptions = {
  match: (ref, cache) => matchTrack(ref, cache),
  pauseMs: IMPORT_PAUSE_MS,
  pollMs: 1000,
  concurrency: 3,
  backoffBaseMs: 60_000,
  backoffMaxMs: 30 * 60_000,
  ytdlpReady: async () => {
    const status = await ytdlpAvailability();
    return { available: status.available, error: status.error };
  },
};

let options: ImportWorkerOptions = { ...DEFAULTS };
/** The one batch running on this server, if any. */
let batch: { jobId: number; promise: Promise<void> } | null = null;
/** Round-robin cursor: the job served last. */
let lastServed = 0;
let ticking = false;
let started = false;
/** Bumped by stop/start so a sleeping loop from an earlier start knows to exit. */
let generation = 0;

export function configureImportWorker(overrides: Partial<ImportWorkerOptions>): void {
  options = { ...options, ...overrides };
}

function wait(ms: number): string {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.max(1, Math.round(ms / 1000))} s`;
}

/** What a batch of failed searches tells the person, with the fix for the bot check. */
function failureReason(error: string, backoffMs: number): string {
  let text = `YouTube searches are failing (${error.slice(0, 200)}) — trying again in ${wait(backoffMs)}`;
  if (/sign in to confirm|not a bot|confirm you.re not/i.test(error)) {
    text +=
      ". YouTube wants proof this is not a bot: export your browser's YouTube cookies to a cookies.txt " +
      "and set MOUSA_COOKIES to its path";
  } else if (/\b429\b|too many requests/i.test(error)) {
    text += " (YouTube is rate-limiting this server)";
  }
  return text;
}

/**
 * Bring one job's status up to date and say whether its next batch may start now:
 * nothing left to match → `running` while its last downloads arrive, then `done`;
 * otherwise `waiting` with the reason, or runnable.
 */
function settle(job: JobRow, now: number, ytdlp: { available: boolean; error: string | null }, counts: Counts): boolean {
  // the batch running for this job settles it itself when it ends
  if (batch?.jobId === job.id) return false;
  if (!getPlaylist(job.user_id, job.playlist_id)) {
    patchJob(job, { status: "error", error: "its playlist was deleted", waiting_reason: null, next_batch_at: null, finished_at: now });
    return false;
  }
  const pendingPositions = counts.total - counts.processed;
  if (pendingPositions === 0) {
    if (counts.pendingDownloads > 0) patchJob(job, { status: "running", waiting_reason: null, next_batch_at: null, finished_at: null });
    else if (job.status !== "done") {
      patchJob(job, { status: "done", waiting_reason: null, next_batch_at: null, finished_at: job.finished_at ?? now });
      log("imports", `job ${job.id}: done (${counts.placed} placed of ${counts.total})`);
    }
    return false;
  }
  // a pause or a backoff keeps the reason it was given when it was set
  if (job.next_batch_at !== null && now < job.next_batch_at) {
    patchJob(job, { status: "waiting" });
    return false;
  }
  if (!ytdlp.available) {
    patchJob(job, { status: "waiting", waiting_reason: `yt-dlp is unavailable: ${ytdlp.error ?? "unknown error"}` });
    return false;
  }
  // "fewer than batchSize / 2 still pending" lets the next batch start
  const backlog = Math.ceil(job.batch_size / 2);
  if (counts.pendingDownloads >= backlog) {
    patchJob(job, {
      status: "waiting",
      waiting_reason: `waiting for downloads: ${counts.pendingDownloads} still pending (the next batch starts below ${backlog})`,
    });
    return false;
  }
  return true;
}

/**
 * One step of the worker: place what has arrived, refresh every active job's status, and
 * start the next batch if none is running. Exported for tests, which drive it directly.
 */
export async function importTick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    const ytdlp = await options.ytdlpReady();
    placeReadyTracks();
    const now = Date.now();
    const jobs = db.query("SELECT * FROM import_jobs WHERE status IN ('running','waiting') ORDER BY id").all() as JobRow[];
    const counts = countsFor(jobs.map((j) => j.id));
    const runnable = jobs.filter((job) => settle(job, now, ytdlp, counts.get(job.id) as Counts));
    if (runnable.length === 0) return;
    if (!batch) {
      // the import of a playlist that is playing first (its songs are about to be missed),
      // else round-robin, oldest first: the first job after the one served last
      const playing = new Set(playingPlaylistIds());
      const next =
        runnable.find((job) => playing.has(job.playlist_id)) ??
        runnable.find((job) => job.id > lastServed) ??
        (runnable[0] as JobRow);
      lastServed = next.id;
      startBatch(next);
    }
    for (const job of runnable) {
      if (job.id !== batch?.jobId) patchJob(job, { status: "waiting", waiting_reason: "queued behind another import's batch" });
    }
  } finally {
    ticking = false;
  }
}

/** Resolves once no batch is running (tests; the loop never waits for it). */
export async function importIdle(): Promise<void> {
  while (batch) await batch.promise;
}

function startBatch(job: JobRow): void {
  patchJob(job, { status: "running", waiting_reason: null });
  const promise = runBatch(job.id)
    .catch((err) => {
      log("imports", `job ${job.id}: batch crashed: ${(err as Error)?.stack ?? err}`);
      const current = jobRow(job.id);
      if (current) patchJob(current, { status: "error", error: (err as Error)?.message ?? String(err), waiting_reason: null });
    })
    .finally(() => {
      batch = null;
    });
  batch = { jobId: job.id, promise };
}

function currentStatus(jobId: number): ImportJobStatus | null {
  return (db.query("SELECT status FROM import_jobs WHERE id = ?").get(jobId) as { status: ImportJobStatus } | null)?.status ?? null;
}

/** Lengths of one song, within SAME_SONG_MS; an unknown length only agrees with another unknown one. */
function sameLength(a: number | null, b: number | null): boolean {
  return a === null || b === null ? a === b : Math.abs(a - b) <= SAME_SONG_MS;
}

/**
 * The match an earlier import settled on for this same song — a track with this title and
 * artist and (near enough) this length, in any job, a reviewer's pick included — while its
 * audio is in the library or on its way. Searching again could land on another upload of it
 * (YouTube's results drift, and a failed catalogue search falls back to plain videos): a
 * second download and a second library copy of one song, so each playlist would hold a copy
 * of its own. The matcher's cache only spans one batch.
 */
function settledMatch(row: TrackRow): MatchResult | null {
  const earlier = db
    .query(
      `SELECT duration_ms, video_id, confidence, match_json, alternatives_json FROM import_job_tracks
        WHERE title = ? AND artist = ? AND video_id IS NOT NULL AND status IN ('matched','already-in-library')
        ORDER BY job_id DESC, position ASC`,
    )
    .all(row.title, row.artist) as Pick<TrackRow, "duration_ms" | "video_id" | "confidence" | "match_json" | "alternatives_json">[];
  for (const other of earlier) {
    const videoId = other.video_id as string;
    if (!sameLength(other.duration_ms, row.duration_ms)) continue;
    const pending = db.query("SELECT 1 AS x FROM downloads WHERE video_id = ? AND status IN ('queued','running')").get(videoId);
    if (!pending && !getTrackByVideoId(videoId)) continue;
    const match = parseJson<SearchResult | null>(other.match_json, null);
    if (!match) continue;
    return {
      match: { ...match, videoId },
      confidence: other.confidence,
      alternatives: parseJson<SearchResult[]>(other.alternatives_json, []),
      unmatched: false,
    };
  }
  return null;
}

/** Store one track's match; a matched track not in the library is queued for download. */
function recordMatch(jobId: number, row: TrackRow, result: MatchResult): void {
  const existing = result.match ? getTrackByVideoId(result.match.videoId) : null;
  const status: ImportJobTrack["status"] = existing
    ? "already-in-library"
    : result.match
      ? "matched"
      : result.alternatives.length > 0
        ? "ambiguous"
        : "unmatched";
  const changed = db
    .query(
      `UPDATE import_job_tracks SET status = ?, confidence = ?, match_json = ?, alternatives_json = ?, video_id = ?,
              track_id = ?, last_error = NULL
        WHERE job_id = ? AND position = ? AND status = 'pending'`,
    )
    // only a still-pending row: the reviewer may have picked or skipped it meanwhile
    .run(
      status,
      result.confidence,
      result.match ? JSON.stringify(result.match) : null,
      JSON.stringify(result.alternatives),
      result.match?.videoId ?? null,
      existing?.id ?? null,
      jobId,
      row.position,
    ).changes;
  if (changed === 0 || status !== "matched" || !result.match) return;
  const owner = jobRow(jobId)?.user_id;
  if (owner) enqueueFor(owner, rowRef(row), result.match);
}

/**
 * Match the next batch of one job. Stops early when the job is paused, canceled or
 * deleted, and when YouTube clearly refuses (most searches failing) rather than spend
 * the rest of the batch on it.
 */
async function runBatch(jobId: number): Promise<void> {
  const job = jobRow(jobId);
  if (!job) return;
  const rows = db
    .query("SELECT * FROM import_job_tracks WHERE job_id = ? AND status = 'pending' ORDER BY position LIMIT ?")
    .all(jobId, job.batch_size) as TrackRow[];
  const first = rows[0]?.position ?? 0;
  log("imports", `job ${jobId}: batch of ${rows.length} from position ${first}`);

  const cache = new Map<string, MatchResult>();
  const failed: { position: number; error: string }[] = [];
  let succeeded = 0;
  let next = 0;
  let stop = false;

  const lane = async () => {
    while (!stop) {
      const index = next++;
      const row = rows[index];
      if (!row) return;
      if (currentStatus(jobId) !== "running") {
        stop = true;
        return;
      }
      let result: MatchResult;
      try {
        result = settledMatch(row) ?? (await options.match(rowRef(row), cache));
      } catch (err) {
        result = { match: null, confidence: 0, alternatives: [], unmatched: true, error: (err as Error)?.message ?? String(err) };
      }
      if (result.error) {
        failed.push({ position: row.position, error: result.error });
        // YouTube is refusing: stop hammering it, the backoff below takes over
        if (failed.length >= 5 && failed.length > succeeded * 2) stop = true;
        continue;
      }
      succeeded++;
      recordMatch(jobId, row, result);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(options.concurrency, rows.length)) }, lane));

  const after = jobRow(jobId);
  if (!after) return;
  const now = Date.now();
  // a paused or canceled job keeps that status; only a running one moves on to waiting
  const status: ImportJobStatus = after.status === "running" ? "waiting" : after.status;
  if (failed.length > 0 && failed.length >= succeeded) {
    // Mostly failures: the searches say nothing about these tracks, so they stay pending
    // and the cursor does not move past them.
    const backoff = Math.min(options.backoffMaxMs, after.backoff_ms > 0 ? after.backoff_ms * 2 : options.backoffBaseMs);
    const reason = failureReason((failed[0] as { error: string }).error, backoff);
    patchJob(after, { status, backoff_ms: backoff, next_batch_at: now + backoff, waiting_reason: reason });
    log("imports", `job ${jobId}: ${failed.length} of ${failed.length + succeeded} searches failed; backing off ${wait(backoff)}`);
  } else {
    // Isolated failures go to the front of the next batch, and are given up after a few tries.
    tx(() => {
      for (const { position, error } of failed) {
        db.query("UPDATE import_job_tracks SET attempts = attempts + 1, last_error = ? WHERE job_id = ? AND position = ?").run(
          error.slice(0, 300),
          jobId,
          position,
        );
      }
      db.query(
        "UPDATE import_job_tracks SET status = 'unmatched' WHERE job_id = ? AND status = 'pending' AND attempts >= ?",
      ).run(jobId, MAX_TRACK_ATTEMPTS);
    });
    const left = (db.query("SELECT COUNT(*) AS n FROM import_job_tracks WHERE job_id = ? AND status = 'pending'").get(jobId) as { n: number }).n;
    if (left === 0 && after.status === "running") {
      // that was the last batch: only downloads are left (the next tick says done)
      patchJob(after, { backoff_ms: 0, next_batch_at: null, waiting_reason: null });
    } else {
      patchJob(after, {
        status,
        backoff_ms: 0,
        next_batch_at: now + options.pauseMs,
        waiting_reason: status === "waiting" ? "pausing between batches" : after.waiting_reason,
      });
    }
  }
  placeReadyTracks(jobId);
}

/** Run a tick soon, outside the caller's request (a new job should not wait for the next poll). */
export function wakeImportWorker(): void {
  if (started) setTimeout(() => void importTick().catch(() => undefined), 0);
}

/** Start the worker. Idempotent. `overrides` are for tests. */
export function startImportWorker(overrides?: Partial<ImportWorkerOptions>): void {
  if (overrides) configureImportWorker(overrides);
  if (started) return;
  started = true;
  const mine = ++generation;
  try {
    // A batch cut short by a restart left its unmatched tracks pending, so it simply runs again.
    db.query(
      "UPDATE import_jobs SET status = 'waiting', waiting_reason = 'resuming after a restart', updated_at = ? WHERE status = 'running'",
    ).run(Date.now());
  } catch (err) {
    log("imports", `could not resume interrupted jobs: ${(err as Error).message}`);
  }
  const loop = async () => {
    while (generation === mine) {
      try {
        await importTick();
      } catch (err) {
        log("imports", `worker tick failed: ${(err as Error)?.stack ?? err}`);
      }
      await Bun.sleep(options.pollMs);
    }
  };
  loop().catch((err) => log("imports", `worker stopped: ${(err as Error)?.stack ?? err}`));
  const active = (db.query("SELECT COUNT(*) AS n FROM import_jobs WHERE status IN ('running','waiting','paused')").get() as { n: number }).n;
  log("imports", `worker started (batches of ${IMPORT_BATCH_SIZE}, ${active} active job(s))`);
}

export function stopImportWorker(): void {
  generation++;
  started = false;
}
