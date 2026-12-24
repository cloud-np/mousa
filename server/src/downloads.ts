/**
 * Download queue worker.
 *
 * Jobs are persisted so the queue survives a restart; N workers run at a time, oldest
 * job first (the songs of a playlist someone is playing before the rest), and push
 * progress into the `downloads` table, which the UI polls while anything is active. A
 * finished job inserts the track into the library — in the library of every account that
 * asked for it (`download_requesters`) — and links it into every playlist that asked for it
 * (`download_targets`).
 *
 * Nothing in here may take the process down: a job that throws — including yt-dlp
 * being missing, which makes the spawn itself throw — is marked `error`, and the pump
 * loop catches everything. A job that crashed the server would otherwise be reset to
 * 'queued' at boot and crash it again on every restart.
 */
import { MAX_PARALLEL_DOWNLOADS, YTDLP } from "./config.ts";
import { db, tx } from "./db.ts";
import { addToLibrary, getTrackByVideoId, upsertTrack } from "./library.ts";
import { addTracksToPlaylist } from "./playlists.ts";
import { downloadAudio, type DownloadHandle } from "./ytdlp.ts";
import { log } from "./util.ts";
import { toDownloadJob, type DownloadJob, type DownloadJobRow, type DownloadStatus } from "./types.ts";

const POLL_INTERVAL_MS = 700;

/**
 * The server's own connection failing (no DNS, no route, YouTube refusing for a while) fails
 * every job alike, in a second each: an outage of a minute used to run through a whole playlist
 * and leave it full of failed songs. Such a job goes back to the queue, and the queue waits.
 */
let outageHoldMinMs = 15_000;
const OUTAGE_HOLD_MAX_MS = 10 * 60_000;
/** A job that failed this often that way, while the server was not plainly offline, is given up on. */
const MAX_OUTAGE_ATTEMPTS = 6;
/** No connection at all: whatever the video, nothing could have been fetched. */
const OFFLINE_ERROR = /name resolution|name or service not known|nodename nor servname|getaddrinfo|network is unreachable|no route to host/i;
/** The connection, or YouTube's patience, gave out — which a single video may also cause. */
const TRANSIENT_ERROR = /\b429\b|too many requests|timed? ?out|connection (refused|reset|aborted)|remote end closed|incompleteread|HTTP Error 50[0234]/i;

let holdUntil = 0;
let holdMs = outageHoldMinMs;
const outageAttempts = new Map<number, number>();

/** Tests: a hold short enough to sit out. */
export function setOutageHold(ms: number): void {
  outageHoldMinMs = holdMs = ms;
  holdUntil = 0;
}

/** Whether this failure is the connection's and the job should wait its turn again. Holds the queue if so. */
function waitsForConnection(id: number, message: string): boolean {
  const offline = OFFLINE_ERROR.test(message);
  if (!offline && !TRANSIENT_ERROR.test(message)) return false;
  if (!offline) {
    const attempts = (outageAttempts.get(id) ?? 0) + 1;
    outageAttempts.set(id, attempts);
    if (attempts >= MAX_OUTAGE_ATTEMPTS) return false;
  }
  // jobs running side by side fail together: one hold for all of them
  if (Date.now() >= holdUntil) {
    holdUntil = Date.now() + holdMs;
    log("downloads", `no luck reaching YouTube (${message.slice(0, 200)}): trying again in ${Math.round(holdMs / 1000)} s`);
    holdMs = Math.min(holdMs * 2, OUTAGE_HOLD_MAX_MS);
  }
  return true;
}

/** Running jobs; the handle is null for the instant between claiming a job and spawning. */
const running = new Map<number, DownloadHandle | null>();
let started = false;
/** Bumped by stop/start so a sleeping pump from an earlier start knows to exit. */
let generation = 0;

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
  /** Who queued it — decides whose library (and playlist) the finished track lands in. */
  userId?: string;
}

// ---------------------------------------------------------------- yt-dlp availability

export interface YtdlpStatus {
  available: boolean;
  version: string | null;
  /** Why it is unavailable, in words a person can act on. */
  error: string | null;
  checkedAt: number;
}

/** A working yt-dlp is re-probed now and then, a missing one often (so installing it is noticed). */
const RECHECK_AVAILABLE_MS = 5 * 60_000;
const RECHECK_MISSING_MS = 15_000;
const PROBE_TIMEOUT_MS = 20_000;

let ytdlp: YtdlpStatus | null = null;
let probing: Promise<YtdlpStatus> | null = null;

function missingMessage(err: unknown): string {
  const code = (err as { code?: string } | null)?.code;
  if (code === "ENOENT") {
    return `yt-dlp was not found (${YTDLP}) — install it (pacman -S yt-dlp, or pipx install yt-dlp) or point MOUSA_YTDLP at it`;
  }
  if (code === "EACCES") return `yt-dlp at ${YTDLP} is not executable`;
  return `could not start yt-dlp (${YTDLP}): ${(err as Error)?.message ?? String(err)}`;
}

/** Bun.spawn throws synchronously (ENOENT/EACCES) when the binary cannot be started. */
function isSpawnFailure(err: unknown): boolean {
  const syscall = (err as { syscall?: unknown } | null)?.syscall;
  return typeof syscall === "string" && syscall.includes("spawn");
}

async function probeYtdlp(): Promise<YtdlpStatus> {
  const checkedAt = Date.now();
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn({ cmd: [YTDLP, "--version"], stdout: "pipe", stderr: "ignore" });
  } catch (err) {
    return { available: false, version: null, error: missingMessage(err), checkedAt };
  }
  const timer = setTimeout(() => {
    try {
      proc.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }, PROBE_TIMEOUT_MS);
  try {
    const [out, code] = await Promise.all([new Response(proc.stdout as ReadableStream).text(), proc.exited]);
    if (code !== 0) {
      return { available: false, version: null, error: `${YTDLP} --version failed (exit ${code})`, checkedAt };
    }
    return { available: true, version: out.trim() || null, error: null, checkedAt };
  } catch (err) {
    return { available: false, version: null, error: missingMessage(err), checkedAt };
  } finally {
    clearTimeout(timer);
  }
}

function setYtdlpStatus(next: YtdlpStatus): void {
  if (ytdlp && ytdlp.available !== next.available) {
    log("downloads", next.available ? `yt-dlp is available again (${next.version ?? "?"})` : `yt-dlp unavailable: ${next.error}`);
  }
  ytdlp = next;
}

/** Probe yt-dlp now (one probe at a time). Never throws. */
export function checkYtdlp(): Promise<YtdlpStatus> {
  if (probing) return probing;
  probing = probeYtdlp()
    .then((status) => {
      setYtdlpStatus(status);
      return status;
    })
    .finally(() => {
      probing = null;
    });
  return probing;
}

/**
 * Cached yt-dlp status. Only the very first call waits for a probe; after that a stale
 * answer is returned immediately and refreshed in the background.
 */
export async function ytdlpAvailability(): Promise<YtdlpStatus> {
  if (!ytdlp) return checkYtdlp();
  const maxAge = ytdlp.available ? RECHECK_AVAILABLE_MS : RECHECK_MISSING_MS;
  if (Date.now() - ytdlp.checkedAt >= maxAge) checkYtdlp().catch(() => undefined);
  return ytdlp;
}

// ---------------------------------------------------------------- queue

interface Target {
  userId: string;
  playlistId: number;
  position: number | null;
}

function targetOf(item: EnqueueInput): Target | null {
  if (!item.playlistId || !item.userId) return null;
  return { userId: item.userId, playlistId: item.playlistId, position: item.position ?? null };
}

/** Remember that this job's track also belongs in `target`. Owner-checked, idempotent. */
function addTarget(jobId: number, target: Target): void {
  const owned = db
    .query("SELECT 1 AS x FROM playlists WHERE id = ? AND user_id = ?")
    .get(target.playlistId, target.userId);
  if (!owned) return;
  db.query(
    `INSERT INTO download_targets (job_id, user_id, playlist_id, position) VALUES (?, ?, ?, ?)
     ON CONFLICT(job_id, playlist_id) DO NOTHING`,
  ).run(jobId, target.userId, target.playlistId, target.position);
}

/** One more account that wants this job's song in its library. */
function addRequester(jobId: number, userId: string | undefined): void {
  if (userId) db.query("INSERT OR IGNORE INTO download_requesters (job_id, user_id) VALUES (?, ?)").run(jobId, userId);
}

/**
 * Add jobs to the queue, skipping ones that are already queued or in the library.
 *
 * A song already on the server goes straight into the caller's library (and playlist): no
 * second download of it, whoever downloaded it first. A video that is already queued gets one
 * more requester and target instead of a second job, so two playlist imports that share a
 * song both end up with it.
 */
export function enqueueDownloads(items: EnqueueInput[]): DownloadJob[] {
  const jobs: DownloadJob[] = [];
  const now = Date.now();
  for (const item of items) {
    if (!item.videoId) continue;
    const target = targetOf(item);

    const existing = getTrackByVideoId(item.videoId);
    if (existing) {
      // already have the audio: just add it to the caller's library and target playlist
      addToLibrary(item.userId, [existing.id]);
      if (target) addTracksToPlaylist(target.userId, target.playlistId, [existing.id], target.position);
      continue;
    }

    const pending = db
      .query("SELECT * FROM downloads WHERE video_id = ? AND status IN ('queued','running') ORDER BY id ASC LIMIT 1")
      .get(item.videoId) as DownloadJobRow | null;
    if (pending) {
      addRequester(pending.id, item.userId);
      if (target) addTarget(pending.id, target);
      jobs.push(toDownloadJob(pending));
      continue;
    }

    const row = tx(() => {
      // playlist_id/position on the row are informational (the first target); the
      // authoritative list is download_targets
      // the tag hints live on the row, so a queue that outlives a restart still tags its files
      db.query(
        `INSERT INTO downloads (video_id, title, artist, thumbnail_url, status, progress, playlist_id, position, user_id,
                                created_at, hint_title, hint_artist, hint_album)
         VALUES (?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        item.videoId,
        item.title ?? "Unknown title",
        item.artist ?? "",
        item.thumbnailUrl ?? null,
        target?.playlistId ?? null,
        target?.position ?? null,
        item.userId ?? null,
        now,
        item.hintTitle ?? null,
        item.hintArtist ?? null,
        item.hintAlbum ?? null,
      );
      const id = (db.query("SELECT last_insert_rowid() AS id").get() as { id: number }).id;
      addRequester(id, item.userId);
      if (target) addTarget(id, target);
      return db.query("SELECT * FROM downloads WHERE id = ?").get(id) as DownloadJobRow;
    });
    jobs.push(toDownloadJob(row));
  }
  return jobs;
}

/** SQL: the job `d` is one the account bound to its two `?` asked for. */
const ASKED_BY = "(d.user_id = ? OR EXISTS (SELECT 1 FROM download_requesters r WHERE r.job_id = d.id AND r.user_id = ?))";

/** The jobs one account asked for, newest first. */
export function listJobs(userId: string, status: DownloadStatus | "all" = "all", limit = 300): DownloadJob[] {
  const rows =
    status === "all"
      ? (db.query(`SELECT * FROM downloads d WHERE ${ASKED_BY} ORDER BY id DESC LIMIT ?`).all(userId, userId, limit) as DownloadJobRow[])
      : (db
          .query(`SELECT * FROM downloads d WHERE d.status = ? AND ${ASKED_BY} ORDER BY id DESC LIMIT ?`)
          .all(status, userId, userId, limit) as DownloadJobRow[]);
  return rows.map(toDownloadJob);
}

/** Queued and running jobs: the whole server's, or one account's. */
export function activeCount(userId?: string): number {
  const row = (
    userId === undefined
      ? db.query("SELECT COUNT(*) AS n FROM downloads WHERE status IN ('queued','running')").get()
      : db.query(`SELECT COUNT(*) AS n FROM downloads d WHERE d.status IN ('queued','running') AND ${ASKED_BY}`).get(userId, userId)
  ) as { n: number };
  return row.n;
}

/**
 * Cancel a queued or running job, or dismiss a finished one. With `userId`, only a job that
 * account asked for; a finished job someone else started only leaves this account's list, and one
 * still going that others asked for too goes on for them.
 */
export function cancelJob(id: number, userId?: string): boolean {
  const row = db.query("SELECT * FROM downloads WHERE id = ?").get(id) as DownloadJobRow | null;
  if (!row) return false;
  if (userId !== undefined) {
    if (!db.query(`SELECT 1 AS x FROM downloads d WHERE d.id = ? AND ${ASKED_BY}`).get(id, userId, userId)) return false;
    if (row.user_id !== userId && row.status !== "running" && row.status !== "queued") {
      db.query("DELETE FROM download_requesters WHERE job_id = ? AND user_id = ?").run(id, userId);
      return true;
    }
    if (row.status === "running" || row.status === "queued") {
      const other = db.query("SELECT user_id FROM download_requesters WHERE job_id = ? AND user_id <> ? LIMIT 1").get(id, userId) as
        | { user_id: string }
        | null;
      if (other) {
        tx(() => {
          db.query("DELETE FROM download_requesters WHERE job_id = ? AND user_id = ?").run(id, userId);
          db.query("DELETE FROM download_targets WHERE job_id = ? AND user_id = ?").run(id, userId);
          // (the playlist on the row is the one of whoever started it)
          if (row.user_id === userId) {
            db.query("UPDATE downloads SET user_id = ?, playlist_id = NULL, position = NULL WHERE id = ?").run(other.user_id, id);
          }
        });
        return true;
      }
    }
  }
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

/**
 * Clear finished jobs from one account's list: the ones it started are deleted, the ones it
 * only joined leave its list.
 */
export function clearJobs(userId: string, status: DownloadStatus | "all"): number {
  const which = status === "all" ? "status IN ('done','error','canceled')" : "status = ?";
  const args = status === "all" ? [] : [status];
  return tx(() => {
    const joined = db
      .query(
        `DELETE FROM download_requesters WHERE user_id = ?
           AND job_id IN (SELECT id FROM downloads WHERE ${which} AND (user_id IS NULL OR user_id <> ?))`,
      )
      .run(userId, ...args, userId).changes;
    return joined + db.query(`DELETE FROM downloads WHERE ${which} AND user_id = ?`).run(...args, userId).changes;
  });
}

/** The playlists that are playing right now, on any account (their downloads go first). */
export function playingPlaylistIds(): number[] {
  const rows = db
    .query("SELECT context FROM player_states WHERE is_playing = 1 AND context LIKE 'playlist:%'")
    .all() as { context: string }[];
  return rows.map((r) => Number(r.context.slice("playlist:".length))).filter((id) => Number.isInteger(id) && id > 0);
}

/**
 * The next job to start: oldest first, except that the songs a playing playlist is still
 * waiting for go ahead of everything else — jobs targeting it, and the matched tracks of an
 * import into it (which carry no target: the import places them itself).
 */
function nextQueued(): DownloadJobRow | null {
  const playing = playingPlaylistIds();
  if (playing.length > 0) {
    const marks = playing.map(() => "?").join(",");
    const first = db
      .query(
        `SELECT d.* FROM downloads d
          WHERE d.status = 'queued'
            AND (EXISTS (SELECT 1 FROM download_targets dt WHERE dt.job_id = d.id AND dt.playlist_id IN (${marks}))
                 OR EXISTS (SELECT 1 FROM import_job_tracks t JOIN import_jobs j ON j.id = t.job_id
                             WHERE t.video_id = d.video_id AND t.placed = 0 AND t.status = 'matched' AND j.playlist_id IN (${marks})))
          ORDER BY d.id ASC LIMIT 1`,
      )
      .get(...playing, ...playing) as DownloadJobRow | null;
    if (first) return first;
  }
  return db.query("SELECT * FROM downloads WHERE status = 'queued' ORDER BY id ASC LIMIT 1").get() as DownloadJobRow | null;
}

/**
 * Every playlist the finished track belongs in. Read after the download, so targets
 * added while it ran (and owners changed by an account link) are included. Jobs queued
 * before download_targets existed carry their single target on the row itself.
 */
function jobTargets(id: number): Target[] {
  const rows = db
    .query("SELECT user_id, playlist_id, position FROM download_targets WHERE job_id = ? ORDER BY rowid ASC")
    .all(id) as { user_id: string; playlist_id: number; position: number | null }[];
  const targets: Target[] = rows.map((r) => ({ userId: r.user_id, playlistId: r.playlist_id, position: r.position }));
  const legacy = db.query("SELECT user_id, playlist_id, position FROM downloads WHERE id = ?").get(id) as
    | { user_id: string | null; playlist_id: number | null; position: number | null }
    | null;
  if (legacy?.playlist_id && legacy.user_id && !targets.some((t) => t.playlistId === legacy.playlist_id)) {
    targets.push({ userId: legacy.user_id, playlistId: legacy.playlist_id, position: legacy.position });
  }
  return targets;
}

async function runJob(row: DownloadJobRow): Promise<void> {
  const id = row.id;
  let lastUpdate = 0;
  let latestTitle = row.title;
  let latestArtist = row.artist;
  running.set(id, null);

  try {
    db.query("UPDATE downloads SET status = 'running', started_at = ?, progress = 0, error = NULL WHERE id = ?").run(
      Date.now(),
      id,
    );

    const handle = downloadAudio({
      videoId: row.video_id,
      hintTitle: row.hint_title ?? null,
      hintArtist: row.hint_artist ?? null,
      hintAlbum: row.hint_album ?? null,
      onProgress: (update) => {
        const now = Date.now();
        if (now - lastUpdate < 400 && update.progress < 1) return;
        lastUpdate = now;
        try {
          db.query("UPDATE downloads SET progress = ?, speed = ?, eta = ? WHERE id = ?").run(
            update.progress,
            update.speed,
            update.eta,
            id,
          );
        } catch {
          /* progress is cosmetic; a busy database must not fail the download */
        }
      },
      onTitle: (title, artist) => {
        latestTitle = title;
        latestArtist = artist;
      },
    });
    running.set(id, handle);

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
    const askedBy = db.query("SELECT user_id FROM download_requesters WHERE job_id = ?").all(id) as { user_id: string }[];
    // read again: whoever started it may have cancelled their part meanwhile
    const startedBy = (db.query("SELECT user_id FROM downloads WHERE id = ?").get(id) as { user_id: string | null } | null)?.user_id ?? null;
    for (const userId of [startedBy, ...askedBy.map((r) => r.user_id)]) addToLibrary(userId, [track.id]);
    for (const target of jobTargets(id)) {
      try {
        addTracksToPlaylist(target.userId, target.playlistId, [track.id], target.position);
      } catch (err) {
        // the track is in the library either way; one bad target must not fail the job
        log("downloads", `could not add ${row.video_id} to playlist ${target.playlistId}: ${(err as Error).message}`);
      }
    }
    db.query(
      "UPDATE downloads SET status = 'done', progress = 1, title = ?, artist = ?, speed = NULL, eta = NULL, error = NULL, track_id = ?, finished_at = ? WHERE id = ?",
    ).run(latestTitle, latestArtist, track.id, Date.now(), id);
    holdMs = outageHoldMinMs;
    outageAttempts.delete(id);
    log("downloads", `done: ${latestArtist} - ${latestTitle}`);
  } catch (err) {
    let message: string;
    if (isSpawnFailure(err)) {
      message = missingMessage(err);
      // hold the rest of the queue until yt-dlp is back instead of failing every job
      setYtdlpStatus({ available: false, version: null, error: message, checkedAt: Date.now() });
    } else {
      message = (err as Error)?.message || String(err) || "download failed";
    }
    const canceled = message === "canceled";
    if (!canceled && waitsForConnection(id, message)) {
      try {
        // (cancelled in the same moment: that stands)
        db.query("UPDATE downloads SET status = 'queued', progress = 0, speed = NULL, eta = NULL, started_at = NULL WHERE id = ? AND status = 'running'").run(id);
        return;
      } catch (dbErr) {
        log("downloads", `could not requeue job ${id}: ${(dbErr as Error).message}`);
      }
    }
    outageAttempts.delete(id);
    try {
      db.query("UPDATE downloads SET status = ?, error = ?, speed = NULL, eta = NULL, finished_at = ? WHERE id = ?").run(
        canceled ? "canceled" : "error",
        canceled ? null : message.slice(0, 500),
        Date.now(),
        id,
      );
    } catch (dbErr) {
      log("downloads", `could not record the failure of job ${id}: ${(dbErr as Error).message}`);
    }
    if (!canceled) log("downloads", `failed ${row.video_id}: ${message}`);
  } finally {
    running.delete(id);
  }
}

/** Start as many queued jobs as there are free workers. */
function fillWorkers(): void {
  const tried = new Set<number>();
  // re-checked per job: a spawn failure below flips it, and the rest should wait
  while (running.size < MAX_PARALLEL_DOWNLOADS && ytdlp?.available !== false && Date.now() >= holdUntil) {
    const row = nextQueued();
    // a row we already started but could not move out of 'queued' (database trouble):
    // stop here rather than spin on it
    if (!row || tried.has(row.id) || running.has(row.id)) break;
    tried.add(row.id);
    runJob(row).catch((err) => log("downloads", `job ${row.id} crashed: ${(err as Error)?.stack ?? err}`));
  }
}

/** Start the pool. Idempotent. */
export function startDownloader(): void {
  if (started) return;
  started = true;
  const mine = ++generation;
  // Jobs left 'running' by a crash go back to the queue.
  try {
    db.query("UPDATE downloads SET status = 'queued', progress = 0 WHERE status = 'running'").run();
  } catch (err) {
    log("downloads", `could not requeue interrupted jobs: ${(err as Error).message}`);
  }

  const loop = async () => {
    while (generation === mine) {
      try {
        // queued jobs wait while yt-dlp is missing, and start once it is installed
        const status = await ytdlpAvailability();
        if (status.available && Date.now() >= holdUntil) fillWorkers();
      } catch (err) {
        log("downloads", `queue pump error: ${(err as Error)?.stack ?? err}`);
      }
      await Bun.sleep(POLL_INTERVAL_MS);
    }
  };
  loop().catch((err) => log("downloads", `queue pump stopped: ${(err as Error)?.stack ?? err}`));
  log("downloads", `worker started (max ${MAX_PARALLEL_DOWNLOADS} parallel)`);
}

export function stopDownloader(): void {
  generation++;
  started = false;
  for (const handle of running.values()) handle?.cancel();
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
