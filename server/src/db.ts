/**
 * SQLite storage. Uses bun:sqlite so the server has zero npm dependencies.
 *
 * Note: bun:sqlite only binds null / number / string / bigint / Uint8Array —
 * JS booleans and undefined throw, so everything goes through bool()/nullish().
 */
import { Database } from "bun:sqlite";
import { DB_PATH, isReadOnlyPath } from "./config.ts";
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
  last_played_at INTEGER,
  -- added later; existing databases get them from migrateTracks()
  album_artist   TEXT,
  track_number   INTEGER,
  disc_number    INTEGER,
  file_mtime     INTEGER,
  -- 1 while the file is not on disk. The row is kept so playlists, history and queues
  -- survive an unmounted drive or a moved folder; the next scan that finds it clears it.
  missing        INTEGER NOT NULL DEFAULT 0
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
  finished_at   INTEGER,
  -- the clean Spotify-side title/artist/album to tag the file with; kept on the row so a
  -- queue that outlives a restart still tags it (existing databases: migrateDownloads())
  hint_title    TEXT,
  hint_artist   TEXT,
  hint_album    TEXT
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
-- one account's plays over a period (the Rewind page, the per-account trim in recordPlay)
CREATE INDEX IF NOT EXISTS play_history_user_idx ON play_history(user_id, played_at);

-- An artist's genres (genres.ts): MusicBrainz's tags folded into broad genres, as
-- {"metal":0.7,"rock":0.3}; '{}' when nothing is known. Keyed by the lower-cased name.
CREATE TABLE IF NOT EXISTS artist_genres (
  artist_key  TEXT PRIMARY KEY,
  genres_json TEXT NOT NULL,
  source      TEXT NOT NULL DEFAULT 'musicbrainz',
  fetched_at  INTEGER NOT NULL
);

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

-- Whose library a song is in: the accounts that downloaded it, imported it or put it in a
-- playlist of theirs. A downloaded song shows only to them; a song a scan found (source
-- 'local': Lidarr, files dropped in the music folder) shows to everyone whatever is here
-- (library.ts inLibraryOf).
CREATE TABLE IF NOT EXISTS library_tracks (
  user_id  TEXT NOT NULL,
  track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, track_id)
);
CREATE INDEX IF NOT EXISTS library_tracks_track_idx ON library_tracks(track_id);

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
  updated_at    INTEGER NOT NULL,
  -- the one device whose speaker plays (Spotify Connect style); existing databases get
  -- these from migratePlayer()
  active_device_id   TEXT,
  active_device_name TEXT,
  -- carry on with picked songs when the queue runs out (autoplay.ts)
  autoplay           INTEGER NOT NULL DEFAULT 1,
  -- the queue indices the user queued ("Add to queue", "Play next") that have not started yet,
  -- in the order they play: next, ahead of the rest of the list (player.ts keepQueuedNext)
  queued_json        TEXT NOT NULL DEFAULT '[]',
  -- the sleep timer: when the music pauses by itself, or that it does at the end of the song
  sleep_at           INTEGER,
  sleep_after_track  INTEGER NOT NULL DEFAULT 0
);

-- Every playlist a download should land in. One job per video, but two imports that
-- share a song both want it, so the targets live here rather than on the job row
-- (whose playlist_id/position columns are the legacy single target, still honoured).
-- Created with IF NOT EXISTS, so an existing database picks it up on the next boot.
CREATE TABLE IF NOT EXISTS download_targets (
  job_id      INTEGER NOT NULL REFERENCES downloads(id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL,
  playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  position    INTEGER,
  PRIMARY KEY (job_id, playlist_id)
);
CREATE INDEX IF NOT EXISTS download_targets_user_idx ON download_targets(user_id);
-- Every account that asked for a download (the job's own user_id is the first; one that asks
-- while it is queued joins here), so the finished song lands in each one's library.
CREATE TABLE IF NOT EXISTS download_requesters (
  job_id  INTEGER NOT NULL REFERENCES downloads(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  PRIMARY KEY (job_id, user_id)
);
CREATE INDEX IF NOT EXISTS download_requesters_user_idx ON download_requesters(user_id);

-- ---------------------------------------------------------------- whole-playlist imports
-- A persistent background job per imported list (imports.ts). The whole source list is
-- stored up front, one row per position, and matched a batch at a time; everything a job
-- knows lives here, so a restart picks it up where it stopped. playlist_id is not a
-- foreign key: a deleted playlist must not silently delete the job's history.
CREATE TABLE IF NOT EXISTS import_jobs (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id          TEXT NOT NULL,
  playlist_id      INTEGER NOT NULL,
  name             TEXT NOT NULL,
  source           TEXT NOT NULL,              -- spotify | liked | pasted
  via              TEXT NOT NULL,              -- api | embed | pasted
  source_url       TEXT,
  -- what "the same source" means for dedupe: the canonical link, 'liked', or a hash of pasted text
  source_key       TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'running',
  batch_size       INTEGER NOT NULL,
  truncated        INTEGER NOT NULL DEFAULT 0,
  truncated_reason TEXT,
  next_batch_at    INTEGER,
  waiting_reason   TEXT,
  -- current rate-limit backoff step in ms (0 = none); doubles per failed batch
  backoff_ms       INTEGER NOT NULL DEFAULT 0,
  error            TEXT,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  finished_at      INTEGER
);
CREATE INDEX IF NOT EXISTS import_jobs_user_idx ON import_jobs(user_id, id);
CREATE INDEX IF NOT EXISTS import_jobs_status_idx ON import_jobs(status, id);

CREATE TABLE IF NOT EXISTS import_job_tracks (
  job_id            INTEGER NOT NULL REFERENCES import_jobs(id) ON DELETE CASCADE,
  position          INTEGER NOT NULL,          -- 0-based source position = playlist order
  title             TEXT NOT NULL,
  artist            TEXT NOT NULL DEFAULT '',
  album             TEXT,
  duration_ms       INTEGER,
  status            TEXT NOT NULL DEFAULT 'pending',
  confidence        REAL NOT NULL DEFAULT 0,
  match_json        TEXT,
  alternatives_json TEXT,
  video_id          TEXT,                      -- the chosen match, for joins with downloads/tracks
  track_id          INTEGER,
  placed            INTEGER NOT NULL DEFAULT 0,
  attempts          INTEGER NOT NULL DEFAULT 0,  -- searches that errored for this track alone
  last_error        TEXT,
  PRIMARY KEY (job_id, position)
);
CREATE INDEX IF NOT EXISTS import_job_tracks_status_idx ON import_job_tracks(job_id, status, position);
CREATE INDEX IF NOT EXISTS import_job_tracks_unplaced_idx ON import_job_tracks(video_id) WHERE placed = 0;
-- "has another import settled this song already?" (imports.ts settledMatch)
CREATE INDEX IF NOT EXISTS import_job_tracks_song_idx ON import_job_tracks(title, artist);

-- ---------------------------------------------------------------- Connect Spotify
-- One Spotify account per mousa account (Authorization Code + PKCE). The tokens never
-- leave the server.
CREATE TABLE IF NOT EXISTS spotify_links (
  user_id         TEXT PRIMARY KEY,
  spotify_user_id TEXT NOT NULL,
  display_name    TEXT,
  access_token    TEXT NOT NULL,
  refresh_token   TEXT,
  expires_at      INTEGER NOT NULL,
  scope           TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

-- ---------------------------------------------------------------- the Theme page
-- One look per account: the colour scheme and how the background image shows, as JSON
-- (themes.ts checks every field before it is stored).
CREATE TABLE IF NOT EXISTS user_themes (
  user_id    TEXT PRIMARY KEY,
  theme_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Background images an account uploaded; each file is BACKGROUNDS_DIR/<id>.
CREATE TABLE IF NOT EXISTS theme_backgrounds (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  mime       TEXT NOT NULL,
  bytes      INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS theme_backgrounds_user_idx ON theme_backgrounds(user_id, created_at);

-- A sign-in to Spotify in progress: the PKCE verifier and the account it is for, keyed by
-- the OAuth state. Single use, and only valid for ten minutes.
CREATE TABLE IF NOT EXISTS spotify_auth_states (
  state         TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,
  verifier      TEXT NOT NULL,
  redirect_uri  TEXT NOT NULL,
  return_origin TEXT,
  created_at    INTEGER NOT NULL
);

-- ---- friends & sharing ----
-- A friend request and, once accepted, the friendship. One row per pair whatever the
-- direction (the unique index below), so "A asks B" and "B asks A" cannot both exist.
-- Declining or cancelling deletes the row. user ids are better-auth's (TEXT, no FK).
CREATE TABLE IF NOT EXISTS friendships (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  requester_id TEXT NOT NULL,
  addressee_id TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending',
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS friendships_pair_unique
  ON friendships(MIN(requester_id, addressee_id), MAX(requester_id, addressee_id));
CREATE INDEX IF NOT EXISTS friendships_addressee_idx ON friendships(addressee_id);

-- Someone else's shared playlist that an account keeps in its own list (live, read-only).
-- Rows are removed as soon as the follower loses access (social.ts pruneFollows).
CREATE TABLE IF NOT EXISTS playlist_follows (
  user_id     TEXT NOT NULL,
  playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, playlist_id)
);
CREATE INDEX IF NOT EXISTS playlist_follows_playlist_idx ON playlist_follows(playlist_id);

-- ---- song gifts ----
-- A song one account sent another (gifts.ts). Sealed until the recipient opens it
-- (opened_at); the reaction is one emoji. emojis is a JSON array of up to three; start_ms /
-- end_ms the part to play (null = from the start / to the end). Unfriending keeps the rows;
-- deleting the track takes them with it. user ids are better-auth's (TEXT, no FK).
CREATE TABLE IF NOT EXISTS gifts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  sender_id    TEXT NOT NULL,
  recipient_id TEXT NOT NULL,
  track_id     INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  theme        TEXT NOT NULL,
  emojis       TEXT NOT NULL DEFAULT '[]',
  note         TEXT NOT NULL DEFAULT '',
  start_ms     INTEGER,
  end_ms       INTEGER,
  created_at   INTEGER NOT NULL,
  opened_at    INTEGER,
  reaction     TEXT,
  reacted_at   INTEGER
);
CREATE INDEX IF NOT EXISTS gifts_recipient_idx ON gifts(recipient_id, created_at);
CREATE INDEX IF NOT EXISTS gifts_sender_idx ON gifts(sender_id, created_at);
CREATE INDEX IF NOT EXISTS gifts_track_idx ON gifts(track_id);
`;

db.exec(SCHEMA);

// ---------------------------------------------------------------- migrations

export const SCHEMA_VERSION = 3;

/**
 * Schema migrations, tracked with PRAGMA user_version.
 *
 * v1 -> v2: accounts arrive. Playlists, play history, play counts and player state become
 * per-user (better-auth's string user ids). The audio files stay one shared store.
 *
 * v2 -> v3: each account has a library of its own (library_tracks): every song goes to the
 * accounts that downloaded it (the job and the playlists it was for) and to the accounts
 * that have it in a playlist. Songs nobody added stay everyone's.
 */
function migrate(): void {
  const current = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (current >= SCHEMA_VERSION) return;

  tx(() => {
    if (current < 2) {
      // These steps are all idempotent, and a database created before this migration is
      // still at user_version 0 while already holding the v1 tables — so they run
      // whenever v2 is not recorded.
      addColumnIfMissing("playlists", "user_id", "TEXT");
      addColumnIfMissing("play_history", "user_id", "TEXT");
      addColumnIfMissing("downloads", "user_id", "TEXT");
      // The old single-row player state is a transient playback position; per-user state
      // replaces it wholesale, so there is nothing worth migrating.
      db.exec("DROP TABLE IF EXISTS player_state");
      db.exec("DROP TABLE IF EXISTS users");
      db.exec("DROP TABLE IF EXISTS sessions");
    }
    if (current < 3) {
      db.exec(`
        INSERT OR IGNORE INTO library_tracks (user_id, track_id, added_at)
          SELECT d.user_id, d.track_id, COALESCE(d.finished_at, d.created_at)
            FROM downloads d JOIN tracks t ON t.id = d.track_id
           WHERE d.user_id IS NOT NULL;
        INSERT OR IGNORE INTO library_tracks (user_id, track_id, added_at)
          SELECT dt.user_id, d.track_id, COALESCE(d.finished_at, d.created_at)
            FROM download_targets dt JOIN downloads d ON d.id = dt.job_id JOIN tracks t ON t.id = d.track_id;
        INSERT OR IGNORE INTO library_tracks (user_id, track_id, added_at)
          SELECT p.user_id, pt.track_id, pt.added_at
            FROM playlist_tracks pt JOIN playlists p ON p.id = pt.playlist_id JOIN tracks t ON t.id = pt.track_id
           WHERE p.user_id IS NOT NULL;
        INSERT OR IGNORE INTO download_requesters (job_id, user_id)
          SELECT id, user_id FROM downloads WHERE user_id IS NOT NULL AND status IN ('queued','running');
      `);
    }
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
  });
  log("db", `schema migrated to v${SCHEMA_VERSION} (one library per account)`);
}

/**
 * Library columns: album artist, track/disc numbers, file mtime (so a retagged file is
 * re-read) and the `missing` flag (a scan never deletes rows). Not gated on user_version:
 * every step checks PRAGMA table_info, so this is safe on each boot and on a database of
 * any age, and it never collides with a version bump made elsewhere.
 */
function migrateTracks(): void {
  addColumnIfMissing("tracks", "album_artist", "TEXT");
  addColumnIfMissing("tracks", "track_number", "INTEGER");
  addColumnIfMissing("tracks", "disc_number", "INTEGER");
  addColumnIfMissing("tracks", "file_mtime", "INTEGER");
  addColumnIfMissing("tracks", "missing", "INTEGER NOT NULL DEFAULT 0");
}

/** Tag hints for queued downloads (whole-playlist imports outlive restarts). Idempotent. */
function migrateDownloads(): void {
  addColumnIfMissing("downloads", "hint_title", "TEXT");
  addColumnIfMissing("downloads", "hint_artist", "TEXT");
  addColumnIfMissing("downloads", "hint_album", "TEXT");
}

/** The active device (which one device plays the audio), autoplay and the user's queued songs. Idempotent. */
function migratePlayer(): void {
  addColumnIfMissing("player_states", "active_device_id", "TEXT");
  addColumnIfMissing("player_states", "active_device_name", "TEXT");
  addColumnIfMissing("player_states", "autoplay", "INTEGER NOT NULL DEFAULT 1");
  addColumnIfMissing("player_states", "queued_json", "TEXT NOT NULL DEFAULT '[]'");
  addColumnIfMissing("player_states", "sleep_at", "INTEGER");
  addColumnIfMissing("player_states", "sleep_after_track", "INTEGER NOT NULL DEFAULT 0");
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
  album_artist: string | null;
  track_number: number | null;
  disc_number: number | null;
  /** ms since epoch, truncated; null for rows written before mtimes were tracked */
  file_mtime: number | null;
  missing: number;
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
  albumArtist: string | null;
  trackNumber: number | null;
  discNumber: number | null;
  /** Lives in a read-only library folder (MOUSA_LIBRARY_DIRS): never deleted from disk. */
  readOnly: boolean;
  /** The file is not on disk right now; the row stays so playlists keep it. */
  missing: boolean;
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
    albumArtist: row.album_artist ?? null,
    trackNumber: row.track_number ?? null,
    discNumber: row.disc_number ?? null,
    readOnly: isReadOnlyPath(row.file_path),
    missing: !!row.missing,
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
migrateTracks();
migrateDownloads();
migratePlayer();
// ---- friends & sharing ----
// who may see a playlist: 'private' (default, opt-in sharing), 'friends' or 'network' (everyone here)
addColumnIfMissing("playlists", "visibility", "TEXT NOT NULL DEFAULT 'private'");
