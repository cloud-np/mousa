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
 * visibility prune them (pruneFollows), so readers of `playlist_follows` need not re-check.
 */
import { addToLibrary } from "./library.ts";
import { db, toTrack, tx, type TrackRow } from "./db.ts";
import { createPlaylist, getPlaylistAddedAt, getPlaylistTracks, personRef, queryPlaylists, toVisibility } from "./playlists.ts";
import { fail } from "./util.ts";
import type { FriendsOverview, Person, Playlist, Relationship, Visibility } from "./types.ts";

export const VISIBILITIES: readonly Visibility[] = ["private", "friends", "network"];

export function isVisibility(v: unknown): v is Visibility {
  return typeof v === "string" && (VISIBILITIES as readonly string[]).includes(v);
}

// ---------------------------------------------------------------- people

interface FriendshipRow {
  id: number;
  requester_id: string;
  addressee_id: string;
  status: string;
  created_at: number;
  updated_at: number;
}

function pairOf(a: string, b: string): FriendshipRow | null {
  return db
    .query(
      `SELECT * FROM friendships
        WHERE (requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?)`,
    )
    .get(a, b, b, a) as FriendshipRow | null;
}

export function areFriends(a: string, b: string): boolean {
  return pairOf(a, b)?.status === "accepted";
}

function relationshipOf(me: string, row: FriendshipRow | null): { relationship: Relationship; requestId: number | null } {
  if (!row) return { relationship: "none", requestId: null };
  if (row.status === "accepted") return { relationship: "friend", requestId: row.id };
  return { relationship: row.requester_id === me ? "outgoing" : "incoming", requestId: row.id };
}

/** Real accounts only: guests (anonymous sessions) are nobody to befriend. */
const REAL_USER = "COALESCE(u.isAnonymous, 0) = 0";

/**
 * The other accounts on this server, with how each relates to `me`. `q` filters by name, or
 * finds the one account with exactly that email (the address itself is never returned).
 */
export function listPeople(me: string, q = ""): Person[] {
  const term = q.trim();
  const rows = (
    term
      ? db
          .query(
            `SELECT u.id FROM user u
              WHERE u.id <> ? AND ${REAL_USER}
                AND (u.name LIKE ? ESCAPE '\\' OR u.email = ? COLLATE NOCASE)
              ORDER BY u.name COLLATE NOCASE LIMIT 200`,
          )
          .all(me, `%${term.replace(/[\\%_]/g, "\\$&")}%`, term)
      : db
          .query(`SELECT u.id FROM user u WHERE u.id <> ? AND ${REAL_USER} ORDER BY u.name COLLATE NOCASE LIMIT 200`)
          .all(me)
  ) as { id: string }[];
  return rows.map(({ id }) => ({ ...personRef(id), ...relationshipOf(me, pairOf(me, id)) }));
}

function userIdByEmail(email: string): string | null {
  const row = db
    .query(`SELECT u.id FROM user u WHERE u.email = ? COLLATE NOCASE AND ${REAL_USER}`)
    .get(email.trim()) as { id: string } | null;
  return row?.id ?? null;
}

function realUserExists(id: string): boolean {
  return !!db.query(`SELECT 1 AS x FROM user u WHERE u.id = ? AND ${REAL_USER}`).get(id);
}

// ---------------------------------------------------------------- friends

export function listFriends(me: string): FriendsOverview {
  const rows = db
    .query(
      `SELECT * FROM friendships WHERE requester_id = ? OR addressee_id = ? ORDER BY updated_at DESC`,
    )
    .all(me, me) as FriendshipRow[];
  const out: FriendsOverview = { friends: [], incoming: [], outgoing: [] };
  for (const row of rows) {
    const other = row.requester_id === me ? row.addressee_id : row.requester_id;
    if (!realUserExists(other)) continue; // their account is gone
    const person: Person = { ...personRef(other), ...relationshipOf(me, row) };
    if (row.status === "accepted") {
      const email = db.query("SELECT email FROM user WHERE id = ?").get(other) as { email: string | null } | null;
      out.friends.push({ ...person, email: email?.email ?? null, since: row.updated_at });
    } else if (row.requester_id === me) out.outgoing.push({ ...person, createdAt: row.created_at });
    else out.incoming.push({ ...person, createdAt: row.created_at });
  }
  out.friends.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

/**
 * Ask someone to be friends, by account id or exact email. If they had already asked me, the
 * two requests meet and the friendship is made. Throws an HttpError for self-requests (400),
 * unknown people (404) and a request or friendship that already exists (409).
 */
export function requestFriend(me: string, target: { userId?: string; email?: string }): { status: "pending" | "accepted"; person: Person } {
  const otherId = target.userId?.trim() || (target.email?.trim() ? userIdByEmail(target.email) : null);
  if (!otherId || (target.userId && !realUserExists(otherId))) fail(404, "not_found", "no account matches that person");
  if (otherId === me) fail(400, "invalid_field", "you cannot add yourself as a friend");
  if (!realUserExists(otherId)) fail(404, "not_found", "no account matches that person");

  const existing = pairOf(me, otherId);
  const now = Date.now();
  if (existing?.status === "accepted") fail(409, "already_friends", "you are already friends");
  if (existing && existing.requester_id === me) fail(409, "already_requested", "you already sent that request");
  if (existing) {
    // they asked me first: asking back means yes
    db.query("UPDATE friendships SET status = 'accepted', updated_at = ? WHERE id = ?").run(now, existing.id);
    return { status: "accepted", person: { ...personRef(otherId), relationship: "friend", requestId: existing.id } };
  }
  const id = (
    db
      .query("INSERT INTO friendships (requester_id, addressee_id, status, created_at, updated_at) VALUES (?, ?, 'pending', ?, ?) RETURNING id")
      .get(me, otherId, now, now) as { id: number }
  ).id;
  return { status: "pending", person: { ...personRef(otherId), relationship: "outgoing", requestId: id } };
}

/** The two accounts a friendship row (pending or not) joins, or null for no such row. */
export function requestParties(requestId: number): [string, string] | null {
  const row = db.query("SELECT requester_id, addressee_id FROM friendships WHERE id = ?").get(requestId) as
    | { requester_id: string; addressee_id: string }
    | null;
  return row ? [row.requester_id, row.addressee_id] : null;
}

/** Accept a request addressed to me. False when there is no such pending request. */
export function acceptRequest(me: string, requestId: number): boolean {
  const res = db
    .query("UPDATE friendships SET status = 'accepted', updated_at = ? WHERE id = ? AND addressee_id = ? AND status = 'pending'")
    .run(Date.now(), requestId, me);
  return res.changes > 0;
}

/** Decline a request addressed to me, or cancel one I sent: the row goes, so either can ask again. */
export function dropRequest(me: string, requestId: number): boolean {
  const res = db
    .query("DELETE FROM friendships WHERE id = ? AND status = 'pending' AND (addressee_id = ? OR requester_id = ?)")
    .run(requestId, me, me);
  return res.changes > 0;
}

/** End a friendship; follows of each other's friends-only playlists end with it. */
export function unfriend(me: string, otherId: string): boolean {
  const row = pairOf(me, otherId);
  if (!row || row.status !== "accepted") return false;
  tx(() => {
    db.query("DELETE FROM friendships WHERE id = ?").run(row.id);
    pruneFollows();
  });
  return true;
}

// ---------------------------------------------------------------- visibility

interface PlaylistOwnerRow {
  id: number;
  user_id: string | null;
  visibility: string;
}

/** Can `viewer` see this playlist? The owner always can. */
export function canView(viewer: string, row: PlaylistOwnerRow): boolean {
  if (row.user_id === viewer) return true;
  const visibility = toVisibility(row.visibility);
  if (visibility === "network") return !!row.user_id;
  if (visibility === "friends") return !!row.user_id && areFriends(viewer, row.user_id);
  return false;
}

/** Delete every follow whose follower may no longer see the playlist (or follows their own). */
export function pruneFollows(): void {
  db.query(
    `DELETE FROM playlist_follows WHERE rowid IN (
       SELECT f.rowid FROM playlist_follows f
         LEFT JOIN playlists p ON p.id = f.playlist_id
        WHERE p.id IS NULL OR p.user_id IS NULL OR p.user_id = f.user_id OR p.visibility = 'private'
           OR (p.visibility = 'friends' AND NOT EXISTS (
                 SELECT 1 FROM friendships fr
                  WHERE fr.status = 'accepted'
                    AND ((fr.requester_id = f.user_id AND fr.addressee_id = p.user_id)
                      OR (fr.requester_id = p.user_id AND fr.addressee_id = f.user_id))))
     )`,
  ).run();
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
const VISIBLE_TO_ME = `(p.user_id IS NOT NULL AND p.user_id <> ? AND (p.visibility = 'network' OR (p.visibility = 'friends' AND EXISTS (
    SELECT 1 FROM friendships fr WHERE fr.status = 'accepted'
      AND ((fr.requester_id = ? AND fr.addressee_id = p.user_id) OR (fr.requester_id = p.user_id AND fr.addressee_id = ?))))))`;

function withFollowing(me: string, playlists: Playlist[]): Playlist[] {
  const followed = new Set(
    (db.query("SELECT playlist_id FROM playlist_follows WHERE user_id = ?").all(me) as { playlist_id: number }[]).map((r) => r.playlist_id),
  );
  return playlists.map((p) => (p.readOnly ? { ...p, following: followed.has(p.id) } : p));
}

/** Everything shared with me by others, most recently updated first. */
export function listShared(me: string): Playlist[] {
  return withFollowing(me, queryPlaylists(VISIBLE_TO_ME, [me, me, me], me, "p.updated_at DESC"));
}

/** One person's playlists as `me` may see them (mine: all of them). */
export function listUserPlaylists(me: string, userId: string): Playlist[] {
  if (userId === me) return queryPlaylists("p.user_id = ?", [me], me);
  return withFollowing(me, queryPlaylists(`p.user_id = ? AND ${VISIBLE_TO_ME}`, [userId, me, me, me], me, "p.updated_at DESC"));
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
  const playlist = getVisiblePlaylist(me, playlistId);
  if (!playlist || !playlist.readOnly) return false;
  db.query("INSERT OR IGNORE INTO playlist_follows (user_id, playlist_id, created_at) VALUES (?, ?, ?)").run(
    me,
    playlistId,
    Date.now(),
  );
  return true;
}

export function unfollow(me: string, playlistId: number): boolean {
  return db.query("DELETE FROM playlist_follows WHERE user_id = ? AND playlist_id = ?").run(me, playlistId).changes > 0;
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
    db.query("DELETE FROM friendships WHERE requester_id = ? OR addressee_id = ?").run(userId, userId);
    db.query("DELETE FROM playlist_follows WHERE user_id = ?").run(userId);
    if (hidePlaylists) db.query("UPDATE playlists SET visibility = 'private' WHERE user_id = ?").run(userId);
    pruneFollows();
  });
}
