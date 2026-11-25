/**
 * The Discover page: Spotify "Home/Browse"-style shelves.
 *
 * Two halves, served by two endpoints so neither waits for the other:
 *
 * - **Library shelves** (`GET /api/discover`) come from this server's own data — the
 *   account's play history, its playlists and the shared library. Plain SQLite, no network:
 *   they work whatever YouTube is doing.
 * - **YouTube Music shelves** (`GET /api/discover/youtube`) come from InnerTube: a radio
 *   ("Because you listened to …") seeded from recent plays, the YouTube Music home feed, new
 *   releases, charts and the moods & genres index. Every source is fetched on its own, cached
 *   (DISCOVER_CACHE_TTL_MS; a radio for longer), served stale when a refresh fails, and simply
 *   left out when there is nothing — one broken source never takes the page down.
 *
 * Items that are not in the library yet are YouTube results: the client offers to download
 * them (or a whole album / playlist), the same way search does.
 */
import { DISCOVER_CACHE_TTL_MS } from "./config.ts";
import { db, toTrack, type ExportTrack, type TrackRow } from "./db.ts";
import { byTaste, genreLabel, genresIn, tasteOf, tasteScore, type Taste } from "./genres.ts";
import { inLibraryOf, recentlyAddedBy, recentlyPlayed } from "./library.ts";
import { listPlaylists } from "./playlists.ts";
import { friendsPlaylistCards } from "./social.ts";
import type { Playlist } from "./types.ts";
import { log, parseDurationText } from "./util.ts";
import { collect, innertubeCall, searchYtMusicSongs } from "./ytmusic.ts";

// ---------------------------------------------------------------- types

export type YtItemType = "song" | "video" | "album" | "playlist" | "artist";

/** One YouTube Music card: a song or video (downloadable), an album or playlist (listable), an artist. */
export interface YtItem {
  type: YtItemType;
  title: string;
  /** "Album • Artist", "Artist • 2.2B plays", … as YouTube Music words it. */
  subtitle: string;
  artist: string;
  thumbnailUrl: string | null;
  /** Songs and videos. */
  videoId: string | null;
  /** Albums and playlists: the watch playlist that lists their tracks (OLAK5uy_…, RDCLAK…, PL…). */
  playlistId: string | null;
  durationMs: number;
  /** Already a library track (songs and videos only). */
  downloaded: boolean;
  trackId: number | null;
}

/** A "Moods & genres" tile: opens /api/discover/mood?params=… */
export interface MoodChip {
  title: string;
  params: string;
  /** The tile's stripe colour, "#rrggbb". */
  color: string | null;
}

export interface ArtistCard {
  name: string;
  trackCount: number;
  /** This account's plays of the artist (0 for the library-size fallback). */
  plays: number;
  /** A track of theirs with art, for the round picture. */
  artTrackId: number | null;
  artUrl: string | null;
  thumbnailUrl: string | null;
}

export interface PlaylistCard {
  playlist: Playlist;
  /** Up to four distinct covers of its first tracks, for a mosaic. */
  covers: { artUrl: string | null; thumbnailUrl: string | null }[];
}

export type ShelfContent =
  | { layout: "tracks"; tracks: ExportTrack[] }
  | { layout: "artists"; artists: ArtistCard[] }
  | { layout: "playlists"; playlists: PlaylistCard[] }
  | { layout: "youtube"; items: YtItem[] }
  | { layout: "moods"; moods: MoodChip[] };

export type Shelf = {
  id: string;
  title: string;
  subtitle: string | null;
  source: "library" | "youtube";
  /** Where the shelf goes on the page; library and YouTube shelves interleave by it. */
  order: number;
  /** A radio shelf: the YouTube playlist "Show all" lists in full (with `seedVideoId`). */
  playlistId?: string | null;
  seedVideoId?: string | null;
} & ShelfContent;

// ---------------------------------------------------------------- library shelves

const DAY_MS = 86_400_000;
const SHELF_SIZE = 20;

/** A small stable number for a string: the per-account part of the daily shuffle. */
function hash32(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 1_000_003;
}

function topArtists(userId: string): { artists: ArtistCard[]; fromPlays: boolean } {
  const played = db
    .query(
      `SELECT t.artist AS name, SUM(p.play_count) AS plays
         FROM user_track_plays p JOIN tracks t ON t.id = p.track_id
        WHERE p.user_id = ? AND p.play_count > 0 AND t.missing = 0 AND t.artist <> '' AND ${inLibraryOf("t")}
        GROUP BY t.artist COLLATE NOCASE
        ORDER BY plays DESC, MAX(p.last_played_at) DESC
        LIMIT 12`,
    )
    .all(userId, userId) as { name: string; plays: number }[];
  const fromPlays = played.length >= 2;
  // before any plays: the artists of the songs this account added itself — not the shared
  // folder's or anyone else's, which would put other people's music on a new account's page
  const rows = fromPlays
    ? played
    : (db
        .query(
          `SELECT t.artist AS name, 0 AS plays FROM library_tracks lt JOIN tracks t ON t.id = lt.track_id
            WHERE lt.user_id = ? AND t.artist <> '' AND t.missing = 0
            GROUP BY t.artist COLLATE NOCASE ORDER BY COUNT(*) DESC, t.artist COLLATE NOCASE LIMIT 12`,
        )
        .all(userId) as { name: string; plays: number }[]);
  const count = db.query(`SELECT COUNT(*) AS n FROM tracks t WHERE artist = ? COLLATE NOCASE AND missing = 0 AND ${inLibraryOf("t")}`);
  // the artist's picture: the art of their most played track that has any
  const pic = db.query(
    `SELECT * FROM tracks t WHERE artist = ? COLLATE NOCASE AND missing = 0 AND ${inLibraryOf("t")}
        AND (cover_path IS NOT NULL OR thumbnail_url IS NOT NULL)
      ORDER BY play_count DESC, cover_path IS NULL, id DESC LIMIT 1`,
  );
  const artists = rows.map((row) => {
    const art = pic.get(row.name, userId) as TrackRow | null;
    const track = art ? toTrack(art) : null;
    return {
      name: row.name,
      plays: row.plays,
      trackCount: (count.get(row.name, userId) as { n: number }).n,
      artTrackId: track?.id ?? null,
      artUrl: track?.artUrl ?? null,
      thumbnailUrl: track?.thumbnailUrl ?? null,
    };
  });
  return { artists, fromPlays };
}

function playlistCards(userId: string): PlaylistCard[] {
  const covers = db.query(
    `SELECT t.* FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id
      WHERE pt.playlist_id = ? AND (t.cover_path IS NOT NULL OR t.thumbnail_url IS NOT NULL)
      ORDER BY pt.position LIMIT 16`,
  );
  return listPlaylists(userId)
    .filter((p) => p.trackCount > 0)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 12)
    .map((playlist) => {
      const seen = new Set<string>();
      const picked: PlaylistCard["covers"] = [];
      for (const row of covers.all(playlist.id) as TrackRow[]) {
        const track = toTrack(row);
        // one picture per album, so a mosaic is not four copies of the same cover
        const key = track.album ? `album:${track.album.toLowerCase()}` : (track.artUrl ?? track.thumbnailUrl ?? "");
        if (seen.has(key)) continue;
        seen.add(key);
        picked.push({ artUrl: track.artUrl, thumbnailUrl: track.thumbnailUrl });
        if (picked.length === 4) break;
      }
      return { playlist, covers: picked };
    });
}

/** Tracks this account loved (played 2+ times) but has not played for a month. */
function forgottenFavourites(userId: string, now: number): ExportTrack[] {
  const rows = db
    .query(
      `SELECT t.* FROM user_track_plays p JOIN tracks t ON t.id = p.track_id
        WHERE p.user_id = ? AND p.play_count >= 2 AND t.missing = 0 AND ${inLibraryOf("t")}
          AND COALESCE(p.last_played_at, 0) < ?
        ORDER BY p.play_count DESC, p.last_played_at DESC LIMIT ?`,
    )
    .all(userId, userId, now - 30 * DAY_MS, SHELF_SIZE) as TrackRow[];
  return rows.map(toTrack);
}

/**
 * Library tracks this account has never played, or not for two months: a different handful
 * every day (a seeded order, so the shelf does not reshuffle on every visit).
 */
function rediscover(userId: string, now: number, exclude: Set<number>): ExportTrack[] {
  const seed = (hash32(userId) + Math.floor(now / DAY_MS) * 7919) % 1_000_003;
  const rows = db
    .query(
      `SELECT t.* FROM tracks t
         LEFT JOIN user_track_plays p ON p.track_id = t.id AND p.user_id = ?
        WHERE t.missing = 0 AND ${inLibraryOf("t")} AND (p.track_id IS NULL OR COALESCE(p.last_played_at, 0) < ?)
        ORDER BY ((t.id * 2654435761) + ?) % 1000003
        LIMIT ?`,
    )
    .all(userId, userId, now - 60 * DAY_MS, seed, SHELF_SIZE + exclude.size) as TrackRow[];
  return rows
    .map(toTrack)
    .filter((t) => !exclude.has(t.id))
    .slice(0, SHELF_SIZE);
}

/** The shelves built from this server's own data. Never touches the network. */
export function libraryShelves(userId: string, now = Date.now()): Shelf[] {
  const shelves: Shelf[] = [];
  const recent = recentlyPlayed(userId, SHELF_SIZE);
  if (recent.length > 0) {
    shelves.push({
      id: "jump-back-in",
      title: "Jump back in",
      subtitle: "Your recent plays",
      source: "library",
      order: 10,
      layout: "tracks",
      tracks: recent,
    });
  }

  const { artists, fromPlays } = topArtists(userId);
  if (artists.length >= 2) {
    shelves.push({
      id: "top-artists",
      title: fromPlays ? "Your top artists" : "Artists in your library",
      subtitle: fromPlays ? "The artists you play the most" : "By number of tracks",
      source: "library",
      order: 30,
      layout: "artists",
      artists,
    });
  }

  // only what this account added itself: never songs from the shared folder or anyone else
  const added = recentlyAddedBy(userId, SHELF_SIZE);
  if (added.length >= 3) {
    shelves.push({
      id: "recently-added",
      title: "Recently added",
      subtitle: "New in your library",
      source: "library",
      order: 35,
      layout: "tracks",
      tracks: added,
    });
  }

  const playlists = playlistCards(userId);
  if (playlists.length > 0) {
    shelves.push({
      id: "your-playlists",
      title: "Your playlists",
      subtitle: null,
      source: "library",
      order: 40,
      layout: "playlists",
      playlists,
    });
  }

  // ---- friends & sharing ----
  const fromFriends = friendsPlaylistCards(userId);
  if (fromFriends.length > 0) {
    shelves.push({
      id: "from-your-friends",
      title: "Shared with you",
      subtitle: "From friends and everyone on this server",
      source: "library",
      order: 45,
      layout: "playlists",
      playlists: fromFriends,
    });
  }

  // (not filtered against "Jump back in": with a short history that would empty it)
  const shown = new Set(recent.map((t) => t.id));
  const favourites = forgottenFavourites(userId, now);
  if (favourites.length >= 3) {
    for (const t of favourites) shown.add(t.id);
    shelves.push({
      id: "forgotten-favourites",
      title: "Forgotten favourites",
      subtitle: "Songs you loved and have not played in a while",
      source: "library",
      order: 60,
      layout: "tracks",
      tracks: favourites,
    });
  }

  const again = rediscover(userId, now, shown);
  if (again.length >= 3) {
    shelves.push({
      id: "rediscover",
      title: "Rediscover your library",
      subtitle: "Songs you have not played lately — a new handful every day",
      source: "library",
      order: 70,
      layout: "tracks",
      tracks: again,
    });
  }
  return shelves;
}

// ---------------------------------------------------------------- InnerTube parsing
//
// InnerTube JSON is deep and loosely shaped; the readers below walk it defensively and skip
// anything that does not look like what they expect, rather than failing the shelf.

// InnerTube JSON is untyped: read with optional chaining and type checks at the leaves
type J = any;

export function runsText(node: J): string {
  if (!node) return "";
  if (typeof node.simpleText === "string") return node.simpleText;
  if (!Array.isArray(node.runs)) return "";
  return node.runs.map((r: J) => (typeof r?.text === "string" ? r.text : "")).join("");
}

function pageTypeOf(endpoint: J): string | null {
  const browse = endpoint?.browseEndpoint;
  return (
    browse?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType ??
    browse?.pageType ??
    null
  );
}

/** The largest thumbnail, at a size fit for a card. */
export function bestThumb(node: J): string | null {
  const list =
    node?.musicThumbnailRenderer?.thumbnail?.thumbnails ??
    node?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails ??
    node?.thumbnails;
  if (!Array.isArray(list) || list.length === 0) return null;
  const url = list[list.length - 1]?.url;
  if (typeof url !== "string" || !url) return null;
  return url.replace(/^\/\//, "https://").replace(/^http:/, "https:").replace(/=w\d+-h\d+/, "=w544-h544");
}

function videoTypeOf(watch: J): YtItemType {
  const type = watch?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig?.musicVideoType;
  return type === "MUSIC_VIDEO_TYPE_ATV" ? "song" : "video";
}

/** "Artist & Other • Album • 2026" → "Artist & Other": the credit is everything before the first "•". */
function creditOf(runs: J[]): string {
  const out: string[] = [];
  for (const run of runs) {
    const text = typeof run?.text === "string" ? run.text : "";
    if (text.trim() === "•") break;
    out.push(text);
  }
  const credit = out.join("").trim();
  return /^(song|video|album|single|ep|playlist|artist)$/i.test(credit) ? "" : credit;
}

function artistRuns(runs: J[]): string {
  const names = runs.filter((r) => pageTypeOf(r?.navigationEndpoint) === "MUSIC_PAGE_TYPE_ARTIST").map((r) => r.text as string);
  return names.join(", ");
}

/** A watch playlist id from a playlist browse id ("VLRDCLAK…" → "RDCLAK…"). */
function playlistFromBrowseId(browseId: unknown): string | null {
  if (typeof browseId !== "string") return null;
  if (browseId.startsWith("VL")) return browseId.slice(2);
  return null;
}

function twoRowItem(node: J): YtItem | null {
  const title = runsText(node?.title).trim();
  if (!title) return null;
  const subtitleRuns: J[] = Array.isArray(node?.subtitle?.runs) ? node.subtitle.runs : [];
  const subtitle = runsText(node?.subtitle).trim();
  const thumbnailUrl = bestThumb(node?.thumbnailRenderer);
  const nav = node?.navigationEndpoint;
  const play = node?.thumbnailOverlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint;
  const base = { title, subtitle, thumbnailUrl, durationMs: 0, downloaded: false, trackId: null };

  const watch = nav?.watchEndpoint;
  if (typeof watch?.videoId === "string") {
    return {
      ...base,
      type: videoTypeOf(watch),
      artist: artistRuns(subtitleRuns) || creditOf(subtitleRuns),
      videoId: watch.videoId,
      playlistId: null,
    };
  }
  const pageType = pageTypeOf(nav);
  if (pageType === "MUSIC_PAGE_TYPE_ARTIST" || pageType === "MUSIC_PAGE_TYPE_USER_CHANNEL") {
    return { ...base, type: "artist", artist: title, videoId: null, playlistId: null };
  }
  const playlistId =
    (typeof play?.watchPlaylistEndpoint?.playlistId === "string" ? play.watchPlaylistEndpoint.playlistId : null) ??
    (typeof play?.watchEndpoint?.playlistId === "string" ? play.watchEndpoint.playlistId : null) ??
    playlistFromBrowseId(nav?.browseEndpoint?.browseId);
  // an album or playlist we cannot list the tracks of is no use here
  if (!playlistId) return null;
  const isAlbum = pageType === "MUSIC_PAGE_TYPE_ALBUM" || pageType === "MUSIC_PAGE_TYPE_AUDIOBOOK";
  return {
    ...base,
    type: isAlbum ? "album" : "playlist",
    artist: artistRuns(subtitleRuns) || (isAlbum ? creditOf(subtitleRuns.slice(2)) : ""),
    videoId: null,
    playlistId,
  };
}

export function listItem(node: J): YtItem | null {
  const columns: J[] = Array.isArray(node?.flexColumns) ? node.flexColumns : [];
  const column = (i: number) => columns[i]?.musicResponsiveListItemFlexColumnRenderer?.text;
  const title = runsText(column(0)).trim();
  if (!title) return null;
  const subRuns: J[] = columns.slice(1).flatMap((c, i) => {
    const runs = c?.musicResponsiveListItemFlexColumnRenderer?.text?.runs;
    if (!Array.isArray(runs) || runs.length === 0) return [];
    return i === 0 ? runs : [{ text: " • " }, ...runs];
  });
  const subtitle = subRuns.map((r) => (typeof r?.text === "string" ? r.text : "")).join("").trim();
  const thumbnailUrl = bestThumb(node?.thumbnail);
  const overlayWatch = node?.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint;
  const titleWatch = column(0)?.runs?.[0]?.navigationEndpoint?.watchEndpoint;
  const videoId: unknown = node?.playlistItemData?.videoId ?? overlayWatch?.videoId ?? titleWatch?.videoId;
  if (typeof videoId === "string") {
    const duration = subRuns.map((r) => parseDurationText(r?.text)).find((d) => d !== null && d !== undefined);
    return {
      type: videoTypeOf(overlayWatch ?? titleWatch),
      title,
      subtitle,
      artist: artistRuns(subRuns) || creditOf(subRuns),
      thumbnailUrl,
      videoId,
      playlistId: null,
      durationMs: duration ?? 0,
      downloaded: false,
      trackId: null,
    };
  }
  if (pageTypeOf(node?.navigationEndpoint) === "MUSIC_PAGE_TYPE_ARTIST") {
    return {
      type: "artist",
      title,
      subtitle,
      artist: title,
      thumbnailUrl,
      videoId: null,
      playlistId: null,
      durationMs: 0,
      downloaded: false,
      trackId: null,
    };
  }
  return null;
}

function itemOf(entry: J): YtItem | null {
  if (entry?.musicTwoRowItemRenderer) return twoRowItem(entry.musicTwoRowItemRenderer);
  if (entry?.musicResponsiveListItemRenderer) return listItem(entry.musicResponsiveListItemRenderer);
  return null;
}

function dedupeItems(items: YtItem[]): YtItem[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = item.videoId ?? item.playlistId ?? `artist:${item.title.toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface ParsedShelf {
  title: string;
  items: YtItem[];
}

/** Every carousel / grid / list shelf of a `browse` response, with the items we can use. */
export function parseBrowseShelves(data: unknown): ParsedShelf[] {
  const out: ParsedShelf[] = [];
  for (const section of collect(data, "sectionListRenderer")) {
    const contents = (section as J)?.contents;
    if (!Array.isArray(contents)) continue;
    for (const entry of contents) {
      const carousel = entry?.musicCarouselShelfRenderer;
      const grid = entry?.gridRenderer;
      const shelf = entry?.musicShelfRenderer;
      let title = "";
      let raw: J[] = [];
      if (carousel) {
        const header = carousel.header?.musicCarouselShelfBasicHeaderRenderer;
        title = runsText(header?.title);
        raw = carousel.contents ?? [];
      } else if (grid) {
        title = runsText(grid.header?.gridHeaderRenderer?.title);
        raw = grid.items ?? [];
      } else if (shelf) {
        title = runsText(shelf.title);
        raw = shelf.contents ?? [];
      }
      if (!Array.isArray(raw)) continue;
      const items = dedupeItems(raw.map(itemOf).filter((i): i is YtItem => i !== null));
      if (items.length > 0) out.push({ title: title.trim(), items });
    }
  }
  return out;
}

/** The tiles of the moods & genres index, grid by grid. */
export function parseMoods(data: unknown): { title: string; moods: MoodChip[] }[] {
  const out: { title: string; moods: MoodChip[] }[] = [];
  for (const grid of collect(data, "gridRenderer")) {
    const g = grid as J;
    const moods: MoodChip[] = [];
    for (const entry of Array.isArray(g?.items) ? g.items : []) {
      const button = entry?.musicNavigationButtonRenderer;
      const title = runsText(button?.buttonText).trim();
      const params = button?.clickCommand?.browseEndpoint?.params;
      if (!title || typeof params !== "string") continue;
      const stripe = button?.solid?.leftStripeColor;
      const color = typeof stripe === "number" ? `#${(stripe & 0xffffff).toString(16).padStart(6, "0")}` : null;
      moods.push({ title, params, color });
    }
    if (moods.length > 0) out.push({ title: runsText(g?.header?.gridHeaderRenderer?.title).trim(), moods });
  }
  return out;
}

/** A browse page's own title (a mood page's "Chill"). */
export function parseBrowseTitle(data: unknown): string | null {
  const header = (data as J)?.header;
  const title = runsText(header?.musicHeaderRenderer?.title ?? header?.musicImmersiveHeaderRenderer?.title).trim();
  return title || null;
}

/** The tracks of a `next` (watch queue) response: a radio, an album or a playlist. */
export function parseWatchList(data: unknown): YtItem[] {
  const items: YtItem[] = [];
  for (const node of collect(data, "playlistPanelVideoRenderer")) {
    const v = node as J;
    const videoId = v?.videoId ?? v?.navigationEndpoint?.watchEndpoint?.videoId;
    const title = runsText(v?.title).trim();
    if (typeof videoId !== "string" || !title) continue;
    const runs: J[] = Array.isArray(v?.longBylineText?.runs) ? v.longBylineText.runs : [];
    const album = runs.find((r) => {
      const type = pageTypeOf(r?.navigationEndpoint);
      return type === "MUSIC_PAGE_TYPE_ALBUM" || type === "MUSIC_PAGE_TYPE_ALBUM_RELEASE";
    })?.text;
    const artist = creditOf(runs) || runsText(v?.shortBylineText).trim();
    items.push({
      type: videoTypeOf(v?.navigationEndpoint?.watchEndpoint),
      title,
      subtitle: album ? `${artist} • ${album}` : artist,
      artist,
      thumbnailUrl: bestThumb(v?.thumbnail),
      videoId,
      playlistId: null,
      durationMs: parseDurationText(runsText(v?.lengthText)) ?? 0,
      downloaded: false,
      trackId: null,
    });
  }
  return dedupeItems(items);
}

// ---------------------------------------------------------------- fetching + cache

type InnertubeFn = typeof innertubeCall;
let innertube: InnertubeFn = innertubeCall;
let seedSearch: (query: string) => Promise<string | null> = async (query) =>
  (await searchYtMusicSongs(query, 1))?.[0]?.videoId ?? null;

/** Tests swap the network out for fixtures. */
export function setDiscoverSourcesForTests(sources: {
  innertube?: InnertubeFn;
  seedSearch?: (query: string) => Promise<string | null>;
}): void {
  if (sources.innertube) innertube = sources.innertube;
  if (sources.seedSearch) seedSearch = sources.seedSearch;
  cache.clear();
  failedAt.clear();
}

interface CacheEntry<T> {
  at: number;
  value: T;
}
const cache = new Map<string, CacheEntry<unknown>>();
const inflight = new Map<string, Promise<unknown>>();
/** A stale entry is still served when a refresh fails, up to this age. */
const STALE_MAX_MS = 24 * 3600_000;
const CACHE_MAX_ENTRIES = 300;
/**
 * After a load fails with nothing stale to fall back on, the same key is not tried again for
 * this long: with YouTube out of reach every attempt can take seconds (timeouts), and the page
 * must not pay that on each visit.
 */
const RETRY_AFTER_MS = 60_000;
const failedAt = new Map<string, number>();

/**
 * The cached value when fresh; else load it. A load that fails (throws, or answers null)
 * falls back to a stale entry, and only then to null. Concurrent callers share one load.
 */
export async function cached<T>(key: string, ttlMs: number, load: () => Promise<T | null>): Promise<T | null> {
  const hit = cache.get(key) as CacheEntry<T> | undefined;
  const now = Date.now();
  if (hit && now - hit.at < ttlMs) return hit.value;
  const failed = failedAt.get(key);
  if (!hit && failed !== undefined && now - failed < RETRY_AFTER_MS) return null;
  const running = inflight.get(key) as Promise<T | null> | undefined;
  if (running) return running;
  const job = (async () => {
    try {
      const value = await load();
      if (value !== null) {
        cache.set(key, { at: Date.now(), value });
        failedAt.delete(key);
        if (cache.size > CACHE_MAX_ENTRIES) {
          const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
          if (oldest) cache.delete(oldest[0]);
        }
        return value;
      }
    } catch (err) {
      log("discover", `${key} failed:`, (err as Error).message);
    }
    failedAt.set(key, Date.now());
    if (failedAt.size > CACHE_MAX_ENTRIES) failedAt.clear();
    return hit && Date.now() - hit.at < STALE_MAX_MS ? hit.value : null;
  })();
  inflight.set(key, job);
  try {
    return await job;
  } finally {
    inflight.delete(key);
  }
}

/** Remembered reasons, so the page can say why YouTube shelves are missing. */
let lastError: string | null = null;

async function browse(browseId: string, params?: string): Promise<unknown | null> {
  const { data, error } = await innertube("browse", { browseId, ...(params ? { params } : {}) });
  if (error) lastError = error;
  return data;
}

async function watchList(playlistId: string, videoId?: string | null): Promise<YtItem[] | null> {
  const { data, error } = await innertube("next", {
    ...(videoId ? { videoId } : {}),
    playlistId,
    isAudioOnly: true,
    enablePersistentPlaylistPanel: true,
    ...(playlistId.startsWith("RDAMVM") ? { tunerSettingValue: "AUTOMIX_SETTING_NORMAL" } : {}),
  });
  if (error) lastError = error;
  if (!data) return null;
  return parseWatchList(data);
}

const RADIO_TTL_MS = 6 * 3600_000;
const SEED_TTL_MS = 7 * 24 * 3600_000;

/** A library track's YouTube video id: its own, or the top catalogue match for it. */
async function seedVideoId(track: ExportTrack): Promise<string | null> {
  if (track.videoId) return track.videoId;
  if (!track.title) return null;
  return cached(`seed:${track.id}`, SEED_TTL_MS, () => seedSearch(`${track.artist} ${track.title}`.trim()));
}

/** The account's library tracks by video id (missing files left out), to mark what is already downloaded. */
export function annotateItems(items: YtItem[], userId: string): YtItem[] {
  const ids = [...new Set(items.map((i) => i.videoId).filter((v): v is string => !!v))];
  if (ids.length === 0) return items;
  const rows = db
    .query(`SELECT id, video_id FROM tracks t WHERE missing = 0 AND ${inLibraryOf("t")} AND video_id IN (${ids.map(() => "?").join(",")})`)
    .all(userId, ...ids) as { id: number; video_id: string }[];
  const byVideo = new Map(rows.map((r) => [r.video_id, r.id]));
  return items.map((item) => {
    const trackId = item.videoId ? (byVideo.get(item.videoId) ?? null) : null;
    return { ...item, downloaded: trackId !== null, trackId };
  });
}

/** "Because you listened to …": a YouTube Music radio for up to two recent, different artists. */
async function radioShelves(userId: string): Promise<Shelf[]> {
  const recent = recentlyPlayed(userId, 30);
  const seeds: ExportTrack[] = [];
  const artists = new Set<string>();
  for (const track of recent) {
    const key = track.artist.toLowerCase();
    if (artists.has(key)) continue;
    artists.add(key);
    seeds.push(track);
    if (seeds.length === 2) break;
  }
  // nothing played yet: the newest download stands in
  if (seeds.length === 0) {
    const row = db
      .query(`SELECT * FROM tracks t WHERE missing = 0 AND video_id IS NOT NULL AND ${inLibraryOf("t")} ORDER BY added_at DESC LIMIT 1`)
      .get(userId) as TrackRow | null;
    if (row) seeds.push(toTrack(row));
  }
  const shelves = await Promise.all(
    seeds.map(async (seed, index): Promise<Shelf | null> => {
      const videoId = await seedVideoId(seed);
      if (!videoId) return null;
      const playlistId = `RDAMVM${videoId}`;
      const items = await cached(`radio:${videoId}`, RADIO_TTL_MS, () => watchList(playlistId, videoId));
      // the radio opens with the seed itself
      const rest = (items ?? []).filter((i) => i.videoId !== videoId);
      if (rest.length < 3) return null;
      return {
        id: `radio-${seed.id}`,
        title: recent.length > 0 ? `Because you listened to ${seed.title}` : `Inspired by ${seed.title}`,
        subtitle: seed.artist || null,
        source: "youtube",
        order: index === 0 ? 20 : 50,
        layout: "youtube",
        items: rest.slice(0, SHELF_SIZE),
        playlistId,
        seedVideoId: videoId,
      };
    }),
  );
  return shelves.filter((s): s is Shelf => s !== null);
}

/** YouTube Music's "Moods & genres" tiles, grouped as it groups them. */
function moodGroups(): Promise<{ title: string; moods: MoodChip[] }[] | null> {
  return cached("browse:moods", DISCOVER_CACHE_TTL_MS, async () => {
    const data = await browse("FEmusic_moods_and_genres");
    const parsed = data ? parseMoods(data) : [];
    return parsed.length > 0 ? parsed : null;
  });
}

/** Genres played less than this share of the time get no shelf of their own. */
const GENRE_SHELF_MIN_SHARE = 0.12;
const GENRE_SHELVES = 3;

/**
 * "Metal for you": for the account's top genres, the playlists on YouTube Music's own page for
 * that genre (its "Moods & genres" tile of the same name). Nothing until the account's genres
 * are known (genres.ts looks them up in the background).
 */
async function genreShelves(taste: Taste, userId: string): Promise<Shelf[]> {
  const top = taste.genres.filter((g) => g.share >= GENRE_SHELF_MIN_SHARE).slice(0, GENRE_SHELVES);
  if (top.length === 0) return [];
  const tiles = (await moodGroups())?.flatMap((g) => g.moods) ?? [];
  const shelves = await Promise.all(
    top.map(async (genre, index): Promise<Shelf | null> => {
      // the tile named after the genre ("Metal", "Hip-Hop", "Dance & Electronic" …)
      const tile = tiles.find((m) => genresIn(m.title)[0] === genre.id) ?? tiles.find((m) => genresIn(m.title).includes(genre.id));
      if (!tile) return null;
      const page = await moodPage(tile.params, userId);
      const items = (page?.shelves ?? []).flatMap((s) => (s.layout === "youtube" ? s.items : []));
      const seen = new Set<string>();
      const unique = items.filter((i) => {
        const key = i.playlistId ?? i.videoId ?? i.title;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      if (unique.length < 3) return null;
      return {
        id: `genre-${genre.id}`,
        title: `${genre.label} for you`,
        subtitle: `Because you listen to a lot of ${genreLabel(genre.id).toLowerCase()}`,
        source: "youtube",
        order: 22 + index * 2,
        layout: "youtube",
        items: unique.slice(0, SHELF_SIZE),
      };
    }),
  );
  return shelves.filter((s): s is Shelf => s !== null);
}

/**
 * The shared shelves (home feed, new releases, charts) are the same for everyone: once the
 * account's taste is known they go after what is picked for it — and a shelf that names a
 * genre it never plays (pop charts, for a metal listener) goes last.
 */
export function orderForTaste(shelves: Shelf[], taste: Taste): Shelf[] {
  if (!taste.confident) return shelves;
  return shelves.map((shelf) => {
    if (shelf.source !== "youtube" || shelf.id.startsWith("radio-") || shelf.id.startsWith("genre-")) return shelf;
    const items = shelf.layout === "youtube" ? shelf.items.slice(0, 8).map((i) => i.title).join(" · ") : "";
    const score = tasteScore(`${shelf.title} ${items}`, taste);
    const order = score > 0 ? shelf.order + 20 : score < 0 ? shelf.order + 200 : shelf.order + 60;
    const reordered = shelf.layout === "youtube" ? { ...shelf, items: byTaste(shelf.items, (i) => `${i.title} ${i.subtitle}`, taste) } : shelf;
    return { ...reordered, order };
  });
}

/** The shared (not per-account) YouTube Music shelves: home feed, new releases, charts, moods. */
async function feedShelves(): Promise<Shelf[]> {
  const [home, releases, charts, moods] = await Promise.all([
    cached("browse:home", DISCOVER_CACHE_TTL_MS, async () => {
      const data = await browse("FEmusic_home");
      return data ? parseBrowseShelves(data) : null;
    }),
    cached("browse:new", DISCOVER_CACHE_TTL_MS, async () => {
      const data = await browse("FEmusic_new_releases");
      return data ? parseBrowseShelves(data) : null;
    }),
    cached("browse:charts", DISCOVER_CACHE_TTL_MS, async () => {
      const data = await browse("FEmusic_charts");
      return data ? parseBrowseShelves(data) : null;
    }),
    moodGroups(),
  ]);

  const shelves: Shelf[] = [];
  const titles = new Set<string>();
  const add = (id: string, title: string, subtitle: string | null, order: number, items: YtItem[]) => {
    const key = title.toLowerCase();
    if (items.length < 3 || titles.has(key)) return;
    titles.add(key);
    shelves.push({ id, title, subtitle, source: "youtube", order, layout: "youtube", items: items.slice(0, 24) });
  };

  // the home feed: the first few shelves (quick picks, mixes, new releases…) — YouTube Music's
  // feed for nobody in particular, the same for every account
  (home ?? []).filter((s) => s.title).slice(0, 5).forEach((s, i) => {
    add(`yt-home-${i}`, s.title, "Popular on YouTube Music", 25 + i * 10, s.items);
  });
  // new releases: albums & singles (the grid on top is a few YouTube mixes)
  const albums = (releases ?? []).find((s) => s.items.some((i) => i.type === "album")) ?? null;
  if (albums) add("yt-new-releases", "New releases", "Albums & singles on YouTube Music", 35, albums.items);
  (charts ?? []).filter((s) => s.title).slice(0, 2).forEach((s, i) => {
    add(`yt-charts-${i}`, s.title, "YouTube Music charts", 75 + i, s.items);
  });
  if (moods && moods.length > 0) {
    shelves.push({
      id: "yt-moods",
      title: "Moods & genres",
      subtitle: "Browse playlists by mood or genre",
      source: "youtube",
      order: 90,
      layout: "moods",
      moods: moods.flatMap((g) => g.moods).slice(0, 60),
    });
  }
  return shelves;
}

/** Every YouTube Music shelf for this account, already marked with what is downloaded. */
export async function youtubeShelves(userId: string): Promise<{ shelves: Shelf[]; error: string | null }> {
  lastError = null;
  const taste = tasteOf(userId);
  const [radio, genres, feed] = await Promise.all([
    radioShelves(userId).catch((err: Error) => {
      log("discover", "radio failed:", err.message);
      return [] as Shelf[];
    }),
    genreShelves(taste, userId).catch((err: Error) => {
      log("discover", "genre shelves failed:", err.message);
      return [] as Shelf[];
    }),
    feedShelves().catch((err: Error) => {
      log("discover", "feed failed:", err.message);
      return [] as Shelf[];
    }),
  ]);
  const shelves = orderForTaste([...radio, ...genres, ...feed], taste).map((shelf) =>
    shelf.layout === "youtube" ? { ...shelf, items: annotateItems(shelf.items, userId) } : shelf,
  );
  return { shelves, error: shelves.length === 0 ? (lastError ?? "YouTube Music returned nothing") : null };
}

/** The tracks of a YouTube album, playlist or radio (`videoId` seeds a radio). Null: unreachable. */
export async function youtubeList(playlistId: string, videoId: string | null, userId: string): Promise<YtItem[] | null> {
  const ttl = playlistId.startsWith("RDAMVM") ? RADIO_TTL_MS : DISCOVER_CACHE_TTL_MS;
  const key = videoId && playlistId.startsWith("RDAMVM") ? `radio:${videoId}` : `list:${playlistId}`;
  const items = await cached(key, ttl, () => watchList(playlistId, videoId));
  return items ? annotateItems(items, userId) : null;
}

/** A moods & genres page: its title and shelves of playlists. Null: unreachable. */
export async function moodPage(params: string, userId: string): Promise<{ title: string | null; shelves: Shelf[] } | null> {
  const page = await cached(`mood:${params}`, DISCOVER_CACHE_TTL_MS, async () => {
    const data = await browse("FEmusic_moods_and_genres_category", params);
    if (!data) return null;
    return { title: parseBrowseTitle(data), shelves: parseBrowseShelves(data) };
  });
  if (!page) return null;
  return {
    title: page.title,
    shelves: page.shelves
      .filter((s) => s.items.length > 0)
      .map((s, i) => ({
        id: `mood-${i}`,
        title: s.title || "Playlists",
        subtitle: null,
        source: "youtube" as const,
        order: i,
        layout: "youtube" as const,
        items: annotateItems(s.items.slice(0, 30), userId),
      })),
  };
}

/** Last error from InnerTube, for diagnostics. */
export function lastDiscoverError(): string | null {
  return lastError;
}
