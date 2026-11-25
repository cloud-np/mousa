/**
 * Discover's popular playlists and playlist covers: the Spotify embed page and InnerTube
 * parsers (against trimmed real responses in fixtures/discover-playlists/), the shelves with the
 * network swapped for those fixtures — a dead playlist, a source that throws, the cache and the
 * stale-on-error fallback — the preview endpoint, the custom-cover upload rules and the
 * generated cover's determinism.
 *
 *   bun test server/test/discover-playlists.test.ts
 */
import { afterAll, describe, expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generatedCover, generatedCoverHtml, isUploadedCover } from "../../web/src/cover-gen.ts";

const base = process.env.MOUSA_DATA_DIR ?? tmpdir();
mkdirSync(base, { recursive: true });
const root = mkdtempSync(join(base, "discover-playlists-test-"));
mkdirSync(join(root, "files"), { recursive: true });

const library = await import("../src/library.ts");
const playlists = await import("../src/playlists.ts");
const dp = await import("../src/discover-playlists.ts");
const covers = await import("../src/playlist-covers.ts");
const { handleApi } = await import("../src/api.ts");
const { LOCAL_USER_ID } = await import("../src/auth.ts");
await (await import("../src/auth.ts")).ensureAuthTables();

const FIXTURES = join(import.meta.dir, "fixtures", "discover-playlists");
const text = (name: string): string => readFileSync(join(FIXTURES, name), "utf8");
const json = (name: string): unknown => JSON.parse(text(name));

afterAll(() => dp.useRealDiscoverPlaylistSources());

let counter = 0;
function addTrack(title: string, artist: string, videoId: string | null = null): number {
  const file = join(root, "files", `${title}-${++counter}.m4a`);
  writeFileSync(file, "");
  return library.upsertTrack({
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

async function call(method: string, path: string, body?: BodyInit | Uint8Array, type = "application/json"): Promise<{ status: number; res: Response }> {
  const url = new URL(`http://localhost${path}`);
  const res = await handleApi(new Request(url, { method, headers: body === undefined ? {} : { "Content-Type": type }, body: body as BodyInit | undefined }), url);
  return { status: res.status, res };
}
async function get(path: string): Promise<{ status: number; body: any }> {
  const { status, res } = await call("GET", path);
  return { status, body: await res.json() };
}

const SPOTIFY_FIXTURE_ID = "37i9dQZF1DXcBWIGoYBM5M";
const allSpotifyIds = dp.SPOTIFY_SHELVES.flatMap((s) => s.playlists.map((p) => p.id));

/** A Spotify embed that answers the fixture for every id except `dead` (no playlist) and `broken` (throws). */
function fixtureSpotify(calls: string[], opts: { dead?: string; broken?: string } = {}) {
  return async (id: string) => {
    calls.push(id);
    if (id === opts.broken) throw new Error("embed exploded");
    if (id === opts.dead) return null;
    return dp.parseSpotifyEmbed(text("spotify-embed-playlist.html"), id);
  };
}

type Search = { endpoint: string; payload: Record<string, unknown> };
/** InnerTube: the search fixture for any playlists search, the browse fixture for a playlist page. */
function fixtureInnertube(calls: Search[]) {
  return async (endpoint: "browse" | "next" | "search", payload: Record<string, unknown>) => {
    calls.push({ endpoint, payload });
    if (endpoint === "search") return { data: json("yt-search-featured.json"), error: null };
    if (endpoint === "browse" && String(payload.browseId).startsWith("VL")) return { data: json("yt-playlist-browse.json"), error: null };
    return { data: null, error: "unexpected call" };
  };
}
const offlineInnertube = async () => ({ data: null, error: "YouTube Music is unreachable (test)" });
const offlineSpotify = async () => null;

// ---------------------------------------------------------------- parsers

describe("Spotify embed page", () => {
  test("a playlist: title, cover, tracks with their 30-second clips", () => {
    const data = dp.parseSpotifyEmbed(text("spotify-embed-playlist.html"), SPOTIFY_FIXTURE_ID)!;
    expect(data.id).toBe(SPOTIFY_FIXTURE_ID);
    expect(data.title).toContain("Top Hits");
    expect(data.coverUrl).toMatch(/^https:\/\/i\.scdn\.co\/image\//);
    expect(data.tracks).toHaveLength(6);
    expect(data.tracks[0]!.ref.title.length).toBeGreaterThan(0);
    expect(data.tracks[0]!.ref.artist.length).toBeGreaterThan(0);
    expect(data.tracks[0]!.ref.durationMs).toBeGreaterThan(0);
    expect(data.tracks[0]!.previewUrl).toMatch(/^https:\/\/p\.scdn\.co\/mp3-preview\//);
    // one of them has none: its slot stays null and the others keep theirs
    expect(data.tracks[2]!.previewUrl).toBeNull();
    expect(data.tracks[3]!.previewUrl).toMatch(/^https:/);
    // "Spotify" is the owner, not a description; six tracks are not the embed's ceiling
    expect(data.description).toBe("");
    expect(data.truncated).toBe(false);
  });

  test("a page with no playlist, or not an embed page at all, is null", () => {
    expect(dp.parseSpotifyEmbed("<html><body>nothing</body></html>", "x")).toBeNull();
    const album = text("spotify-embed-playlist.html").replace('"type":"playlist"', '"type":"album"');
    expect(dp.parseSpotifyEmbed(album, "x")).toBeNull();
    const none = text("spotify-embed-playlist.html").replace(/"trackList":\[.*?\],"visualIdentity"/s, '"trackList":[],"visualIdentity"');
    expect(dp.parseSpotifyEmbed(none, "x")).toBeNull();
  });
});

describe("InnerTube parsers", () => {
  test("playlists search: cards with id, cover and count; albums are skipped", () => {
    const cards = dp.parseSearchPlaylists(json("yt-search-featured.json"));
    expect(cards).toHaveLength(4);
    for (const c of cards) {
      expect(c.source).toBe("youtube");
      // the browse id's "VL" is the watch-playlist id's prefix, not part of it
      expect(c.id).toMatch(/^RDCLAK/);
      expect(c.title.length).toBeGreaterThan(0);
      expect(c.coverUrl).toMatch(/^https:\/\/yt3\.googleusercontent\.com\//);
      expect(c.trackCount).toBeGreaterThan(0);
      expect(c.url).toBe(`https://music.youtube.com/playlist?list=${c.id}`);
    }
    expect(cards.map((c) => c.id)).not.toContain("MPREb_notAPlaylist");
  });

  test("a playlist page: its card and every track with video id, artist and length", () => {
    const parsed = dp.parsePlaylistBrowse(json("yt-playlist-browse.json"), "RDCLAK5uy_lHgwpuV4hqkECCrgSRMeTrIqVeiko0UMk")!;
    expect(parsed.card.title).toBe("Top K-Pop 2020");
    expect(parsed.card.trackCount).toBe(98);
    expect(parsed.card.coverUrl).toMatch(/^https:\/\/yt3\.googleusercontent\.com\//);
    expect(parsed.tracks).toHaveLength(5);
    expect(parsed.tracks[0]).toMatchObject({ type: "song", title: "Dynamite", artist: "BTS", videoId: "gdZLi9oWNZg" });
    expect(parsed.tracks.every((t) => t.durationMs > 60_000 && t.durationMs < 600_000)).toBe(true);
  });

  test("a page with nothing playable is null, not an empty playlist", () => {
    expect(dp.parsePlaylistBrowse({ microformat: {}, contents: {} }, "x")).toBeNull();
    expect(dp.parseSearchPlaylists({})).toEqual([]);
  });
});

// ---------------------------------------------------------------- shelves, cache, failures

describe("popular playlist shelves", () => {
  test("Spotify and YouTube shelves, with the cache between visits", async () => {
    const spotifyCalls: string[] = [];
    const ytCalls: Search[] = [];
    dp.setDiscoverPlaylistSourcesForTests({ spotifyEmbed: fixtureSpotify(spotifyCalls), innertube: fixtureInnertube(ytCalls) });
    const shelves = await dp.popularPlaylistShelves();
    expect(shelves.length).toBeGreaterThanOrEqual(2);
    const ids = shelves.map((s) => s.id);
    expect(ids).toContain("spotify-charts");
    expect(ids).toContain("yt-trending");
    // every curated Spotify playlist asked once, every YouTube query once
    expect(new Set(spotifyCalls).size).toBe(allSpotifyIds.length);
    expect(ytCalls.filter((c) => c.endpoint === "search").every((c) => typeof c.payload.params === "string" && !String(c.payload.params).includes("%"))).toBe(true);

    const spotify = shelves.find((s) => s.id === "spotify-charts")!;
    expect(spotify.cards[0]).toMatchObject({ source: "spotify", id: dp.SPOTIFY_SHELVES[0]!.playlists[0]!.id, trackCount: 6 });
    expect(spotify.cards[0]!.coverUrl).toMatch(/^https:/);
    // the curated blurb stands in for the embed's missing description
    expect(spotify.cards[0]!.description).toBe(dp.SPOTIFY_SHELVES[0]!.playlists[0]!.blurb);

    // a second visit: nothing asked again
    const before = spotifyCalls.length + ytCalls.length;
    expect((await dp.popularPlaylistShelves()).length).toBe(shelves.length);
    expect(spotifyCalls.length + ytCalls.length).toBe(before);
  });

  test("a playlist shows once however many queries find it", async () => {
    dp.setDiscoverPlaylistSourcesForTests({ spotifyEmbed: offlineSpotify, innertube: fixtureInnertube([]) });
    const shelves = await dp.popularPlaylistShelves();
    // every query answers the same four playlists: only the first shelf can hold them
    expect(shelves).toHaveLength(1);
    expect(shelves[0]!.id).toBe("yt-trending");
    expect(shelves[0]!.cards).toHaveLength(4);
    expect(new Set(shelves[0]!.cards.map((c) => c.id)).size).toBe(4);
  });

  test("dedupeShelves keeps the first and drops shelves left empty", () => {
    const card = (id: string) => ({ source: "youtube" as const, id, title: id, description: "", coverUrl: null, trackCount: null, url: "" });
    const out = dp.dedupeShelves([
      { id: "a", title: "A", subtitle: null, cards: [card("1"), card("2")] },
      { id: "b", title: "B", subtitle: null, cards: [card("2"), card("1")] },
      { id: "c", title: "C", subtitle: null, cards: [card("3")] },
    ]);
    expect(out.map((s) => [s.id, s.cards.map((c) => c.id)])).toEqual([["a", ["1", "2"]], ["c", ["3"]]]);
  });

  test("one dead playlist, or a source that throws, only thins its shelf", async () => {
    const dead = dp.SPOTIFY_SHELVES[0]!.playlists[1]!.id;
    const broken = dp.SPOTIFY_SHELVES[0]!.playlists[2]!.id;
    dp.setDiscoverPlaylistSourcesForTests({ spotifyEmbed: fixtureSpotify([], { dead, broken }), innertube: fixtureInnertube([]) });
    const shelves = await dp.popularPlaylistShelves();
    const charts = shelves.find((s) => s.id === "spotify-charts")!;
    expect(charts.cards.length).toBe(dp.SPOTIFY_SHELVES[0]!.playlists.length - 2);
    expect(charts.cards.map((c) => c.id)).not.toContain(dead);
    expect(charts.cards.map((c) => c.id)).not.toContain(broken);
  });

  test("both sources unreachable: no shelves, no error", async () => {
    dp.setDiscoverPlaylistSourcesForTests({ spotifyEmbed: offlineSpotify, innertube: offlineInnertube });
    expect(await dp.popularPlaylistShelves()).toEqual([]);
    const { status, body } = await get("/api/discover/playlists");
    expect(status).toBe(200);
    expect(body.shelves).toEqual([]);
  });

  test("stale-on-error: a failing refresh keeps the last good copy", async () => {
    let up = true;
    let asked = 0;
    dp.setDiscoverPlaylistSourcesForTests({
      spotifyEmbed: async (id) => {
        asked++;
        return up ? dp.parseSpotifyEmbed(text("spotify-embed-playlist.html"), id) : null;
      },
      innertube: offlineInnertube,
    });
    const first = await dp.playlistDetail("spotify", SPOTIFY_FIXTURE_ID, LOCAL_USER_ID);
    expect(first?.tracks).toHaveLength(6);
    expect(asked).toBe(1);
    try {
      setSystemTime(new Date(Date.now() + 7 * 3600_000));
      up = false;
      const stale = await dp.playlistDetail("spotify", SPOTIFY_FIXTURE_ID, LOCAL_USER_ID);
      expect(asked).toBe(2); // it tried
      expect(stale?.tracks).toHaveLength(6); // and kept the old one
      // past the allowance (a day) the old copy is not served any more
      setSystemTime(new Date(Date.now() + 26 * 3600_000));
      expect(await dp.playlistDetail("spotify", SPOTIFY_FIXTURE_ID, LOCAL_USER_ID)).toBeNull();
    } finally {
      setSystemTime();
    }
  });
});

// ---------------------------------------------------------------- one playlist

describe("previewing a playlist", () => {
  test("Spotify: tracks with clips; the ones in the library are marked", async () => {
    dp.setDiscoverPlaylistSourcesForTests({ spotifyEmbed: fixtureSpotify([]), innertube: offlineInnertube });
    const detail = (await get(`/api/discover/playlists/spotify/${SPOTIFY_FIXTURE_ID}`)).body;
    expect(detail.playlist).toMatchObject({ source: "spotify", id: SPOTIFY_FIXTURE_ID, url: `https://open.spotify.com/playlist/${SPOTIFY_FIXTURE_ID}` });
    expect(detail.tracks).toHaveLength(6);
    expect(detail.tracks[0].previewUrl).toMatch(/^https:\/\/p\.scdn\.co\//);
    expect(detail.tracks.every((t: any) => t.downloaded === false && t.trackId === null)).toBe(true);

    // the first song is in the library under its Spotify title and first artist
    const first = dp.parseSpotifyEmbed(text("spotify-embed-playlist.html"), SPOTIFY_FIXTURE_ID)!.tracks[0]!.ref;
    const trackId = addTrack(first.title, first.artist.split(",")[0]! + " & Friends");
    dp.setDiscoverPlaylistSourcesForTests({});
    const again = (await get(`/api/discover/playlists/spotify/${SPOTIFY_FIXTURE_ID}`)).body;
    expect(again.tracks[0]).toMatchObject({ downloaded: true, trackId });
    expect(again.tracks[1].downloaded).toBe(false);
  });

  test("YouTube: every track, marked by video id", async () => {
    dp.setDiscoverPlaylistSourcesForTests({ spotifyEmbed: offlineSpotify, innertube: fixtureInnertube([]) });
    const trackId = addTrack("Dynamite", "BTS", "gdZLi9oWNZg");
    const { status, body } = await get("/api/discover/playlists/youtube/RDCLAK5uy_lHgwpuV4hqkECCrgSRMeTrIqVeiko0UMk");
    expect(status).toBe(200);
    expect(body.playlist.title).toBe("Top K-Pop 2020");
    expect(body.tracks).toHaveLength(5);
    expect(body.tracks[0]).toMatchObject({ videoId: "gdZLi9oWNZg", downloaded: true, trackId, previewUrl: null });
    expect(body.tracks[1].downloaded).toBe(false);
  });

  test("bad input is a 400, an unreachable playlist a 502", async () => {
    dp.setDiscoverPlaylistSourcesForTests({ spotifyEmbed: offlineSpotify, innertube: offlineInnertube });
    expect((await get("/api/discover/playlists/tidal/abc")).status).toBe(400);
    expect((await get("/api/discover/playlists/spotify/short")).status).toBe(400);
    expect((await get("/api/discover/playlists/youtube/not%20an%20id")).status).toBe(400);
    const down = await get(`/api/discover/playlists/spotify/${SPOTIFY_FIXTURE_ID}`);
    expect(down.status).toBe(502);
    expect(down.body.error.code).toBe("playlist_unavailable");
  });

  test("a YouTube playlist as an import source: every track, the cover, the page's own link", async () => {
    dp.setDiscoverPlaylistSourcesForTests({ spotifyEmbed: offlineSpotify, innertube: fixtureInnertube([]) });
    const resolved = (await dp.resolveYoutubePlaylist("RDCLAK5uy_lHgwpuV4hqkECCrgSRMeTrIqVeiko0UMk"))!;
    expect(resolved).toMatchObject({
      name: "Top K-Pop 2020",
      source: "youtube",
      sourceUrl: "https://music.youtube.com/playlist?list=RDCLAK5uy_lHgwpuV4hqkECCrgSRMeTrIqVeiko0UMk",
      truncated: false,
    });
    expect(resolved.coverUrl).toMatch(/^https:/);
    expect(resolved.tracks).toHaveLength(5);
    expect(resolved.tracks.map((t) => t.position)).toEqual([0, 1, 2, 3, 4]);
    expect(resolved.tracks[0]).toMatchObject({ title: "Dynamite", artist: "BTS" });
    dp.setDiscoverPlaylistSourcesForTests({ innertube: offlineInnertube });
    expect(await dp.resolveYoutubePlaylist("RDCLAK5uy_lHgwpuV4hqkECCrgSRMeTrIqVeiko0UMk")).toBeNull();
    expect(await dp.resolveYoutubePlaylist("not an id")).toBeNull();
  });
});

// ---------------------------------------------------------------- custom covers

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(60).fill(1)]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(60).fill(7)]);
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

describe("playlist covers", () => {
  test("upload, serve, replace: cover_url points at the upload and the bytes are what was sent", async () => {
    const playlist = playlists.createPlaylist(LOCAL_USER_ID, { name: "Mine" });
    const up = await call("POST", `/api/playlists/${playlist.id}/cover`, PNG, "image/png");
    expect(up.status).toBe(200);
    const updated = (await up.res.json()) as { coverUrl: string };
    expect(updated.coverUrl).toMatch(new RegExp(`^/api/playlists/${playlist.id}/cover\\?v=\\d+$`));
    expect(isUploadedCover(updated.coverUrl)).toBe(true);
    expect(playlists.getPlaylist(LOCAL_USER_ID, playlist.id)!.coverUrl).toBe(updated.coverUrl);

    const served = await call("GET", `/api/playlists/${playlist.id}/cover`);
    expect(served.status).toBe(200);
    expect(served.res.headers.get("Content-Type")).toBe("image/png");
    expect(served.res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(new Uint8Array(await served.res.arrayBuffer())).toEqual(PNG);

    // a second picture replaces it, under a new version
    await new Promise((r) => setTimeout(r, 3));
    const again = (await (await call("POST", `/api/playlists/${playlist.id}/cover`, JPEG, "image/jpeg")).res.json()) as { coverUrl: string };
    expect(again.coverUrl).not.toBe(updated.coverUrl);
    expect((await call("GET", `/api/playlists/${playlist.id}/cover`)).res.headers.get("Content-Type")).toBe("image/jpeg");
  });

  test("only real pictures, of a sane size, for the account's own playlist", async () => {
    const playlist = playlists.createPlaylist(LOCAL_USER_ID, { name: "Strict" });
    const post = (body: Uint8Array, type = "image/png") => call("POST", `/api/playlists/${playlist.id}/cover`, body, type);
    // what the bytes are decides, not what the client says
    expect((await post(SVG, "image/png")).status).toBe(415);
    expect((await post(new TextEncoder().encode("GIF89a not allowed"), "image/gif")).status).toBe(415);
    expect((await post(new Uint8Array(0))).status).toBe(400);
    const big = new Uint8Array(covers.MAX_COVER_BYTES + 1);
    big.set(PNG);
    expect((await post(big)).status).toBe(413);
    // nothing was stored by any of them
    expect(playlists.getPlaylist(LOCAL_USER_ID, playlist.id)!.coverUrl).toBeNull();
    expect((await call("GET", `/api/playlists/${playlist.id}/cover`)).status).toBe(404);

    // another account's playlist (and one that does not exist) is not found, for every verb
    const theirs = playlists.createPlaylist("someone-else", { name: "Theirs" });
    for (const method of ["POST", "GET", "DELETE"]) {
      expect((await call(method, `/api/playlists/${theirs.id}/cover`, method === "POST" ? PNG : undefined, "image/png")).status).toBe(404);
    }
    expect((await call("POST", "/api/playlists/999999/cover", PNG, "image/png")).status).toBe(404);
    expect(playlists.getPlaylist("someone-else", theirs.id)!.coverUrl).toBeNull();
  });

  test("reset brings back the source's cover, or none", async () => {
    const imported = playlists.createPlaylist(LOCAL_USER_ID, { name: "Imported", coverUrl: "https://i.scdn.co/image/source", source: "spotify" });
    await call("POST", `/api/playlists/${imported.id}/cover`, PNG, "image/png");
    // a later upload must not take the first upload's place as "the original"
    await new Promise((r) => setTimeout(r, 3));
    await call("POST", `/api/playlists/${imported.id}/cover`, JPEG, "image/jpeg");
    const file = join(covers.PLAYLIST_COVERS_DIR, String(imported.id));
    expect(existsSync(file)).toBe(true);

    const reset = await call("DELETE", `/api/playlists/${imported.id}/cover`);
    expect(reset.status).toBe(200);
    expect(((await reset.res.json()) as { coverUrl: string | null }).coverUrl).toBe("https://i.scdn.co/image/source");
    expect(existsSync(file)).toBe(false);
    expect((await call("GET", `/api/playlists/${imported.id}/cover`)).status).toBe(404);

    // resetting a playlist with no custom cover changes nothing
    const noop = (await (await call("DELETE", `/api/playlists/${imported.id}/cover`)).res.json()) as { coverUrl: string | null };
    expect(noop.coverUrl).toBe("https://i.scdn.co/image/source");

    const own = playlists.createPlaylist(LOCAL_USER_ID, { name: "Own" });
    await call("POST", `/api/playlists/${own.id}/cover`, PNG, "image/png");
    expect(((await (await call("DELETE", `/api/playlists/${own.id}/cover`)).res.json()) as { coverUrl: string | null }).coverUrl).toBeNull();
  });

  test("deleting the playlist deletes its picture", async () => {
    const playlist = playlists.createPlaylist(LOCAL_USER_ID, { name: "Gone" });
    await call("POST", `/api/playlists/${playlist.id}/cover`, PNG, "image/png");
    const file = join(covers.PLAYLIST_COVERS_DIR, String(playlist.id));
    expect(existsSync(file)).toBe(true);
    expect((await call("DELETE", `/api/playlists/${playlist.id}`)).status).toBe(200);
    expect(existsSync(file)).toBe(false);
  });
});

// ---------------------------------------------------------------- generated covers

describe("generated cover", () => {
  test("the same title always looks the same; titles differ", () => {
    expect(generatedCover("Road Trip")).toEqual(generatedCover("Road Trip"));
    // case and spacing do not change the colours (they are the same playlist name to a person)
    const a = generatedCover("Road Trip");
    const b = generatedCover("  road   TRIP ");
    expect([b.from, b.to, b.angle]).toEqual([a.from, a.to, a.angle]);
    const seen = new Set(["Road Trip", "Gym", "Chill Hits", "Sleep", "Rock Classics", "lofi beats", "Top 50 - Global", "Peaceful Piano"].map((t) => generatedCover(t).from));
    expect(seen.size).toBeGreaterThanOrEqual(7);
  });

  test("colours are valid CSS and the angle is in range", () => {
    for (const title of ["", "a", "Road Trip", "日本語のプレイリスト", "x".repeat(300)]) {
      const c = generatedCover(title);
      expect(c.from).toMatch(/^hsl\(\d{1,3} \d{2}% 42%\)$/);
      expect(c.to).toMatch(/^hsl\(\d{1,3} \d{2}% 26%\)$/);
      expect(c.angle).toBeGreaterThanOrEqual(120);
      expect(c.angle).toBeLessThan(180);
    }
  });

  test("long titles are cut; markup is escaped", () => {
    const long = generatedCover("w".repeat(200));
    expect(long.text.length).toBeLessThanOrEqual(44);
    expect(long.text.endsWith("…")).toBe(true);
    const html = generatedCoverHtml(`<img src=x onerror=alert(1)> "&"`, 'art" onclick="x');
    expect(html).not.toContain("<img");
    expect(html).not.toContain('" onclick="');
    expect(html).toContain("&lt;img");
    expect(html).toContain("gen-cover");
  });

  test("what counts as an uploaded cover", () => {
    expect(isUploadedCover("/api/playlists/12/cover?v=1700000000")).toBe(true);
    expect(isUploadedCover("/api/playlists/12/cover")).toBe(true);
    expect(isUploadedCover("https://i.scdn.co/image/abc")).toBe(false);
    expect(isUploadedCover("/api/playlists/x/cover")).toBe(false);
    expect(isUploadedCover(null)).toBe(false);
  });
});
