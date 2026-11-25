/**
 * Song gifts (server/src/gifts.ts): who may send what to whom, how each side lists them,
 * opening, reacting, unsending, the live `gifts` frames each side hears, and cleanup when the
 * track or the account goes. The HTTP layer is exercised through handleApi with device
 * tokens (one per account), the way social.test.ts does it.
 *
 *   bun test server/test/gifts.test.ts
 */
import "./setup.ts";
import { describe, expect, test } from "bun:test";
import { db } from "../src/db.ts";
import { handleApi } from "../src/api.ts";
import { createDeviceToken, ensureAuthTables, transferOwnership } from "../src/auth.ts";
import { deleteTrack } from "../src/library.ts";
import * as gifts from "../src/gifts.ts";
import * as social from "../src/social.ts";
import { subscribe, type PlayerFrame } from "../src/player.ts";
import type { Gift, GiftEvent } from "../src/types.ts";

await ensureAuthTables();

let counter = 0;
function addUser(name: string, { anonymous = false } = {}): { id: string; email: string; token: string } {
  const id = `gifts-test-${++counter}-${crypto.randomUUID()}`;
  const email = `gifts-${name.toLowerCase()}-${counter}@example.com`;
  const now = Date.now();
  db.query(
    "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, isAnonymous) VALUES (?, ?, ?, 1, ?, ?, ?)",
  ).run(id, name, email, now, now, anonymous ? 1 : 0);
  return { id, email, token: createDeviceToken(id, "gifts-test") };
}

/** A three-minute song unless told otherwise; durationMs 0 = length unknown. */
function addTrack(title: string, durationMs = 180_000): number {
  const inserted = db
    .query(
      `INSERT INTO tracks (title, artist, duration_ms, file_path, file_name, file_size, added_at, source)
       VALUES (?, 'X', ?, ?, ?, 1, ?, 'youtube') RETURNING id`,
    )
    .get(title, durationMs, `/nonexistent/${title}-${++counter}-${crypto.randomUUID()}.m4a`, `${title}.m4a`, Date.now()) as { id: number };
  return inserted.id;
}

type Account = ReturnType<typeof addUser>;

async function call(as: Account, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const url = new URL(`http://localhost${path}`);
  const res = await handleApi(
    new Request(url, {
      method,
      headers: { authorization: `Bearer ${as.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    url,
  );
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

function befriend(a: Account, b: Account): void {
  const { person } = social.requestFriend(a.id, { userId: b.id });
  expect(social.acceptRequest(b.id, person.requestId!)).toBe(true);
}

/** Two friends and a song. */
function pair(): { alice: Account; bob: Account; trackId: number } {
  const alice = addUser("Alice");
  const bob = addUser("Bob");
  befriend(alice, bob);
  return { alice, bob, trackId: addTrack("Song") };
}

async function send(from: Account, to: Account, trackId: number, extra: Record<string, unknown> = {}): Promise<Gift> {
  const res = await call(from, "POST", "/api/gifts", { to: to.id, trackId, theme: "love", ...extra });
  expect(res.status).toBe(201);
  return res.body as Gift;
}

describe("sending", () => {
  test("a friend gets the gift; the answer is the sender's view of it", async () => {
    const { alice, bob, trackId } = pair();
    const res = await call(alice, "POST", "/api/gifts", {
      to: bob.id,
      trackId,
      theme: "friends",
      emojis: [" 🎉 ", "❤️", "👨‍👩‍👧"],
      note: "  thought of you\nall day  ",
      startMs: 30_000,
      endMs: 60_000,
    });
    expect(res.status).toBe(201);
    const gift = res.body as Gift;
    expect(gift.direction).toBe("out");
    expect(gift.from).toEqual({ id: alice.id, name: "Alice", image: null });
    expect(gift.to).toEqual({ id: bob.id, name: "Bob", image: null });
    expect(gift.track.id).toBe(trackId);
    expect(gift.track.title).toBe("Song");
    expect(gift.theme).toBe("friends");
    expect(gift.emojis).toEqual(["🎉", "❤️", "👨‍👩‍👧"]);
    expect(gift.note).toBe("thought of you\nall day");
    expect([gift.startMs, gift.endMs]).toEqual([30_000, 60_000]);
    expect([gift.openedAt, gift.reaction, gift.reactedAt]).toEqual([null, null, null]);
    expect(gift.createdAt).toBeGreaterThan(0);
  });

  test("defaults: no emojis, no note, the whole song", async () => {
    const { alice, bob, trackId } = pair();
    const gift = await send(alice, bob, trackId);
    expect([gift.emojis, gift.note, gift.startMs, gift.endMs]).toEqual([[], "", null, null]);
    const nulls = await send(alice, bob, trackId, { emojis: null, note: null, startMs: null, endMs: null });
    expect([nulls.emojis, nulls.note, nulls.startMs, nulls.endMs]).toEqual([[], "", null, null]);
  });

  test("only to friends, never to myself", async () => {
    const { alice, bob, trackId } = pair();
    const stranger = addUser("Stranger");
    const self = await call(alice, "POST", "/api/gifts", { to: alice.id, trackId, theme: "love" });
    expect(self.status).toBe(400);
    expect(JSON.stringify(self.body)).toContain("invalid_field");
    const notFriends = await call(alice, "POST", "/api/gifts", { to: stranger.id, trackId, theme: "love" });
    expect(notFriends.status).toBe(403);
    expect(JSON.stringify(notFriends.body)).toContain("not_friends");
    expect((await call(alice, "POST", "/api/gifts", { to: "nobody", trackId, theme: "love" })).status).toBe(403);
    // a pending request is not a friendship
    social.requestFriend(alice.id, { userId: stranger.id });
    expect((await call(alice, "POST", "/api/gifts", { to: stranger.id, trackId, theme: "love" })).status).toBe(403);
    // after unfriending, no more gifts
    social.unfriend(alice.id, bob.id);
    expect((await call(alice, "POST", "/api/gifts", { to: bob.id, trackId, theme: "love" })).status).toBe(403);
    expect(db.query("SELECT COUNT(*) AS n FROM gifts WHERE sender_id = ?").get(alice.id)).toEqual({ n: 0 });
  });

  test("an unknown track is a 404", async () => {
    const { alice, bob } = pair();
    const res = await call(alice, "POST", "/api/gifts", { to: bob.id, trackId: 99_999_999, theme: "love" });
    expect(res.status).toBe(404);
  });

  test("bad fields are 400 invalid_field", async () => {
    const { alice, bob, trackId } = pair();
    const bad: Record<string, unknown>[] = [
      { theme: "romance" },
      { theme: undefined },
      { to: undefined },
      { to: 42 },
      { trackId: "abc" },
      { emojis: "❤️" },
      { emojis: ["❤️", "🎉", "🌻", "🔥"] },
      { emojis: ["❤️", "❤️"] },
      { emojis: ["❤️", " ❤️ "] },
      { emojis: ["abc"] },
      { emojis: [""] },
      { emojis: ["  "] },
      { emojis: [3] },
      { emojis: ["❤️".repeat(9)] }, // 18 UTF-16 units
      { note: 5 },
      { note: "x".repeat(281) },
      { startMs: -1 },
      { startMs: 1.5 },
      { startMs: "10" },
      { endMs: 4_999 },
      { startMs: 10_000, endMs: 14_999 },
      { startMs: 20_000, endMs: 10_000 },
      { startMs: 180_000 }, // at the very end of a 3-minute song
      { startMs: 500_000 },
      { startMs: 176_000, endMs: 500_000 }, // clamped to 180 000: only 4 s left
    ];
    for (const fields of bad) {
      const res = await call(alice, "POST", "/api/gifts", { to: bob.id, trackId, theme: "love", ...fields });
      expect([JSON.stringify(fields), res.status]).toEqual([JSON.stringify(fields), 400]);
      expect(JSON.stringify(res.body)).toContain("invalid_field");
    }
    expect(db.query("SELECT COUNT(*) AS n FROM gifts WHERE sender_id = ?").get(alice.id)).toEqual({ n: 0 });
  });

  test("the note: control characters go, line breaks stay, 280 after trimming is fine", async () => {
    const { alice, bob, trackId } = pair();
    const gift = await send(alice, bob, trackId, { note: "\u0007hi\r\nthere\u0000\t!\u009f" });
    expect(gift.note).toBe("hi\nthere!");
    const long = await send(alice, bob, trackId, { note: `   ${"x".repeat(280)}   ` });
    expect(long.note.length).toBe(280);
  });

  test("the range: end clamped to the song, 5 s minimum, unknown length unbounded", async () => {
    const { alice, bob, trackId } = pair();
    const clamped = await send(alice, bob, trackId, { startMs: 170_000, endMs: 400_000 });
    expect([clamped.startMs, clamped.endMs]).toEqual([170_000, 180_000]);
    const exact = await send(alice, bob, trackId, { startMs: 10_000, endMs: 15_000 });
    expect([exact.startMs, exact.endMs]).toEqual([10_000, 15_000]);
    const endOnly = await send(alice, bob, trackId, { endMs: 5_000 });
    expect([endOnly.startMs, endOnly.endMs]).toEqual([null, 5_000]);
    const startOnly = await send(alice, bob, trackId, { startMs: 179_999 });
    expect([startOnly.startMs, startOnly.endMs]).toEqual([179_999, null]);

    const unknownLength = addTrack("No length", 0);
    const far = await send(alice, bob, unknownLength, { startMs: 9_000_000, endMs: 9_999_000 });
    expect([far.startMs, far.endMs]).toEqual([9_000_000, 9_999_000]);
    expect((await call(alice, "POST", "/api/gifts", { to: bob.id, trackId: unknownLength, theme: "love", startMs: 1_000, endMs: 2_000 })).status).toBe(400);
  });
});

describe("listing", () => {
  test("each side sees the same gift with its own direction, newest first", async () => {
    const { alice, bob, trackId } = pair();
    const first = await send(alice, bob, trackId);
    const second = await send(bob, alice, trackId, { theme: "family" });
    const mine = (await call(alice, "GET", "/api/gifts")).body;
    expect(mine.gifts.map((g: Gift) => [g.id, g.direction])).toEqual([
      [second.id, "in"],
      [first.id, "out"],
    ]);
    expect(mine.unopened).toBe(1);
    const theirs = (await call(bob, "GET", "/api/gifts")).body;
    expect(theirs.gifts.map((g: Gift) => [g.id, g.direction])).toEqual([
      [second.id, "out"],
      [first.id, "in"],
    ]);
    expect(theirs.unopened).toBe(1);
    // the same gift, apart from the direction
    const a = mine.gifts.find((g: Gift) => g.id === first.id);
    const b = theirs.gifts.find((g: Gift) => g.id === first.id);
    expect({ ...a, direction: "x" }).toEqual({ ...b, direction: "x" });
    // a third person sees nothing of it
    expect((await call(addUser("Carol"), "GET", "/api/gifts")).body).toEqual({ gifts: [], unopened: 0 });
  });

  test("`with` narrows to one person; unopened stays the total", async () => {
    const alice = addUser("Alice");
    const bob = addUser("Bob");
    const carol = addUser("Carol");
    befriend(alice, bob);
    befriend(alice, carol);
    befriend(bob, carol);
    const trackId = addTrack("Song");
    const fromBob = await send(bob, alice, trackId);
    const toBob = await send(alice, bob, trackId);
    const fromCarol = await send(carol, alice, trackId);
    await send(bob, carol, trackId); // between the other two: never Alice's

    const all = (await call(alice, "GET", "/api/gifts")).body;
    expect(all.gifts.map((g: Gift) => g.id)).toEqual([fromCarol.id, toBob.id, fromBob.id]);
    expect(all.unopened).toBe(2);
    const withBob = (await call(alice, "GET", `/api/gifts?with=${encodeURIComponent(bob.id)}`)).body;
    expect(withBob.gifts.map((g: Gift) => g.id)).toEqual([toBob.id, fromBob.id]);
    expect(withBob.unopened).toBe(2);
    const withCarol = (await call(alice, "GET", `/api/gifts?with=${encodeURIComponent(carol.id)}`)).body;
    expect(withCarol.gifts.map((g: Gift) => g.id)).toEqual([fromCarol.id]);
    expect((await call(alice, "GET", "/api/gifts?with=nobody")).body.gifts).toEqual([]);
    expect((await call(alice, "GET", `/api/gifts?with=${encodeURIComponent(alice.id)}`)).body.gifts).toEqual([]);

    await call(alice, "POST", `/api/gifts/${fromBob.id}/open`);
    expect((await call(alice, "GET", "/api/gifts")).body.unopened).toBe(1);
  });

  test("unfriending keeps the history on both sides", async () => {
    const { alice, bob, trackId } = pair();
    const gift = await send(alice, bob, trackId);
    social.unfriend(bob.id, alice.id);
    expect((await call(alice, "GET", "/api/gifts")).body.gifts.map((g: Gift) => g.id)).toEqual([gift.id]);
    expect((await call(bob, "GET", "/api/gifts")).body.gifts.map((g: Gift) => g.id)).toEqual([gift.id]);
    // and the recipient can still open and react to it
    expect((await call(bob, "POST", `/api/gifts/${gift.id}/open`)).status).toBe(200);
    expect((await call(bob, "PUT", `/api/gifts/${gift.id}/reaction`, { emoji: "❤️" })).status).toBe(200);
  });

  test("at most 300, newest first", () => {
    const { alice, bob, trackId } = pair();
    const insert = db.query(
      "INSERT INTO gifts (sender_id, recipient_id, track_id, theme, created_at) VALUES (?, ?, ?, 'love', ?)",
    );
    for (let i = 0; i < 305; i++) insert.run(alice.id, bob.id, trackId, 1_000 + i);
    const listed = gifts.listGifts(bob.id);
    expect(listed.gifts.length).toBe(300);
    expect(listed.gifts[0]!.createdAt).toBe(1_304);
    expect(listed.unopened).toBe(305);
  });
});

describe("opening", () => {
  test("only the recipient opens; again changes nothing", async () => {
    const { alice, bob, trackId } = pair();
    const gift = await send(alice, bob, trackId);
    expect((await call(alice, "POST", `/api/gifts/${gift.id}/open`)).status).toBe(404); // the sender
    expect((await call(addUser("Carol"), "POST", `/api/gifts/${gift.id}/open`)).status).toBe(404);
    expect((await call(bob, "POST", "/api/gifts/99999999/open")).status).toBe(404);
    expect((await call(bob, "POST", "/api/gifts/abc/open")).status).toBe(404);
    expect(gifts.getGift(alice.id, gift.id)!.openedAt).toBeNull(); // the refused calls did nothing

    const opened = await call(bob, "POST", `/api/gifts/${gift.id}/open`);
    expect(opened.status).toBe(200);
    expect(opened.body.direction).toBe("in");
    expect(opened.body.openedAt).toBeGreaterThan(0);
    const again = await call(bob, "POST", `/api/gifts/${gift.id}/open`);
    expect(again.status).toBe(200);
    expect(again.body.openedAt).toBe(opened.body.openedAt);
    expect(gifts.getGift(alice.id, gift.id)!.openedAt).toBe(opened.body.openedAt);
  });
});

describe("reactions", () => {
  test("set, change, take back; reacting opens a sealed gift", async () => {
    const { alice, bob, trackId } = pair();
    const gift = await send(alice, bob, trackId);
    const set = await call(bob, "PUT", `/api/gifts/${gift.id}/reaction`, { emoji: " ❤️ " });
    expect(set.status).toBe(200);
    expect(set.body.reaction).toBe("❤️");
    expect(set.body.reactedAt).toBeGreaterThan(0);
    expect(set.body.openedAt).toBeGreaterThan(0);
    const changed = await call(bob, "PUT", `/api/gifts/${gift.id}/reaction`, { emoji: "🔥" });
    expect(changed.body.reaction).toBe("🔥");
    expect(changed.body.openedAt).toBe(set.body.openedAt);
    const cleared = await call(bob, "PUT", `/api/gifts/${gift.id}/reaction`, { emoji: null });
    expect(cleared.status).toBe(200);
    expect([cleared.body.reaction, cleared.body.reactedAt]).toEqual([null, null]);
    expect(cleared.body.openedAt).toBe(set.body.openedAt); // still opened
    // the sender sees it
    expect(gifts.getGift(alice.id, gift.id)!.reaction).toBeNull();
    await call(bob, "PUT", `/api/gifts/${gift.id}/reaction`, { emoji: "🥹" });
    expect(gifts.getGift(alice.id, gift.id)!.reaction).toBe("🥹");
  });

  test("taking back a reaction on a sealed gift still opens it", async () => {
    const { alice, bob, trackId } = pair();
    const gift = await send(alice, bob, trackId);
    const res = await call(bob, "PUT", `/api/gifts/${gift.id}/reaction`, { emoji: null });
    expect(res.status).toBe(200);
    expect(res.body.openedAt).toBeGreaterThan(0);
    expect(res.body.reaction).toBeNull();
  });

  test("only the recipient, and only one emoji", async () => {
    const { alice, bob, trackId } = pair();
    const gift = await send(alice, bob, trackId);
    expect((await call(alice, "PUT", `/api/gifts/${gift.id}/reaction`, { emoji: "❤️" })).status).toBe(404);
    expect((await call(addUser("Carol"), "PUT", `/api/gifts/${gift.id}/reaction`, { emoji: "❤️" })).status).toBe(404);
    for (const emoji of ["", "abc", 5, ["❤️"], "❤️".repeat(9)]) {
      expect((await call(bob, "PUT", `/api/gifts/${gift.id}/reaction`, { emoji })).status).toBe(400);
    }
    expect((await call(bob, "PUT", `/api/gifts/${gift.id}/reaction`, {})).status).toBe(400);
    const untouched = gifts.getGift(bob.id, gift.id)!;
    expect([untouched.openedAt, untouched.reaction]).toEqual([null, null]);
  });
});

describe("unsending", () => {
  test("the sender takes a sealed gift back; it is gone for both", async () => {
    const { alice, bob, trackId } = pair();
    const gift = await send(alice, bob, trackId);
    expect((await call(bob, "DELETE", `/api/gifts/${gift.id}`)).status).toBe(404); // the recipient cannot
    expect((await call(addUser("Carol"), "DELETE", `/api/gifts/${gift.id}`)).status).toBe(404);
    const res = await call(alice, "DELETE", `/api/gifts/${gift.id}`);
    expect([res.status, res.body]).toEqual([200, { ok: true }]);
    expect((await call(bob, "GET", "/api/gifts")).body).toEqual({ gifts: [], unopened: 0 });
    expect((await call(alice, "GET", "/api/gifts")).body.gifts).toEqual([]);
    expect((await call(alice, "DELETE", `/api/gifts/${gift.id}`)).status).toBe(404);
  });

  test("too late once opened (or reacted to): 409 already_opened", async () => {
    const { alice, bob, trackId } = pair();
    const opened = await send(alice, bob, trackId);
    await call(bob, "POST", `/api/gifts/${opened.id}/open`);
    const res = await call(alice, "DELETE", `/api/gifts/${opened.id}`);
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).toContain("already_opened");
    const reacted = await send(alice, bob, trackId);
    await call(bob, "PUT", `/api/gifts/${reacted.id}/reaction`, { emoji: "❤️" });
    expect((await call(alice, "DELETE", `/api/gifts/${reacted.id}`)).status).toBe(409);
    expect((await call(bob, "GET", "/api/gifts")).body.gifts.length).toBe(2);
  });
});

describe("live gifts frames", () => {
  /** The GiftEvents each account's open streams receive while `fn` runs. */
  async function eventsDuring(accounts: Account[], fn: () => Promise<void>): Promise<GiftEvent[][]> {
    const seen: GiftEvent[][] = accounts.map(() => []);
    const leave = accounts.map((a, i) =>
      subscribe(a.id, (f: PlayerFrame) => {
        if (f.kind === "gifts") seen[i]!.push(f.event);
      }),
    );
    try {
      await fn();
    } finally {
      for (const l of leave) l();
    }
    return seen;
  }

  test("received, opened (first time only), reacted (not taken back), unsent", async () => {
    const { alice, bob, trackId } = pair();
    const carol = addUser("Carol");
    const aliceRef = { id: alice.id, name: "Alice", image: null };
    const bobRef = { id: bob.id, name: "Bob", image: null };
    let gift!: Gift;

    expect(await eventsDuring([alice, bob, carol], async () => void (gift = await send(alice, bob, trackId)))).toEqual([
      [],
      [{ type: "received", giftId: gift.id, by: aliceRef }],
      [],
    ]);
    expect(await eventsDuring([alice, bob, carol], async () => void (await call(bob, "POST", `/api/gifts/${gift.id}/open`)))).toEqual([
      [{ type: "opened", giftId: gift.id, by: bobRef }],
      [],
      [],
    ]);
    // the second open tells nobody
    expect(await eventsDuring([alice, bob], async () => void (await call(bob, "POST", `/api/gifts/${gift.id}/open`)))).toEqual([[], []]);
    expect(
      await eventsDuring([alice, bob, carol], async () => void (await call(bob, "PUT", `/api/gifts/${gift.id}/reaction`, { emoji: "❤️" }))),
    ).toEqual([[{ type: "reacted", giftId: gift.id, by: bobRef }], [], []]);
    // the same reaction again is no news; a different one is
    expect(await eventsDuring([alice], async () => void (await call(bob, "PUT", `/api/gifts/${gift.id}/reaction`, { emoji: "❤️" })))).toEqual([[]]);
    expect(await eventsDuring([alice], async () => void (await call(bob, "PUT", `/api/gifts/${gift.id}/reaction`, { emoji: "🔥" })))).toEqual([
      [{ type: "reacted", giftId: gift.id, by: bobRef }],
    ]);
    // taking it back is silent
    expect(await eventsDuring([alice, bob], async () => void (await call(bob, "PUT", `/api/gifts/${gift.id}/reaction`, { emoji: null })))).toEqual([[], []]);

    const sealed = await send(alice, bob, trackId);
    expect(await eventsDuring([alice, bob, carol], async () => void (await call(alice, "DELETE", `/api/gifts/${sealed.id}`)))).toEqual([
      [],
      [{ type: "unsent", giftId: sealed.id, by: aliceRef }],
      [],
    ]);
  });

  test("reacting to a sealed gift tells the sender it was opened, then the reaction", async () => {
    const { alice, bob, trackId } = pair();
    const gift = await send(alice, bob, trackId);
    const [events] = await eventsDuring([alice], async () => void (await call(bob, "PUT", `/api/gifts/${gift.id}/reaction`, { emoji: "😍" })));
    expect(events!.map((e) => e.type)).toEqual(["opened", "reacted"]);
  });

  test("refused calls tell nobody", async () => {
    const { alice, bob, trackId } = pair();
    const stranger = addUser("Stranger");
    const gift = await send(alice, bob, trackId);
    const events = await eventsDuring([alice, bob, stranger], async () => {
      await call(alice, "POST", "/api/gifts", { to: stranger.id, trackId, theme: "love" }); // 403
      await call(alice, "POST", "/api/gifts", { to: bob.id, trackId, theme: "nope" }); // 400
      await call(alice, "POST", `/api/gifts/${gift.id}/open`); // 404: not the recipient
      await call(stranger, "PUT", `/api/gifts/${gift.id}/reaction`, { emoji: "❤️" }); // 404
      await call(bob, "DELETE", `/api/gifts/${gift.id}`); // 404: not the sender
      await call(bob, "POST", `/api/gifts/${gift.id}/open`); // ok, but then:
    });
    expect(events).toEqual([[{ type: "opened", giftId: gift.id, by: { id: bob.id, name: "Bob", image: null } }], [], []]);
    expect((await eventsDuring([alice, bob], async () => void (await call(alice, "DELETE", `/api/gifts/${gift.id}`))))).toEqual([[], []]); // 409
  });

  test("the SSE stream carries them as `event: gifts`", async () => {
    const { alice, bob, trackId } = pair();
    const url = new URL("http://localhost/api/player/events");
    const ctrl = new AbortController();
    const res = await handleApi(new Request(url, { headers: { authorization: `Bearer ${bob.token}` }, signal: ctrl.signal }), url);
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const gift = await send(alice, bob, trackId);
    let text = "";
    const deadline = Date.now() + 2_000;
    while (!text.includes("event: gifts") && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
    }
    ctrl.abort();
    await reader.cancel().catch(() => {});
    const block = text.split("\n\n").find((b) => b.startsWith("event: gifts"))!;
    expect(block).toBeDefined();
    expect(JSON.parse(block.split("\ndata: ")[1]!)).toEqual({
      type: "received",
      giftId: gift.id,
      by: { id: alice.id, name: "Alice", image: null },
    });
  });
});

describe("cleanup", () => {
  test("deleting the track deletes its gifts", async () => {
    const { alice, bob, trackId } = pair();
    const other = addTrack("Other");
    await send(alice, bob, trackId);
    const kept = await send(alice, bob, other);
    expect(deleteTrack(trackId, false)).toBe("deleted");
    expect(db.query("SELECT COUNT(*) AS n FROM gifts WHERE track_id = ?").get(trackId)).toEqual({ n: 0 });
    expect((await call(bob, "GET", "/api/gifts")).body.gifts.map((g: Gift) => g.id)).toEqual([kept.id]);
  });

  test("an account that goes away takes its sent and received gifts with it", async () => {
    const { alice, bob, trackId } = pair();
    const carol = addUser("Carol");
    befriend(carol, bob);
    await send(alice, bob, trackId);
    await send(bob, alice, trackId);
    const kept = await send(carol, bob, trackId);
    gifts.purgeUserGifts(alice.id);
    expect(db.query("SELECT COUNT(*) AS n FROM gifts WHERE sender_id = ? OR recipient_id = ?").get(alice.id, alice.id)).toEqual({ n: 0 });
    expect((await call(bob, "GET", "/api/gifts")).body.gifts.map((g: Gift) => g.id)).toEqual([kept.id]);
  });

  test("merging a guest away drops its gifts with its friendships", () => {
    const guest = addUser("Guesty", { anonymous: true });
    const target = addUser("Ida");
    const friend = addUser("Jem");
    const trackId = addTrack("Song");
    // a guest cannot make friends through the API; plant a gift directly
    db.query("INSERT INTO gifts (sender_id, recipient_id, track_id, theme, created_at) VALUES (?, ?, ?, 'love', ?)").run(
      friend.id,
      guest.id,
      trackId,
      Date.now(),
    );
    transferOwnership(guest.id, target.id);
    expect(db.query("SELECT COUNT(*) AS n FROM gifts WHERE recipient_id IN (?, ?)").get(guest.id, target.id)).toEqual({ n: 0 });
  });
});
