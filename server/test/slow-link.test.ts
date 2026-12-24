/**
 * Changing songs on a phone's slow link, as it was reported broken: in a playlist that is not
 * downloaded, skip through ten songs, and the player stays silent on the one landed on, swaps to
 * a downloaded song and back, or ends on another one altogether.
 *
 * The other tests could not see it: they run on a link where every answer is immediate, with
 * songs that have no cover in them. So here the real client, in a real browser, talks to the real
 * server through a slow link that is one queue, as a phone's is: what was sent for a song goes
 * out in front of everything after it, wanted or not. The songs carry a cover (Chrome reads far
 * past one before it plays), and a few of them are downloaded (what the player fled to).
 *
 *   bun test server/test/slow-link.test.ts
 *
 * Needs ffmpeg and Chromium/Chrome ($CHROME, on PATH, or Playwright's); skipped without them.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Socket } from "bun";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Browser, Page } from "./e2e-web.ts";

const LINK_KBIT = 2500;
const LINK_DELAY_MS = 60;
/** What a proxy and the kernel take for a connection ahead of a slow link. */
const SEND_BUFFER = 1024 * 1024;
/** The song landed on is heard within this (without a cover's 2 MB, and nothing in front of it: 3 s). */
const SOUND_WITHIN_MS = 9_000;
/** How long it is watched after that: the late answers used to come in one by one. */
const WATCH_MS = 6_000;
const SONGS = 40;

function findChrome(): string | null {
  for (const name of [process.env.CHROME, "chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "brave", "brave-browser"]) {
    const found = name && Bun.which(name);
    if (found) return found;
  }
  try {
    const cache = join(homedir(), ".cache/ms-playwright");
    const [found] = [...new Bun.Glob("chromium-*/chrome-linux*/chrome").scanSync({ cwd: cache, absolute: true })].sort().reverse();
    return found ?? null;
  } catch {
    return null;
  }
}

const chrome = findChrome();
const READY = chrome !== null && !!Bun.which("ffmpeg");
if (!READY) console.warn("slow-link.test.ts SKIPPED: it needs ffmpeg and Chromium (set CHROME=/path/to/chrome)");

/** A TCP relay to `port` whose way down is one queue at `kbit`; 0 lets everything straight through. */
function slowLink(port: number) {
  type Data = { up: Socket<Data> | null; down: Socket<Data> | null; early: Uint8Array[]; queued: number; out: Uint8Array[]; ended: boolean };
  let kbit = 0;
  let queue: { data: Data; bytes: Uint8Array }[] = [];
  let credit = 0;
  let last = performance.now();

  const flush = (data: Data): void => {
    while (data.down && data.out.length > 0) {
      const bytes = data.out[0]!;
      const sent = Math.max(0, data.down.write(bytes));
      if (sent < bytes.length) {
        data.out[0] = bytes.subarray(sent);
        return;
      }
      data.out.shift();
    }
    if (data.ended && data.queued === 0 && data.out.length === 0) data.down?.end();
  };
  const arrive = (data: Data, bytes: Uint8Array): void => {
    const land = () => {
      data.queued -= bytes.length;
      if (data.queued < SEND_BUFFER) data.up?.resume();
      if (!data.down) return; // cancelled meanwhile: it has taken up the link all the same
      data.out.push(bytes);
      flush(data);
    };
    if (kbit > 0) setTimeout(land, LINK_DELAY_MS);
    else land();
  };
  const timer = setInterval(() => {
    const now = performance.now();
    const rate = kbit > 0 ? kbit / 8 : Number.POSITIVE_INFINITY; // bytes a millisecond
    credit = kbit > 0 ? Math.min(credit + (now - last) * rate, rate * 50) : Number.MAX_SAFE_INTEGER;
    last = now;
    while (queue.length > 0 && credit > 0) {
      const head = queue[0]!;
      const n = Math.min(head.bytes.length, Math.max(1, Math.floor(credit)));
      credit -= n;
      arrive(head.data, head.bytes.subarray(0, n));
      if (n === head.bytes.length) queue.shift();
      else head.bytes = head.bytes.subarray(n);
    }
  }, 5);

  const listener = Bun.listen<Data>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(down) {
        const data: Data = { up: null, down, early: [], queued: 0, out: [], ended: false };
        down.data = data;
        void Bun.connect<Data>({
          hostname: "127.0.0.1",
          port,
          data,
          socket: {
            open(up) {
              data.up = up;
              if (!data.down) return void up.end();
              for (const bytes of data.early.splice(0)) up.write(bytes);
            },
            data(up, chunk) {
              data.queued += chunk.length;
              queue.push({ data, bytes: new Uint8Array(chunk) });
              if (data.queued >= SEND_BUFFER) up.pause();
            },
            close() {
              data.ended = true;
              flush(data);
            },
            error: () => undefined,
          },
        }).catch(() => down.end());
      },
      data({ data }, chunk) {
        const bytes = new Uint8Array(chunk);
        setTimeout(() => (data.up ? data.up.write(bytes) : data.early.push(bytes)), kbit > 0 ? LINK_DELAY_MS : 0);
      },
      drain: ({ data }) => flush(data),
      close({ data }) {
        data.down = null;
        data.up?.end();
      },
      error: () => undefined,
    },
  });
  return {
    port: listener.port,
    set(speed: number) {
      kbit = speed;
      credit = 0;
    },
    /** Resolves once nothing waits on the link. */
    async quiet() {
      while (queue.length > 0) await Bun.sleep(50);
    },
    stop() {
      clearInterval(timer);
      queue = [];
      listener.stop(true);
    },
  };
}

describe.skipIf(!READY)("changing songs on a slow link", () => {
  const dir = READY ? mkdtempSync(join(tmpdir(), "mousa-slow-link-")) : "";
  const browser = new Browser();
  let server: Bun.Subprocess;
  let link: ReturnType<typeof slowLink>;
  let page: Page;
  /** The songs, in the order of the playlist; every ninth is downloaded. */
  let ids: number[] = [];

  const act = (action: string, data: Record<string, unknown>) =>
    page.eval(`const b = document.createElement('button'); b.dataset.action = ${JSON.stringify(action)}; Object.assign(b.dataset, ${JSON.stringify(data)});
      document.querySelector('#view').append(b); b.click(); b.remove();`);
  const tap = (index: number) => () => act("play-from-row", { id: String(ids[index]) });
  const press = (action: "next" | "previous") => () => page.eval(`document.querySelector('[data-action="${action}"]').click()`);

  interface Entry {
    at: number;
    line: string;
  }
  /** The app's own account of what it did: the playback log. */
  const entries = async (): Promise<Entry[]> =>
    (await page.eval<string>("return window.mousaPlaybackLog()")).split("\n").flatMap((line) => {
      const time = /\d{4}-\d\d-\d\dT[\d:.]+Z/.exec(line)?.[0];
      return time ? [{ at: Date.parse(time), line: line.slice(line.indexOf(time) + time.length + 1) }] : [];
    });

  /** Do the presses, `gapMs` apart, and check that the song at `index` is the one that plays, and goes on playing. */
  async function landsOn(index: number, presses: (() => Promise<unknown>)[], gapMs: number): Promise<void> {
    const wanted = ids[index]!;
    const from = Date.now();
    let last = from;
    for (const go of presses) {
      last = Date.now();
      await go();
      await Bun.sleep(gapMs);
    }
    const sounds = ({ at, line }: Entry) => at >= last && line.startsWith(`playing track=${wanted} `);
    while (Date.now() - last < SOUND_WITHIN_MS && !(await entries()).some(sounds)) await Bun.sleep(100);
    await Bun.sleep(WATCH_MS);
    const log = (await entries()).filter(({ at }) => at >= from - 20);
    const story = `wanted ${wanted}, last press at ${last - from} ms\n${log.map(({ at, line }) => `${at - from} ms ${line}`).join("\n")}`;
    const others = log.filter(({ at, line }) => at > last + 20 && /^load track=/.test(line) && !line.startsWith(`load track=${wanted} `));
    expect(others.map(({ line }) => line), `it went to another song by itself: ${story}`).toEqual([]);
    expect(log.filter(({ line }) => line.startsWith("server-unreachable")).length, `slow was taken for offline: ${story}`).toBe(0);
    expect(log.some(sounds), `it was not heard within ${SOUND_WITHIN_MS} ms: ${story}`).toBe(true);
    expect((await page.api<any>("/api/player")).track?.id, `the server is on another song: ${story}`).toBe(wanted);
  }

  beforeAll(async () => {
    const music = join(dir, "music");
    mkdirSync(music);
    const ffmpeg = async (...args: string[]) => {
      const proc = Bun.spawn(["ffmpeg", "-v", "error", "-y", ...args], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
      if ((await proc.exited) !== 0) throw new Error(`ffmpeg: ${await new Response(proc.stderr).text()}`);
    };
    // as yt-dlp makes them: AAC at 256 kbit/s, the index in front, a cover inside
    const cover = join(dir, "cover.jpg");
    await ffmpeg("-f", "lavfi", "-i", "testsrc2=s=640x640,noise=alls=30", "-frames:v", "1", "-q:v", "12", cover);
    const song = join(dir, "song.m4a");
    await ffmpeg(
      ...["-f", "lavfi", "-i", "anoisesrc=d=100:a=0.1", "-i", cover, "-map", "0", "-map", "1", "-c:a", "aac", "-b:a", "256k"],
      ...["-c:v", "copy", "-disposition:v:0", "attached_pic", "-movflags", "+faststart", song],
    );
    for (let i = 1; i <= SONGS; i++) copyFileSync(song, join(music, `Tester - Song ${String(i).padStart(2, "0")}.m4a`));

    // a free port: taken by a server of our own for a moment
    const probe = Bun.serve({ port: 0, fetch: () => new Response() });
    const port = probe.port!;
    await probe.stop(true);
    link = slowLink(port);
    const base = `http://localhost:${link.port}`;
    server = Bun.spawn([process.execPath, "run", "server/src/index.ts"], {
      cwd: join(import.meta.dir, "../.."),
      env: {
        ...process.env,
        MOUSA_DATA_DIR: join(dir, "data"),
        MOUSA_MUSIC_DIR: music,
        MOUSA_PORT: String(port),
        MOUSA_PUBLIC_URL: base,
        MOUSA_REQUIRE_LOGIN: "0",
        MOUSA_GENRE_LOOKUP: "0",
      },
      stdout: Bun.file(join(dir, "server.log")),
      stderr: Bun.file(join(dir, "server.log")),
    });
    const library = () => fetch(`http://127.0.0.1:${port}/api/tracks?limit=500`).then((r) => r.json() as Promise<{ tracks: { id: number; title: string }[] }>);
    for (const until = Date.now() + 30_000; ; await Bun.sleep(200)) {
      const tracks = (await library().catch(() => null))?.tracks ?? [];
      if (tracks.length === SONGS) {
        ids = tracks.sort((a, b) => a.title.localeCompare(b.title)).map((track) => track.id);
        break;
      }
      if (Date.now() > until) throw new Error(`the server has ${tracks.length} of ${SONGS} songs: ${await Bun.file(join(dir, "server.log")).text()}`);
    }

    // (--no-sandbox: it opens nothing but this server, and some systems allow no other way)
    await browser.launch(join(dir, "profile"), chrome!, ["--no-sandbox"]);
    page = new Page(browser, await browser.newPage(`${base}/`, { width: 390, height: 844, mobile: true }));
    await page.ready();
    const post = (body: unknown): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const { id: playlist } = await page.api<any>("/api/playlists", post({ name: "Slow" }));
    await page.api(`/api/playlists/${playlist}/tracks`, post({ trackIds: ids }));
    const stored = ids.filter((_, index) => index % 9 === 8);
    for (const id of stored) await act("download-track", { id: String(id) });
    await page.waitFor(
      `indexedDB.databases().then(async (list) => {
        for (const { name } of list) {
          const db = await new Promise((done) => { const open = indexedDB.open(name); open.onsuccess = () => done(open.result); open.onerror = () => done(null); });
          if (!db) continue;
          for (const store of db.objectStoreNames) {
            const count = await new Promise((done) => { const all = db.transaction(store).objectStore(store).count(); all.onsuccess = () => done(all.result); all.onerror = () => done(0); });
            if (count >= ${stored.length}) { db.close(); return true; }
          }
          db.close();
        }
        return false;
      })`,
      30_000,
      "the downloads",
    );
    await Bun.sleep(1000);
    await page.eval(`location.hash = '#/playlist/${playlist}'`);
    await act("open-playlist", { id: String(playlist) });
    await page.waitFor("document.querySelectorAll('#view .track-row').length > 15", 15_000, "the playlist");
    link.set(LINK_KBIT);
    await tap(0)();
    await Bun.sleep(4000);
  }, 90_000);

  afterAll(async () => {
    await browser.close().catch(() => undefined);
    server?.kill();
    await server?.exited;
    link?.stop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("ten songs skipped, one after the other: the one landed on plays", async () => {
    await landsOn(10, Array(10).fill(press("next")), 500);
  }, 60_000);

  test("another song tapped, then five skipped before the server has answered", async () => {
    await link.quiet();
    await landsOn(25, [tap(20), ...Array(5).fill(press("next"))], 500);
  }, 60_000);

  test("back and forth", async () => {
    await link.quiet();
    await landsOn(29, ["next", "next", "previous", "next", "next", "previous", "next", "next"].map((key) => press(key as "next" | "previous")), 900);
  }, 60_000);

  test("one song tapped after another", async () => {
    await link.quiet();
    await landsOn(37, [2, 30, 5, 21, 14, 37].map(tap), 900);
  }, 60_000);
});
