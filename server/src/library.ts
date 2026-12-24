/**
 * Library: turn what is on disk into rows in `tracks`.
 *
 * Two kinds of folder are scanned. MUSIC_DIR is mousa's own: downloads land there, and
 * the `[videoId]` suffix our downloader adds to filenames is parsed back out so a re-scan
 * can re-link a file to its YouTube origin. MOUSA_LIBRARY_DIRS (a Lidarr library, say)
 * are read-only: walked and probed, but nothing in them is ever written, renamed or
 * deleted, and their files never get a YouTube id.
 *
 * A scan never deletes a row. A file that is not on disk any more is flagged `missing`
 * (playlists, history and queues keep the same id) and the flag clears when the file
 * comes back. A file that turns up under a new name — Lidarr upgrading an mp3 to a flac,
 * or renaming — is matched to the vanished row by its tags and the row is re-linked.
 */
import { foldAccents } from "@cloud-np/utils/text";
import { existsSync, readdirSync, renameSync, statSync, writeFileSync, type Dirent, type Stats } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { COVERS_DIR, FFMPEG, LIBRARY_DIRS, MUSIC_DIR, isInsideDir } from "./config.ts";
import { db, toTrack, tx, type ExportTrack, type TrackRow } from "./db.ts";
import { log, sanitizeFilename, splitTitle, thumbFor } from "./util.ts";
import { removeFiles } from "./ytdlp.ts";

const AUDIO_EXTENSIONS = new Set([".m4a", ".mp3", ".opus", ".ogg", ".oga", ".webm", ".flac", ".wav", ".aac", ".mp4"]);

/**
 * Formats Lidarr can import but browsers cannot decode. mousa does not transcode, so
 * these are skipped — but counted, so the scan log explains an album that looks short.
 */
const UNPLAYABLE_EXTENSIONS = new Set([
  ".wv", ".ape", ".aiff", ".aif", ".aifc", ".wma", ".dsf", ".dff", ".mpc", ".tta", ".tak", ".ac3", ".dts", ".mka", ".shn", ".ra", ".amr",
]);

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

const FFPROBE = FFMPEG.replace(/ffmpeg$/, "ffprobe");

/** ffprobe runs this many at a time, so a first scan of a big library is not one file at a time. */
const PROBE_CONCURRENCY = 4;

/**
 * A YouTube video id: exactly 11 base64url characters, and because it encodes 64 bits the
 * last one is one of only 16. Bracketed words in release names ("[Explicit]",
 * "[Remastered]") used to pass for ids; an 11-letter word that happens to fit
 * ("[Soundtracks]") is caught by PLAIN_WORD — real ids are random and essentially never
 * read as one capitalised, lower-case or upper-case word.
 */
const VIDEO_ID = "[A-Za-z0-9_-]{10}[AEIMQUYcgkosw048]";
const VIDEO_ID_IN_NAME = new RegExp(`\\[(${VIDEO_ID})\\]\\s*$`);
const VIDEO_ID_IN_URL = new RegExp(`(?:[?&]v=|youtu\\.be/|/shorts/)(${VIDEO_ID})(?![A-Za-z0-9_-])`);
const VIDEO_ID_EXACT = new RegExp(`^${VIDEO_ID}$`);
const PLAIN_WORD = /^(?:[A-Z]?[a-z]+|[A-Z]+)$/;

/** A plausible YouTube id from a filename or an older scan (tags carry a URL instead). */
function isVideoId(id: string | null | undefined): id is string {
  return !!id && VIDEO_ID_EXACT.test(id) && !PLAIN_WORD.test(id);
}

/** Album art that sits next to the music, best name first. */
const FOLDER_ART_NAMES = ["cover", "folder", "front", "album", "albumart"];
const FOLDER_ART = /^(cover|folder|front|album|albumart)\.(jpe?g|png)$/i;
/** Lidarr puts multi-disc releases in "CD 01/", "Disc 2/" … with the cover one level up. */
const DISC_FOLDER = /^(cd|disc|disk)\s*\d+$/i;

export interface LocalProbe {
  /** false when ffprobe could not read the file (or is not installed) */
  ok: boolean;
  durationMs: number;
  title: string | null;
  artist: string | null;
  album: string | null;
  albumArtist: string | null;
  trackNumber: number | null;
  discNumber: number | null;
  /** From the `comment` / `purl` tag yt-dlp's --embed-metadata writes (`…watch?v=<id>`). */
  videoId: string | null;
  /** An embedded cover (ID3 APIC, MP4 covr, FLAC picture), which ffmpeg exposes as a video stream. */
  picture: { index: number; codec: string } | null;
}

interface FfprobeStream {
  index: number;
  codec_type?: string;
  codec_name?: string;
  duration?: string;
  disposition?: { attached_pic?: number };
  tags?: Record<string, string>;
}

let ffprobeWarned = false;

/** "9", "09", "9/12", "1/1" -> 9 / 1. Anything else (vinyl "A1", empty, 0) -> null. */
export function parseTagNumber(raw: string | null | undefined): number | null {
  const match = raw?.match(/^\s*(\d{1,4})\s*(?:\/\s*\d*\s*)?$/);
  if (!match) return null;
  const n = Number(match[1]);
  return n > 0 ? n : null;
}

/** Read duration/tags with ffprobe. Never throws: falls back to empty metadata. */
export async function probeLocal(filePath: string): Promise<LocalProbe> {
  const empty: LocalProbe = {
    ok: false,
    durationMs: 0,
    title: null,
    artist: null,
    album: null,
    albumArtist: null,
    trackNumber: null,
    discNumber: null,
    videoId: null,
    picture: null,
  };
  if (!existsSync(filePath)) return empty;
  try {
    const proc = Bun.spawn({
      cmd: [FFPROBE, "-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", filePath],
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
      streams?: FfprobeStream[];
    };
    const streams = parsed.streams ?? [];
    const audio = streams.find((s) => s.codec_type === "audio");
    const cover = streams.find((s) => s.codec_type === "video" && s.disposition?.attached_pic === 1);
    // MP3/FLAC/M4A keep their tags on the container, OGG/OPUS on the audio stream: read both
    const tagSets = [parsed.format?.tags ?? {}, audio?.tags ?? {}];
    const pick = (...keys: string[]): string | null => {
      for (const key of keys) {
        for (const tags of tagSets) {
          for (const [k, v] of Object.entries(tags)) {
            if (k.toLowerCase() === key && typeof v === "string" && v.trim()) return v.trim();
          }
        }
      }
      return null;
    };
    const urlTag = [pick("purl"), pick("comment")].find((v) => v && VIDEO_ID_IN_URL.test(v));
    const seconds = Number(parsed.format?.duration ?? audio?.duration ?? 0);
    return {
      ok: true,
      durationMs: Math.round(seconds * 1000) || 0,
      title: pick("title"),
      artist: pick("artist", "album_artist", "albumartist", "album artist"),
      album: pick("album"),
      albumArtist: pick("album_artist", "albumartist", "album artist"),
      trackNumber: parseTagNumber(pick("track", "tracknumber")),
      discNumber: parseTagNumber(pick("disc", "discnumber", "disk")),
      videoId: urlTag?.match(VIDEO_ID_IN_URL)?.[1] ?? null,
      picture: cover ? { index: cover.index, codec: cover.codec_name ?? "" } : null,
    };
  } catch (err) {
    if (!ffprobeWarned) {
      ffprobeWarned = true;
      log("library", "ffprobe unavailable, using filename metadata:", (err as Error).message);
    }
    return empty;
  }
}

/**
 * Filename -> parts, for files without tags. Understands our own `Artist - Title [videoId].m4a`,
 * Lidarr's standard `Artist - Album - 01 - Title.flac`, and the `01 - Title` / `02 -Title`
 * names releases ship with when Lidarr's renaming is off.
 */
export function parseFileName(fileName: string): {
  artist: string;
  title: string;
  videoId: string | null;
  album: string | null;
  trackNumber: number | null;
} {
  const stem = fileName.replace(/\.[^.]+$/, "");
  const videoMatch = stem.match(VIDEO_ID_IN_NAME);
  const videoId = isVideoId(videoMatch?.[1]) ? (videoMatch?.[1] as string) : null;
  let rest = videoId && videoMatch ? stem.slice(0, videoMatch.index).trim() : stem;

  const lidarr = rest.match(/^(.+?) - (.+) - (\d{1,3}) - (.+)$/);
  if (lidarr) {
    const [, artist = "", album = "", track = "", title = ""] = lidarr;
    return { artist: artist.trim(), title: title.trim(), videoId, album: album.trim(), trackNumber: parseTagNumber(track) };
  }

  let trackNumber: number | null = null;
  const numbered = rest.match(/^(\d{1,3})(?:\s*-\s*|\.\s+)(?=\S)/);
  if (numbered) {
    trackNumber = parseTagNumber(numbered[1]);
    rest = rest.slice(numbered[0].length);
  }
  const split = splitTitle(rest, null);
  return { artist: split.artist, title: split.title, videoId, album: null, trackNumber };
}

// ---------------------------------------------------------------- walking

interface ScanFile {
  path: string;
  /** under a MOUSA_LIBRARY_DIRS root rather than MUSIC_DIR */
  readOnly: boolean;
}

interface RootWalk {
  /** false when the root itself cannot be listed: unmounted, gone, no permission */
  ok: boolean;
  audio: string[];
  /** sub-folders that failed to list; rows below them are left alone this scan */
  unreadable: string[];
}

/** Every playable file under `root`, skipping dot-folders and other roots nested inside it. */
function walkRoot(root: string, nestedRoots: string[], unsupported: Map<string, number>): RootWalk {
  const result: RootWalk = { ok: true, audio: [], unreadable: [] };
  const visited = new Set<string>();

  const visit = (dir: string, isRoot: boolean): void => {
    let entries: Dirent[];
    try {
      const st = statSync(dir);
      const key = `${st.dev}:${st.ino}`;
      if (visited.has(key)) return; // a symlink loop, or one folder linked in twice
      visited.add(key);
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      if (isRoot) result.ok = false;
      else result.unreadable.push(dir);
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue; // .incoming and friends
      const full = join(dir, entry.name);
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (!isDir && !isFile) {
        // symlinks, and filesystems that do not report entry types, need a stat
        try {
          const st = statSync(full);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch {
          continue;
        }
      }
      if (isDir) {
        if (!nestedRoots.includes(resolve(full))) visit(full, false);
      } else if (isFile) {
        const ext = extname(entry.name).toLowerCase();
        if (AUDIO_EXTENSIONS.has(ext)) result.audio.push(full);
        else if (UNPLAYABLE_EXTENSIONS.has(ext)) unsupported.set(ext, (unsupported.get(ext) ?? 0) + 1);
      }
    }
  };

  visit(root, true);
  return result;
}

// ---------------------------------------------------------------- scan state

export interface ScanReport {
  added: number;
  updated: number;
  /** Tracks whose file disappeared this scan. Rows are kept (flagged `missing`), never deleted. */
  removed: number;
  files: number;
  /** Vanished tracks matched to a file under a new name (moved, renamed, mp3 -> flac upgrade). */
  relinked: number;
  /** Missing tracks whose file is back. */
  restored: number;
  /** Tracks flagged missing after this scan, in total. */
  missing: number;
  /** Roots left untouched this scan because they were unreadable or held no audio. */
  skippedRoots: string[];
  /** Files skipped because browsers cannot play them, by extension. */
  unsupported: Record<string, number>;
}

export interface ScanState {
  scanning: boolean;
  /** A rescan was asked for while this one ran; it starts as soon as this one ends. */
  queued: boolean;
  /** Files processed so far / total, so a client can tell a partial library from a final one. */
  done: number;
  total: number;
  lastReport: ScanReport | null;
  startedAt: number | null;
}

function emptyReport(): ScanReport {
  return { added: 0, updated: 0, removed: 0, files: 0, relinked: 0, restored: 0, missing: 0, skippedRoots: [], unsupported: {} };
}

let scanState: Omit<ScanState, "queued"> = { scanning: false, done: 0, total: 0, lastReport: null, startedAt: null };
let activeScan: Promise<ScanReport> | null = null;
let queuedScan: Promise<ScanReport> | null = null;

/** Lets /api/health tell clients whether the library they just read is complete. */
export function currentScanState(): ScanState {
  return { ...scanState, queued: queuedScan !== null };
}

/**
 * Reconcile the DB with the music folders.
 *
 * Only one scan runs at a time. A request that arrives while one is running is not
 * dropped — the running scan may already have walked past the folder that just changed
 * (a Lidarr import, a finished download) — so exactly one re-run is queued behind it,
 * shared by every request that comes in meanwhile, and they all get its report.
 */
export function scanLibrary(): Promise<ScanReport> {
  if (!activeScan) {
    activeScan = runScan().finally(() => {
      activeScan = null;
    });
    return activeScan;
  }
  if (!queuedScan) {
    queuedScan = activeScan.then(() => {
      queuedScan = null;
      return scanLibrary();
    });
  }
  return queuedScan;
}

async function runScan(): Promise<ScanReport> {
  scanState = { scanning: true, done: 0, total: 0, lastReport: scanState.lastReport, startedAt: Date.now() };
  let report = emptyReport();
  try {
    report = await reconcileLibrary();
  } catch (err) {
    // never leave the flag stuck on, or clients would treat the library as forever
    // partial and the next manual rescan would wait forever
    log("library", "scan failed:", (err as Error).message);
  } finally {
    scanState = { scanning: false, done: scanState.total, total: scanState.total, lastReport: report, startedAt: null };
  }
  return report;
}

// ---------------------------------------------------------------- reconciliation

/** Everything a file's tags (or, failing that, its name) say about it. */
interface TrackMeta {
  title: string;
  artist: string;
  album: string | null;
  albumArtist: string | null;
  trackNumber: number | null;
  discNumber: number | null;
  durationMs: number;
  videoId: string | null;
}

/** Case- and spacing-insensitive form of a tag, for matching one file against another. */
function norm(value: string | null | undefined): string {
  return (value ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

function artistKeys(albumArtist: string | null, artist: string | null): string[] {
  return [...new Set([norm(albumArtist), norm(artist)].filter(Boolean))];
}

function positionKey(artist: string, album: string | null, disc: number | null, track: number | null): string | null {
  if (!artist || !norm(album) || !track) return null;
  return `${artist}\u0000${norm(album)}\u0000${disc ?? 1}\u0000${track}`;
}

function titleKey(artist: string | null, title: string | null): string | null {
  return norm(artist) && norm(title) ? `${norm(artist)}\u0000${norm(title)}` : null;
}

/**
 * Rows whose file vanished, indexed by what a moved or upgraded copy of the same
 * recording would share: the YouTube id, the album slot (artist + album + disc + track),
 * or artist + title at the same length (±2 s).
 */
class RelinkPool {
  private readonly claimed = new Set<number>();
  private readonly byVideo = new Map<string, TrackRow>();
  private readonly byPosition = new Map<string, TrackRow[]>();
  private readonly byTitle = new Map<string, TrackRow[]>();

  constructor(rows: TrackRow[]) {
    const add = (map: Map<string, TrackRow[]>, key: string | null, row: TrackRow) => {
      if (key) map.set(key, [...(map.get(key) ?? []), row]);
    };
    for (const row of rows) {
      if (row.video_id) this.byVideo.set(row.video_id, row);
      for (const artist of artistKeys(row.album_artist, row.artist)) {
        add(this.byPosition, positionKey(artist, row.album, row.disc_number, row.track_number), row);
      }
      add(this.byTitle, titleKey(row.artist, row.title), row);
    }
  }

  isClaimed(id: number): boolean {
    return this.claimed.has(id);
  }

  /** The vanished row this new file replaces, if any — each row can be claimed once. */
  claim(meta: TrackMeta): TrackRow | null {
    const free = (row: TrackRow | undefined): row is TrackRow => !!row && !this.claimed.has(row.id);
    let match: TrackRow | undefined;
    if (meta.videoId) match = [this.byVideo.get(meta.videoId)].find(free);
    for (const artist of artistKeys(meta.albumArtist, meta.artist)) {
      if (match) break;
      const key = positionKey(artist, meta.album, meta.discNumber, meta.trackNumber);
      if (key) match = this.byPosition.get(key)?.find(free);
    }
    const key = titleKey(meta.artist, meta.title);
    if (!match && key && meta.durationMs > 0) {
      match = (this.byTitle.get(key) ?? [])
        .filter((row) => free(row) && row.duration_ms > 0 && Math.abs(row.duration_ms - meta.durationMs) <= 2000)
        .sort((a, b) => Math.abs(a.duration_ms - meta.durationMs) - Math.abs(b.duration_ms - meta.durationMs))[0];
    }
    if (!match) return null;
    this.claimed.add(match.id);
    return match;
  }
}

interface ScanContext {
  pool: RelinkPool;
  /** folder -> its cover.jpg (or null), looked up once per scan */
  folderArt: Map<string, string | null>;
  /** album -> extracted embedded cover, so one album is extracted once and shares one file */
  albumArt: Map<string, Promise<string | null>>;
  added: number;
  updated: number;
  relinked: number;
  restored: number;
}

/** The actual reconciliation: probe new files, refresh changed ones, flag vanished ones. */
async function reconcileLibrary(): Promise<ScanReport> {
  const roots = [
    { dir: MUSIC_DIR, readOnly: false },
    ...LIBRARY_DIRS.map((dir) => ({ dir, readOnly: true })),
  ];
  const rows = db.query("SELECT * FROM tracks").all() as TrackRow[];
  const unsupported = new Map<string, number>();
  const files: ScanFile[] = [];
  const skippedRoots: string[] = [];
  const unreadable: string[] = [];

  for (const root of roots) {
    const nested = roots
      .filter((other) => other !== root && isInsideDir(other.dir, root.dir))
      .map((other) => resolve(other.dir));
    const walked = walkRoot(root.dir, nested, unsupported);
    if (!walked.ok || walked.audio.length === 0) {
      // An unmounted drive (or a FUSE mount that lost its branches) looks exactly like
      // "every file was deleted", so a root that yields nothing is left alone entirely.
      skippedRoots.push(root.dir);
      const hasRows = rows.some((row) => isInsideDir(row.file_path, root.dir));
      if (root.readOnly || hasRows) {
        log("library", `WARNING: ${walked.ok ? "no audio files in" : "cannot read"} ${root.dir} — skipped, its tracks are left as they were`);
      }
      continue;
    }
    unreadable.push(...walked.unreadable);
    for (const path of walked.audio) files.push({ path, readOnly: root.readOnly });
  }
  for (const dir of unreadable) log("library", `WARNING: cannot read ${dir} — its tracks are left as they were`);
  scanState.total = files.length;

  // rows whose file is not where we left it: candidates for re-linking, flagged missing
  // at the end if no new file claims them
  const seen = new Set(files.map((f) => f.path));
  const shielded = [...skippedRoots, ...unreadable];
  const gone: TrackRow[] = [];
  let restored = 0;
  for (const row of rows) {
    if (seen.has(row.file_path) || shielded.some((dir) => isInsideDir(row.file_path, dir))) continue;
    if (existsSync(row.file_path)) {
      // outside every scanned folder, but still there and still playable
      if (row.missing) {
        db.query("UPDATE tracks SET missing = 0 WHERE id = ?").run(row.id);
        restored++;
      }
      continue;
    }
    gone.push(row);
  }

  const ctx: ScanContext = {
    pool: new RelinkPool(gone),
    folderArt: new Map(),
    albumArt: new Map(),
    added: 0,
    updated: 0,
    relinked: 0,
    restored,
  };
  await eachLimit(files, PROBE_CONCURRENCY, async (file) => {
    try {
      await reconcileFile(file, ctx);
    } catch (err) {
      log("library", `skipped ${file.path}:`, (err as Error).message);
    } finally {
      scanState.done++;
    }
  });

  let removed = 0;
  const flag = db.query("UPDATE tracks SET missing = 1 WHERE id = ?");
  tx(() => {
    for (const row of gone) {
      if (row.missing || ctx.pool.isClaimed(row.id)) continue;
      flag.run(row.id);
      removed++;
    }
  });
  shareAlbumArt();

  const missing = (db.query("SELECT COUNT(*) AS n FROM tracks WHERE missing = 1").get() as { n: number }).n;
  const { added, updated, relinked } = ctx;
  if (unsupported.size) {
    const counts = [...unsupported].map(([ext, n]) => `${ext} ${n}`).join(", ");
    const total = [...unsupported.values()].reduce((a, b) => a + b, 0);
    log("library", `skipped ${total} file(s) browsers cannot play (mousa does not transcode): ${counts}`);
  }
  if (added || updated || removed || relinked || ctx.restored) {
    log(
      "library",
      `scan: +${added} ~${updated} -${removed} (${relinked} re-linked, ${ctx.restored} back, ${missing} missing; ${files.length} files)`,
    );
  }
  return {
    added,
    updated,
    removed,
    files: files.length,
    relinked,
    restored: ctx.restored,
    missing,
    skippedRoots,
    unsupported: Object.fromEntries(unsupported),
  };
}

/** Run `fn` over `items` with at most `limit` in flight. */
async function eachLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++] as T);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

function describe(file: ScanFile, probe: LocalProbe): TrackMeta {
  const fallback = parseFileName(basename(file.path));
  return {
    title: probe.title ?? fallback.title,
    artist: probe.artist ?? fallback.artist,
    album: probe.album ?? fallback.album,
    albumArtist: probe.albumArtist,
    trackNumber: probe.trackNumber ?? fallback.trackNumber,
    discNumber: probe.discNumber,
    durationMs: probe.durationMs,
    // only mousa's own folder names files after YouTube ids
    videoId: file.readOnly ? null : (probe.videoId ?? fallback.videoId),
  };
}

/** `videoId` unless another row already holds it (the column is unique). */
function freeVideoId(videoId: string | null, selfId: number | null): string | null {
  if (!videoId) return null;
  const holder = db.query("SELECT id FROM tracks WHERE video_id = ?").get(videoId) as { id: number } | null;
  return !holder || holder.id === selfId ? videoId : null;
}

function mimeFor(path: string): string {
  return MIME_BY_EXT[extname(path).toLowerCase()] ?? "audio/mpeg";
}

/** ffprobe failed: store no mtime, so the next scan tries again. */
function mtimeIfProbed(probe: LocalProbe, stat: Stats): number | null {
  return probe.ok ? Math.trunc(stat.mtimeMs) : null;
}

async function reconcileFile(file: ScanFile, ctx: ScanContext): Promise<void> {
  let stat: Stats;
  try {
    stat = statSync(file.path);
  } catch {
    return; // vanished mid-scan
  }
  // read fresh rather than from the snapshot: a download may have landed meanwhile
  const existing = db.query("SELECT * FROM tracks WHERE file_path = ?").get(file.path) as TrackRow | null;
  if (existing) return refreshTrack(existing, file, stat, ctx);

  const probe = await probeLocal(file.path);
  const meta = describe(file, probe);
  const cover = await resolveArt(file, meta.videoId, meta, probe, ctx);
  const fileName = basename(file.path);
  const mtime = mtimeIfProbed(probe, stat);

  const previous = ctx.pool.claim(meta);
  if (previous) {
    // same recording under a new name: move the existing row (and so every playlist,
    // queue and history entry that points at it) over to the new file
    const keepCurated = previous.source !== "local" && !file.readOnly;
    // a download keeps its YouTube id wherever it moved; a local file's id is re-derived
    const videoId =
      previous.source !== "local"
        ? previous.video_id
        : (freeVideoId(meta.videoId, previous.id) ?? (!file.readOnly && isVideoId(previous.video_id) ? previous.video_id : null));
    db.query(
      `UPDATE tracks SET file_path = ?, file_name = ?, file_size = ?, file_mtime = ?, mime = ?, title = ?, raw_title = ?,
              artist = ?, album = ?, album_artist = ?, track_number = ?, disc_number = ?, duration_ms = ?,
              video_id = ?, thumbnail_url = ?, cover_path = ?, source = ?, missing = 0
        WHERE id = ?`,
    ).run(
      file.path,
      fileName,
      stat.size,
      mtime,
      mimeFor(file.path),
      keepCurated ? previous.title : meta.title,
      keepCurated ? previous.raw_title : meta.title,
      keepCurated ? previous.artist : meta.artist,
      keepCurated ? previous.album : meta.album,
      meta.albumArtist ?? previous.album_artist,
      meta.trackNumber ?? previous.track_number,
      meta.discNumber ?? previous.disc_number,
      meta.durationMs || previous.duration_ms,
      videoId,
      previous.source !== "local" ? previous.thumbnail_url : videoId ? thumbFor(videoId) : null,
      cover ?? (previous.cover_path && existsSync(previous.cover_path) ? previous.cover_path : null),
      keepCurated ? previous.source : "local",
      previous.id,
    );
    ctx.relinked++;
    log("library", `re-linked track ${previous.id}: ${previous.file_path} -> ${file.path}`);
    return;
  }

  // a second file of a video already in the library keeps its row, just without the id
  const videoId = freeVideoId(meta.videoId, null);
  db.query(
    `INSERT INTO tracks
       (video_id, title, raw_title, artist, album, album_artist, track_number, disc_number, duration_ms,
        file_path, file_name, file_size, file_mtime, mime, thumbnail_url, cover_path, channel, source, added_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'local', ?)`,
  ).run(
    videoId,
    meta.title,
    meta.title,
    meta.artist,
    meta.album,
    meta.albumArtist,
    meta.trackNumber,
    meta.discNumber,
    meta.durationMs,
    file.path,
    fileName,
    stat.size,
    mtime,
    mimeFor(file.path),
    videoId ? thumbFor(videoId) : null,
    cover,
    Date.now(),
  );
  ctx.added++;
}

/** A file we already know: re-read its tags only when its size or mtime moved. */
async function refreshTrack(row: TrackRow, file: ScanFile, stat: Stats, ctx: ScanContext): Promise<void> {
  const changed = row.file_size !== stat.size || row.file_mtime !== Math.trunc(stat.mtimeMs);
  const coverGone = row.cover_path !== null && !existsSync(row.cover_path);
  if (row.missing) ctx.restored++;

  if (!changed && !coverGone) {
    // the cheap path, no ffprobe: clear the flag, and pick up a cover.jpg added since
    const folder = row.cover_path ? null : folderArtFor(file.path, ctx);
    if (row.missing || folder) {
      db.query("UPDATE tracks SET missing = 0, cover_path = COALESCE(cover_path, ?) WHERE id = ?").run(folder, row.id);
    }
    if (folder) ctx.updated++;
    return;
  }

  const probe = await probeLocal(file.path);
  const mtime = mtimeIfProbed(probe, stat);

  if (row.source !== "local") {
    // mousa's own download: its title/artist came from YouTube (or a Spotify match) and
    // beat the raw tags yt-dlp embedded, so only fill gaps
    const fallback = parseFileName(row.file_name);
    const cover = coverGone ? await resolveArt(file, row.video_id, describe(file, probe), probe, ctx) : row.cover_path;
    db.query(
      `UPDATE tracks SET title = ?, artist = ?, album = ?, album_artist = COALESCE(album_artist, ?),
              track_number = COALESCE(track_number, ?), disc_number = COALESCE(disc_number, ?), duration_ms = ?,
              file_size = ?, file_mtime = ?, cover_path = ?, missing = 0,
              thumbnail_url = COALESCE(thumbnail_url, ?)
        WHERE id = ?`,
    ).run(
      row.title || probe.title || fallback.title,
      row.artist || probe.artist || fallback.artist,
      row.album ?? probe.album,
      probe.albumArtist,
      probe.trackNumber,
      probe.discNumber,
      probe.durationMs || row.duration_ms,
      stat.size,
      mtime,
      cover,
      row.video_id ? thumbFor(row.video_id) : null,
      row.id,
    );
    ctx.updated++;
    return;
  }

  const meta = describe(file, probe);
  // ids from older scans may be bracket words, or come from a read-only library
  const kept = !file.readOnly && isVideoId(row.video_id) ? row.video_id : null;
  const videoId = freeVideoId(meta.videoId, row.id) ?? freeVideoId(kept, row.id);
  const cover = await resolveArt(file, videoId, meta, probe, ctx);
  db.query(
    `UPDATE tracks SET title = ?, raw_title = ?, artist = ?, album = ?, album_artist = ?, track_number = ?,
            disc_number = ?, duration_ms = ?, file_size = ?, file_mtime = ?, mime = ?, video_id = ?,
            thumbnail_url = ?, cover_path = ?, missing = 0
      WHERE id = ?`,
  ).run(
    meta.title,
    meta.title,
    meta.artist,
    meta.album,
    meta.albumArtist,
    meta.trackNumber,
    meta.discNumber,
    meta.durationMs || row.duration_ms,
    stat.size,
    mtime,
    mimeFor(file.path),
    videoId,
    videoId ? thumbFor(videoId) : null,
    cover,
    row.id,
  );
  ctx.updated++;
}

// ---------------------------------------------------------------- cover art

/**
 * Cover for a file: our cached YouTube thumbnail, else a cover.jpg/folder.jpg next to it,
 * else the picture embedded in it (extracted once per album into COVERS_DIR). The music
 * folders themselves are only ever read.
 */
async function resolveArt(
  file: ScanFile,
  videoId: string | null,
  meta: TrackMeta,
  probe: LocalProbe,
  ctx: ScanContext,
): Promise<string | null> {
  if (videoId) {
    const thumb = join(COVERS_DIR, `${videoId}.jpg`);
    if (existsSync(thumb)) return thumb;
  }
  const folder = folderArtFor(file.path, ctx);
  if (folder) return folder;
  if (!probe.picture) return null;

  const albumKey = meta.album ? `${dirname(file.path)}\u0000${norm(meta.albumArtist ?? meta.artist)}\u0000${norm(meta.album)}` : null;
  const shared = albumKey ? ctx.albumArt.get(albumKey) : undefined;
  if (shared) {
    const art = await shared;
    if (art) return art;
  }
  const job = extractEmbeddedArt(file.path, probe.picture);
  if (albumKey && !shared) ctx.albumArt.set(albumKey, job);
  return job;
}

/** cover/folder/front/album/albumart .jpg/.jpeg/.png beside the file (or beside its "CD 01/"). */
function folderArtFor(filePath: string, ctx: ScanContext): string | null {
  const dir = dirname(filePath);
  // MUSIC_DIR's top level is a flat pile of downloads, not one album
  if (resolve(dir) === resolve(MUSIC_DIR)) return null;
  return folderArt(dir, ctx.folderArt);
}

function folderArt(dir: string, cache: Map<string, string | null>): string | null {
  const cached = cache.get(dir);
  if (cached !== undefined) return cached;
  let found: string | null = null;
  let rank = Infinity;
  try {
    for (const name of readdirSync(dir)) {
      const match = name.match(FOLDER_ART);
      if (!match) continue;
      const r = FOLDER_ART_NAMES.indexOf((match[1] as string).toLowerCase());
      if (r < rank) {
        rank = r;
        found = join(dir, name);
      }
    }
  } catch {
    /* unreadable: no folder art */
  }
  if (!found && DISC_FOLDER.test(basename(dir))) found = folderArt(dirname(dir), cache);
  cache.set(dir, found);
  return found;
}

/**
 * Copy an embedded picture out of an audio file into COVERS_DIR. Named by content hash,
 * so every track of an album that embeds the same image shares one file.
 */
async function extractEmbeddedArt(filePath: string, picture: { index: number; codec: string }): Promise<string | null> {
  // JPEG and PNG are copied byte for byte; anything else is converted to PNG
  const copy = picture.codec === "mjpeg" || picture.codec === "png";
  const ext = picture.codec === "mjpeg" ? "jpg" : "png";
  try {
    const proc = Bun.spawn({
      cmd: [
        FFMPEG, "-v", "error", "-nostdin", "-i", filePath, "-map", `0:${picture.index}`, "-frames:v", "1",
        "-c:v", copy ? "copy" : "png", "-f", "image2pipe", "-",
      ],
      stdout: "pipe",
      stderr: "ignore",
    });
    const [bytes, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), proc.exited]);
    if (code !== 0 || bytes.byteLength === 0) return null;
    const hash = new Bun.CryptoHasher("sha1").update(bytes).digest("hex").slice(0, 24);
    const dest = join(COVERS_DIR, `art-${hash}.${ext}`);
    if (!existsSync(dest)) {
      const tmp = `${dest}.${process.pid}.tmp`;
      writeFileSync(tmp, new Uint8Array(bytes));
      renameSync(tmp, dest);
    }
    return dest;
  } catch (err) {
    log("library", `could not extract cover art from ${filePath}:`, (err as Error).message);
    return null;
  }
}

/**
 * Tracks of an album that embed no picture borrow the one an album-mate has, so an
 * album shows one cover throughout. Done in one pass over the library, not per row.
 */
function shareAlbumArt(): void {
  const rows = db
    .query(
      `SELECT id, album, COALESCE(album_artist, artist) AS who, cover_path FROM tracks
        WHERE source = 'local' AND album IS NOT NULL AND missing = 0`,
    )
    .all() as { id: number; album: string; who: string; cover_path: string | null }[];
  const art = new Map<string, string>();
  const key = (r: { album: string; who: string }) => `${norm(r.who)}\u0000${norm(r.album)}`;
  for (const r of rows) if (r.cover_path && !art.has(key(r))) art.set(key(r), r.cover_path);
  const update = db.query("UPDATE tracks SET cover_path = ? WHERE id = ?");
  tx(() => {
    for (const r of rows) {
      const cover = r.cover_path ? undefined : art.get(key(r));
      if (cover) update.run(cover, r.id);
    }
  });
}

// ---------------------------------------------------------------- track CRUD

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

function mtimeOf(path: string): number | null {
  try {
    return Math.trunc(statSync(path).mtimeMs);
  } catch {
    return null;
  }
}

/** Insert (or return the existing row for) a downloaded track. */
export function upsertTrack(input: InsertTrackInput): ExportTrack {
  const existing = input.videoId
    ? (db.query("SELECT * FROM tracks WHERE video_id = ?").get(input.videoId) as TrackRow | null)
    : null;
  if (existing) {
    if (existing.file_path === input.filePath && existing.source === "local") {
      // a scan picked the file up between yt-dlp's rename and this call: the
      // downloader's title/artist (YouTube or a Spotify match) beat the raw tags
      db.query(
        `UPDATE tracks SET title = ?, raw_title = ?, artist = ?, album = COALESCE(?, album), channel = ?,
                thumbnail_url = COALESCE(?, thumbnail_url), cover_path = COALESCE(?, cover_path), source = ?, missing = 0
          WHERE id = ?`,
      ).run(input.title, input.rawTitle, input.artist, input.album, input.channel, input.thumbnailUrl, input.coverPath, input.source ?? "youtube", existing.id);
      return getTrack(existing.id) as ExportTrack;
    }
    // re-downloaded after its file went missing (or was deleted by hand): point the same
    // row (and so every playlist holding it) at the new file instead of keeping a dead one
    const moved = existing.file_path !== input.filePath;
    const taken = moved && !!db.query("SELECT 1 FROM tracks WHERE file_path = ?").get(input.filePath);
    if (!moved || ((existing.missing || !existsSync(existing.file_path)) && !taken)) {
      db.query(
        `UPDATE tracks SET file_path = ?, file_name = ?, file_size = ?, file_mtime = ?, mime = ?,
                cover_path = COALESCE(?, cover_path), missing = 0
          WHERE id = ?`,
      ).run(input.filePath, input.fileName, input.fileSize, mtimeOf(input.filePath), input.mime, input.coverPath, existing.id);
    }
    return getTrack(existing.id) as ExportTrack;
  }

  const byPath = db.query("SELECT * FROM tracks WHERE file_path = ?").get(input.filePath) as TrackRow | null;
  if (byPath) {
    if (byPath.missing) db.query("UPDATE tracks SET missing = 0 WHERE id = ?").run(byPath.id);
    return getTrack(byPath.id) as ExportTrack;
  }

  db.query(
    `INSERT INTO tracks
       (video_id, title, raw_title, artist, album, duration_ms, file_path, file_name, file_size, file_mtime,
        mime, thumbnail_url, cover_path, channel, source, added_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
    mtimeOf(input.filePath),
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

// ---------------------------------------------------------------- whose library

/**
 * SQL: the track `alias` is in the library of the account bound to its one `?`. A song a scan
 * found (source 'local': Lidarr, files dropped in the music folder) is everyone's; a downloaded
 * one belongs to the accounts in library_tracks — or, with nobody there, to everyone.
 */
export function inLibraryOf(alias: string): string {
  return `(${alias}.source = 'local'
    OR EXISTS (SELECT 1 FROM library_tracks lt WHERE lt.track_id = ${alias}.id AND lt.user_id = ?)
    OR NOT EXISTS (SELECT 1 FROM library_tracks lt WHERE lt.track_id = ${alias}.id))`;
}

/** Put songs in an account's library: it downloaded them, imported them or added them to a playlist. */
export function addToLibrary(userId: string | null | undefined, trackIds: number[]): void {
  if (!userId || trackIds.length === 0) return;
  const insert = db.query(
    "INSERT OR IGNORE INTO library_tracks (user_id, track_id, added_at) SELECT ?, id, ? FROM tracks WHERE id = ?",
  );
  const now = Date.now();
  tx(() => {
    for (const id of trackIds) insert.run(userId, now, id);
  });
}

/** Is this track in the account's library? */
export function inLibrary(userId: string, trackId: number): boolean {
  return !!db.query(`SELECT 1 AS x FROM tracks t WHERE t.id = ? AND ${inLibraryOf("t")}`).get(trackId, userId);
}

export function getTrack(id: number): ExportTrack | null {
  const row = db.query("SELECT * FROM tracks WHERE id = ?").get(id) as TrackRow | null;
  return row ? toTrack(row) : null;
}

/**
 * The library copy of a video — ignoring one whose file is gone (flagged missing, or
 * deleted since the last scan), so the downloader fetches it again and upsertTrack
 * points the same row at the new file.
 */
export function getTrackByVideoId(videoId: string): ExportTrack | null {
  const row = db.query("SELECT * FROM tracks WHERE video_id = ? AND missing = 0").get(videoId) as TrackRow | null;
  return row && existsSync(row.file_path) ? toTrack(row) : null;
}

/** SQLite caps bound parameters per statement (999 on older builds), so big lists go in chunks. */
const IN_CHUNK = 900;

/** Tracks in the order asked for (missing ones included: playlists and queues still show them). */
export function getTracksByIds(ids: number[]): ExportTrack[] {
  if (ids.length === 0) return [];
  const unique = [...new Set(ids)];
  const byId = new Map<number, ExportTrack>();
  for (let i = 0; i < unique.length; i += IN_CHUNK) {
    const chunk = unique.slice(i, i + IN_CHUNK);
    const placeholders = chunk.map(() => "?").join(",");
    const rows = db.query(`SELECT * FROM tracks WHERE id IN (${placeholders})`).all(...chunk) as TrackRow[];
    for (const row of rows) byId.set(row.id, toTrack(row));
  }
  return ids.map((id) => byId.get(id)).filter((t): t is ExportTrack => !!t);
}

export type TrackSort = "added" | "title" | "artist" | "album" | "plays" | "duration";
export const TRACK_SORTS: readonly TrackSort[] = ["added", "title", "artist", "album", "plays", "duration"];

export interface ListTracksOptions {
  /** Only this account's library (inLibraryOf); left out, every track. */
  userId?: string;
  q?: string;
  sort?: TrackSort;
  order?: "asc" | "desc";
  limit?: number;
  offset?: number;
}

/** A whole number from user input, or the default — NaN or 1.5 must never reach SQLite. */
function wholeNumber(value: number | undefined, fallback: number, min: number, max: number): number {
  const n = value === undefined || !Number.isFinite(value) ? fallback : Math.trunc(value);
  return Math.min(max, Math.max(min, n));
}

/** Inside one album: disc (untagged = 1), then track number (untagged last), then title. */
const IN_ALBUM_ORDER = "COALESCE(disc_number, 1), COALESCE(track_number, 1000000), title COLLATE NOCASE, id";

type SearchRow = Pick<TrackRow, "id" | "title" | "artist" | "album" | "album_artist">;

/** Each track's words as the search compares them, with the text they came from (a retagged song is folded again). */
const searchable = new Map<number, { text: string; folded: string }>();

function rowMatches(row: SearchRow, words: readonly string[]): boolean {
  const text = `${row.title}\n${row.artist ?? ""}\n${row.album ?? ""}\n${row.album_artist ?? ""}`;
  let entry = searchable.get(row.id);
  if (entry?.text !== text) {
    entry = { text, folded: foldAccents(text) };
    searchable.set(row.id, entry);
  }
  return words.every((word) => entry.folded.includes(word));
}

/** `q`: every word of it somewhere in the title, artist, album or album artist, ignoring case and accents. */
export function listTracks(options: ListTracksOptions = {}): { tracks: ExportTrack[]; total: number } {
  // a missing file stays in playlists, but is not part of the browsable library
  const where: string[] = ["missing = 0"];
  const params: (string | number)[] = [];
  if (options.userId !== undefined) {
    where.push(inLibraryOf("tracks"));
    params.push(options.userId);
  }
  // With an account, play counts (and the "plays" sort) are that account's own: the column on
  // `tracks` counts everyone's plays on this server, which is nobody's business but theirs.
  const playsJoin = options.userId !== undefined ? "LEFT JOIN user_track_plays utp ON utp.track_id = tracks.id AND utp.user_id = ?" : "";
  const joinParams: string[] = options.userId !== undefined ? [options.userId] : [];
  const playsColumn = options.userId !== undefined ? "COALESCE(utp.play_count, 0)" : "play_count";
  const lastPlayedColumn = options.userId !== undefined ? "utp.last_played_at" : "last_played_at";
  const words = foldAccents(options.q ?? "").split(/\s+/).filter(Boolean);
  if (words.length > 0) {
    // SQLite's LIKE knows upper and lower case for ASCII only, and no accents at all
    const candidates = db
      .query(`SELECT id, title, artist, album, album_artist FROM tracks WHERE ${where.join(" AND ")}`)
      .all(...params) as SearchRow[];
    where.push("id IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(candidates.filter((row) => rowMatches(row, words)).map((row) => row.id)));
  }
  const clause = `WHERE ${where.join(" AND ")}`;
  const sort = options.sort && TRACK_SORTS.includes(options.sort) ? options.sort : "added";
  const dir = (options.order ?? (sort === "added" ? "desc" : "asc")).toUpperCase() === "ASC" ? "ASC" : "DESC";
  const orderBy: Record<TrackSort, string> = {
    added: `added_at ${dir}, id ${dir}`,
    title: `title COLLATE NOCASE ${dir}, id`,
    artist: `artist COLLATE NOCASE ${dir}, album COLLATE NOCASE, ${IN_ALBUM_ORDER}`,
    // albums by name (same-named albums kept apart by album artist), tracks in disc/track order
    album: `album IS NULL, album COLLATE NOCASE ${dir}, COALESCE(album_artist, artist) COLLATE NOCASE, ${IN_ALBUM_ORDER}`,
    plays: `${playsColumn} ${dir}, tracks.id`,
    duration: `duration_ms ${dir}, id`,
  };
  const limit = wholeNumber(options.limit, 500, 1, 2000);
  const offset = wholeNumber(options.offset, 0, 0, Number.MAX_SAFE_INTEGER);

  const total = (db.query(`SELECT COUNT(*) AS n FROM tracks ${clause}`).get(...params) as { n: number }).n;
  const rows = db
    .query(
      `SELECT tracks.*, ${playsColumn} AS play_count, ${lastPlayedColumn} AS last_played_at
         FROM tracks ${playsJoin} ${clause} ORDER BY ${orderBy[sort]} LIMIT ? OFFSET ?`,
    )
    .all(...joinParams, ...params, limit, offset) as TrackRow[];
  return { tracks: rows.map(toTrack), total };
}

/**
 * Remove a track. A file in a read-only library folder is refused outright: the row is
 * all we could delete, and the next scan would only bring it back under a new id.
 *
 * With `userId`, from that account's library: a downloaded song other accounts have too
 * only leaves this one's library and playlists ("removed"; the file stays), and one that is
 * not in its library is not found.
 */
export function deleteTrack(
  id: number,
  deleteFilesFromDisk: boolean,
  userId?: string,
): "deleted" | "removed" | "not_found" | "read_only" {
  const track = getTrack(id);
  if (!track) return "not_found";
  if (userId !== undefined) {
    if (!inLibrary(userId, id)) return "not_found";
    const local = (db.query("SELECT source FROM tracks WHERE id = ?").get(id) as { source: string }).source === "local";
    const others = db.query("SELECT 1 AS x FROM library_tracks WHERE track_id = ? AND user_id <> ? LIMIT 1").get(id, userId);
    if (!local && others) {
      tx(() => {
        const mine = "SELECT id FROM playlists WHERE user_id = ?";
        db.query(`UPDATE playlists SET updated_at = ? WHERE id IN (SELECT playlist_id FROM playlist_tracks WHERE track_id = ? AND playlist_id IN (${mine}))`).run(Date.now(), id, userId);
        db.query(`DELETE FROM playlist_tracks WHERE track_id = ? AND playlist_id IN (${mine})`).run(id, userId);
        db.query("DELETE FROM library_tracks WHERE track_id = ? AND user_id = ?").run(id, userId);
      });
      return "removed";
    }
  }
  if (track.readOnly) return "read_only";
  tx(() => {
    db.query("DELETE FROM playlist_tracks WHERE track_id = ?").run(id);
    db.query("DELETE FROM play_history WHERE track_id = ?").run(id);
    db.query(
      "UPDATE downloads SET track_id = NULL WHERE track_id = ?",
      ).run(id);
    db.query("DELETE FROM tracks WHERE id = ?").run(id);
  });
  if (deleteFilesFromDisk) removeFiles(track.filePath, disposableCover(track.coverPath));
  return "deleted";
}

/**
 * The cover file to delete along with a track: only one in our own cache that no other
 * track shares — never a cover.jpg next to the music, never an album's shared art.
 */
function disposableCover(coverPath: string | null): string | null {
  if (!coverPath || !isInsideDir(coverPath, COVERS_DIR)) return null;
  const others = db.query("SELECT COUNT(*) AS n FROM tracks WHERE cover_path = ?").get(coverPath) as { n: number };
  return others.n === 0 ? coverPath : null;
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
  // Keep each account's history bounded — its own, so one heavy listener never trims anyone
  // else's away (the Rewind page reads years of it). Checked now and then, not on every play.
  if (Math.random() < 0.01) trimHistory(userId);
}

/** Plays kept per account: years of heavy listening. */
export const HISTORY_PER_ACCOUNT = 200_000;

export function trimHistory(userId: string, keep = HISTORY_PER_ACCOUNT): void {
  const cutoff = db
    .query("SELECT played_at FROM play_history WHERE user_id = ? ORDER BY played_at DESC LIMIT 1 OFFSET ?")
    .get(userId, keep) as { played_at: number } | null;
  if (cutoff) db.query("DELETE FROM play_history WHERE user_id = ? AND played_at <= ?").run(userId, cutoff.played_at);
}

/**
 * The size of one account's library, and its playlist count. Tracks whose file is missing
 * are not counted.
 */
export function stats(userId: string): { tracks: number; playlists: number; bytes: number; totalDurationMs: number } {
  const t = db
    .query(
      `SELECT COUNT(*) AS n, COALESCE(SUM(file_size),0) AS b, COALESCE(SUM(duration_ms),0) AS d FROM tracks t
        WHERE t.missing = 0 AND ${inLibraryOf("t")}`,
    )
    .get(userId) as {
    n: number;
    b: number;
    d: number;
  };
  const p = db.query("SELECT COUNT(*) AS n FROM playlists WHERE user_id = ?").get(userId) as { n: number };
  return { tracks: t.n, playlists: p.n, bytes: t.b, totalDurationMs: t.d };
}

/** The artists in one account's library, with their track and album counts (tracks whose file is missing left out). */
export function artists(userId: string): { name: string; trackCount: number; albumCount: number }[] {
  const rows = db
    .query(
      `SELECT artist AS name, COUNT(*) AS trackCount, COUNT(DISTINCT COALESCE(album,'')) AS albumCount
         FROM tracks t WHERE artist <> '' AND missing = 0 AND ${inLibraryOf("t")}
        GROUP BY artist COLLATE NOCASE ORDER BY artist COLLATE NOCASE`,
    )
    .all(userId) as { name: string; trackCount: number; albumCount: number }[];
  return rows;
}

/**
 * What this account played most recently, newest first.
 *
 * `recordPlay` has always written per-account history — and signing in merges one
 * account's history into the other's — but nothing ever read it back, so the "recently
 * played" that the schema comment promises existed only in the database. Tracks whose
 * file is missing are skipped: they could not be played from here — and so are songs no
 * longer in the account's library.
 */
export function recentlyPlayed(userId: string, limit = 20): ExportTrack[] {
  const bounded = wholeNumber(limit, 20, 1, 100);
  const rows = db
    .query(
      `SELECT t.*, p.play_count AS play_count, p.last_played_at AS last_played_at FROM user_track_plays p
         JOIN tracks t ON t.id = p.track_id
        WHERE p.user_id = ? AND p.play_count > 0 AND t.missing = 0 AND ${inLibraryOf("t")}
        ORDER BY COALESCE(p.last_played_at, 0) DESC, p.track_id DESC
        LIMIT ?`,
    )
    .all(userId, userId, bounded) as TrackRow[];
  return rows.map(toTrack);
}

export { sanitizeFilename };

/**
 * The songs this account itself added (downloaded, imported, put in a playlist), newest first.
 * Unlike the library, never the shared ones — the music folder scan, or songs nobody claimed —
 * so Home's "Recently added" only ever shows what this account did.
 */
export function recentlyAddedBy(userId: string, limit = 20): ExportTrack[] {
  const bounded = wholeNumber(limit, 20, 1, 100);
  const rows = db
    .query(
      `SELECT t.*, COALESCE(p.play_count, 0) AS play_count, p.last_played_at AS last_played_at
         FROM library_tracks lt JOIN tracks t ON t.id = lt.track_id
         LEFT JOIN user_track_plays p ON p.track_id = t.id AND p.user_id = lt.user_id
        WHERE lt.user_id = ? AND t.missing = 0
        ORDER BY lt.added_at DESC, t.id DESC
        LIMIT ?`,
    )
    .all(userId, bounded) as TrackRow[];
  return rows.map(toTrack);
}
