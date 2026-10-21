/**
 * Matching and ranking regressions found against live YouTube Music / Spotify data:
 * qualifiers that hide a different recording, non-Latin scripts, embed shapes,
 * clock-format CSV durations, and artist-query ranking.
 *
 *   bun test server/test
 */
import "./setup.ts"; // throwaway MOUSA_DATA_DIR before library.ts opens the database
import { describe, expect, test } from "bun:test";
import { foldText, junkIn, normalize, sanitizeFilename, splitTitle, tokenOverlap, tokens } from "../src/util.ts";
import { MATCH_THRESHOLD, scoreCandidate } from "../src/matcher.ts";
import { rankResults } from "../src/ytmusic.ts";
import { libraryArtist, parseCsv, parseEmbedEntity, parseJsonTracks } from "../src/spotify.ts";
import { parseFileName } from "../src/library.ts";
import type { SearchResult, SpotifyTrackRef } from "../src/types.ts";

/** A YouTube Music catalogue song (InnerTube results carry no channel). */
function song(over: Partial<SearchResult>): SearchResult {
  return {
    videoId: "aaaaaaaaaaa",
    title: "Within",
    rawTitle: "Within",
    artist: "Daft Punk",
    channel: null,
    durationMs: 229_000,
    thumbnailUrl: null,
    downloaded: false,
    trackId: null,
    viewCount: null,
    kind: "song",
    score: 0,
    ...over,
  };
}

function video(over: Partial<SearchResult>): SearchResult {
  return song({ kind: "video", channel: "Some Uploader", ...over });
}

function ref(over: Partial<SpotifyTrackRef>): SpotifyTrackRef {
  return { position: 0, title: "Within", artist: "Daft Punk", album: "Random Access Memories", durationMs: 229_000, ...over };
}

describe("normalisation keeps what tells recordings apart", () => {
  test("packaging words go, the junk word inside the same bracket stays", () => {
    expect(normalize("CREEP - Radiohead (HD Karaoke)")).toBe("creep radiohead karaoke");
    expect(normalize("Song (Official Live Performance)")).toBe("song live performance");
    expect(normalize("Song [Official Karaoke Version]")).toBe("song karaoke version");
    expect(normalize("Song (Official Music Video)")).toBe("song");
  });

  test("'with' is a credit only inside brackets", () => {
    expect(normalize("Die With A Smile")).toBe("die with a smile");
    expect(normalize("Rein Me In (with Olivia Dean)")).toBe("rein me in");
  });

  test("Greek and Cyrillic letters survive (accents do not)", () => {
    expect(normalize("Μίκης Θεοδωράκης")).toBe("μικης θεοδωρακης");
    expect(normalize("Кино - Группа крови")).toBe("кино группа крови");
    expect(tokens("Συννεφιασμένη Κυριακή")).toEqual(["συννεφιασμενη", "κυριακη"]);
  });

  test("Greek, Greeklish and romanised Cyrillic compare equal", () => {
    expect(foldText("Συννεφιασμένη Κυριακή")).toBe(foldText("Sinnefiasmeni Kiriaki"));
    expect(foldText("Παντελής Παντελίδης")).toBe(foldText("Pantelis Pantelidis"));
    expect(foldText("Θυμάμαι")).toBe(foldText("Thimame"));
    expect(foldText("Виктор Цой")).toBe(foldText("Viktor Tsoy"));
    expect(tokenOverlap(tokens("Μίκης Θεοδωράκης"), tokens("Mikis Theodorakis"))).toBe(1);
    // the Greek "με" is the same stopword as the Greeklish "me"
    expect(tokenOverlap(tokens("Κόψε Με Στα Δύο"), tokens("Kopse Me Sta Dio"))).toBe(1);
  });

  test("junk words match whole words only", () => {
    expect(junkIn("Alive", "")).toEqual([]);
    expect(junkIn("Discover", "")).toEqual([]);
    expect(junkIn("Song (Sped-Up)", "Song")).toEqual(["sped up"]);
    expect(junkIn("Within (Drumless Edition)", "Within")).toEqual(["edition", "drumless"]);
    expect(junkIn("Song (Live)", "Song - Live")).toEqual([]);
  });
});

describe("filenames in any script", () => {
  test("Greek stays Greek and round-trips", () => {
    const name = sanitizeFilename("Παντελής Παντελίδης - Κόψε Με Στα Δύο");
    expect(name).toBe("Παντελής Παντελίδης - Κόψε Με Στα Δύο");
    const parsed = parseFileName(`${name} [XFF1kJezMmo].m4a`);
    expect(parsed).toMatchObject({ artist: "Παντελής Παντελίδης", title: "Κόψε Με Στα Δύο", videoId: "XFF1kJezMmo" });
  });

  test("long names stay under the 255-byte limit and never split a character", () => {
    expect(Buffer.byteLength(sanitizeFilename("夜に駆ける".repeat(40)))).toBeLessThanOrEqual(200);
    expect(sanitizeFilename("🎵".repeat(100), 5)).toBe("🎵".repeat(5));
  });

  test("a Topic upload keeps a dash that is part of its title", () => {
    expect(splitTitle("Draw You Out - From The Hunger Games", "Noah Kahan - Topic")).toEqual({
      title: "Draw You Out - From The Hunger Games",
      artist: "Noah Kahan",
    });
    expect(splitTitle("Noah Kahan - Draw You Out", "Noah Kahan - Topic").title).toBe("Draw You Out");
    expect(splitTitle("Daft Punk - Instant Crush (Official Lyric Video)", "Daft Punk").title).toBe("Instant Crush");
  });
});

describe("match scoring picks the studio recording", () => {
  test("the original beats its Drumless Edition, which is never auto-matched", () => {
    const original = scoreCandidate(ref({}), song({}));
    const drumless = scoreCandidate(ref({}), song({ title: "Within (Drumless Edition)", videoId: "bbbbbbbbbbb" }));
    expect(original.confidence).toBeGreaterThanOrEqual(MATCH_THRESHOLD);
    expect(original.raw).toBeGreaterThan(drumless.raw);
    expect(drumless.confidence).toBeLessThan(MATCH_THRESHOLD);
  });

  test("a karaoke upload with the right length is offered, never picked", () => {
    const karaoke = scoreCandidate(
      ref({ title: "Instant Crush", durationMs: 338_000 }),
      video({ title: "Daft Punk - Instant Crush (Karaoke Version)", channel: "Sing King", durationMs: 338_000 }),
    );
    expect(karaoke.confidence).toBeLessThan(MATCH_THRESHOLD);
  });

  test("an award-show performance and a fan lyric video lose to the catalogue song", () => {
    const homewrecker = ref({ title: "Homewrecker", artist: "sombr", album: null, durationMs: 209_000 });
    const catalogue = scoreCandidate(homewrecker, song({ title: "Homewrecker", artist: "sombr", durationMs: 210_000 }));
    const ama = scoreCandidate(
      homewrecker,
      video({ title: 'SOMBR Performs "Homewrecker" [52nd American Music Awards]', channel: "American Music Awards and sombr", durationMs: 215_000 }),
    );
    expect(catalogue.raw).toBeGreaterThan(ama.raw);
    expect(ama.confidence).toBeLessThan(MATCH_THRESHOLD);

    const swim = ref({ title: "SWIM", artist: "BTS", album: null, durationMs: 159_000 });
    const fan = scoreCandidate(swim, video({ title: "BTS (방탄소년단) 'SWIM' (Color Coded Lyrics)", channel: "Jaeguchi", durationMs: 158_000 }));
    expect(scoreCandidate(swim, song({ title: "SWIM", artist: "BTS", durationMs: 160_000 })).raw).toBeGreaterThan(fan.raw);
    expect(fan.confidence).toBeLessThan(MATCH_THRESHOLD);
  });

  test("an unexplained bracket qualifier costs a little, packaging and credits cost nothing", () => {
    const animal = ref({ title: "Animal", artist: "KATSEYE", album: null, durationMs: 158_000 });
    const plain = scoreCandidate(animal, song({ title: "Animal", artist: "KATSEYE", durationMs: 159_000 }));
    const doors = scoreCandidate(animal, song({ title: "Animal (behind the closed doors)", artist: "KATSEYE", durationMs: 159_000 }));
    const packaged = scoreCandidate(animal, song({ title: "Animal (Official Audio) (feat. Someone)", artist: "KATSEYE", durationMs: 159_000 }));
    expect(plain.raw).toBeGreaterThan(doors.raw);
    expect(packaged.raw).toBeCloseTo(plain.raw, 5);
  });

  test("the catalogue song beats a lyric video that spells out every featured artist", () => {
    const expectations = ref({ title: "expectations (feat. Chappell Roan)", artist: "Olivia Rodrigo, Chappell Roan", album: null, durationMs: 224_000 });
    const catalogue = scoreCandidate(expectations, song({ title: "expectations", artist: "Olivia Rodrigo", durationMs: 224_000 }));
    const lyric = scoreCandidate(
      expectations,
      video({ title: "Olivia Rodrigo, Chappell Roan - expectations (Lyric Video)", channel: "Olivia Rodrigo", durationMs: 225_000 }),
    );
    expect(catalogue.raw).toBeGreaterThan(lyric.raw);
  });

  test("a Greek reference matches its Greeklish catalogue entry", () => {
    const greek = ref({ title: "Συννεφιασμένη Κυριακή", artist: "Βασίλης Τσιτσάνης", album: null, durationMs: 256_000 });
    const scored = scoreCandidate(greek, song({ title: "Sinefiasmeni Kiriaki", artist: "Vassilis Tsitsanis", durationMs: 256_000 }));
    expect(scored.confidence).toBeGreaterThanOrEqual(MATCH_THRESHOLD);
    expect(scored.reason).toContain("official");
  });

  test("a Russian reference matches its Cyrillic catalogue entry", () => {
    const russian = ref({ title: "Группа крови", artist: "Кино", album: null, durationMs: 285_000 });
    const scored = scoreCandidate(russian, song({ title: "Группа крови", artist: "Кино", durationMs: 285_000 }));
    expect(scored.confidence).toBeGreaterThanOrEqual(MATCH_THRESHOLD);
  });

  test("a different song with a matching length is not a match", () => {
    // same Topic channel and duration, wrong title: used to reach 0.60 for Greek titles
    const greek = ref({ title: "Θυμάμαι", artist: "Παντελής Παντελίδης", album: null, durationMs: 237_000 });
    const other = scoreCandidate(greek, video({ title: "Pali Pali", channel: "Pantelis Pantelidis - Topic", durationMs: 237_000 }));
    expect(other.confidence).toBeLessThan(MATCH_THRESHOLD);
  });

  test("no artist, no official-channel bonus", () => {
    const anon = ref({ title: "Θυμάμαι", artist: "", album: null, durationMs: 237_000 });
    const unrelated = scoreCandidate(anon, video({ title: "Something Else", channel: "Anyone - Topic", durationMs: 237_000 }));
    expect(unrelated.confidence).toBeLessThan(MATCH_THRESHOLD);
    expect(unrelated.reason ?? "").not.toContain("official");
  });
});

describe("search ranking", () => {
  test("an artist query puts the catalogue songs first", () => {
    const ranked = rankResults("Radiohead", [
      video({ videoId: "live0000000", title: "Radiohead - Live at Glastonbury 1997 (Full Set)", channel: "Fan", durationMs: 3_780_000 }),
      video({ videoId: "karaoke0000", title: "CREEP - Radiohead (HD Karaoke)", channel: "Atomic Karaoke", durationMs: 249_000 }),
      video({ videoId: "essay000000", title: "Radiohead’s Beatles DNA", channel: "Matt Carpanini", durationMs: 118_000 }),
      video({ videoId: "short000000", title: "#radiohead #jazz #trumpet", channel: "Roy", durationMs: 70_000 }),
      song({ videoId: "letdown0000", title: "Let Down", artist: "Radiohead", durationMs: 300_000 }),
      song({ videoId: "creep000000", title: "Creep", artist: "Radiohead", durationMs: 238_000 }),
    ]);
    expect(ranked.slice(0, 2).map((r) => r.videoId)).toEqual(["letdown0000", "creep000000"]);
    expect(ranked.at(-1)?.videoId).toBe("live0000000");
    for (const r of ranked) expect(r.score).toBeGreaterThanOrEqual(0);
  });

  test("an artist + title query still ranks the catalogue song over its videos", () => {
    const ranked = rankResults("daft punk instant crush", [
      video({ videoId: "RS83aTbjZeQ", title: "Daft Punk - Instant Crush (Lyrics) ft. Julian Casablancas", channel: "7clouds", durationMs: 338_000 }),
      video({ videoId: "a5uQMwRMHcs", title: "Daft Punk - Instant Crush (Official Video) ft. Julian Casablancas", channel: "Daft Punk", durationMs: 340_000 }),
      song({ videoId: "drumless000", title: "Instant Crush (Drumless Edition)", artist: "Daft Punk", durationMs: 338_000 }),
      song({ videoId: "khnokW3Mw24", title: "Instant Crush (feat. Julian Casablancas)", artist: "Daft Punk", durationMs: 338_000 }),
    ]);
    expect(ranked[0]?.videoId).toBe("khnokW3Mw24");
  });

  test("a Greek query scores its Greeklish catalogue songs", () => {
    const ranked = rankResults("Μίκης Θεοδωράκης", [
      song({ videoId: "other000000", title: "Tha Simanoun I Kabanes", artist: "Grigoris Bithikotsis" }),
      song({ videoId: "serpico0000", title: 'Theme From "Serpico"', artist: "Mikis Theodorakis" }),
    ]);
    expect(ranked[0]?.videoId).toBe("serpico0000");
    expect(ranked[0]?.score).toBeGreaterThan(0.8);
  });
});

describe("spotify input shapes", () => {
  test("a single-track embed credits artists[] and carries its duration", () => {
    const [track] = parseEmbedEntity({
      type: "track",
      name: "Blinding Lights",
      title: "Blinding Lights",
      artists: [{ name: "The Weeknd" }],
      duration: 200_040,
    });
    expect(track).toEqual({ position: 0, title: "Blinding Lights", artist: "The Weeknd", album: null, durationMs: 200_040, isrc: null });
  });

  test("an album embed names the album on every track", () => {
    const tracks = parseEmbedEntity({
      type: "album",
      name: "Random Access Memories",
      subtitle: "Daft Punk",
      trackList: [{ title: "Within", subtitle: "Daft Punk", duration: 228_000 }],
    });
    expect(tracks[0]).toMatchObject({ title: "Within", artist: "Daft Punk", album: "Random Access Memories", durationMs: 228_000 });
    // a playlist's tracks come from many albums, so none is assumed
    expect(parseEmbedEntity({ type: "playlist", name: "Mix", trackList: [{ title: "Within", subtitle: "Daft Punk" }] })[0]?.album).toBeNull();
    // an empty playlist is not a track named after the playlist
    expect(parseEmbedEntity({ type: "playlist", name: "Mix", title: "Mix", trackList: [] })).toEqual([]);
  });

  test("CSV durations in clock format", () => {
    const tracks = parseCsv("Track Name,Artist Name(s),Duration\nBlinding Lights,The Weeknd,3:20\nLong One,X,1:02:03\nBad,Y,soon");
    expect(tracks.map((t) => t.durationMs)).toEqual([200_000, 3_723_000, null]);
    expect(parseCsv("Track Name,Duration (ms)\nA,\"202,460\"")[0]?.durationMs).toBe(202_460);
  });

  test("downloads are filed under the primary artist when features are in the title", () => {
    expect(libraryArtist("Daft Punk, Julian Casablancas", "Instant Crush (feat. Julian Casablancas)")).toBe("Daft Punk");
    expect(libraryArtist("Noah Kahan, The Hunger Games", "Draw You Out - From The Hunger Games: Sunrise on the Reaping")).toBe("Noah Kahan");
    // a real collaboration keeps both names, and so does an artist with a comma in it
    expect(libraryArtist("Shakira, Burna Boy", "Dai Dai")).toBe("Shakira, Burna Boy");
    expect(libraryArtist("Tyler, The Creator", "See You Again")).toBe("Tyler, The Creator");
  });

  test("JSON durations in seconds, ms or clock format", () => {
    const tracks = parseJsonTracks(JSON.stringify([
      { title: "A", duration: 200 },
      { title: "B", duration: 200_040 },
      { title: "C", duration: "3:20" },
    ]));
    expect(tracks.map((t) => t.durationMs)).toEqual([200_000, 200_040, 200_000]);
  });
});
