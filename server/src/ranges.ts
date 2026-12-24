import { type AudioHead, HIDDEN_BOX } from "./audio-head.ts";

/**
 * A file on disk answered with HTTP byte ranges. Every audio client needs them: Safari will not
 * play media from a server without them, and seeking uses them. The library's songs
 * (/api/tracks/:id/stream) and the search results listened to before downloading
 * (/api/youtube/:videoId/audio) both go through here.
 */
export function rangedFile(
  req: Request,
  path: string,
  size: number,
  /** Content-Type, caching, validators: sent with every answer */
  headers: Record<string, string>,
  /** the file's ETag: an If-Range naming anything else gets the whole file */
  etag?: string,
  /** for a client that plays the file as it comes (playbackPace); left out: all at once */
  pace?: Pace,
): Response {
  const file = Bun.file(path);
  // (a stream's answer goes out without a Content-Length: the size is said in a header of its own)
  const base: Record<string, string> = { "Accept-Ranges": "bytes", ...headers, ...(pace ? { "X-File-Size": String(size) } : {}) };
  // If-Range: resume only the file the client already holds part of. Any other validator
  // (an older ETag, or a date) means the file changed, so the whole new file goes back.
  const ifRange = req.headers.get("if-range");
  const range = ifRange !== null && ifRange.trim() !== etag ? null : req.headers.get("range");
  if (range) {
    const match = range.match(/bytes=(\d*)-(\d*)/);
    if (match) {
      const hasStart = match[1] !== "";
      const hasEnd = match[2] !== "";
      let start = hasStart ? Number(match[1]) : 0;
      let end = hasEnd ? Number(match[2]) : size - 1;
      if (!hasStart && hasEnd) {
        // suffix range: last N bytes
        start = Math.max(0, size - Number(match[2]));
        end = size - 1;
      }
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= size) {
        return new Response("range not satisfiable", {
          status: 416,
          headers: { "Content-Range": `bytes */${size}` },
        });
      }
      end = Math.min(end, size - 1);
      return new Response(pace ? paced(file, start, end + 1, pace) : file.slice(start, end + 1), {
        status: 206,
        headers: {
          ...base,
          "Content-Range": `bytes ${start}-${end}/${size}`,
          "Content-Length": String(end - start + 1),
        },
      });
    }
  }
  return new Response(pace ? paced(file, 0, size, pace) : file, {
    status: 200,
    headers: { ...base, "Content-Length": String(size) },
  });
}

export interface Pace {
  /** what the client gets at once: enough to start on */
  burst: number;
  bytesPerSecond: number;
  /** where HIDDEN_BOX goes over what the file says (audio-head.ts) */
  hideAt?: number | null;
}

/** Past the start of the music, at once: Chrome needs 40 KB of an m4a to start, and some seconds are to spare. */
const BURST_MUSIC = 160 * 1024;
const BURST_MUSIC_S = 3;
/** A file whose layout says nothing about what a player needs of it: Chrome reads this far into some (2 MB). */
const BURST_UNKNOWN = 2560 * 1024;
const PACE_CHUNK = 32 * 1024;
const PACE_MAX = 250_000;

/**
 * How fast to send a file that is played while it comes: well ahead of what is heard, and no more.
 *
 * Sent as fast as it goes, the whole song sits in the proxy's and the kernel's send queue within
 * a moment, whatever the link takes: megabytes that go out first even when the listener has
 * skipped on. On a phone's link that was half a minute in which the next song, the player's
 * commands and the health probe all waited, and the app took the server for gone. At this pace
 * the queue stays all but empty, and a skip is heard at once.
 */
export function playbackPace(size: number, durationMs: number, head: AudioHead | null): Pace {
  const played = durationMs > 0 ? size / (durationMs / 1000) : PACE_MAX / 2;
  return {
    burst: head ? head.musicAt + Math.max(BURST_MUSIC, Math.ceil(BURST_MUSIC_S * played)) : BURST_UNKNOWN,
    hideAt: head?.tagsAt,
    bytesPerSecond: Math.ceil(Math.max(1.5 * played, Math.min(3 * played, PACE_MAX))),
  };
}

function paced(file: Blob, from: number, to: number, { burst, bytesPerSecond, hideAt }: Pace): ReadableStream<Uint8Array> {
  let offset = from;
  // a bucket: a client that reads nothing for a while (paused, buffer full) gets one burst, not all it missed
  let allowed = burst;
  let at = performance.now();
  let over = false;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const end = Math.min(offset + PACE_CHUNK, to);
        for (;;) {
          const now = performance.now();
          allowed = Math.min(burst, allowed + ((now - at) / 1000) * bytesPerSecond);
          at = now;
          if (allowed >= end - offset) break;
          await Bun.sleep(Math.max(5, ((end - offset - allowed) / bytesPerSecond) * 1000));
          if (over) return;
        }
        const chunk = await file.slice(offset, end).bytes();
        if (over) return;
        // cut short under us (replaced on disk): an error, not a song that ends early
        if (chunk.byteLength === 0 && end > offset) throw new Error("the file is shorter than it was");
        if (hideAt != null) {
          for (let i = 0; i < HIDDEN_BOX.length; i++) {
            const at = hideAt + i - offset;
            if (at >= 0 && at < chunk.byteLength) chunk[at] = HIDDEN_BOX[i]!;
          }
        }
        allowed -= chunk.byteLength;
        offset += chunk.byteLength;
        if (chunk.byteLength > 0) controller.enqueue(chunk);
        if (offset >= to) controller.close();
      },
      cancel() {
        over = true;
      },
    },
    { highWaterMark: 0 },
  );
}
