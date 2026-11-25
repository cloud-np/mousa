/**
 * Taste and Rewind: genres from artists' tags, an account's taste from what it plays, ordering
 * playlists for it (a metal listener does not get the pop charts first), the Rewind numbers —
 * and that none of it, nor Home's "Recently added" or the play counts, ever shows one account
 * another account's music.
 *
 *   bun test server/test/taste-rewind.test.ts
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = process.env.MOUSA_DATA_DIR ?? tmpdir();
mkdirSync(base, { recursive: true });
const root = mkdtempSync(join(base, "taste-test-"));
mkdirSync(join(root, "files"), { recursive: true });

const { db } = await import("../src/db.ts");
const library = await import("../src/library.ts");
const genres = await import("../src/genres.ts");
const { rewind, longestStreak, rangeStart } = await import("../src/rewind.ts");
const { libraryShelves, orderForTaste } = await import("../src/discover.ts");
const { rankForTaste } = await import("../src/discover-playlists.ts");

let counter = 0;
function addTrack(title: string, artist: string, durationMs = 180_000): number {
  const file = join(root, "files", `${title}-${++counter}.m4a`);
  writeFileSync(file, "");
  return library.upsertTrack({
    videoId: `vid${String(++counter).padStart(8, "0")}`,
    title,
    rawTitle: title,
    artist,
    album: null,
    durationMs,
    filePath: file,
    fileName: `${title}.m4a`,
    fileSize: 1,
    mime: "audio/mp4",
    thumbnailUrl: null,
    coverPath: null,
    channel: null,
    source: "youtube",
  }).id;
}

function user(): string {
  return `u-${crypto.randomUUID()}`;
}

/** Plays at given moments (recordPlay stamps "now", so write the history directly). */
function playAt(userId: string, trackId: number, at: number): void {
  db.query("INSERT INTO play_history (track_id, played_at, user_id) VALUES (?, ?, ?)").run(trackId, at, userId);
  db.query(
    `INSERT INTO user_track_plays (user_id, track_id, play_count, last_played_at) VALUES (?, ?, 1, ?)
     ON CONFLICT(user_id, track_id) DO UPDATE SET play_count = play_count + 1, last_played_at = MAX(last_played_at, excluded.last_played_at)`,
  ).run(userId, trackId, at);
}

describe("genres", () => {
  test("names are matched as whole words", () => {
    expect(genres.genresIn("Kickass Metal")).toEqual(["metal"]);
    expect(genres.genresIn("Popular right now")).toEqual([]);
    expect(genres.genresIn("Trapped in a box")).toEqual([]);
    expect(genres.genresIn("Today's Top Hits")).toContain("pop");
    expect(genres.genresIn("pop punk")).toEqual(expect.arrayContaining(["pop", "punk"]));
    expect(genres.genresIn("Έντεχνο")).toEqual(["greek"]);
    expect(genres.genresIn("Dance & Electronic")[0]).toBe("electronic");
  });

  test("an artist's tags fold into shares that add up to 1", () => {
    const folded = genres.foldTags([
      { name: "thrash metal", count: 10 },
      { name: "heavy metal", count: 6 },
      { name: "hard rock", count: 4 },
      { name: "american", count: 20 },
    ]);
    expect(Object.keys(folded).sort()).toEqual(["metal", "rock"]);
    expect(folded.metal).toBeCloseTo(0.8);
    expect((folded.metal ?? 0) + (folded.rock ?? 0)).toBeCloseTo(1);
    expect(genres.foldTags([{ name: "seen live", count: 3 }])).toEqual({});
  });
});

describe("taste", () => {
  const metalFan = user();
  const metal = ["Iron Test", "Steel Choir", "Doom Bakery"].map((artist) => {
    genres.rememberGenres(artist, { metal: 0.85, rock: 0.15 });
    return addTrack(`${artist} song`, artist);
  });

  test("an account plays metal: metal leads its taste", () => {
    for (const id of metal) for (let i = 0; i < 5; i++) playAt(metalFan, id, Date.now() - i * 1000);
    const taste = genres.tasteOf(metalFan);
    expect(taste.genres[0]?.id).toBe("metal");
    expect(taste.confident).toBe(true);
    expect(genres.tasteScore("Pop Rising", taste)).toBeLessThan(0);
    expect(genres.tasteScore("Kickass Metal", taste)).toBeGreaterThan(0);
    // no genre named: neither up nor down
    expect(genres.tasteScore("Road Trip", taste)).toBe(0);
  });

  test("nothing known yet: no taste, and nothing is reordered", () => {
    const fresh = user();
    expect(genres.tasteOf(fresh).genres).toEqual([]);
    const shelves = [{ id: "spotify-charts", title: "Popular", subtitle: null, cards: [] }];
    expect(rankForTaste(shelves, genres.tasteOf(fresh))).toBe(shelves);
  });

  test("popular playlists: the fitting ones first, the pop charts moved down", () => {
    const card = (id: string, title: string) => ({ source: "spotify" as const, id, title, description: "", coverUrl: null, trackCount: null, url: "" });
    const shelves = [
      { id: "spotify-charts", title: "Popular on Spotify", subtitle: null, cards: [card("a", "Today's Top Hits"), card("b", "Pop Rising"), card("c", "Top 50 - Global")] },
      { id: "spotify-genres", title: "Genres", subtitle: null, cards: [card("d", "RapCaviar"), card("e", "Kickass Metal"), card("f", "Rock Classics"), card("g", "Metal Essentials")] },
    ];
    const ranked = rankForTaste(shelves, genres.tasteOf(metalFan));
    expect(ranked[0]?.id).toBe("for-your-taste");
    expect(ranked[0]?.cards.map((c) => c.title)).toEqual(["Kickass Metal", "Metal Essentials", "Rock Classics"]);
    expect(ranked.find((s) => s.id === "spotify-charts")?.order).toBe(85);
    // a playlist shows on one shelf only
    expect(ranked.find((s) => s.id === "spotify-genres")?.cards.map((c) => c.title)).toEqual(["RapCaviar"]);
  });

  test("YouTube's shared shelves go after the picks, pop ones last", () => {
    const shelf = (id: string, title: string, order: number) =>
      ({ id, title, subtitle: null, source: "youtube", order, layout: "youtube", items: [] }) as never;
    const ordered = orderForTaste([shelf("yt-charts-0", "Top songs: pop hits", 75), shelf("yt-home-0", "Quick picks", 25), shelf("genre-metal", "Metal for you", 22)], genres.tasteOf(metalFan));
    const order = Object.fromEntries(ordered.map((s: { id: string; order: number }) => [s.id, s.order]));
    expect(order["genre-metal"]).toBe(22);
    expect(order["yt-home-0"]).toBeGreaterThan(22);
    expect(order["yt-charts-0"]).toBeGreaterThan(order["yt-home-0"]);
  });
});

describe("one account never sees another's", () => {
  test("Recently added holds only this account's own songs", () => {
    const a = user();
    const b = user();
    const mine = [addTrack("Mine 1", "Artist A"), addTrack("Mine 2", "Artist A"), addTrack("Mine 3", "Artist A")];
    const theirs = addTrack("Theirs", "Artist B");
    library.addToLibrary(a, mine);
    library.addToLibrary(b, [theirs]);
    expect(library.recentlyAddedBy(a).map((t) => t.id).sort()).toEqual([...mine].sort());
    const shelf = libraryShelves(a).find((s) => s.id === "recently-added");
    expect(shelf && shelf.layout === "tracks" ? shelf.tracks.map((t) => t.id) : []).not.toContain(theirs);
    expect(libraryShelves(b).find((s) => s.id === "recently-added")).toBeUndefined();
  });

  test("play counts in the library are the account's own", () => {
    const a = user();
    const b = user();
    const id = addTrack("Counted", "Counter");
    library.addToLibrary(a, [id]);
    library.addToLibrary(b, [id]);
    for (let i = 0; i < 4; i++) library.recordPlay(a, id);
    const forA = library.listTracks({ userId: a, q: "Counted" }).tracks.find((t) => t.id === id);
    const forB = library.listTracks({ userId: b, q: "Counted" }).tracks.find((t) => t.id === id);
    expect(forA?.playCount).toBe(4);
    expect(forB?.playCount).toBe(0);
  });

  test("one account's history is never trimmed by another's", () => {
    const heavy = user();
    const light = user();
    const id = addTrack("Trimmed", "Trimmer");
    playAt(light, id, Date.now() - 10_000);
    for (let i = 0; i < 30; i++) playAt(heavy, id, Date.now() - i);
    library.trimHistory(heavy, 10);
    const count = (u: string) => (db.query("SELECT COUNT(*) AS n FROM play_history WHERE user_id = ?").get(u) as { n: number }).n;
    expect(count(heavy)).toBe(10);
    expect(count(light)).toBe(1);
  });
});

describe("rewind", () => {
  const DAY = 86_400_000;
  // a fixed "now": Wednesday 25 November 2026, 12:00 UTC
  const now = Date.UTC(2026, 10, 25, 12);

  test("totals, top songs and artists, hours, days and streaks — this account's only", () => {
    const me = user();
    const someone = user();
    const a = addTrack("Anthem", "Rewind Band", 240_000);
    const b = addTrack("Ballad", "Rewind Band", 120_000);
    const c = addTrack("Chorus", "Other Act", 60_000);
    // three days in a row, then a gap
    playAt(me, a, now - 3 * DAY);
    playAt(me, a, now - 2 * DAY);
    playAt(me, b, now - 2 * DAY + 60_000);
    playAt(me, a, now - DAY);
    playAt(me, c, now - 10 * DAY);
    // another account's plays never count
    for (let i = 0; i < 20; i++) playAt(someone, c, now - i * 1000);

    const r = rewind(me, "4w", { now, tzOffsetMin: 0 });
    expect(r.totals.plays).toBe(5);
    expect(r.totals.minutes).toBe(4 + 4 + 2 + 4 + 1);
    expect(r.totals.tracks).toBe(3);
    expect(r.totals.artists).toBe(2);
    expect(r.topTracks[0]?.track.id).toBe(a);
    expect(r.topTracks[0]?.plays).toBe(3);
    expect(r.topArtists[0]).toMatchObject({ name: "Rewind Band", plays: 4, tracks: 2 });
    expect(r.longestStreak).toBe(3);
    // every play above is at noon (the 12:01 one too)
    expect(r.byHour[12]).toBe(5);
    expect(r.timeline).toHaveLength(29);
    expect(r.firstPlay?.track.id).toBe(c);
    expect(r.topDay?.plays).toBe(2);
  });

  test("hours follow the viewer's time zone", () => {
    const me = user();
    const id = addTrack("Late", "Night Owl");
    playAt(me, id, Date.UTC(2026, 10, 20, 23, 30));
    // UTC+2 (getTimezoneOffset -120): 01:30 the next day
    const r = rewind(me, "4w", { now, tzOffsetMin: -120 });
    expect(r.byHour[1]).toBe(1);
    expect(r.byWeekday[5]).toBe(1); // Saturday 21 November
  });

  test("an account with no plays gets an empty Rewind", () => {
    const r = rewind(user(), "all", { now });
    expect(r.totals.plays).toBe(0);
    expect(r.topTracks).toEqual([]);
    expect(r.firstPlay).toBeNull();
  });

  test("ranges and streaks", () => {
    expect(rangeStart("4w", now, 0)).toBe(now - 28 * DAY);
    expect(rangeStart("year", now, 0)).toBe(Date.UTC(2026, 0, 1));
    expect(rangeStart("all", now, 0)).toBe(0);
    expect(longestStreak(["2026-01-01", "2026-01-02", "2026-01-04", "2026-01-05", "2026-01-06"])).toBe(3);
    expect(longestStreak([])).toBe(0);
  });
});
