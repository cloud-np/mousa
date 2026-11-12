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
): Response {
  const file = Bun.file(path);
  const base: Record<string, string> = { "Accept-Ranges": "bytes", ...headers };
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
      return new Response(file.slice(start, end + 1), {
        status: 206,
        headers: {
          ...base,
          "Content-Range": `bytes ${start}-${end}/${size}`,
          "Content-Length": String(end - start + 1),
        },
      });
    }
  }
  return new Response(file, {
    status: 200,
    headers: { ...base, "Content-Length": String(size) },
  });
}
