/**
 * What a device needs to play offline: the sync manifest (GET /api/sync/manifest) and the
 * audio stream's validators (ETag with the file's mtime, Last-Modified, If-Range), which keep a
 * resumed download from splicing two versions of a file together.
 *
 *   bun test server/test/offline-sync.test.ts
 */
import "./setup.ts";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../src/config.ts";
import { db } from "../src/db.ts";
import { handleApi } from "../src/api.ts";
import { ensureAuthTables, LOCAL_USER_ID } from "../src/auth.ts";
import { inLibraryOf } from "../src/library.ts";
import { createPlaylist, getPlaylist, getPlaylistTracks, reorderPlaylist, syncManifest } from "../src/playlists.ts";

// requests without a session still look one up, which needs better-auth's tables
await ensureAuthTables();

// beside the database actually in use: other test files point MOUSA_DATA_DIR elsewhere
const root = mkdtempSync(join(DATA_DIR, "offline-sync-test-"));
mkdirSync(join(root, "files"), { recursive: true });

let fileCounter = 0;
/** A library row backed by a real file of `bytes` bytes; `missing` flags it the way a scan would. */
function addTrack(title: string, { bytes = 16, missing = false, addedAt = Date.now() } = {}): number {
  const file = join(root, "files", `${title}-${++fileCounter}.m4a`);
  writeFileSync(file, Buffer.alloc(bytes, fileCounter % 256));
  const inserted = db
    .query(
      `INSERT INTO tracks (title, artist, duration_ms, file_path, file_name, file_size, added_at, missing)
       VALUES (?, 'X', 6000, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(title, file, `${title}.m4a`, bytes, addedAt, missing ? 1 : 0) as { id: number };
  return inserted.id;
}

function filePathOf(id: number): string {
  return (db.query("SELECT file_path FROM tracks WHERE id = ?").get(id) as { file_path: string }).file_path;
}

const newUser = () => `offline-sync-test-${crypto.randomUUID()}`;

async function call(method: string, path: string, headers: Record<string, string> = {}): Promise<Response> {
  const url = new URL(`http://localhost${path}`);
  return handleApi(new Request(url, { method, headers }), url);
}

/** How many statements `run` prepares: the manifest must not cost a query per playlist. */
function countQueries(run: () => void): number {
  const original = db.query;
  let count = 0;
  db.query = ((...args: Parameters<typeof original>) => {
    count++;
    return original.apply(db, args);
  }) as typeof original;
  try {
    run();
  } finally {
    db.query = original;
  }
  return count;
}

describe("GET /api/sync/manifest", () => {
  test("only this account's playlists, in playlist order, and each referenced track once", () => {
    const me = newUser();
    const [a, b, c] = [addTrack("a"), addTrack("b"), addTrack("c")];
    const gone = addTrack("gone", { missing: true });
    const theirs = addTrack("theirs");
    const one = createPlaylist(me, { name: "one", trackIds: [c, a, b] });
    const two = createPlaylist(me, { name: "two", trackIds: [b, gone] });
    createPlaylist(me, { name: "empty" });
    reorderPlaylist(me, one.id, [b, c, a]);
    createPlaylist(newUser(), { name: "someone else's", trackIds: [theirs] });

    const manifest = syncManifest(me);
    expect(manifest.playlists.map((p) => p.name).sort()).toEqual(["empty", "one", "two"]);
    const first = manifest.playlists.find((p) => p.id === one.id)!;
    expect(first.trackIds).toEqual([b, c, a]);
    expect(first.updatedAt).toBe(getPlaylist(me, one.id)!.updatedAt);
    expect(manifest.playlists.find((p) => p.id === two.id)!.trackIds).toEqual([b, gone]);
    expect(manifest.playlists.find((p) => p.name === "empty")!.trackIds).toEqual([]);

    const ids = manifest.tracks.map((t) => t.id);
    expect(ids.length).toBe(new Set(ids).size);
    expect([...ids].sort((x, y) => x - y)).toEqual([a, b, c, gone].sort((x, y) => x - y));
    // the same Track objects GET /api/playlists/{id} answers with, missing flag included
    expect(manifest.tracks.find((t) => t.id === gone)!.missing).toBe(true);
    expect(manifest.tracks.find((t) => t.id === a)).toEqual(getPlaylistTracks(one.id).find((t) => t.id === a)!);
    expect(manifest.libraryTrackIds).toBeUndefined();
  });

  test("?library=1 adds every present track in the caller's library, newest first", async () => {
    const later = Date.now() + 60_000;
    const older = addTrack("older", { addedAt: later });
    const newer = addTrack("newer", { addedAt: later + 1000 });
    const absent = addTrack("absent", { missing: true, addedAt: later + 2000 });

    const plain = await call("GET", "/api/sync/manifest");
    expect(plain.status).toBe(200);
    const withoutLibrary = (await plain.json()) as { tracks: { id: number }[]; libraryTrackIds?: number[] };
    expect(withoutLibrary.libraryTrackIds).toBeUndefined();
    expect(withoutLibrary.tracks.some((t) => t.id === newer)).toBe(false);

    const res = await call("GET", "/api/sync/manifest?library=1");
    expect(res.status).toBe(200);
    const manifest = (await res.json()) as { tracks: { id: number }[]; libraryTrackIds: number[] };
    const library = manifest.libraryTrackIds;
    // signed out (MOUSA_REQUIRE_LOGIN=0): the local account, which does not see the songs the
    // test above put in other accounts' playlists
    const present = (db.query(`SELECT COUNT(*) AS n FROM tracks t WHERE missing = 0 AND ${inLibraryOf("t")}`).get(LOCAL_USER_ID) as { n: number }).n;
    expect(present).toBeLessThan((db.query("SELECT COUNT(*) AS n FROM tracks WHERE missing = 0").get() as { n: number }).n);
    expect(library).toHaveLength(present);
    expect(library).not.toContain(absent);
    expect(library.indexOf(newer)).toBeLessThan(library.indexOf(older));
    expect(library.indexOf(older)).toBeGreaterThanOrEqual(0);
    const trackIds = new Set(manifest.tracks.map((t) => t.id));
    expect(trackIds.size).toBe(manifest.tracks.length);
    for (const id of library) expect(trackIds.has(id)).toBe(true);
  });

  test("costs the same few queries however many playlists and tracks there are", () => {
    const small = newUser();
    createPlaylist(small, { name: "one", trackIds: [addTrack("s1"), addTrack("s2")] });
    const big = newUser();
    const many = Array.from({ length: 60 }, (_, i) => addTrack(`m${i}`));
    for (let i = 0; i < 12; i++) createPlaylist(big, { name: `list ${i}`, trackIds: many.slice(i * 5) });

    const forSmall = countQueries(() => syncManifest(small, true));
    const forBig = countQueries(() => syncManifest(big, true));
    expect(forBig).toBe(forSmall);
    expect(forBig).toBeLessThanOrEqual(4);
    expect(syncManifest(big).playlists.every((p) => p.trackIds.length > 0)).toBe(true);
  });
});

describe("GET /api/tracks/{id}/stream validators", () => {
  test("the ETag carries size and mtime, on GET and HEAD, with Last-Modified", async () => {
    const id = addTrack("tagged", { bytes: 1000 });
    const stat = statSync(filePathOf(id));
    const etag = `"${id}-1000-${Math.trunc(stat.mtimeMs)}"`;
    const lastModified = new Date(stat.mtimeMs).toUTCString();
    for (const method of ["GET", "HEAD"]) {
      const res = await call(method, `/api/tracks/${id}/stream`);
      expect(res.status).toBe(200);
      expect(res.headers.get("etag")).toBe(etag);
      expect(res.headers.get("last-modified")).toBe(lastModified);
    }
    const partial = await call("GET", `/api/tracks/${id}/stream`, { Range: "bytes=0-99" });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("etag")).toBe(etag);
    expect((await partial.arrayBuffer()).byteLength).toBe(100);
  });

  test("If-Range resumes only the same file; any other validator gets the whole file", async () => {
    const id = addTrack("resumable", { bytes: 1000 });
    const path = `/api/tracks/${id}/stream`;
    const etag = (await call("HEAD", path)).headers.get("etag")!;

    const resumed = await call("GET", path, { Range: "bytes=100-199", "If-Range": etag });
    expect(resumed.status).toBe(206);
    expect(resumed.headers.get("content-range")).toBe("bytes 100-199/1000");

    const lastModified = (await call("HEAD", path)).headers.get("last-modified")!;
    for (const stale of [`"${id}-1000"`, `W/${etag}`, lastModified]) {
      const res = await call("GET", path, { Range: "bytes=100-199", "If-Range": stale });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-range")).toBeNull();
      expect((await res.arrayBuffer()).byteLength).toBe(1000);
    }

    // Lidarr upgrades the file in place: same size, new bytes, new mtime
    const file = filePathOf(id);
    const before = statSync(file).mtimeMs;
    writeFileSync(file, Buffer.alloc(1000, 7));
    utimesSync(file, new Date(), new Date(before + 60_000));
    const fresh = (await call("HEAD", path)).headers.get("etag");
    expect(fresh).not.toBe(etag);
    const spliced = await call("GET", path, { Range: "bytes=100-199", "If-Range": etag });
    expect(spliced.status).toBe(200);
    expect(spliced.headers.get("etag")).toBe(fresh);
    expect(new Uint8Array(await spliced.arrayBuffer())[0]).toBe(7);
  });
});
