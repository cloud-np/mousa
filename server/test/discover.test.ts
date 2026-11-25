/**
 * The Discover page: library shelves built from play history and playlists, the InnerTube
 * parsers (against trimmed real responses in fixtures/discover/), and the YouTube endpoints
 * with the network swapped for those fixtures — including YouTube being unreachable, which
 * must never break the page.
 *
 *   bun test server/test/discover.test.ts
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = process.env.MOUSA_DATA_DIR ?? tmpdir();
mkdirSync(base, { recursive: true });
const root = mkdtempSync(join(base, "discover-test-"));
mkdirSync(join(root, "files"), { recursive: true });

const { db } = await import("../src/db.ts");
const library = await import("../src/library.ts");
const playlists = await import("../src/playlists.ts");
const discover = await import("../src/discover.ts");
const { handleApi } = await import("../src/api.ts");
const { LOCAL_USER_ID } = await import("../src/auth.ts");
await (await import("../src/auth.ts")).ensureAuthTables();

const FIXTURES = join(import.meta.dir, "fixtures", "discover");
const fixture = (name: string): unknown => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8"));

let counter = 0;
/** A library track; `videoId` makes it a YouTube download. */
function addTrack(title: string, artist: string, videoId: string | null = null): number {
  const file = join(root, "files", `${title}-${++counter}.m4a`);
  writeFileSync(file, "");
  return library.upsertTrack({
    // a scanned (Lidarr) file has no video id; upsertTrack stores null as it is
    videoId: videoId as string,
    title,
    rawTitle: title,
    artist,
    album: null,
    durationMs: 1000,
    filePath: file,
    fileName: `${title}.m4a`,
    fileSize: 1,
    mime: "audio/mp4",
    thumbnailUrl: null,
    coverPath: null,
    channel: null,
    source: videoId ? "youtube" : "local",
  }).id;
}

async function get(path: string): Promise<{ status: number; body: any }> {
  const req = new Request(`http://localhost${path}`);
  const res = await handleApi(req, new URL(req.url));
  return { status: res.status, body: await res.json() };
}

type Call = { endpoint: string; payload: Record<string, unknown> };

/** Answer InnerTube calls from the fixtures, recording each one. */
function fixtureInnertube(calls: Call[]) {
  return async (endpoint: "browse" | "next", payload: Record<string, unknown>) => {
    calls.push({ endpoint, payload });
    if (endpoint === "next") {
      const id = String(payload.playlistId ?? "");
      return { data: fixture(id.startsWith("RDAMVM") ? "next_radio" : "next_album"), error: null };
    }
    const names: Record<string, string> = {
      FEmusic_home: "home",
      FEmusic_new_releases: "new_releases",
      FEmusic_charts: "charts",
      FEmusic_moods_and_genres: "moods",
      FEmusic_moods_and_genres_category: "mood_chill",
    };
    const name = names[String(payload.browseId)];
    return name ? { data: fixture(name), error: null } : { data: null, error: "unknown browse id" };
  };
}

const offline = async () => ({ data: null, error: "YouTube Music is unreachable (test)" });

// ---------------------------------------------------------------- parsers

describe("InnerTube parsers", () => {
  test("browse shelves: songs, playlists and albums from the home feed", () => {
    const shelves = discover.parseBrowseShelves(fixture("home"));
    expect(shelves.length).toBeGreaterThanOrEqual(3);
    const picks = shelves.find((s) => s.title === "Quick picks");
    expect(picks).toBeDefined();
    const song = picks!.items[0]!;
    expect(song.type).toBe("song");
    expect(song.videoId).toMatch(/^[A-Za-z0-9_-]{11}$/);
    expect(song.artist.length).toBeGreaterThan(0);
    expect(song.thumbnailUrl).toMatch(/^https:/);

    const hits = shelves.find((s) => s.title === "All hits");
    expect(hits!.items.every((i) => i.type === "playlist" && !!i.playlistId && !i.videoId)).toBe(true);

    const releases = shelves.find((s) => s.title === "New releases");
    const album = releases!.items[0]!;
    expect(album.type).toBe("album");
    expect(album.playlistId).toMatch(/^OLAK5uy_/);
    expect(album.artist).toBe("Michalis Hatzigiannis");
  });

  test("charts: artists are recognised as artists", () => {
    const shelves = discover.parseBrowseShelves(fixture("charts"));
    const artists = shelves.find((s) => s.title === "Top artists");
    expect(artists!.items.length).toBeGreaterThan(0);
    expect(artists!.items.every((i) => i.type === "artist" && i.videoId === null)).toBe(true);
  });

  test("moods & genres: tiles with their browse params and colour", () => {
    const groups = discover.parseMoods(fixture("moods"));
    expect(groups.map((g) => g.title)).toEqual(["Moods & moments", "Genres"]);
    const chill = groups[0]!.moods[0]!;
    expect(chill.title).toBe("Chill");
    expect(chill.params.length).toBeGreaterThan(4);
    expect(chill.color).toMatch(/^#[0-9a-f]{6}$/);
  });

  test("a mood page has a title and shelves of playlists", () => {
    const data = fixture("mood_chill");
    expect(discover.parseBrowseTitle(data)).toBe("Chill");
    const shelves = discover.parseBrowseShelves(data);
    expect(shelves.length).toBeGreaterThan(0);
    expect(shelves[0]!.items[0]!.type).toBe("playlist");
  });

  test("watch lists: radio and album tracks with artist, album and duration", () => {
    const radio = discover.parseWatchList(fixture("next_radio"));
    expect(radio.length).toBeGreaterThan(1);
    expect(radio[0]!.videoId).toBe("dQw4w9WgXcQ");
    expect(radio[0]!.artist).toBe("Rick Astley");
    expect(radio[0]!.durationMs).toBe(214_000);

    const album = discover.parseWatchList(fixture("next_album"));
    expect(album[1]!.artist).toBe("Michalis Hatzigiannis & Nikos Moraitis");
    expect(album[1]!.subtitle).toContain("Live Ston Likavito");
    expect(album[1]!.type).toBe("song");
    expect(new Set(album.map((i) => i.videoId)).size).toBe(album.length);
  });

  test("junk never throws", () => {
    for (const junk of [null, undefined, 42, "x", [], {}, { contents: { sectionListRenderer: { contents: [{}] } } }]) {
      expect(discover.parseBrowseShelves(junk)).toEqual([]);
      expect(discover.parseWatchList(junk)).toEqual([]);
      expect(discover.parseMoods(junk)).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------- library shelves

describe("library shelves", () => {
  test("an account with no history and no playlists gets none of the shelves built from them", () => {
    // the test files share one database, so the library itself may hold other files' tracks:
    // only "Rediscover" (never played by this account) and other files' playlists shared with
    // everyone ("from-your-friends") can show for a brand-new account
    const ids = discover.libraryShelves(`empty-${crypto.randomUUID()}`).map((shelf) => shelf.id);
    expect(ids.filter((id) => id !== "rediscover" && id !== "from-your-friends")).toEqual([]);
  });

  test("history, top artists, playlists, forgotten favourites and rediscover", async () => {
    // an account of its own: other test files share the module registry (and the guest bucket)
    const user = `discover-${crypto.randomUUID()}`;
    const a1 = addTrack("Alpha One", "Artist A", "aaaaaaaaaa1");
    const a2 = addTrack("Alpha Two", "Artist A");
    const b1 = addTrack("Beta One", "Artist B", "bbbbbbbbbb1");
    const old = [addTrack("Old 1", "Artist C"), addTrack("Old 2", "Artist C"), addTrack("Old 3", "Artist C")];
    for (let i = 0; i < 12; i++) addTrack(`Unplayed ${i}`, "Artist D");

    for (const id of [a1, a1, a2, b1]) library.recordPlay(user, id);
    // loved long ago: two plays each, last one 40 days back
    for (const id of old) {
      library.recordPlay(user, id);
      library.recordPlay(user, id);
    }
    const longAgo = Date.now() - 40 * 86_400_000;
    db.query(`UPDATE user_track_plays SET last_played_at = ? WHERE user_id = ? AND track_id IN (${old.join(",")})`).run(longAgo, user);

    const playlist = playlists.createPlaylist(user, { name: "Mix" });
    playlists.addTracksToPlaylist(user, playlist.id, [a1, b1]);
    playlists.createPlaylist(user, { name: "Empty" });

    const shelves = JSON.parse(JSON.stringify(discover.libraryShelves(user)));
    const byId = new Map<string, any>(shelves.map((s: any) => [s.id, s]));

    const jump = byId.get("jump-back-in");
    expect(jump.layout).toBe("tracks");
    expect(jump.tracks[0].id).toBe(b1);
    expect(jump.tracks.map((t: any) => t.id)).toContain(a1);

    const artists = byId.get("top-artists");
    expect(artists.title).toBe("Your top artists");
    expect(artists.artists[0].name).toBe("Artist C"); // 6 plays
    expect(artists.artists.find((a: any) => a.name === "Artist A").trackCount).toBe(2);

    const lists = byId.get("your-playlists");
    expect(lists.playlists.map((p: any) => p.playlist.name)).toEqual(["Mix"]);

    const favourites = byId.get("forgotten-favourites");
    expect(favourites.tracks.map((t: any) => t.id).sort()).toEqual([...old].sort());

    const again = byId.get("rediscover");
    expect(again.tracks.length).toBeGreaterThanOrEqual(3);
    const shown = new Set([...jump.tracks, ...favourites.tracks].map((t: any) => t.id));
    expect(again.tracks.every((t: any) => !shown.has(t.id))).toBe(true);
    // the same handful all day
    const twice = discover.libraryShelves(user).find((s) => s.id === "rediscover");
    expect(twice && twice.layout === "tracks" ? twice.tracks.map((t) => t.id) : []).toEqual(again.tracks.map((t: any) => t.id));
  });

  test("GET /api/discover answers with the caller's shelves", async () => {
    const { status, body } = await get("/api/discover");
    expect(status).toBe(200);
    expect(Array.isArray(body.shelves)).toBe(true);
    expect(body.shelves.every((s: any) => s.source === "library")).toBe(true);
  });
});

// ---------------------------------------------------------------- YouTube shelves

describe("YouTube shelves", () => {
  test("radio from recent plays, feed shelves and moods; cached; downloaded items marked", async () => {
    const calls: Call[] = [];
    const searched: string[] = [];
    discover.setDiscoverSourcesForTests({
      innertube: fixtureInnertube(calls),
      seedSearch: async (q) => {
        searched.push(q);
        return "dQw4w9WgXcQ";
      },
    });
    // a library copy of a radio track: the shelf must say it is downloaded
    const radio = discover.parseWatchList(fixture("next_radio"));
    const owned = radio[1]!.videoId!;
    const ownedId = addTrack("Owned", "Someone", owned);
    // the latest play has no video id (a Lidarr file): its seed is looked up by name
    const lidarr = addTrack("Lidarr Song", "Lidarr Artist");
    library.recordPlay(LOCAL_USER_ID, lidarr);

    const { status, body } = await get("/api/discover/youtube");
    expect(status).toBe(200);
    expect(body.error).toBeNull();
    const searchedOnce = searched.length;
    expect(searched[0]).toBe("Lidarr Artist Lidarr Song");

    const shelf = body.shelves.find((s: any) => s.id === `radio-${lidarr}`);
    expect(shelf.title).toBe("Because you listened to Lidarr Song");
    expect(shelf.playlistId).toBe("RDAMVMdQw4w9WgXcQ");
    // the seed itself is not suggested back
    expect(shelf.items.some((i: any) => i.videoId === "dQw4w9WgXcQ")).toBe(false);
    const mark = shelf.items.find((i: any) => i.videoId === owned);
    expect(mark.downloaded).toBe(true);
    expect(mark.trackId).toBe(ownedId);

    expect(body.shelves.some((s: any) => s.title === "Quick picks")).toBe(true);
    expect(body.shelves.find((s: any) => s.id === "yt-moods").moods.length).toBeGreaterThan(0);
    expect(body.shelves.every((s: any) => s.source === "youtube")).toBe(true);

    // a second visit is served from the cache
    const before = calls.length;
    await get("/api/discover/youtube");
    expect(calls.length).toBe(before);
    expect(searched.length).toBe(searchedOnce);
  });

  test("YouTube unreachable: 200, no shelves, the reason — and no retry storm", async () => {
    let attempts = 0;
    discover.setDiscoverSourcesForTests({
      innertube: async () => {
        attempts++;
        return offline();
      },
      seedSearch: async () => null,
    });
    const { status, body } = await get("/api/discover/youtube");
    expect(status).toBe(200);
    expect(body.shelves).toEqual([]);
    expect(body.error).toContain("unreachable");
    const first = attempts;
    await get("/api/discover/youtube");
    expect(attempts).toBe(first);
    // the library half is untouched by it
    expect((await get("/api/discover")).status).toBe(200);
  });

  test("a failed refresh keeps serving what was fetched before", async () => {
    let up = true;
    const calls: Call[] = [];
    const online = fixtureInnertube(calls);
    discover.setDiscoverSourcesForTests({
      innertube: (endpoint, payload) => (up ? online(endpoint, payload) : offline()),
      seedSearch: async () => "dQw4w9WgXcQ",
    });
    const first = await get("/api/discover/list?playlistId=OLAK5uy_test");
    expect(first.status).toBe(200);
    expect(first.body.items.length).toBeGreaterThan(0);
    up = false;
    // still within the TTL: cached
    expect((await get("/api/discover/list?playlistId=OLAK5uy_test")).body.items).toEqual(first.body.items);
  });

  test("list and mood endpoints: validation, data and 502 when unreachable", async () => {
    discover.setDiscoverSourcesForTests({ innertube: fixtureInnertube([]), seedSearch: async () => null });
    expect((await get("/api/discover/list")).status).toBe(400);
    expect((await get("/api/discover/list?playlistId=bad%20id")).status).toBe(400);
    expect((await get("/api/discover/list?playlistId=RDAMVMx&videoId=short")).status).toBe(400);
    expect((await get("/api/discover/mood?params=")).status).toBe(400);

    const radio = await get("/api/discover/list?playlistId=RDAMVMdQw4w9WgXcQ&videoId=dQw4w9WgXcQ");
    expect(radio.status).toBe(200);
    expect(radio.body.items[0].videoId).toBe("dQw4w9WgXcQ");

    const mood = await get("/api/discover/mood?params=ggMPOg1uX1JOQWZFeDByc2Jm");
    expect(mood.status).toBe(200);
    expect(mood.body.title).toBe("Chill");
    expect(mood.body.shelves[0].items[0].type).toBe("playlist");

    discover.setDiscoverSourcesForTests({ innertube: offline });
    const down = await get("/api/discover/list?playlistId=OLAK5uy_other");
    expect(down.status).toBe(502);
    expect(down.body.error.code).toBe("youtube_unavailable");
    expect((await get("/api/discover/mood?params=ggMPOg1uX1JOQWZFeDByc2Jm")).status).toBe(502);
  });
});
