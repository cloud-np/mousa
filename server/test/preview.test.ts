/**
 * Listening to a search result before downloading it (server/src/preview.ts): yt-dlp fetches
 * the audio into a short-lived cache, served with byte ranges (ranges.ts). Against a fake yt-dlp.
 *
 *   bun test server/test/preview.test.ts
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const { PREVIEW_DIR, previewFile, prunePreviews, setPreviewFetch } = await import("../src/preview.ts");
const { rangedFile } = await import("../src/ranges.ts");
const { handleApi } = await import("../src/api.ts");
await (await import("../src/auth.ts")).ensureAuthTables();

const AUDIO = new Uint8Array(1000).map((_, i) => i % 256);
/** How often the fake yt-dlp ran, per video. */
const fetched = new Map<string, number>();
let failNext = false;

setPreviewFetch(async (videoId, dir) => {
  fetched.set(videoId, (fetched.get(videoId) ?? 0) + 1);
  await Bun.sleep(20);
  if (failNext) {
    failNext = false;
    throw new Error("ERROR: [youtube] Video unavailable");
  }
  const path = join(dir, `${videoId}.m4a`);
  writeFileSync(path, AUDIO);
  return path;
});

async function serve(videoId: string, range?: string): Promise<Response> {
  const audio = await previewFile(videoId);
  const req = new Request(`http://localhost/api/youtube/${videoId}/audio`, { headers: range ? { Range: range } : {} });
  return rangedFile(req, audio.path, audio.size, { "Content-Type": audio.mime });
}

describe("a song to listen to", () => {
  test("fetched once, then served with byte ranges, typed for Safari", async () => {
    const first = await serve("aaaaaaaaaaa", "bytes=100-199");
    expect(first.status).toBe(206);
    expect(first.headers.get("content-range")).toBe("bytes 100-199/1000");
    expect(first.headers.get("content-type")).toBe("audio/mp4");
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(AUDIO.slice(100, 200));
    // a seek, a replay: from the cache
    const whole = await serve("aaaaaaaaaaa");
    expect(whole.status).toBe(200);
    expect(whole.headers.get("content-length")).toBe("1000");
    expect(fetched.get("aaaaaaaaaaa")).toBe(1);
  });

  test("asked for twice while it is being fetched: one yt-dlp run", async () => {
    const [a, b] = await Promise.all([previewFile("bbbbbbbbbbb"), previewFile("bbbbbbbbbbb")]);
    expect(a.path).toBe(b.path);
    expect(fetched.get("bbbbbbbbbbb")).toBe(1);
  });

  test("YouTube refusing it is a 502 preview_failed, and the next ask tries again", async () => {
    failNext = true;
    await expect(previewFile("ccccccccccc")).rejects.toMatchObject({ status: 502, code: "preview_failed" });
    expect((await previewFile("ccccccccccc")).size).toBe(1000);
    expect(fetched.get("ccccccccccc")).toBe(2);
  });

  test("the cache forgets what is old, abandoned half-fetched files, and all but the newest 30", () => {
    mkdirSync(PREVIEW_DIR, { recursive: true });
    const now = Date.now();
    const at = (name: string, ageMs: number) => {
      const path = join(PREVIEW_DIR, name);
      writeFileSync(path, "x");
      const when = (now - ageMs) / 1000;
      utimesSync(path, when, when);
    };
    at("old00000000.m4a", 7 * 60 * 60_000);
    at("half0000000.m4a.part", 20 * 60_000);
    at("fresh000000.m4a.part", 60_000);
    for (let i = 0; i < 35; i++) at(`many${String(i).padStart(7, "0")}.m4a`, (i + 1) * 60_000);
    prunePreviews(now);
    const left = readdirSync(PREVIEW_DIR);
    expect(left).not.toContain("old00000000.m4a");
    expect(left).not.toContain("half0000000.m4a.part");
    // a fetch still under way keeps its part file
    expect(left).toContain("fresh000000.m4a.part");
    expect(left.filter((name) => !name.endsWith(".part"))).toHaveLength(30);
    expect(existsSync(join(PREVIEW_DIR, "many0000000.m4a"))).toBe(true);
    expect(existsSync(join(PREVIEW_DIR, "many0000034.m4a"))).toBe(false);
  });
});

test("GET /api/youtube/:videoId/audio refuses what is not a video id", async () => {
  const url = new URL("http://localhost/api/youtube/too-short/audio");
  const res = await handleApi(new Request(url), url);
  expect(res.status).toBe(400);
});
