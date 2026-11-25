/**
 * Friends and playlist sharing.
 *
 * Sign-up is closed, so everyone on a server is a known person in a small group. That shapes
 * the rules: any account can find any other by name; emails stay private (they are returned
 * only for friends, and a request by email works only with the exact address). Sharing is
 * opt-in per playlist: `private` (the default), `friends` or `network` (everyone here).
 *
 * Tracks are a shared global table and streaming is by track id, so a friend's playlist plays
 * directly; "save a copy" additionally puts the songs in the saver's own library.
 *
 * Following keeps someone's shared playlist in your own list, live and read-only. A follow row
 * exists only while the follower may still see the playlist: unfriending and narrowing the
 * visibility prune them (pruneFollows), so readers of the follows table need not re-check.
 */
import { addToLibrary } from "./library.ts";
import { db, toTrack, tx, type TrackRow } from "./db.ts";
import { createPlaylist, getPlaylistAddedAt, getPlaylistTracks, queryPlaylists } from "./playlists.ts";
import { socialCore } from "./social-core.ts";
import { PLAYLIST_RESOURCE } from "./social-config.ts";
import type { Playlist, Visibility } from "./types.ts";

export { isVisibility, VISIBILITIES } from "@cloud-np/social";

// The friendship rules, follows and visibility check are @cloud-np/social's; this file is the
// playlist side: which playlists a person may see, following, copying and the Discover shelf.
// Friend routes are served by the package's handler (api.ts mounts it).

interface PlaylistOwnerRow {
  id: number;
  user_id: string | null;
  visibility: string;
}

/** Can `viewer` see this playlist? The owner always can. */
export function canView(viewer: string, row: PlaylistOwnerRow): boolean {
  return socialCore.canView(viewer, row.user_id, row.visibility);
}

/** Delete every follow whose follower may no longer see the playlist (or follows their own). */
export function pruneFollows(): void {
  socialCore.pruneFollows();
}

/** Owner only: who may see this playlist. Narrowing it drops the followers who lose access. */
export function setVisibility(me: string, playlistId: number, visibility: Visibility): Playlist | null {
  const res = tx(() => {
    const changed = db
      .query("UPDATE playlists SET visibility = ? WHERE id = ? AND user_id = ?")
      .run(visibility, playlistId, me).changes;
    if (changed > 0) pruneFollows();
    return changed;
  });
  return res > 0 ? (queryPlaylists("p.id = ?", [playlistId], me)[0] ?? null) : null;
}

// ---------------------------------------------------------------- shared playlists

/** Playlists of others that `me` may see: friends' friends+network, everyone's network. */
const visibleToMe = socialCore.sql.visibleTo({ owner: "p.user_id", visibility: "p.visibility" });

function withFollowing(me: string, playlists: Playlist[]): Playlist[] {
  const followed = new Set(socialCore.followedIds(me, PLAYLIST_RESOURCE));
  return playlists.map((p) => (p.readOnly ? { ...p, following: followed.has(p.id) } : p));
}

/** Everything shared with me by others, most recently updated first. */
export function listShared(me: string): Playlist[] {
  return withFollowing(me, queryPlaylists(visibleToMe.sql, visibleToMe.params(me), me, "p.updated_at DESC"));
}

/** One person's playlists as `me` may see them (mine: all of them). */
export function listUserPlaylists(me: string, userId: string): Playlist[] {
  if (userId === me) return queryPlaylists("p.user_id = ?", [me], me);
  return withFollowing(me, queryPlaylists(`p.user_id = ? AND ${visibleToMe.sql}`, [userId, ...visibleToMe.params(me)], me, "p.updated_at DESC"));
}

/**
 * A playlist `me` may open: their own, one they follow, or one shared with them. Null when it
 * does not exist or is not visible — callers answer 404 either way, so a private playlist's
 * existence does not leak.
 */
export function getVisiblePlaylist(me: string, id: number): Playlist | null {
  const row = db.query("SELECT id, user_id, visibility FROM playlists WHERE id = ?").get(id) as PlaylistOwnerRow | null;
  if (!row || !canView(me, row)) return null;
  const playlist = queryPlaylists("p.id = ?", [id], me)[0];
  return playlist ? withFollowing(me, [playlist])[0] ?? null : null;
}

export function getVisiblePlaylistWithTracks(me: string, id: number) {
  const playlist = getVisiblePlaylist(me, id);
  if (!playlist) return null;
  return { playlist, tracks: getPlaylistTracks(id), addedAt: getPlaylistAddedAt(id) };
}

/** Follow a shared playlist; false when I may not see it or it is mine. Following twice is fine. */
export function follow(me: string, playlistId: number): boolean {
  return socialCore.follow(me, PLAYLIST_RESOURCE, playlistId);
}

export function unfollow(me: string, playlistId: number): boolean {
  return socialCore.unfollow(me, PLAYLIST_RESOURCE, playlistId);
}

/**
 * Save a shared playlist as my own: a new playlist of mine with the same songs (and the same
 * order), which also land in my library. Null when I may not see the original.
 */
export function copyPlaylist(me: string, playlistId: number, name?: string): Playlist | null {
  const original = getVisiblePlaylist(me, playlistId);
  if (!original) return null;
  const tracks = getPlaylistTracks(playlistId);
  const copy = tx(() => {
    const created = createPlaylist(me, {
      name: name?.trim() || original.name,
      description: original.description,
      // only a cover that stands on its own: an uploaded one lives behind the original's id
      coverUrl: original.coverUrl && /^https?:\/\//i.test(original.coverUrl) ? original.coverUrl : null,
      trackIds: tracks.map((t) => t.id),
    });
    addToLibrary(me, tracks.map((t) => t.id));
    return created;
  });
  return copy;
}

// ---------------------------------------------------------------- hooks

/**
 * Discover's "Shared with you" shelf: the most recently updated playlists shared with me
 * that have songs in them (the playlists layout's cards; each carries its owner).
 */
export function friendsPlaylists(me: string, limit = 12): Playlist[] {
  return listShared(me)
    .filter((p) => p.trackCount > 0)
    .slice(0, limit);
}

/** `friendsPlaylists` as Discover's playlist cards (a mosaic of up to four distinct covers each). */
export function friendsPlaylistCards(me: string, limit = 12): { playlist: Playlist; covers: { artUrl: string | null; thumbnailUrl: string | null }[] }[] {
  const rows = db.query(
    `SELECT t.* FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id
      WHERE pt.playlist_id = ? AND (t.cover_path IS NOT NULL OR t.thumbnail_url IS NOT NULL)
      ORDER BY pt.position LIMIT 16`,
  );
  return friendsPlaylists(me, limit).map((playlist) => {
    const seen = new Set<string>();
    const covers: { artUrl: string | null; thumbnailUrl: string | null }[] = [];
    for (const row of rows.all(playlist.id) as TrackRow[]) {
      const track = toTrack(row);
      const key = track.album ? `album:${track.album.toLowerCase()}` : (track.artUrl ?? track.thumbnailUrl ?? "");
      if (seen.has(key)) continue;
      seen.add(key);
      covers.push({ artUrl: track.artUrl, thumbnailUrl: track.thumbnailUrl });
      if (covers.length === 4) break;
    }
    return { playlist, covers };
  });
}

/**
 * Everything social about an account that is going away or being merged into another: its
 * friendships and follows. `hidePlaylists` (the default, for a deleted account) also makes the
 * playlists it leaves behind private; a merge keeps them, they now belong to the target.
 */
export function purgeUserSocial(userId: string, { hidePlaylists = true } = {}): void {
  tx(() => {
    socialCore.purgeUser(userId);
    if (hidePlaylists) {
      db.query("UPDATE playlists SET visibility = 'private' WHERE user_id = ?").run(userId);
      pruneFollows();
    }
  });
}
