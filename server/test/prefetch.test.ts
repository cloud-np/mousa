/**
 * The next song, fetched ahead (web/src/prefetch.ts): while a song plays on this device, the
 * one after it is fetched into memory, so the change of song needs no network — with the
 * screen off too. Which song that is first, then the module itself against a fake server (no
 * browser).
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
const realFetch = globalThis.fetch;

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
  return new Response(new Uint8Array(size), { headers: { "Content-Type": "audio/flac", "Content-Length": String(size) } });
}

const prefetch = await import("../../web/src/prefetch.ts");
const { MAX_PREFETCH_BYTES, prefetchFor, prefetchTarget, prefetchedUrl } = prefetch;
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

describe("prefetchTarget (the song to fetch ahead)", () => {
  const none = () => false;

  test("the song that plays when this one ends: the next in play order", () => {
    expect(prefetchTarget(player([1, 2, 3], 0), none)?.id).toBe(2);
    // shuffled: the next in the order dealt, not in the list
    expect(prefetchTarget(player([1, 2, 3], 0, { shuffle: true, playOrder: [0, 2, 1] }), none)?.id).toBe(3);
  });

  test("a song whose file is missing is passed over, as the engine passes it over", () => {
    expect(prefetchTarget(player([track(1), track(2, { missing: true }), track(3)], 0), none)?.id).toBe(3);
  });

  test("after the last song nothing — unless repeat all goes round to the first", () => {
    expect(prefetchTarget(player([1, 2, 3], 2), none)).toBeNull();
    expect(prefetchTarget(player([1, 2, 3], 2, { repeat: "all" }), none)?.id).toBe(1);
  });

  test("nothing when repeat one plays this song again, or the same file comes next (the engine seeks back)", () => {
    expect(prefetchTarget(player([1, 2], 0, { repeat: "one" }), none)).toBeNull();
    expect(prefetchTarget(player([1, 1, 2], 0), none)).toBeNull();
    expect(prefetchTarget(player([1], 0, { repeat: "all" }), none)).toBeNull();
  });

  test("nothing for a downloaded song (its copy is ready) or a file too big to hold in memory", () => {
    expect(prefetchTarget(player([1, 2], 0), (id) => id === 2)).toBeNull();
    expect(prefetchTarget(player([track(1), track(2, { fileSize: MAX_PREFETCH_BYTES + 1 })], 0), none)).toBeNull();
  });

  test("nothing with nothing loaded", () => {
    expect(prefetchTarget(player([1, 2], 0, { track: null }), none)).toBeNull();
    expect(prefetchTarget(null, none)).toBeNull();
  });
});

// ---------------------------------------------------------------- the module

describe("fetching ahead", () => {
  beforeAll(() => {
    globalThis.fetch = fakeFetch as typeof fetch;
    prefetch.setPrefetchDelays({ startMs: 20, retryMs: [20, 20] });
  });

  afterAll(() => {
    prefetchFor(null, false);
    for (const release of releases) release();
    globalThis.fetch = realFetch;
    globals.localStorage = realLocalStorage;
  });

  test("a song playing here gets the next one fetched into memory, once, typed for Safari", async () => {
    const state = player([501, 502, 503], 0);
    prefetchFor(state, true);
    // the song that just started has the connection to itself first
    expect(streamed.get(502)).toBeUndefined();
    await ready(502);
    prefetchFor(state, true);
    prefetchFor({ ...state, positionMs: 30_000 }, true);
    await settle();
    expect(streamed.get(502)).toBe(1);
    expect(streamed.get(501)).toBeUndefined();
    expect(streamed.get(503)).toBeUndefined();
    const blob = await (await realFetch(prefetchedUrl(502) as string)).blob();
    expect(blob.size).toBe(1502);
    expect(blob.type).toBe("audio/flac");
  });

  test("moving on: the song fetched ahead is kept while it plays, the one after it is fetched, and it goes after", async () => {
    prefetchFor(player([501, 502, 503], 1), true);
    expect(prefetchedUrl(502)).not.toBeNull();
    await ready(503);
    prefetchFor(player([501, 502, 503], 2), true);
    expect(prefetchedUrl(502)).toBeNull();
    expect(prefetchedUrl(503)).not.toBeNull();
    // the last song: nothing after it
    await settle();
    expect(streamed.get(501)).toBeUndefined();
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
    const queue = [551, 552, 553, 554];
    prefetchFor(player(queue, 0), true);
    prefetchFor(player(queue, 1), true);
    prefetchFor(player(queue, 2), true);
    await ready(554);
    expect(streamed.get(552)).toBeUndefined();
    expect(streamed.get(553)).toBeUndefined();
  });

  test("the queue moving on mid-fetch drops that fetch for the new next song", async () => {
    held.add(562);
    const queue = [561, 562, 563, 564];
    prefetchFor(player(queue, 0), true);
    await until(() => streamed.get(562) === 1, "the fetch of 562 to start");
    // a song chosen elsewhere: 563 plays, 564 is next
    prefetchFor(player(queue, 2), true);
    await ready(564);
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
    const state = player([591, 592, 593], 0);
    prefetchFor(state, true);
    await ready(592);
    connectivity.reportServerDown();
    try {
      expect(readyCopy(592)).toEqual({ url: prefetchedUrl(592) as string, from: "prefetch" });
      expect(sourceName(592)).toBe("prefetch");
      // what the engine moves on to when 591 ends (audio.ts advanceLocally)
      expect(advanceTarget(state, "ended", isPlayable)?.item.track.id).toBe(592);
      // one not fetched ahead (nor downloaded) has no source with the server out of reach
      expect(isPlayable(state.queue[2]!)).toBe(false);
      expect(sourceName(593)).toBe("none");
    } finally {
      connectivity.reportServerOk();
    }
    // reachable, it streams
    expect(isPlayable(state.queue[2]!)).toBe(true);
    expect(sourceName(593)).toBe("stream");
    prefetchFor(null, false);
  });

  test("a failed fetch is tried again; a file gone from the server is not (it streams, and is skipped, as before)", async () => {
    failing.set(572, { status: 500, always: false });
    prefetchFor(player([571, 572], 0), true);
    await ready(572);
    expect(streamed.get(572)).toBe(2);

    failing.set(582, { status: 404, always: true });
    prefetchFor(player([581, 582], 0), true);
    await until(() => streamed.get(582) === 1, "the fetch of 582");
    await settle();
    expect(streamed.get(582)).toBe(1);
    expect(prefetchedUrl(582)).toBeNull();
  });
});
