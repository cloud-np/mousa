/**
 * Downloads to this device (web/src/offline.ts): only what someone asks for — a playlist's
 * "Download all", a song's "Download" — and each song once, whatever lists hold it. The pure
 * rules first, then the download manager itself against an in-memory store and a fake server
 * (no browser).
 *
 *   bun test server/test/offline-downloads.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { PlayerState, Track } from "../../web/src/api.ts";
import type { AudioMeta } from "../../web/src/local-db.ts";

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

const tracks = (...ids: number[]) => ids.map((id) => track(id));

/** A player on `queue` (track ids), at queue index `at`. */
function player(queue: number[], at: number): PlayerState {
  const items = queue.map((id, index) => ({ index, track: track(id) }));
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
    playOrder: items.map((item) => item.index),
    playOrderIndex: at,
    updatedAt: 1,
    sessionId: "s",
  };
}

// ---------------------------------------------------------------- a browser, as far as offline.ts needs one

/** localStorage, where offline.ts keeps its queue: in place before it is imported. */
const storage = new Map<string, string>();
const globals = globalThis as { localStorage?: Storage };
const realLocalStorage = globals.localStorage;
globals.localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, String(value)),
  removeItem: (key: string) => void storage.delete(key),
  clear: () => storage.clear(),
  key: (index: number) => [...storage.keys()][index] ?? null,
  get length() {
    return storage.size;
  },
} as Storage;

/** IndexedDB's audio stores. */
const metas = new Map<number, AudioMeta>();
const blobs = new Map<number, Blob>();

/** The server: how often each track's audio was fetched, and tracks whose answer waits. */
const streamed = new Map<number, number>();
const held = new Set<number>();
const releases: (() => void)[] = [];
const realFetch = globalThis.fetch;

async function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input), "http://mousa.test");
  const stream = /^\/api\/tracks\/(\d+)\/stream$/.exec(url.pathname);
  if (stream) {
    const id = Number(stream[1]);
    streamed.set(id, (streamed.get(id) ?? 0) + 1);
    if (held.has(id)) {
      await new Promise<void>((resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        releases.push(resolve);
      });
    }
    const size = 1000 + id;
    return new Response(new Uint8Array(size), {
      headers: { "Content-Type": "audio/flac", "Content-Length": String(size), ETag: `"${id}-${size}-1"` },
    });
  }
  const one = /^\/api\/tracks\/(\d+)$/.exec(url.pathname);
  if (one) return Response.json(track(Number(one[1]), { title: `Server's ${one[1]}` }));
  if (url.pathname === "/api/sync/manifest") return Response.json({ playlists: [], tracks: [] });
  return new Response("not found", { status: 404 });
}

// legacy: stored by the old automatic downloads; 91: downloaded; 92: queued in the last visit
metas.set(90, { id: 90, size: 1090, mime: "audio/flac", savedAt: 1 });
blobs.set(90, new Blob([new Uint8Array(1090)]));
metas.set(91, { id: 91, size: 1091, mime: "audio/flac", savedAt: 1, pinned: true, track: track(91) });
blobs.set(91, new Blob([new Uint8Array(1091)]));
storage.set("mousa.downloads.queue", "[92]");
storage.set("mousa.offline.settings", '{"autoDownload":true}');
storage.set("mousa.offline.removed", "[5]");

const { localDb } = await import("../../web/src/local-db.ts");
Object.assign(localDb, {
  available: async () => true,
  audioMeta: async () => [...metas.values()],
  audioBlob: async (id: number) => blobs.get(id) ?? null,
  putAudio: async (meta: AudioMeta, blob: Blob) => {
    metas.set(meta.id, meta);
    blobs.set(meta.id, blob);
  },
  deleteAudios: async (ids: readonly number[]) => {
    for (const id of ids) {
      metas.delete(id);
      blobs.delete(id);
    }
  },
  clearAudio: async () => {
    metas.clear();
    blobs.clear();
  },
  getSnapshot: async () => null,
  putSnapshot: async () => undefined,
});
const offline = await import("../../web/src/offline.ts");
const { enqueue, isCached, isLegacyCache, isQueued, listDownloadState, bodyComplete } = offline;

/** Wait for a condition offline.ts reaches on its own (a download landing, the queue emptying). */
async function until(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (condition()) return;
    await Bun.sleep(5);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const drained = () => until(() => offline.offlineStats().queuedCount === 0 && !offline.offlineStats().downloading, "the queue to empty");
const downloadingNow = (id: number) => until(() => offline.offlineStats().downloading?.trackId === id, `track ${id} to download`);
const onDevice = (list: Track[]) => listDownloadState(list, isCached, isQueued);
const savedQueue = () => JSON.parse(storage.get("mousa.downloads.queue") ?? "null") as number[];

// ---------------------------------------------------------------- the pure rules

describe("listDownloadState (a playlist's Download button)", () => {
  test("counts each song once: downloaded, waiting, and how many could be here", () => {
    const stored = new Set([1, 2]);
    const queued = new Set([3]);
    const list = [...tracks(1, 2, 3, 4), track(2)];
    expect(listDownloadState(list, (id) => stored.has(id), (id) => queued.has(id))).toEqual({ total: 4, stored: 2, queued: 1 });
  });

  test("a song whose file is missing on the server counts only when it is downloaded (it plays from here)", () => {
    const list = [track(1, { missing: true }), track(2, { missing: true }), track(3)];
    expect(listDownloadState(list, (id) => id === 1, () => false)).toEqual({ total: 2, stored: 1, queued: 0 });
  });
});

describe("enqueue", () => {
  const none = () => false;

  test("a song in two playlists is queued once", () => {
    const first = enqueue([], tracks(1, 2, 3), none);
    const second = enqueue(first.queue, tracks(3, 4), none);
    expect(second.queue).toEqual([1, 2, 3, 4]);
    expect(second.added).toEqual([4]);
  });

  test("downloaded songs, missing files and repeats are left out", () => {
    const { queue, added } = enqueue([], [track(1), track(2, { missing: true }), track(3), track(3)], (id) => id === 1);
    expect(queue).toEqual([3]);
    expect(added).toEqual([3]);
  });

  test("`first` puts the asked songs ahead, the already queued ones with them", () => {
    expect(enqueue([1, 2, 3], tracks(9), none, { first: true })).toEqual({ queue: [9, 1, 2, 3], added: [9] });
    expect(enqueue([1, 2, 3], tracks(3, 8), none, { first: true })).toEqual({ queue: [3, 8, 1, 2], added: [8] });
  });
});

describe("isLegacyCache", () => {
  test("only rows marked as downloaded by someone are downloads", () => {
    expect(isLegacyCache({})).toBe(true);
    expect(isLegacyCache({ pinned: true })).toBe(false);
  });
});

describe("downloaded file checks", () => {
  test("a body is judged by the answer's length, not the database's (stale after a retag)", () => {
    expect(bodyComplete(5000, 5000)).toBe(true);
    expect(bodyComplete(3000, 5000)).toBe(false);
  });

  test("without a length, anything that arrived counts", () => {
    expect(bodyComplete(10, null)).toBe(true);
    expect(bodyComplete(0, null)).toBe(false);
  });
});

// ---------------------------------------------------------------- the download manager

describe("the download manager", () => {
  beforeAll(async () => {
    globalThis.fetch = fakeFetch as typeof fetch;
    offline.startOffline("account-1");
    await until(() => isCached(91), "the stored list to load");
  });

  afterAll(() => {
    offline.startOffline(null);
    for (const release of releases) release();
    globalThis.fetch = realFetch;
    globals.localStorage = realLocalStorage;
  });

  test("at load, what the old automatic downloads stored goes; downloads and the queue left from last time stay", async () => {
    await until(() => !metas.has(90), "the old cache to be deleted");
    expect(isCached(90)).toBe(false);
    expect(isCached(91)).toBe(true);
    expect(isQueued(92)).toBe(true);
    expect(storage.has("mousa.offline.settings")).toBe(false);
    expect(storage.has("mousa.offline.removed")).toBe(false);
  });

  test("nothing downloads on its own: the player moving through a queue fetches nothing", async () => {
    offline.prepareAround(player([20, 21, 22, 23], 0));
    offline.requestSync("playlists");
    await Bun.sleep(30);
    for (const id of [20, 21, 22, 23]) expect(streamed.get(id)).toBeUndefined();
    expect(offline.offlineStats().queuedCount).toBe(1); // 92, from last time
  });

  test("a song in two playlists downloads once, and counts as downloaded in both", async () => {
    const a = tracks(1, 2, 3);
    const b = tracks(3, 4);
    expect(offline.downloadTracks(a)).toBe(3);
    expect(offline.downloadTracks(b)).toBe(1);
    await drained();
    for (const id of [1, 2, 3, 4]) expect(streamed.get(id)).toBe(1);
    expect(onDevice(a)).toEqual({ total: 3, stored: 3, queued: 0 });
    expect(onDevice(b)).toEqual({ total: 2, stored: 2, queued: 0 });
    expect(metas.get(3)).toMatchObject({ id: 3, size: 1003, mime: "audio/flac", pinned: true, track: { id: 3 } });
    // the one queued last time went too, looked up on the server (only its id was kept)
    expect(streamed.get(92)).toBe(1);
    expect(metas.get(92)?.track?.title).toBe("Server's 92");
    expect(savedQueue()).toEqual([]);
  });

  test("Download all again fetches nothing; after one song is removed, only that one", async () => {
    const b = tracks(3, 4);
    expect(offline.downloadTracks(b)).toBe(0);
    expect(await offline.removeDownloads([4])).toEqual({ count: 1, bytes: 1004 });
    expect(isCached(4)).toBe(false);
    expect(metas.has(4)).toBe(false);
    expect(offline.downloadTracks(b)).toBe(1);
    await drained();
    expect(streamed.get(4)).toBe(2);
    expect(streamed.get(3)).toBe(1);
  });

  test("removing a playlist's downloads takes its songs off the device for every playlist", async () => {
    await offline.removeDownloads([3, 4]);
    expect(onDevice(tracks(1, 2, 3))).toEqual({ total: 3, stored: 2, queued: 0 });
    expect(onDevice(tracks(3, 4))).toEqual({ total: 2, stored: 0, queued: 0 });
  });

  test("stop: the song downloading is dropped mid-file, the waiting ones never start, the rest go on", async () => {
    held.add(10);
    offline.downloadTracks(tracks(10, 11, 12));
    expect(savedQueue()).toEqual([10, 11, 12]);
    await downloadingNow(10);
    // one song asked for on its own goes ahead of the playlist
    offline.downloadTracks(tracks(13), { first: true });
    expect(savedQueue()).toEqual([13, 10, 11, 12]);
    expect(offline.cancelDownloads([10, 11])).toBe(2);
    await drained();
    held.clear();
    expect(isCached(10)).toBe(false);
    expect(isCached(11)).toBe(false);
    expect(streamed.get(11)).toBeUndefined();
    expect(isCached(12)).toBe(true);
    expect(isCached(13)).toBe(true);
  });

  test("a downloaded copy that does not play is fetched again — once", async () => {
    await offline.evictBroken(1);
    await drained();
    expect(isCached(1)).toBe(true);
    expect(streamed.get(1)).toBe(2);
    await offline.evictBroken(1);
    await drained();
    expect(isCached(1)).toBe(false);
    expect(isQueued(1)).toBe(false);
    expect(streamed.get(1)).toBe(2);
  });

  test("Remove all downloads empties the device and stops the queue", async () => {
    held.add(30);
    offline.downloadTracks(tracks(30, 31));
    await downloadingNow(30);
    await offline.removeAllDownloads();
    await drained();
    held.clear();
    expect(offline.offlineStats()).toMatchObject({ cachedCount: 0, cachedBytes: 0, queuedCount: 0 });
    expect(metas.size).toBe(0);
    expect(savedQueue()).toEqual([]);
    expect(streamed.get(31)).toBeUndefined();
  });
});
