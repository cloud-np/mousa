/**
 * Custom cover images for an account's own playlists.
 *
 * Stored like the Theme page's backgrounds (themes.ts): a file under DATA_DIR, named by the
 * playlist id, that the server only accepts when its first bytes say JPEG, PNG or WebP, and
 * only ever serves with that sniffed type. The web client scales a picture down and
 * re-encodes it before uploading (a few hundred KB); the cap here is a backstop.
 *
 * `playlists.cover_url` stays the one field every client reads: an upload points it at
 * `/api/playlists/:id/cover?v=<version>` (the version changes with each upload, so a cached
 * copy never outlives its picture). What it held before — an imported playlist's Spotify /
 * YouTube cover — is remembered in `playlist_covers.original_cover_url`, so "Reset cover"
 * brings the source's picture back instead of leaving the playlist bare.
 */
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./config.ts";
import { db, tx } from "./db.ts";
import { getPlaylist } from "./playlists.ts";
import { getVisiblePlaylist } from "./social.ts";
import { sniffImage } from "./themes.ts";
import type { Playlist } from "./types.ts";
import { fail } from "./util.ts";

export const MAX_COVER_BYTES = 5 * 1024 * 1024;

export const PLAYLIST_COVERS_DIR = join(DATA_DIR, "playlist-covers");
mkdirSync(PLAYLIST_COVERS_DIR, { recursive: true });

// Own table, created here: this feature owns it, and `IF NOT EXISTS` makes it idempotent.
db.exec(`
CREATE TABLE IF NOT EXISTS playlist_covers (
  playlist_id        INTEGER PRIMARY KEY,
  -- the picture the playlist had before the upload (null: it had none), for "Reset cover"
  original_cover_url TEXT,
  version            INTEGER NOT NULL
)`);

const COVER_PATH = /^\/api\/playlists\/\d+\/cover(\?|$)/;

/** Whether a `cover_url` is one of ours (an upload) rather than a source's picture. */
export function isUploadedCover(coverUrl: string | null): boolean {
  return !!coverUrl && COVER_PATH.test(coverUrl);
}

function filePath(playlistId: number): string {
  return join(PLAYLIST_COVERS_DIR, String(playlistId));
}

function setCoverUrl(playlistId: number, coverUrl: string | null): void {
  db.query("UPDATE playlists SET cover_url = ?, updated_at = ? WHERE id = ?").run(coverUrl, Date.now(), playlistId);
}

/** Store `bytes` as the playlist's cover. 404 for a playlist that is not the account's. */
export async function setPlaylistCover(userId: string, playlistId: number, bytes: Uint8Array): Promise<Playlist> {
  const playlist = getPlaylist(userId, playlistId);
  if (!playlist) fail(404, "not_found", "playlist not found");
  if (bytes.byteLength === 0) fail(400, "invalid_body", "no image in the request");
  if (bytes.byteLength > MAX_COVER_BYTES) fail(413, "too_large", `a cover can be at most ${MAX_COVER_BYTES / 1024 / 1024} MB`);
  if (!sniffImage(bytes)) fail(415, "unsupported_image", "a cover has to be a JPEG, PNG or WebP image");
  await Bun.write(filePath(playlistId), bytes);
  const version = Date.now();
  tx(() => {
    // only the first upload remembers the source's picture; later ones keep it
    db.query(
      `INSERT INTO playlist_covers (playlist_id, original_cover_url, version) VALUES (?, ?, ?)
       ON CONFLICT(playlist_id) DO UPDATE SET version = excluded.version`,
    ).run(playlistId, isUploadedCover(playlist.coverUrl) ? null : playlist.coverUrl, version);
    setCoverUrl(playlistId, `/api/playlists/${playlistId}/cover?v=${version}`);
  });
  return getPlaylist(userId, playlistId) as Playlist;
}

/** Back to the source's picture (or none). A playlist with no custom cover is returned as it is. */
export function resetPlaylistCover(userId: string, playlistId: number): Playlist {
  const playlist = getPlaylist(userId, playlistId);
  if (!playlist) fail(404, "not_found", "playlist not found");
  if (!isUploadedCover(playlist.coverUrl)) return playlist;
  const row = db.query("SELECT original_cover_url FROM playlist_covers WHERE playlist_id = ?").get(playlistId) as
    | { original_cover_url: string | null }
    | null;
  tx(() => {
    setCoverUrl(playlistId, row?.original_cover_url ?? null);
    db.query("DELETE FROM playlist_covers WHERE playlist_id = ?").run(playlistId);
  });
  rmSync(filePath(playlistId), { force: true });
  return getPlaylist(userId, playlistId) as Playlist;
}

/** A deleted playlist's picture goes with it. */
export function removePlaylistCover(playlistId: number): void {
  db.query("DELETE FROM playlist_covers WHERE playlist_id = ?").run(playlistId);
  rmSync(filePath(playlistId), { force: true });
}

/** The file of the account's own playlist cover; null for anyone else's, or none uploaded. */
export async function playlistCoverFile(userId: string, playlistId: number): Promise<{ path: string; mime: string } | null> {
  // the owner, or anyone the playlist is shared with (friends see a shared playlist's cover)
  if (!getPlaylist(userId, playlistId) && !getVisiblePlaylist(userId, playlistId)) return null;
  const path = filePath(playlistId);
  if (!existsSync(path)) return null;
  // never trust a stored type: what is served is what the bytes are
  const mime = sniffImage(new Uint8Array(await Bun.file(path).slice(0, 16).arrayBuffer()));
  return mime ? { path, mime } : null;
}
