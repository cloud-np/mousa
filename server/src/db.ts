/**
 * SQLite storage. Uses bun:sqlite so the server has zero npm dependencies.
 *
 * Note: bun:sqlite only binds null / number / string / bigint / Uint8Array —
 * JS booleans and undefined throw, so everything goes through bool()/nullish().
 */
import { Database } from "bun:sqlite";
import { DB_PATH } from "./config.ts";
import { log } from "./util.ts";

export const db = new Database(DB_PATH, { create: true, readwrite: true });

db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA synchronous = NORMAL;");
db.exec("PRAGMA foreign_keys = ON;");
db.exec("PRAGMA busy_timeout = 5000;");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tracks (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id       TEXT,
  title          TEXT NOT NULL,
  raw_title      TEXT,
  artist         TEXT NOT NULL DEFAULT '',
  album          TEXT,
  duration_ms    INTEGER NOT NULL DEFAULT 0,
  file_path      TEXT NOT NULL UNIQUE,
  file_name      TEXT NOT NULL,
  file_size      INTEGER NOT NULL DEFAULT 0,
  mime           TEXT NOT NULL DEFAULT 'audio/mp4',
  thumbnail_url  TEXT,
  cover_path     TEXT,
  channel        TEXT,
  source         TEXT NOT NULL DEFAULT 'youtube',
  added_at       INTEGER NOT NULL,
  play_count     INTEGER NOT NULL DEFAULT 0,
  last_played_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS tracks_video_id_unique ON tracks(video_id) WHERE video_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS tracks_artist_idx ON tracks(artist);
CREATE INDEX IF NOT EXISTS tracks_added_idx ON tracks(added_at DESC);

CREATE TABLE IF NOT EXISTS playlists (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  -- The owner: better-auth's user id, which is a 32-char string, so TEXT with no foreign
  -- key. Deliberately not a FK: better-auth owns the 'user' table and creates it at
  -- startup (after this schema runs), and per-user rows are cleaned up explicitly by us.
  user_id     TEXT,
  name        TEXT NOT NULL,
  description TEXT,
  cover_url   TEXT,
  source      TEXT NOT NULL DEFAULT 'user',
  source_url  TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS playlist_tracks (
  playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  track_id    INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  position    INTEGER NOT NULL,
  added_at    INTEGER NOT NULL,
  PRIMARY KEY (playlist_id, track_id)
);
CREATE INDEX IF NOT EXISTS playlist_tracks_pos_idx ON playlist_tracks(playlist_id, position);

CREATE TABLE IF NOT EXISTS downloads (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id      TEXT NOT NULL,
  title         TEXT NOT NULL DEFAULT '',
  artist        TEXT NOT NULL DEFAULT '',
  thumbnail_url TEXT,
  status        TEXT NOT NULL DEFAULT 'queued',
  progress      REAL NOT NULL DEFAULT 0,
  speed         TEXT,
  eta           TEXT,
  error         TEXT,
  track_id      INTEGER,
  playlist_id   INTEGER,
  position      INTEGER,
  user_id       TEXT,
  created_at    INTEGER NOT NULL,
  started_at    INTEGER,
  finished_at   INTEGER
);
CREATE INDEX IF NOT EXISTS downloads_status_idx ON downloads(status, id);
CREATE INDEX IF NOT EXISTS downloads_video_idx ON downloads(video_id);

CREATE TABLE IF NOT EXISTS play_history (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id   TEXT,
  track_id  INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  played_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS play_history_idx ON play_history(played_at DESC);

CREATE TABLE IF NOT EXISTS player_state (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  track_id      INTEGER,
  is_playing    INTEGER NOT NULL DEFAULT 0,
  position_ms   INTEGER NOT NULL DEFAULT 0,
  anchor_at     INTEGER NOT NULL DEFAULT 0,
  volume        REAL NOT NULL DEFAULT 0.8,
  muted         INTEGER NOT NULL DEFAULT 0,
  shuffle       INTEGER NOT NULL DEFAULT 0,
  repeat        TEXT NOT NULL DEFAULT 'off',
  context       TEXT,
  queue_json    TEXT NOT NULL DEFAULT '[]',
  queue_index   INTEGER NOT NULL DEFAULT 0,
  shuffle_json  TEXT NOT NULL DEFAULT '[]',
  session_id    TEXT NOT NULL,
  updated_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- ---------------------------------------------------------------- accounts
-- better-auth owns the 'user', 'session', 'account' and 'verification' tables (created
-- by its own migrations at startup). App data references its user id, which is a
-- 32-char string, so every user_id column here is TEXT.
--
-- 'device_tokens' is ours: a long-lived bearer credential for clients that cannot run a
-- browser sign-in flow (the Android Automotive app).
CREATE TABLE IF NOT EXISTS device_tokens (
  token        TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  label        TEXT,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS device_tokens_user_idx ON device_tokens(user_id);

-- Per-user stats, so "recently played" and play counts are personal.
CREATE TABLE IF NOT EXISTS user_track_plays (
  user_id        TEXT NOT NULL,
  track_id       INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  play_count     INTEGER NOT NULL DEFAULT 0,
  last_played_at INTEGER,
  PRIMARY KEY (user_id, track_id)
);

-- Per-user player state (queue, position, volume, shuffle, repeat).
CREATE TABLE IF NOT EXISTS player_states (
  user_id       TEXT PRIMARY KEY,
  track_id      INTEGER,
  is_playing    INTEGER NOT NULL DEFAULT 0,
  position_ms   INTEGER NOT NULL DEFAULT 0,
  anchor_at     INTEGER NOT NULL DEFAULT 0,
  volume        REAL NOT NULL DEFAULT 0.8,
  muted         INTEGER NOT NULL DEFAULT 0,
  shuffle       INTEGER NOT NULL DEFAULT 0,
  repeat        TEXT NOT NULL DEFAULT 'off',
  context       TEXT,
  queue_json    TEXT NOT NULL DEFAULT '[]',
  queue_index   INTEGER NOT NULL DEFAULT 0,
  shuffle_json  TEXT NOT NULL DEFAULT '[]',
  session_id    TEXT NOT NULL,
  updated_at    INTEGER NOT NULL
);
`;

db.exec(SCHEMA);

// ---------------------------------------------------------------- migrations

export const SCHEMA_VERSION = 2;

/**
 * Schema migrations, tracked with PRAGMA user_version.
 *
 * v1 -> v2: accounts arrive. Playlists, play history, play counts and player state become
 * per-user (better-auth's string user ids). The music library itself stays shared, since
 * the audio files belong to the machine.
 */
function migrate(): void {
  const current = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (current >= SCHEMA_VERSION) return;

  tx(() => {
    // These steps are all idempotent, and a database created before this migration is
    // still at user_version 0 while already holding the v1 tables — so they run
    // unconditionally rather than being gated on the recorded version.
    addColumnIfMissing("playlists", "user_id", "TEXT");
    addColumnIfMissing("play_history", "user_id", "TEXT");
    addColumnIfMissing("downloads", "user_id", "TEXT");
    // The old single-row player state is a transient playback position; per-user state
    // replaces it wholesale, so there is nothing worth migrating.
    db.exec("DROP TABLE IF EXISTS player_state");
    db.exec("DROP TABLE IF EXISTS users");
    db.exec("DROP TABLE IF EXISTS sessions");
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
  });
  log("db", `schema migrated to v${SCHEMA_VERSION} (user data now per-account)`);
}

/** SQLite has no "ADD COLUMN IF NOT EXISTS", so check first. */
function addColumnIfMissing(table: string, column: string, definition: string): void {
  const columns = db.query(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!columns.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

// ---------------------------------------------------------------- row types

export interface TrackRow {
  id: number;
  video_id: string | null;
  title: string;
  raw_title: string | null;
  artist: string;
  album: string | null;
  duration_ms: number;
  file_path: string;
  file_name: string;
  file_size: number;
  mime: string;
  thumbnail_url: string | null;
  cover_path: string | null;
  channel: string | null;
  source: string;
  added_at: number;
  play_count: number;
  last_played_at: number | null;
}

export interface ExportTrack {
  id: number;
  videoId: string | null;
  title: string;
  rawTitle: string | null;
  artist: string;
  album: string | null;
  durationMs: number;
  filePath: string;
  fileName: string;
  fileSize: number;
  mime: string;
  thumbnailUrl: string | null;
  artUrl: string | null;
  coverPath: string | null;
  channel: string | null;
  source: string;
  downloaded: true;
  addedAt: number;
  playCount: number;
  lastPlayedAt: number | null;
}

export function toTrack(row: TrackRow): ExportTrack {
  return {
    id: row.id,
    videoId: row.video_id,
    title: row.title,
    rawTitle: row.raw_title,
    artist: row.artist,
    album: row.album,
    durationMs: row.duration_ms,
    filePath: row.file_path,
    fileName: row.file_name,
    fileSize: row.file_size,
    mime: row.mime,
    thumbnailUrl: row.thumbnail_url,
    artUrl: row.cover_path ? `/api/tracks/${row.id}/cover` : null,
    coverPath: row.cover_path,
    channel: row.channel,
    source: row.source,
    downloaded: true,
    addedAt: row.added_at,
    playCount: row.play_count,
    lastPlayedAt: row.last_played_at,
  };
}

// ---------------------------------------------------------------- helpers

export function bool(v: boolean): number {
  return v ? 1 : 0;
}

export function nullish<T>(v: T | undefined | null): T | null {
  return v === undefined ? null : v;
}

let inTransaction = false;

/**
 * Run a function inside a transaction; rolls back on throw.
 *
 * Uses explicit BEGIN/COMMIT rather than bun:sqlite's `db.transaction()()` wrapper, whose
 * return type the bundled types describe as void. Re-entrant calls simply join the
 * outermost transaction (SQLite has no nested BEGIN).
 */
export function tx<T>(fn: () => T): T {
  if (inTransaction) return fn();
  inTransaction = true;
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* the transaction may already be gone */
    }
    throw err;
  } finally {
    inTransaction = false;
  }
}

export function getSetting(key: string): string | null {
  const row = db.query("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | null;
  return row?.value ?? null;
}

export function setSetting(key: string, value: string): void {
  db.query(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, value);
}

export function jsonSetting<T>(key: string, fallback: T): T {
  const raw = getSetting(key);
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

// Run the migration last: it calls tx(), which reads module-level `let` bindings that
// would still be in the temporal dead zone if this sat next to the schema.
migrate();
