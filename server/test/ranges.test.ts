/** Files sent with byte ranges, at once or at a player's pace (server/src/ranges.ts). */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { audioHead } from "../src/audio-head.ts";
import { type Pace, playbackPace, rangedFile } from "../src/ranges.ts";

const dir = mkdtempSync(join(tmpdir(), "mousa-ranges-"));
const path = join(dir, "song.bin");
const bytes = new Uint8Array(900_000).map((_, i) => (i * 31) % 251);
writeFileSync(path, bytes);
let pace: Pace | undefined;
const server = Bun.serve({ port: 0, fetch: (req) => rangedFile(req, path, bytes.length, { "Content-Type": "audio/mp4" }, '"e"', pace) });
afterAll(async () => {
  await server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});
const get = (range?: string) => fetch(server.url, { headers: range ? { Range: range } : {} });

describe("a paced file", () => {
  test("has the same bytes, length and range as one sent at once", async () => {
    for (const range of [undefined, "bytes=0-", "bytes=1000-1999", "bytes=899000-", "bytes=-100"]) {
      pace = undefined;
      const plain = await get(range);
      pace = { burst: 100_000, bytesPerSecond: 50_000_000 };
      const paced = await get(range);
      expect(paced.status).toBe(plain.status);
      for (const name of ["content-range", "accept-ranges", "content-type"]) expect(paced.headers.get(name)).toBe(plain.headers.get(name));
      expect(paced.headers.get("x-file-size")).toBe("900000");
      expect(Buffer.from(await paced.arrayBuffer()).equals(Buffer.from(await plain.arrayBuffer()))).toBe(true);
    }
  });

  test("comes with a first burst at once and the rest at its pace", async () => {
    pace = { burst: 320_000, bytesPerSecond: 400_000 };
    const from = performance.now();
    const reader = (await get()).body!.getReader();
    let got = 0;
    while (performance.now() - from < 500) {
      const { value, done } = await reader.read();
      if (done) break;
      got += value.byteLength;
    }
    await reader.cancel();
    expect(got).toBeGreaterThan(319_000);
    expect(got).toBeLessThan(700_000);
  });

  test("the pace is ahead of the music, and moderate", () => {
    // 192 kbit/s: three times as fast as it plays; lossless: at least half as fast again
    const m4a = { musicAt: 230_000, tagsAt: 32_649 };
    expect(playbackPace(4_800_000, 200_000, m4a).bytesPerSecond).toBe(72_000);
    expect(playbackPace(30_000_000, 240_000, null).bytesPerSecond).toBe(250_000);
    expect(playbackPace(90_000_000, 240_000, null).bytesPerSecond).toBe(562_500);
    expect(playbackPace(1_000_000, 0, m4a).bytesPerSecond).toBeGreaterThan(0);
    // what comes at once reaches past the cover and into the music; unknown layouts get plenty
    expect(playbackPace(4_800_000, 200_000, m4a).burst).toBe(230_000 + 160 * 1024);
    expect(playbackPace(30_000_000, 240_000, { musicAt: 130_000, tagsAt: null }).burst).toBe(130_000 + 375_000);
    expect(playbackPace(4_800_000, 200_000, null).burst).toBeGreaterThan(2_300_000);
  });
});

describe("what comes before the music", () => {
  const box = (type: string, ...parts: Buffer[]) => {
    const body = Buffer.concat(parts);
    const header = Buffer.alloc(8);
    header.writeUInt32BE(8 + body.length);
    header.write(type, 4, "latin1");
    return Buffer.concat([header, body]);
  };
  const file = (name: string, content: Buffer) => {
    writeFileSync(join(dir, name), content);
    return join(dir, name);
  };
  const cover = Buffer.alloc(50_000, 7);
  const ftyp = box("ftyp", Buffer.from("M4A isom"));
  const song = Buffer.concat([ftyp, box("moov", box("mvhd", Buffer.alloc(100)), box("trak", Buffer.alloc(300)), box("udta", cover)), box("mdat", Buffer.alloc(90_000, 1))]);

  test("an m4a's tags are found, and hidden on the way out whatever range is asked for", async () => {
    const at = file("cover.m4a", song);
    const head = audioHead(at, "cover")!;
    expect(song.toString("latin1", head.tagsAt!, head.tagsAt! + 4)).toBe("udta");
    expect(song.toString("latin1", head.musicAt + 4, head.musicAt + 8)).toBe("mdat");
    const expected = Buffer.from(song);
    expected.write("free", head.tagsAt!, "latin1");
    const sent = async (range?: string) =>
      Buffer.from(await rangedFile(new Request("http://x/", { headers: range ? { Range: range } : {} }), at, song.length, {}, undefined, { ...playbackPace(song.length, 5000, head) }).arrayBuffer());
    expect((await sent()).equals(expected)).toBe(true);
    // a range that starts, or ends, inside those four bytes
    const mid = head.tagsAt! + 2;
    expect((await sent(`bytes=${mid}-`)).equals(expected.subarray(mid))).toBe(true);
    expect((await sent(`bytes=0-${mid}`)).equals(expected.subarray(0, mid + 1))).toBe(true);
    // the file itself, and a copy to keep, are as they were
    expect(Buffer.from(await rangedFile(new Request("http://x/"), at, song.length, {}).arrayBuffer()).equals(song)).toBe(true);
  });

  test("a flac's music starts after its last block of metadata", () => {
    const flac = Buffer.concat([Buffer.from("fLaC"), Buffer.from([0, 0, 0, 34]), Buffer.alloc(34), Buffer.from([0x86, 0, 0, 100]), Buffer.alloc(100), Buffer.alloc(500, 9)]);
    expect(audioHead(file("a.flac", flac), "flac")).toEqual({ musicAt: 4 + 4 + 34 + 4 + 100, tagsAt: null });
  });

  test("a layout it does not know says nothing: music before the index, two tracks, not audio, cut short", () => {
    const track = box("trak", Buffer.alloc(30));
    const mdat = box("mdat", Buffer.alloc(100));
    expect(audioHead(file("late.m4a", Buffer.concat([ftyp, mdat, box("moov", track)])), "late")).toBeNull();
    expect(audioHead(file("two.m4a", Buffer.concat([ftyp, box("moov", track, track), mdat])), "two")).toBeNull();
    expect(audioHead(file("page.m4a", Buffer.from("<!doctype html><p>not a song at all")), "page")).toBeNull();
    expect(audioHead(file("short.m4a", song.subarray(0, 100)), "short")).toBeNull();
    expect(audioHead(join(dir, "gone.m4a"), "gone")).toBeNull();
  });
});
