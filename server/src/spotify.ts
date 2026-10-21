/**
 * Spotify playlist import.
 *
 * Three sources, in order of preference:
 *   1. Official Web API (client credentials) when SPOTIFY_CLIENT_ID/SECRET are set:
 *      full playlists, pagination past 100 tracks, ISRC codes for exact matching.
 *   2. The public embed page (no credentials needed) — first ~100 tracks, which is
 *      what almost every shared link needs. This is why the importer works out of
 *      the box.
 *   3. Pasted Exportify CSV / JSON, for playlists that are private or longer.
 */
import { SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET } from "./config.ts";
import { log } from "./util.ts";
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

interface ApiTrack {
  name?: string;
  duration_ms?: number;
  external_ids?: { isrc?: string };
  artists?: { name?: string }[];
  album?: { name?: string; images?: { url?: string }[] };
}

/**
 * One page of playlist contents, in either shape Spotify serves.
 *
 * `/playlists/{id}/tracks` nested the track under `track`; the current
 * `/playlists/{id}/items` endpoint nests it under `item` (Spotify's February
 * 2026 dev-mode migration renamed both). Items can also be absent entirely:
 * for playlists the caller does not own, only metadata comes back.
 */
export function parsePlaylistItemsPage(page: unknown): SpotifyTrackRef[] {
  const items = (page as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return [];
  const out: SpotifyTrackRef[] = [];
  for (const raw of items) {
    const entry = raw as { item?: ApiTrack | null; track?: ApiTrack | null } | null;
    const t = entry?.item ?? entry?.track;
    if (!t?.name) continue;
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

async function viaWebApi(ref: SpotifyRef): Promise<ResolvedSpotifyPlaylist | null> {
  const token = await accessToken();
  if (!token) return null;
  const headers = { Authorization: `Bearer ${token}` };

  try {
    if (ref.type === "track") {
      const res = await fetch(`https://api.spotify.com/v1/tracks/${ref.id}`, { headers, signal: AbortSignal.timeout(15_000) });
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
            artist: (t.artists ?? []).map((a) => a.name ?? "").filter(Boolean).join(", "),
            album: t.album?.name ?? null,
            durationMs: t.duration_ms ?? null,
            isrc: t.external_ids?.isrc ?? null,
          },
        ],
      };
    }

    if (ref.type === "album") {
      const res = await fetch(`https://api.spotify.com/v1/albums/${ref.id}`, { headers, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) return null;
      const album = (await res.json()) as ApiTrack & { tracks?: { items?: ApiTrack[] }; images?: { url?: string }[] };
      const items = album.tracks?.items ?? [];
      return {
        name: album.name ?? "Imported album",
        description: (album.artists ?? []).map((a) => a.name ?? "").join(", ") || null,
        coverUrl: album.images?.[0]?.url ?? null,
        sourceUrl: canonicalUrl(ref),
        source: "spotify",
        via: "api",
        truncated: false,
        tracks: items.map((t, i) => ({
          position: i,
          title: t.name ?? "",
          artist: (t.artists ?? []).map((a) => a.name ?? "").join(", "),
          album: album.name ?? null,
          durationMs: t.duration_ms ?? null,
          isrc: t.external_ids?.isrc ?? null,
        })),
      };
    }

    // playlist (paginated)
    const meta = await fetch(
      `https://api.spotify.com/v1/playlists/${ref.id}?fields=name,description,images,external_urls,owner(display_name)`,
      { headers, signal: AbortSignal.timeout(15_000) },
    );
    if (!meta.ok) return null;
    const info = (await meta.json()) as {
      name?: string;
      description?: string | null;
      images?: { url?: string }[];
      external_urls?: { spotify?: string };
    };

    const tracks: SpotifyTrackRef[] = [];
    let offset = 0;
    // `/tracks` nested the track under `track`; current Spotify serves `/items` with `item`
    // (February 2026 rename). Start with the current endpoint and fall back once, rather
    // than assuming either. No `fields=` filter: a wrong shape there returns nothing at all,
    // which looks exactly like "this playlist has no items".
    let endpoint: "items" | "tracks" = "items";
    while (true) {
      const res = await fetch(
        `https://api.spotify.com/v1/playlists/${ref.id}/${endpoint}?limit=100&offset=${offset}`,
        { headers, signal: AbortSignal.timeout(20_000) },
      );
      if (!res.ok) {
        if (endpoint === "items" && offset === 0) {
          log("spotify", `/items returned HTTP ${res.status}; retrying the legacy /tracks shape`);
          endpoint = "tracks";
          continue;
        }
        log("spotify", `playlist ${endpoint} page failed: HTTP ${res.status}`);
        break;
      }
      const parseable = parsePlaylistItemsPage(await res.json());
      if (parseable.length === 0) {
        if (endpoint === "items" && offset === 0) {
          // Metadata-only response: an app without extended access gets no items for a
          // playlist it does not own. The embed reader below is the fallback.
          log("spotify", "playlist items were not readable with these credentials; using the embed reader");
        }
        break;
      }
      for (const entry of parseable) tracks.push({ ...entry, position: tracks.length });
      offset += 100;
      if (parseable.length < 100 || offset > 2000) break;
    }

    return {
      name: info.name ?? "Spotify playlist",
      description: info.description ?? null,
      coverUrl: info.images?.[0]?.url ?? null,
      sourceUrl: info.external_urls?.spotify ?? canonicalUrl(ref),
      source: "spotify",
      via: "api",
      truncated: false,
      tracks,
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
  trackList?: EmbedTrack[];
  coverArt?: { sources?: { url?: string }[] };
  isPlayable?: boolean;
}

/**
 * Scrape the public embed page. Works without any credentials and is what makes
 * "paste a Spotify link" work out of the box. Returns at most ~100 tracks, which
 * is the embed widget's own limit.
 */
async function viaEmbed(ref: SpotifyRef): Promise<ResolvedSpotifyPlaylist | null> {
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
    const tracks: SpotifyTrackRef[] = list
      .map((t, index) => ({
        position: index,
        title: (t.title ?? "").trim(),
        artist: (t.subtitle ?? "").trim(),
        album: null,
        durationMs: typeof t.duration === "number" ? t.duration : null,
        isrc: null,
      }))
      .filter((t) => t.title.length > 0);

    if (tracks.length === 0 && entity.title) {
      // single track entity
      tracks.push({
        position: 0,
        title: entity.title.trim(),
        artist: (entity.subtitle ?? "").trim(),
        album: null,
        durationMs: null,
        isrc: null,
      });
    }

    return {
      name: entity.name ?? entity.title ?? "Spotify playlist",
      description: entity.subtitle ?? null,
      coverUrl: entity.coverArt?.sources?.[0]?.url ?? null,
      sourceUrl: canonicalUrl(ref),
      source: "spotify",
      via: "embed",
      // The widget's own ceiling: more tracks exist, it just never exposes them.
      truncated: list.length >= EMBED_TRACK_LIMIT,
      tracks,
    };
  } catch (err) {
    log("spotify", "embed scrape error:", (err as Error).message);
    return null;
  }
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

/** Resolve a Spotify link to a track list, preferring the official API. */
export async function resolveSpotifyPlaylist(input: string): Promise<ResolvedSpotifyPlaylist> {
  const text = input.trim();
  const expanded = await expandSpotifyLink(text);
  const ref = parseSpotifyRef(expanded);
  if (!ref) {
    // Log what we were handed — a rejected link is otherwise undiagnosable.
    log("spotify", `unrecognised input: ${text.slice(0, 120)}`);
    throw new SpotifyInputError(unrecognisedInputMessage(text));
  }

  const viaApi = await viaWebApi(ref);
  if (viaApi && viaApi.tracks.length > 0) return viaApi;

  const embed = await viaEmbed(ref);
  if (embed && embed.tracks.length > 0) {
    if (!hasSpotifyCredentials()) {
      log(
        "spotify",
        "imported via public embed page (first ~100 tracks). Set SPOTIFY_CLIENT_ID/SECRET for full playlists.",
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
      const rawValue = (row[durationIdx] ?? "").trim();
      const num = Number(rawValue.replace(/,/g, ""));
      if (Number.isFinite(num) && num > 0) {
        // "Duration (ms)" is already ms; "0:03:22" style is not
        durationMs = /^\d+$/.test(rawValue) ? num : parseClockToMs(rawValue);
      }
    }
    tracks.push({ position: tracks.length, title, artist, album, durationMs });
  }
  return tracks;
}

function parseClockToMs(text: string): number | null {
  const parts = text.split(":").map((p) => Number(p));
  if (parts.some((p) => !Number.isFinite(p))) return null;
  if (parts.length === 2) return ((parts[0] as number) * 60 + (parts[1] as number)) * 1000;
  if (parts.length === 3) return ((parts[0] as number) * 3600 + (parts[1] as number) * 60 + (parts[2] as number)) * 1000;
  return null;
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
          : typeof obj.duration === "string"
            ? parseClockToMs(obj.duration)
            : null;
    tracks.push({ position: tracks.length, title: title.trim(), artist: artist.trim(), album, durationMs });
  }
  return tracks;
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
