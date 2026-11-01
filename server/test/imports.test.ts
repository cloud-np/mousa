/**
 * Whole-playlist imports (the batched background job) and Connect Spotify.
 *
 * Nothing here touches the network: `fetch` is replaced by a fake Spotify (accounts +
 * Web API + embed page) and a fake YouTube Music, yt-dlp by a script, and the worker is
 * driven tick by tick with an injected matcher. Downloads are "finished" by writing the
 * library row the download worker would, in whatever order a test wants.
 *
 * Server modules read their env once, at import, and `bun test` shares one module registry
 * between test files — so the scenarios run in a child `bun test` of this file with its
 * own env and throwaway folders.
 *
 *   bun test server/test/imports.test.ts
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";

const CHILD = process.env.MOUSA_IMPORTS_TEST_ROOT;
const PORT = 18851;
const SERVER_TOKEN = "imports-test-server-token";
const CLIENT_ID = "test-client-id";
const SRC = resolve(import.meta.dir, "../src");

/** A deterministic 11-character video id per title (the child script below repeats it). */
function vidFor(title: string): string {
  return `v${Bun.hash(title).toString(36).slice(-10).padStart(10, "0")}`;
}

function b64urlSha256(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("base64url");
}

// ---------------------------------------------------------------- fake Spotify

const ME = { id: "spotify-alice", display_name: "Alice" };
const API = "https://api.spotify.com/v1";
const ID = {
  owned: "ownedPlaylist000000001",
  other: "otherPlaylist000000002",
  absent: "absentPlaylist00000003",
  album: "albumAlbumAlbum0000004",
  flaky: "flakyPlaylist000000005",
  huge: "hugePlaylist0000000006",
  embedOnly: "embedOnlyPlaylist00007",
  /** public embed: its first 100; the API (owned by ME): all 130 — the upgrade test */
  growing: "growingPlaylist0000009",
};
const GROWING_TOTAL = 130;

function apiTrack(name: string, extra: Record<string, unknown> = {}) {
  return { name, duration_ms: 200_000, artists: [{ name: "Band" }, { name: "Guest" }], album: { name: "Record" }, ...extra };
}

/** 250 entries: both shapes, with removed tracks, a local file and a podcast episode in between. */
const OWNED_ITEMS = Array.from({ length: 250 }, (_, i) => {
  if (i % 50 === 7) return { item: null };
  if (i === 33) return { is_local: true, item: apiTrack("A local file", { is_local: true }) };
  if (i === 66) return { item: { name: "A podcast episode", type: "episode" } };
  return i % 2 === 0 ? { item: apiTrack(`Owned ${i}`) } : { track: apiTrack(`Owned ${i}`) };
});
const OWNED_KEPT = OWNED_ITEMS.filter((e) => {
  const t = (e as { item?: { name?: string; type?: string } | null; track?: unknown }).item ?? (e as { track?: unknown }).track;
  return !!t && !(e as { is_local?: boolean }).is_local && (t as { type?: string }).type !== "episode";
}).length;

function paging(all: unknown[], path: string, offset: number, limit: number) {
  const next = offset + limit < all.length ? `${API}${path}?offset=${offset + limit}&limit=${limit}` : null;
  return { items: all.slice(offset, offset + limit), next, total: all.length, offset, limit };
}

function embedHtml(name: string, count: number, prefix: string): string {
  const entity = {
    type: "playlist",
    name,
    trackList: Array.from({ length: count }, (_, i) => ({ title: `${prefix} ${i}`, subtitle: "Embed Artist", duration: 180_000 })),
  };
  return `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { state: { data: { entity } } } } })}</script></html>`;
}

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

interface FakeSpotify {
  /** user access tokens Spotify currently accepts, and whose they are */
  access: Map<string, string>;
  refreshTokens: Set<string>;
  refreshMode: "rotate" | "revoked";
  refreshes: number;
  expectChallenge: string | null;
  expectRedirect: string | null;
  issued: number;
  requests: string[];
}

const fake: FakeSpotify = {
  access: new Map(),
  refreshTokens: new Set(),
  refreshMode: "rotate",
  refreshes: 0,
  expectChallenge: null,
  expectRedirect: null,
  issued: 0,
  requests: [],
};

function issue(owner: string) {
  const n = ++fake.issued;
  fake.access.set(`at-${n}`, owner);
  fake.refreshTokens.add(`rt-${n}`);
  return { access_token: `at-${n}`, refresh_token: `rt-${n}`, expires_in: 3600, token_type: "Bearer", scope: "playlist-read-private" };
}

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const body = typeof init?.body === "string" ? init.body : init?.body ? String(init.body) : "";
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  fake.requests.push(`${init?.method ?? "GET"} ${url.href}`);

  if (url.href === "https://accounts.spotify.com/api/token") {
    const form = new URLSearchParams(body);
    const grant = form.get("grant_type");
    if (grant === "client_credentials") return json({ access_token: "app-token", expires_in: 3600 });
    if (form.get("client_id") !== CLIENT_ID) return json({ error: "invalid_client" }, 400);
    if (grant === "authorization_code") {
      const verifier = form.get("code_verifier") ?? "";
      if (form.get("redirect_uri") !== fake.expectRedirect || b64urlSha256(verifier) !== fake.expectChallenge) {
        return json({ error: "invalid_grant" }, 400);
      }
      if (form.get("code") === "good-code") return json(issue(ME.id));
      if (form.get("code") === "stranger-code") return json(issue("stranger"));
      return json({ error: "invalid_grant" }, 400);
    }
    if (grant === "refresh_token") {
      fake.refreshes++;
      const token = form.get("refresh_token") ?? "";
      if (fake.refreshMode === "revoked" || !fake.refreshTokens.has(token)) return json({ error: "invalid_grant" }, 400);
      fake.refreshTokens.delete(token); // rotated: the old one is single use
      return json(issue(ME.id));
    }
    return json({ error: "unsupported_grant_type" }, 400);
  }

  if (url.origin === "https://open.spotify.com" && url.pathname.startsWith("/embed/playlist/")) {
    const id = url.pathname.split("/").pop();
    if (id === ID.other) return new Response(embedHtml("Someone else's list", 100, "Other"));
    if (id === ID.absent) return new Response(embedHtml("My odd list", 100, "Odd"));
    if (id === ID.embedOnly) return new Response(embedHtml("Public list", 100, "Public"));
    if (id === ID.growing) return new Response(embedHtml("Growing list", 100, "Grow"));
    return new Response("not found", { status: 404 });
  }

  if (url.href.startsWith(`${API}/`)) {
    const token = auth.replace(/^Bearer /, "");
    const app = token === "app-token";
    const user = fake.access.get(token);
    if (!app && !user) return json({ error: { status: 401, message: "The access token expired" } }, 401);
    if (user === "stranger") return json({ error: { status: 403, message: "User not registered in the Developer Dashboard" } }, 403);
    const path = url.pathname.replace("/v1", "");
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const limit = Number(url.searchParams.get("limit") ?? 100);

    if (path === "/me") return json(ME);
    if (path === "/me/playlists") {
      return json({
        items: [
          { id: ID.owned, name: "Mine", owner: { id: ME.id, display_name: "Alice" }, collaborative: false, items: { total: 250 }, images: [{ url: "https://img/1" }], external_urls: { spotify: `https://open.spotify.com/playlist/${ID.owned}` } },
          { id: "collabPlaylist00000008", name: "Ours", owner: { id: "bob", display_name: "Bob" }, collaborative: true, tracks: { total: 12 }, images: [] },
          { id: ID.other, name: "Theirs", owner: { id: "carol", display_name: "Carol" }, collaborative: false, items: { total: 180 }, images: null },
        ],
        total: 3,
      });
    }
    if (path === "/me/tracks") {
      const liked = Array.from({ length: 120 }, (_, i) => ({ added_at: "2026-01-01T00:00:00Z", track: apiTrack(`Liked ${i}`) }));
      return json(paging(liked, "/me/tracks", offset, limit));
    }
    if (path === `/albums/${ID.album}`) {
      const tracks = Array.from({ length: 60 }, (_, i) => ({ name: `Album track ${i}`, duration_ms: 150_000, artists: [{ name: "Band" }] }));
      return json({ name: "The Album", artists: [{ name: "Band" }], images: [{ url: "https://img/a" }], tracks: paging(tracks, `/albums/${ID.album}/tracks`, 0, 50) });
    }
    if (path === `/albums/${ID.album}/tracks`) {
      const tracks = Array.from({ length: 60 }, (_, i) => ({ name: `Album track ${i}`, duration_ms: 150_000, artists: [{ name: "Band" }] }));
      return json(paging(tracks, `/albums/${ID.album}/tracks`, offset, limit));
    }
    const playlist = path.match(/^\/playlists\/([^/]+)(\/items)?$/);
    if (playlist) {
      const [, id, items] = playlist;
      const owner = id === ID.owned || id === ID.absent || id === ID.flaky || id === ID.huge || id === ID.growing ? ME.id : "carol";
      const total = id === ID.other ? 180 : id === ID.growing ? GROWING_TOTAL : 250;
      if (!items) return json({ id, name: `Playlist ${id}`, description: "", collaborative: false, owner: { id: owner, display_name: owner }, images: [], items: { total } });
      if (id === ID.owned) return json(paging(OWNED_ITEMS, `/playlists/${id}/items`, offset, limit));
      // only its owner gets the list; the app's own credentials see the metadata alone
      if (id === ID.growing && !app) {
        const all = Array.from({ length: GROWING_TOTAL }, (_, i) => ({ item: apiTrack(`Grow ${i}`, { artists: [{ name: "Embed Artist" }] }) }));
        return json(paging(all, `/playlists/${id}/items`, offset, limit));
      }
      if (id === ID.flaky) {
        if (offset >= 100) return json({ error: { status: 500 } }, 500);
        return json(paging(Array.from({ length: 300 }, (_, i) => ({ item: apiTrack(`Flaky ${i}`) })), `/playlists/${id}/items`, offset, limit));
      }
      if (id === ID.huge) {
        const total = 10_050;
        const page = Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, i) => ({ item: apiTrack(`Huge ${offset + i}`) }));
        return json({ items: page, next: offset + limit < total ? `${API}/playlists/${id}/items?offset=${offset + limit}&limit=${limit}` : null, total });
      }
      // not owned (or owned but Spotify sends no list): metadata only, no items array
      return json({ href: url.href, total: 180 });
    }
    return json({ error: { status: 404 } }, 404);
  }

  // fake YouTube Music: the client config page, and a search that is rate-limited on cue
  if (url.href === "https://music.youtube.com/") {
    return new Response('"INNERTUBE_API_KEY":"k","INNERTUBE_CLIENT_VERSION":"1.0"');
  }
  if (url.href.startsWith("https://music.youtube.com/youtubei/v1/search")) {
    return body.includes("ratelimit") ? new Response("slow down", { status: 429 }) : json({});
  }
  return new Response(`unexpected fetch in test: ${url.href}`, { status: 599 });
}

// ---------------------------------------------------------------- scenarios

async function scenarios(root: string): Promise<void> {
  const musicDir = join(root, "music");
  const fakeYtdlp = join(root, "bin", "yt-dlp");
  mkdirSync(join(root, "bin"), { recursive: true });
  // searches only (the download worker is never started here): rate-limited, bot-checked or empty
  writeFileSync(
    fakeYtdlp,
    `#!/usr/bin/env bash
if [ "\${1:-}" = "--version" ]; then echo "2099.01.01-fake"; exit 0; fi
for a in "$@"; do case "$a" in ytsearch*) Q="\${a#*:}";; esac; done
case "\${Q:-}" in
  *ratelimit*) echo "ERROR: [youtube:search] Unable to download API page: HTTP Error 429: Too Many Requests" >&2; exit 1;;
  *botcheck*) echo "ERROR: [youtube] abc: Sign in to confirm you're not a bot" >&2; exit 1;;
esac
echo '{"entries":[]}'
`,
  );
  chmodSync(fakeYtdlp, 0o755);

  // the bunfig preload (setup.ts) runs in this child too and repoints the folders at its
  // own scratch dir, so claim them again before any server module reads its env
  Object.assign(process.env, {
    MOUSA_DATA_DIR: join(root, "data"),
    MOUSA_MUSIC_DIR: musicDir,
    MOUSA_YTDLP: fakeYtdlp,
    MOUSA_TOKEN: SERVER_TOKEN,
    MOUSA_REQUIRE_LOGIN: "0",
    MOUSA_PORT: String(PORT),
    MOUSA_IMPORT_BATCH_SIZE: "5",
    MOUSA_IMPORT_PAUSE_MS: "0",
    SPOTIFY_CLIENT_ID: CLIENT_ID,
    SPOTIFY_CLIENT_SECRET: "test-client-secret",
  });
  delete process.env.MOUSA_PUBLIC_URL;
  globalThis.fetch = fakeFetch as typeof fetch;

  const { db } = await import("../src/db.ts");
  const authModule = await import("../src/auth.ts");
  await authModule.ensureAuthTables();
  const library = await import("../src/library.ts");
  const playlists = await import("../src/playlists.ts");
  const imports = await import("../src/imports.ts");
  const spotify = await import("../src/spotify.ts");
  const matcher = await import("../src/matcher.ts");
  const { handleApi } = await import("../src/api.ts");
  type MatchResult = import("../src/matcher.ts").MatchResult;
  type Ref = import("../src/types.ts").SpotifyTrackRef;

  // ------------------------------------------------------------ helpers

  async function call(
    method: string,
    path: string,
    options: { body?: unknown; token?: string | null; base?: string } = {},
  ): Promise<{ status: number; body: any; location: string | null }> {
    const headers: Record<string, string> = {};
    const token = options.token === undefined ? SERVER_TOKEN : options.token;
    if (token) headers.Authorization = `Bearer ${token}`;
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    const req = new Request(`${options.base ?? `http://localhost:${PORT}`}${path}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const res = await handleApi(req, new URL(req.url));
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, location: res.headers.get("location") };
  }

  async function account(name: string): Promise<{ id: string; token: string }> {
    // sign-up is closed: accounts are made server-side, as MOUSA_SEED_USERS / seed:user do
    const user = await authModule.createPasswordAccount(
      { email: `${name}-${Date.now()}@example.com`, password: "password12345", name },
      { operator: true },
    );
    return { id: user.id, token: authModule.createDeviceToken(user.id, "test") };
  }

  function libraryTrack(videoId: string): number {
    const filePath = join(musicDir, `${videoId}.m4a`);
    writeFileSync(filePath, "x");
    return library.upsertTrack({
      videoId,
      title: `Track ${videoId}`,
      rawTitle: `Track ${videoId}`,
      artist: "Test",
      album: null,
      durationMs: 1000,
      filePath,
      fileName: `${videoId}.m4a`,
      fileSize: 1,
      mime: "audio/mp4",
      thumbnailUrl: null,
      coverPath: null,
      channel: null,
      source: "youtube",
    }).id;
  }

  /** What the download worker does when a job's file lands: the library row, and the job done. */
  function arrive(title: string): number {
    const videoId = vidFor(title);
    const id = libraryTrack(videoId);
    db.query("UPDATE downloads SET status = 'done', track_id = ?, finished_at = ? WHERE video_id = ? AND status IN ('queued','running')").run(
      id,
      Date.now(),
      videoId,
    );
    return id;
  }

  function candidate(videoId: string, title: string) {
    return {
      videoId,
      title,
      rawTitle: title,
      artist: "Artist",
      channel: "Artist - Topic",
      durationMs: 200_000,
      thumbnailUrl: null,
      downloaded: false,
      trackId: null,
      viewCount: null,
      kind: "song" as const,
      score: 0.9,
    };
  }
  /** A confident match that has to be downloaded. */
  const toDownload = (ref: Ref): MatchResult => ({
    match: candidate(vidFor(ref.title), ref.title),
    confidence: 0.9,
    alternatives: [],
    unmatched: false,
  });
  /** A confident match whose audio is already in the library. */
  const inLibrary = (ref: Ref): MatchResult => {
    if (!library.getTrackByVideoId(vidFor(ref.title))) libraryTrack(vidFor(ref.title));
    return toDownload(ref);
  };

  let matchImpl: (ref: Ref) => MatchResult | Promise<MatchResult> = toDownload;
  const matched: number[] = [];
  imports.configureImportWorker({
    match: async (ref) => {
      matched.push(ref.position);
      return matchImpl(ref);
    },
    pauseMs: 0,
    backoffBaseMs: 60_000,
    ytdlpReady: async () => ({ available: true, error: null }),
  });

  /** One worker step, and the batch it started (if any) run to the end. */
  async function step(): Promise<void> {
    await imports.importTick();
    await imports.importIdle();
  }

  function csv(prefix: string, count: number): string {
    const rows = Array.from({ length: count }, (_, i) => `${prefix} ${i},Artist ${prefix},Album ${prefix},200000`);
    return ["Track Name,Artist Name(s),Album Name,Duration (ms)", ...rows].join("\n");
  }

  const order = (playlistId: number) => playlists.getPlaylistTracks(playlistId).map((t) => t.id);
  const idsFor = (prefix: string, positions: number[]) =>
    positions.map((p) => (library.getTrackByVideoId(vidFor(`${prefix} ${p}`)) as { id: number }).id);
  const jobRow = (id: number) => db.query("SELECT * FROM import_jobs WHERE id = ?").get(id) as any;
  /** Keep jobs from earlier tests out of the round-robin. */
  const retireAll = () => db.query("UPDATE import_jobs SET status = 'canceled' WHERE status IN ('running','waiting','paused')").run();

  const alice = await account("alice");
  const bob = await account("bob");

  // ------------------------------------------------------------ Connect Spotify

  describe("connect spotify", () => {
    let state = "";

    async function startConnect(): Promise<URL> {
      const res = await call("GET", "/api/spotify/connect", { token: alice.token });
      expect(res.status).toBe(302);
      const location = new URL(res.location as string);
      fake.expectChallenge = location.searchParams.get("code_challenge");
      fake.expectRedirect = location.searchParams.get("redirect_uri");
      state = location.searchParams.get("state") as string;
      return location;
    }

    const callback = (query: string) => call("GET", `/api/spotify/callback?${query}`, { token: null, base: `http://127.0.0.1:${PORT}` });

    test("status before connecting names the redirect URI to register", async () => {
      const res = await call("GET", "/api/spotify/status", { token: alice.token });
      expect(res.body).toEqual({
        configured: true,
        connected: false,
        displayName: null,
        spotifyUserId: null,
        // Spotify refuses `localhost`; the loopback IP is accepted over plain http
        redirectUri: `http://127.0.0.1:${PORT}/api/spotify/callback`,
        scopes: ["playlist-read-private", "playlist-read-collaborative", "user-library-read"],
      });
      const proxied = await handleApi(
        new Request(`http://127.0.0.1:${PORT}/api/spotify/status`, {
          headers: { Authorization: `Bearer ${alice.token}`, "X-Forwarded-Host": "cloudserver.example.ts.net:8443", "X-Forwarded-Proto": "https" },
        }),
        new URL(`http://127.0.0.1:${PORT}/api/spotify/status`),
      );
      expect(((await proxied.json()) as { redirectUri: string }).redirectUri).toBe("https://cloudserver.example.ts.net:8443/api/spotify/callback");
    });

    test("connect needs a real account, and redirects instead of answering JSON", async () => {
      const res = await call("GET", "/api/spotify/connect"); // the server token alone is nobody
      expect(res.status).toBe(302);
      expect(res.location).toBe("/?spotify_error=sign_in_required");
    });

    test("the authorize URL carries the scopes, the state and an S256 PKCE challenge of a server-side verifier", async () => {
      const location = await startConnect();
      expect(location.origin + location.pathname).toBe("https://accounts.spotify.com/authorize");
      const params = Object.fromEntries(location.searchParams);
      expect(params).toMatchObject({
        response_type: "code",
        client_id: CLIENT_ID,
        scope: "playlist-read-private playlist-read-collaborative user-library-read",
        redirect_uri: `http://127.0.0.1:${PORT}/api/spotify/callback`,
        code_challenge_method: "S256",
      });
      const row = db.query("SELECT * FROM spotify_auth_states WHERE state = ?").get(state) as { user_id: string; verifier: string };
      expect(row.user_id).toBe(alice.id);
      expect(row.verifier.length).toBeGreaterThanOrEqual(43);
      expect(b64urlSha256(row.verifier)).toBe(params.code_challenge as string);
      // the verifier never leaves the server
      expect(location.href).not.toContain(row.verifier);
    });

    test("the callback refuses a state it did not issue, an expired one, and a reused one", async () => {
      expect((await callback("state=forged&code=good-code")).location).toBe("/?spotify_error=state_mismatch");

      await startConnect();
      db.query("UPDATE spotify_auth_states SET created_at = ? WHERE state = ?").run(Date.now() - 11 * 60_000, state);
      expect((await callback(`state=${state}&code=good-code`)).location).toContain("spotify_error=state_mismatch");

      await startConnect();
      expect((await callback(`state=${state}&code=bad-code`)).location).toContain("spotify_error=exchange_failed");
      // single use: the same state again is unknown
      expect((await callback(`state=${state}&code=good-code`)).location).toContain("spotify_error=state_mismatch");
    });

    test("denied consent and a user missing from User Management", async () => {
      await startConnect();
      expect((await callback(`state=${state}&error=access_denied`)).location).toContain("spotify_error=denied");
      await startConnect();
      expect((await callback(`state=${state}&code=stranger-code`)).location).toContain("spotify_error=not_allowlisted");
      expect((await call("GET", "/api/spotify/status", { token: alice.token })).body.connected).toBe(false);
    });

    test("a good code connects: no session or server token needed, tokens stay on the server", async () => {
      await startConnect();
      const res = await callback(`state=${state}&code=good-code`);
      expect(res.status).toBe(302);
      // back to the origin the sign-in started from (localhost), not the 127.0.0.1 callback host
      expect(res.location).toBe(`http://localhost:${PORT}/?spotify=connected`);
      const link = db.query("SELECT * FROM spotify_links WHERE user_id = ?").get(alice.id) as any;
      expect(link).toMatchObject({ spotify_user_id: ME.id, display_name: "Alice" });
      expect(link.access_token).toMatch(/^at-/);

      const status = await call("GET", "/api/spotify/status", { token: alice.token });
      expect(status.body).toMatchObject({ connected: true, displayName: "Alice", spotifyUserId: ME.id });
      expect(JSON.stringify(status.body)).not.toContain(link.access_token);
      expect(JSON.stringify(status.body)).not.toContain(link.refresh_token);
      // bob is not connected by alice's link
      expect((await call("GET", "/api/spotify/status", { token: bob.token })).body.connected).toBe(false);
    });

    test("lists the account's playlists, says which import in full, and sizes Liked Songs", async () => {
      const res = await call("GET", "/api/spotify/playlists?limit=50", { token: alice.token });
      expect(res.status).toBe(200);
      expect(res.body.total).toBe(3);
      expect(res.body.likedSongs).toEqual({ trackCount: 120 });
      expect(res.body.playlists).toEqual([
        { id: ID.owned, name: "Mine", url: `https://open.spotify.com/playlist/${ID.owned}`, owner: "Alice", ownedByMe: true, collaborative: false, trackCount: 250, imageUrl: "https://img/1", fullImport: true },
        { id: "collabPlaylist00000008", name: "Ours", url: "https://open.spotify.com/playlist/collabPlaylist00000008", owner: "Bob", ownedByMe: false, collaborative: true, trackCount: 12, imageUrl: null, fullImport: true },
        { id: ID.other, name: "Theirs", url: `https://open.spotify.com/playlist/${ID.other}`, owner: "Carol", ownedByMe: false, collaborative: false, trackCount: 180, imageUrl: null, fullImport: false },
      ]);
      expect((await call("GET", "/api/spotify/playlists", { token: bob.token })).body.error.code).toBe("spotify_not_connected");
    });

    test("an expired token is refreshed first, and a rotated refresh token is kept", async () => {
      const before = db.query("SELECT refresh_token FROM spotify_links WHERE user_id = ?").get(alice.id) as { refresh_token: string };
      db.query("UPDATE spotify_links SET expires_at = 0 WHERE user_id = ?").run(alice.id);
      const refreshes = fake.refreshes;
      expect((await call("GET", "/api/spotify/playlists", { token: alice.token })).status).toBe(200);
      expect(fake.refreshes).toBe(refreshes + 1);
      const after = db.query("SELECT refresh_token, expires_at FROM spotify_links WHERE user_id = ?").get(alice.id) as {
        refresh_token: string;
        expires_at: number;
      };
      expect(after.refresh_token).not.toBe(before.refresh_token);
      expect(after.expires_at).toBeGreaterThan(Date.now());
    });

    test("a 401 refreshes once and retries", async () => {
      const link = db.query("SELECT access_token FROM spotify_links WHERE user_id = ?").get(alice.id) as { access_token: string };
      fake.access.delete(link.access_token); // Spotify stopped accepting it before it expired
      const refreshes = fake.refreshes;
      expect((await call("GET", "/api/spotify/playlists", { token: alice.token })).status).toBe(200);
      expect(fake.refreshes).toBe(refreshes + 1);
    });

    test("revoked access disconnects the account and asks to reconnect", async () => {
      const link = db.query("SELECT access_token FROM spotify_links WHERE user_id = ?").get(alice.id) as { access_token: string };
      fake.access.delete(link.access_token);
      fake.refreshMode = "revoked";
      const res = await call("GET", "/api/spotify/playlists", { token: alice.token });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("spotify_not_connected");
      expect(res.body.error.message).toContain("reconnect Spotify");
      expect((await call("GET", "/api/spotify/status", { token: alice.token })).body.connected).toBe(false);
      const liked = await call("POST", "/api/import/jobs", { token: alice.token, body: { likedSongs: true } });
      expect(liked.status).toBe(400);
      expect(liked.body.error.code).toBe("spotify_not_connected");

      // and connecting again works
      fake.refreshMode = "rotate";
      await startConnect();
      expect((await callback(`state=${state}&code=good-code`)).location).toContain("spotify=connected");
    });

    test("DELETE /api/spotify/link disconnects", async () => {
      const other = await account("dora");
      db.query(
        "INSERT INTO spotify_links (user_id, spotify_user_id, access_token, expires_at, created_at, updated_at) VALUES (?, 'x', 't', 0, 0, 0)",
      ).run(other.id);
      expect((await call("DELETE", "/api/spotify/link", { token: other.token })).body).toEqual({ connected: false });
      expect(db.query("SELECT 1 FROM spotify_links WHERE user_id = ?").get(other.id)).toBeNull();
    });
  });

  // ------------------------------------------------------------ reading the source list

  describe("reading whole lists", () => {
    const tracksOf = (jobId: number) =>
      db.query("SELECT position, title, status FROM import_job_tracks WHERE job_id = ? ORDER BY position").all(jobId) as {
        position: number;
        title: string;
        status: string;
      }[];

    test("an owned playlist is read through /items, 100 a page, past every null, local file and episode", async () => {
      fake.requests.length = 0;
      const res = await call("POST", "/api/import/jobs", { token: alice.token, body: { url: `https://open.spotify.com/playlist/${ID.owned}` } });
      expect(res.status).toBe(201);
      expect(res.body.job).toMatchObject({ source: "spotify", via: "api", total: OWNED_KEPT, processed: 0, batchSize: 5, truncated: false, truncatedReason: null, status: "running" });
      expect(OWNED_KEPT).toBe(243);
      const pages = fake.requests.filter((r) => r.includes(`/playlists/${ID.owned}/items`));
      expect(pages).toHaveLength(3);
      expect(pages[0]).toContain("limit=100&offset=0");
      const rows = tracksOf(res.body.job.id);
      expect(rows.map((r) => r.position)).toEqual(Array.from({ length: 243 }, (_, i) => i));
      expect(rows.every((r) => r.status === "pending")).toBe(true);
      expect(rows.slice(0, 3).map((r) => r.title)).toEqual(["Owned 0", "Owned 1", "Owned 2"]);
      expect(rows.some((r) => /local|podcast/i.test(r.title))).toBe(false);

      // the same source again is the same (still active) job
      const again = await call("POST", "/api/import/jobs", { token: alice.token, body: { url: `spotify:playlist:${ID.owned}` } });
      expect(again.status).toBe(200);
      expect(again.body.job.id).toBe(res.body.job.id);
      // the playlist it fills is linked to the source
      expect(playlists.getPlaylist(alice.id, res.body.job.playlistId)?.sourceUrl).toBe(`https://open.spotify.com/playlist/${ID.owned}`);
      retireAll();
    });

    test("a playlist the account does not own falls back to the embed: first 100, truncated, and says how to get the rest", async () => {
      const res = await call("POST", "/api/import/jobs", { token: alice.token, body: { url: `https://open.spotify.com/playlist/${ID.other}` } });
      expect(res.status).toBe(201);
      expect(res.body.job).toMatchObject({ via: "embed", total: 100, truncated: true });
      expect(res.body.job.truncatedReason).toContain("own or collaborate on");
      expect(res.body.job.truncatedReason).toContain("of its 180 tracks");
      expect(res.body.job.truncatedReason).toContain("Exportify");
      // no /items call for a playlist that is not ours
      expect(fake.requests.some((r) => r.includes(`/playlists/${ID.other}/items`))).toBe(false);
      retireAll();
    });

    test("an owned playlist whose items Spotify leaves out falls back to the embed too", async () => {
      const res = await call("POST", "/api/import/jobs", { token: alice.token, body: { url: `https://open.spotify.com/playlist/${ID.absent}` } });
      expect(res.body.job).toMatchObject({ via: "embed", total: 100, truncated: true });
      expect(res.body.job.truncatedReason).toContain("did not hand over");
      retireAll();
    });

    test("Liked Songs is paged 50 at a time", async () => {
      fake.requests.length = 0;
      const res = await call("POST", "/api/import/jobs", { token: alice.token, body: { likedSongs: true } });
      expect(res.status).toBe(201);
      expect(res.body.job).toMatchObject({ name: "Liked Songs", source: "liked", via: "api", total: 120, sourceUrl: "https://open.spotify.com/collection/tracks" });
      const pages = fake.requests.filter((r) => r.includes("/me/tracks"));
      expect(pages).toHaveLength(3);
      expect(pages[0]).toContain("limit=50");
      retireAll();
    });

    test("an album is read past its first page", async () => {
      const res = await call("POST", "/api/import/jobs", { token: alice.token, body: { url: `https://open.spotify.com/album/${ID.album}` } });
      expect(res.body.job).toMatchObject({ via: "api", total: 60, truncated: false, name: "The Album" });
      const last = db.query("SELECT title, album FROM import_job_tracks WHERE job_id = ? AND position = 59").get(res.body.job.id);
      expect(last).toEqual({ title: "Album track 59", album: "The Album" });
      retireAll();
    });

    test("without Connect Spotify: a page that fails part-way is reported as truncated, not as the whole list", async () => {
      const flaky = await spotify.resolveSpotifyPlaylist(`https://open.spotify.com/playlist/${ID.flaky}`);
      expect(flaky.via).toBe("api");
      expect(flaky.tracks).toHaveLength(100);
      expect(flaky.truncated).toBe(true);
      expect(flaky.truncatedReason).toContain("stopped answering after 100 of 300");
    });

    test("reading stops at 10 000 tracks, and says so", async () => {
      const huge = await spotify.resolveSpotifyPlaylist(`https://open.spotify.com/playlist/${ID.huge}`);
      expect(huge.tracks).toHaveLength(10_000);
      expect(huge.tracks[9_999]?.position).toBe(9_999);
      expect(huge.truncated).toBe(true);
      expect(huge.truncatedReason).toContain("10,000");
    }, 30_000);

    test("bad input: not a link, an empty paste, an unknown body", async () => {
      expect((await call("POST", "/api/import/jobs", { token: bob.token, body: { url: "https://example.com/nope" } })).body.error.code).toBe("invalid_link");
      expect((await call("POST", "/api/import/jobs", { token: bob.token, body: { text: "   " } })).body.error.code).toBe("invalid_body");
      expect((await call("POST", "/api/import/jobs", { token: bob.token, body: { nothing: 1 } })).body.error.code).toBe("invalid_body");
      expect((await call("POST", "/api/import/jobs", { token: bob.token, body: { likedSongs: true } })).body.error.code).toBe(
        "spotify_not_connected",
      );
    });
  });

  // ------------------------------------------------------------ the worker

  describe("batched matching", () => {
    test("works through the list a batch at a time, waiting for downloads, and ends with the playlist in source order", async () => {
      retireAll();
      matchImpl = toDownload;
      const created = await call("POST", "/api/import/jobs", { token: alice.token, body: { text: csv("batch", 12), name: "Batched" } });
      expect(created.status).toBe(201);
      const job = created.body.job;
      expect(job).toMatchObject({ source: "pasted", via: "pasted", total: 12, processed: 0, batchSize: 5 });

      matched.length = 0;
      await step();
      let now = (await call("GET", `/api/import/jobs/${job.id}`, { token: alice.token })).body.job;
      expect(now.processed).toBe(5);
      expect([...matched].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4]);
      expect(now.pendingDownloads).toBe(5);
      expect(now.status).toBe("waiting");
      // the job queues the downloads without a playlist target: it places them itself
      const queued = db.query("SELECT playlist_id, hint_title FROM downloads WHERE video_id = ?").get(vidFor("batch 0")) as any;
      expect(queued).toEqual({ playlist_id: null, hint_title: "batch 0" });
      expect(db.query("SELECT COUNT(*) AS n FROM download_targets").get()).toEqual({ n: 0 });

      // 5 pending is not fewer than 5/2: the next batch waits for the downloads
      await step();
      now = (await call("GET", `/api/import/jobs/${job.id}`, { token: alice.token })).body.job;
      expect(now.processed).toBe(5);
      expect(now.waitingReason).toContain("waiting for downloads");

      for (const i of [2, 0, 4]) arrive(`batch ${i}`);
      await step();
      now = (await call("GET", `/api/import/jobs/${job.id}`, { token: alice.token })).body.job;
      expect(now.counts.placed).toBe(3);
      expect(now.processed).toBe(10);
      expect(order(job.playlistId)).toEqual(idsFor("batch", [0, 2, 4]));

      for (let i = 0; i < 10; i++) if (i !== 0 && i !== 2 && i !== 4) arrive(`batch ${i}`);
      await step();
      // the last batch ran: nothing left to match, so it is running until its downloads land
      expect(jobRow(job.id)).toMatchObject({ status: "running", waiting_reason: null, next_batch_at: null });
      expect((await call("GET", `/api/import/jobs/${job.id}`, { token: alice.token })).body.job.processed).toBe(12);
      for (const i of [10, 11]) arrive(`batch ${i}`);
      await step();
      await step();
      now = (await call("GET", `/api/import/jobs/${job.id}`, { token: alice.token })).body.job;
      expect(now).toMatchObject({ status: "done", processed: 12, pendingDownloads: 0, waitingReason: null });
      expect(now.counts).toEqual({ matched: 12, alreadyInLibrary: 0, review: 0, unmatched: 0, skipped: 0, placed: 12 });
      expect(now.finishedAt).toBeGreaterThan(0);
      expect(order(job.playlistId)).toEqual(idsFor("batch", Array.from({ length: 12 }, (_, i) => i)));
    });

    test("downloads that finish out of order still land in source order", async () => {
      retireAll();
      matchImpl = toDownload;
      const job = (await call("POST", "/api/import/jobs", { token: alice.token, body: { text: csv("ooo", 5) } })).body.job;
      await step();
      const arrived: number[] = [];
      for (const i of [3, 0, 4, 1, 2]) {
        arrive(`ooo ${i}`);
        arrived.push(i);
        await step();
        expect(order(job.playlistId)).toEqual(idsFor("ooo", [...arrived].sort((a, b) => a - b)));
      }
      expect(jobRow(job.id).status).toBe("done");
    });

    test("already-in-library tracks are placed at once, and a job with nothing to download is done", async () => {
      retireAll();
      matchImpl = inLibrary;
      const job = (await call("POST", "/api/import/jobs", { token: alice.token, body: { text: csv("have", 4) } })).body.job;
      await step();
      const now = (await call("GET", `/api/import/jobs/${job.id}`, { token: alice.token })).body.job;
      expect(now.counts).toMatchObject({ alreadyInLibrary: 4, placed: 4 });
      expect(order(job.playlistId)).toEqual(idsFor("have", [0, 1, 2, 3]));
      await step();
      expect(jobRow(job.id).status).toBe("done");
    });

    test("a song another import settled is not searched for or downloaded again, and lands in both playlists", async () => {
      retireAll();
      matchImpl = toDownload;
      const first = (await call("POST", "/api/import/jobs", { token: alice.token, body: { text: csv("shared", 3) } })).body.job;
      await step();
      db.query("UPDATE downloads SET status = 'error' WHERE video_id = ?").run(vidFor("shared 2"));

      // YouTube would offer another upload of the same songs by now
      matchImpl = (ref) => ({ ...toDownload(ref), match: candidate(vidFor(`${ref.title} again`), ref.title) });
      const header = "Track Name,Artist Name(s),Album Name,Duration (ms)";
      const text = [
        header,
        "shared 1,Artist shared,The Single,201500", // the same song, from its single: a second and a half longer
        "shared 2,Artist shared,Album shared,200000", // settled, but its download failed: searched again
        "shared 0,Artist shared,Album shared,260000", // same name, another length: another recording
      ].join("\n");
      const second = (await call("POST", "/api/import/jobs", { token: bob.token, body: { text } })).body.job;
      matched.length = 0;
      await step();
      expect([...matched].sort((a, b) => a - b)).toEqual([1, 2]);
      const jobsFor = (title: string) => db.query("SELECT video_id FROM downloads WHERE hint_title = ? ORDER BY id").all(title);
      expect(jobsFor("shared 1")).toEqual([{ video_id: vidFor("shared 1") }]);

      const id = arrive("shared 1");
      await step();
      expect(order(first.playlistId)).toContain(id);
      expect(order(second.playlistId)).toEqual([id]);
    });

    test("one batch at a time across the server; runnable jobs take turns, oldest first", async () => {
      retireAll();
      let open!: () => void;
      let gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      matchImpl = async (ref) => {
        await gate;
        return inLibrary(ref);
      };
      const older = (await call("POST", "/api/import/jobs", { token: alice.token, body: { text: csv("turn-a", 15) } })).body.job;
      const newer = (await call("POST", "/api/import/jobs", { token: bob.token, body: { text: csv("turn-b", 15) } })).body.job;
      await imports.importTick();
      // the older job's batch is running; the other waits its turn
      expect(jobRow(older.id).status).toBe("running");
      expect(jobRow(newer.id)).toMatchObject({ status: "waiting", waiting_reason: "queued behind another import's batch" });
      await imports.importTick(); // a tick during a batch starts no second one
      open();
      await imports.importIdle();
      gate = Promise.resolve();

      const processed = async () =>
        [
          (await call("GET", `/api/import/jobs/${older.id}`, { token: alice.token })).body.job.processed,
          (await call("GET", `/api/import/jobs/${newer.id}`, { token: bob.token })).body.job.processed,
        ] as number[];
      expect(await processed()).toEqual([5, 0]);
      await step();
      expect(await processed()).toEqual([5, 5]);
      await step();
      expect(await processed()).toEqual([10, 5]);
      await step();
      expect(await processed()).toEqual([10, 10]);
    });

    test("the import of a playlist that is playing gets the batches first", async () => {
      retireAll();
      matchImpl = inLibrary;
      const idle = (await call("POST", "/api/import/jobs", { token: alice.token, body: { text: csv("idle", 10) } })).body.job;
      const heard = (await call("POST", "/api/import/jobs", { token: bob.token, body: { text: csv("heard", 10) } })).body.job;
      db.query(
        `INSERT INTO player_states (user_id, is_playing, context, session_id, updated_at) VALUES (?, 1, ?, 's', 0)
         ON CONFLICT(user_id) DO UPDATE SET is_playing = 1, context = excluded.context`,
      ).run(bob.id, `playlist:${heard.playlistId}`);
      try {
        const processed = () => [idle, heard].map((job) => imports.getImportJob(job === idle ? alice.id : bob.id, job.id)?.processed);
        await step();
        expect(processed()).toEqual([0, 5]);
        await step();
        expect(processed()).toEqual([0, 10]);
        await step();
        expect(processed()).toEqual([5, 10]);
      } finally {
        db.query("DELETE FROM player_states WHERE user_id = ?").run(bob.id);
      }
    });

    test("batches wait while yt-dlp is unavailable", async () => {
      retireAll();
      matchImpl = inLibrary;
      const job = (await call("POST", "/api/import/jobs", { token: alice.token, body: { text: csv("noytdlp", 3) } })).body.job;
      imports.configureImportWorker({ ytdlpReady: async () => ({ available: false, error: "yt-dlp was not found (yt-dlp)" }) });
      try {
        matched.length = 0;
        await step();
        expect(matched).toEqual([]);
        expect(jobRow(job.id)).toMatchObject({ status: "waiting", waiting_reason: "yt-dlp is unavailable: yt-dlp was not found (yt-dlp)" });
      } finally {
        imports.configureImportWorker({ ytdlpReady: async () => ({ available: true, error: null }) });
      }
      // back: the batch runs, and with nothing to download the job is done
      await step();
      await step();
      expect(jobRow(job.id).status).toBe("done");
    });

    test("a pause between batches is honoured", async () => {
      retireAll();
      matchImpl = inLibrary;
      imports.configureImportWorker({ pauseMs: 60_000 });
      try {
        const job = (await call("POST", "/api/import/jobs", { token: alice.token, body: { text: csv("paced", 7) } })).body.job;
        await step();
        const waiting = jobRow(job.id);
        expect(waiting.status).toBe("waiting");
        expect(waiting.waiting_reason).toBe("pausing between batches");
        expect(waiting.next_batch_at).toBeGreaterThan(Date.now() + 50_000);
        await step();
        expect((await call("GET", `/api/import/jobs/${job.id}`, { token: alice.token })).body.job.processed).toBe(5);
        db.query("UPDATE import_jobs SET next_batch_at = ? WHERE id = ?").run(Date.now() - 1, job.id);
        await step();
        expect((await call("GET", `/api/import/jobs/${job.id}`, { token: alice.token })).body.job.processed).toBe(7);
      } finally {
        imports.configureImportWorker({ pauseMs: 0 });
      }
    });

    test("searches that fail back off exponentially without moving the cursor past those tracks", async () => {
      retireAll();
      matchImpl = () => ({ match: null, confidence: 0, alternatives: [], unmatched: true, error: "HTTP Error 429: Too Many Requests" });
      const job = (await call("POST", "/api/import/jobs", { token: alice.token, body: { text: csv("limited", 8) } })).body.job;
      const t0 = Date.now();
      await step();
      let row = jobRow(job.id);
      expect(row.status).toBe("waiting");
      expect(row.backoff_ms).toBe(60_000);
      expect(row.next_batch_at).toBeGreaterThanOrEqual(t0 + 60_000);
      expect(row.waiting_reason).toContain("429");
      expect(row.waiting_reason).toContain("1 min");
      let api = (await call("GET", `/api/import/jobs/${job.id}`, { token: alice.token })).body.job;
      expect(api.processed).toBe(0);
      expect(api.nextBatchAt).toBe(row.next_batch_at);

      // nothing runs before the backoff is over
      matched.length = 0;
      await step();
      expect(matched).toEqual([]);

      // the bot check doubles it, and says what to do
      matchImpl = () => ({ match: null, confidence: 0, alternatives: [], unmatched: true, error: "Sign in to confirm you're not a bot" });
      db.query("UPDATE import_jobs SET next_batch_at = 0 WHERE id = ?").run(job.id);
      await step();
      row = jobRow(job.id);
      expect(row.backoff_ms).toBe(120_000);
      expect(row.waiting_reason).toContain("MOUSA_COOKIES");

      // YouTube is back: the same first tracks are matched, and the backoff resets
      matchImpl = inLibrary;
      db.query("UPDATE import_jobs SET next_batch_at = 0 WHERE id = ?").run(job.id);
      matched.length = 0;
      await step();
      expect([...matched].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4]);
      api = (await call("GET", `/api/import/jobs/${job.id}`, { token: alice.token })).body.job;
      expect(api.processed).toBe(5);
      expect(jobRow(job.id).backoff_ms).toBe(0);
    });

    test("an isolated failure is retried at the front of the next batch, and given up after three tries", async () => {
      retireAll();
      matchImpl = (ref) =>
        ref.title === "lonely 1" ? { match: null, confidence: 0, alternatives: [], unmatched: true, error: "network unreachable" } : inLibrary(ref);
      const job = (await call("POST", "/api/import/jobs", { token: alice.token, body: { text: csv("lonely", 14) } })).body.job;
      for (let batch = 1; batch <= 3; batch++) {
        matched.length = 0;
        await step();
        expect(Math.min(...matched)).toBe(batch === 1 ? 0 : 1);
      }
      const lonely = db.query("SELECT status, attempts, last_error FROM import_job_tracks WHERE job_id = ? AND position = 1").get(job.id);
      expect(lonely).toEqual({ status: "unmatched", attempts: 3, last_error: "network unreachable" });
      expect(jobRow(job.id).backoff_ms).toBe(0);
      await step();
      await step();
      expect(jobRow(job.id).status).toBe("done");
    });

    test("the real matcher reports a rate limit as an error, and finding nothing as unmatched", async () => {
      const limited = await matcher.matchTrack({ position: 0, title: "ratelimit song", artist: "Someone", album: null, durationMs: null });
      expect(limited.error).toContain("429");
      expect(limited.match).toBeNull();
      const nothing = await matcher.matchTrack({ position: 0, title: "nothing at all", artist: "Nobody", album: null, durationMs: null });
      expect(nothing.error).toBeUndefined();
      expect(nothing.unmatched).toBe(true);

      // and through the worker, with the production matcher
      retireAll();
      imports.configureImportWorker({ match: (ref, cache) => matcher.matchTrack(ref, cache) });
      try {
        const job = (await call("POST", "/api/import/jobs", { token: alice.token, body: { text: "Title,Artist\nratelimit one,A\nratelimit two,B" } })).body.job;
        await step();
        const row = jobRow(job.id);
        expect(row.status).toBe("waiting");
        expect(row.waiting_reason).toContain("429");
        expect((await call("GET", `/api/import/jobs/${job.id}`, { token: alice.token })).body.job.processed).toBe(0);
      } finally {
        imports.configureImportWorker({
          match: async (ref) => {
            matched.push(ref.position);
            return matchImpl(ref);
          },
        });
      }
    }, 20_000);
  });

  // ------------------------------------------------------------ controls

  describe("pause, resume, cancel, delete", () => {
    test("a paused job starts no batch; resume carries on", async () => {
      retireAll();
      matchImpl = inLibrary;
      const job = (await call("POST", "/api/import/jobs", { token: alice.token, body: { text: csv("pausy", 8) } })).body.job;
      expect((await call("POST", `/api/import/jobs/${job.id}/pause`, { token: alice.token })).body.job.status).toBe("paused");
      matched.length = 0;
      await step();
      expect(matched).toEqual([]);
      expect(jobRow(job.id).status).toBe("paused");
      expect((await call("POST", `/api/import/jobs/${job.id}/resume`, { token: alice.token })).body.job.status).toBe("running");
      await step();
      expect((await call("GET", `/api/import/jobs/${job.id}`, { token: alice.token })).body.job.processed).toBe(5);
    });

    test("pausing in the middle of a batch stops it after the tracks already being matched", async () => {
      retireAll();
      let open!: () => void;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      let begun = 0;
      matchImpl = async (ref) => {
        begun++;
        await gate;
        return inLibrary(ref);
      };
      const job = (await call("POST", "/api/import/jobs", { token: alice.token, body: { text: csv("midway", 8) } })).body.job;
      await imports.importTick();
      await Bun.sleep(30);
      expect(begun).toBe(3); // three in parallel
      await call("POST", `/api/import/jobs/${job.id}/pause`, { token: alice.token });
      open();
      await imports.importIdle();
      const now = (await call("GET", `/api/import/jobs/${job.id}`, { token: alice.token })).body.job;
      expect(now.status).toBe("paused");
      expect(now.processed).toBe(3);
    });

    test("cancel stops matching; queued downloads still finish and get placed; then it can be deleted", async () => {
      retireAll();
      matchImpl = toDownload;
      const job = (await call("POST", "/api/import/jobs", { token: alice.token, body: { text: csv("cancel", 9) } })).body.job;
      await step();
      const active = await call("DELETE", `/api/import/jobs/${job.id}`, { token: alice.token });
      expect(active.status).toBe(409);
      expect(active.body.error.code).toBe("job_active");

      const canceled = (await call("POST", `/api/import/jobs/${job.id}/cancel`, { token: alice.token })).body.job;
      expect(canceled.status).toBe("canceled");
      expect(canceled.finishedAt).toBeGreaterThan(0);
      matched.length = 0;
      for (let i = 0; i < 5; i++) arrive(`cancel ${i}`);
      await step();
      expect(matched).toEqual([]);
      expect(order(job.playlistId)).toEqual(idsFor("cancel", [0, 1, 2, 3, 4]));
      expect((await call("GET", `/api/import/jobs/${job.id}`, { token: alice.token })).body.job.processed).toBe(5);

      expect((await call("DELETE", `/api/import/jobs/${job.id}`, { token: alice.token })).body).toEqual({ deleted: true });
      expect((await call("GET", `/api/import/jobs/${job.id}`, { token: alice.token })).status).toBe(404);
      expect(playlists.getPlaylist(alice.id, job.playlistId)).not.toBeNull();
    });
  });

  // ------------------------------------------------------------ review

  describe("review: pick and skip", () => {
    test("review tracks are paged; a pick is queued and placed at its position, a skip finishes the job", async () => {
      retireAll();
      const alt = (title: string, n: number) => candidate(vidFor(`${title} alt${n}`), `${title} (alt ${n})`);
      matchImpl = (ref) => {
        if (ref.position === 1) return { match: null, confidence: 0.4, alternatives: [alt(ref.title, 1), alt(ref.title, 2)], unmatched: true };
        if (ref.position === 3) return { match: null, confidence: 0, alternatives: [], unmatched: true };
        return toDownload(ref);
      };
      const job = (await call("POST", "/api/import/jobs", { token: alice.token, body: { text: csv("review", 5) } })).body.job;
      await step();
      const review = await call("GET", `/api/import/jobs/${job.id}`, { token: alice.token });
      expect(review.body.tracksTotal).toBe(2);
      expect(review.body.tracks.map((t: any) => [t.position, t.status])).toEqual([
        [1, "ambiguous"],
        [3, "unmatched"],
      ]);
      expect(review.body.job.counts).toMatchObject({ matched: 3, review: 1, unmatched: 1 });
      const all = await call("GET", `/api/import/jobs/${job.id}?tracks=all&offset=1&limit=2`, { token: alice.token });
      expect(all.body.tracksTotal).toBe(5);
      expect(all.body.tracks.map((t: any) => t.position)).toEqual([1, 2]);
      expect(all.body.tracks[1]).toMatchObject({ status: "matched", placed: false, trackId: null, downloadError: null });
      expect((await call("GET", `/api/import/jobs/${job.id}?tracks=nope`, { token: alice.token })).status).toBe(400);

      const picked = await call("POST", `/api/import/jobs/${job.id}/pick`, {
        token: alice.token,
        body: { position: 1, videoId: vidFor("review 1 alt2") },
      });
      expect(picked.status).toBe(200);
      expect(picked.body.track).toMatchObject({ position: 1, status: "matched", placed: false });
      expect(picked.body.track.match.videoId).toBe(vidFor("review 1 alt2"));
      expect(picked.body.track.alternatives.map((a: any) => a.videoId)).toEqual([vidFor("review 1 alt1")]);

      for (const title of ["review 0", "review 2", "review 4", "review 1 alt2"]) arrive(title);
      await step();
      const expected = [vidFor("review 0"), vidFor("review 1 alt2"), vidFor("review 2"), vidFor("review 4")].map(
        (v) => library.getTrackByVideoId(v)!.id,
      );
      expect(order(job.playlistId)).toEqual(expected);
      expect(jobRow(job.id).status).toBe("done"); // review items do not hold a job open

      const skipped = await call("POST", `/api/import/jobs/${job.id}/pick`, { token: alice.token, body: { position: 3, skip: true } });
      expect(skipped.body.track.status).toBe("skipped");
      expect(skipped.body.job.counts.skipped).toBe(1);

      // picking a video already in the library places it at once, even after done
      const have = libraryTrack(vidFor("review 3 found"));
      const placedNow = await call("POST", `/api/import/jobs/${job.id}/pick`, {
        token: alice.token,
        body: { position: 3, videoId: vidFor("review 3 found") },
      });
      expect(placedNow.body.track).toMatchObject({ status: "already-in-library", placed: true, trackId: have });
      expect(order(job.playlistId)).toEqual([...expected.slice(0, 3), have, expected[3]]);

      // re-picking a placed track replaces it in the playlist, at the same spot
      const replacement = libraryTrack(vidFor("review 0 better"));
      await call("POST", `/api/import/jobs/${job.id}/pick`, { token: alice.token, body: { position: 0, videoId: vidFor("review 0 better") } });
      expect(order(job.playlistId)).toEqual([replacement, ...expected.slice(1, 3), have, expected[3]]);

      expect((await call("POST", `/api/import/jobs/${job.id}/pick`, { token: alice.token, body: { position: 99, skip: true } })).body.error.code).toBe(
        "invalid_field",
      );
      expect((await call("POST", `/api/import/jobs/${job.id}/pick`, { token: alice.token, body: { position: 0, videoId: "../etc" } })).body.error.code).toBe(
        "invalid_field",
      );
      await step();
      expect(jobRow(job.id).status).toBe("done");
    });

    test("a failed download is reported, and picking it again retries", async () => {
      retireAll();
      matchImpl = toDownload;
      const job = (await call("POST", "/api/import/jobs", { token: alice.token, body: { text: csv("broken", 2) } })).body.job;
      await step();
      db.query("UPDATE downloads SET status = 'error', error = 'ERROR: video unavailable' WHERE video_id = ?").run(vidFor("broken 0"));
      arrive("broken 1");
      await step();
      const now = await call("GET", `/api/import/jobs/${job.id}?tracks=failed`, { token: alice.token });
      expect(now.body.job).toMatchObject({ status: "done", downloadsFailed: 1, pendingDownloads: 0 });
      expect(now.body.tracks).toHaveLength(1);
      expect(now.body.tracks[0]).toMatchObject({ position: 0, downloadError: "ERROR: video unavailable" });

      await call("POST", `/api/import/jobs/${job.id}/pick`, { token: alice.token, body: { position: 0, videoId: vidFor("broken 0") } });
      expect(jobRow(job.id).status).toBe("running");
      expect((db.query("SELECT COUNT(*) AS n FROM downloads WHERE video_id = ? AND status = 'queued'").get(vidFor("broken 0")) as { n: number }).n).toBe(1);
      arrive("broken 0");
      await step();
      expect(order(job.playlistId)).toEqual(idsFor("broken", [0, 1]));
      expect(jobRow(job.id).status).toBe("done");
    });
  });

  // ------------------------------------------------------------ add the rest

  describe("extend", () => {
    test("an Exportify CSV of the same playlist appends the rest, clears truncated, and a done job carries on", async () => {
      retireAll();
      matchImpl = inLibrary;
      // bob is not connected: the public reader, i.e. the embed's first 100
      const created = await call("POST", "/api/import/jobs", { token: bob.token, body: { url: `https://open.spotify.com/playlist/${ID.embedOnly}` } });
      const job = created.body.job;
      expect(job).toMatchObject({ via: "embed", total: 100, truncated: true });
      expect(job.truncatedReason).toContain("public page");
      for (let i = 0; i < 25 && jobRow(job.id).status !== "done"; i++) await step();
      expect(jobRow(job.id).status).toBe("done");

      const wrong = await call("POST", `/api/import/jobs/${job.id}/extend`, { token: bob.token, body: { text: csv("unrelated", 120) } });
      expect(wrong.status).toBe(400);
      expect(wrong.body.error.code).toBe("invalid_field");

      const exportify = csv("Public", 103).replace(/Public (\d+),Artist Public/g, "Public $1,Embed Artist");
      const extended = await call("POST", `/api/import/jobs/${job.id}/extend`, { token: bob.token, body: { text: exportify } });
      expect(extended.status).toBe(200);
      expect(extended.body.job).toMatchObject({ total: 103, truncated: false, truncatedReason: null, status: "running" });
      expect(extended.body.added).toBe(3);
      matched.length = 0;
      await step();
      expect([...matched].sort((a, b) => a - b)).toEqual([100, 101, 102]);
      await step();
      const done = (await call("GET", `/api/import/jobs/${job.id}`, { token: bob.token })).body.job;
      expect(done).toMatchObject({ status: "done", processed: 103 });
      expect(done.counts.placed).toBe(103);
      expect(order(job.playlistId).slice(-3)).toEqual(idsFor("Public", [100, 101, 102]));
    });
  });

  // ------------------------------------------------------------ upgrade

  describe("upgrade a truncated import", () => {
    /** Connect Spotify for this account, through the real connect + callback routes. */
    async function connectSpotify(who: { token: string }): Promise<void> {
      const res = await call("GET", "/api/spotify/connect", { token: who.token });
      const location = new URL(res.location as string);
      fake.expectChallenge = location.searchParams.get("code_challenge");
      fake.expectRedirect = location.searchParams.get("redirect_uri");
      const state = location.searchParams.get("state") as string;
      const back = await call("GET", `/api/spotify/callback?state=${state}&code=good-code`, { token: null, base: `http://127.0.0.1:${PORT}` });
      expect(back.location).toContain("spotify=connected");
    }
    const url = `https://open.spotify.com/playlist/${ID.growing}`;

    test("the same link after connecting Spotify reads the whole list into the existing job", async () => {
      retireAll();
      matchImpl = inLibrary;
      const dave = await account("dave");

      // not connected: the embed's first 100, truncated
      const first = await call("POST", "/api/import/jobs", { token: dave.token, body: { url } });
      expect(first.status).toBe(201);
      const job = first.body.job;
      expect(job).toMatchObject({ via: "embed", total: 100, truncated: true });
      // re-posting without a way to read more is the same running job, as before
      const same = await call("POST", "/api/import/jobs", { token: dave.token, body: { url } });
      expect(same.status).toBe(200);
      expect(same.body.job.id).toBe(job.id);
      expect(same.body.upgraded).toBeUndefined();
      for (let i = 0; i < 25 && jobRow(job.id).status !== "done"; i++) await step();
      expect(jobRow(job.id).status).toBe("done");

      // connected, and the account owns the playlist: the rest is appended to that job
      await connectSpotify(dave);
      fake.requests.length = 0;
      const upgraded = await call("POST", "/api/import/jobs", { token: dave.token, body: { url } });
      expect(upgraded.status).toBe(200);
      expect(upgraded.body.upgraded).toBe(true);
      expect(upgraded.body.added).toBe(GROWING_TOTAL - 100);
      expect(upgraded.body.job).toMatchObject({ id: job.id, via: "api", total: GROWING_TOTAL, truncated: false, truncatedReason: null, status: "running" });
      expect(fake.requests.some((r) => r.includes(`/playlists/${ID.growing}/items`))).toBe(true);
      // still one job and one playlist for the link
      const jobs = (await call("GET", "/api/import/jobs", { token: dave.token })).body.jobs as { id: number }[];
      expect(jobs.map((j) => j.id)).toEqual([job.id]);

      matched.length = 0;
      for (let i = 0; i < 25 && jobRow(job.id).status !== "done"; i++) await step();
      expect([...matched].sort((a, b) => a - b)).toEqual(Array.from({ length: GROWING_TOTAL - 100 }, (_, i) => 100 + i));
      const done = (await call("GET", `/api/import/jobs/${job.id}`, { token: dave.token })).body.job;
      expect(done).toMatchObject({ status: "done", processed: GROWING_TOTAL, truncated: false });
      expect(order(job.playlistId)).toEqual(idsFor("Grow", Array.from({ length: GROWING_TOTAL }, (_, i) => i)));

      // whole now: the link again is an ordinary re-import, not another upgrade
      const again = await call("POST", "/api/import/jobs", { token: dave.token, body: { url } });
      expect(again.body.upgraded).toBeUndefined();
      expect(again.status).toBe(201);
      retireAll();
    });

    test("connected, but a playlist it cannot read in full: the running job comes back unchanged", async () => {
      retireAll();
      // alice is connected (above); ID.other is carol's, so the embed is all there is
      const first = await call("POST", "/api/import/jobs", { token: alice.token, body: { url: `https://open.spotify.com/playlist/${ID.other}` } });
      expect(first.body.job).toMatchObject({ via: "embed", truncated: true, total: 100 });
      const again = await call("POST", "/api/import/jobs", { token: alice.token, body: { url: `https://open.spotify.com/playlist/${ID.other}` } });
      expect(again.status).toBe(200);
      expect(again.body.upgraded).toBeUndefined();
      expect(again.body.job).toMatchObject({ id: first.body.job.id, via: "embed", truncated: true, total: 100 });
      retireAll();
    });
  });

  // ------------------------------------------------------------ accounts

  describe("accounts", () => {
    test("another account's job is not found, for every action", async () => {
      retireAll();
      const job = (await call("POST", "/api/import/jobs", { token: alice.token, body: { text: csv("private", 3) } })).body.job;
      expect((await call("GET", `/api/import/jobs/${job.id}`, { token: bob.token })).status).toBe(404);
      for (const action of ["pause", "resume", "cancel"]) {
        expect((await call("POST", `/api/import/jobs/${job.id}/${action}`, { token: bob.token })).status).toBe(404);
      }
      expect((await call("POST", `/api/import/jobs/${job.id}/pick`, { token: bob.token, body: { position: 0, skip: true } })).status).toBe(404);
      expect((await call("POST", `/api/import/jobs/${job.id}/extend`, { token: bob.token, body: { text: csv("private", 5) } })).status).toBe(404);
      expect((await call("DELETE", `/api/import/jobs/${job.id}`, { token: bob.token })).status).toBe(404);
      const bobs = (await call("GET", "/api/import/jobs", { token: bob.token })).body.jobs as { id: number }[];
      expect(bobs.some((j) => j.id === job.id)).toBe(false);
      const alices = (await call("GET", "/api/import/jobs", { token: alice.token })).body.jobs as { id: number }[];
      expect(alices[0]?.id).toBe(job.id); // newest first
      expect(Object.keys(alices[0] as object)).not.toContain("tracks"); // summaries only
      // the same paste by another account is that account's own job
      const bobsOwn = await call("POST", "/api/import/jobs", { token: bob.token, body: { text: csv("private", 3) } });
      expect(bobsOwn.status).toBe(201);
      expect(bobsOwn.body.job.id).not.toBe(job.id);
    });

    test("a guest's job moves to the account it links to, and keeps filling the same playlist", async () => {
      retireAll();
      matchImpl = inLibrary;
      const guest = "guest-imports-1";
      const carol = await account("carol");
      const created = imports.createImportJob({
        userId: guest,
        resolved: { name: "Guest list", description: null, coverUrl: null, sourceUrl: null, source: "spotify", via: "pasted", truncated: false, tracks: spotify.parsePastedText(csv("guest", 7)) },
        source: "pasted",
        sourceKey: imports.pastedSourceKey(csv("guest", 7)),
      });
      await step();
      authModule.transferOwnership(guest, carol.id);
      expect(imports.getImportJob(guest, created.id)).toBeNull();
      const moved = (await call("GET", `/api/import/jobs/${created.id}`, { token: carol.token })).body.job;
      expect(moved.processed).toBe(5);
      await step();
      expect(playlists.getPlaylist(carol.id, created.playlistId)).not.toBeNull();
      expect(order(created.playlistId)).toEqual(idsFor("guest", [0, 1, 2, 3, 4, 5, 6]));
    });
  });

  // ------------------------------------------------------------ persistence

  describe("persistence", () => {
    test("a job that was mid-batch carries on after a restart (another process, same database)", async () => {
      retireAll();
      matchImpl = inLibrary;
      const job = (await call("POST", "/api/import/jobs", { token: alice.token, body: { text: csv("restart", 12) } })).body.job;
      await step();
      // the server died in the middle of the next batch
      db.query("UPDATE import_jobs SET status = 'running', next_batch_at = NULL WHERE id = ?").run(job.id);

      const script = join(root, "restart-child.ts");
      writeFileSync(
        script,
        `const src = ${JSON.stringify(SRC)};
const { db } = await import(src + "/db.ts");
const library = await import(src + "/library.ts");
const imports = await import(src + "/imports.ts");
const { join } = await import("node:path");
const { writeFileSync } = await import("node:fs");
const jobId = ${job.id};
const seen = [];
const vidFor = (title) => "v" + Bun.hash(title).toString(36).slice(-10).padStart(10, "0");
imports.startImportWorker({
  pollMs: 20,
  pauseMs: 0,
  ytdlpReady: async () => ({ available: true, error: null }),
  match: async (ref) => {
    seen.push(ref.position);
    const videoId = vidFor(ref.title);
    const filePath = join(process.env.MOUSA_MUSIC_DIR, videoId + ".m4a");
    writeFileSync(filePath, "x");
    library.upsertTrack({ videoId, title: ref.title, rawTitle: ref.title, artist: "Test", album: null, durationMs: 1000, filePath,
      fileName: videoId + ".m4a", fileSize: 1, mime: "audio/mp4", thumbnailUrl: null, coverPath: null, channel: null, source: "youtube" });
    return { match: { videoId, title: ref.title, rawTitle: ref.title, artist: "A", channel: null, durationMs: 1000, thumbnailUrl: null,
      downloaded: false, trackId: null, viewCount: null, kind: "song", score: 0.9 }, confidence: 0.9, alternatives: [], unmatched: false };
  },
});
const resumed = db.query("SELECT status, waiting_reason FROM import_jobs WHERE id = ?").get(jobId);
const deadline = Date.now() + 20000;
while (Date.now() < deadline && db.query("SELECT status FROM import_jobs WHERE id = ?").get(jobId).status !== "done") await Bun.sleep(20);
imports.stopImportWorker();
console.log("RESULT " + JSON.stringify({ resumed, seen, status: db.query("SELECT status FROM import_jobs WHERE id = ?").get(jobId).status }));
process.exit(0);
`,
      );
      const proc = Bun.spawn([process.execPath, "run", script], {
        cwd: root,
        env: { ...process.env },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      if (code !== 0) console.error(out, err);
      expect(code).toBe(0);
      const result = JSON.parse(out.split("RESULT ")[1] as string);
      expect(result.resumed).toEqual({ status: "waiting", waiting_reason: "resuming after a restart" });
      expect(result.status).toBe("done");
      expect([...result.seen].sort((a: number, b: number) => a - b)).toEqual([5, 6, 7, 8, 9, 10, 11]);
      expect(order(job.playlistId)).toEqual(idsFor("restart", Array.from({ length: 12 }, (_, i) => i)));
    }, 40_000);

    test("an existing database gains the import tables and the download hint columns (twice, idempotently)", () => {
      const dataDir = join(root, "old-data");
      mkdirSync(dataDir, { recursive: true });
      const old = new Database(join(dataDir, "mousa.db"));
      old.exec(`CREATE TABLE tracks (
        id INTEGER PRIMARY KEY AUTOINCREMENT, video_id TEXT, title TEXT NOT NULL, raw_title TEXT,
        artist TEXT NOT NULL DEFAULT '', album TEXT, duration_ms INTEGER NOT NULL DEFAULT 0,
        file_path TEXT NOT NULL UNIQUE, file_name TEXT NOT NULL, file_size INTEGER NOT NULL DEFAULT 0,
        mime TEXT NOT NULL DEFAULT 'audio/mp4', thumbnail_url TEXT, cover_path TEXT, channel TEXT,
        source TEXT NOT NULL DEFAULT 'youtube', added_at INTEGER NOT NULL,
        play_count INTEGER NOT NULL DEFAULT 0, last_played_at INTEGER)`);
      old.exec(`CREATE TABLE downloads (
        id INTEGER PRIMARY KEY AUTOINCREMENT, video_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
        artist TEXT NOT NULL DEFAULT '', thumbnail_url TEXT, status TEXT NOT NULL DEFAULT 'queued',
        progress REAL NOT NULL DEFAULT 0, speed TEXT, eta TEXT, error TEXT, track_id INTEGER,
        playlist_id INTEGER, position INTEGER, user_id TEXT, created_at INTEGER NOT NULL,
        started_at INTEGER, finished_at INTEGER)`);
      old.exec("INSERT INTO downloads (video_id, created_at) VALUES ('kept0000000', 1)");
      old.exec("PRAGMA user_version = 2");
      old.close();
      for (let run = 0; run < 2; run++) {
        const proc = Bun.spawnSync([process.execPath, "-e", `await import(${JSON.stringify(join(SRC, "db.ts"))})`], {
          env: { ...process.env, MOUSA_DATA_DIR: dataDir, MOUSA_MUSIC_DIR: join(root, "old-music") },
          stderr: "pipe",
        });
        expect(proc.exitCode).toBe(0);
      }
      const migrated = new Database(join(dataDir, "mousa.db"));
      const tables = (migrated.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
      expect(tables).toEqual(expect.arrayContaining(["import_jobs", "import_job_tracks", "spotify_links", "spotify_auth_states"]));
      const columns = (migrated.query("PRAGMA table_info(downloads)").all() as { name: string }[]).map((c) => c.name);
      expect(columns).toEqual(expect.arrayContaining(["hint_title", "hint_artist", "hint_album"]));
      expect(migrated.query("SELECT video_id FROM downloads").all()).toEqual([{ video_id: "kept0000000" }]);
      migrated.close();
    });
  });
}

// ---------------------------------------------------------------- entry

// last, so the helpers above are initialised before the scenarios run
if (!CHILD) {
  test("import job and Connect Spotify scenarios (isolated process)", async () => {
    const base = process.env.MOUSA_DATA_DIR ?? tmpdir();
    mkdirSync(base, { recursive: true });
    const root = mkdtempSync(join(base, "imports-test-"));
    try {
      const proc = Bun.spawn([process.execPath, "test", import.meta.path], {
        env: { ...process.env, MOUSA_IMPORTS_TEST_ROOT: root },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      if (code !== 0) console.error(out + err);
      expect(code).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 240_000);
} else {
  await scenarios(CHILD);
}
