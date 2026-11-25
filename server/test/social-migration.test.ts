/**
 * Upgrading a database that predates @cloud-np/social: its `friendships` rows are adopted in
 * place and its `playlist_follows` rows move to `resource_follows` exactly once. db.ts runs at
 * import, so each "server start" here is a child process on a scratch data directory.
 *
 *   bun test server/test/social-migration.test.ts
 */
import "./setup.ts";
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DB_MODULE = join(import.meta.dir, "../src/db.ts");

/** Start "the server" (import db.ts) on this data dir, then print what the social tables hold. */
function start(dataDir: string): { follows: unknown[]; friendships: number; tables: string[] } {
  const script = `
    const { db } = await import(${JSON.stringify(DB_MODULE)});
    console.log(JSON.stringify({
      follows: db.query("SELECT user_id, resource_type, resource_id, created_at FROM resource_follows ORDER BY user_id, resource_id").all(),
      friendships: db.query("SELECT COUNT(*) AS n FROM friendships").get().n,
      tables: db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%follows%' ORDER BY name").all().map((r) => r.name),
    }));`;
  const res = Bun.spawnSync([process.execPath, "-e", script], {
    env: { ...process.env, MOUSA_DATA_DIR: dataDir, MOUSA_MUSIC_DIR: join(dataDir, "music") },
  });
  if (res.exitCode !== 0) throw new Error(res.stderr.toString());
  return JSON.parse(res.stdout.toString().trim().split("\n").pop()!);
}

describe("social schema migration", () => {
  test("old friendships and playlist_follows rows survive, once, on every restart", () => {
    const root = mkdtempSync(join(tmpdir(), "mousa-social-migration-"));
    const dataDir = join(root, "data");
    mkdirSync(join(dataDir, "music"), { recursive: true });
    try {
      // a first start creates the current schema; then make it look like the previous release's
      start(dataDir);
      const old = new Database(join(dataDir, "mousa.db"));
      old.exec("DROP TABLE resource_follows");
      old.exec(`CREATE TABLE playlist_follows (
        user_id TEXT NOT NULL, playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL, PRIMARY KEY (user_id, playlist_id))`);
      old.exec("CREATE INDEX playlist_follows_playlist_idx ON playlist_follows(playlist_id)");
      old.exec("PRAGMA foreign_keys = OFF");
      old.exec("INSERT INTO playlist_follows VALUES ('alice', 7, 1111), ('bob', 7, 2222), ('alice', 9, 3333)");
      old.exec("INSERT INTO friendships (requester_id, addressee_id, status, created_at, updated_at) VALUES ('alice', 'bob', 'accepted', 1, 2)");
      old.close();

      const first = start(dataDir);
      expect(first.follows).toEqual([
        { user_id: "alice", resource_type: "playlist", resource_id: 7, created_at: 1111 },
        { user_id: "alice", resource_type: "playlist", resource_id: 9, created_at: 3333 },
        { user_id: "bob", resource_type: "playlist", resource_id: 7, created_at: 2222 },
      ]);
      expect(first.friendships).toBe(1);
      expect(first.tables).toEqual(["playlist_follows_legacy", "resource_follows"]); // the old table is kept as a backup

      // a follow removed after the migration must not come back on the next start
      const live = new Database(join(dataDir, "mousa.db"));
      live.exec("DELETE FROM resource_follows WHERE user_id = 'bob'");
      live.close();
      const second = start(dataDir);
      expect(second.follows).toHaveLength(2);
      expect(second.friendships).toBe(1);
      expect(start(dataDir)).toEqual(second);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
