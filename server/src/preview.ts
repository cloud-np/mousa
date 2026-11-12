/**
 * Listening to a search result before downloading it.
 *
 * yt-dlp fetches the video's audio as it is (ytdlp.ts fetchPreviewAudio: m4a first, no
 * conversion) into a small cache beside the database, and GET /api/youtube/:videoId/audio
 * serves that file with byte ranges, as a library song is served (ranges.ts). This is not a
 * download: nothing goes into the library, and the cache forgets a song after TTL_MS, or sooner
 * once it holds MAX_FILES (oldest first).
 *
 * Why not relay YouTube's own URL, which yt-dlp can print and which would start sooner: it
 * worked from one machine and was refused (403) from the homeserver, depending on which YouTube
 * client yt-dlp picked. yt-dlp keeps up with YouTube's changes; a relay of its URLs would break
 * every time YouTube changed something. The price is the wait: a few seconds (on the homeserver
 * about 9, nearly all of it yt-dlp talking to YouTube) before the first note, which the web
 * client shows as "Loading…". Asking again for the same song costs nothing.
 */
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./config.ts";
import { fail, log } from "./util.ts";
import { fetchPreviewAudio } from "./ytdlp.ts";

export const PREVIEW_DIR = join(DATA_DIR, "previews");
/** Songs kept to listen to again (a few MB each). */
const MAX_FILES = 30;
/** How long one is kept. */
const TTL_MS = 6 * 60 * 60_000;
/** A half-fetched file older than this was left by a fetch that died. */
const STALE_PART_MS = 10 * 60_000;
/** yt-dlp runs at once for songs to listen to (more wait their turn). */
const MAX_PARALLEL = 2;
const MIME_BY_EXT: Record<string, string> = { m4a: "audio/mp4", mp4: "audio/mp4", webm: "audio/webm", opus: "audio/ogg", ogg: "audio/ogg", mp3: "audio/mpeg" };

export interface PreviewAudio {
  path: string;
  size: number;
  mime: string;
}

type Fetch = (videoId: string, dir: string) => Promise<string>;

let fetchAudio: Fetch = fetchPreviewAudio;
/** The fetch under way for each song: a second request for it waits for the same one. */
const pending = new Map<string, Promise<PreviewAudio>>();
let running = 0;
const queue: (() => void)[] = [];

/** Test hook: a fake yt-dlp. */
export function setPreviewFetch(fetch: Fetch): void {
  fetchAudio = fetch;
}

function isFinished(name: string): boolean {
  return !name.endsWith(".part") && !name.endsWith(".ytdl") && !name.includes(".temp");
}

function describe(path: string): PreviewAudio {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return { path, size: statSync(path).size, mime: MIME_BY_EXT[ext] ?? "audio/mp4" };
}

/** The song's file in the cache, when there is one and it is not too old. */
function cached(videoId: string): PreviewAudio | null {
  if (!existsSync(PREVIEW_DIR)) return null;
  for (const name of readdirSync(PREVIEW_DIR)) {
    if (!name.startsWith(`${videoId}.`) || !isFinished(name)) continue;
    const path = join(PREVIEW_DIR, name);
    try {
      if (Date.now() - statSync(path).mtimeMs < TTL_MS) return describe(path);
    } catch {
      // gone meanwhile
    }
  }
  return null;
}

/** Forget what is too old, half-fetched and abandoned, or more than MAX_FILES (oldest first). */
export function prunePreviews(now = Date.now()): void {
  if (!existsSync(PREVIEW_DIR)) return;
  const files: { path: string; mtime: number }[] = [];
  for (const name of readdirSync(PREVIEW_DIR)) {
    const path = join(PREVIEW_DIR, name);
    try {
      const mtime = statSync(path).mtimeMs;
      if (!isFinished(name)) {
        if (now - mtime > STALE_PART_MS) unlinkSync(path);
        continue;
      }
      if (now - mtime > TTL_MS) unlinkSync(path);
      else files.push({ path, mtime });
    } catch {
      // gone meanwhile
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  for (const { path } of files.slice(MAX_FILES)) {
    try {
      unlinkSync(path);
    } catch {
      // gone meanwhile
    }
  }
}

async function withSlot<T>(work: () => Promise<T>): Promise<T> {
  if (running >= MAX_PARALLEL) await new Promise<void>((resolve) => queue.push(resolve));
  running++;
  try {
    return await work();
  } finally {
    running--;
    queue.shift()?.();
  }
}

/** The song's audio to serve: from the cache, or fetched now (once, however many ask). */
export async function previewFile(videoId: string): Promise<PreviewAudio> {
  const ready = cached(videoId);
  if (ready) return ready;
  let job = pending.get(videoId);
  if (!job) {
    job = withSlot(async () => {
      mkdirSync(PREVIEW_DIR, { recursive: true });
      const started = Date.now();
      const path = await fetchAudio(videoId, PREVIEW_DIR);
      const audio = describe(path);
      log("preview", `fetched ${videoId} to listen to (${Math.round(audio.size / 1024)} KB in ${Date.now() - started} ms)`);
      prunePreviews();
      return audio;
    })
      .catch((err: unknown) => fail(502, "preview_failed", (err as Error).message || String(err)))
      .finally(() => pending.delete(videoId));
    pending.set(videoId, job);
  }
  return job;
}
