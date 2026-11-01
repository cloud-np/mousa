/**
 * The offline sync manager's planning (web/src/offline.ts): which tracks a device keeps,
 * in which order. Pure functions over a player state and a manifest — no DOM, no storage.
 *
 *   bun test server/test/offline-plan.test.ts
 */
import { describe, expect, test } from "bun:test";
import type { PlayerState, SyncManifest, Track } from "../../web/src/api.ts";
import { bodyComplete, KEEP_FOR_MS, planWanted, QUEUE_AHEAD, queueIdsInPlayOrder, tidyStored, usedAt, versionOf } from "../../web/src/offline.ts";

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

/** A player on `queue` (track ids), at queue index `at`, in `order` (queue indices) if given. */
function player(queue: (number | Track)[], at: number, over: Partial<PlayerState> = {}): PlayerState {
  const items = queue.map((entry, index) => ({ index, track: typeof entry === "number" ? track(entry) : entry }));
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
    context: null,
    queue: items,
    queueIndex: at,
    playOrder: items.map((item) => item.index),
    playOrderIndex: at,
    updatedAt: 1,
    sessionId: "s",
    ...over,
  };
}

function manifest(playlists: { id: number; updatedAt: number; trackIds: number[] }[], extra: Track[] = [], libraryTrackIds?: number[]): SyncManifest {
  const ids = new Set([...playlists.flatMap((p) => p.trackIds), ...(libraryTrackIds ?? [])]);
  const tracks = [...ids].map((id) => extra.find((t) => t.id === id) ?? track(id));
  return { playlists: playlists.map((p) => ({ ...p, name: `List ${p.id}` })), tracks, libraryTrackIds };
}

const ON = { autoDownload: true };

describe("queueIdsInPlayOrder", () => {
  test("starts after the current item and wraps round to the ones before it", () => {
    expect(queueIdsInPlayOrder(player([10, 11, 12, 13], 1))).toEqual([12, 13, 10, 11]);
  });

  test("follows the shuffle order", () => {
    const state = player([10, 11, 12, 13], 2, { shuffle: true, playOrder: [3, 2, 0, 1], playOrderIndex: 1 });
    expect(queueIdsInPlayOrder(state)).toEqual([10, 11, 13, 12]);
  });

  test("an older server's shuffle (no order) falls back to queue order", () => {
    const state = player([10, 11, 12], 0, { shuffle: true, playOrder: undefined, playOrderIndex: undefined });
    expect(queueIdsInPlayOrder(state)).toEqual([11, 12, 10]);
  });
});

/** Every id in one playlist, so queue songs count as playlist songs. */
function inList(...ids: number[]): SyncManifest {
  return manifest([{ id: 1, updatedAt: 1, trackIds: ids }]);
}

describe("planWanted", () => {
  test("next two first, then the current track, then the queue ahead — playlist songs only", () => {
    const plan = planWanted({
      player: player([1, 2, 3, 4, 5], 1),
      manifest: inList(2, 3, 4, 5, 20),
      settings: ON,
    });
    // 1 played before the current item and repeat is off: not coming back; 20 is in a playlist but not in the queue
    expect(plan.ids).toEqual([3, 4, 2, 5]);
    expect(plan.tiers).toEqual([1, 1, 2, 3]);
    expect(plan.tracks.get(3)?.title).toBe("Track 3");
  });

  test("playlist tracks that are not in the queue are not fetched", () => {
    const plan = planWanted({ player: null, manifest: inList(1, 2, 3), settings: ON });
    expect(plan.ids).toEqual([]);
    const playing = planWanted({ player: player([7, 8], 0), manifest: inList(1, 2, 3), settings: ON });
    expect(playing.ids).toEqual([]);
  });

  test("a queue of songs that are in no playlist fetches nothing and keeps nothing", () => {
    const plan = planWanted({
      player: player([1, 2, 3, 4], 0, { context: "library" }),
      manifest: inList(99),
      settings: ON,
    });
    expect(plan.ids).toEqual([]);
    expect(plan.keep.size).toBe(0);
  });

  test("a playlist song queued from anywhere (library, search) is wanted; its neighbours in the queue are not", () => {
    const plan = planWanted({
      player: player([1, 2, 3, 4], 0, { context: "library" }),
      manifest: inList(3),
      settings: ON,
    });
    expect(plan.ids).toEqual([3]);
    expect(plan.tiers).toEqual([1]);
  });

  test("the playing playlist is not downloaded whole: only the current song and the next QUEUE_AHEAD", () => {
    const queue = Array.from({ length: 100 }, (_, i) => i + 1);
    const plan = planWanted({
      player: player(queue, 10, { context: "playlist:1" }),
      manifest: inList(...queue, 500),
      settings: ON,
    });
    const ahead = queue.slice(11, 11 + QUEUE_AHEAD);
    expect(plan.ids).toEqual([12, 13, 11, ...ahead.slice(2)]);
    expect(plan.tiers.filter((tier) => tier === 3)).toHaveLength(QUEUE_AHEAD - 2);
    // neither the songs played before, nor those far ahead, nor a playlist song that is not queued
    for (const id of [1, 10, 40, 100, 500]) expect(plan.keep.has(id)).toBe(false);
  });

  test("no manifest: nothing is known to be in a playlist, so nothing is fetched", () => {
    const plan = planWanted({ player: player([1, 2, 3], 0), manifest: null, settings: ON });
    expect(plan.ids).toEqual([]);
    expect(plan.keep.size).toBe(0);
  });

  test("missing tracks are never wanted", () => {
    const gone = track(3, { missing: true });
    const plan = planWanted({
      player: player([1, 2, gone, 4], 0),
      manifest: manifest([{ id: 1, updatedAt: 1, trackIds: [1, 2, 3, 4] }], [gone]),
      settings: ON,
    });
    expect(plan.ids).not.toContain(3);
    expect(plan.ids).toEqual([2, 4, 1]);
  });

  test("auto-download off fetches nothing, not even the next song, but still says what would be kept", () => {
    const plan = planWanted({
      player: player([1, 2, 3, 4, 5], 0),
      manifest: inList(1, 2, 3, 4, 5),
      settings: { autoDownload: false },
    });
    expect(plan.ids).toEqual([]);
    expect(plan.tiers).toEqual([]);
    expect(plan.tracks.size).toBe(0);
    expect([...plan.keep].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
  });

  test("everything fetched is kept", () => {
    const plan = planWanted({ player: player([1, 2, 3], 1), manifest: inList(1, 2, 3, 7), settings: ON });
    for (const id of plan.ids) expect(plan.keep.has(id)).toBe(true);
    expect(plan.keep.size).toBe(plan.ids.length);
  });

  test("songs the user removed are not wanted, the current one included", () => {
    const plan = planWanted({
      player: player([1, 2, 3, 4], 0),
      manifest: inList(1, 2, 3, 4),
      settings: ON,
      removed: new Set([1, 3]),
    });
    expect(plan.ids).toEqual([2, 4]);
    expect(plan.keep.has(1)).toBe(false);
    expect(plan.keep.has(3)).toBe(false);
    // once the set no longer has it (a new play started), it is wanted again
    const again = planWanted({ player: player([1, 2, 3, 4], 0), manifest: inList(1, 2, 3, 4), settings: ON, removed: new Set() });
    expect(again.ids).toEqual([2, 3, 1, 4]);
  });

  test("a song in several playlists and the queue is wanted once, at its most urgent", () => {
    const plan = planWanted({
      player: player([1, 2, 3], 0, { context: "playlist:1" }),
      manifest: manifest([
        { id: 1, updatedAt: 1, trackIds: [1, 2, 3] },
        { id: 2, updatedAt: 2, trackIds: [3, 4] },
      ]),
      settings: ON,
    });
    expect(plan.ids).toEqual([2, 3, 1]);
    expect(plan.tiers).toEqual([1, 1, 2]);
    expect([...plan.inPlaylist].sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
  });

  test("near the end of a queue without repeat all, played items are not wanted again", () => {
    const queue = Array.from({ length: 40 }, (_, i) => i + 1);
    const plan = planWanted({ player: player(queue, 37), manifest: inList(...queue), settings: ON });
    // current 38, then only 39 and 40 lie ahead — 1..37 already played
    expect(plan.ids.sort((a, b) => a - b)).toEqual([38, 39, 40]);
    const repeating = planWanted({ player: { ...player(queue, 37), repeat: "all" }, manifest: inList(...queue), settings: ON });
    expect(repeating.ids).toContain(1);
  });

  test("repeat all wraps the next-up tier round the end of the queue", () => {
    const plan = planWanted({ player: player([1, 2, 3], 2, { repeat: "all" }), manifest: inList(1, 2, 3), settings: ON });
    expect(plan.ids.slice(0, 3)).toEqual([1, 2, 3]);
    expect(plan.tiers.slice(0, 3)).toEqual([1, 1, 2]);
  });

  test("the player's copy of a track wins over the manifest's (fresher size)", () => {
    const plan = planWanted({
      player: player([track(1, { fileSize: 999 })], 0),
      manifest: manifest([{ id: 1, updatedAt: 1, trackIds: [1] }], [track(1, { fileSize: 5 })]),
      settings: ON,
    });
    expect(plan.tracks.get(1)?.fileSize).toBe(999);
  });

  test("nothing known, nothing wanted", () => {
    const plan = planWanted({ player: null, manifest: null, settings: ON });
    expect(plan.ids).toEqual([]);
  });
});

describe("tidyStored", () => {
  const GRACE = 1000;
  const DAY = 24 * 60 * 60_000;
  const NOW = 100 * DAY;
  type M = { id: number; unwantedSince: number | null; savedAt: number; lastPlayedAt?: number | null };
  const meta = (id: number, over: Partial<M> = {}): M => ({ id, unwantedSince: null, savedAt: NOW, lastPlayedAt: null, ...over });
  const options = { complete: true, now: NOW, current: null, graceMs: GRACE, keepForMs: KEEP_FOR_MS };
  const lists = (keep: number[], inPlaylist: number[] = keep) => ({ keep: new Set(keep), inPlaylist: new Set(inPlaylist) });

  test("KEEP_FOR_MS is 14 days", () => {
    expect(KEEP_FOR_MS).toBe(14 * DAY);
  });

  test("a wanted track stays however old; its stale stamp is cleared", () => {
    const old = meta(1, { savedAt: 0, unwantedSince: 5 });
    expect(tidyStored([old], lists([1]), options)).toEqual({ stamp: [], clear: [1], expire: [] });
  });

  test("a playlist track used within 14 days stays; at 14 days it goes", () => {
    const at = (age: number) => tidyStored([meta(1, { savedAt: NOW - age })], lists([], [1]), options);
    expect(at(KEEP_FOR_MS - 1).expire).toEqual([]);
    expect(at(KEEP_FOR_MS).expire).toEqual([1]);
    expect(at(KEEP_FOR_MS + DAY).expire).toEqual([1]);
    // an old playlist track needs no stamp: the 14 days are its grace
    expect(at(KEEP_FOR_MS).stamp).toEqual([]);
  });

  test("use is the later of saved and last played", () => {
    expect(usedAt({ savedAt: 10, lastPlayedAt: null })).toBe(10);
    expect(usedAt({ savedAt: 10, lastPlayedAt: undefined })).toBe(10);
    expect(usedAt({ savedAt: 10, lastPlayedAt: 99 })).toBe(99);
    expect(usedAt({ savedAt: 99, lastPlayedAt: 10 })).toBe(99);
    const played = meta(1, { savedAt: 0, lastPlayedAt: NOW - DAY });
    expect(tidyStored([played], lists([], [1]), options).expire).toEqual([]);
  });

  test("a track in no playlist is stamped, then deleted after the grace", () => {
    expect(tidyStored([meta(1)], lists([]), options)).toEqual({ stamp: [1], clear: [], expire: [] });
    expect(tidyStored([meta(1, { unwantedSince: NOW - GRACE + 1 })], lists([]), options).expire).toEqual([]);
    expect(tidyStored([meta(1, { unwantedSince: NOW - GRACE })], lists([]), options).expire).toEqual([1]);
  });

  test("a stamped track that is back in a playlist and in use is un-stamped", () => {
    expect(tidyStored([meta(1, { unwantedSince: 5 })], lists([], [1]), options)).toEqual({ stamp: [], clear: [1], expire: [] });
  });

  test("a half-known plan stamps and deletes nothing, and the track playing now is never deleted", () => {
    const old = meta(3, { savedAt: 0 });
    const half = { ...options, complete: false };
    expect(tidyStored([old, meta(4), meta(5, { unwantedSince: 0 })], lists([], [3]), half)).toEqual({ stamp: [], clear: [], expire: [] });
    const playing = { ...options, current: 3 };
    expect(tidyStored([old], lists([], [3]), playing).expire).toEqual([]);
    expect(tidyStored([meta(4, { unwantedSince: 0 })], lists([]), { ...options, current: 4 }).expire).toEqual([]);
  });

  test("auto-download off: what the plan would keep stays, the rest follows the same rules", () => {
    const plan = planWanted({
      player: player([1, 2, 3], 0),
      manifest: inList(1, 2, 9),
      settings: { autoDownload: false },
    });
    const tidy = tidyStored([meta(2), meta(9, { savedAt: 0 }), meta(50)], plan, options);
    expect(tidy.expire).toEqual([9]);
    expect(tidy.stamp).toEqual([50]);
  });
});

describe("downloaded file checks", () => {
  test("a body is judged by the answer's length, not the database's (stale after a retag)", () => {
    const stale = track(1, { fileSize: 4000 });
    // the file on disk grew to 5000 bytes; the stream says so
    expect(bodyComplete(5000, 5000)).toBe(true);
    expect(bodyComplete(3000, 5000)).toBe(false);
    // stored under the size the server reports, so the plan does not fetch it again
    expect(versionOf(stale)).toBe("4000");
    expect(versionOf(track(1, { fileSize: 5000 }))).not.toBe(versionOf(stale));
  });

  test("without a length, anything that arrived counts", () => {
    expect(bodyComplete(10, null)).toBe(true);
    expect(bodyComplete(0, null)).toBe(false);
  });
});
