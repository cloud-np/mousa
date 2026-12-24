/**
 * The next songs, fetched ahead (web/src/prefetch.ts): while a song plays on this device, the
 * two after it are fetched into memory, so the change of song needs no network — with the
 * screen off too, and through a minute without the server. Which songs those are first, then
 * the module itself against a fake server (no browser).
 *
 *   bun test server/test/prefetch.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { PlayerState, Track } from "../../web/src/api.ts";

function track(id: number, over: Partial<Track> = {}): Track {
  return {
    id,
    videoId: null,
    title: `Track ${id}`,
    rawTitle: null,
    artist: "Artist",
    album: null,
    durationMs: 180_000,
    filePath: `/music/${id}.flac`,
    fileName: `${id}.flac`,
    fileSize: 1000 + id,
    mime: "audio/flac",
    thumbnailUrl: null,
    artUrl: null,
    channel: null,
    source: "library",
    downloaded: true,
    addedAt: 0,
    playCount: 0,
    lastPlayedAt: null,
    ...over,
  };
}

/** A player on `queue` (tracks, or ids), at queue index `at`, in queue order unless `order` says otherwise. */
function player(queue: (number | Track)[], at: number, over: Partial<PlayerState> = {}): PlayerState {
  const items = queue.map((entry, index) => ({ index, track: typeof entry === "number" ? track(entry) : entry }));
  const playOrder = over.playOrder ?? items.map((item) => item.index);
  return {
    track: items[at]?.track ?? null,
    isPlaying: true,
    positionMs: 0,
    positionUpdatedAt: 0,
    durationMs: 180_000,
    volume: 1,
    muted: false,
    shuffle: false,
    repeat: "off",
    context: "playlist:1",
    queue: items,
    queueIndex: at,
    playOrder,
    playOrderIndex: playOrder.indexOf(at),
    updatedAt: 1,
    sessionId: "s",
    ...over,
  };
}

// ---------------------------------------------------------------- a browser, as far as prefetch.ts needs one

/** localStorage, where api.ts looks for a server token. */
const globals = globalThis as { localStorage?: Storage };
const realLocalStorage = globals.localStorage;
globals.localStorage = {
  getItem: () => null,
  setItem: () => undefined,
  removeItem: () => undefined,
  clear: () => undefined,
  key: () => null,
  length: 0,
} as Storage;

/** The server: how often each track's audio was fetched, tracks whose answer waits, and failures. */
const streamed = new Map<number, number>();
const held = new Set<number>();
const releases: (() => void)[] = [];
/** Answers with this status (once, unless `always`). */
const failing = new Map<number, { status: number; always: boolean }>();
/** The body breaks off after this many bytes (once): the connection dropped part-way. */
const cutAfter = new Map<number, number>();
/** The Range header each request for a track carried (null: none). */
const ranges = new Map<number, (string | null)[]>();
const realFetch = globalThis.fetch;

/** The file's bytes: each one its offset, so a copy pieced together from two answers can be checked. */
function fileBytes(size: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(size));
  for (let i = 0; i < size; i++) bytes[i] = i % 251;
  return bytes;
}

async function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input), "http://mousa.test");
  const stream = /^\/api\/tracks\/(\d+)\/stream$/.exec(url.pathname);
  if (!stream) return new Response("not found", { status: 404 });
  const id = Number(stream[1]);
  streamed.set(id, (streamed.get(id) ?? 0) + 1);
  if (held.has(id)) {
    await new Promise<void>((resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      releases.push(resolve);
    });
  }
  const failure = failing.get(id);
  if (failure) {
    if (!failure.always) failing.delete(id);
    return Response.json({ error: "nope" }, { status: failure.status });
  }
  const size = 1000 + id;
  const etag = `"${id}-${size}"`;
  const headers = new Headers(init.headers);
  const range = headers.get("Range");
  ranges.set(id, [...(ranges.get(id) ?? []), range]);
  const from = range && headers.get("If-Range") === etag ? Number(/^bytes=(\d+)-$/.exec(range)?.[1] ?? 0) : 0;
  const bytes = fileBytes(size).slice(from);
  const answer = {
    status: from > 0 ? 206 : 200,
    headers: {
      "Content-Type": "audio/flac",
      "Content-Length": String(bytes.byteLength),
      ETag: etag,
      ...(from > 0 ? { "Content-Range": `bytes ${from}-${size - 1}/${size}` } : {}),
    },
  };
  const cut = cutAfter.get(id);
  if (cut === undefined) return new Response(bytes, answer);
  cutAfter.delete(id);
  // the first `cut` bytes arrive, then the connection goes
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) {
        controller.error(new TypeError("the connection dropped"));
        return;
      }
      sent = true;
      controller.enqueue(bytes.slice(0, cut));
    },
  });
  return new Response(body, answer);
}

const prefetch = await import("../../web/src/prefetch.ts");
const { MAX_AHEAD_BYTES, MAX_PREFETCH_BYTES, prefetchFor, prefetchTargets, prefetchedUrl } = prefetch;
const connectivity = await import("../../web/src/connectivity.ts");
const { isPlayable, readyCopy, sourceName } = await import("../../web/src/sources.ts");
const { advanceTarget } = await import("../../web/src/audio-policy.ts");

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (condition()) return;
    await Bun.sleep(5);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const ready = (id: number) => until(() => prefetchedUrl(id) !== null, `track ${id} to be fetched ahead`);
/** Long enough for a fetch that was going to start (start delay 20 ms) to have started and landed. */
const settle = () => Bun.sleep(80);

// ---------------------------------------------------------------- which song

describe("prefetchTargets (the songs to fetch ahead)", () => {
  const none = () => false;
  const ids = (state: PlayerState | null, isStored: (id: number) => boolean = none) => prefetchTargets(state, isStored).map((t) => t.id);

  test("the two songs that play after this one, soonest first, in play order", () => {
    expect(ids(player([1, 2, 3, 4], 0))).toEqual([2, 3]);
    // shuffled: the order they will play in, not the queue's
    expect(ids(player([1, 2, 3, 4], 0, { shuffle: true, playOrder: [0, 3, 1, 2] }))).toEqual([4, 2]);
  });

  test("a song whose file is missing is passed over, as the engine passes it over", () => {
    expect(ids(player([track(1), track(2, { missing: true }), track(3), track(4)], 0))).toEqual([3, 4]);
  });

  test("after the last song nothing — unless repeat all goes round to the first", () => {
    expect(ids(player([1, 2, 3], 2))).toEqual([]);
    expect(ids(player([1, 2, 3], 1))).toEqual([3]);
    expect(ids(player([1, 2, 3], 2, { repeat: "all" }))).toEqual([1, 2]);
  });

  test("nothing when repeat one plays this song again; the same file coming next is not fetched (the engine seeks back)", () => {
    expect(ids(player([1, 2], 0, { repeat: "one" }))).toEqual([]);
    expect(ids(player([1, 1, 2], 0))).toEqual([2]);
    expect(ids(player([1], 0, { repeat: "all" }))).toEqual([]);
  });

  test("not a downloaded song (its copy is ready), nor a file too big to hold in memory — the other one still is", () => {
    expect(ids(player([1, 2, 3], 0), (id) => id === 2)).toEqual([3]);
    expect(ids(player([track(1), track(2, { fileSize: MAX_PREFETCH_BYTES + 1 }), track(3)], 0))).toEqual([3]);
    expect(ids(player([track(1), track(2, { fileSize: MAX_PREFETCH_BYTES }), track(3)], 0))).toEqual([2]);
  });

  test("the second song comes along only while the two fit in memory together", () => {
    const half = Math.floor(MAX_AHEAD_BYTES / 2);
    expect(ids(player([track(1), track(2, { fileSize: half }), track(3, { fileSize: half })], 0))).toEqual([2, 3]);
    expect(ids(player([track(1), track(2, { fileSize: half + 1 }), track(3, { fileSize: half })], 0))).toEqual([2]);
  });

  test("nothing with nothing loaded", () => {
    expect(ids(null)).toEqual([]);
    expect(ids(player([], 0))).toEqual([]);
  });
});

// ---------------------------------------------------------------- the module

describe("fetching ahead", () => {
  beforeAll(() => {
    globalThis.fetch = fakeFetch as typeof fetch;
    prefetch.setPrefetchDelays({ startMs: 20, retryMs: [20] });
  });

  afterAll(() => {
    prefetchFor(null, false);
    for (const release of releases) release();
    globalThis.fetch = realFetch;
    globals.localStorage = realLocalStorage;
  });

  test("a song playing here gets the two after it fetched into memory, the next one first, once each, typed for Safari", async () => {
    const state = player([501, 502, 503, 504], 0);
    prefetchFor(state, true);
    // the song that just started has the connection to itself first
    expect(streamed.get(502)).toBeUndefined();
    await ready(502);
    // one at a time: the song after it follows
    await ready(503);
    prefetchFor(state, true);
    prefetchFor({ ...state, positionMs: 30_000 }, true);
    await settle();
    expect(streamed.get(502)).toBe(1);
    expect(streamed.get(503)).toBe(1);
    expect(streamed.get(501)).toBeUndefined();
    expect(streamed.get(504)).toBeUndefined();
    const blob = await (await realFetch(prefetchedUrl(502) as string)).blob();
    expect(blob.size).toBe(1502);
    expect(blob.type).toBe("audio/flac");
  });

  test("moving on: a song fetched ahead is kept while it plays, the next ones are fetched, and it goes after", async () => {
    prefetchFor(player([501, 502, 503, 504], 1), true);
    expect(prefetchedUrl(502)).not.toBeNull();
    expect(prefetchedUrl(503)).not.toBeNull();
    await ready(504);
    prefetchFor(player([501, 502, 503, 504], 2), true);
    expect(prefetchedUrl(502)).toBeNull();
    expect(prefetchedUrl(503)).not.toBeNull();
    expect(prefetchedUrl(504)).not.toBeNull();
    // the song before the last: only the last one follows, and it is here already
    await settle();
    expect(streamed.get(501)).toBeUndefined();
    expect(streamed.get(504)).toBe(1);
  });

  test("a remote control, a paused player or a server out of reach fetches nothing", async () => {
    const state = player([541, 542, 543], 0);
    prefetchFor(state, false);
    await settle();
    prefetchFor({ ...state, isPlaying: false }, true);
    await settle();
    connectivity.reportServerDown();
    try {
      prefetchFor(state, true);
      await settle();
      expect(streamed.get(542)).toBeUndefined();
    } finally {
      connectivity.reportServerOk();
    }
    // the server answers again: the song comes
    await ready(542);
    expect(streamed.get(542)).toBe(1);
    // and another device taking playback over lets the copies go
    prefetchFor(state, false);
    expect(prefetchedUrl(542)).toBeNull();
  });

  test("a run of skips fetches nothing for the songs skipped past", async () => {
    const queue = [551, 552, 553, 554, 555];
    prefetchFor(player(queue, 0), true);
    prefetchFor(player(queue, 1), true);
    prefetchFor(player(queue, 2), true);
    await ready(554);
    await ready(555);
    expect(streamed.get(552)).toBeUndefined();
    expect(streamed.get(553)).toBeUndefined();
  });

  test("nothing is fetched ahead until the song playing makes a sound", async () => {
    const state = player([901, 902, 903], 0);
    prefetchFor(state, true, true);
    await settle();
    expect(streamed.get(902)).toBeUndefined();
    prefetch.songSounds();
    await ready(902);
  });

  test("a fetch under way makes room for a song that has yet to sound, and goes on after it", async () => {
    held.add(912);
    const queue = [911, 912, 913];
    prefetchFor(player(queue, 1), true, true); // 912 streams, and has not started
    prefetchFor(player(queue, 0), true);
    await until(() => streamed.get(912) === 1, "the fetch of 912 to start");
    prefetchFor(player(queue, 0), true, true);
    held.delete(912);
    await settle();
    expect(prefetchedUrl(912)).toBeNull();
    prefetch.songSounds();
    await ready(912);
    expect(streamed.get(912)).toBe(2);
  });

  test("the queue moving on mid-fetch drops that fetch for the new next song", async () => {
    held.add(562);
    const queue = [561, 562, 563, 564, 565];
    prefetchFor(player(queue, 0), true);
    await until(() => streamed.get(562) === 1, "the fetch of 562 to start");
    // a song chosen elsewhere: 564 plays, 565 is next
    prefetchFor(player(queue, 3), true);
    await ready(565);
    for (const release of releases.splice(0)) release();
    held.clear();
    await settle();
    expect(prefetchedUrl(562)).toBeNull();
    expect(streamed.get(562)).toBe(1);
  });

  // The bug this module is for: on a locked phone the reachability probe often fails (the radio
  // and the tailnet waking up take longer than it waits), and with the server taken for out of
  // reach a song that is not downloaded is not playable — so at the end of a song the engine
  // found nothing to move on to, and stopped. A song fetched ahead plays all the same.
  test("the end of a song with the server wrongly taken for out of reach: the song fetched ahead plays (sources.ts)", async () => {
    const state = player([591, 592, 593, 594], 0);
    prefetchFor(state, true);
    await ready(592);
    await ready(593);
    connectivity.reportServerDown();
    try {
      expect(readyCopy(592)).toEqual({ url: prefetchedUrl(592) as string, from: "prefetch" });
      expect(sourceName(592)).toBe("prefetch");
      // what the engine moves on to when 591 ends (audio.ts advanceLocally)
      expect(advanceTarget(state, "ended", isPlayable)?.item.track.id).toBe(592);
      // and the one after it is in memory too: two songs' worth of time without the server
      expect(advanceTarget({ ...state, track: state.queue[1]!.track, queueIndex: 1, playOrderIndex: 1 }, "ended", isPlayable)?.item.track.id).toBe(593);
      // one not fetched ahead (nor downloaded) has no source with the server out of reach
      expect(isPlayable(state.queue[3]!)).toBe(false);
      expect(sourceName(594)).toBe("none");
    } finally {
      connectivity.reportServerOk();
    }
    // reachable, it streams
    expect(isPlayable(state.queue[3]!)).toBe(true);
    expect(sourceName(594)).toBe("stream");
    prefetchFor(null, false);
  });

  test("the server going out of reach does not throw away a fetch that is still coming in", async () => {
    held.add(602);
    prefetchFor(player([601, 602], 0), true);
    await until(() => streamed.get(602) === 1, "the fetch of 602 to start");
    connectivity.reportServerDown();
    try {
      for (const release of releases.splice(0)) release();
      held.clear();
      await ready(602);
      expect(streamed.get(602)).toBe(1);
    } finally {
      connectivity.reportServerOk();
    }
    prefetchFor(null, false);
  });

  test("a failed fetch is tried again — for as long as the song is coming up; a file gone from the server is not (it streams, and is skipped, as before)", async () => {
    failing.set(572, { status: 500, always: false });
    prefetchFor(player([571, 572], 0), true);
    await ready(572);
    expect(streamed.get(572)).toBe(2);

    // a burst of failures (a phone between two networks) used to end in "gave up": it streamed
    // at the end of the song after all. Now it is still asked for when the burst is over.
    failing.set(576, { status: 500, always: true });
    prefetchFor(player([575, 576], 0), true);
    await until(() => (streamed.get(576) ?? 0) >= 8, "eight attempts at 576");
    expect(prefetchedUrl(576)).toBeNull();
    failing.delete(576);
    await ready(576);

    // while the next song sits out a wait, the one after it is fetched
    failing.set(578, { status: 500, always: true });
    prefetchFor(player([577, 578, 579], 0), true);
    await ready(579);
    expect(prefetchedUrl(578)).toBeNull();
    failing.delete(578);
    await ready(578);

    failing.set(582, { status: 404, always: true });
    prefetchFor(player([581, 582], 0), true);
    await until(() => streamed.get(582) === 1, "the fetch of 582");
    await settle();
    expect(streamed.get(582)).toBe(1);
    expect(prefetchedUrl(582)).toBeNull();
  });

  test("a fetch that breaks off part-way goes on from where it stopped (a Range request), and the copy is whole", async () => {
    cutAfter.set(612, 700);
    prefetchFor(player([611, 612], 0), true);
    await ready(612);
    expect(ranges.get(612)).toEqual([null, "bytes=700-"]);
    const copy = new Uint8Array(await (await realFetch(prefetchedUrl(612) as string)).arrayBuffer());
    expect(copy.byteLength).toBe(1612);
    expect(copy).toEqual(fileBytes(1612));
    prefetchFor(null, false);
  });
});
