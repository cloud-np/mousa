/** Playlist CRUD on top of the playlist_tracks join table. */
import { db, toTrack, tx, type ExportTrack, type TrackRow } from "./db.ts";
import { addToLibrary, getTrack, getTracksByIds, inLibraryOf } from "./library.ts";
import type { PersonRef, Playlist, SyncManifest, Visibility } from "./types.ts";

interface PlaylistRow {
  id: number;
  user_id: string | null;
  visibility: string;
  name: string;
  description: string | null;
  cover_url: string | null;
  source: string;
  source_url: string | null;
  created_at: number;
  updated_at: number;
}

interface PlaylistWithCounts extends PlaylistRow {
  trackCount: number | null;
  totalDurationMs: number | null;
}

function toPlaylist(row: PlaylistWithCounts): Playlist {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    coverUrl: row.cover_url,
    source: row.source,
    sourceUrl: row.source_url,
    trackCount: row.trackCount ?? 0,
    totalDurationMs: row.totalDurationMs ?? 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    visibility: toVisibility(row.visibility),
  };
}

export function toVisibility(raw: string | null | undefined): Visibility {
  return raw === "friends" || raw === "network" ? raw : "private";
}

/** A person for display (no email), or a placeholder once their account is gone. */
export function personRef(id: string): PersonRef {
  const row = db.query("SELECT id, name, image FROM user WHERE id = ?").get(id) as
    | { id: string; name: string | null; image: string | null }
    | null;
  // a base64 profile picture would bloat every list that names its owner
  const image = row?.image && !(row.image.startsWith("data:") && row.image.length > 20000) ? row.image : null;
  return { id, name: row?.name?.trim() || "Someone", image };
}

/**
 * Playlists matching `where` (an SQL condition on `p`), the way `viewerId` sees them: one that
 * belongs to somebody else is marked read-only and carries its owner.
 */
export function queryPlaylists(where: string, params: (string | number)[], viewerId: string, order = "p.created_at DESC"): Playlist[] {
  const rows = db.query(`${SELECT_WITH_COUNTS} WHERE ${where} ORDER BY ${order}`).all(...params) as PlaylistWithCounts[];
  const owners = new Map<string, PersonRef>();
  return rows.map((row) => {
    const playlist = toPlaylist(row);
    if (!row.user_id || row.user_id === viewerId) return playlist;
    if (!owners.has(row.user_id)) owners.set(row.user_id, personRef(row.user_id));
    return { ...playlist, readOnly: true, owner: owners.get(row.user_id) };
  });
}
const SELECT_WITH_COUNTS = `
  SELECT p.*,
         (SELECT COUNT(*) FROM playlist_tracks pt WHERE pt.playlist_id = p.id) AS trackCount,
         (SELECT COALESCE(SUM(t.duration_ms), 0) FROM playlist_tracks pt
            JOIN tracks t ON t.id = pt.track_id WHERE pt.playlist_id = p.id) AS totalDurationMs
    FROM playlists p`;

/** The account's own playlists, plus the shared ones it follows (read-only, with their owner). */
export function listPlaylists(userId: string): Playlist[] {
  return queryPlaylists(
    "(p.user_id = ? OR p.id IN (SELECT playlist_id FROM playlist_follows WHERE user_id = ?))",
    [userId, userId],
    userId,
  ).map((p) => (p.readOnly ? { ...p, following: true } : p));
}

/** Fetch a playlist only if this account owns it — the gate for every mutation below. */
export function getPlaylist(userId: string, id: number): Playlist | null {
  const row = db.query(`${SELECT_WITH_COUNTS} WHERE p.id = ? AND p.user_id = ?`).get(id, userId) as
    | PlaylistWithCounts
    | null;
  return row ? toPlaylist(row) : null;
}

/** When each entry of the playlist was added to it, in playlist order (the "Date added" sort). */
export function getPlaylistAddedAt(id: number): number[] {
  const rows = db
    .query(
      `SELECT pt.added_at FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id
        WHERE pt.playlist_id = ? ORDER BY pt.position ASC, pt.rowid ASC`,
    )
    .all(id) as { added_at: number }[];
  return rows.map((r) => r.added_at);
}

export function getPlaylistTracks(id: number): ExportTrack[] {
  const rows = db
    .query(
      `SELECT t.* FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id
        WHERE pt.playlist_id = ? ORDER BY pt.position ASC, pt.rowid ASC`,
    )
    .all(id) as import("./db.ts").TrackRow[];
  return rows.map((r) => {
    const t = getTrack(r.id);
    return t as ExportTrack;
  });
}

/** This account's playlist entries, joined to tracks the library knows (as getPlaylistTracks does). */
const OWN_ENTRIES = `
  FROM playlist_tracks pt
  JOIN playlists p ON p.id = pt.playlist_id
  JOIN tracks t ON t.id = pt.track_id
 WHERE (p.user_id = ? OR p.id IN (SELECT playlist_id FROM playlist_follows WHERE user_id = ?))`;

/**
 * Everything a device needs to keep this account's music offline, in a fixed number of
 * queries however many playlists and tracks there are: the playlists with their track ids in
 * playlist order, and each referenced track once (the same Track objects GET
 * /api/playlists/{id} returns, `missing` flag included). `includeLibrary` adds the account's
 * whole library — every track in it whose file is present — and its ids newest first.
 */
export function syncManifest(userId: string, includeLibrary = false): SyncManifest {
  const playlists = db
    .query(
      `SELECT id, name, updated_at FROM playlists
        WHERE user_id = ? OR id IN (SELECT playlist_id FROM playlist_follows WHERE user_id = ?)
        ORDER BY created_at DESC`,
    )
    .all(userId, userId) as { id: number; name: string; updated_at: number }[];
  const entries = db
    .query(`SELECT pt.playlist_id, pt.track_id ${OWN_ENTRIES} ORDER BY pt.playlist_id, pt.position ASC, pt.rowid ASC`)
    .all(userId, userId) as { playlist_id: number; track_id: number }[];
  const trackIds = new Map<number, number[]>(playlists.map((p) => [p.id, []]));
  for (const entry of entries) trackIds.get(entry.playlist_id)?.push(entry.track_id);

  const referenced = `SELECT pt.track_id ${OWN_ENTRIES}`;
  const rows = (
    includeLibrary
      ? db.query(`SELECT * FROM tracks t WHERE (t.missing = 0 AND ${inLibraryOf("t")}) OR t.id IN (${referenced}) ORDER BY t.id`).all(userId, userId, userId)
      : db.query(`SELECT * FROM tracks WHERE id IN (${referenced}) ORDER BY id`).all(userId, userId)
  ) as TrackRow[];

  const manifest: SyncManifest = {
    playlists: playlists.map((p) => ({ id: p.id, name: p.name, updatedAt: p.updated_at, trackIds: trackIds.get(p.id) ?? [] })),
    tracks: rows.map(toTrack),
  };
  if (includeLibrary) {
    // the library's own "newest first" (GET /api/tracks, sort=added)
    const library = db
      .query(`SELECT id FROM tracks t WHERE t.missing = 0 AND ${inLibraryOf("t")} ORDER BY t.added_at DESC, t.id DESC`)
      .all(userId) as { id: number }[];
    manifest.libraryTrackIds = library.map((t) => t.id);
  }
  return manifest;
}

export interface CreatePlaylistInput {
  name: string;
  description?: string | null;
  coverUrl?: string | null;
  source?: string;
  sourceUrl?: string | null;
  trackIds?: number[];
}

export function createPlaylist(userId: string, input: CreatePlaylistInput): Playlist {
  const now = Date.now();
  db.query(
    `INSERT INTO playlists (user_id, name, description, cover_url, source, source_url, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    userId,
    input.name.trim() || "New playlist",
    input.description ?? null,
    input.coverUrl ?? null,
    input.source ?? "user",
    input.sourceUrl ?? null,
    now,
    now,
  );
  const id = (db.query("SELECT last_insert_rowid() AS id").get() as { id: number }).id;
  if (input.trackIds?.length) addTracksToPlaylist(userId, id, input.trackIds);
  return getPlaylist(userId, id) as Playlist;
}

export function updatePlaylist(
  userId: string,
  id: number,
  patch: { name?: string; description?: string | null; coverUrl?: string | null },
): Playlist | null {
  const existing = getPlaylist(userId, id);
  if (!existing) return null;
  db.query("UPDATE playlists SET name = ?, description = ?, cover_url = ?, updated_at = ? WHERE id = ?").run(
    patch.name?.trim() || existing.name,
    patch.description === undefined ? existing.description : patch.description,
    patch.coverUrl === undefined ? existing.coverUrl : patch.coverUrl,
    Date.now(),
    id,
  );
  return getPlaylist(userId, id);
}

export function deletePlaylist(userId: string, id: number): boolean {
  const existing = getPlaylist(userId, id);
  if (!existing) return false;
  tx(() => {
    db.query("DELETE FROM playlist_tracks WHERE playlist_id = ?").run(id);
    db.query("DELETE FROM playlist_follows WHERE playlist_id = ?").run(id);
    db.query("DELETE FROM playlists WHERE id = ?").run(id);
  });
  return true;
}

/**
 * Add tracks, appending by default. Duplicates (already in the playlist, or repeated in
 * `trackIds`) and unknown ids are skipped.
 *
 * `position` is an index into the playlist as it is ordered right now: 0 inserts before
 * the first track, anything past the end appends. Only the tracks actually added shift
 * the rest along, so skipping a duplicate never leaves a hole.
 */
export function addTracksToPlaylist(
  userId: string,
  playlistId: number,
  trackIds: number[],
  position?: number | null,
): { added: number; skipped: number } {
  const existing = getPlaylist(userId, playlistId);
  if (!existing) return { added: 0, skipped: 0 };
  const now = Date.now();
  let added = 0;
  let skipped = 0;

  tx(() => {
    const fresh: number[] = [];
    const seen = new Set<number>();
    for (const trackId of trackIds) {
      if (!Number.isFinite(trackId) || seen.has(trackId)) {
        skipped++;
        continue;
      }
      seen.add(trackId);
      const dup = db
        .query("SELECT 1 AS x FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?")
        .get(playlistId, trackId);
      const track = dup ? null : db.query("SELECT id FROM tracks WHERE id = ?").get(trackId);
      if (!track) {
        skipped++;
        continue;
      }
      fresh.push(trackId);
    }
    if (fresh.length === 0) return;

    const insert = db.query(
      "INSERT INTO playlist_tracks (playlist_id, track_id, position, added_at) VALUES (?, ?, ?, ?)",
    );
    if (position === undefined || position === null) {
      const max = db
        .query("SELECT COALESCE(MAX(position), -1) AS m FROM playlist_tracks WHERE playlist_id = ?")
        .get(playlistId) as { m: number };
      fresh.forEach((trackId, i) => insert.run(playlistId, trackId, max.m + 1 + i, now));
    } else {
      // Rewrite the order densely: the stored values may have gaps from older versions,
      // so they cannot double as indexes.
      const current = db
        .query("SELECT track_id, position FROM playlist_tracks WHERE playlist_id = ? ORDER BY position ASC, rowid ASC")
        .all(playlistId) as { track_id: number; position: number }[];
      const at = Math.min(Math.max(0, Math.trunc(position)), current.length);
      const update = db.query("UPDATE playlist_tracks SET position = ? WHERE playlist_id = ? AND track_id = ?");
      current.forEach((row, index) => {
        const wanted = index < at ? index : index + fresh.length;
        if (row.position !== wanted) update.run(wanted, playlistId, row.track_id);
      });
      fresh.forEach((trackId, i) => insert.run(playlistId, trackId, at + i, now));
    }
    added = fresh.length;
    db.query("UPDATE playlists SET updated_at = ? WHERE id = ?").run(now, playlistId);
    // a song in one of your playlists is in your library
    addToLibrary(userId, fresh);
  });

  return { added, skipped };
}

export function removeTrackFromPlaylist(playlistId: number, trackId: number): boolean {
  const res = db.query("DELETE FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?").run(playlistId, trackId);
  if (res.changes > 0) {
    normalizePositions(playlistId);
    db.query("UPDATE playlists SET updated_at = ? WHERE id = ?").run(Date.now(), playlistId);
    return true;
  }
  return false;
}

/** Replace the playlist order with the given track ids. */
export function reorderPlaylist(userId: string, playlistId: number, trackIds: number[]): boolean {
  if (!getPlaylist(userId, playlistId)) return false;
  tx(() => {
    const now = Date.now();
    const seen = new Set<number>();
    let position = 0;
    for (const trackId of trackIds) {
      if (seen.has(trackId)) continue;
      seen.add(trackId);
      const res = db
        .query("UPDATE playlist_tracks SET position = ? WHERE playlist_id = ? AND track_id = ?")
        .run(position, playlistId, trackId);
      if (res.changes > 0) position++;
    }
    // anything not mentioned keeps a stable position after the listed ones
    const rest = db
      .query(
        `SELECT track_id FROM playlist_tracks WHERE playlist_id = ? AND track_id NOT IN (${trackIds.length ? trackIds.map(() => "?").join(",") : "NULL"})
          ORDER BY position`,
      )
      .all(playlistId, ...trackIds) as { track_id: number }[];
    for (const row of rest) {
      db.query("UPDATE playlist_tracks SET position = ? WHERE playlist_id = ? AND track_id = ?").run(
        position++,
        playlistId,
        row.track_id,
      );
    }
    db.query("UPDATE playlists SET updated_at = ? WHERE id = ?").run(now, playlistId);
  });
  return true;
}

function normalizePositions(playlistId: number): void {
  const rows = db
    .query("SELECT track_id FROM playlist_tracks WHERE playlist_id = ? ORDER BY position ASC, rowid ASC")
    .all(playlistId) as { track_id: number }[];
  rows.forEach((row, index) => {
    db.query("UPDATE playlist_tracks SET position = ? WHERE playlist_id = ? AND track_id = ?").run(
      index,
      playlistId,
      row.track_id,
    );
  });
}

export function findPlaylistBySource(userId: string, sourceUrl: string): Playlist | null {
  const row = db.query(`${SELECT_WITH_COUNTS} WHERE p.source_url = ? AND p.user_id = ?`).get(sourceUrl, userId) as
    | PlaylistWithCounts
    | null;
  return row ? toPlaylist(row) : null;
}

/**
 * Fallback identity for imports with no URL (pasted CSV/JSON): reuse the playlist the
 * user already has under that name instead of piling up duplicates on every import.
 */
export function findPlaylistByName(userId: string, name: string, source?: string): Playlist | null {
  const row = (
    source
      ? db
          .query(`${SELECT_WITH_COUNTS} WHERE p.name = ? AND p.source = ? AND p.user_id = ? ORDER BY p.id DESC LIMIT 1`)
          .get(name, source, userId)
      : db.query(`${SELECT_WITH_COUNTS} WHERE p.name = ? AND p.user_id = ? ORDER BY p.id DESC LIMIT 1`).get(name, userId)
  ) as PlaylistWithCounts | null;
  return row ? toPlaylist(row) : null;
}

export { getTracksByIds };
