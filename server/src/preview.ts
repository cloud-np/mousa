/**
 * Listening to a search result before downloading it: its audio is relayed from YouTube
 * through the server, and nothing is stored.
 *
 * yt-dlp turns the video into a direct URL of its audio stream (ytdlp.ts resolveAudioUrl). That
 * URL is signed for the server's address, so the browser cannot fetch it itself: GET
 * /api/youtube/:videoId/audio relays it, passing the browser's Range through. Safari will not
 * play media from a server without byte ranges, and seeking needs them. Upstream is always
 * asked for a range: asked for the whole file, YouTube sends it at playback speed; asked for a
 * range, at full speed.
 *
 * Resolving takes yt-dlp a couple of seconds, so a URL is kept until a few minutes before it
 * expires (its `expire=` parameter, hours away), and a seek or a replay costs nothing more. A URL
 * that stops working (403/404/410) is resolved again, once.
 */
import { fail } from "./util.ts";
import { resolveAudioUrl } from "./ytdlp.ts";

interface Source {
  url: string;
  mime: string;
  /** ms since the epoch */
  expiresAt: number;
}

type Resolve = (videoId: string) => Promise<{ url: string; ext: string }>;
type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** URLs kept, newest last (one per video listened to). */
const MAX_KEPT = 64;
/** A URL this close to its expiry is resolved again rather than used. */
const EXPIRY_MARGIN_MS = 5 * 60_000;
/** For a URL that does not say when it expires. */
const FALLBACK_TTL_MS = 60 * 60_000;
const MIME_BY_EXT: Record<string, string> = { m4a: "audio/mp4", mp4: "audio/mp4", webm: "audio/webm", opus: "audio/ogg", mp3: "audio/mpeg" };

let resolve: Resolve = resolveAudioUrl;
let upstreamFetch: Fetch = (url, init) => fetch(url, init);
const kept = new Map<string, Source>();
const resolving = new Map<string, Promise<Source>>();

/** Test hooks: a fake yt-dlp and a fake YouTube. */
export function setPreviewHooks(hooks: { resolve?: Resolve; fetch?: Fetch }): void {
  if (hooks.resolve) resolve = hooks.resolve;
  if (hooks.fetch) upstreamFetch = hooks.fetch;
  kept.clear();
}

/** When a googlevideo URL stops working: its `expire=` (seconds), else an hour from `now`. */
export function expiryOf(url: string, now = Date.now()): number {
  let expire = Number.NaN;
  try {
    expire = Number(new URL(url).searchParams.get("expire"));
  } catch {
    // not a URL: the fallback
  }
  return Number.isFinite(expire) && expire > 0 ? expire * 1000 : now + FALLBACK_TTL_MS;
}

async function sourceFor(videoId: string, fresh: boolean): Promise<Source> {
  const known = kept.get(videoId);
  if (!fresh && known && known.expiresAt - EXPIRY_MARGIN_MS > Date.now()) return known;
  const pending = resolving.get(videoId);
  if (pending) return pending;
  const next = resolve(videoId)
    .then(({ url, ext }) => {
      const source = { url, mime: MIME_BY_EXT[ext] ?? "audio/mp4", expiresAt: expiryOf(url) };
      kept.delete(videoId);
      kept.set(videoId, source);
      while (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value as string);
      return source;
    })
    .finally(() => resolving.delete(videoId));
  resolving.set(videoId, next);
  return next;
}

/** The browser's Range, when it is one we can pass on (a single `bytes=a-b`). */
function askedRange(req: Request): string | null {
  const range = req.headers.get("range")?.trim() ?? "";
  return /^bytes=\d*-\d*$/.test(range) && range !== "bytes=-" ? range : null;
}

/** The answer to the browser's request for a video's audio: upstream's bytes, with the headers a media element needs. */
export async function relayPreview(req: Request, videoId: string): Promise<Response> {
  const range = askedRange(req);
  for (let attempt = 0; attempt < 2; attempt++) {
    let source: Source;
    try {
      source = await sourceFor(videoId, attempt > 0);
    } catch (err) {
      fail(502, "preview_failed", (err as Error).message);
    }
    const upstream = await upstreamFetch(source.url, { headers: { Range: range ?? "bytes=0-" }, signal: req.signal });
    if (attempt === 0 && (upstream.status === 403 || upstream.status === 404 || upstream.status === 410)) {
      // the URL went stale (expired early, the server's address changed): once more, freshly resolved
      await upstream.body?.cancel().catch(() => undefined);
      kept.delete(videoId);
      continue;
    }
    if (upstream.status === 416) {
      await upstream.body?.cancel().catch(() => undefined);
      return new Response("range not satisfiable", { status: 416, headers: { "Content-Range": upstream.headers.get("content-range") ?? "bytes */0" } });
    }
    if (upstream.status !== 200 && upstream.status !== 206) {
      await upstream.body?.cancel().catch(() => undefined);
      fail(502, "preview_failed", `YouTube answered HTTP ${upstream.status}`);
    }
    const type = upstream.headers.get("content-type") ?? "";
    const headers = new Headers({
      "Content-Type": type.startsWith("audio/") ? type : source.mime,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
    });
    const contentRange = upstream.headers.get("content-range");
    const length = upstream.headers.get("content-length");
    if (range && upstream.status === 206 && contentRange) {
      headers.set("Content-Range", contentRange);
      if (length) headers.set("Content-Length", length);
      return new Response(upstream.body, { status: 206, headers });
    }
    // no range asked for: the whole file, as a plain answer
    const total = contentRange ? /\/(\d+)\s*$/.exec(contentRange)?.[1] : length;
    if (total) headers.set("Content-Length", total);
    return new Response(upstream.body, { status: 200, headers });
  }
  fail(502, "preview_failed", "YouTube refused the audio twice");
}
