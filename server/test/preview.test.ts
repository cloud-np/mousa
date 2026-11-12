/**
 * Listening to a search result before downloading it (server/src/preview.ts): the audio is
 * relayed from YouTube with the browser's Range, against a fake yt-dlp and a fake YouTube.
 *
 *   bun test server/test/preview.test.ts
 */
import { beforeEach, describe, expect, test } from "bun:test";

const { expiryOf, relayPreview, setPreviewHooks } = await import("../src/preview.ts");
const { handleApi } = await import("../src/api.ts");
await (await import("../src/auth.ts")).ensureAuthTables();

const AUDIO = new Uint8Array(1000).map((_, i) => i % 256);
let resolved = 0;
/** What the fake YouTube was asked, and its answer to the next request (once). */
let asked: { url: string; range: string | null }[] = [];
let nextStatus: number | null = null;

function fakeYouTube(url: string, init: RequestInit): Promise<Response> {
  const range = new Headers(init.headers).get("range");
  asked.push({ url, range });
  if (nextStatus !== null) {
    const status = nextStatus;
    nextStatus = null;
    return Promise.resolve(new Response("nope", { status }));
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(range ?? "");
  if (!match) return Promise.resolve(new Response(AUDIO, { headers: { "Content-Type": "audio/mp4", "Content-Length": String(AUDIO.length) } }));
  const start = Number(match[1] || 0);
  const end = match[2] ? Math.min(Number(match[2]), AUDIO.length - 1) : AUDIO.length - 1;
  return Promise.resolve(
    new Response(AUDIO.slice(start, end + 1), {
      status: 206,
      headers: { "Content-Type": "audio/mp4", "Content-Range": `bytes ${start}-${end}/${AUDIO.length}`, "Content-Length": String(end - start + 1) },
    }),
  );
}

function request(range?: string): Request {
  return new Request("http://localhost/api/youtube/abcdefghijk/audio", { headers: range ? { Range: range } : {} });
}

beforeEach(() => {
  resolved = 0;
  asked = [];
  nextStatus = null;
  setPreviewHooks({
    resolve: async () => {
      resolved++;
      return { url: `https://rr1.googlevideo.test/videoplayback?expire=${Math.floor(Date.now() / 1000) + 21600}&n=${resolved}`, ext: "m4a" };
    },
    fetch: fakeYouTube,
  });
});

describe("relaying a video's audio", () => {
  test("the browser's Range goes through: 206 with the part asked for, typed", async () => {
    const res = await relayPreview(request("bytes=100-199"), "abcdefghijk");
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 100-199/1000");
    expect(res.headers.get("content-length")).toBe("100");
    expect(res.headers.get("content-type")).toBe("audio/mp4");
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(AUDIO.slice(100, 200));
  });

  test("no Range asked: YouTube is asked for one all the same (whole, it sends at playback speed), the browser gets a plain 200", async () => {
    const res = await relayPreview(request(), "abcdefghijk");
    expect(asked[0]?.range).toBe("bytes=0-");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe("1000");
    expect((await res.arrayBuffer()).byteLength).toBe(1000);
  });

  test("yt-dlp runs once per video: seeks and replays reuse the URL", async () => {
    await (await relayPreview(request("bytes=0-"), "abcdefghijk")).arrayBuffer();
    await (await relayPreview(request("bytes=500-"), "abcdefghijk")).arrayBuffer();
    expect(resolved).toBe(1);
    expect(asked).toHaveLength(2);
  });

  test("a URL that stopped working is resolved again, once", async () => {
    await (await relayPreview(request("bytes=0-9"), "abcdefghijk")).arrayBuffer();
    nextStatus = 403;
    const res = await relayPreview(request("bytes=0-9"), "abcdefghijk");
    expect(res.status).toBe(206);
    expect(resolved).toBe(2);
    expect(asked.at(-1)?.url).toContain("n=2");
  });

  test("YouTube failing, or yt-dlp finding nothing, is a 502 preview_failed", async () => {
    nextStatus = 500;
    await expect(relayPreview(request(), "abcdefghijk")).rejects.toMatchObject({ status: 502, code: "preview_failed" });
    setPreviewHooks({
      resolve: () => Promise.reject(new Error("Video unavailable")),
      fetch: fakeYouTube,
    });
    await expect(relayPreview(request(), "zzzzzzzzzzz")).rejects.toMatchObject({ status: 502, code: "preview_failed" });
  });

  test("a URL is kept until its expire= (minus a margin)", () => {
    expect(expiryOf("https://x.test/v?expire=1794502325")).toBe(1794502325000);
    expect(expiryOf("https://x.test/v", 1000)).toBe(1000 + 60 * 60_000);
  });
});

test("GET /api/youtube/:videoId/audio refuses what is not a video id", async () => {
  const url = new URL("http://localhost/api/youtube/too-short/audio");
  const res = await handleApi(new Request(url), url);
  expect(res.status).toBe(400);
});
