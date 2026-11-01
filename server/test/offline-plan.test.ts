/**
 * The offline sync manager's planning (web/src/offline.ts): which tracks a device keeps,
 * in which order. Pure functions over a player state and a manifest — no DOM, no storage.
 *
 *   bun test server/test/offline-plan.test.ts
 */
import { describe, expect, test } from "bun:test";
import type { PlayerState, SyncManifest, Track } from "../../web/src/api.ts";
import { bodyComplete, planWanted, QUEUE_AHEAD, queueIdsInPlayOrder, tidyStored, versionOf } from "../../web/src/offline.ts";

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

const ON = { autoDownload: true, wholeLibrary: false };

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

describe("planWanted", () => {
  test("next two first, then the current track, the queue, the playlists", () => {
    const plan = planWanted({
      player: player([1, 2, 3, 4, 5], 1),
      manifest: manifest([{ id: 1, updatedAt: 5, trackIds: [20, 3, 21] }]),
      settings: ON,
    });
    // 1 played before the current item and repeat is off: not coming back, not wanted
    expect(plan.ids).toEqual([3, 4, 2, 5, 20, 21]);
    expect(plan.tiers).toEqual([1, 1, 2, 3, 4, 4]);
    expect(plan.tracks.get(20)?.title).toBe("Track 20");
  });

  test("playlists go most recently changed first, each in its own order", () => {
    const plan = planWanted({
      player: null,
      manifest: manifest([
        { id: 1, updatedAt: 100, trackIds: [1, 2] },
        { id: 2, updatedAt: 300, trackIds: [3, 1] },
        { id: 3, updatedAt: 200, trackIds: [4] },
      ]),
      settings: ON,
    });
    expect(plan.ids).toEqual([3, 1, 4, 2]);
    expect(plan.tiers).toEqual([4, 4, 4, 4]);
  });

  test("missing tracks are never wanted", () => {
    const gone = track(3, { missing: true });
    const plan = planWanted({
      player: player([1, 2, gone, 4], 0),
      manifest: manifest([{ id: 1, updatedAt: 1, trackIds: [3, 5] }], [gone]),
      settings: ON,
    });
    expect(plan.ids).not.toContain(3);
    expect(plan.ids).toEqual([2, 4, 1, 5]);
  });

  test("auto-download off fetches only the next two and the current track", () => {
    const plan = planWanted({
      player: player([1, 2, 3, 4, 5], 0),
      manifest: manifest([{ id: 1, updatedAt: 1, trackIds: [9] }]),
      settings: { autoDownload: false, wholeLibrary: true },
    });
    expect(plan.ids).toEqual([2, 3, 1]);
  });

  test("auto-download off still keeps what it would fetch: the queue ahead and the playlists", () => {
    const plan = planWanted({
      player: player([1, 2, 3, 4, 5], 0),
      manifest: manifest([{ id: 1, updatedAt: 1, trackIds: [9, 3] }]),
      settings: { autoDownload: false, wholeLibrary: false },
    });
    expect([...plan.keep].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 9]);
    expect(plan.tracks.has(9)).toBe(false);
  });

  test("everything fetched is kept", () => {
    const plan = planWanted({
      player: player([1, 2, 3], 1),
      manifest: manifest([{ id: 1, updatedAt: 1, trackIds: [7] }]),
      settings: ON,
    });
    for (const id of plan.ids) expect(plan.keep.has(id)).toBe(true);
    expect(plan.keep.size).toBe(plan.ids.length);
  });

  test("a long queue: only the next QUEUE_AHEAD of it, then the playlists", () => {
    const queue = Array.from({ length: 100 }, (_, i) => i + 1);
    const plan = planWanted({
      player: player(queue, 0),
      manifest: manifest([{ id: 1, updatedAt: 1, trackIds: [90, 200] }]),
      settings: ON,
    });
    const ahead = queue.slice(1, 1 + QUEUE_AHEAD); // after the current item, in play order
    expect(plan.ids).toEqual([2, 3, 1, ...ahead.slice(2), 90, 200]);
    expect(plan.tiers.filter((tier) => tier === 3)).toHaveLength(QUEUE_AHEAD - 2);
    // in the queue but neither ahead nor in a playlist: neither fetched nor kept
    expect(plan.keep.has(95)).toBe(false);
    expect(plan.tiers[plan.ids.indexOf(90)]).toBe(4);
  });

  test("the playlist that plays is wanted whole, before the other playlists, as it stands now", () => {
    const queue = Array.from({ length: 60 }, (_, i) => i + 1);
    const plan = planWanted({
      player: player(queue, 10, { context: "playlist:1" }),
      // 61 joined the playing playlist after it started (an import placing it); list 2 changed last
      manifest: manifest([
        { id: 1, updatedAt: 1, trackIds: [...queue, 61] },
        { id: 2, updatedAt: 9, trackIds: [70, 5] },
      ]),
      settings: ON,
    });
    // past the QUEUE_AHEAD window: the rest of what is ahead, then what already played, then 61
    const ahead = queue.slice(11);
    expect(plan.ids).toEqual([12, 13, 11, ...ahead.slice(2), ...queue.slice(0, 10), 61, 70]);
    expect(plan.tiers.filter((tier) => tier === 3)).toHaveLength(ahead.length - 2 + 10 + 1);
    expect(plan.tiers[plan.ids.indexOf(70)]).toBe(4);
  });

  test("an artist (or album) plays whole too; a queue of the library keeps to QUEUE_AHEAD", () => {
    const queue = Array.from({ length: 100 }, (_, i) => i + 1);
    const artist = planWanted({ player: player(queue, 0, { context: "artist:Band" }), manifest: manifest([]), settings: ON });
    expect([...artist.ids].sort((a, b) => a - b)).toEqual(queue);
    // what it already played is not fetched again (autoplay appends random picks to the same queue)
    const later = planWanted({ player: player(queue, 50, { context: "artist:Band" }), manifest: manifest([]), settings: ON });
    expect([...later.ids].sort((a, b) => a - b)).toEqual(queue.slice(50));
    for (const context of ["library", null]) {
      const plan = planWanted({ player: player(queue, 0, { context }), manifest: manifest([]), settings: ON });
      expect(plan.ids).toHaveLength(1 + QUEUE_AHEAD);
    }
  });

  test("a song in the queue and in several playlists is wanted once, at its most urgent", () => {
    const plan = planWanted({
      player: player([1, 2, 3], 0, { context: "playlist:1" }),
      manifest: manifest([
        { id: 1, updatedAt: 1, trackIds: [1, 2, 3] },
        { id: 2, updatedAt: 2, trackIds: [3, 4] },
        { id: 3, updatedAt: 3, trackIds: [4, 3, 2] },
      ]),
      settings: ON,
    });
    expect(plan.ids).toEqual([2, 3, 1, 4]);
    expect(plan.tiers).toEqual([1, 1, 2, 4]);
  });

  test("near the end of a queue without repeat all, played items are not wanted again", () => {
    const queue = Array.from({ length: 40 }, (_, i) => i + 1);
    const plan = planWanted({ player: player(queue, 37), manifest: manifest([]), settings: ON });
    // current 38, then only 39 and 40 lie ahead — 1..37 already played
    expect(plan.ids.sort((a, b) => a - b)).toEqual([38, 39, 40]);
    const repeating = planWanted({ player: { ...player(queue, 37), repeat: "all" }, manifest: manifest([]), settings: ON });
    expect(repeating.ids).toContain(1);
  });

  test("the rest of a long queue comes with the whole library, before the library itself", () => {
    const queue = Array.from({ length: 40 }, (_, i) => i + 1);
    const plan = planWanted({
      player: player(queue, 0),
      manifest: manifest([{ id: 1, updatedAt: 1, trackIds: [35] }], [], [300, 2]),
      settings: { autoDownload: true, wholeLibrary: true },
    });
    const rest = queue.slice(1 + QUEUE_AHEAD).filter((id) => id !== 35);
    const tier5 = plan.ids.filter((_, i) => plan.tiers[i] === 5);
    expect(tier5).toEqual([...rest, 300]);
    expect(plan.tiers[plan.ids.indexOf(35)]).toBe(4);
  });

  test("the whole library only when asked for, after the playlists", () => {
    const m = manifest([{ id: 1, updatedAt: 1, trackIds: [1] }], [], [7, 1, 8]);
    expect(planWanted({ player: null, manifest: m, settings: ON }).ids).toEqual([1]);
    const all = planWanted({ player: null, manifest: m, settings: { autoDownload: true, wholeLibrary: true } });
    expect(all.ids).toEqual([1, 7, 8]);
    expect(all.tiers).toEqual([4, 5, 5]);
  });

  test("repeat all wraps the next-up tier round the end of the queue", () => {
    const plan = planWanted({ player: player([1, 2, 3], 2, { repeat: "all" }), manifest: null, settings: ON });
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
  const meta = (id: number, unwantedSince: number | null = null) => ({ id, unwantedSince });

  test("stamps what left the keep set, clears what came back, deletes what stayed out past the grace", () => {
    const tidy = tidyStored([meta(1), meta(2, 50), meta(3), meta(4, 100)], new Set([1, 2]), {
      complete: true,
      now: 1500,
      current: null,
      graceMs: GRACE,
    });
    expect(tidy).toEqual({ stamp: [3], clear: [2], expire: [4] });
  });

  test("auto-download off: stored playlist tracks are kept, only the rest is stamped", () => {
    const plan = planWanted({
      player: player([1, 2, 3], 0),
      manifest: manifest([{ id: 1, updatedAt: 1, trackIds: [9] }]),
      settings: { autoDownload: false, wholeLibrary: false },
    });
    const tidy = tidyStored([meta(9), meta(50)], plan.keep, { complete: true, now: 0, current: null, graceMs: GRACE });
    expect(tidy.stamp).toEqual([50]);
  });

  test("a half-known plan stamps nothing, and the track playing now is never deleted", () => {
    const options = { now: 5000, current: 4, graceMs: GRACE };
    expect(tidyStored([meta(3), meta(4, 0)], new Set(), { ...options, complete: false })).toEqual({ stamp: [], clear: [], expire: [] });
    expect(tidyStored([meta(3, 0), meta(4, 0)], new Set(), { ...options, complete: true }).expire).toEqual([3]);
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
