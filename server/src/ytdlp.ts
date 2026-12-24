/**
 * yt-dlp integration: metadata probes, flat search (used for matching) and the
 * actual audio download pipeline.
 *
 * Downloads land in MUSIC_DIR/.incoming first and are renamed into MUSIC_DIR only
 * once yt-dlp exits 0, so a killed/crashed download never leaves a half-written
 * file that looks playable in the library.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  AUDIO_FORMAT,
  AUDIO_QUALITY,
  COVERS_DIR,
  FFMPEG,
  INCOMING_DIR,
  isReadOnlyPath,
  MUSIC_DIR,
  YTDLP,
} from "./config.ts";
import { log, sanitizeFilename, splitTitle, thumbFor, iterateStream } from "./util.ts";
import type { SearchResult, VideoMeta } from "./types.ts";

export interface ProgressUpdate {
  progress: number;
  speed: string | null;
  eta: string | null;
}

export interface DownloadResult {
  meta: VideoMeta;
  title: string;
  artist: string;
  album: string | null;
  filePath: string;
  fileName: string;
  fileSize: number;
  mime: string;
  coverPath: string | null;
}

export interface DownloadHandle {
  result: Promise<DownloadResult>;
  cancel: () => void;
}

const MIME_BY_EXT: Record<string, string> = {
  m4a: "audio/mp4",
  mp4: "audio/mp4",
  aac: "audio/aac",
  mp3: "audio/mpeg",
  opus: "audio/opus",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  webm: "audio/webm",
  flac: "audio/flac",
  wav: "audio/wav",
};

let cachedVersion: string | null | undefined;

export async function ytDlpVersion(): Promise<string | null> {
  if (cachedVersion !== undefined) return cachedVersion;
  try {
    const proc = Bun.spawn({ cmd: [YTDLP, "--version"], stdout: "pipe", stderr: "pipe" });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    cachedVersion = out.trim() || null;
  } catch {
    cachedVersion = null;
  }
  return cachedVersion;
}

function baseArgs(): string[] {
  const args = [
    "--no-warnings",
    "--no-playlist",
    "--no-mtime",
    "--ignore-config",
    "--retries",
    "3",
    "--socket-timeout",
    "20",
    "--extractor-retries",
    "3",
  ];
  const cookies = process.env.MOUSA_COOKIES;
  if (cookies && existsSync(cookies)) args.push("--cookies", cookies);
  return args;
}

function watchUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

/** Strip ANSI colour codes yt-dlp sometimes emits. */
function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

interface InfoJson {
  id?: string;
  title?: string;
  track?: string;
  artist?: string;
  album?: string;
  creator?: string;
  uploader?: string;
  channel?: string;
  duration?: number;
  thumbnail?: string;
  thumbnails?: { url?: string; preference?: number; height?: number }[];
  view_count?: number;
  webpage_url?: string;
  upload_date?: string;
  /** set on --flat-playlist entries: "Youtube" for a video, "YoutubeTab" for a channel/playlist */
  ie_key?: string;
}

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

function metaFromInfo(info: InfoJson, fallbackId: string): VideoMeta {
  const videoId = info.id ?? fallbackId;
  let thumbnailUrl: string | null = info.thumbnail ?? null;
  if (!thumbnailUrl && Array.isArray(info.thumbnails) && info.thumbnails.length > 0) {
    const best = [...info.thumbnails].sort((a, b) => (a.height ?? 0) - (b.height ?? 0)).pop();
    thumbnailUrl = best?.url ?? null;
  }
  return {
    videoId,
    rawTitle: info.title ?? "Unknown",
    uploader: info.uploader ?? null,
    channel: info.channel ?? info.uploader ?? null,
    durationMs: Math.round((info.duration ?? 0) * 1000),
    thumbnailUrl: thumbnailUrl ?? thumbFor(videoId),
    viewCount: info.view_count ?? null,
    webpageUrl: info.webpage_url ?? watchUrl(videoId),
    uploadDate: info.upload_date ?? null,
  };
}

/** Full metadata for one video (no download). */
export async function probe(videoId: string): Promise<VideoMeta> {
  const proc = Bun.spawn({
    cmd: [YTDLP, ...baseArgs(), "-J", watchUrl(videoId)],
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, errText, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`yt-dlp metadata failed (${code}): ${stripAnsi(errText).trim().split("\n").pop() ?? ""}`);
  const info = JSON.parse(out) as InfoJson;
  return metaFromInfo(info, videoId);
}

/** How long yt-dlp may take to fetch a song to listen to (preview.ts) before it is given up on. */
const PREVIEW_TIMEOUT_MS = 120_000;

/**
 * Fetch a video's audio as it is, into `dir`, to listen to before (or instead of) downloading it
 * (preview.ts). m4a first (AAC, which every browser plays, Safari included); no conversion, no
 * tags, no cover. Resolves to the file's path. yt-dlp does the fetching itself: the stream URL
 * it can print is refused from some addresses, depending on which YouTube client it used.
 */
export async function fetchPreviewAudio(videoId: string, dir: string): Promise<string> {
  if (!VIDEO_ID.test(videoId)) throw new Error(`not a video id: ${videoId}`);
  mkdirSync(dir, { recursive: true });
  const proc = Bun.spawn({
    cmd: [
      YTDLP,
      ...baseArgs(),
      "-f",
      "bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio",
      "--paths",
      dir,
      "-o",
      "%(id)s.%(ext)s",
      "--print",
      "after_move:filepath",
      watchUrl(videoId),
    ],
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill(), PREVIEW_TIMEOUT_MS);
  try {
    const [out, errText, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const path = out.trim().split("\n").pop()?.trim() ?? "";
    if (code !== 0 || !path || !existsSync(path)) {
      throw new Error(`yt-dlp could not fetch the audio (${code}): ${stripAnsi(errText).trim().split("\n").pop() ?? ""}`);
    }
    return path;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fast flat YouTube search used for Spotify matching and as a search fallback.
 * `ytsearch` returns duration/channel/thumbnail inline, so a single call is enough.
 * Never throws: a failed search is an empty list (see searchYouTubeFlatDetailed for why).
 */
export async function searchYouTubeFlat(query: string, limit = 10): Promise<SearchResult[]> {
  return (await searchYouTubeFlatDetailed(query, limit)).results;
}

/**
 * The same search, telling "YouTube found nothing" apart from "the search failed" (HTTP 429,
 * the bot check, no network, no yt-dlp): `error` is the reason, or null when it ran. A
 * batch import must not record a rate-limited track as unmatched. Never throws.
 */
export async function searchYouTubeFlatDetailed(
  query: string,
  limit = 10,
): Promise<{ results: SearchResult[]; error: string | null }> {
  let out: string;
  let errText: string;
  let code: number;
  try {
    const proc = Bun.spawn({
      cmd: [YTDLP, ...baseArgs(), "--flat-playlist", "-J", `ytsearch${limit}:${query}`],
      stdout: "pipe",
      stderr: "pipe",
    });
    [out, errText, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
  } catch (err) {
    // the spawn itself failed: yt-dlp is missing or not executable
    const message = `could not run yt-dlp (${YTDLP}): ${(err as Error)?.message ?? String(err)}`;
    log("ytdlp", `search failed: ${message}`);
    return { results: [], error: message };
  }
  if (code !== 0) {
    const reason = stripAnsi(errText).trim().split("\n").pop() ?? "";
    log("ytdlp", `search failed (${code}): ${reason}`);
    return { results: [], error: reason || `yt-dlp search exited with ${code}` };
  }
  let parsed: { entries?: InfoJson[] };
  try {
    parsed = JSON.parse(out) as { entries?: InfoJson[] };
  } catch {
    return { results: [], error: "yt-dlp search returned unreadable output" };
  }
  const results: SearchResult[] = [];
  for (const entry of parsed.entries ?? []) {
    // ytsearch also returns channels and playlists (UC…/PL… ids, ie_key YoutubeTab):
    // only a video can be downloaded
    if (!entry?.id || !VIDEO_ID.test(entry.id) || (entry.ie_key && entry.ie_key !== "Youtube")) continue;
    const channel = entry.channel ?? entry.uploader ?? null;
    const rawTitle = entry.title ?? "";
    const isTopic = !!channel && /- Topic$/.test(channel);
    const split = splitTitle(rawTitle, channel);
    results.push({
      videoId: entry.id,
      title: rawTitle,
      rawTitle,
      artist: entry.artist ?? split.artist,
      channel,
      durationMs: Math.round((entry.duration ?? 0) * 1000),
      thumbnailUrl: entry.thumbnail ?? thumbFor(entry.id),
      downloaded: false,
      trackId: null,
      viewCount: entry.view_count ?? null,
      kind: isTopic ? "song" : "video",
      score: 0,
    });
  }
  return { results, error: null };
}

function mimeFor(ext: string): string {
  return MIME_BY_EXT[ext.toLowerCase()] ?? "application/octet-stream";
}

function clearIncoming(videoId: string): void {
  for (const name of listIncoming(videoId)) {
    try {
      unlinkSync(join(INCOMING_DIR, name));
    } catch {
      /* best effort */
    }
  }
}

function listIncoming(videoId: string): string[] {
  try {
    return readdirSync(INCOMING_DIR).filter((f) => f === videoId || f.startsWith(`${videoId}.`));
  } catch {
    return [];
  }
}

/** Run ffmpeg quietly. Never throws: false (and a log line) when it fails or is missing. */
async function runFfmpeg(args: string[]): Promise<boolean> {
  try {
    const proc = Bun.spawn({
      cmd: [FFMPEG, "-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...args],
      stdout: "ignore",
      stderr: "pipe",
    });
    const [errText, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) log("ytdlp", `ffmpeg failed (${code}): ${errText.trim().split("\n").pop() ?? ""}`);
    return code === 0;
  } catch (err) {
    log("ytdlp", "ffmpeg unavailable:", (err as Error).message);
    return false;
  }
}

/**
 * Centre-crop a thumbnail to a square. YouTube serves 16:9 frames: for an Art Track
 * that is the square album art pillarboxed in black, and for a video the middle of
 * the frame is the best square there is.
 */
async function squareCover(src: string, dest: string): Promise<boolean> {
  return runFfmpeg(["-i", src, "-vf", "crop='min(iw,ih)':'min(iw,ih)'", "-frames:v", "1", "-q:v", "2", dest]);
}

/**
 * Rewrite the file's tags in place without re-encoding (-c copy): the title/artist/
 * album we settled on replace yt-dlp's raw values, so a rescan without the database
 * still reads "Instant Crush", not "Daft Punk - Instant Crush (Official Video) ft. …".
 * The cover is embedded where the container takes one (m4a/mp4, mp3).
 */
async function writeTags(
  audioPath: string,
  tags: { title: string; artist: string; album: string | null },
  coverPath: string | null,
): Promise<boolean> {
  const ext = (audioPath.split(".").pop() ?? "").toLowerCase();
  const tmp = audioPath.replace(/(\.[^.]+)$/, ".tagged$1");
  const embedArt = !!coverPath && ["m4a", "mp4", "mp3"].includes(ext);
  const args = ["-i", audioPath];
  if (embedArt) args.push("-i", coverPath as string);
  args.push("-map", "0:a");
  if (embedArt) args.push("-map", "1:v", "-disposition:v:0", "attached_pic");
  args.push("-c", "copy", "-map_metadata", "0", "-metadata", `title=${tags.title}`, "-metadata", `artist=${tags.artist}`);
  if (tags.album) args.push("-metadata", `album=${tags.album}`);
  if (ext === "m4a" || ext === "mp4") args.push("-movflags", "+faststart");
  if (ext === "mp3") args.push("-id3v2_version", "3");
  args.push(tmp);

  if (!(await runFfmpeg(args))) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    return false;
  }
  renameSync(tmp, audioPath);
  return true;
}

/** Pick a library path that does not collide with an existing file. */
function targetPath(artist: string, title: string, videoId: string, ext: string): { path: string; fileName: string } {
  // the [videoId] suffix is how a rescan re-links the file, so it is never truncated away
  const stem = `${sanitizeFilename(`${artist} - ${title}`, 96, 180)} [${videoId}]`;
  let fileName = `${stem}.${ext}`;
  let path = join(MUSIC_DIR, fileName);
  let counter = 2;
  while (existsSync(path)) {
    fileName = `${stem} (${counter}).${ext}`;
    path = join(MUSIC_DIR, fileName);
    counter++;
  }
  return { path, fileName };
}

export interface DownloadOptions {
  videoId: string;
  /** Artist/title hints (e.g. from a Spotify match) to improve metadata. */
  hintArtist?: string | null;
  hintTitle?: string | null;
  hintAlbum?: string | null;
  onProgress?: (update: ProgressUpdate) => void;
  onTitle?: (title: string, artist: string) => void;
  signal?: AbortSignal;
}

/**
 * Download one track: best audio -> m4a, plus cover art and an info.json that
 * carries the authoritative metadata.
 */
export function downloadAudio(options: DownloadOptions): DownloadHandle {
  const { videoId } = options;
  mkdirSync(INCOMING_DIR, { recursive: true });
  clearIncoming(videoId);

  const args = [
    ...baseArgs(),
    "-f",
    "bestaudio",
    "-x",
    "--audio-format",
    AUDIO_FORMAT,
    "--audio-quality",
    AUDIO_QUALITY,
    "--write-info-json",
    "--write-thumbnail",
    "--convert-thumbnails",
    "jpg",
    "--embed-metadata",
    "--paths",
    INCOMING_DIR,
    "-o",
    "%(id)s.%(ext)s",
    "--progress",
    "--newline",
    "--progress-template",
    "download:PROG|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s",
    watchUrl(videoId),
  ];

  const proc = Bun.spawn({ cmd: [YTDLP, ...args], stdout: "pipe", stderr: "pipe" });

  let canceled = false;
  const cancel = () => {
    if (canceled) return;
    canceled = true;
    try {
      proc.kill("SIGTERM");
    } catch {
      /* already gone */
    }
    setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }, 3000);
  };
  options.signal?.addEventListener("abort", cancel, { once: true });

  const result = (async (): Promise<DownloadResult> => {
    const decoder = new TextDecoder();
    let buffer = "";
    const stderrChunks: string[] = [];

    const consume = (text: string) => {
      buffer += text;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const rawLine of lines) {
        const line = stripAnsi(rawLine).trim();
        if (!line) continue;
        if (line.startsWith("PROG|")) {
          const [, doneStr, totalStr, estStr, speed, eta] = line.split("|");
          const done = Number(doneStr);
          const total = Number(totalStr) || Number(estStr);
          const progress = Number.isFinite(done) && Number.isFinite(total) && total > 0 ? Math.min(1, done / total) : 0;
          options.onProgress?.({
            progress: Number.isFinite(progress) ? progress : 0,
            speed: speed && speed !== "N/A" ? speed.trim() : null,
            eta: eta && eta !== "N/A" ? eta.trim() : null,
          });
        } else if (line.startsWith("[ExtractAudio]") || line.startsWith("[download] Destination")) {
          options.onProgress?.({ progress: 1, speed: null, eta: null });
        }
      }
    };

    const stderrTask = (async () => {
      for await (const chunk of iterateStream(proc.stderr as ReadableStream<Uint8Array>)) {
        stderrChunks.push(decoder.decode(chunk, { stream: true }));
      }
    })();
    for await (const chunk of iterateStream(proc.stdout as ReadableStream<Uint8Array>)) {
      consume(decoder.decode(chunk, { stream: true }));
    }
    await stderrTask;
    const code = await proc.exited;

    if (canceled) throw new Error("canceled");
    if (code !== 0) {
      const tail = stripAnsi(stderrChunks.join("")).trim().split("\n");
      const message = [...tail].reverse().find((l) => l.includes("ERROR")) ?? tail[tail.length - 1] ?? `exit ${code}`;
      throw new Error(message.trim());
    }

    // ---- figure out what landed on disk
    const { readdirSync } = await import("node:fs");
    const produced = readdirSync(INCOMING_DIR).filter((f) => f === videoId || f.startsWith(`${videoId}.`));
    const infoName = produced.find((f) => f.endsWith(".info.json"));
    const coverName = produced.find((f) => /\.(jpg|jpeg|png|webp)$/i.test(f));
    const audioName = produced.find((f) => f === `${videoId}.${AUDIO_FORMAT}` || /\.(m4a|mp3|opus|ogg|webm|flac|aac|wav)$/i.test(f));
    if (!audioName) throw new Error("yt-dlp reported success but no audio file was produced");

    let info: InfoJson = {};
    if (infoName) {
      try {
        info = JSON.parse(readFileSync(join(INCOMING_DIR, infoName), "utf8")) as InfoJson;
      } catch {
        info = {};
      }
    }
    const meta = metaFromInfo(info, videoId);
    const split = splitTitle(meta.rawTitle, meta.channel);
    const title = options.hintTitle?.trim() || info.track?.trim() || split.title;
    const artist = options.hintArtist?.trim() || info.artist?.trim() || split.artist || (meta.channel ?? "").replace(/\s*-\s*Topic$/, "");
    const album = options.hintAlbum?.trim() || info.album?.trim() || null;
    options.onTitle?.(title, artist);

    // Square the cover before it is embedded and cached; the raw 16:9 frame is the fallback.
    let incomingCover: string | null = coverName ? join(INCOMING_DIR, coverName) : null;
    if (incomingCover) {
      const squared = join(INCOMING_DIR, `${videoId}.square.jpg`);
      if (await squareCover(incomingCover, squared)) incomingCover = squared;
    }

    // Tag while the file is still in .incoming, so the library never sees the raw tags.
    // A failed rewrite keeps yt-dlp's tags rather than losing the download.
    const incomingAudio = join(INCOMING_DIR, audioName);
    if (!(await writeTags(incomingAudio, { title, artist, album }, incomingCover))) {
      log("ytdlp", `could not rewrite tags for ${videoId}; keeping yt-dlp's`);
    }

    // cancelled while the cover was cropped or the tags written: it must not reach the library
    if (canceled) {
      clearIncoming(videoId);
      throw new Error("canceled");
    }

    const ext = audioName.split(".").pop() as string;
    const { path: finalPath, fileName } = targetPath(artist || "Unknown artist", title, videoId, ext);
    renameSync(incomingAudio, finalPath);

    let coverPath: string | null = null;
    if (incomingCover) {
      const dest = join(COVERS_DIR, `${videoId}.jpg`);
      try {
        if (existsSync(dest)) unlinkSync(dest);
        renameSync(incomingCover, dest);
        coverPath = dest;
      } catch {
        coverPath = null;
      }
    }
    // clean up the leftover info json and the uncropped thumbnail
    clearIncoming(videoId);

    return {
      meta,
      title,
      artist,
      album,
      filePath: finalPath,
      fileName,
      fileSize: statSync(finalPath).size,
      mime: mimeFor(ext),
      coverPath,
    };
  })();

  result.catch(() => {
    /* handled by the caller */
  });

  return { result, cancel };
}

/** Delete a downloaded file (and cover) from disk. Best effort. */
export function removeFiles(filePath: string, coverPath: string | null): void {
  try {
    // a plain prefix test would also accept a sibling like /srv/music-lidarr, and a
    // read-only library root may sit inside MUSIC_DIR
    if (isInsideMusicDir(filePath) && !isReadOnlyPath(filePath) && existsSync(filePath)) unlinkSync(filePath);
  } catch (err) {
    log("ytdlp", "could not delete", filePath, (err as Error).message);
  }
  if (coverPath) {
    try {
      if (existsSync(coverPath)) unlinkSync(coverPath);
    } catch {
      /* ignore */
    }
  }
}

export function isInsideMusicDir(path: string): boolean {
  const root = resolve(MUSIC_DIR);
  const target = resolve(path);
  return target === root || target.startsWith(`${root}/`);
}
