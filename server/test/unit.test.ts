/**
 * Unit tests for the pure logic: text normalisation, duration parsing, filename
 * safety, Spotify input parsing and match scoring.
 *
 *   bun test server/test
 *
 * Importing library.ts opens the database, so bunfig.toml preloads setup.ts to point
 * MOUSA_DATA_DIR / MOUSA_MUSIC_DIR at a throwaway directory first. It is imported
 * here too (first, so it runs before config.ts) for runs that miss bunfig.toml.
 */
import "./setup.ts";
import { describe, expect, test } from "bun:test";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DATA_DIR, MUSIC_DIR } from "../src/config.ts";
import {
  formatDuration,
  gzipJson,
  normalize,
  parseDurationText,
  sanitizeFilename,
  splitTitle,
  tokenOverlap,
  tokens,
} from "../src/util.ts";
import {
  findSpotifyRef,
  isSpotifyShortLink,
  parseCsv,
  parseJsonTracks,
  parsePastedText,
  parsePlaylistItemsPage,
  parseSpotifyRef,
  type SpotifyRef,
} from "../src/spotify.ts";
import { scoreCandidate, MATCH_THRESHOLD } from "../src/matcher.ts";
import { parseFileName } from "../src/library.ts";
import type { SearchResult, SpotifyTrackRef } from "../src/types.ts";

/** A baseline candidate that already matches the `ref` fixture below. */
function candidate(over: Partial<SearchResult>): SearchResult {
  return {
    videoId: "aaaaaaaaaaa",
    title: "Instant Crush",
    rawTitle: "Instant Crush",
    artist: "Daft Punk",
    channel: "Daft Punk - Topic",
    durationMs: 338_000,
    thumbnailUrl: null,
    downloaded: false,
    trackId: null,
    viewCount: null,
    kind: "song",
    score: 0,
    ...over,
  };
}

describe("test isolation", () => {
  test("runs against a throwaway data dir, never the real library", () => {
    expect(DATA_DIR).not.toBe(join(homedir(), ".local", "share", "mousa"));
    expect(MUSIC_DIR).not.toBe(join(homedir(), "Music", "mousa"));
    expect(DATA_DIR.startsWith(tmpdir())).toBe(true);
  });
});

describe("text normalisation", () => {
  test("strips accents, brackets and feature credits", () => {
    expect(normalize("Daft Punk - Instant Crush (Official Video) ft. Julian Casablancas")).toBe(
      "daft punk instant crush",
    );
    expect(normalize("Beyoncé – Halo [HD]")).toBe("beyonce halo");
  });

  test("tokens drop stopwords and one-letter words", () => {
    expect(tokens("The Weeknd - Blinding Lights")).toEqual(["weeknd", "blinding", "lights"]);
  });

  test("tokenOverlap is a fraction of the wanted tokens", () => {
    expect(tokenOverlap(["blinding", "lights"], ["blinding", "lights", "remix"])).toBe(1);
    expect(tokenOverlap(["blinding", "lights"], ["blinding"])).toBe(0.5);
    expect(tokenOverlap([], ["anything"])).toBe(0);
  });
});

describe("duration parsing", () => {
  test("parses m:ss and h:mm:ss", () => {
    expect(parseDurationText("3:22")).toBe(202_000);
    expect(parseDurationText("1:02:03")).toBe(3_723_000);
  });

  test("rejects non-durations", () => {
    expect(parseDurationText("Song")).toBeNull();
    expect(parseDurationText("")).toBeNull();
    expect(parseDurationText("2024")).toBeNull();
  });

  test("formats back", () => {
    expect(formatDuration(202_000)).toBe("3:22");
    expect(formatDuration(0)).toBe("0:00");
    expect(formatDuration(3_723_000)).toBe("1:02:03");
  });
});

describe("filenames", () => {
  test("strips path-hostile characters", () => {
    // 8 replacements: / : * ? " < > |
    expect(sanitizeFilename('AC/DC - Back:In*Black?"<>|')).toBe("AC_DC - Back_In_Black_____");
    expect(sanitizeFilename("   ...hidden   ")).toBe("hidden");
  });

  test("round-trips our own naming scheme", () => {
    const parsed = parseFileName("Daft Punk - Instant Crush [khnokW3Mw24].m4a");
    expect(parsed.videoId).toBe("khnokW3Mw24");
    expect(parsed.artist).toBe("Daft Punk");
    expect(parsed.title).toBe("Instant Crush");
  });

  test("splitTitle understands an artist - topic channel", () => {
    expect(splitTitle("Instant Crush", "Daft Punk - Topic")).toEqual({
      title: "Instant Crush",
      artist: "Daft Punk",
    });
  });

  test("splitTitle peels 'Artist - Title' uploads", () => {
    expect(splitTitle("Tame Impala - Loser", "Tame Impala")).toEqual({ title: "Loser", artist: "Tame Impala" });
  });
});

describe("spotify input", () => {
  test("parses every link shape", () => {
    expect(parseSpotifyRef("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M")).toEqual({
      type: "playlist",
      id: "37i9dQZF1DXcBWIGoYBM5M",
    });
    expect(parseSpotifyRef("https://open.spotify.com/intl-de/album/4aawyAB9vmqN3uQ7FjRGTy")).toEqual({
      type: "album",
      id: "4aawyAB9vmqN3uQ7FjRGTy",
    });
    expect(parseSpotifyRef("spotify:track:4uLU6hMCjMI75M1A2tKUQC")).toEqual({
      type: "track",
      id: "4uLU6hMCjMI75M1A2tKUQC",
    });
    expect(parseSpotifyRef("not a link")).toBeNull();
  });

  test("parses every share-link shape Spotify hands out", () => {
    const playlist: SpotifyRef = { type: "playlist", id: "37i9dQZF1DXcBWIGoYBM5M" };

    // Share -> Embed playlist gives /embed/<type>/<id>
    expect(parseSpotifyRef("https://open.spotify.com/embed/playlist/37i9dQZF1DXcBWIGoYBM5M")).toEqual(playlist);
    // legacy user-scoped URL, still handed out by some share paths
    expect(parseSpotifyRef("https://open.spotify.com/user/spotify/playlist/37i9dQZF1DXcBWIGoYBM5M")).toEqual(playlist);
    // copy-link query string, and a link pasted inside a share message
    expect(parseSpotifyRef("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=abc123&pt=xyz")).toEqual(playlist);
    expect(parseSpotifyRef("Check this out: https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=abc123")).toEqual(
      playlist,
    );
    // localized + embed
    expect(parseSpotifyRef("https://open.spotify.com/intl-el/embed/album/4aawyAB9vmqN3uQ7FjRGTy")).toEqual({
      type: "album",
      id: "4aawyAB9vmqN3uQ7FjRGTy",
    });
    // deep link and the legacy user URI
    expect(parseSpotifyRef("spotify://track/4uLU6hMCjMI75M1A2tKUQC")).toEqual({ type: "track", id: "4uLU6hMCjMI75M1A2tKUQC" });
    expect(parseSpotifyRef("spotify:user:spotify:playlist:37i9dQZF1DXcBWIGoYBM5M")).toEqual(playlist);
    // still rejects a non-Spotify host
    expect(parseSpotifyRef("https://example.com/playlist/37i9dQZF1DXcBWIGoYBM5M")).toBeNull();
  });

  test("reads the real reference out of a resolved share page", () => {
    // Branch landing pages carry the target in deep-link metadata, not a 3xx redirect
    const page = [
      '<meta property="al:ios:url" content="spotify://playlist/37i9dQZF1DXcBWIGoYBM5M" />',
      '<meta property="og:url" content="https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M" />',
    ].join("\n");
    expect(findSpotifyRef(page)).toEqual({ type: "playlist", id: "37i9dQZF1DXcBWIGoYBM5M" });

    // percent-encoded deep link
    expect(findSpotifyRef("spotify://open?uri=spotify%3Aplaylist%3A37i9dQZF1DXcBWIGoYBM5M")).toEqual({
      type: "playlist",
      id: "37i9dQZF1DXcBWIGoYBM5M",
    });

    // entity-encoded separators
    expect(findSpotifyRef("spotify://open?uri=spotify&#x3A;album&#x3A;4aawyAB9vmqN3uQ7FjRGTy")).toEqual({
      type: "album",
      id: "4aawyAB9vmqN3uQ7FjRGTy",
    });

    expect(findSpotifyRef("nothing here")).toBeNull();
    expect(isSpotifyShortLink("https://spotify.link/abc123")).toBe(true);
    expect(isSpotifyShortLink("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M")).toBe(false);
  });

  test("reads both playlist-content shapes Spotify serves", () => {
    const track = {
      name: "Loser",
      duration_ms: 223_069,
      artists: [{ name: "Tame Impala" }],
      album: { name: "Currents" },
    };
    const expected = [
      { position: 0, title: "Loser", artist: "Tame Impala", album: "Currents", durationMs: 223_069, isrc: null },
    ];

    // /playlists/{id}/tracks nested the track under `track` (legacy)
    expect(parsePlaylistItemsPage({ items: [{ track }] })).toEqual(expected);
    // /playlists/{id}/items nests it under `item` (current)
    expect(parsePlaylistItemsPage({ items: [{ item: track }] })).toEqual(expected);
    // A playlist the app does not own comes back as metadata only — no items array at all
    expect(parsePlaylistItemsPage({ name: "someone else's playlist", items: { total: 200 } })).toEqual([]);
    // removed/unavailable entries are skipped rather than throwing
    expect(parsePlaylistItemsPage({ items: [{ item: null }, { track: null }] })).toEqual([]);
  });

  test("reads an Exportify CSV", () => {
    const csv = [
      "Track URI,Track Name,Artist Name(s),Album Name,Duration (ms)",
      'spotify:track:1,Bass Persuades,Miley Cyrus,"Something Beautiful",202460',
      'spotify:track:2,"Loser, Pt. 2",Tame Impala,Currents,223069',
    ].join("\n");
    const tracks = parseCsv(csv);
    expect(tracks).toHaveLength(2);
    expect(tracks[0]).toMatchObject({ title: "Bass Persuades", artist: "Miley Cyrus", durationMs: 202_460 });
    // quoted comma inside the title survives
    expect(tracks[1]!.title).toBe("Loser, Pt. 2");
    expect(tracks[1]!.album).toBe("Currents");
  });

  test("reads a minimal two-column CSV", () => {
    const tracks = parseCsv("Title,Artist\nInstant Crush,Daft Punk");
    expect(tracks).toEqual([{ position: 0, title: "Instant Crush", artist: "Daft Punk", album: null, durationMs: null }]);
  });

  test("reads JSON in Spotify API shape", () => {
    const json = JSON.stringify([
      { name: "Loser", artists: [{ name: "Tame Impala" }], album: { name: "Currents" }, duration_ms: 223_069 },
    ]);
    expect(parseJsonTracks(json)[0]).toMatchObject({ title: "Loser", artist: "Tame Impala", durationMs: 223_069 });
  });

  test("falls back to 'Artist - Title' lines", () => {
    const tracks = parsePastedText("Tame Impala - Loser\nDaft Punk - Instant Crush");
    expect(tracks.map((t) => t.title)).toEqual(["Loser", "Instant Crush"]);
  });
});

describe("match scoring", () => {
  const ref: SpotifyTrackRef = {
    position: 0,
    title: "Instant Crush",
    artist: "Daft Punk",
    album: null,
    durationMs: 338_000,
  };

  test("prefers the official YouTube Music upload over a karaoke video", () => {
    const official = scoreCandidate(ref, candidate({ channel: "Daft Punk - Topic", durationMs: 338_000 }));
    const karaoke = scoreCandidate(
      ref,
      candidate({ title: "Instant Crush (Karaoke Version)", channel: "ZZang KARAOKE", durationMs: 320_000 }),
    );
    expect(official.confidence).toBeGreaterThanOrEqual(MATCH_THRESHOLD);
    expect(official.raw).toBeGreaterThan(karaoke.raw);
    expect(karaoke.confidence).toBeLessThan(MATCH_THRESHOLD);
  });

  test("rejects candidates whose duration is wildly different", () => {
    const wrong = scoreCandidate(ref, candidate({ title: "Instant Crush (full album)", durationMs: 3_600_000 }));
    expect(wrong.rejected).toBe(true);
  });

  test("keeps a live version as a lower-ranked option", () => {
    const audio = scoreCandidate(ref, candidate({ channel: "Daft Punk", durationMs: 339_000 }));
    const live = scoreCandidate(
      ref,
      candidate({ title: "Instant Crush (Live)", channel: "Daft Punk", durationMs: 341_000 }),
    );
    expect(audio.raw).toBeGreaterThan(live.raw);
    expect(audio.confidence).toBeGreaterThanOrEqual(MATCH_THRESHOLD);
  });

  test("does not punish a word the original title already contains", () => {
    const liveRef: SpotifyTrackRef = { ...ref, title: "Instant Crush (Live)" };
    const scored = scoreCandidate(liveRef, candidate({ title: "Instant Crush (Live)", channel: "Daft Punk" }));
    expect(scored.confidence).toBeGreaterThanOrEqual(MATCH_THRESHOLD);
  });

  test("an unrelated track does not clear the threshold", () => {
    const scored = scoreCandidate(ref, candidate({ title: "Blinding Lights", artist: "The Weeknd", channel: "The Weeknd - Topic" }));
    expect(scored.confidence).toBeLessThan(MATCH_THRESHOLD);
  });
});

describe("gzipJson (JSON answers compressed for clients that take it)", () => {
  const big = { queue: Array.from({ length: 500 }, (_, i) => ({ index: i, track: { id: i, title: `Song ${i}`, artist: "Someone" } })) };
  const answer = () => new Response(JSON.stringify(big), { status: 200, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
  const ask = (encoding: string | null, method = "GET") =>
    new Request("http://x/api/player", { method, headers: encoding === null ? {} : { "Accept-Encoding": encoding } });

  test("a big answer is gzipped, and decodes to the same JSON", async () => {
    const res = await gzipJson(ask("gzip, deflate, br"), answer());
    expect(res.headers.get("Content-Encoding")).toBe("gzip");
    expect(res.headers.get("Vary")).toContain("Accept-Encoding");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const raw = new Uint8Array(await res.arrayBuffer());
    expect(raw.byteLength).toBeLessThan(JSON.stringify(big).length / 4);
    expect(JSON.parse(new TextDecoder().decode(Bun.gunzipSync(raw)))).toEqual(big);
  });

  test("left alone without Accept-Encoding: gzip, for small answers, and for anything not JSON", async () => {
    expect((await gzipJson(ask(null), answer())).headers.get("Content-Encoding")).toBeNull();
    expect((await gzipJson(ask("br"), answer())).headers.get("Content-Encoding")).toBeNull();
    const small = await gzipJson(ask("gzip"), new Response('{"ok":true}', { headers: { "Content-Type": "application/json" } }));
    expect(small.headers.get("Content-Encoding")).toBeNull();
    expect(await small.json()).toEqual({ ok: true });
    const audio = new Response(new Uint8Array(20_000), { headers: { "Content-Type": "audio/mp4" } });
    expect(await gzipJson(ask("gzip"), audio)).toBe(audio);
    const events = new Response("event: ping\n\n", { headers: { "Content-Type": "text/event-stream" } });
    expect(await gzipJson(ask("gzip"), events)).toBe(events);
  });

  test("the status and the other headers come through", async () => {
    const refused = new Response(JSON.stringify({ error: { code: "queue_full", message: "x".repeat(10_000) } }), {
      status: 400,
      headers: { "Content-Type": "application/json", "X-Extra": "1" },
    });
    const res = await gzipJson(ask("gzip"), refused);
    expect(res.status).toBe(400);
    expect(res.headers.get("X-Extra")).toBe("1");
    expect(res.headers.get("Content-Encoding")).toBe("gzip");
  });
});
