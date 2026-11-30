/**
 * The audio engine's and the local transport's decisions (web/src/audio-policy.ts): pure
 * functions, no DOM — which frames are stale, when to seek or report, what a stall or an
 * error leads to, where a local move goes and how it is reported, volume and mute, and how
 * playback is handed back after playing offline.
 *
 *   bun test server/test/audio-policy.test.ts
 */
import { describe, expect, test } from "bun:test";
import type { PlayerState, QueueItem, Track } from "../../web/src/api.ts";
import {
  advanceReport,
  advanceTarget,
  buildLocalQueue,
  canPlayItem,
  driftAction,
  errorAction,
  FRESH_START_MS,
  IDLE_TAKEOVER_MS,
  isFreshStart,
  isLocalSession,
  isMuted,
  isOwnReportEcho,
  isStaleFrame,
  localStep,
  metadataSeekTarget,
  OWN_REPORT_ECHO_MS,
  playbackMoved,
  predictPlaysHere,
  reconcilePlan,
  settingsToPush,
  shuffledOrder,
  shuffleStart,
  stallAction,
  strandedAction,
  watchdogVerdict,
  withCurrentItem,
  withPosition,
  withVolume,
} from "../../web/src/audio-policy.ts";
import { pickAdjacent, upcomingTrackIds, upcomingTracks } from "../../web/src/play-order.ts";

const HAVE_METADATA = 1;
const HAVE_FUTURE_DATA = 3;
const MEDIA_ERR_ABORTED = 1;
const MEDIA_ERR_NETWORK = 2;
const MEDIA_ERR_DECODE = 3;
const MEDIA_ERR_SRC_NOT_SUPPORTED = 4;

function track(id: number, over: Partial<Track> = {}): Track {
  return {
    id,
    videoId: null,
    title: `Track ${id}`,
    rawTitle: null,
    artist: "Artist",
    album: null,
    durationMs: 180_000,
    filePath: `/music/${id}.m4a`,
    fileName: `${id}.m4a`,
    fileSize: 1000,
    mime: "audio/mp4",
    thumbnailUrl: null,
    artUrl: null,
    channel: null,
    source: "local",
    downloaded: true,
    addedAt: 0,
    playCount: 0,
    lastPlayedAt: null,
    ...over,
  };
}

/** A queue of tracks 1..n (queue index i holds track i+1), current at `queueIndex`. */
function player(n: number, queueIndex: number, over: Partial<PlayerState> = {}): PlayerState {
  const queue: QueueItem[] = Array.from({ length: n }, (_, index) => ({ index, track: track(index + 1) }));
  const current = queue[queueIndex]?.track ?? null;
  return {
    track: current,
    isPlaying: true,
    positionMs: 0,
    positionUpdatedAt: 0,
    durationMs: current?.durationMs ?? 0,
    volume: 0.8,
    muted: false,
    shuffle: false,
    repeat: "off",
    context: "library",
    queue,
    queueIndex,
    playOrder: queue.map((item) => item.index),
    playOrderIndex: queueIndex,
    updatedAt: 100,
    sessionId: "session-a",
    ...over,
  };
}

describe("isStaleFrame", () => {
  const advance = { fromUpdatedAt: 100 };
  // the engine moved from queue item 0 (track 1) to item 1 (track 2)
  const current = { trackId: 2, queueIndex: 1 };

  test("nothing is stale without a local advance", () => {
    expect(isStaleFrame(player(3, 0), null, current)).toBe(false);
  });

  test("a frame still showing the item left, no newer than the move, is stale", () => {
    expect(isStaleFrame(player(3, 0, { updatedAt: 100 }), advance, current)).toBe(true);
    expect(isStaleFrame(player(3, 0, { updatedAt: 99 }), advance, current)).toBe(true);
  });

  test("the engine's own state (same updatedAt, the item now playing) is not stale", () => {
    expect(isStaleFrame(player(3, 1, { updatedAt: 100 }), advance, current)).toBe(false);
  });

  test("any newer frame is authoritative, whatever it shows", () => {
    expect(isStaleFrame(player(3, 1, { updatedAt: 101 }), advance, current)).toBe(false);
    expect(isStaleFrame(player(3, 0, { updatedAt: 101 }), advance, current)).toBe(false);
    expect(isStaleFrame(player(3, 2, { updatedAt: 250 }), advance, current)).toBe(false);
  });

  test("a chain of local moves stays stale against the first one's origin", () => {
    // 0 → 1 → 2 locally, no confirmation yet: a frame showing item 0 or 1 at updatedAt 100 is the past
    const now = { trackId: 3, queueIndex: 2 };
    expect(isStaleFrame(player(3, 0, { updatedAt: 100 }), advance, now)).toBe(true);
    expect(isStaleFrame(player(3, 1, { updatedAt: 100 }), advance, now)).toBe(true);
  });

  test("the server's answer to an earlier step of the chain does not undo a later one", () => {
    // 0 → 1 (reported) → 2 (1 failed before the server took the first report)
    const chain = { fromUpdatedAt: 100, passed: [{ trackId: 2, queueIndex: 1 }] };
    const now = { trackId: 3, queueIndex: 2 };
    // the server, newer, now on item 1: catching up with the first step — stale
    expect(isStaleFrame(player(3, 1, { updatedAt: 101 }), chain, now)).toBe(true);
    // newer and on the item playing now: the confirmation
    expect(isStaleFrame(player(3, 2, { updatedAt: 102 }), chain, now)).toBe(false);
    // newer and anywhere else (someone went back to item 0): it wins
    expect(isStaleFrame(player(3, 0, { updatedAt: 102 }), chain, now)).toBe(false);
    // a chain that came round to an item it passed: showing it is the confirmation
    expect(isStaleFrame(player(3, 1, { updatedAt: 103 }), chain, { trackId: 2, queueIndex: 1 })).toBe(false);
  });
});

describe("driftAction", () => {
  const base = {
    newUpdate: false,
    moved: false,
    confirmsAdvance: false,
    elementPlaying: true,
    readyState: HAVE_FUTURE_DATA,
    driftMs: 0,
    sinceReportMs: 60_000,
  };

  test("a heartbeat never seeks a playing element", () => {
    expect(driftAction({ ...base, driftMs: -2000 })).toBe("none");
    expect(driftAction({ ...base, driftMs: 30_000 })).not.toBe("follow");
  });

  test("a heartbeat far off reports the element's position, throttled", () => {
    expect(driftAction({ ...base, driftMs: -4000 })).toBe("report");
    expect(driftAction({ ...base, driftMs: 4000 })).toBe("report");
    expect(driftAction({ ...base, driftMs: -4000, sinceReportMs: 5000 })).toBe("none");
  });

  test("while buffering nothing happens", () => {
    expect(driftAction({ ...base, driftMs: -6000, readyState: HAVE_METADATA })).toBe("none");
    expect(driftAction({ ...base, driftMs: null, readyState: 0 })).toBe("none");
  });

  test("a new state that moved playback (seek, play, another item) is followed", () => {
    expect(driftAction({ ...base, newUpdate: true, moved: true, driftMs: -60_000 })).toBe("follow");
    expect(driftAction({ ...base, newUpdate: true, moved: true, driftMs: 1000 })).toBe("none");
    expect(driftAction({ ...base, newUpdate: true, moved: true, driftMs: null })).toBe("follow");
  });

  test("a new state that changed only a setting is a heartbeat to a playing element", () => {
    // 2 s behind (under the report threshold): someone changed the volume — no seek
    expect(driftAction({ ...base, newUpdate: true, driftMs: -2000 })).toBe("none");
    // far off: reported, throttled, as for a heartbeat
    expect(driftAction({ ...base, newUpdate: true, driftMs: -4000 })).toBe("report");
    expect(driftAction({ ...base, newUpdate: true, driftMs: -4000, sinceReportMs: 1000 })).toBe("none");
    // paused, the element follows whatever arrives
    expect(driftAction({ ...base, newUpdate: true, elementPlaying: false, driftMs: -2000 })).toBe("follow");
  });

  test("the server confirming our own advance is reported to, not followed", () => {
    expect(driftAction({ ...base, newUpdate: true, confirmsAdvance: true, driftMs: -3000 })).toBe("report");
    expect(driftAction({ ...base, newUpdate: true, confirmsAdvance: true, driftMs: -3000, sinceReportMs: 0 })).toBe("report");
    expect(driftAction({ ...base, newUpdate: true, confirmsAdvance: true, driftMs: -2000 })).toBe("none");
    expect(driftAction({ ...base, newUpdate: true, confirmsAdvance: true, driftMs: -3000, readyState: HAVE_METADATA })).toBe(
      "none",
    );
  });

  test("a paused element follows the clock", () => {
    expect(driftAction({ ...base, elementPlaying: false, driftMs: 5000 })).toBe("follow");
    expect(driftAction({ ...base, elementPlaying: false, driftMs: 500 })).toBe("none");
    expect(driftAction({ ...base, elementPlaying: false, driftMs: null })).toBe("follow");
  });
});

describe("playbackMoved", () => {
  const at = (positionMs: number, over: Partial<{ trackId: number | null; queueIndex: number; isPlaying: boolean }> = {}) => ({
    trackId: 1,
    queueIndex: 0,
    isPlaying: true,
    positionMs,
    ...over,
  });

  test("the clock ran on: a volume, repeat or queue change elsewhere is not a move", () => {
    expect(playbackMoved(at(60_000), at(60_200))).toBe(false);
    expect(playbackMoved(at(60_000), at(59_000))).toBe(false);
  });

  test("a clock that jumped is a seek", () => {
    expect(playbackMoved(at(60_000), at(90_000))).toBe(true);
    expect(playbackMoved(at(60_000), at(10_000))).toBe(true);
  });

  test("the queue renumbered around the same track (an earlier item removed) is not a move", () => {
    expect(playbackMoved(at(60_000, { queueIndex: 3 }), at(60_100, { queueIndex: 2 }))).toBe(false);
    // the same track queued again, started over: the clock jumped
    expect(playbackMoved(at(60_000), at(0, { queueIndex: 4 }))).toBe(true);
  });

  test("another track, or play/pause, is a move", () => {
    expect(playbackMoved(at(60_000), at(60_000, { trackId: 2 }))).toBe(true);
    expect(playbackMoved(at(60_000), at(60_000, { isPlaying: false }))).toBe(true);
    expect(playbackMoved(null, at(0))).toBe(true);
  });
});

describe("isOwnReportEcho", () => {
  const sent = { trackId: 1, queueIndex: 0, isPlaying: true, positionMs: 60_000, sinceMs: 3000 };
  const frame = (positionMs: number, over: Partial<{ trackId: number | null; queueIndex: number; isPlaying: boolean }> = {}) => ({
    trackId: 1,
    queueIndex: 0,
    isPlaying: true,
    positionMs,
    ...over,
  });

  test("the server's state after our PUT /sync is our own position coming back", () => {
    // taken as sent, or the clock having run since (up to the time since we sent it)
    expect(isOwnReportEcho(frame(60_000), sent)).toBe(true);
    expect(isOwnReportEcho(frame(62_500), sent)).toBe(true);
  });

  test("anything else is not", () => {
    expect(isOwnReportEcho(frame(60_000), null)).toBe(false);
    expect(isOwnReportEcho(frame(30_000), sent)).toBe(false);
    expect(isOwnReportEcho(frame(70_000), sent)).toBe(false);
    expect(isOwnReportEcho(frame(60_000, { queueIndex: 1 }), sent)).toBe(false);
    expect(isOwnReportEcho(frame(60_000, { isPlaying: false }), sent)).toBe(false);
    expect(isOwnReportEcho(frame(60_000), { ...sent, sinceMs: OWN_REPORT_ECHO_MS + 1 })).toBe(false);
  });

  test("a lagging device's own report is not followed back (slow link)", () => {
    // the element was at 60 s when it reported; 2 s later the echo says 60 s while the
    // element is at 62 s: an echo, so no move — and a heartbeat does not seek at 2 s
    const echo = frame(60_000);
    expect(isOwnReportEcho(echo, { ...sent, sinceMs: 2000 })).toBe(true);
    expect(driftAction({ newUpdate: true, moved: false, confirmsAdvance: false, elementPlaying: true, readyState: HAVE_FUTURE_DATA, driftMs: 2000, sinceReportMs: 2000 })).toBe("none");
  });
});

describe("metadataSeekTarget", () => {
  test("a fresh start never seeks forward, however long loading took", () => {
    expect(metadataSeekTarget({ expectedMs: 900, freshStart: true, resumeAtMs: null })).toBeNull();
    expect(metadataSeekTarget({ expectedMs: 7000, freshStart: true, resumeAtMs: null })).toBeNull();
  });

  test("joining a track part-way seeks to the clock", () => {
    expect(metadataSeekTarget({ expectedMs: 60_000, freshStart: false, resumeAtMs: null })).toBe(60_000);
    expect(metadataSeekTarget({ expectedMs: 100, freshStart: false, resumeAtMs: null })).toBeNull();
  });

  test("a reload resumes where the music stopped", () => {
    expect(metadataSeekTarget({ expectedMs: 90_000, freshStart: false, resumeAtMs: 42_000 })).toBe(42_000);
    expect(metadataSeekTarget({ expectedMs: 90_000, freshStart: true, resumeAtMs: 0 })).toBeNull();
  });

  test("fresh means the server said the track had barely started", () => {
    expect(isFreshStart(0)).toBe(true);
    expect(isFreshStart(FRESH_START_MS - 1)).toBe(true);
    expect(isFreshStart(FRESH_START_MS)).toBe(false);
  });
});

describe("stallAction", () => {
  test("offline a stall skips", () => {
    expect(stallAction({ reachable: false, localSource: false, localCopy: false, stalls: 1 })).toBe("skip");
    expect(stallAction({ reachable: false, localSource: true, localCopy: true, stalls: 1 })).toBe("skip");
  });

  test("online the first stall reloads, the second skips", () => {
    expect(stallAction({ reachable: true, localSource: false, localCopy: false, stalls: 1 })).toBe("reload");
    expect(stallAction({ reachable: true, localSource: false, localCopy: false, stalls: 2 })).toBe("skip");
  });

  test("a stuck stream of a track the device holds switches to the copy", () => {
    expect(stallAction({ reachable: false, localSource: false, localCopy: true, stalls: 1 })).toBe("reload");
    expect(stallAction({ reachable: true, localSource: false, localCopy: true, stalls: 3 })).toBe("reload");
  });
});

describe("watchdogVerdict (is the element really stuck?)", () => {
  test("it has not moved since the watchdog was armed: stuck", () => {
    expect(watchdogVerdict({ fromSec: 12, nowSec: 12, readyState: HAVE_METADATA })).toBe("stuck");
    expect(watchdogVerdict({ fromSec: 12, nowSec: 12.2, readyState: HAVE_FUTURE_DATA })).toBe("stuck");
    expect(watchdogVerdict({ fromSec: 0, nowSec: Number.NaN, readyState: 0 })).toBe("stuck");
  });

  // the 'timeupdate' that disarms the watchdog did not come (a page in the background): a
  // song that plays fine must not be reloaded or skipped for it
  test("it played on: fine, whatever events were missed", () => {
    expect(watchdogVerdict({ fromSec: 12, nowSec: 20, readyState: HAVE_FUTURE_DATA })).toBe("fine");
    // a seek back counts as moving too
    expect(watchdogVerdict({ fromSec: 12, nowSec: 3, readyState: 4 })).toBe("fine");
  });

  test("it played on and ran dry again: another full wait, from here", () => {
    expect(watchdogVerdict({ fromSec: 12, nowSec: 14, readyState: HAVE_METADATA })).toBe("look-again");
  });
});

describe("strandedAction (nothing here can play: the end, or just the network?)", () => {
  test("with the server reachable it is the end: the queue ran out, or what is left is broken", () => {
    expect(strandedAction({ reason: "ended", reachable: true, following: false, missing: false })).toBe("stop");
    expect(strandedAction({ reason: "skip", reachable: true, following: true, missing: false })).toBe("stop");
  });

  // the stop people kept reporting: a phone without the server for a minute at the end of a song
  test("a song ended with the server out of reach: the next one's stream is tried all the same", () => {
    expect(strandedAction({ reason: "ended", reachable: false, following: true, missing: false })).toBe("try");
  });

  test("the last song ended: that is the end, with or without the server", () => {
    expect(strandedAction({ reason: "ended", reachable: false, following: false, missing: false })).toBe("stop");
  });

  test("a song that cannot play without the server is waited on, not given up — unless its file is gone", () => {
    expect(strandedAction({ reason: "skip", reachable: false, following: true, missing: false })).toBe("wait");
    // the last song of the queue stalling is waited on too
    expect(strandedAction({ reason: "skip", reachable: false, following: false, missing: false })).toBe("wait");
    expect(strandedAction({ reason: "skip", reachable: false, following: true, missing: true })).toBe("stop");
  });
});

describe("upcomingTracks (what plays after this song)", () => {
  test("in play order, at most as many as asked for", () => {
    expect(upcomingTrackIds(player(5, 1), 2)).toEqual([3, 4]);
    expect(upcomingTrackIds(player(5, 1), 10)).toEqual([3, 4, 5]);
    expect(upcomingTrackIds(player(5, 1, { shuffle: true, playOrder: [1, 4, 0, 3, 2], playOrderIndex: 0 }), 3)).toEqual([5, 1, 4]);
    expect(upcomingTracks(player(5, 1), 1).map((t) => t.title)).toEqual(["Track 3"]);
  });

  test("round again only with repeat all, and never back onto the item playing", () => {
    expect(upcomingTrackIds(player(3, 2), 2)).toEqual([]);
    expect(upcomingTrackIds(player(3, 2, { repeat: "all" }), 5)).toEqual([1, 2]);
  });

  test("a missing file is passed over, and a song queued twice counts once", () => {
    const state = player(4, 0);
    (state.queue[1] as QueueItem).track = track(2, { missing: true });
    (state.queue[3] as QueueItem).track = track(3);
    expect(upcomingTrackIds(state, 5)).toEqual([3]);
  });
});

describe("errorAction", () => {
  test("an aborted load is not a failure", () => {
    expect(errorAction({ code: MEDIA_ERR_ABORTED, localSource: false, localCopy: false, reachable: true }).action).toBe("ignore");
  });

  test("a stored copy that does not decode is evicted and streamed instead, or skipped offline", () => {
    expect(errorAction({ code: MEDIA_ERR_DECODE, localSource: true, localCopy: true, reachable: true })).toEqual({
      action: "stream",
      evict: true,
    });
    expect(errorAction({ code: MEDIA_ERR_SRC_NOT_SUPPORTED, localSource: true, localCopy: true, reachable: false })).toEqual({
      action: "skip",
      evict: true,
    });
    expect(errorAction({ code: MEDIA_ERR_NETWORK, localSource: true, localCopy: true, reachable: true })).toEqual({
      action: "stream",
      evict: false,
    });
  });

  test("a failed stream offline skips at once, unless the device holds the track", () => {
    expect(errorAction({ code: MEDIA_ERR_NETWORK, localSource: false, localCopy: false, reachable: false }).action).toBe("skip");
    expect(errorAction({ code: MEDIA_ERR_NETWORK, localSource: false, localCopy: true, reachable: false }).action).toBe("local");
  });

  test("a failed stream online asks the server first", () => {
    expect(errorAction({ code: MEDIA_ERR_NETWORK, localSource: false, localCopy: false, reachable: true }).action).toBe("probe");
    expect(errorAction({ code: MEDIA_ERR_DECODE, localSource: false, localCopy: false, reachable: true }).action).toBe("probe");
  });
});

describe("advanceReport", () => {
  test("a natural end onto the server's own pick is PUT /finished", () => {
    expect(advanceReport({ reason: "ended", chained: false, chosenIndex: 1, serverPickIndex: 1 })).toBe("finished");
  });

  test("anything else is PUT /sync", () => {
    // skipped a track the device does not hold
    expect(advanceReport({ reason: "ended", chained: false, chosenIndex: 2, serverPickIndex: 1 })).toBe("sync");
    // a broken track is skipped, not finished
    expect(advanceReport({ reason: "skip", chained: false, chosenIndex: 1, serverPickIndex: 1 })).toBe("sync");
    // the server is not on the item we left
    expect(advanceReport({ reason: "ended", chained: true, chosenIndex: 2, serverPickIndex: 2 })).toBe("sync");
  });
});

describe("advanceTarget", () => {
  const all = () => true;

  test("a track that ended goes on to the next, or round again on its own with repeat all", () => {
    expect(advanceTarget(player(3, 0), "ended", all)?.item.index).toBe(1);
    expect(advanceTarget(player(1, 0, { repeat: "all" }), "ended", all)?.item.index).toBe(0);
    expect(advanceTarget(player(1, 0), "ended", all)).toBeNull();
  });

  test("a track that failed is never picked again: nothing else playable is nowhere to go", () => {
    // a one-item repeat-all queue whose file will not decode
    expect(advanceTarget(player(1, 0, { repeat: "all" }), "skip", all)).toBeNull();
    // the only other item is not on the device
    const onlyFirst = (item: QueueItem) => item.index === 0;
    expect(advanceTarget(player(3, 0, { repeat: "all" }), "skip", onlyFirst)).toBeNull();
    // the same track queued twice: its other copy is the same broken file
    const twice = player(3, 0, { repeat: "all" });
    twice.queue[1] = { index: 1, track: track(1) };
    expect(advanceTarget(twice, "skip", all)?.item.index).toBe(2);
  });

  test("pickAdjacent itself comes round to the current item with wrap when nothing else qualifies", () => {
    expect(pickAdjacent(player(1, 0), () => true, { wrap: true })).toMatchObject({ item: { index: 0 }, orderIndex: 0 });
    expect(pickAdjacent(player(3, 1), (item) => item.index === 1, { wrap: true })).toMatchObject({ item: { index: 1 } });
    expect(pickAdjacent(player(3, 1), (item) => item.index === 1, { wrap: false })).toBeNull();
  });
});

describe("volume and mute", () => {
  test("a volume set unmutes, as the server's PUT /volume does; 0 mutes", () => {
    expect(withVolume(player(1, 0, { muted: true }), 0.5)).toMatchObject({ volume: 0.5, muted: false });
    expect(withVolume(player(1, 0), 0)).toMatchObject({ volume: 0, muted: true });
    expect(withVolume(player(1, 0), 1.7).volume).toBe(1);
  });

  test("the element is muted by the flag whatever the level, or by a level of 0", () => {
    expect(isMuted(true, 0.6)).toBe(true);
    expect(isMuted(false, 0)).toBe(true);
    expect(isMuted(false, 0.6)).toBe(false);
  });

  test("offline volume, then mute: the volume is sent first, the mute after it", () => {
    const before = { volume: 0.8, muted: false, repeat: "off" as const };
    const local = { volume: 0.5, muted: true, repeat: "off" as const };
    expect(settingsToPush({ local, before, server: before })).toEqual({ volume: 0.5, repeat: null, mute: true });
  });

  test("offline mute, then volume: the volume (which unmuted here) settles it", () => {
    const before = { volume: 0.8, muted: false, repeat: "off" as const };
    const local = { volume: 0.5, muted: false, repeat: "off" as const };
    expect(settingsToPush({ local, before, server: before })).toEqual({ volume: 0.5, repeat: null, mute: true });
  });

  test("a setting someone else changed meanwhile is not undone by a device that never touched it", () => {
    const before = { volume: 0.8, muted: false, repeat: "off" as const };
    const server = { volume: 0.3, muted: true, repeat: "all" as const };
    expect(settingsToPush({ local: before, before, server })).toEqual({ volume: null, repeat: null, mute: false });
    // repeat changed here: only that goes
    expect(settingsToPush({ local: { ...before, repeat: "one" }, before, server })).toEqual({ volume: null, repeat: "one", mute: false });
  });
});

describe("local states", () => {
  test("withCurrentItem keeps updatedAt and the session, starts the item from 0", () => {
    const state = player(3, 0, { positionMs: 179_000 });
    const item = state.queue[1] as QueueItem;
    const next = withCurrentItem(state, item, 1, 5000);
    expect(next.track?.id).toBe(2);
    expect(next.queueIndex).toBe(1);
    expect(next.playOrderIndex).toBe(1);
    expect(next.positionMs).toBe(0);
    expect(next.positionUpdatedAt).toBe(5000);
    expect(next.isPlaying).toBe(true);
    expect(next.updatedAt).toBe(state.updatedAt);
    expect(next.sessionId).toBe(state.sessionId);
  });

  test("withPosition clamps to the track", () => {
    const state = player(1, 0);
    expect(withPosition(state, -50, false, 1).positionMs).toBe(0);
    expect(withPosition(state, 999_999, true, 1).positionMs).toBe(180_000);
    expect(withPosition(state, 1234.6, false, 1)).toMatchObject({ positionMs: 1235, isPlaying: false, updatedAt: 100 });
  });

  test("canPlayItem: stored, or streamable while the server is reachable; never a missing file", () => {
    const item = { index: 0, track: track(1) };
    expect(canPlayItem(item, true, false)).toBe(true);
    expect(canPlayItem(item, false, true)).toBe(true);
    expect(canPlayItem(item, false, false)).toBe(false);
    expect(canPlayItem({ index: 0, track: track(1, { missing: true }) }, true, true)).toBe(false);
  });
});

describe("localStep", () => {
  const stored = new Set([1, 3]);
  const playable = (item: QueueItem) => stored.has(item.track.id);

  test("next skips what the device does not hold", () => {
    const step = localStep(player(4, 0), 1, 0, playable);
    expect(step).toMatchObject({ kind: "item", orderIndex: 2 });
  });

  test("next at the end without repeat is nothing; with repeat all it goes round", () => {
    expect(localStep(player(4, 2), 1, 0, playable).kind).toBe("none");
    expect(localStep(player(4, 2, { repeat: "all" }), 1, 0, playable)).toMatchObject({ kind: "item", orderIndex: 0 });
  });

  test("previous past 3 s restarts, earlier goes back", () => {
    expect(localStep(player(4, 2), -1, 10_000, playable).kind).toBe("restart");
    expect(localStep(player(4, 2), -1, 1000, playable)).toMatchObject({ kind: "item", orderIndex: 0 });
    expect(localStep(player(4, 0), -1, 1000, playable).kind).toBe("restart");
  });

  test("a swipe back (skip) goes to the previous song however far in, and restarts only the first", () => {
    expect(localStep(player(4, 2), -1, 10_000, playable, { skip: true })).toMatchObject({ kind: "item", orderIndex: 0 });
    expect(localStep(player(4, 0), -1, 10_000, playable, { skip: true }).kind).toBe("restart");
  });

  test("next follows the shuffle order", () => {
    const state = player(4, 0, { shuffle: true, playOrder: [0, 3, 2, 1], playOrderIndex: 0 });
    // order after item 0: 3 (track 4, not stored), 2 (track 3, stored)
    expect(localStep(state, 1, 0, playable)).toMatchObject({ kind: "item", orderIndex: 2, item: { index: 2 } });
  });
});

describe("buildLocalQueue", () => {
  const tracks = [track(10), track(11), track(12), track(13)];

  test("list order, the chosen track current, a session of its own", () => {
    const state = buildLocalQueue({
      base: player(1, 0, { volume: 0.4, repeat: "all", updatedAt: 777 }),
      tracks,
      startTrackId: 12,
      context: "playlist:5",
      shuffle: false,
      sessionId: "local-abc",
      now: 1,
      random: Math.random,
    });
    expect(state).not.toBeNull();
    expect(state?.track?.id).toBe(12);
    expect(state?.queueIndex).toBe(2);
    expect(state?.playOrder).toEqual([0, 1, 2, 3]);
    expect(state?.playOrderIndex).toBe(2);
    expect(state?.volume).toBe(0.4);
    expect(state?.repeat).toBe("all");
    expect(state?.updatedAt).toBe(777);
    expect(state?.context).toBe("playlist:5");
    expect(isLocalSession(state?.sessionId)).toBe(true);
  });

  test("shuffled: the chosen track first, every track once", () => {
    let seed = 7;
    const random = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    const state = buildLocalQueue({
      base: null,
      tracks,
      startTrackId: 11,
      context: null,
      shuffle: true,
      sessionId: "local-x",
      now: 1,
      random,
    });
    expect(state?.playOrder?.[0]).toBe(1);
    expect(state?.playOrderIndex).toBe(0);
    expect([...(state?.playOrder ?? [])].sort()).toEqual([0, 1, 2, 3]);
    expect(state?.updatedAt).toBe(0);
  });

  test("startIndex wins over startTrackId (a list may hold a song twice)", () => {
    const twice = [track(10), track(11), track(10), track(12)];
    const state = buildLocalQueue({ base: null, tracks: twice, startTrackId: 10, startIndex: 2, context: null, shuffle: false, sessionId: "local-z", now: 1, random: Math.random });
    expect(state?.queueIndex).toBe(2);
    expect(state?.playOrderIndex).toBe(2);
    // out of range: back to startTrackId
    expect(buildLocalQueue({ base: null, tracks: twice, startTrackId: 11, startIndex: 9, context: null, shuffle: false, sessionId: "local-z", now: 1, random: Math.random })?.queueIndex).toBe(1);
  });

  test("shuffled with startIndex: that song first — what the server deals for the same request", () => {
    const state = buildLocalQueue({ base: null, tracks, startTrackId: null, startIndex: 3, context: null, shuffle: true, sessionId: "local-s", now: 1, random: () => 0.3 });
    expect(state?.track?.id).toBe(13);
    expect(state?.playOrder?.[0]).toBe(3);
    expect([...(state?.playOrder ?? [])].sort()).toEqual([0, 1, 2, 3]);
  });

  test("keepOrder: shuffle on, but the list is already in play order (the queue drawer's jump)", () => {
    const state = buildLocalQueue({ base: player(1, 0, { shuffle: true }), tracks, startTrackId: null, startIndex: 0, context: null, shuffle: true, keepOrder: true, sessionId: "local-k", now: 1, random: () => 0.9 });
    expect(state?.shuffle).toBe(true);
    expect(state?.playOrder).toEqual([0, 1, 2, 3]);
    expect(state?.playOrderIndex).toBe(0);
  });

  test("queued: the songs the user queued after the start stay next, shuffled or not", () => {
    const plain = buildLocalQueue({ base: null, tracks, startTrackId: null, startIndex: 0, context: null, shuffle: false, keepOrder: true, queued: 2, sessionId: "local-q", now: 1, random: Math.random });
    expect(plain?.queued).toEqual([1, 2]);
    expect(plain?.playOrder).toEqual([0, 1, 2, 3]);
    const dealt = buildLocalQueue({ base: null, tracks, startTrackId: null, startIndex: 1, context: null, shuffle: true, queued: 2, sessionId: "local-q", now: 1, random: () => 0.1 });
    expect(dealt?.playOrder?.slice(0, 3)).toEqual([1, 2, 3]);
    expect(dealt?.queued).toEqual([2, 3]);
    // none: no field at all, as before
    expect(buildLocalQueue({ base: null, tracks, startTrackId: 10, context: null, shuffle: false, sessionId: "local-q", now: 1, random: Math.random })).not.toHaveProperty("queued");
  });

  test("nothing to play is null", () => {
    expect(
      buildLocalQueue({ base: null, tracks: [], startTrackId: null, context: null, shuffle: false, sessionId: "local-y", now: 1, random: Math.random }),
    ).toBeNull();
  });

  test("shuffledOrder is a permutation with the start first", () => {
    const order = shuffledOrder(6, 4, () => 0.5);
    expect(order[0]).toBe(4);
    expect([...order].sort()).toEqual([0, 1, 2, 3, 4, 5]);
  });
});

describe("reconcilePlan", () => {
  const server = player(3, 0, { sessionId: "session-a", isPlaying: true, updatedAt: 120 });

  test("nothing happened here: take the server's state", () => {
    expect(reconcilePlan({ dirty: false, local: player(3, 2), server })).toBe("adopt");
  });

  test("playing the server's queue: PUT /sync", () => {
    expect(reconcilePlan({ dirty: true, local: player(3, 2, { sessionId: "session-a" }), server })).toBe("sync");
  });

  test("playing a queue the server does not have: replay it", () => {
    expect(reconcilePlan({ dirty: true, local: player(3, 2, { sessionId: "local-abc" }), server })).toBe("replay");
    expect(reconcilePlan({ dirty: true, local: player(3, 2, { sessionId: "session-old" }), server })).toBe("replay");
  });

  test("paused here: the pause sticks on the same queue", () => {
    const paused = player(3, 1, { sessionId: "session-a", isPlaying: false });
    expect(reconcilePlan({ dirty: true, local: paused, server })).toBe("sync");
    expect(reconcilePlan({ dirty: true, local: paused, server: { ...server, isPlaying: false } })).toBe("adopt");
  });

  test("paused on a queue made up offline: the server playing on with nobody listening is paused", () => {
    const paused = player(3, 1, { sessionId: "local-abc", isPlaying: false });
    expect(reconcilePlan({ dirty: true, local: paused, server, leftSessionId: "session-a" })).toBe("pause");
    // not known which queue this device left (or only one of its own): pause all the same
    expect(reconcilePlan({ dirty: true, local: paused, server })).toBe("pause");
    expect(reconcilePlan({ dirty: true, local: paused, server, leftSessionId: "local-old" })).toBe("pause");
    // the server is paused already: nothing to stop
    expect(reconcilePlan({ dirty: true, local: paused, server: { ...server, isPlaying: false }, leftSessionId: "session-a" })).toBe(
      "adopt",
    );
  });

  test("paused here while someone else started another queue: theirs plays on", () => {
    expect(
      reconcilePlan({ dirty: true, local: player(3, 1, { sessionId: "local-abc", isPlaying: false }), server, leftSessionId: "session-z" }),
    ).toBe("adopt");
    expect(reconcilePlan({ dirty: true, local: player(3, 1, { sessionId: "session-old", isPlaying: false }), server })).toBe("adopt");
  });

  test("paused here while another device plays (this one was its remote): that one plays on", () => {
    const paused = player(3, 1, { sessionId: "session-a", isPlaying: false });
    expect(reconcilePlan({ dirty: true, local: paused, server, elsewhere: true })).toBe("adopt");
    expect(reconcilePlan({ dirty: true, local: player(3, 1, { sessionId: "local-abc", isPlaying: false }), server, elsewhere: true })).toBe("adopt");
    // played here: what is heard now is this device's, handed back all the same
    expect(reconcilePlan({ dirty: true, local: player(3, 2, { sessionId: "session-a" }), server, elsewhere: true })).toBe("sync");
  });
});

describe("predictPlaysHere (the server's claimFor rule, from a device)", () => {
  const base = { thisDeviceId: "me", isPlaying: false, holderConnected: true, pausedForMs: 0 };

  test("no device holds playback, or this one does: it plays here", () => {
    expect(predictPlaysHere({ ...base, holderId: null })).toBe(true);
    expect(predictPlaysHere({ ...base, holderId: "me", isPlaying: true })).toBe(true);
  });

  test("another device that plays keeps it — even out of the device list (its grace cannot be seen)", () => {
    expect(predictPlaysHere({ ...base, holderId: "phone", isPlaying: true })).toBe(false);
    expect(predictPlaysHere({ ...base, holderId: "phone", isPlaying: true, holderConnected: false })).toBe(false);
  });

  test("a paused one keeps it only while connected and paused for less than the takeover time", () => {
    expect(predictPlaysHere({ ...base, holderId: "phone", pausedForMs: 60_000 })).toBe(false);
    expect(predictPlaysHere({ ...base, holderId: "phone", holderConnected: false, pausedForMs: 1000 })).toBe(true);
    // a margin over the server's own limit: clocks may disagree by a few seconds
    expect(predictPlaysHere({ ...base, holderId: "phone", pausedForMs: IDLE_TAKEOVER_MS + 5_000 })).toBe(false);
    expect(predictPlaysHere({ ...base, holderId: "phone", pausedForMs: IDLE_TAKEOVER_MS + 60_000 })).toBe(true);
  });
});

describe("shuffleStart", () => {
  const tracks = [track(1), track(2), track(3), track(4), track(5)];

  test("a song the device holds, when it holds any", () => {
    const held = new Set([2, 5]);
    for (const r of [0, 0.3, 0.6, 0.99]) {
      expect(held.has((tracks[shuffleStart(tracks, (t) => held.has(t.id), () => r)] as Track).id)).toBe(true);
    }
  });

  test("any song otherwise, and -1 for nothing", () => {
    expect(shuffleStart(tracks, () => false, () => 0.99)).toBe(4);
    expect(shuffleStart(tracks, () => false, () => 0)).toBe(0);
    expect(shuffleStart([], () => true, () => 0.5)).toBe(-1);
  });
});
