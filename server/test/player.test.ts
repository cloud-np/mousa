/**
 * Player state machine: natural end vs. skip, shuffle order upkeep, queue edits, the
 * position clock and the ticker. Time is simulated by moving a row's anchor back.
 *
 *   MOUSA_DATA_DIR=/tmp/x MOUSA_MUSIC_DIR=/tmp/x bun test server/test/player.test.ts
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Server modules open the database at import time, so point them at a scratch directory
// before the first (dynamic) import. Static imports would be hoisted above this.
const base = process.env.MOUSA_DATA_DIR ?? tmpdir();
mkdirSync(base, { recursive: true });
const root = mkdtempSync(join(base, "player-test-"));
process.env.MOUSA_DATA_DIR = join(root, "data");
process.env.MOUSA_MUSIC_DIR = join(root, "music");
mkdirSync(join(root, "files"), { recursive: true });

const { db } = await import("../src/db.ts");
const player = await import("../src/player.ts");
const { handleApi } = await import("../src/api.ts");
const autoplay = await import("../src/autoplay.ts");
// requests without a session still look one up, which needs better-auth's tables
await (await import("../src/auth.ts")).ensureAuthTables();
type PlayerState = import("../src/types.ts").PlayerState;
type RemovedFromQueue = import("../../web/src/undo.ts").RemovedFromQueue;
const { removedFromQueue, restorePlan } = await import("../../web/src/undo.ts");
type PlayerFrame = import("../src/player.ts").PlayerFrame;

let fileCounter = 0;
/** A library row; its audio file exists unless `onDisk` is false. */
function addTrack(title: string, durationMs = 6000, onDisk = true): number {
  const file = join(root, "files", `${title}-${++fileCounter}.m4a`);
  if (onDisk) writeFileSync(file, "");
  const inserted = db
    .query(
      "INSERT INTO tracks (title, artist, duration_ms, file_path, file_name, added_at) VALUES (?, 'X', ?, ?, ?, ?) RETURNING id",
    )
    .get(title, durationMs, file, `${title}.m4a`, Date.now()) as { id: number };
  return inserted.id;
}

function tracks(n: number, durationMs = 6000): number[] {
  return Array.from({ length: n }, (_, i) => addTrack(`t${i}`, durationMs));
}

/**
 * An account with autoplay off: most of these tests are about what happens at the end of a
 * queue, which autoplay would otherwise extend. The autoplay tests turn it back on.
 */
function newUser(): string {
  const user = `player-test-${crypto.randomUUID()}`;
  player.setAutoplay(user, false);
  return user;
}

/** Pretend `ms` of playback went by. */
function elapse(user: string, ms: number): void {
  db.query("UPDATE player_states SET anchor_at = anchor_at - ? WHERE user_id = ?").run(ms, user);
}

/** Run the clock far enough past the end of a track that the ticker ends it by itself. */
function elapsePastEnd(user: string, durationMs = 6000): void {
  elapse(user, durationMs + player.END_GRACE_MS);
}

/** Collect what a subscriber receives. */
function record(user: string): { frames: PlayerFrame[]; states: () => PlayerState[]; off: () => void } {
  const frames: PlayerFrame[] = [];
  const off = player.subscribe(user, (frame) => frames.push(frame));
  const states = () => frames.flatMap((f) => (f.kind === "state" ? [f.state] : []));
  return { frames, states, off };
}

function rawRow(user: string): Record<string, unknown> {
  return db.query("SELECT * FROM player_states WHERE user_id = ?").get(user) as Record<string, unknown>;
}

async function api(method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
  const url = new URL(`http://localhost${path}`);
  const res = await handleApi(
    new Request(url, {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    url,
  );
  return { status: res.status, data: await res.json() };
}

describe("natural end (PUT /api/player/finished)", () => {
  test("repeat one restarts the same item instead of advancing", () => {
    const user = newUser();
    const [a, b] = tracks(2);
    player.play(user, { trackIds: [a!, b!] });
    player.setRepeat(user, "one");
    elapse(user, 6000);
    const s = player.finished(user, a!, 0);
    expect(s.track?.id).toBe(a!);
    expect(s.queueIndex).toBe(0);
    expect(s.isPlaying).toBe(true);
    expect(s.positionMs).toBeLessThan(500);
  });

  test("a second report about the playthrough repeat one already restarted is ignored", () => {
    const user = newUser();
    const [a] = tracks(1);
    player.play(user, { trackIds: [a!] });
    player.setRepeat(user, "one");
    elapsePastEnd(user);
    player.tick(); // the server clock gets there first and restarts the track
    elapse(user, 400);
    const before = player.getState(user);
    expect(before.positionMs).toBeGreaterThanOrEqual(400);
    const after = player.finished(user, a!, 0);
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(after.positionMs).toBeGreaterThanOrEqual(400);
  });

  test("repeat off advances once; a late duplicate report is a no-op", () => {
    const user = newUser();
    const [a, b, c] = tracks(3);
    player.play(user, { trackIds: [a!, b!, c!] });
    elapse(user, 6000);
    const advanced = player.finished(user, a!, 0);
    expect(advanced.track?.id).toBe(b!);
    expect(advanced.queueIndex).toBe(1);
    const again = player.finished(user, a!, 0);
    expect(again.track?.id).toBe(b!);
    expect(again.updatedAt).toBe(advanced.updatedAt);
  });

  test("a client reporting after the ticker already advanced does not skip a track", () => {
    const user = newUser();
    const [a, b, c] = tracks(3);
    player.play(user, { trackIds: [a!, b!, c!] });
    elapsePastEnd(user);
    player.tick();
    expect(player.getState(user).track?.id).toBe(b!);
    expect(player.finished(user, a!, 0).track?.id).toBe(b!);
  });

  test("repeat off stops at the end of the queue; repeat all wraps", () => {
    const user = newUser();
    const [a, b] = tracks(2);
    player.play(user, { trackIds: [a!, b!], startIndex: 1 });
    elapse(user, 6000);
    const ended = player.finished(user, b!, 1);
    expect(ended.track?.id).toBe(b!);
    expect(ended.isPlaying).toBe(false);
    expect(ended.positionMs).toBe(6000);

    player.play(user, { trackIds: [a!, b!], startIndex: 1 });
    player.setRepeat(user, "all");
    elapse(user, 6000);
    const wrapped = player.finished(user, b!, 1);
    expect(wrapped.track?.id).toBe(a!);
    expect(wrapped.isPlaying).toBe(true);
  });

  test("manual next still ignores repeat one", () => {
    const user = newUser();
    const [a, b] = tracks(2);
    player.play(user, { trackIds: [a!, b!] });
    player.setRepeat(user, "one");
    expect(player.next(user).track?.id).toBe(b!);
  });

  test("the route validates its body", async () => {
    expect((await api("PUT", "/api/player/finished", { trackId: "x", queueIndex: 0 })).status).toBe(400);
    const ok = await api("PUT", "/api/player/finished", { trackId: 1, queueIndex: 0 });
    expect(ok.status).toBe(200);
    expect(Array.isArray(ok.data.playOrder)).toBe(true);
  });
});

describe("playOrder / playOrderIndex", () => {
  test("identity without shuffle", () => {
    const user = newUser();
    const ids = tracks(4);
    const s = player.play(user, { trackIds: ids, startIndex: 2 });
    expect(s.playOrder).toEqual([0, 1, 2, 3]);
    expect(s.playOrderIndex).toBe(2);
  });

  test("a permutation headed by the current item with shuffle, walked by next", () => {
    const user = newUser();
    const ids = tracks(6);
    player.setShuffle(user, true);
    const s = player.play(user, { trackIds: ids, startIndex: 3 });
    expect([...s.playOrder].sort()).toEqual([0, 1, 2, 3, 4, 5]);
    expect(s.playOrder[0]).toBe(3);
    expect(s.playOrderIndex).toBe(0);
    const n = player.next(user);
    expect(n.queueIndex).toBe(s.playOrder[1]!);
    expect(n.playOrderIndex).toBe(1);
    expect(n.playOrder).toEqual(s.playOrder);
  });

  test("empty queue", () => {
    const s = player.getState(newUser());
    expect(s.playOrder).toEqual([]);
    expect(s.playOrderIndex).toBe(-1);
  });
});

describe("clock and updatedAt", () => {
  test("while playing, positionMs is taken at positionUpdatedAt", () => {
    const user = newUser();
    const [a] = tracks(1, 60_000);
    player.play(user, { trackIds: [a!] });
    elapse(user, 2000);
    const t0 = Date.now();
    const s = player.getState(user);
    const anchor = rawRow(user).anchor_at as number;
    expect(s.positionUpdatedAt).toBeGreaterThanOrEqual(t0);
    expect(s.positionMs).toBe(s.positionUpdatedAt - anchor);
  });

  test("broadcast frames carry the same pair", () => {
    const user = newUser();
    const [a] = tracks(1, 60_000);
    player.play(user, { trackIds: [a!] });
    elapse(user, 1500);
    const sub = record(user);
    player.broadcast(user);
    sub.off();
    const anchor = rawRow(user).anchor_at as number;
    const frames = sub.states();
    expect(frames).toHaveLength(1);
    expect(frames[0]!.positionMs).toBe(frames[0]!.positionUpdatedAt - anchor);
  });

  test("updatedAt only moves on a real change, and never backwards", () => {
    const user = newUser();
    const [a, b] = tracks(2, 60_000);
    let s = player.play(user, { trackIds: [a!, b!] });
    const seen = [s.updatedAt];
    const same = (next: PlayerState) => expect(next.updatedAt).toBe(seen[seen.length - 1]!);
    const bumped = (next: PlayerState) => {
      expect(next.updatedAt).toBeGreaterThan(seen[seen.length - 1]!);
      seen.push(next.updatedAt);
    };
    same(player.play(user)); // already playing
    same(player.broadcast(user)); // heartbeat
    bumped(player.pause(user));
    same(player.pause(user));
    bumped(player.setVolume(user, 0.3));
    same(player.setVolume(user, 0.3));
    bumped(player.setShuffle(user, true));
    same(player.setShuffle(user, true));
    // a wall clock that stepped back must not produce an older stamp
    db.query("UPDATE player_states SET updated_at = ? WHERE user_id = ?").run(Date.now() + 3_600_000, user);
    seen.push(player.getState(user).updatedAt);
    bumped(player.setRepeat(user, "all"));
    s = player.next(user);
    bumped(s);
  });

  test("play while already playing keeps the position", () => {
    const user = newUser();
    const [a] = tracks(1, 60_000);
    player.play(user, { trackIds: [a!] });
    elapse(user, 3016);
    expect(player.play(user).positionMs).toBeGreaterThanOrEqual(3016);
    expect(player.toggle(user).isPlaying).toBe(false);
    expect(player.toggle(user).positionMs).toBeGreaterThanOrEqual(3016);
  });

  test("play after the queue ran out starts again from the top of the play order", () => {
    const user = newUser();
    const [a, b] = tracks(2);
    player.play(user, { trackIds: [a!, b!], startIndex: 1 });
    elapsePastEnd(user);
    player.tick();
    const ended = player.getState(user);
    expect(ended.isPlaying).toBe(false);
    expect(ended.track?.id).toBe(b!);
    const again = player.play(user);
    expect(again.track?.id).toBe(a!);
    expect(again.isPlaying).toBe(true);
    expect(again.positionMs).toBeLessThan(500);
    player.tick();
    expect(player.getState(user).isPlaying).toBe(true);

    // under shuffle, "the top" is the first entry of the permutation
    const shuffled = newUser();
    const ids = tracks(5);
    player.setShuffle(shuffled, true);
    const start = player.play(shuffled, { trackIds: ids, startIndex: 2 });
    for (let i = 0; i < 4; i++) player.next(shuffled);
    elapsePastEnd(shuffled);
    player.tick();
    expect(player.getState(shuffled).isPlaying).toBe(false);
    expect(player.play(shuffled).queueIndex).toBe(start.playOrder[0]!);
  });
});

describe("shuffle order survives queue edits", () => {
  test("play next is next; nothing replays; previous walks back", () => {
    const user = newUser();
    const ids = tracks(5);
    player.setShuffle(user, true);
    const start = player.play(user, { trackIds: ids });
    const extra = addTrack("extra");
    player.queueAdd(user, extra, true);
    const played = [start.track!.id];
    const n = player.next(user);
    expect(n.track?.id).toBe(extra);
    played.push(extra);
    for (let i = 0; i < 4; i++) played.push(player.next(user).track!.id);
    expect(new Set(played).size).toBe(6);
    expect(played.sort()).toEqual([...ids, extra].sort());
    // walking back retraces the same order instead of dead-ending
    const end = player.getState(user);
    const back = player.previous(user);
    expect(back.playOrderIndex).toBe(end.playOrderIndex - 1);
    expect(back.playOrder).toEqual(end.playOrder);
  });

  test("add to queue goes right after the current one, the list after it; removing keeps the rest in place", () => {
    const user = newUser();
    const ids = tracks(5);
    player.setShuffle(user, true);
    const s = player.play(user, { trackIds: ids });
    const extra = addTrack("appended");
    const added = player.queueAdd(user, extra, false);
    // at the end of the list, next in the play order
    expect(added.queue[5]?.track.id).toBe(extra);
    expect(added.playOrder).toEqual([s.playOrder[0]!, 5, ...s.playOrder.slice(1)]);

    const victim = s.playOrder[3]!; // not the current one
    const removed = player.queueRemove(user, victim);
    const expected = added.playOrder.filter((i) => i !== victim).map((i) => (i > victim ? i - 1 : i));
    expect(removed.playOrder).toEqual(expected);
    expect(removed.track?.id).toBe(s.track!.id);
  });
});

describe("shuffle", () => {
  /** How often the next song in the order is a list neighbour of the one before it. */
  function neighbourRate(order: number[]): number {
    let neighbours = 0;
    for (let k = 1; k < order.length; k++) if (Math.abs(order[k]! - order[k - 1]!) === 1) neighbours++;
    return neighbours / (order.length - 1);
  }

  test("the order is mixed, not runs of neighbours", () => {
    const ids = tracks(60);
    // a uniform shuffle of 60 puts a neighbour next about 3% of the time; the hash-sorted
    // order this replaced did it about half the time
    let total = 0;
    for (let run = 0; run < 10; run++) {
      const user = newUser();
      player.setShuffle(user, true);
      total += neighbourRate(player.play(user, { trackIds: ids, startIndex: 0 }).playOrder);
    }
    expect(total / 10).toBeLessThan(0.12);
  });

  test("turning shuffle on again deals a new order", () => {
    const user = newUser();
    const ids = tracks(30);
    player.play(user, { trackIds: ids });
    const first = player.setShuffle(user, true).playOrder;
    player.setShuffle(user, false);
    const second = player.setShuffle(user, true).playOrder;
    expect(second[0]).toBe(first[0]!); // the current song stays first
    expect(second).not.toEqual(first);
  });

  test("under shuffle a list without a start index starts on a random song", () => {
    const ids = tracks(20);
    const starts = new Set<number>();
    for (let run = 0; run < 12; run++) {
      const user = newUser();
      player.setShuffle(user, true);
      const s = player.play(user, { trackIds: ids });
      expect(s.playOrder[0]).toBe(s.queueIndex);
      starts.add(s.queueIndex);
    }
    // all twelve on the same song is a 1 in 20^11 chance
    expect(starts.size).toBeGreaterThan(1);
  });

  test("shuffle in the play call: on, with the chosen start first, in one change", () => {
    const user = newUser();
    const ids = tracks(8);
    const feed = record(user);
    const s = player.play(user, { trackIds: ids, startIndex: 5, shuffle: true });
    feed.off();
    expect(s.shuffle).toBe(true);
    expect(s.queueIndex).toBe(5);
    expect(s.playOrder[0]).toBe(5);
    expect([...s.playOrder].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(feed.states().length).toBe(1);
    // and off again, with a resume: the order is the queue's own
    player.pause(user);
    const off = player.play(user, { shuffle: false });
    expect(off.shuffle).toBe(false);
    expect(off.isPlaying).toBe(true);
    expect(off.playOrder).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  test("keepOrder: a list already in play order is not reshuffled", async () => {
    const ids = tracks(6);
    expect((await api("PUT", "/api/player/shuffle", { enabled: true })).status).toBe(200);
    const reordered = [ids[4]!, ids[1]!, ids[5]!, ids[0]!];
    const { status, data } = await api("PUT", "/api/player/play", { trackIds: reordered, keepOrder: true, startIndex: 0 });
    expect(status).toBe(200);
    expect(data.shuffle).toBe(true);
    expect(data.track.id).toBe(ids[4]);
    expect(data.playOrder).toEqual([0, 1, 2, 3]);
  });
});

describe("previous", () => {
  test("the button restarts a song past its first seconds; skip goes to the previous one", async () => {
    const user = newUser();
    const ids = tracks(3, 60_000);
    player.play(user, { trackIds: ids, startIndex: 1 });
    elapse(user, 10_000);
    const restarted = player.previous(user);
    expect(restarted.track?.id).toBe(ids[1]);
    expect(restarted.positionMs).toBeLessThan(1000);
    elapse(user, 10_000);
    const skipped = player.previous(user, { skip: true });
    expect(skipped.track?.id).toBe(ids[0]);
  });

  test("over HTTP: no body is the button, { skip: true } the swipe", async () => {
    const ids = tracks(3, 60_000);
    await api("PUT", "/api/player/shuffle", { enabled: false });
    const started = (await api("PUT", "/api/player/play", { trackIds: ids, startIndex: 1 })).data as PlayerState;
    const pastStart = () =>
      db.query("UPDATE player_states SET anchor_at = anchor_at - 10000 WHERE session_id = ?").run(started.sessionId);
    pastStart();
    expect((await api("PUT", "/api/player/previous")).data.track.id).toBe(ids[1]);
    pastStart();
    expect((await api("PUT", "/api/player/previous", { skip: true })).data.track.id).toBe(ids[0]);
    expect((await api("PUT", "/api/player/previous", { skip: "yes" })).status).toBe(400);
  });
});

describe("activation and removal", () => {
  test("playing only unknown or missing tracks unloads the old track", () => {
    const user = newUser();
    const [a] = tracks(1);
    player.play(user, { trackIds: [a!] });
    const unknown = player.play(user, { trackIds: [999_999] });
    expect(unknown.track).toBeNull();
    expect(unknown.isPlaying).toBe(false);

    player.play(user, { trackIds: [a!] });
    const gone = addTrack("gone", 6000, false);
    const missing = player.play(user, { trackIds: [gone] });
    expect(missing.track).toBeNull();
    expect(missing.isPlaying).toBe(false);
    expect(rawRow(user).is_playing).toBe(0);
  });

  test("missing files are skipped along the play order, wrapping only with repeat all", () => {
    const user = newUser();
    const [a, b] = tracks(2);
    const gone = addTrack("gone", 6000, false);
    expect(player.play(user, { trackIds: [a!, gone, b!], startIndex: 1 }).track?.id).toBe(b!);
    expect(player.play(user, { trackIds: [a!, gone], startIndex: 1 }).track).toBeNull();
    player.setRepeat(user, "all");
    expect(player.play(user, { trackIds: [a!, gone], startIndex: 1 }).track?.id).toBe(a!);
  });

  test("removing the current last item stops instead of replaying the previous one", () => {
    const user = newUser();
    const [a, b, c] = tracks(3);
    player.play(user, { trackIds: [a!, b!, c!], startIndex: 2 });
    const s = player.queueRemove(user, 2);
    expect(s.track).toBeNull();
    expect(s.isPlaying).toBe(false);
    expect(s.queue.map((q) => q.track.id)).toEqual([a!, b!]);
    // with nothing loaded, all of the order is still to come
    expect(s.playOrderIndex).toBe(-1);
    expect(player.play(user).track?.id).toBe(a!);

    player.play(user, { trackIds: [a!, b!, c!], startIndex: 2 });
    player.setRepeat(user, "all");
    expect(player.queueRemove(user, 2).track?.id).toBe(a!);
  });

  test("removing the current middle item moves to its successor, keeping pause", () => {
    const user = newUser();
    const [a, b, c] = tracks(3);
    player.play(user, { trackIds: [a!, b!, c!], startIndex: 1 });
    player.pause(user);
    const s = player.queueRemove(user, 1);
    expect(s.track?.id).toBe(c!);
    expect(s.queueIndex).toBe(1);
    expect(s.isPlaying).toBe(false);
  });

  test("DELETE /queue/:index only takes a non-negative integer", async () => {
    for (const bad of ["0.5", "-1", "abc", "1e1"]) {
      expect((await api("DELETE", `/api/player/queue/${bad}`)).status).toBe(400);
    }
    expect((await api("DELETE", "/api/player/queue/0")).status).toBe(200);
  });
});

describe("queue editing (the queue drawer and the context menus)", () => {
  const titles = (s: PlayerState) => s.playOrder.map((i) => s.queue.find((q) => q.index === i)!.track.id);

  test("several tracks at once: play next lines them up after the current one, in order", () => {
    const user = newUser();
    const [a, b, c] = tracks(3);
    const [x, y] = tracks(2);
    player.play(user, { trackIds: [a!, b!, c!] });
    const s = player.queueAdd(user, [x!, y!], true);
    expect(s.queue.map((q) => q.track.id)).toEqual([a!, x!, y!, b!, c!]);
    expect(s.track?.id).toBe(a!);
    expect(player.next(user).track?.id).toBe(x!);
    expect(player.next(user).track?.id).toBe(y!);
  });

  test("several tracks at once under shuffle: next in the play order, add to queue after them", () => {
    const user = newUser();
    const ids = tracks(5);
    const [x, y, z] = tracks(3);
    player.setShuffle(user, true);
    const start = player.play(user, { trackIds: ids });
    const before = titles(start);
    const next = player.queueAdd(user, [x!, y!], true);
    expect(titles(next)).toEqual([before[0]!, x!, y!, ...before.slice(1)]);
    const appended = player.queueAdd(user, [z!], false);
    expect(titles(appended)).toEqual([before[0]!, x!, y!, z!, ...before.slice(1)]);
    expect(appended.track?.id).toBe(start.track!.id);
  });

  test("unknown ids are passed over; none known is a 404; past the cap is queue_full", async () => {
    const user = newUser();
    const [a, b] = tracks(2);
    player.play(user, { trackIds: [a!] });
    expect(player.queueAdd(user, [999_999, b!], false).queue.map((q) => q.track.id)).toEqual([a!, b!]);
    expect(() => player.queueAdd(user, [999_998], false)).toThrow();
    const over = Array.from({ length: player.MAX_QUEUE }, () => a!);
    expect(() => player.queueAdd(user, over, false)).toThrow();
    expect(player.getState(user).queue).toHaveLength(2);
    // over HTTP: trackIds must be an array of numbers
    expect((await api("POST", "/api/player/queue", { trackIds: "1,2" })).status).toBe(400);
    expect((await api("POST", "/api/player/queue", { trackIds: [999_997] })).status).toBe(404);
    expect((await api("POST", "/api/player/queue", { trackIds: [a!, b!], next: true })).status).toBe(200);
  });

  test("an empty queue gets the added tracks loaded, paused, the others queued after it", () => {
    const user = newUser();
    const [a, b] = tracks(2);
    const s = player.queueAdd(user, [a!, b!], false);
    expect(s.track?.id).toBe(a!);
    expect(s.isPlaying).toBe(false);
    expect(s.queue).toHaveLength(2);
    expect(s.queued).toEqual([1]);
  });

  test("clear keeping the current song: it plays on, where it was, as the only entry", () => {
    const user = newUser();
    const ids = tracks(4, 60_000);
    player.setShuffle(user, true);
    const start = player.play(user, { trackIds: ids, startIndex: 2 });
    elapse(user, 10_000);
    const cleared = player.queueClear(user, { keepCurrent: true });
    expect(cleared.queue.map((q) => q.track.id)).toEqual([start.track!.id]);
    expect(cleared.queueIndex).toBe(0);
    expect(cleared.playOrder).toEqual([0]);
    expect(cleared.isPlaying).toBe(true);
    expect(cleared.positionMs).toBeGreaterThan(9000);
    // what comes after it is what gets added next
    const [x] = tracks(1);
    player.queueAdd(user, x!, false);
    expect(player.next(user).track?.id).toBe(x!);
  });

  test("clear keeping the current song with nothing loaded empties it; plain clear stops", async () => {
    const user = newUser();
    const [a, b] = tracks(2);
    player.play(user, { trackIds: [a!, b!], startIndex: 1 });
    player.queueRemove(user, 1); // the last one: stopped, the queue kept
    expect(player.queueClear(user, { keepCurrent: true }).queue).toHaveLength(0);
    player.play(user, { trackIds: [a!, b!] });
    const all = player.queueClear(user);
    expect(all.queue).toHaveLength(0);
    expect(all.track).toBeNull();
    // over HTTP: no body is the old clear-everything; keepCurrent must be a boolean
    expect((await api("POST", "/api/player/queue/clear", { keepCurrent: "yes" })).status).toBe(400);
    expect((await api("POST", "/api/player/queue/clear")).status).toBe(200);
  });

  test("move: an upcoming entry goes in front of another, or to the end; the song plays on", () => {
    const user = newUser();
    const [a, b, c, d, e] = tracks(5, 60_000);
    player.play(user, { trackIds: [a!, b!, c!, d!, e!], startIndex: 1 });
    elapse(user, 5000);
    const s = player.queueMove(user, { index: 4, before: 2, trackId: e! });
    expect(s.queue.map((q) => q.track.id)).toEqual([a!, b!, e!, c!, d!]);
    expect(s.track?.id).toBe(b!);
    expect(s.queueIndex).toBe(1);
    expect(s.positionMs).toBeGreaterThan(4000);
    const end = player.queueMove(user, { index: 2, before: null });
    expect(end.queue.map((q) => q.track.id)).toEqual([a!, b!, c!, d!, e!]);
    expect(player.next(user).track?.id).toBe(c!);
  });

  test("move under shuffle changes the play order, not the list", () => {
    const user = newUser();
    const ids = tracks(6);
    player.setShuffle(user, true);
    const start = player.play(user, { trackIds: ids });
    const order = start.playOrder;
    const last = order[5]!;
    const s = player.queueMove(user, { index: last, before: order[1]! });
    expect(s.playOrder).toEqual([order[0]!, last, ...order.slice(1, 5)]);
    expect(s.queue.map((q) => q.track.id)).toEqual(start.queue.map((q) => q.track.id));
    expect(player.next(user).queueIndex).toBe(last);
  });

  test("move refuses the current and played entries, and a queue that changed meanwhile", () => {
    const user = newUser();
    const [a, b, c, d] = tracks(4);
    player.play(user, { trackIds: [a!, b!, c!, d!], startIndex: 1 });
    expect(() => player.queueMove(user, { index: 1, before: null })).toThrow(); // the current one
    expect(() => player.queueMove(user, { index: 0, before: null })).toThrow(); // played
    expect(() => player.queueMove(user, { index: 3, before: 0 })).toThrow(); // in front of played
    expect(() => player.queueMove(user, { index: 3, before: 1 })).toThrow(); // in front of the current one
    expect(() => player.queueMove(user, { index: 3, before: 2, trackId: a! })).toThrow(); // not that track
    expect(() => player.queueMove(user, { index: 9, before: null })).toThrow();
    expect(player.getState(user).queue.map((q) => q.track.id)).toEqual([a!, b!, c!, d!]);
    // in front of itself, or of the one after it: nothing changes
    const same = player.getState(user).updatedAt;
    expect(player.queueMove(user, { index: 2, before: 3 }).updatedAt).toBe(same);
  });

  test("move with nothing loaded: in front of where play starts, it plays first", () => {
    const user = newUser();
    const [a, b, c] = tracks(3);
    player.play(user, { trackIds: [a!, b!, c!], startIndex: 2 });
    // the last one removed: stopped, the queue kept, play starts at the top of [a, b]
    const stopped = player.queueRemove(user, 2);
    expect(stopped.track).toBeNull();
    const moved = player.queueMove(user, { index: 1, before: 0 });
    expect(moved.queue.map((q) => q.track.id)).toEqual([b!, a!]);
    expect(player.play(user).track?.id).toBe(b!);
  });

  test("sort: the songs after the current one by a field, or turned round; the song plays on", async () => {
    const user = newUser();
    const c = addTrack("Cherry", 3000);
    const a = addTrack("apple", 9000);
    const b = addTrack("Banana", 1000);
    const z = addTrack("Zucchini", 5000);
    // added in this order (one millisecond is not enough to tell them apart)
    [c, a, b].forEach((id, k) => db.query("UPDATE tracks SET added_at = ? WHERE id = ?").run(1_000 + k, id));
    player.play(user, { trackIds: [z, c, a, b], startIndex: 0 });
    elapse(user, 500);
    const byTitle = player.queueSort(user, "title");
    expect(byTitle.queue.map((q) => q.track.id)).toEqual([z, a, b, c]);
    expect(byTitle.track?.id).toBe(z);
    expect(byTitle.positionMs).toBeGreaterThan(400);
    expect(player.queueSort(user, "title", true).queue.map((q) => q.track.id)).toEqual([z, c, b, a]);
    expect(player.queueSort(user, "duration").queue.map((q) => q.track.id)).toEqual([z, b, c, a]);
    expect(player.queueSort(user, "reverse").queue.map((q) => q.track.id)).toEqual([z, a, c, b]);
    // newest first by default: added last, b comes first
    expect(player.queueSort(user, "added").queue.map((q) => q.track.id)).toEqual([z, b, a, c]);
    expect(player.next(user).track?.id).toBe(b);
    expect((await api("POST", "/api/player/queue/sort", { by: "colour" })).status).toBe(400);
  });

  test("sort under shuffle orders what plays next, not the list", () => {
    const user = newUser();
    const ids = [addTrack("d"), addTrack("b"), addTrack("e"), addTrack("a"), addTrack("c")];
    player.setShuffle(user, true);
    const start = player.play(user, { trackIds: ids });
    const s = player.queueSort(user, "title");
    expect(s.queue.map((q) => q.track.id)).toEqual(start.queue.map((q) => q.track.id));
    expect(s.playOrder[0]).toBe(start.playOrder[0]!);
    const titles = s.playOrder.slice(1).map((i) => s.queue[i]!.track.title);
    expect(titles).toEqual([...titles].sort());
  });

  test("POST /queue/move validates its fields", async () => {
    const ids = tracks(3);
    await api("PUT", "/api/player/shuffle", { enabled: false });
    await api("PUT", "/api/player/play", { trackIds: ids, startIndex: 0 });
    expect((await api("POST", "/api/player/queue/move", { index: "2", before: 1 })).status).toBe(400);
    expect((await api("POST", "/api/player/queue/move", { index: 2, before: -1 })).status).toBe(400);
    expect((await api("POST", "/api/player/queue/move", { index: 2, before: 1, trackId: ids[0] })).status).toBe(409);
    const { status, data } = await api("POST", "/api/player/queue/move", { index: 2, before: 1, trackId: ids[2] });
    expect(status).toBe(200);
    expect((data as PlayerState).queue.map((q) => q.track.id)).toEqual([ids[0]!, ids[2]!, ids[1]!]);
  });
});

describe("the songs the user queued (Next in queue) play before the rest of the list", () => {
  /** Track ids after the current one, in the order they play. */
  const upNext = (s: PlayerState) => s.playOrder.slice(s.playOrderIndex + 1).map((i) => s.queue.find((q) => q.index === i)!.track.id);
  const queuedIds = (s: PlayerState) => s.queued.map((i) => s.queue.find((q) => q.index === i)!.track.id);

  test("Add to queue plays next, in the order added; then the list goes on where it was", () => {
    const user = newUser();
    const [a, b, c, d] = tracks(4);
    const [x, y] = tracks(2);
    player.play(user, { trackIds: [a!, b!, c!, d!], context: "playlist:1" });
    player.queueAdd(user, x!);
    const s = player.queueAdd(user, y!);
    expect(upNext(s)).toEqual([x!, y!, b!, c!, d!]);
    expect(queuedIds(s)).toEqual([x!, y!]);
    expect(s.context).toBe("playlist:1");
    const first = player.next(user);
    expect(first.track?.id).toBe(x!);
    expect(queuedIds(first)).toEqual([y!]);
    expect(player.next(user).track?.id).toBe(y!);
    const back = player.next(user);
    expect(back.track?.id).toBe(b!);
    expect(back.queued).toEqual([]);
    expect([player.next(user).track?.id, player.next(user).track?.id]).toEqual([c!, d!]);
  });

  test("Play next goes in front of what is queued, Add to queue after it", () => {
    const user = newUser();
    const [a, b, c] = tracks(3);
    const [x, y, z] = tracks(3);
    player.play(user, { trackIds: [a!, b!, c!] });
    player.queueAdd(user, x!);
    player.queueAdd(user, y!, true);
    const s = player.queueAdd(user, z!);
    expect(upNext(s)).toEqual([y!, x!, z!, b!, c!]);
    expect(queuedIds(s)).toEqual([y!, x!, z!]);
  });

  test("the natural end, the ticker and a device moving on by itself all take the queued ones first", () => {
    const user = newUser();
    const [a, b] = tracks(2);
    const [x, y, z] = tracks(3);
    const s = player.play(user, { trackIds: [a!, b!] });
    player.queueAdd(user, [x!, y!, z!]);
    elapse(user, 5000);
    expect(player.finished(user, a!, s.queueIndex).track?.id).toBe(x!);
    elapsePastEnd(user);
    player.tick();
    const ticked = player.getState(user);
    expect(ticked.track?.id).toBe(y!);
    // the device that plays went on to z by itself
    const zIndex = ticked.queue.find((q) => q.track.id === z!)!.index;
    const synced = player.sync(user, { sessionId: ticked.sessionId, trackId: z!, queueIndex: zIndex, positionMs: 0, isPlaying: true });
    expect(synced.track?.id).toBe(z!);
    expect(synced.queued).toEqual([]);
    expect(upNext(synced)).toEqual([b!]);
  });

  test("shuffle neither skips nor reorders them: on or off, they stay next", () => {
    const user = newUser();
    const ids = tracks(8);
    const [x, y] = tracks(2);
    const start = player.play(user, { trackIds: ids, startIndex: 3 });
    player.queueAdd(user, [x!, y!]);
    const on = player.setShuffle(user, true);
    expect(upNext(on).slice(0, 2)).toEqual([x!, y!]);
    expect(on.track?.id).toBe(start.track!.id);
    // under shuffle one goes to the end of the list; off, the list puts it back next
    const shuffledAdd = player.queueAdd(user, [ids[0]!]);
    expect(upNext(shuffledAdd).slice(0, 3)).toEqual([x!, y!, ids[0]!]);
    const off = player.setShuffle(user, false);
    expect(off.track?.id).toBe(start.track!.id);
    expect(off.queue.slice(off.queueIndex + 1, off.queueIndex + 4).map((q) => q.track.id)).toEqual([x!, y!, ids[0]!]);
    expect(queuedIds(off)).toEqual([x!, y!, ids[0]!]);
    // and the list goes on in its own order after them
    expect(upNext(off).slice(3, 5)).toEqual([ids[4]!, ids[5]!]);
    expect(player.next(user).track?.id).toBe(x!);
  });

  test("autoplay's picks come after them, and never in front", () => {
    const user = newUser();
    player.setAutoplay(user, true);
    const [a] = tracks(1);
    const picks = tracks(3);
    const [x, y] = tracks(2);
    autoplay.setAutoplayPicker(({ count, exclude }) => picks.filter((id) => !exclude.has(id)).slice(0, count));
    try {
      // one song on its own: autoplay lines up its picks straight away
      expect(upNext(player.play(user, { trackIds: [a!] }))).toEqual(picks);
      const s = player.queueAdd(user, [x!, y!]);
      expect(upNext(s)).toEqual([x!, y!, ...picks]);
      expect(player.next(user).track?.id).toBe(x!);
      expect(player.next(user).track?.id).toBe(y!);
      expect(player.next(user).track?.id).toBe(picks[0]!);
    } finally {
      autoplay.setAutoplayPicker(autoplay.randomPicker);
    }
  });

  test("previous: they still come next, after the song gone back to", () => {
    const user = newUser();
    const [a, b, c] = tracks(3, 60_000);
    const [x] = tracks(1);
    player.play(user, { trackIds: [a!, b!, c!], startIndex: 1 });
    player.queueAdd(user, x!);
    const back = player.previous(user, { skip: true });
    expect(back.track?.id).toBe(a!);
    expect(upNext(back)).toEqual([x!, b!, c!]);
    expect(queuedIds(back)).toEqual([x!]);
    expect(back.queueIndex).toBe(0);
  });

  test("another list started keeps them, next after its first song; a jump says which are queued", () => {
    const user = newUser();
    const [a, b, c, d, e] = tracks(5);
    const [x, y] = tracks(2);
    player.play(user, { trackIds: [a!, b!] });
    player.queueAdd(user, [x!, y!]);
    const other = player.play(user, { trackIds: [c!, d!, e!], startIndex: 1, context: "playlist:2" });
    expect(other.track?.id).toBe(d!);
    expect(upNext(other)).toEqual([x!, y!, e!]);
    expect(queuedIds(other)).toEqual([x!, y!]);
    // the queue drawer's jump to y: x is skipped, nothing else is queued
    const jumped = player.play(user, { trackIds: [y!, e!], startIndex: 0, keepOrder: true, queued: 0 });
    expect(jumped.track?.id).toBe(y!);
    expect(jumped.queued).toEqual([]);
    expect(upNext(jumped)).toEqual([e!]);
    // a jump to e with x still queued
    const kept = player.play(user, { trackIds: [e!, x!, c!], startIndex: 0, keepOrder: true, queued: 1 });
    expect(queuedIds(kept)).toEqual([x!]);
    // under shuffle too
    player.setShuffle(user, true);
    const shuffled = player.play(user, { trackIds: [a!, b!, c!, d!], startIndex: 2 });
    expect(shuffled.track?.id).toBe(c!);
    expect(upNext(shuffled)[0]).toBe(x!);
    expect(queuedIds(shuffled)).toEqual([x!]);
  });

  test("edits: remove one, drag one into or out of them, sort them among themselves, clear", async () => {
    const user = newUser();
    const m = addTrack("m");
    const d = addTrack("d");
    const b = addTrack("b");
    const [x, y, z] = [addTrack("x"), addTrack("y"), addTrack("c")];
    player.play(user, { trackIds: [m, d, b] });
    player.queueAdd(user, [x, y, z]);
    // removed: the others stay queued
    const removed = player.queueRemove(user, 1);
    expect(queuedIds(removed)).toEqual([y, z]);
    // a song of the list dropped in front of a queued one is queued from then on
    const dIndex = removed.queue.find((q) => q.track.id === d)!.index;
    const joined = player.queueMove(user, { index: dIndex, before: removed.queued[1]!, trackId: d });
    expect(upNext(joined)).toEqual([y, d, z, b]);
    expect(queuedIds(joined)).toEqual([y, d, z]);
    // one dragged to the end is not
    const left = player.queueMove(user, { index: joined.queued[0]!, before: null });
    expect(upNext(left)).toEqual([d, z, b, y]);
    expect(queuedIds(left)).toEqual([d, z]);
    // dropped where the two meet, a song stays what it was
    const bIndex = left.queue.find((q) => q.track.id === b)!.index;
    const edge = player.queueMove(user, { index: left.queued[0]!, before: bIndex });
    expect(upNext(edge)).toEqual([z, d, b, y]);
    expect(queuedIds(edge)).toEqual([z, d]);
    // sorted, they are sorted among themselves and stay first
    const sorted = player.queueSort(user, "title");
    expect(upNext(sorted)).toEqual([z, d, b, y]); // "c", "d" | "b", "y"
    const reversed = player.queueSort(user, "reverse");
    expect(upNext(reversed)).toEqual([d, z, y, b]);
    expect(queuedIds(reversed)).toEqual([d, z]);
    expect(player.queueClear(user, { keepCurrent: true }).queued).toEqual([]);
    // over HTTP: queued must be a whole number of at least 0
    expect((await api("PUT", "/api/player/play", { trackIds: [m, d], queued: -1 })).status).toBe(400);
    expect((await api("PUT", "/api/player/play", { trackIds: [m, d], queued: "1" })).status).toBe(400);
  });

  test("Add to queue with nothing loaded: it is what play starts with", () => {
    const user = newUser();
    const [a, b] = tracks(2);
    const [x] = tracks(1);
    player.play(user, { trackIds: [a!, b!], startIndex: 1 });
    // the last one removed: stopped, the queue kept, play would start at the top
    expect(player.queueRemove(user, 1).track).toBeNull();
    const s = player.queueAdd(user, x!);
    expect(s.track?.id).toBe(x!);
    expect(s.isPlaying).toBe(false);
    expect(upNext(s)).toEqual([a!]);
    expect(player.play(user).track?.id).toBe(x!);
  });

  test("the state every device gets says which songs are queued", () => {
    const user = newUser();
    const [a, b] = tracks(2);
    const [x] = tracks(1);
    player.play(user, { trackIds: [a!, b!] });
    const rec = record(user);
    player.queueAdd(user, x!);
    rec.off();
    const frame = rec.states().at(-1)!;
    expect(queuedIds(frame)).toEqual([x!]);
    expect(upNext(frame)[0]).toBe(x!);
  });
});

describe("oversized queues and the ticker", () => {
  test("a huge play request keeps the window around the chosen track", () => {
    const user = newUser();
    const ids = tracks(3);
    const huge = Array.from({ length: 260_000 }, (_, i) => ids[i % 3]!);
    const s = player.play(user, { trackIds: huge, startIndex: 250_001 });
    expect(s.queue).toHaveLength(player.MAX_QUEUE);
    expect(s.track?.id).toBe(huge[250_001]!);
    expect(s.queue[s.queueIndex]?.track.id).toBe(huge[250_001]!);
    expect(() => player.queueAdd(user, ids[0]!, false)).toThrow();
  });

  test("an oversized queue already in the database is trimmed on read", () => {
    const user = newUser();
    const ids = tracks(3);
    player.play(user, { trackIds: ids });
    const huge = Array.from({ length: 260_000 }, (_, i) => ids[i % 3]!);
    db.query("UPDATE player_states SET queue_json = ?, queue_index = ?, track_id = ?, is_playing = 1 WHERE user_id = ?").run(
      JSON.stringify(huge),
      200_000,
      huge[200_000]!,
      user,
    );
    expect(() => player.tick()).not.toThrow();
    const s = player.getState(user);
    expect(s.queue).toHaveLength(player.MAX_QUEUE);
    expect(s.queue[s.queueIndex]?.track.id).toBe(huge[200_000]!);
  });

  test("one account failing does not stop the ticker for the others", () => {
    const broken = newUser();
    const fine = newUser();
    const [a, b] = tracks(2);
    player.play(broken, { trackIds: [a!, b!] });
    player.play(fine, { trackIds: [a!, b!] });
    elapsePastEnd(broken);
    elapsePastEnd(fine);
    db.exec(`CREATE TEMP TRIGGER player_test_boom BEFORE UPDATE ON player_states
             WHEN OLD.user_id = '${broken}' BEGIN SELECT RAISE(ABORT, 'boom'); END`);
    try {
      expect(() => player.tick()).not.toThrow();
    } finally {
      db.exec("DROP TRIGGER player_test_boom");
    }
    expect(player.getState(fine).track?.id).toBe(b!);
    // the failed transition rolled back whole instead of leaving half a state behind
    expect(player.getState(broken).track?.id).toBe(a!);
  });
});

describe("subscriptions", () => {
  test("a late second unsubscribe does not orphan a newer subscriber", () => {
    const user = newUser();
    const first: PlayerFrame[] = [];
    const second: PlayerFrame[] = [];
    const off1 = player.subscribe(user, (f) => first.push(f));
    off1(); // abort
    const off2 = player.subscribe(user, (f) => second.push(f)); // the reconnect
    off1(); // cancel, arriving late
    player.broadcast(user);
    expect(second).toHaveLength(1);
    expect(first).toHaveLength(0);
    off2();
  });
});

describe("the ticker's grace past the end", () => {
  test("the ticker ends a track only once its clock is END_GRACE_MS past the duration", () => {
    const user = newUser();
    const [a, b] = tracks(2);
    player.play(user, { trackIds: [a!, b!] });
    // the server clock reaching the duration is not the end: the device's audio is behind it
    elapse(user, 6000);
    player.tick();
    let s = player.getState(user);
    expect(s.track?.id).toBe(a!);
    expect(s.isPlaying).toBe(true);
    expect(s.positionMs).toBe(6000); // clients are never told a position past the end
    elapse(user, player.END_GRACE_MS - 1000);
    player.tick();
    expect(player.getState(user).track?.id).toBe(a!);
    // nobody reported the end: the ticker does, once the grace has run out
    elapse(user, 1000);
    player.tick();
    s = player.getState(user);
    expect(s.track?.id).toBe(b!);
    expect(s.positionMs).toBeLessThan(500);
  });

  test("a device reporting the end does not wait for the grace", () => {
    const user = newUser();
    const [a, b] = tracks(2);
    player.play(user, { trackIds: [a!, b!] });
    elapse(user, 5900);
    expect(player.finished(user, a!, 0).track?.id).toBe(b!);
  });
});

describe("the device that plays goes away", () => {
  const phone = { id: "device-phone-1", name: "Phone" };
  const laptop = { id: "device-laptop-1", name: "Laptop" };
  /** The ticker noticing that the phone left, then again once the grace is over. */
  const tickPastGrace = (at = Date.now()) => {
    player.tick(at);
    player.tick(at + player.DEVICE_GRACE_MS);
  };

  test("after the grace the music is paused where it left, and no plays are made up", () => {
    const user = newUser();
    const [a, b] = tracks(2, 600_000);
    const leave = player.subscribe(user, () => {}, phone);
    player.play(user, { trackIds: [a!, b!] }, phone);
    elapse(user, 42_000);
    player.tick(Date.now() + 5 * player.DEVICE_GRACE_MS); // connected: nobody is missed
    expect(player.getState(user).isPlaying).toBe(true);
    leave();
    const at = Date.now();
    player.tick(at);
    player.tick(at + player.DEVICE_GRACE_MS - 1000);
    expect(player.getState(user).isPlaying).toBe(true);
    const remote = record(user);
    player.tick(at + player.DEVICE_GRACE_MS);
    remote.off();
    const s = player.getState(user);
    expect(remote.states()).toHaveLength(1);
    expect(s).toMatchObject({ isPlaying: false, pausedAway: true, track: { id: a! } });
    expect(s.positionMs).toBeGreaterThanOrEqual(42_000);
    expect(s.positionMs).toBeLessThan(44_000);
    player.tick(at + 3_600_000); // an hour on, still there
    expect(plays(user, b!)).toBe(0);
    // pressing play anywhere goes on from there
    const again = player.play(user, {}, laptop);
    expect(again).toMatchObject({ isPlaying: true, pausedAway: false, activeDevice: { id: laptop.id } });
    expect(again.positionMs).toBeGreaterThanOrEqual(42_000);
  });

  test("coming back within the grace changes nothing, and the next leaving counts afresh", () => {
    const user = newUser();
    const [a] = tracks(1, 600_000);
    let leave = player.subscribe(user, () => {}, phone);
    player.play(user, { trackIds: [a!] }, phone);
    leave();
    const at = Date.now();
    player.tick(at);
    leave = player.subscribe(user, () => {}, phone);
    player.tick(at + 50_000);
    leave();
    player.tick(at + 1000);
    player.tick(at + player.DEVICE_GRACE_MS - 5000);
    expect(player.getState(user).isPlaying).toBe(true);
  });

  test("a phone that played on takes the pause back: with its position, or the end of its song", () => {
    for (const report of ["sync", "finished"] as const) {
      const user = newUser();
      const [a, b] = tracks(2, 600_000);
      player.subscribe(user, () => {}, phone)();
      const started = player.play(user, { trackIds: [a!, b!] }, phone);
      tickPastGrace();
      expect(player.getState(user).pausedAway).toBe(true);
      const s =
        report === "sync"
          ? player.sync(user, { sessionId: started.sessionId, trackId: a!, queueIndex: 0, positionMs: 90_000, isPlaying: true }, phone)
          : player.finished(user, a!, 0, phone);
      expect(s).toMatchObject({ isPlaying: true, pausedAway: false, track: { id: report === "sync" ? a! : b! } });
      if (report === "sync") expect(s.positionMs).toBeGreaterThanOrEqual(90_000);
    }
  });

  test("someone pausing it is a plain pause: a late end of the song is ignored", () => {
    const user = newUser();
    const [a, b] = tracks(2, 600_000);
    player.play(user, { trackIds: [a!, b!] }, phone);
    expect(player.pause(user).pausedAway).toBe(false);
    expect(player.finished(user, a!, 0, phone)).toMatchObject({ isPlaying: false, track: { id: a! } });
  });

  test("a client that names no device is never missed", () => {
    const user = newUser();
    const [a] = tracks(1, 600_000);
    player.play(user, { trackIds: [a!] });
    tickPastGrace();
    expect(player.getState(user).isPlaying).toBe(true);
  });
});

describe("the sleep timer", () => {
  test("it pauses once its time is up, where the music is then, and is over", () => {
    const user = newUser();
    const [a] = tracks(1, 3_600_000);
    player.play(user, { trackIds: [a!] });
    const set = player.setSleep(user, { minutes: 30 });
    expect(set.sleepAt).toBeGreaterThan(Date.now() + 29 * 60_000);
    player.tick(Date.now() + 29 * 60_000);
    expect(player.getState(user).isPlaying).toBe(true);
    db.query("UPDATE player_states SET sleep_at = ? WHERE user_id = ?").run(Date.now() - 1, user);
    elapse(user, 60_000);
    player.tick();
    const s = player.getState(user);
    expect(s).toMatchObject({ isPlaying: false, sleepAt: null, track: { id: a! } });
    expect(s.positionMs).toBeGreaterThanOrEqual(60_000);
    // play after it plays on
    expect(player.play(user).isPlaying).toBe(true);
    player.tick();
    expect(player.getState(user).isPlaying).toBe(true);
  });

  test("one that runs out while paused does not stop the next play", () => {
    const user = newUser();
    const [a] = tracks(1, 3_600_000);
    player.play(user, { trackIds: [a!] });
    player.setSleep(user, { minutes: 30 });
    player.pause(user);
    db.query("UPDATE player_states SET sleep_at = ? WHERE user_id = ?").run(Date.now() - 1, user);
    expect(player.getState(user).sleepAt).toBeNull();
    player.tick();
    player.play(user);
    player.tick();
    expect(player.getState(user).isPlaying).toBe(true);
  });

  test("the end of this song: held there whatever repeat says, and play goes on with the next", () => {
    for (const repeat of ["off", "one", "all"] as const) {
      const user = newUser();
      const [a, b] = tracks(2);
      player.play(user, { trackIds: [a!, b!] });
      player.setRepeat(user, repeat);
      player.setSleep(user, { afterTrack: true });
      elapse(user, 6000);
      const ended = player.finished(user, a!, 0);
      expect(ended).toMatchObject({ isPlaying: false, sleepAfterTrack: false, positionMs: 6000, track: { id: a! } });
      expect(plays(user, b!)).toBe(0);
      expect(player.play(user).track?.id).toBe(repeat === "one" ? a! : b!);
    }
  });

  test("over the API: minutes, the end of the song, off; anything else is refused", async () => {
    const [a] = tracks(1, 60_000);
    await api("PUT", "/api/player/play", { trackIds: [a!] });
    expect((await api("PUT", "/api/player/sleep", { minutes: 15 })).data.sleepAt).toBeGreaterThan(Date.now());
    expect((await api("PUT", "/api/player/sleep", { afterTrack: true })).data).toMatchObject({ sleepAt: null, sleepAfterTrack: true });
    expect((await api("PUT", "/api/player/sleep", { off: true })).data).toMatchObject({ sleepAt: null, sleepAfterTrack: false });
    for (const body of [{}, { minutes: 0 }, { minutes: "15" }, { minutes: 100_000 }]) {
      expect((await api("PUT", "/api/player/sleep", body)).status).toBe(400);
    }
  });
});

describe("putting a removed queue entry back (web/src/undo.ts)", () => {
  /** What restoreToQueue does, on the player itself. */
  function undo(user: string, removed: RemovedFromQueue): PlayerState {
    const now = player.getState(user);
    const added = player.queueAdd(user, removed.trackId, true);
    const move = restorePlan(now, added, removed);
    return move ? player.queueMove(user, { index: move.index, before: move.before, trackId: removed.trackId, queued: removed.queued }) : added;
  }
  const upNext = (s: PlayerState) => s.playOrder.slice(s.playOrderIndex + 1).map((i) => s.queue.find((q) => q.index === i)!.track.id);

  for (const shuffle of [false, true]) {
    for (const place of ["first", "middle", "last"] as const) {
      test(`the ${place} one coming up${shuffle ? ", shuffled" : ""}: back where it was`, () => {
        const user = newUser();
        player.setShuffle(user, shuffle);
        const before = player.play(user, { trackIds: tracks(6), startIndex: 0 });
        const coming = before.playOrder.slice(1);
        const index = coming[place === "first" ? 0 : place === "middle" ? 2 : 4] as number;
        const removed = removedFromQueue(before, player.queueRemove(user, index), index)!;
        expect(upNext(player.getState(user))).toHaveLength(4);
        const after = undo(user, removed);
        expect(upNext(after)).toEqual(upNext(before));
        expect(after.queued).toEqual([]);
      });

      test(`the ${place} one of three queued${shuffle ? ", shuffled" : ""}: back where it was, still queued`, () => {
        const user = newUser();
        player.setShuffle(user, shuffle);
        player.play(user, { trackIds: tracks(4), startIndex: 0 });
        const before = player.queueAdd(user, tracks(3));
        expect(before.queued).toHaveLength(3);
        const index = before.queued[place === "first" ? 0 : place === "middle" ? 1 : 2] as number;
        const removed = removedFromQueue(before, player.queueRemove(user, index), index)!;
        const after = undo(user, removed);
        expect(upNext(after)).toEqual(upNext(before));
        expect(after.queued).toHaveLength(3);
      });

      test(`the ${place} one after two queued${shuffle ? ", shuffled" : ""}: back where it was, not queued`, () => {
        const user = newUser();
        player.setShuffle(user, shuffle);
        player.play(user, { trackIds: tracks(5), startIndex: 0 });
        const before = player.queueAdd(user, tracks(2));
        const index = before.playOrder.slice(3)[place === "first" ? 0 : place === "middle" ? 1 : 3] as number;
        const removed = removedFromQueue(before, player.queueRemove(user, index), index)!;
        const after = undo(user, removed);
        expect(upNext(after)).toEqual(upNext(before));
        expect(after.queued).toHaveLength(2);
      });
    }
  }

  test("the next song started meanwhile: still in front of the one that followed it", () => {
    const user = newUser();
    const ids = tracks(5);
    const before = player.play(user, { trackIds: ids });
    const removed = removedFromQueue(before, player.queueRemove(user, 3), 3)!;
    player.next(user);
    expect(upNext(undo(user, removed))).toEqual([ids[2]!, ids[3]!, ids[4]!]);
  });

  test("the queue was replaced meanwhile: it plays next", () => {
    const user = newUser();
    const removed = removedFromQueue(player.play(user, { trackIds: tracks(4) }), player.queueRemove(user, 2), 2)!;
    const [x, y] = tracks(2);
    player.play(user, { trackIds: [x!, y!] });
    expect(upNext(undo(user, removed))).toEqual([removed.trackId, y!]);
  });
});

/** How often this account has played a track (what recordPlay counts). */
function plays(user: string, trackId: number): number {
  const row = db.query("SELECT play_count FROM user_track_plays WHERE user_id = ? AND track_id = ?").get(user, trackId) as
    | { play_count: number }
    | null;
  return row?.play_count ?? 0;
}

describe("sync (PUT /api/player/sync)", () => {
  test("the same item re-anchors the clock to the device and broadcasts, without counting a play", () => {
    const user = newUser();
    const [a, b] = tracks(2, 60_000);
    const started = player.play(user, { trackIds: [a!, b!] });
    elapse(user, 5000); // the server clock ran ahead while the device was still buffering
    const sub = record(user);
    const s = player.sync(user, { sessionId: started.sessionId, trackId: a!, queueIndex: 0, positionMs: 1200.7, isPlaying: true });
    sub.off();
    expect(s.track?.id).toBe(a!);
    expect(s.isPlaying).toBe(true);
    expect(rawRow(user).position_ms).toBe(1200);
    expect(s.positionMs).toBeGreaterThanOrEqual(1200);
    expect(s.positionMs).toBeLessThan(2000);
    expect(s.updatedAt).toBeGreaterThan(started.updatedAt);
    expect(sub.states().map((state) => state.updatedAt)).toEqual([s.updatedAt]);
    expect(plays(user, a!)).toBe(1);
  });

  test("a device that moved on by itself confirms the next item, counted as one play", () => {
    const user = newUser();
    const [a, b] = tracks(2, 60_000);
    const started = player.play(user, { trackIds: [a!, b!] });
    const report = { sessionId: started.sessionId, trackId: b!, queueIndex: 1, positionMs: 800, isPlaying: true };
    const s = player.sync(user, report);
    expect(s.track?.id).toBe(b!);
    expect(s.queueIndex).toBe(1);
    expect(s.positionMs).toBeGreaterThanOrEqual(800);
    expect(plays(user, b!)).toBe(1);
    player.sync(user, { ...report, positionMs: 2000 });
    expect(plays(user, b!)).toBe(1);
    expect(plays(user, a!)).toBe(1);
  });

  test("an offline hand-back while paused holds its position, clamped to the track", () => {
    const user = newUser();
    const [a, b] = tracks(2, 60_000);
    const started = player.play(user, { trackIds: [a!, b!] });
    const s = player.sync(user, { sessionId: started.sessionId, trackId: b!, queueIndex: 1, positionMs: 999_999, isPlaying: false });
    expect(s.track?.id).toBe(b!);
    expect(s.isPlaying).toBe(false);
    expect(s.positionMs).toBe(60_000);
    // nothing is playing, so the ticker leaves it alone
    elapse(user, 100_000);
    player.tick();
    expect(player.getState(user).positionMs).toBe(60_000);
  });

  test("a report about another queue is a 409 that changes nothing", async () => {
    const [a, b] = tracks(2, 60_000);
    const gone = addTrack("gone", 6000, false);
    const started = (await api("PUT", "/api/player/play", { trackIds: [a!, gone, b!] })).data as PlayerState;
    expect(started.queue.map((q) => q.track.id)).toEqual([a!, gone, b!]);
    const base = { sessionId: started.sessionId, trackId: a!, queueIndex: 0, positionMs: 0, isPlaying: true };
    const refused: [Record<string, unknown>, string][] = [
      [{ ...base, sessionId: "an-older-session" }, "session_changed"],
      [{ ...base, trackId: b! }, "queue_changed"],
      [{ ...base, queueIndex: 99 }, "queue_changed"],
      [{ ...base, trackId: gone, queueIndex: 1 }, "track_unavailable"],
    ];
    for (const [body, code] of refused) {
      const res = await api("PUT", "/api/player/sync", body);
      expect(res.status).toBe(409);
      expect(res.data.error.code).toBe(code);
      expect(typeof res.data.error.message).toBe("string");
    }
    expect((await api("GET", "/api/player")).data.updatedAt).toBe(started.updatedAt);

    const ok = await api("PUT", "/api/player/sync", { ...base, trackId: b!, queueIndex: 2, positionMs: 500 });
    expect(ok.status).toBe(200);
    expect(ok.data.track.id).toBe(b!);
    expect(ok.data.queueIndex).toBe(2);
  });

  test("the route validates its body", async () => {
    const good = { sessionId: "s", trackId: 1, queueIndex: 0, positionMs: 0, isPlaying: true };
    const bad: Record<string, unknown>[] = [
      { sessionId: "" },
      { sessionId: 3 },
      { trackId: 0 },
      { trackId: 1.5 },
      { trackId: "1" },
      { queueIndex: -1 },
      { positionMs: -1 },
      { positionMs: "5" },
      { isPlaying: 1 },
      { isPlaying: undefined },
    ];
    for (const patch of bad) {
      const res = await api("PUT", "/api/player/sync", { ...good, ...patch });
      expect(res.status).toBe(400);
      expect(res.data.error.code).toBe("invalid_field");
    }
  });
});

/** Read an SSE response one event at a time. */
function eventReader(res: Response): { next: (name: string) => Promise<any>; close: () => Promise<void> } {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return {
    /** The data of the next event called `name`, skipping any other. */
    async next(name) {
      const deadline = Date.now() + 2000;
      for (;;) {
        let end: number;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (/^event: (.*)$/m.exec(block)?.[1] === name) return JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? "null");
        }
        const wait = deadline - Date.now();
        if (wait <= 0) throw new Error(`no "${name}" event arrived`);
        const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`no "${name}" event arrived`)), wait));
        const { value, done } = await Promise.race([reader.read(), timeout]);
        if (done) throw new Error("the stream ended");
        buffer += decoder.decode(value, { stream: true });
      }
    },
    close: () => reader.cancel(),
  };
}

describe("heartbeats", () => {
  test("a playing account's subscribers get a clock frame without the queue; changes still send the full state", () => {
    const user = newUser();
    const [a, b] = tracks(2, 60_000);
    const started = player.play(user, { trackIds: [a!, b!] });
    const sub = record(user);
    const at = Date.now() + 5000;
    player.tick(at);
    const anchor = rawRow(user).anchor_at as number;
    expect(sub.frames).toHaveLength(1);
    expect(sub.frames[0]).toEqual({
      kind: "clock",
      clock: {
        updatedAt: started.updatedAt,
        trackId: a!,
        queueIndex: 0,
        isPlaying: true,
        positionMs: at - anchor,
        positionUpdatedAt: at,
        durationMs: 60_000,
      },
    });
    player.pause(user);
    sub.off();
    expect(sub.frames).toHaveLength(2);
    expect(sub.frames[1]!.kind).toBe("state");
    expect(sub.states()[0]!.queue).toHaveLength(2);
  });

  test("the event stream sends state on open and on changes, and clock frames in between", async () => {
    const [a, b] = tracks(2, 60_000);
    await api("PUT", "/api/player/play", { trackIds: [a!, b!] });
    const url = new URL("http://localhost/api/player/events");
    const res = await handleApi(new Request(url), url);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const events = eventReader(res);
    try {
      const opened = await events.next("state");
      expect(opened.track.id).toBe(a!);
      expect(opened.queue).toHaveLength(2);
      player.tick(Date.now() + 5000);
      const clock = await events.next("clock");
      expect(Object.keys(clock).sort()).toEqual(
        ["durationMs", "isPlaying", "positionMs", "positionUpdatedAt", "queueIndex", "trackId", "updatedAt"],
      );
      expect(clock.trackId).toBe(a!);
      expect(clock.updatedAt).toBe(opened.updatedAt);
      await api("PUT", "/api/player/next");
      const changed = await events.next("state");
      expect(changed.track.id).toBe(b!);
      // b is the last song, so autoplay lined up more after it
      expect(changed.queue.slice(0, 2).map((item: { track: { id: number } }) => item.track.id)).toEqual([a!, b!]);
    } finally {
      await events.close();
    }
  });
});

describe("autoplay (more songs when the queue runs out)", () => {
  function autoplayUser(): string {
    const user = newUser();
    player.setAutoplay(user, true);
    return user;
  }

  /** Run `body` with a picker that hands out `ids` (minus the excluded), restoring the random one. */
  function withPicker(ids: number[], body: () => void): void {
    autoplay.setAutoplayPicker(({ count, exclude }) => ids.filter((id) => !exclude.has(id)).slice(0, count));
    try {
      body();
    } finally {
      autoplay.setAutoplayPicker(autoplay.randomPicker);
    }
  }

  test("a new account has it on", () => {
    expect(player.getState(`player-test-${crypto.randomUUID()}`).autoplay).toBe(true);
  });

  test("the queue is extended once its last song starts, and plays on into the picks", () => {
    const user = autoplayUser();
    const [a, b, c] = tracks(3);
    const picks = tracks(3);
    withPicker(picks, () => {
      player.play(user, { trackIds: [a!, b!, c!] });
      // not before the last song: a long list must not grow while it plays
      expect(player.getState(user).queue).toHaveLength(3);
      player.next(user);
      expect(player.getState(user).queue).toHaveLength(3);
      const last = player.next(user);
      expect(last.track?.id).toBe(c!);
      expect(last.queue.map((item) => item.track.id)).toEqual([a!, b!, c!, ...picks]);
      // the natural end goes on instead of stopping
      elapse(user, 6000);
      const ended = player.finished(user, c!, 2);
      expect(ended.track?.id).toBe(picks[0]!);
      expect(ended.isPlaying).toBe(true);
    });
  });

  test("one song played on its own gets company straight away; the ticker carries on too", () => {
    const user = autoplayUser();
    const [a] = tracks(1);
    const picks = tracks(2);
    withPicker(picks, () => {
      const started = player.play(user, { trackId: a! });
      expect(started.queue.map((item) => item.track.id)).toEqual([a!, ...picks]);
      elapsePastEnd(user);
      player.tick();
      expect(player.getState(user).track?.id).toBe(picks[0]!);
      expect(player.getState(user).isPlaying).toBe(true);
    });
  });

  test("off, or under repeat, the queue is left alone; turning it on at the last song tops up", () => {
    const user = newUser();
    const [a] = tracks(1);
    const picks = tracks(2);
    withPicker(picks, () => {
      expect(player.play(user, { trackId: a! }).queue).toHaveLength(1);
      player.setRepeat(user, "all");
      expect(player.setAutoplay(user, true).queue).toHaveLength(1);
      player.setRepeat(user, "one");
      expect(player.getState(user).queue).toHaveLength(1);
      expect(player.setRepeat(user, "off").queue).toHaveLength(3);
    });
  });

  test("under shuffle the picks come after everything in the play order", () => {
    const user = autoplayUser();
    const list = tracks(4);
    const picks = tracks(2);
    withPicker(picks, () => {
      player.setShuffle(user, true);
      player.play(user, { trackIds: list });
      for (let i = 0; i < 3; i++) player.next(user);
      const last = player.getState(user);
      expect(last.queue).toHaveLength(6);
      expect(last.playOrder.slice(4)).toEqual([4, 5]);
      expect(player.next(user).track?.id).toBe(picks[0]!);
    });
  });

  test("an empty pick holds at the end as before", () => {
    const user = autoplayUser();
    const [a] = tracks(1);
    withPicker([], () => {
      player.play(user, { trackId: a! });
      elapse(user, 6000);
      const ended = player.finished(user, a!, 0);
      expect(ended.track?.id).toBe(a!);
      expect(ended.isPlaying).toBe(false);
    });
  });

  test("the random picker skips queued songs, missing files and, while it can, recent plays", () => {
    const user = autoplayUser();
    const queued = new Set(tracks(3));
    addTrack("gone", 6000, false);
    const picked = autoplay.randomPicker({ userId: user, count: 50, exclude: queued });
    expect(picked.length).toBeGreaterThan(0);
    expect(new Set(picked).size).toBe(picked.length);
    for (const id of picked) {
      expect(queued.has(id)).toBe(false);
      const row = db.query("SELECT file_path FROM tracks WHERE id = ?").get(id) as { file_path: string };
      expect(row.file_path).not.toContain("gone-");
    }
    // a song just played is passed over while the library has others
    const [recent] = picked;
    db.query("INSERT INTO play_history (track_id, played_at, user_id) VALUES (?, ?, ?)").run(recent!, Date.now(), user);
    for (let i = 0; i < 5; i++) {
      expect(autoplay.randomPicker({ userId: user, count: 3, exclude: queued })).not.toContain(recent!);
    }
  });

  test("PUT /api/player/autoplay sets it and validates its body", async () => {
    expect((await api("PUT", "/api/player/autoplay", { enabled: false })).data.autoplay).toBe(false);
    expect((await api("PUT", "/api/player/autoplay", { enabled: true })).data.autoplay).toBe(true);
    expect((await api("PUT", "/api/player/autoplay", { enabled: "yes" })).status).toBe(400);
  });
});

describe("the active device (one device plays, the others are remote controls)", () => {
  const phone = { id: "phone-0000-aaaa", name: "iPhone" };
  const laptop = { id: "laptop-000-bbbb", name: "Linux · Chrome" };

  /** A device with the player open (an event stream connected). */
  function connect(user: string, device: { id: string; name: string }): { frames: PlayerFrame[]; off: () => void } {
    const frames: PlayerFrame[] = [];
    const off = player.subscribe(user, (frame) => frames.push(frame), device);
    return { frames, off };
  }

  test("the first device to press play becomes the active one", () => {
    const user = newUser();
    const [a] = tracks(1);
    const s = player.play(user, { trackIds: [a!] }, phone);
    expect(s.activeDevice).toEqual(phone);
  });

  test("play from another device while the active one plays keeps the audio there (remote control)", () => {
    const user = newUser();
    const [a, b] = tracks(2);
    const l = connect(user, laptop);
    try {
      player.play(user, { trackIds: [a!] }, laptop);
      const s = player.play(user, { trackIds: [b!] }, phone);
      expect(s.track?.id).toBe(b!);
      expect(s.activeDevice?.id).toBe(laptop.id);
    } finally {
      l.off();
    }
  });

  test("play from another device takes over when the active one is gone or long paused", () => {
    const user = newUser();
    const [a] = tracks(1);
    // gone: never connected
    player.play(user, { trackIds: [a!] }, laptop);
    expect(player.toggle(user, phone).activeDevice?.id).toBe(laptop.id); // a pause: no claim
    expect(player.play(user, {}, phone).activeDevice?.id).toBe(phone.id);

    // connected but paused for longer than IDLE_TAKEOVER_MS
    const other = newUser();
    const l = connect(other, laptop);
    try {
      player.play(other, { trackIds: [a!] }, laptop);
      player.pause(other);
      expect(player.play(other, {}, phone).activeDevice?.id).toBe(laptop.id); // recently paused: stays
      player.pause(other);
      elapse(other, player.IDLE_TAKEOVER_MS + 1000);
      expect(player.play(other, {}, phone).activeDevice?.id).toBe(phone.id);
    } finally {
      l.off();
    }
  });

  test("Listen here (transfer) moves playback to the caller without stopping the clock", () => {
    const user = newUser();
    const [a] = tracks(1, 60_000);
    player.play(user, { trackIds: [a!] }, laptop);
    elapse(user, 5000);
    const s = player.transfer(user, phone);
    expect(s.activeDevice).toEqual(phone);
    expect(s.isPlaying).toBe(true);
    expect(s.positionMs).toBeGreaterThanOrEqual(5000);
  });

  test("transfer with play resumes a paused player on the new device", () => {
    const user = newUser();
    const [a] = tracks(1, 60_000);
    player.play(user, { trackIds: [a!] }, laptop);
    player.pause(user);
    const s = player.transfer(user, phone, { play: true });
    expect(s.activeDevice?.id).toBe(phone.id);
    expect(s.isPlaying).toBe(true);
  });

  test("the HTTP route reads the device from headers and refuses unknown target devices", async () => {
    const [a] = tracks(1, 60_000);
    const call = async (method: string, path: string, body: unknown, device = phone) => {
      const url = new URL(`http://localhost${path}`);
      const res = await handleApi(
        new Request(url, {
          method,
          headers: {
            "Content-Type": "application/json",
            "X-Mousa-Device": device.id,
            "X-Mousa-Device-Name": encodeURIComponent(device.name),
          },
          body: JSON.stringify(body),
        }),
        url,
      );
      return { status: res.status, data: (await res.json()) as any };
    };
    const played = await call("PUT", "/api/player/play", { trackIds: [a!] }, laptop);
    expect(played.status).toBe(200);
    const moved = await call("PUT", "/api/player/transfer", { play: true });
    expect(moved.status).toBe(200);
    expect(moved.data.activeDevice).toEqual(phone);
    const unknown = await call("PUT", "/api/player/transfer", { deviceId: "nobody-00000000" });
    expect(unknown.status).toBe(404);
  });

  test("devices connect and leave: listed in the state, announced to subscribers", () => {
    const user = newUser();
    const watcher = record(user);
    const p = connect(user, phone);
    const l = connect(user, laptop);
    try {
      expect(player.getState(user).devices.map((d) => d.id)).toEqual([phone.id, laptop.id]);
      const announced = watcher.frames.filter((f) => f.kind === "devices");
      expect(announced.length).toBe(2);
      l.off();
      expect(player.getState(user).devices.map((d) => d.id)).toEqual([phone.id]);
      // a second off() (abort + cancel) changes nothing
      l.off();
      expect(watcher.frames.filter((f) => f.kind === "devices").length).toBe(3);
    } finally {
      p.off();
      watcher.off();
    }
  });

  test("a device that just dropped its stream still holds playback during the grace", () => {
    const user = newUser();
    const [a, b] = tracks(2);
    const l = connect(user, laptop);
    player.play(user, { trackIds: [a!] }, laptop);
    l.off(); // a network blip
    const s = player.play(user, { trackIds: [b!] }, phone);
    expect(s.activeDevice?.id).toBe(laptop.id);
  });

  test("a device's sync while playing makes it the active one (handing back offline playback)", () => {
    const user = newUser();
    const [a] = tracks(1, 60_000);
    const s0 = player.play(user, { trackIds: [a!] }, laptop);
    const s = player.sync(user, { sessionId: s0.sessionId, trackId: a!, queueIndex: 0, positionMs: 1000, isPlaying: true }, phone);
    expect(s.activeDevice?.id).toBe(phone.id);
  });

  test("a paused device whose stream is closed (a phone gone to the background) loses playback to play pressed elsewhere", () => {
    const user = newUser();
    const [a] = tracks(1, 60_000);
    const p = connect(user, phone);
    player.play(user, { trackIds: [a!] }, phone);
    player.pause(user, { caller: phone });
    // connected and paused a moment ago: the laptop's play is a remote control's
    expect(player.play(user, {}, laptop).activeDevice?.id).toBe(phone.id);
    player.pause(user, { caller: laptop });
    // the phone lets its stream go in the background: within the grace, but no longer listening
    p.off();
    const s = player.play(user, {}, laptop);
    expect(s.activeDevice?.id).toBe(laptop.id);
    expect(s.isPlaying).toBe(true);
  });

  test("reports from a device that is not the one playing are ignored while that one is around", () => {
    const user = newUser();
    const [a, b] = tracks(2, 60_000);
    const l = connect(user, laptop);
    const p = connect(user, phone);
    try {
      const s0 = player.play(user, { trackIds: [a!, b!] }, laptop);
      elapse(user, 40_000);
      // the phone played until a moment ago and has not heard that the laptop took over
      const synced = player.sync(user, { sessionId: s0.sessionId, trackId: a!, queueIndex: 0, positionMs: 1000, isPlaying: true }, phone);
      expect(synced.activeDevice?.id).toBe(laptop.id);
      expect(synced.positionMs).toBeGreaterThan(30_000);
      expect(synced.updatedAt).toBe(player.getState(user).updatedAt);
      // nor does its "the track ended" skip what the laptop plays
      const ended = player.finished(user, a!, 0, phone);
      expect(ended.track?.id).toBe(a!);
      // the laptop's own reports go through
      expect(player.finished(user, a!, 0, laptop).track?.id).toBe(b!);
      // a client that does not say which device it is (an older one) is taken at its word
      expect(player.sync(user, { sessionId: s0.sessionId, trackId: b!, queueIndex: 1, positionMs: 2000, isPlaying: true }).positionMs).toBeLessThan(3000);
    } finally {
      l.off();
      p.off();
    }
  });

  test("transfer from the device that plays starts the new one where its audio was", () => {
    const user = newUser();
    const [a] = tracks(1, 60_000);
    const l = connect(user, laptop);
    const p = connect(user, phone);
    try {
      player.play(user, { trackIds: [a!] }, laptop);
      elapse(user, 20_000);
      // the clock ran ahead of the laptop's audio (buffering): the phone goes on from what was heard
      const s = player.transfer(user, phone, { play: true, positionMs: 18_000, caller: laptop });
      expect(s.activeDevice?.id).toBe(phone.id);
      expect(s.isPlaying).toBe(true);
      expect(s.positionMs).toBeGreaterThanOrEqual(18_000);
      expect(s.positionMs).toBeLessThan(19_000);
      // a remote's idea of the position is not taken
      elapse(user, 5000);
      const back = player.transfer(user, laptop, { positionMs: 1000, caller: laptop });
      expect(back.positionMs).toBeGreaterThan(20_000);
    } finally {
      l.off();
      p.off();
    }
  });

  test("device ids and names from the client are checked", () => {
    expect(player.cleanDevice("short", "x")).toBeNull();
    expect(player.cleanDevice("ok-device-id-1", "")).toEqual({ id: "ok-device-id-1", name: "Unknown device" });
    expect(player.cleanDevice("ok-device-id-1", "a\u0000b".padEnd(100, "c"))!.name.length).toBe(60);
    expect(player.cleanDevice("bad id with spaces", "x")).toBeNull();
  });
});
