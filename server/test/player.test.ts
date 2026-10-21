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
// requests without a session still look one up, which needs better-auth's tables
await (await import("../src/auth.ts")).ensureAuthTables();
type PlayerState = import("../src/types.ts").PlayerState;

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

const newUser = () => `player-test-${crypto.randomUUID()}`;

/** Pretend `ms` of playback went by. */
function elapse(user: string, ms: number): void {
  db.query("UPDATE player_states SET anchor_at = anchor_at - ? WHERE user_id = ?").run(ms, user);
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
    elapse(user, 6000);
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
    elapse(user, 6000);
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
    const frames: PlayerState[] = [];
    const off = player.subscribe(user, (s) => frames.push(s));
    player.broadcast(user);
    off();
    const anchor = rawRow(user).anchor_at as number;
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
    elapse(user, 6000);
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
    elapse(shuffled, 6000);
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

  test("appending goes to the end of the order; removing keeps the rest in place", () => {
    const user = newUser();
    const ids = tracks(5);
    player.setShuffle(user, true);
    const s = player.play(user, { trackIds: ids });
    const extra = addTrack("appended");
    const added = player.queueAdd(user, extra, false);
    expect(added.playOrder.slice(0, 5)).toEqual(s.playOrder);
    expect(added.playOrder[5]).toBe(5);

    const victim = s.playOrder[3]!; // not the current one
    const removed = player.queueRemove(user, victim);
    const expected = added.playOrder.filter((i) => i !== victim).map((i) => (i > victim ? i - 1 : i));
    expect(removed.playOrder).toEqual(expected);
    expect(removed.track?.id).toBe(s.track!.id);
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
    elapse(broken, 6000);
    elapse(fine, 6000);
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
    const first: PlayerState[] = [];
    const second: PlayerState[] = [];
    const off1 = player.subscribe(user, (s) => first.push(s));
    off1(); // abort
    const off2 = player.subscribe(user, (s) => second.push(s)); // the reconnect
    off1(); // cancel, arriving late
    player.broadcast(user);
    expect(second).toHaveLength(1);
    expect(first).toHaveLength(0);
    off2();
  });
});
