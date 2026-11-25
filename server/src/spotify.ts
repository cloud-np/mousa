/**
 * Spotify playlist import.
 *
 * Sources, in order of preference:
 *   1. The importing user's own Spotify account (Connect Spotify, spotify-connect.ts):
 *      since February 2026 the only way to read the whole track list of a playlist, and
 *      only for playlists that user owns or collaborates on; also Liked Songs.
 *   2. Official Web API with app credentials (client credentials) when
 *      SPOTIFY_CLIENT_ID/SECRET are set: albums and tracks in full. Playlists come back
 *      as metadata only now (the app owns none), so those fall through to...
 *   3. The public embed page (no credentials needed) — first ~100 tracks, which is
 *      what almost every shared link needs. This is why the importer works out of
 *      the box.
 *   4. Pasted Exportify CSV / JSON, for playlists that are private or longer.
 */
import { SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET } from "./config.ts";
import { foldToken, log, plain } from "./util.ts";
import type { SpotifyTrackRef } from "./types.ts";

const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

export interface ResolvedSpotifyPlaylist {
  name: string;
  description: string | null;
  coverUrl: string | null;
  sourceUrl: string | null;
  source: string;
  /** Which reader produced this: the official API (full), the public embed (capped) or pasted text. */
  via: "api" | "embed" | "pasted";
  /** True when the reader hit its own ceiling, so the caller can say so instead of quietly cutting. */
  truncated: boolean;
  /** When truncated: why, and how to get the rest, in words for the person importing. */
  truncatedReason?: string | null;
  tracks: SpotifyTrackRef[];
}

/** The public embed widget only ever exposes its first page of tracks. */
export const EMBED_TRACK_LIMIT = 100;

export interface SpotifyRef {
  type: "playlist" | "album" | "track" | "artist";
  id: string;
}

/** Accepts open.spotify.com URLs, spotify: URIs and bare ids. */
export function parseSpotifyRef(input: string): SpotifyRef | null {
  const text = input.trim();
  if (!text) return null;

  const found = findSpotifyRef(text);
  if (found) return found;

  const bare = text.match(/^([A-Za-z0-9]{22})$/);
  if (bare) return { type: "playlist", id: bare[1] as string };
  return null;
}

const REF_TYPES = ["playlist", "album", "track", "artist"] as const;

/** Spotify writes the same reference in many shapes; decode the common encodings first. */
function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/g, "&");
}

function decodePercent(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * Find a Spotify reference anywhere in a blob of text. Used both for a pasted
 * link and for scanning a resolved share page.
 *
 * Covers: `open.spotify.com/<type>/<id>`, with an optional `intl-xx/`, `embed/`
 * or legacy `user/<name>/` prefix; `spotify:<type>:<id>`; `spotify://<type>/<id>`;
 * and the percent/HTML-entity encoded deep links inside share pages and
 * `spotify://open?uri=...` redirects.
 */
export function findSpotifyRef(text: string): SpotifyRef | null {
  const candidates = [text, decodeEntities(text), decodePercent(text), decodePercent(decodeEntities(text))];
  for (const candidate of candidates) {
    for (const type of REF_TYPES) {
      const pattern = new RegExp(
        `(?:spotify:\\/\\/|spotify:|spotify%3A%2F%2F|spotify%3A|open\\.spotify\\.com\\/(?:intl-[a-z-]+\\/)?(?:embed\\/)?(?:user\\/[^\\/"'\\s]+\\/)?)${type}(?::|\\/|%3A|%2F)([A-Za-z0-9]{6,})`,
        "i",
      );
      const match = candidate.match(pattern);
      if (match?.[1]) return { type, id: match[1] };
    }
  }
  return null;
}

/** spotify.link (and friends) are Branch short links that answer 200 with a landing page. */
const SHORT_LINK_HOST = /^https?:\/\/(?:[a-z0-9-]+\.)*(?:spotify\.link|spotify\.app\.link|spoti\.fi)\//i;

export function isSpotifyShortLink(input: string): boolean {
  return SHORT_LINK_HOST.test(input.trim());
}

/**
 * Resolve a share short link to a canonical open.spotify.com URL.
 *
 * The short link does not redirect with a 3xx — it serves a Branch landing page
 * whose deep-link metadata carries the real reference — so look at the final URL
 * first and then scan the body. Anything we cannot resolve is returned untouched,
 * and the caller reports it as an unrecognised link.
 */
export async function expandSpotifyLink(input: string): Promise<string> {
  const text = input.trim();
  if (!isSpotifyShortLink(text)) return text;
  try {
    const res = await fetch(text, {
      headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9" },
      redirect: "follow",
      signal: AbortSignal.timeout(20_000),
    });
    if (res.url && res.url !== text && !isSpotifyShortLink(res.url)) {
      const fromUrl = findSpotifyRef(res.url);
      if (fromUrl) return canonicalUrl(fromUrl);
    }
    const body = await res.text();
    const fromBody = findSpotifyRef(body);
    if (fromBody) return canonicalUrl(fromBody);
    log("spotify", `share link did not resolve to a playlist: ${text.slice(0, 80)}`);
  } catch (err) {
    log("spotify", "share link expand error:", (err as Error).message);
  }
  return text;
}

export function canonicalUrl(ref: SpotifyRef): string {
  return `https://open.spotify.com/${ref.type}/${ref.id}`;
}

// ---------------------------------------------------------------- Web API

const API = "https://api.spotify.com/v1";

/**
 * Reading stops here. Spotify playlists hold up to 10 000 tracks, and Liked Songs can be
 * longer; a longer list is cut and says so.
 */
export const API_TRACK_LIMIT = 10_000;

/** A GET against the Web API with whatever credential the caller holds (app or user token). */
export type SpotifyGet = (url: string) => Promise<Response>;

let tokenCache: { token: string; expiresAt: number } | null = null;

export function hasSpotifyCredentials(): boolean {
  return !!SPOTIFY_CLIENT_ID && !!SPOTIFY_CLIENT_SECRET;
}

async function accessToken(): Promise<string | null> {
  if (!hasSpotifyCredentials()) return null;
  if (tokenCache && tokenCache.expiresAt > Date.now() + 30_000) return tokenCache.token;
  try {
    const res = await fetch("https://accounts.spotify.com/api/token", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${btoa(`${SPOTIFY_CLIENT_ID}:${SPOTIFY_CLIENT_SECRET}`)}`,
      },
      body: "grant_type=client_credentials",
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      log("spotify", `token request failed: HTTP ${res.status}`);
      return null;
    }
    const data = (await res.json()) as { access_token: string; expires_in: number };
    tokenCache = { token: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
    return data.access_token;
  } catch (err) {
    log("spotify", "token request error:", (err as Error).message);
    return null;
  }
}

/**
 * One Web API GET with a bearer token. A rate limit (429) or a passing 5xx is retried once
 * after Spotify's Retry-After (capped), since a whole playlist is many pages in a row.
 */
export async function spotifyApiFetch(url: string, token: string): Promise<Response> {
  const once = () =>
    fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
  const res = await once();
  if (res.status !== 429 && res.status !== 502 && res.status !== 503) return res;
  const wait = Math.min(5, Math.max(1, Number(res.headers.get("retry-after")) || 1));
  await Bun.sleep(wait * 1000);
  return once();
}

interface ApiTrack {
  name?: string;
  duration_ms?: number;
  external_ids?: { isrc?: string };
  artists?: { name?: string }[];
  album?: { name?: string; images?: { url?: string }[] };
  /** "track" or "episode": playlists can hold podcast episodes, which are not music */
  type?: string;
  /** a file from the owner's computer, not in Spotify's catalogue */
  is_local?: boolean;
}

/**
 * One page of playlist contents, in either shape Spotify serves.
 *
 * `/playlists/{id}/tracks` nested the track under `track`; the current
 * `/playlists/{id}/items` endpoint nests it under `item` (Spotify's February
 * 2026 dev-mode migration renamed both). Items can also be absent entirely:
 * for playlists the caller does not own, only metadata comes back. Liked Songs
 * (`/me/tracks`) uses the `track` shape. Removed tracks (null), podcast episodes
 * and local files are skipped: none of them is a catalogue song to look up.
 */
export function parsePlaylistItemsPage(page: unknown): SpotifyTrackRef[] {
  const items = (page as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return [];
  const out: SpotifyTrackRef[] = [];
  for (const raw of items) {
    const entry = raw as { item?: ApiTrack | null; track?: ApiTrack | null; is_local?: boolean } | null;
    const t = entry?.item ?? entry?.track;
    if (!t?.name || entry?.is_local || t.is_local || t.type === "episode") continue;
    out.push({
      position: 0,
      title: t.name,
      artist: (t.artists ?? []).map((a) => a.name ?? "").filter(Boolean).join(", "),
      album: t.album?.name ?? null,
      durationMs: t.duration_ms ?? null,
      isrc: t.external_ids?.isrc ?? null,
    });
  }
  return out;
}

/** Only ever follow a `next` link back to the Web API: the token must not go anywhere else. */
function nextPage(next: unknown): string | null {
  return typeof next === "string" && next.startsWith(`${API}/`) ? next : null;
}

export interface PagedRead {
  tracks: SpotifyTrackRef[];
  /** The list stopped short: a page failed part-way, or it is longer than API_TRACK_LIMIT. */
  truncated: boolean;
  truncatedReason: string | null;
}

/**
 * Walk a paging object to its end, following `next` until there is none. A page that
 * fails part-way keeps what was read and says so, instead of handing back a shorter list
 * that looks complete; so does a list past API_TRACK_LIMIT.
 */
export async function readAllPages(
  get: SpotifyGet,
  first: unknown,
  parse: (page: unknown) => SpotifyTrackRef[],
): Promise<PagedRead> {
  const tracks: SpotifyTrackRef[] = [];
  let page: unknown = first;
  let total: number | null = null;
  while (true) {
    const paging = page as { next?: unknown; total?: unknown } | null;
    if (typeof paging?.total === "number") total = paging.total;
    for (const ref of parse(page)) tracks.push({ ...ref, position: tracks.length });
    const next = nextPage(paging?.next);
    if (!next) break;
    if (tracks.length >= API_TRACK_LIMIT) {
      return {
        tracks: tracks.slice(0, API_TRACK_LIMIT),
        truncated: true,
        truncatedReason:
          `only the first ${API_TRACK_LIMIT.toLocaleString("en")} tracks were read` +
          (total ? ` (Spotify lists ${total.toLocaleString("en")})` : ""),
      };
    }
    const res = await get(next);
    if (!res.ok) {
      log("spotify", `page failed after ${tracks.length} tracks: HTTP ${res.status}`);
      return {
        tracks,
        truncated: true,
        truncatedReason:
          `Spotify stopped answering after ${tracks.length}${total ? ` of ${total}` : ""} tracks ` +
          `(HTTP ${res.status}). Import it again later, or add the rest with an Exportify CSV (exportify.net).`,
      };
    }
    page = await res.json();
  }
  return { tracks, truncated: false, truncatedReason: null };
}

/**
 * A playlist's whole track list, page by page. `absent` means Spotify answered without
 * any items at all — what it does since February 2026 for a playlist the caller neither
 * owns nor collaborates on — so the caller can fall back to the embed reader.
 */
export async function readPlaylistItems(
  get: SpotifyGet,
  id: string,
): Promise<PagedRead & { absent: boolean; status: number }> {
  // Start with the current endpoint and fall back once to the legacy /tracks, rather than
  // assuming either. No `fields=` filter: a wrong shape there returns nothing at all,
  // which looks exactly like "this playlist has no items".
  let res = await get(`${API}/playlists/${id}/items?limit=100&offset=0`);
  if (!res.ok) {
    log("spotify", `/items returned HTTP ${res.status}; retrying the legacy /tracks shape`);
    res = await get(`${API}/playlists/${id}/tracks?limit=100&offset=0`);
  }
  const none = { tracks: [], truncated: false, truncatedReason: null, absent: true };
  if (!res.ok) return { ...none, status: res.status };
  const first = (await res.json()) as { items?: unknown };
  if (!Array.isArray(first?.items)) return { ...none, status: res.status };
  return { ...(await readAllPages(get, first, parsePlaylistItemsPage)), absent: false, status: res.status };
}

function apiArtists(artists: { name?: string }[] | undefined): string {
  return (artists ?? []).map((a) => a.name ?? "").filter(Boolean).join(", ");
}

/** An album and all of its tracks: `/albums/{id}` carries the first page, `tracks.next` the rest. */
export async function readAlbum(get: SpotifyGet, ref: SpotifyRef): Promise<ResolvedSpotifyPlaylist | null> {
  const res = await get(`${API}/albums/${ref.id}`);
  if (!res.ok) return null;
  const album = (await res.json()) as ApiTrack & { tracks?: unknown; images?: { url?: string }[] };
  const albumName = album.name ?? null;
  const parse = (page: unknown): SpotifyTrackRef[] =>
    ((page as { items?: (ApiTrack | null)[] } | null)?.items ?? [])
      .filter((t): t is ApiTrack => !!t?.name)
      .map((t) => ({
        position: 0,
        title: t.name as string,
        artist: apiArtists(t.artists),
        album: albumName,
        durationMs: t.duration_ms ?? null,
        isrc: t.external_ids?.isrc ?? null,
      }));
  const read = await readAllPages(get, album.tracks ?? { items: [] }, parse);
  return {
    name: albumName ?? "Imported album",
    description: apiArtists(album.artists) || null,
    coverUrl: album.images?.[0]?.url ?? null,
    sourceUrl: canonicalUrl(ref),
    source: "spotify",
    via: "api",
    truncated: read.truncated,
    truncatedReason: read.truncatedReason,
    tracks: read.tracks,
  };
}

async function viaWebApi(ref: SpotifyRef): Promise<ResolvedSpotifyPlaylist | null> {
  const token = await accessToken();
  if (!token) return null;
  const get: SpotifyGet = (url) => spotifyApiFetch(url, token);

  try {
    if (ref.type === "track") {
      const res = await get(`${API}/tracks/${ref.id}`);
      if (!res.ok) return null;
      const t = (await res.json()) as ApiTrack;
      return {
        name: t.name ?? "Imported track",
        description: null,
        coverUrl: t.album?.images?.[0]?.url ?? null,
        sourceUrl: canonicalUrl(ref),
        source: "spotify",
        via: "api",
        truncated: false,
        tracks: [
          {
            position: 0,
            title: t.name ?? "",
            artist: apiArtists(t.artists),
            album: t.album?.name ?? null,
            durationMs: t.duration_ms ?? null,
            isrc: t.external_ids?.isrc ?? null,
          },
        ],
      };
    }

    if (ref.type === "album") return await readAlbum(get, ref);

    // playlist (paginated)
    const meta = await get(`${API}/playlists/${ref.id}?fields=name,description,images,external_urls,owner(display_name)`);
    if (!meta.ok) return null;
    const info = (await meta.json()) as {
      name?: string;
      description?: string | null;
      images?: { url?: string }[];
      external_urls?: { spotify?: string };
    };

    const items = await readPlaylistItems(get, ref.id);
    if (items.absent || items.tracks.length === 0) {
      // Metadata-only response: an app without extended access gets no items for a
      // playlist it does not own. The embed reader is the fallback.
      log("spotify", "playlist items were not readable with these credentials; using the embed reader");
    }
    return {
      name: info.name ?? "Spotify playlist",
      description: info.description ?? null,
      coverUrl: info.images?.[0]?.url ?? null,
      sourceUrl: info.external_urls?.spotify ?? canonicalUrl(ref),
      source: "spotify",
      via: "api",
      truncated: items.truncated,
      truncatedReason: items.truncatedReason,
      tracks: items.tracks,
    };
  } catch (err) {
    log("spotify", "web api error:", (err as Error).message);
    return null;
  }
}

// ---------------------------------------------------------------- embed scrape

interface EmbedTrack {
  title?: string;
  subtitle?: string;
  duration?: number;
  uri?: string;
}

interface EmbedEntity {
  type?: string;
  name?: string;
  title?: string;
  subtitle?: string;
  /** track entities credit artists here (they have no subtitle) */
  artists?: { name?: string }[];
  /** ms, on track entities; 0 on albums and playlists */
  duration?: number;
  trackList?: EmbedTrack[];
  coverArt?: { sources?: { url?: string }[] };
  /** albums and tracks carry their art here instead of coverArt */
  visualIdentity?: { image?: { url?: string; maxWidth?: number }[] };
  isPlayable?: boolean;
}

/** Largest cover the embed offers: playlists use coverArt, albums and tracks visualIdentity. */
export function embedCover(entity: EmbedEntity): string | null {
  const fromCoverArt = entity.coverArt?.sources?.[0]?.url;
  if (fromCoverArt) return fromCoverArt;
  const images = [...(entity.visualIdentity?.image ?? [])].sort((a, b) => (b.maxWidth ?? 0) - (a.maxWidth ?? 0));
  return images[0]?.url ?? null;
}

/**
 * Turn an embed entity into track refs. Pure, so the shapes are unit-testable:
 * a playlist/album lists tracks with an artist subtitle; a single track entity has
 * no list and credits `artists[]` with its own `duration`.
 */
export function parseEmbedEntity(entity: EmbedEntity): SpotifyTrackRef[] {
  const list = entity.trackList ?? [];
  // an album's tracks all belong to it; a playlist's come from anywhere
  const album = entity.type === "album" ? (entity.name ?? entity.title ?? null) : null;
  const tracks: SpotifyTrackRef[] = list
    .map((t, index) => ({
      position: index,
      title: (t.title ?? "").trim(),
      artist: (t.subtitle ?? "").trim(),
      album,
      durationMs: typeof t.duration === "number" && t.duration > 0 ? t.duration : null,
      isrc: null,
    }))
    .filter((t) => t.title.length > 0);

  if (tracks.length === 0 && entity.title && (entity.type === "track" || entity.type === undefined)) {
    tracks.push({
      position: 0,
      title: entity.title.trim(),
      artist:
        (entity.artists ?? [])
          .map((a) => a.name?.trim() ?? "")
          .filter(Boolean)
          .join(", ") || (entity.subtitle ?? "").trim(),
      album: null,
      durationMs: typeof entity.duration === "number" && entity.duration > 0 ? entity.duration : null,
      isrc: null,
    });
  }
  return tracks;
}

/**
 * Scrape the public embed page. Works without any credentials and is what makes
 * "paste a Spotify link" work out of the box. Returns at most ~100 tracks, which
 * is the embed widget's own limit.
 */
export async function viaEmbed(ref: SpotifyRef): Promise<ResolvedSpotifyPlaylist | null> {
  const url = `https://open.spotify.com/embed/${ref.type}/${ref.id}`;
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9" },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      log("spotify", `embed page HTTP ${res.status}`);
      return null;
    }
    const html = await res.text();
    const match = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
    if (!match?.[1]) {
      log("spotify", "embed page had no __NEXT_DATA__ payload");
      return null;
    }
    const next = JSON.parse(match[1]) as {
      props?: { pageProps?: { state?: { data?: { entity?: EmbedEntity } } } };
    };
    const entity = next.props?.pageProps?.state?.data?.entity;
    if (!entity) {
      log("spotify", "embed payload had no entity (private or region-locked playlist?)");
      return null;
    }

    const list = entity.trackList ?? [];
    const tracks = parseEmbedEntity(entity);

    return {
      name: entity.name ?? entity.title ?? "Spotify playlist",
      description: entity.subtitle ?? (tracks.length === 1 && list.length === 0 ? tracks[0]?.artist || null : null),
      coverUrl: embedCover(entity),
      sourceUrl: canonicalUrl(ref),
      source: "spotify",
      via: "embed",
      // The widget's own ceiling: more tracks exist, it just never exposes them.
      truncated: list.length >= EMBED_TRACK_LIMIT,
      truncatedReason: list.length >= EMBED_TRACK_LIMIT ? embedTruncatedReason("public") : null,
      tracks,
    };
  } catch (err) {
    log("spotify", "embed scrape error:", (err as Error).message);
    return null;
  }
}

/**
 * Why a list read through the public embed stops at 100, and how to get the rest.
 *  - public: nobody is connected, so the embed was the only way in;
 *  - not-owned: the connected account neither owns nor collaborates on it, and since
 *    February 2026 Spotify only hands such apps the track list of those;
 *  - unreadable: Spotify sent no track list even though it should have.
 */
export function embedTruncatedReason(kind: "public" | "not-owned" | "unreadable", total?: number | null): string {
  const count = total && total > EMBED_TRACK_LIMIT ? `the first ${EMBED_TRACK_LIMIT} of its ${total} tracks` : `the first ${EMBED_TRACK_LIMIT} tracks`;
  const rest =
    "To get the rest, copy the playlist into one of your own in Spotify (select all its tracks → Add to playlist → " +
    "New playlist) and import that one with Connect Spotify, or use Add the rest with an Exportify CSV " +
    "(exportify.net) of this playlist.";
  if (kind === "not-owned") {
    return `Spotify only lets this app read the whole track list of playlists you own or collaborate on, so only ${count} came through. ${rest}`;
  }
  if (kind === "unreadable") return `Spotify did not hand over this playlist's track list, so only ${count} came through. ${rest}`;
  return `Spotify's public page only lists ${count}. ${rest}`;
}

/** A link we cannot read is the caller's problem, not a server fault: the API maps this to a 400. */
export class SpotifyInputError extends Error {}

/** Say what was wrong with the input, instead of the same line for every miss. */
function unrecognisedInputMessage(input: string): string {
  if (/\/collection\/tracks|spotify:collection|liked songs/i.test(input)) {
    return (
      "that is Liked Songs, which Spotify does not publish — export it with Exportify " +
      "(exportify.net) and paste the CSV instead"
    );
  }
  if (isSpotifyShortLink(input)) {
    return (
      "that share link did not resolve to a playlist — open it in Spotify and use " +
      "Share → Copy link again, or paste the open.spotify.com URL"
    );
  }
  return (
    "that does not look like a Spotify playlist, album or track link — paste an " +
    "open.spotify.com URL (or a Spotify share link), a spotify: URI, or the 22-character id"
  );
}

/** A pasted link (short links expanded) as a Spotify reference; SpotifyInputError when it is none. */
export async function readSpotifyRef(input: string): Promise<SpotifyRef> {
  const text = input.trim();
  const ref = parseSpotifyRef(await expandSpotifyLink(text));
  if (!ref) {
    // Log what we were handed — a rejected link is otherwise undiagnosable.
    log("spotify", `unrecognised input: ${text.slice(0, 120)}`);
    throw new SpotifyInputError(unrecognisedInputMessage(text));
  }
  return ref;
}

/** Resolve a Spotify link to a track list, preferring the official API. */
export async function resolveSpotifyPlaylist(input: string): Promise<ResolvedSpotifyPlaylist> {
  const ref = await readSpotifyRef(input);

  const viaApi = await viaWebApi(ref);
  if (viaApi && viaApi.tracks.length > 0) return viaApi;

  const embed = await viaEmbed(ref);
  if (embed && embed.tracks.length > 0) {
    if (embed.truncated) {
      log(
        "spotify",
        "read via the public embed page (first ~100 tracks). Connect Spotify (playlists you own or collaborate on) " +
          "or an Exportify CSV gets the rest.",
      );
    }
    return embed;
  }
  throw new SpotifyInputError(
    "could not read that Spotify playlist — it may be private or region-locked. " +
      "Export it with Exportify (exportify.net) and paste the CSV instead.",
  );
}

// ---------------------------------------------------------------- pasted text

/** RFC4180-ish CSV splitter that understands quoted fields. */
function splitCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i] as string;
    if (inQuotes) {
      if (char === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === ",") {
      fields.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  fields.push(current);
  return fields.map((f) => f.trim());
}

function splitCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i] as string;
    if (inQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          current += '"';
          i++;
        } else inQuotes = false;
      } else current += char;
      continue;
    }
    if (char === '"') inQuotes = true;
    else if (char === ",") {
      row.push(current);
      current = "";
    } else if (char === "\n") {
      row.push(current);
      rows.push(row);
      row = [];
      current = "";
    } else if (char !== "\r") current += char;
  }
  if (current || row.length) {
    row.push(current);
    rows.push(row);
  }
  return rows.filter((r) => r.some((f) => f.trim().length > 0));
}

/** Exportify CSV, or our own "Title, Artist" CSV. Column names are matched loosely. */
export function parseCsv(text: string): SpotifyTrackRef[] {
  const rows = splitCsvRows(text);
  if (rows.length === 0) return [];
  const header = (rows[0] ?? []).map((h) => h.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim());

  const find = (...candidates: string[]): number => {
    for (const candidate of candidates) {
      const idx = header.findIndex((h) => h === candidate);
      if (idx !== -1) return idx;
    }
    for (const candidate of candidates) {
      const idx = header.findIndex((h) => h.includes(candidate));
      if (idx !== -1) return idx;
    }
    return -1;
  };

  const titleIdx = find("track name", "title", "song", "name");
  const artistIdx = find("artist name s", "artist names", "artist", "artists");
  const albumIdx = find("album name", "album");
  const durationIdx = find("duration ms", "duration", "duration (ms)");

  if (titleIdx === -1) return [];

  const tracks: SpotifyTrackRef[] = [];
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i] as string[];
    const title = (row[titleIdx] ?? "").trim();
    if (!title) continue;
    const artist = artistIdx >= 0 ? (row[artistIdx] ?? "").trim() : "";
    const album = albumIdx >= 0 ? (row[albumIdx] ?? "").trim() || null : null;
    let durationMs: number | null = null;
    if (durationIdx >= 0) {
      const rawValue = (row[durationIdx] ?? "").trim().replace(/,/g, "");
      // "Duration (ms)" is already ms; "3:20" / "0:03:22" are clock times
      const ms = /^\d+(?:\.\d+)?$/.test(rawValue) ? Math.round(Number(rawValue)) : parseClockToMs(rawValue);
      durationMs = ms !== null && ms > 0 ? ms : null;
    }
    tracks.push({ position: tracks.length, title, artist, album, durationMs });
  }
  return tracks;
}

function parseClockToMs(text: string): number | null {
  if (!/^\d+(?::\d{1,2}){1,2}(?:\.\d+)?$/.test(text.trim())) return null;
  const parts = text.trim().split(":").map((p) => Number(p));
  if (parts.some((p) => !Number.isFinite(p))) return null;
  if (parts.length === 2) return Math.round(((parts[0] as number) * 60 + (parts[1] as number)) * 1000);
  if (parts.length === 3) return Math.round(((parts[0] as number) * 3600 + (parts[1] as number) * 60 + (parts[2] as number)) * 1000);
  return null;
}

/** A free-form `duration`: "3:20", 200 (seconds) or 200040 (ms). No song is under 3.6 s. */
function looseDurationMs(value: unknown): number | null {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!/^\d+(?:\.\d+)?$/.test(text)) return text ? parseClockToMs(text) : null;
  const n = Number(text);
  if (!(n > 0)) return null;
  return Math.round(n < 3600 ? n * 1000 : n);
}

/** JSON list of tracks: either Spotify API shapes or simple {title, artist}. */
export function parseJsonTracks(text: string): SpotifyTrackRef[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const list: unknown[] = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as { tracks?: unknown[] })?.tracks)
      ? ((parsed as { tracks: unknown[] }).tracks as unknown[])
      : [];

  const tracks: SpotifyTrackRef[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const title =
      (typeof obj.title === "string" && obj.title) ||
      (typeof obj.name === "string" && obj.name) ||
      (typeof obj.track === "string" && obj.track) ||
      "";
    if (!title) continue;
    let artist = "";
    if (typeof obj.artist === "string") artist = obj.artist;
    else if (typeof obj.artists === "string") artist = obj.artists;
    else if (Array.isArray(obj.artists)) {
      artist = (obj.artists as unknown[])
        .map((a) => (typeof a === "string" ? a : typeof (a as { name?: string })?.name === "string" ? (a as { name: string }).name : ""))
        .filter(Boolean)
        .join(", ");
    }
    const album = typeof obj.album === "string" ? obj.album : typeof (obj.album as { name?: string })?.name === "string" ? (obj.album as { name: string }).name : null;
    const durationMs =
      typeof obj.durationMs === "number"
        ? obj.durationMs
        : typeof obj.duration_ms === "number"
          ? obj.duration_ms
          : looseDurationMs(obj.duration);
    tracks.push({ position: tracks.length, title: title.trim(), artist: artist.trim(), album, durationMs });
  }
  return tracks;
}

/**
 * The artist to file a downloaded track under. Spotify credits features as extra
 * artists *and* in the title ("Daft Punk, Julian Casablancas" / "Instant Crush
 * (feat. Julian Casablancas)"); filing that under the joined string would split one
 * artist across many library entries, so the primary artist is used when everyone
 * else is already named in the title. Real collaborations keep the full credit.
 */
export function libraryArtist(artist: string, title: string): string {
  const names = artist.split(/\s*,\s*/).filter(Boolean);
  if (names.length < 2) return artist.trim();
  // every word kept, credits included (foldText would drop the "feat. …" being looked for)
  const words = (text: string) => plain(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(foldToken).join(" ");
  const inTitle = ` ${words(title)} `;
  return names.slice(1).every((name) => inTitle.includes(` ${words(name)} `)) ? (names[0] as string) : artist.trim();
}

/** Best-effort parser for any pasted text. */
export function parsePastedText(text: string): SpotifyTrackRef[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    const json = parseJsonTracks(trimmed);
    if (json.length > 0) return json;
  }
  const csv = parseCsv(trimmed);
  if (csv.length > 0) return csv;
  // last resort: one "Artist - Title" per line
  return trimmed
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, index) => {
      const dash = line.match(/^(.+?)\s[-–—]\s(.+)$/);
      return dash
        ? { position: index, title: (dash[2] as string).trim(), artist: (dash[1] as string).trim(), album: null, durationMs: null }
        : { position: index, title: line, artist: "", album: null, durationMs: null };
    });
}

/** Search Spotify for a playlist by name (requires credentials). */
export async function searchSpotifyPlaylist(query: string): Promise<ResolvedSpotifyPlaylist | null> {
  const token = await accessToken();
  if (!token) return null;
  try {
    const res = await fetch(
      `https://api.spotify.com/v1/search?type=playlist&limit=1&q=${encodeURIComponent(query)}`,
      { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { playlists?: { items?: { id?: string }[] } };
    const id = data.playlists?.items?.[0]?.id;
    if (!id) return null;
    return resolveSpotifyPlaylist(`https://open.spotify.com/playlist/${id}`);
  } catch {
    return null;
  }
}
