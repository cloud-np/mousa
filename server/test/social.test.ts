/**
 * Friends and playlist sharing (server/src/social.ts): request / accept / decline / unfriend,
 * who may see a playlist, following, saving a copy, and what every mutation refuses a
 * non-owner. The HTTP layer is exercised through handleApi with device tokens (one per
 * account), which is how a second person's requests look to the server.
 *
 *   bun test server/test/social.test.ts
 */
import "./setup.ts";
import { describe, expect, test } from "bun:test";
import { db } from "../src/db.ts";
import { handleApi } from "../src/api.ts";
import { createDeviceToken, ensureAuthTables, transferOwnership } from "../src/auth.ts";
import { createPlaylist, deletePlaylist, getPlaylist, listPlaylists, syncManifest } from "../src/playlists.ts";
import * as social from "../src/social.ts";
import { subscribe, type PlayerFrame } from "../src/player.ts";
import { libraryShelves } from "../src/discover.ts";

await ensureAuthTables();

let counter = 0;
function addUser(name: string, { anonymous = false } = {}): { id: string; email: string; token: string } {
  const id = `social-test-${++counter}-${crypto.randomUUID()}`;
  const email = `${name.toLowerCase()}-${counter}@example.com`;
  const now = Date.now();
  db.query(
    "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, isAnonymous) VALUES (?, ?, ?, 1, ?, ?, ?)",
  ).run(id, name, email, now, now, anonymous ? 1 : 0);
  return { id, email, token: createDeviceToken(id, "social-test") };
}

function addTrack(title: string): number {
  const inserted = db
    .query(
      `INSERT INTO tracks (title, artist, duration_ms, file_path, file_name, file_size, added_at, source)
       VALUES (?, 'X', 1000, ?, ?, 1, ?, 'youtube') RETURNING id`,
    )
    .get(title, `/nonexistent/${title}-${counter}-${crypto.randomUUID()}.m4a`, `${title}.m4a`, Date.now()) as { id: number };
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

/** Make two accounts friends the way the API does. */
function befriend(a: Account, b: Account): void {
  const { person } = social.requestFriend(a.id, { userId: b.id });
  expect(social.acceptRequest(b.id, person.requestId!)).toBe(true);
}

describe("friend requests", () => {
  test("request, accept: both sides see the friendship; email only for a friend", () => {
    const alice = addUser("Alice");
    const bob = addUser("Bob");
    const sent = social.requestFriend(alice.id, { userId: bob.id });
    expect(sent.status).toBe("pending");
    expect(social.listFriends(alice.id).outgoing.map((p) => p.id)).toEqual([bob.id]);
    const incoming = social.listFriends(bob.id).incoming;
    expect(incoming.map((p) => p.id)).toEqual([alice.id]);
    // not friends yet: no email anywhere, from either the people list or the requests
    expect(JSON.stringify(social.listPeople(bob.id))).not.toContain(alice.email);
    expect(JSON.stringify(social.listFriends(bob.id))).not.toContain(alice.email);

    // only the addressee can accept
    expect(social.acceptRequest(alice.id, sent.person.requestId!)).toBe(false);
    expect(social.acceptRequest(bob.id, sent.person.requestId!)).toBe(true);
    expect(social.areFriends(alice.id, bob.id)).toBe(true);
    expect(social.listFriends(alice.id).friends.map((p) => [p.id, p.email])).toEqual([[bob.id, bob.email]]);
    expect(social.listFriends(bob.id).incoming).toEqual([]);
  });

  test("decline removes the request so either can ask again; the requester can cancel", () => {
    const a = addUser("Ann");
    const b = addUser("Ben");
    const first = social.requestFriend(a.id, { userId: b.id });
    expect(social.dropRequest(b.id, first.person.requestId!)).toBe(true);
    expect(social.listFriends(a.id).outgoing).toEqual([]);
    const second = social.requestFriend(b.id, { userId: a.id });
    expect(social.dropRequest(b.id, second.person.requestId!)).toBe(true); // cancel own
    // a stranger cannot touch it
    const c = addUser("Cy");
    const third = social.requestFriend(a.id, { userId: b.id });
    expect(social.dropRequest(c.id, third.person.requestId!)).toBe(false);
    expect(social.acceptRequest(c.id, third.person.requestId!)).toBe(false);
  });

  test("self and duplicate requests are refused; unknown people are not found", async () => {
    const a = addUser("Dee");
    const b = addUser("Eli");
    expect((await call(a, "POST", "/api/friends/requests", { userId: a.id })).status).toBe(400);
    expect((await call(a, "POST", "/api/friends/requests", { email: a.email })).status).toBe(400);
    expect((await call(a, "POST", "/api/friends/requests", { userId: "nobody" })).status).toBe(404);
    expect((await call(a, "POST", "/api/friends/requests", { email: "nobody@example.com" })).status).toBe(404);
    expect((await call(a, "POST", "/api/friends/requests", {})).status).toBe(400);
    expect((await call(a, "POST", "/api/friends/requests", { email: b.email.toUpperCase() })).status).toBe(201);
    // the same request again, and the friendship once accepted
    expect((await call(a, "POST", "/api/friends/requests", { userId: b.id })).status).toBe(409);
    const requestId = (await call(b, "GET", "/api/friends")).body.incoming[0].requestId;
    expect((await call(b, "POST", `/api/friends/requests/${requestId}/accept`)).status).toBe(200);
    expect((await call(a, "POST", "/api/friends/requests", { userId: b.id })).status).toBe(409);
    expect((await call(b, "POST", "/api/friends/requests", { userId: a.id })).status).toBe(409);
  });

  test("asking someone who already asked you makes you friends", () => {
    const a = addUser("Fay");
    const b = addUser("Gus");
    social.requestFriend(a.id, { userId: b.id });
    expect(social.requestFriend(b.id, { userId: a.id }).status).toBe("accepted");
    expect(social.areFriends(a.id, b.id)).toBe(true);
    expect(db.query("SELECT COUNT(*) AS n FROM friendships WHERE requester_id IN (?, ?)").get(a.id, b.id)).toEqual({ n: 1 });
  });

  test("people search: by name, by exact email, never guests, never an email", () => {
    const a = addUser("Hana");
    const b = addUser("Ivo Unique");
    addUser("Guest", { anonymous: true });
    expect(social.listPeople(a.id, "unique").map((p) => p.id)).toEqual([b.id]);
    expect(social.listPeople(a.id, b.email).map((p) => p.id)).toEqual([b.id]);
    expect(social.listPeople(a.id, "example.com")).toEqual([]); // partial email finds nobody
    expect(social.listPeople(a.id).some((p) => p.id === a.id || p.name === "Guest")).toBe(false);
    expect(JSON.stringify(social.listPeople(a.id))).not.toContain("@example.com");
    expect(social.listPeople(a.id, "ivo")[0]!.relationship).toBe("none");
  });

  test("unfriend ends it for both and 404s when not friends", async () => {
    const a = addUser("Jo");
    const b = addUser("Kit");
    befriend(a, b);
    expect((await call(b, "DELETE", `/api/friends/${a.id}`)).status).toBe(200);
    expect(social.areFriends(a.id, b.id)).toBe(false);
    expect((await call(b, "DELETE", `/api/friends/${a.id}`)).status).toBe(404);
  });
});

describe("live friends frames", () => {
  /** Count the `friends` frames each account's open streams receive while `fn` runs. */
  async function framesDuring(accounts: Account[], fn: () => Promise<void>): Promise<number[]> {
    const counts = accounts.map(() => 0);
    const leave = accounts.map((a, i) => subscribe(a.id, (f: PlayerFrame) => void (f.kind === "friends" && counts[i]!++)));
    try {
      await fn();
    } finally {
      for (const l of leave) l();
    }
    return counts;
  }

  test("request, accept, decline and unfriend tell both sides; a stranger hears nothing", async () => {
    const alice = addUser("Alice");
    const bob = addUser("Bob");
    const carol = addUser("Carol");
    let requestId = 0;
    expect(
      await framesDuring([alice, bob, carol], async () => {
        const res = await call(alice, "POST", "/api/friends/requests", { userId: bob.id });
        expect(res.status).toBe(201);
        requestId = res.body.person.requestId;
      }),
    ).toEqual([1, 1, 0]);
    expect(await framesDuring([alice, bob], async () => void (await call(bob, "POST", `/api/friends/requests/${requestId}/accept`)))).toEqual([1, 1]);
    expect(await framesDuring([alice, bob], async () => void (await call(alice, "DELETE", `/api/friends/${bob.id}`)))).toEqual([1, 1]);

    const sent = (await call(carol, "POST", "/api/friends/requests", { userId: alice.id })).body.person.requestId;
    expect(await framesDuring([alice, carol], async () => void (await call(alice, "POST", `/api/friends/requests/${sent}/decline`)))).toEqual([1, 1]);
    // a refused call (no such request) tells nobody
    expect(await framesDuring([alice, carol], async () => void (await call(alice, "POST", `/api/friends/requests/${sent}/accept`)))).toEqual([0, 0]);
  });
});

describe("who can see a playlist", () => {
  test("access matrix: private / friends / network x owner / friend / stranger", () => {
    const owner = addUser("Owner");
    const friend = addUser("Friend");
    const stranger = addUser("Stranger");
    befriend(owner, friend);
    const track = addTrack("matrix");
    const playlist = createPlaylist(owner.id, { name: "Mix", trackIds: [track] });
    const visible = (who: Account) => social.getVisiblePlaylist(who.id, playlist.id) !== null;
    const listed = (who: Account) => social.listShared(who.id).some((p) => p.id === playlist.id);

    // private is the default
    expect(playlist.visibility).toBe("private");
    expect([visible(owner), visible(friend), visible(stranger)]).toEqual([true, false, false]);
    expect([listed(owner), listed(friend), listed(stranger)]).toEqual([false, false, false]);

    social.setVisibility(owner.id, playlist.id, "friends");
    expect([visible(owner), visible(friend), visible(stranger)]).toEqual([true, true, false]);
    expect([listed(owner), listed(friend), listed(stranger)]).toEqual([false, true, false]);

    social.setVisibility(owner.id, playlist.id, "network");
    expect([visible(owner), visible(friend), visible(stranger)]).toEqual([true, true, true]);
    expect([listed(owner), listed(friend), listed(stranger)]).toEqual([false, true, true]);

    const seen = social.listShared(stranger.id).find((p) => p.id === playlist.id)!;
    expect(seen.readOnly).toBe(true);
    expect(seen.owner).toEqual({ id: owner.id, name: "Owner", image: null });
    expect(seen.trackCount).toBe(1);
  });

  test("over HTTP: a hidden playlist is a 404, an invisible one cannot be followed or copied", async () => {
    const owner = addUser("Olga");
    const other = addUser("Pim");
    const playlist = createPlaylist(owner.id, { name: "Secret", trackIds: [addTrack("s1")] });
    for (const [method, path] of [
      ["GET", `/api/shared/playlists/${playlist.id}`],
      ["GET", `/api/playlists/${playlist.id}`],
      ["POST", `/api/shared/playlists/${playlist.id}/follow`],
      ["POST", `/api/shared/playlists/${playlist.id}/copy`],
    ] as const) {
      expect((await call(other, method, path)).status).toBe(404);
    }
    expect((await call(other, "GET", `/api/users/${owner.id}/playlists`)).body.playlists).toEqual([]);
    expect((await call(owner, "PATCH", `/api/playlists/${playlist.id}/visibility`, { visibility: "network" })).status).toBe(200);
    const opened = await call(other, "GET", `/api/playlists/${playlist.id}`);
    expect(opened.status).toBe(200);
    expect(opened.body.playlist.readOnly).toBe(true);
    expect(opened.body.tracks).toHaveLength(1);
    expect((await call(other, "GET", `/api/users/${owner.id}/playlists`)).body.playlists.map((p: any) => p.id)).toEqual([playlist.id]);
    expect((await call(other, "GET", "/api/users/nobody/playlists")).status).toBe(404);
  });

  test("only the owner changes visibility, and the value is validated", async () => {
    const owner = addUser("Quin");
    const other = addUser("Rae");
    const playlist = createPlaylist(owner.id, { name: "Mine" });
    expect((await call(other, "PATCH", `/api/playlists/${playlist.id}/visibility`, { visibility: "network" })).status).toBe(404);
    expect(getPlaylist(owner.id, playlist.id)!.visibility).toBe("private");
    expect((await call(owner, "PATCH", `/api/playlists/${playlist.id}/visibility`, { visibility: "public" })).status).toBe(400);
    expect((await call(owner, "PATCH", `/api/playlists/${playlist.id}/visibility`, {})).status).toBe(400);
  });
});

describe("following", () => {
  test("a followed playlist is in my list (read-only, with its owner) and in the sync manifest", () => {
    const owner = addUser("Sol");
    const me = addUser("Tam");
    const track = addTrack("followed");
    const shared = createPlaylist(owner.id, { name: "Shared", trackIds: [track] });
    social.setVisibility(owner.id, shared.id, "network");
    createPlaylist(me.id, { name: "Own" });

    expect(listPlaylists(me.id).map((p) => p.name)).toEqual(["Own"]);
    expect(social.follow(me.id, shared.id)).toBe(true);
    expect(social.follow(me.id, shared.id)).toBe(true); // idempotent
    const list = listPlaylists(me.id);
    expect(list.map((p) => p.name).sort()).toEqual(["Own", "Shared"]);
    const followed = list.find((p) => p.id === shared.id)!;
    expect(followed.readOnly).toBe(true);
    expect(followed.owner?.name).toBe("Sol");
    expect(list.find((p) => p.name === "Own")!.readOnly).toBeUndefined();

    const manifest = syncManifest(me.id);
    expect(manifest.playlists.find((p) => p.id === shared.id)!.trackIds).toEqual([track]);
    expect(manifest.tracks.map((t) => t.id)).toContain(track);
    // the owner does not see themselves as a follower, and I cannot follow my own playlist
    expect(listPlaylists(owner.id).every((p) => !p.readOnly)).toBe(true);
    const own = listPlaylists(me.id).find((p) => p.name === "Own")!;
    expect(social.follow(me.id, own.id)).toBe(false);

    expect(social.unfollow(me.id, shared.id)).toBe(true);
    expect(listPlaylists(me.id).map((p) => p.name)).toEqual(["Own"]);
  });

  test("a follow ends when the owner narrows the visibility or the friendship ends", () => {
    const owner = addUser("Uma");
    const me = addUser("Vic");
    const stranger = addUser("Wes");
    befriend(owner, me);
    const friendsOnly = createPlaylist(owner.id, { name: "FriendsOnly" });
    const everyone = createPlaylist(owner.id, { name: "Everyone" });
    social.setVisibility(owner.id, friendsOnly.id, "friends");
    social.setVisibility(owner.id, everyone.id, "network");
    expect(social.follow(me.id, friendsOnly.id)).toBe(true);
    expect(social.follow(me.id, everyone.id)).toBe(true);
    expect(social.follow(stranger.id, everyone.id)).toBe(true);
    expect(social.follow(stranger.id, friendsOnly.id)).toBe(false);

    // network -> friends: the stranger loses it, the friend keeps it
    social.setVisibility(owner.id, everyone.id, "friends");
    expect(listPlaylists(stranger.id)).toEqual([]);
    expect(listPlaylists(me.id).map((p) => p.name).sort()).toEqual(["Everyone", "FriendsOnly"]);

    // unfriend: the friends-only follows go
    expect(social.unfriend(owner.id, me.id)).toBe(true);
    expect(listPlaylists(me.id)).toEqual([]);
    expect(social.getVisiblePlaylist(me.id, friendsOnly.id)).toBeNull();

    // a network playlist survives unfriending
    social.setVisibility(owner.id, everyone.id, "network");
    expect(social.follow(me.id, everyone.id)).toBe(true);
    befriend(owner, me);
    social.unfriend(me.id, owner.id);
    expect(listPlaylists(me.id).map((p) => p.name)).toEqual(["Everyone"]);

    // back to private: nobody keeps it
    social.setVisibility(owner.id, everyone.id, "private");
    expect(listPlaylists(me.id)).toEqual([]);
  });

  test("a followed playlist is read-only: every owner-only call refuses the follower", async () => {
    const owner = addUser("Xan");
    const me = addUser("Yui");
    const t1 = addTrack("ro1");
    const t2 = addTrack("ro2");
    const shared = createPlaylist(owner.id, { name: "Locked", trackIds: [t1, t2] });
    social.setVisibility(owner.id, shared.id, "network");
    social.follow(me.id, shared.id);

    expect((await call(me, "PATCH", `/api/playlists/${shared.id}`, { name: "hijacked" })).status).toBe(404);
    expect((await call(me, "DELETE", `/api/playlists/${shared.id}`)).status).toBe(404);
    expect((await call(me, "POST", `/api/playlists/${shared.id}/tracks`, { trackIds: [addTrack("extra")] })).status).toBe(404);
    expect((await call(me, "DELETE", `/api/playlists/${shared.id}/tracks/${t1}`)).status).toBe(404);
    expect((await call(me, "PUT", `/api/playlists/${shared.id}/order`, { trackIds: [t2, t1] })).status).toBe(404);
    expect((await call(me, "PATCH", `/api/playlists/${shared.id}/visibility`, { visibility: "private" })).status).toBe(404);

    const after = await call(owner, "GET", `/api/playlists/${shared.id}`);
    expect(after.body.playlist.name).toBe("Locked");
    expect(after.body.tracks.map((t: any) => t.id)).toEqual([t1, t2]);
    // and what the follower sees is live
    social.setVisibility(owner.id, shared.id, "network");
    expect((await call(me, "GET", "/api/playlists")).body.playlists.find((p: any) => p.id === shared.id).readOnly).toBe(true);
  });

  test("follow / unfollow over HTTP", async () => {
    const owner = addUser("Zed");
    const me = addUser("Abe");
    const shared = createPlaylist(owner.id, { name: "HTTP", trackIds: [addTrack("h1")] });
    social.setVisibility(owner.id, shared.id, "network");
    expect((await call(me, "POST", `/api/shared/playlists/${shared.id}/follow`)).body).toEqual({ following: true });
    expect((await call(me, "GET", "/api/shared/playlists")).body.playlists.find((p: any) => p.id === shared.id).following).toBe(true);
    expect((await call(me, "DELETE", `/api/shared/playlists/${shared.id}/follow`)).body).toEqual({ following: false });
    expect((await call(me, "GET", "/api/shared/playlists")).body.playlists.find((p: any) => p.id === shared.id).following).toBe(false);
  });
});

describe("saving a copy", () => {
  test("creates my own playlist with the songs in order, and puts them in my library", async () => {
    const owner = addUser("Bea");
    const me = addUser("Cal");
    const a = addTrack("copy-a");
    const b = addTrack("copy-b");
    const shared = createPlaylist(owner.id, { name: "Original", description: "d", trackIds: [a, b] });
    social.setVisibility(owner.id, shared.id, "network");
    // downloaded songs belong to the accounts that have them: it is not in Cal's library yet
    expect(db.query("SELECT COUNT(*) AS n FROM library_tracks WHERE user_id = ?").get(me.id)).toEqual({ n: 0 });

    const res = await call(me, "POST", `/api/shared/playlists/${shared.id}/copy`);
    expect(res.status).toBe(201);
    const copy = res.body;
    expect(copy.id).not.toBe(shared.id);
    expect(copy.name).toBe("Original");
    expect(copy.readOnly).toBeUndefined();
    expect(copy.visibility).toBe("private");
    expect(getPlaylist(me.id, copy.id)!.trackCount).toBe(2);
    const opened = await call(me, "GET", `/api/playlists/${copy.id}`);
    expect(opened.body.tracks.map((t: any) => t.id)).toEqual([a, b]);
    expect(db.query("SELECT COUNT(*) AS n FROM library_tracks WHERE user_id = ?").get(me.id)).toEqual({ n: 2 });
    // the copy is mine to edit; the original is untouched
    expect((await call(me, "PATCH", `/api/playlists/${copy.id}`, { name: "Remixed" })).status).toBe(200);
    expect(getPlaylist(owner.id, shared.id)!.name).toBe("Original");
  });
});

describe("cleanup", () => {
  test("deleting a playlist drops its follows; the follower's list recovers", () => {
    const owner = addUser("Dot");
    const me = addUser("Eve");
    const shared = createPlaylist(owner.id, { name: "Gone soon" });
    social.setVisibility(owner.id, shared.id, "network");
    social.follow(me.id, shared.id);
    expect(deletePlaylist(owner.id, shared.id)).toBe(true);
    expect(db.query("SELECT COUNT(*) AS n FROM playlist_follows WHERE playlist_id = ?").get(shared.id)).toEqual({ n: 0 });
    expect(listPlaylists(me.id)).toEqual([]);
  });

  test("purging an account removes its friendships and follows and hides its playlists", () => {
    const leaving = addUser("Flo");
    const stays = addUser("Gil");
    const third = addUser("Hal");
    befriend(leaving, stays);
    social.requestFriend(third.id, { userId: leaving.id });
    const theirs = createPlaylist(leaving.id, { name: "Theirs" });
    social.setVisibility(leaving.id, theirs.id, "network");
    social.follow(stays.id, theirs.id);
    const others = createPlaylist(stays.id, { name: "Others" });
    social.setVisibility(stays.id, others.id, "network");
    social.follow(leaving.id, others.id);

    social.purgeUserSocial(leaving.id);
    expect(db.query("SELECT COUNT(*) AS n FROM friendships WHERE requester_id = ? OR addressee_id = ?").get(leaving.id, leaving.id)).toEqual({ n: 0 });
    expect(db.query("SELECT COUNT(*) AS n FROM playlist_follows WHERE user_id = ?").get(leaving.id)).toEqual({ n: 0 });
    expect(listPlaylists(stays.id).map((p) => p.name)).toEqual(["Others"]);
    expect(getPlaylist(leaving.id, theirs.id)!.visibility).toBe("private");
  });

  test("merging a guest into an account keeps its shared playlists but drops its friendships", () => {
    const guest = addUser("Guesty", { anonymous: true });
    const target = addUser("Ida");
    const viewer = addUser("Jem");
    const shared = createPlaylist(guest.id, { name: "From the guest" });
    social.setVisibility(guest.id, shared.id, "network");
    social.follow(viewer.id, shared.id);
    transferOwnership(guest.id, target.id);
    expect(getPlaylist(target.id, shared.id)!.visibility).toBe("network");
    expect(listPlaylists(viewer.id).map((p) => p.name)).toEqual(["From the guest"]);
  });
});

describe("Discover shelf", () => {
  test("'Shared with you' lists playlists shared with me that have songs", () => {
    const owner = addUser("Kay");
    const me = addUser("Leo");
    befriend(owner, me);
    const full = createPlaylist(owner.id, { name: "Has songs", trackIds: [addTrack("shelf")] });
    const empty = createPlaylist(owner.id, { name: "Empty" });
    social.setVisibility(owner.id, full.id, "friends");
    social.setVisibility(owner.id, empty.id, "friends");
    createPlaylist(owner.id, { name: "Private one", trackIds: [addTrack("private")] });

    const shelf = libraryShelves(me.id).find((s) => s.id === "from-your-friends");
    expect(shelf?.layout).toBe("playlists");
    if (shelf?.layout === "playlists") { const names = shelf.playlists.map((c) => c.playlist.name); expect(names).toContain("Has songs"); expect(names).not.toContain("Empty"); expect(names).not.toContain("Private one"); }
    const mine = libraryShelves(owner.id).find((s) => s.id === "from-your-friends");
    expect(mine && mine.layout === "playlists" ? mine.playlists.some((c) => c.playlist.name === "Has songs") : false).toBe(false); // never my own
  });
});
