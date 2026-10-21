/**
 * Connect Spotify: a mousa account signs in to its own Spotify account (Authorization
 * Code + PKCE), so an import can read what Spotify only shows that person.
 *
 * Why it exists: since Spotify's February 2026 Web API changes, a development-mode app
 * gets the track list of a playlist only when the signed-in user owns or collaborates on
 * it (anything else comes back as metadata without items), and the public embed page
 * stops at 100 tracks. So the whole of a long playlist needs the owner's own token.
 * Liked Songs, which Spotify never publishes, needs it too.
 *
 * - The PKCE verifier and the OAuth state live server-side (spotify_auth_states), bound
 *   to the mousa account, single use, ten minutes. The callback needs no session or
 *   MOUSA_TOKEN: the state is its credential.
 * - Tokens are stored per account (spotify_links) and never leave the server, nor reach
 *   the log. An expiring access token is refreshed (a rotated refresh token is kept), a
 *   401 refreshes once and retries, and a refused refresh means access was revoked: the
 *   link is dropped, so the account reads as disconnected and asks to reconnect.
 * - Development-mode apps allow at most 5 users, each added under the app's User
 *   Management; Spotify answers 403 for anyone else, which the callback reports as
 *   `not_allowlisted`.
 */
import { PUBLIC_URL, SPOTIFY_CLIENT_ID } from "./config.ts";
import { db } from "./db.ts";
import {
  canonicalUrl,
  embedTruncatedReason,
  parsePlaylistItemsPage,
  readAlbum,
  readAllPages,
  readPlaylistItems,
  readSpotifyRef,
  resolveSpotifyPlaylist,
  spotifyApiFetch,
  SpotifyInputError,
  viaEmbed,
  type ResolvedSpotifyPlaylist,
  type SpotifyGet,
  type SpotifyRef,
} from "./spotify.ts";
import { log } from "./util.ts";

const ACCOUNTS = "https://accounts.spotify.com";
const API = "https://api.spotify.com/v1";

export const SPOTIFY_SCOPES = ["playlist-read-private", "playlist-read-collaborative", "user-library-read"];
/** How long a started sign-in may take before its state is refused. */
export const STATE_TTL_MS = 10 * 60_000;
/** Refresh this long before the access token actually expires. */
const EXPIRY_MARGIN_MS = 60_000;

/** Liked Songs has no playlist link of its own; this is the page Spotify shows it on. */
export const LIKED_SONGS_URL = "https://open.spotify.com/collection/tracks";

/** The link is gone or was revoked: the person has to connect Spotify (again). */
export class SpotifyReconnectError extends Error {}

/** Spotify answered, but not with what we asked for. */
export class SpotifyApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function spotifyConnectConfigured(): boolean {
  return !!SPOTIFY_CLIENT_ID;
}

/**
 * The callback address to register in the Spotify dashboard: MOUSA_PUBLIC_URL when set,
 * else the origin the request came in on. Spotify accepts plain http only for loopback
 * IPs and refuses `localhost`, so a localhost origin becomes 127.0.0.1.
 */
export function spotifyRedirectUri(origin: string): string {
  const base = (PUBLIC_URL || origin).replace(/\/+$/, "");
  return `${base.replace(/^http:\/\/localhost(?=[:/]|$)/i, "http://127.0.0.1")}/api/spotify/callback`;
}

/**
 * The origin the browser is on, as far as this server can tell: the Host it asked for, or
 * what a TLS proxy in front (tailscale serve) says it asked for.
 */
export function browserOrigin(req: Request): string {
  const url = new URL(req.url);
  const first = (name: string) => req.headers.get(name)?.split(",")[0]?.trim() || null;
  const host = first("x-forwarded-host") ?? req.headers.get("host") ?? url.host;
  const proto = (first("x-forwarded-proto") ?? url.protocol.replace(/:$/, "")).toLowerCase();
  try {
    return new URL(`${proto === "https" ? "https" : "http"}://${host}`).origin;
  } catch {
    return url.origin;
  }
}

function randomToken(bytes: number): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");
}

/** RFC 7636 S256: base64url(sha256(verifier)), unpadded. */
export function pkceChallenge(verifier: string): string {
  return new Bun.CryptoHasher("sha256").update(verifier).digest("base64url");
}

// ---------------------------------------------------------------- sign-in

/**
 * Start a sign-in for `userId`: remember the verifier under a fresh state and return the
 * Spotify authorize URL to send the browser to. `origin` is where the browser is, so the
 * callback can send it back there (a 127.0.0.1 callback would otherwise strand a
 * localhost session).
 */
export function beginSpotifyConnect(userId: string, origin: string): string {
  const now = Date.now();
  db.query("DELETE FROM spotify_auth_states WHERE created_at < ?").run(now - STATE_TTL_MS);
  const state = randomToken(24);
  // 64 random bytes = 86 characters, inside RFC 7636's 43..128
  const verifier = randomToken(64);
  const redirectUri = spotifyRedirectUri(origin);
  db.query(
    "INSERT INTO spotify_auth_states (state, user_id, verifier, redirect_uri, return_origin, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(state, userId, verifier, redirectUri, origin, now);
  const params = new URLSearchParams({
    response_type: "code",
    client_id: SPOTIFY_CLIENT_ID,
    scope: SPOTIFY_SCOPES.join(" "),
    redirect_uri: redirectUri,
    state,
    code_challenge_method: "S256",
    code_challenge: pkceChallenge(verifier),
  });
  return `${ACCOUNTS}/authorize?${params}`;
}

export type CallbackError = "denied" | "not_allowlisted" | "state_mismatch" | "exchange_failed";

export interface CallbackOutcome {
  error: CallbackError | null;
  /** The origin the sign-in started from, to send the browser back to. */
  returnOrigin: string | null;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
}

async function tokenRequest(body: Record<string, string>): Promise<Response> {
  return fetch(`${ACCOUNTS}/api/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    // PKCE: the client id goes in the body and no secret is needed
    body: new URLSearchParams({ ...body, client_id: SPOTIFY_CLIENT_ID }),
    signal: AbortSignal.timeout(15_000),
  });
}

/** Spotify's own error code from a failed token call, for the log. Never the body itself. */
async function tokenErrorCode(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { error?: unknown };
    return typeof data.error === "string" ? data.error : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Finish a sign-in from the callback's query string: check the state, exchange the code,
 * find out who signed in, and store the link. Never throws.
 */
export async function finishSpotifyConnect(params: URLSearchParams): Promise<CallbackOutcome> {
  const state = params.get("state") ?? "";
  const row = state
    ? (db.query("SELECT * FROM spotify_auth_states WHERE state = ?").get(state) as {
        user_id: string;
        verifier: string;
        redirect_uri: string;
        return_origin: string | null;
        created_at: number;
      } | null)
    : null;
  // single use, whatever happens next
  if (row) db.query("DELETE FROM spotify_auth_states WHERE state = ?").run(state);
  const returnOrigin = row?.return_origin ?? null;
  if (!row || Date.now() - row.created_at > STATE_TTL_MS) return { error: "state_mismatch", returnOrigin };

  const denied = params.get("error");
  if (denied) {
    log("spotify", `sign-in not completed: ${denied.slice(0, 60)}`);
    return { error: denied === "access_denied" ? "denied" : "exchange_failed", returnOrigin };
  }
  const code = params.get("code");
  if (!code) return { error: "exchange_failed", returnOrigin };

  try {
    const res = await tokenRequest({
      grant_type: "authorization_code",
      code,
      redirect_uri: row.redirect_uri,
      code_verifier: row.verifier,
    });
    if (res.status === 403) return { error: "not_allowlisted", returnOrigin };
    if (!res.ok) {
      log("spotify", `code exchange failed: HTTP ${res.status} (${await tokenErrorCode(res)})`);
      return { error: "exchange_failed", returnOrigin };
    }
    const tokens = (await res.json()) as TokenResponse;
    if (!tokens.access_token) return { error: "exchange_failed", returnOrigin };

    // A development-mode app answers 403 for anyone not added under User Management.
    const me = await spotifyApiFetch(`${API}/me`, tokens.access_token);
    if (me.status === 403) {
      log("spotify", "sign-in refused: that Spotify account is not added under the app's User Management");
      return { error: "not_allowlisted", returnOrigin };
    }
    if (!me.ok) {
      log("spotify", `profile lookup failed: HTTP ${me.status}`);
      return { error: "exchange_failed", returnOrigin };
    }
    const profile = (await me.json()) as { id?: string; display_name?: string | null };
    if (!profile.id) return { error: "exchange_failed", returnOrigin };

    const now = Date.now();
    db.query(
      `INSERT INTO spotify_links (user_id, spotify_user_id, display_name, access_token, refresh_token, expires_at, scope, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         spotify_user_id = excluded.spotify_user_id, display_name = excluded.display_name,
         access_token = excluded.access_token, refresh_token = excluded.refresh_token,
         expires_at = excluded.expires_at, scope = excluded.scope, updated_at = excluded.updated_at`,
    ).run(
      row.user_id,
      profile.id,
      profile.display_name ?? profile.id,
      tokens.access_token,
      tokens.refresh_token ?? null,
      now + (tokens.expires_in ?? 3600) * 1000,
      tokens.scope ?? SPOTIFY_SCOPES.join(" "),
      now,
      now,
    );
    log("spotify", `connected Spotify account ${profile.display_name ?? profile.id}`);
    return { error: null, returnOrigin };
  } catch (err) {
    log("spotify", `sign-in failed: ${(err as Error).message}`);
    return { error: "exchange_failed", returnOrigin };
  }
}

// ---------------------------------------------------------------- the link

interface LinkRow {
  user_id: string;
  spotify_user_id: string;
  display_name: string | null;
  access_token: string;
  refresh_token: string | null;
  expires_at: number;
  scope: string | null;
}

function getLink(userId: string): LinkRow | null {
  return db.query("SELECT * FROM spotify_links WHERE user_id = ?").get(userId) as LinkRow | null;
}

export function isSpotifyConnected(userId: string): boolean {
  return !!db.query("SELECT 1 AS x FROM spotify_links WHERE user_id = ?").get(userId);
}

export function disconnectSpotify(userId: string): void {
  db.query("DELETE FROM spotify_links WHERE user_id = ?").run(userId);
}

/** What GET /api/spotify/status reports. Nothing secret. */
export function spotifyStatus(userId: string | null, origin: string) {
  const link = userId ? getLink(userId) : null;
  return {
    configured: spotifyConnectConfigured(),
    connected: !!link,
    displayName: link?.display_name ?? null,
    spotifyUserId: link?.spotify_user_id ?? null,
    redirectUri: spotifyRedirectUri(origin),
    scopes: SPOTIFY_SCOPES,
  };
}

const REVOKED = "Spotify access was revoked or has expired — reconnect Spotify";

/** One refresh per account at a time: a rotated refresh token is single use. */
const refreshing = new Map<string, Promise<LinkRow>>();

function refresh(link: LinkRow): Promise<LinkRow> {
  const pending = refreshing.get(link.user_id);
  if (pending) return pending;
  const work = (async () => {
    if (!link.refresh_token) {
      disconnectSpotify(link.user_id);
      throw new SpotifyReconnectError(REVOKED);
    }
    const res = await tokenRequest({ grant_type: "refresh_token", refresh_token: link.refresh_token });
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      // invalid_grant: the user removed the app's access, or the token is gone
      log("spotify", `token refresh refused (HTTP ${res.status}, ${await tokenErrorCode(res)}); marking the account disconnected`);
      disconnectSpotify(link.user_id);
      throw new SpotifyReconnectError(REVOKED);
    }
    if (!res.ok) throw new SpotifyApiError(res.status, `Spotify token refresh failed (HTTP ${res.status})`);
    const tokens = (await res.json()) as TokenResponse;
    if (!tokens.access_token) throw new SpotifyApiError(502, "Spotify token refresh returned no token");
    const now = Date.now();
    const next: LinkRow = {
      ...link,
      access_token: tokens.access_token,
      // Spotify may rotate the refresh token; the old one stops working when it does
      refresh_token: tokens.refresh_token ?? link.refresh_token,
      expires_at: now + (tokens.expires_in ?? 3600) * 1000,
      scope: tokens.scope ?? link.scope,
    };
    db.query(
      "UPDATE spotify_links SET access_token = ?, refresh_token = ?, expires_at = ?, scope = ?, updated_at = ? WHERE user_id = ?",
    ).run(next.access_token, next.refresh_token, next.expires_at, next.scope, now, link.user_id);
    return next;
  })().finally(() => refreshing.delete(link.user_id));
  refreshing.set(link.user_id, work);
  return work;
}

/**
 * GETs against the Web API as this account. Refreshes a token about to expire; on a 401
 * refreshes once and retries; a second 401 means access was revoked. Throws
 * SpotifyReconnectError when there is no usable link; other answers are returned as they are.
 */
export function spotifyUserGet(userId: string): SpotifyGet {
  return async (url) => {
    let link = getLink(userId);
    if (!link) throw new SpotifyReconnectError("connect Spotify first");
    if (link.expires_at - EXPIRY_MARGIN_MS <= Date.now()) link = await refresh(link);
    let res = await spotifyApiFetch(url, link.access_token);
    if (res.status !== 401) return res;
    link = await refresh(link);
    res = await spotifyApiFetch(url, link.access_token);
    if (res.status === 401) {
      disconnectSpotify(userId);
      throw new SpotifyReconnectError(REVOKED);
    }
    return res;
  };
}

function apiError(res: Response, what: string): SpotifyApiError {
  return new SpotifyApiError(
    res.status,
    res.status === 403
      ? `Spotify refused to ${what} (403) — is this Spotify account added under the app's User Management?`
      : `Spotify could not ${what} (HTTP ${res.status})`,
  );
}

// ---------------------------------------------------------------- reading as the user

interface ApiPlaylist {
  id?: string;
  name?: string;
  description?: string | null;
  collaborative?: boolean;
  owner?: { id?: string; display_name?: string | null };
  images?: { url?: string }[] | null;
  external_urls?: { spotify?: string };
  /** `items` since February 2026, `tracks` before; both carry `total` */
  items?: { total?: number } | unknown[];
  tracks?: { total?: number };
}

function playlistTotal(p: ApiPlaylist): number | null {
  const items = p.items as { total?: unknown } | undefined;
  if (items && !Array.isArray(items) && typeof items.total === "number") return items.total;
  return typeof p.tracks?.total === "number" ? p.tracks.total : null;
}

/**
 * A playlist as the connected account sees it. One it owns or collaborates on is read
 * through `/items` page by page; any other falls back to the embed (first 100), with a
 * reason that says how to get the rest.
 */
async function readPlaylistAsUser(userId: string, ref: SpotifyRef): Promise<ResolvedSpotifyPlaylist> {
  const get = spotifyUserGet(userId);
  const me = getLink(userId);
  const meta = await get(`${API}/playlists/${ref.id}`);
  if (meta.status === 404) {
    throw new SpotifyInputError("Spotify has no playlist behind that link (or it is private to someone else)");
  }
  if (!meta.ok) throw apiError(meta, "read that playlist");
  const info = (await meta.json()) as ApiPlaylist;
  const owned = !!me && info.owner?.id === me.spotify_user_id;
  const collaborative = !!info.collaborative;
  const total = playlistTotal(info);
  const base = {
    name: info.name ?? "Spotify playlist",
    description: info.description || null,
    coverUrl: info.images?.[0]?.url ?? null,
    sourceUrl: canonicalUrl(ref),
    source: "spotify",
  };

  let reason = embedTruncatedReason("not-owned", total);
  if (owned || collaborative) {
    const items = await readPlaylistItems(get, ref.id);
    if (!items.absent && (items.tracks.length > 0 || total === 0)) {
      return { ...base, via: "api", truncated: items.truncated, truncatedReason: items.truncatedReason, tracks: items.tracks };
    }
    log("spotify", `no items for a playlist this account ${owned ? "owns" : "collaborates on"} (HTTP ${items.status}); using the embed reader`);
    if (owned) reason = embedTruncatedReason("unreadable", total);
  }

  const embed = await viaEmbed(ref);
  if (!embed || embed.tracks.length === 0) {
    throw new SpotifyInputError(
      "could not read that Spotify playlist — it may be private or region-locked. " +
        "Export it with Exportify (exportify.net) and paste the CSV instead.",
    );
  }
  const truncated = embed.truncated || (total !== null && total > embed.tracks.length);
  return { ...base, coverUrl: base.coverUrl ?? embed.coverUrl, via: "embed", truncated, truncatedReason: truncated ? reason : null, tracks: embed.tracks };
}

/**
 * Read a pasted Spotify link for an import. With Connect Spotify, playlists and albums are
 * read as that account; otherwise (and for tracks and artists) the public readers are used.
 * Throws SpotifyInputError for a link that is not Spotify's or cannot be read,
 * SpotifyReconnectError when the account's access was revoked.
 */
export async function resolveSpotifyForUser(userId: string, input: string | SpotifyRef): Promise<ResolvedSpotifyPlaylist> {
  const ref = typeof input === "string" ? await readSpotifyRef(input) : input;
  if (spotifyConnectConfigured() && isSpotifyConnected(userId)) {
    try {
      if (ref.type === "playlist") return await readPlaylistAsUser(userId, ref);
      if (ref.type === "album") {
        const album = await readAlbum(spotifyUserGet(userId), ref);
        if (album && album.tracks.length > 0) return album;
      }
    } catch (err) {
      if (err instanceof SpotifyReconnectError || err instanceof SpotifyInputError) throw err;
      // Spotify having a bad moment is not the end: the public readers may still work
      log("spotify", `reading as the connected account failed (${(err as Error).message}); trying the public readers`);
    }
  }
  return resolveSpotifyPlaylist(canonicalUrl(ref));
}

/** The connected account's Liked Songs, all of them (`/me/tracks`, 50 a page). */
export async function readLikedSongs(userId: string): Promise<ResolvedSpotifyPlaylist> {
  const get = spotifyUserGet(userId);
  const res = await get(`${API}/me/tracks?limit=50&offset=0`);
  if (!res.ok) throw apiError(res, "read your Liked Songs");
  const read = await readAllPages(get, await res.json(), parsePlaylistItemsPage);
  return {
    name: "Liked Songs",
    description: null,
    coverUrl: null,
    sourceUrl: LIKED_SONGS_URL,
    source: "spotify",
    via: "api",
    truncated: read.truncated,
    truncatedReason: read.truncatedReason,
    tracks: read.tracks,
  };
}

export interface SpotifyPlaylistSummary {
  id: string;
  name: string;
  url: string;
  owner: string | null;
  ownedByMe: boolean;
  collaborative: boolean;
  trackCount: number | null;
  imageUrl: string | null;
  /** Spotify hands over the whole track list (owned or collaborative); others import their first 100 */
  fullImport: boolean;
}

/** One page of the connected account's playlists (`/me/playlists`), plus the size of Liked Songs. */
export async function listSpotifyPlaylists(
  userId: string,
  offset: number,
  limit: number,
): Promise<{ playlists: SpotifyPlaylistSummary[]; total: number; likedSongs: { trackCount: number } | null }> {
  const get = spotifyUserGet(userId);
  const me = getLink(userId);
  const res = await get(`${API}/me/playlists?limit=${limit}&offset=${offset}`);
  if (!res.ok) throw apiError(res, "list your playlists");
  const page = (await res.json()) as { items?: (ApiPlaylist | null)[]; total?: number };
  const playlists: SpotifyPlaylistSummary[] = [];
  for (const p of page.items ?? []) {
    if (!p?.id) continue;
    const ownedByMe = !!me && p.owner?.id === me.spotify_user_id;
    const collaborative = !!p.collaborative;
    playlists.push({
      id: p.id,
      name: p.name ?? "Untitled playlist",
      url: p.external_urls?.spotify ?? canonicalUrl({ type: "playlist", id: p.id }),
      owner: p.owner?.display_name ?? p.owner?.id ?? null,
      ownedByMe,
      collaborative,
      trackCount: playlistTotal(p),
      imageUrl: p.images?.[0]?.url ?? null,
      fullImport: ownedByMe || collaborative,
    });
  }
  let likedSongs: { trackCount: number } | null = null;
  try {
    const liked = await get(`${API}/me/tracks?limit=1&offset=0`);
    if (liked.ok) {
      const total = ((await liked.json()) as { total?: unknown }).total;
      if (typeof total === "number") likedSongs = { trackCount: total };
    }
  } catch (err) {
    if (err instanceof SpotifyReconnectError) throw err;
  }
  return { playlists, total: typeof page.total === "number" ? page.total : playlists.length, likedSongs };
}
