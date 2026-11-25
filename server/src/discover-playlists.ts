/**
 * Discover's "popular playlists": well-known Spotify and YouTube Music playlists a person can
 * open, preview and import — served apart from the other Discover shelves (own request, own
 * cache) so that a slow source never holds the rest of the page up.
 *
 * Spotify: its Web API no longer lists featured / category playlists for new apps, and
 * Spotify-owned editorial playlists are not readable through it, so the playlists are a
 * curated list of editorial ids (SPOTIFY_SHELVES, every one checked live against the public
 * embed page — see the comments there), each resolved through the embed page (no credentials):
 * title, cover and the first ~100 tracks, with Spotify's own 30-second audio previews.
 *
 * YouTube Music: InnerTube search with the "featured playlists" filter (YouTube Music's own,
 * `RDCLAK…` ids) for a handful of popular queries, plus "community" playlists (user-made, with
 * big view counts) for a last shelf. A playlist's tracks come from its browse page, which —
 * unlike the watch queue — lists all of it.
 *
 * Every source is cached on its own (hours; `cached()` in discover.ts also serves a stale entry
 * when a refresh fails), and a source that fails is left out: the page shows what answered.
 *
 * HTTP, for any client (the web page and, later, the Android app):
 *   GET  /api/discover/playlists
 *        → { shelves: [{ id, title, subtitle, cards: PlaylistCardData[] }] }; always 200
 *   GET  /api/discover/playlists/:source/:id          (:source = spotify | youtube)
 *        → { playlist: PlaylistCardData, tracks: PreviewTrack[], truncated: boolean }; 502 when unreachable
 *   POST /api/import/jobs { youtubePlaylistId }         the usual import job for a YouTube playlist
 *        (a Spotify one is the usual POST /api/import/jobs { url: card.url })
 */
import { DISCOVER_CACHE_TTL_MS } from "./config.ts";
import { byTaste, tasteScore, type Taste } from "./genres.ts";
import { annotateItems, bestThumb, cached, listItem, runsText, setDiscoverSourcesForTests, type YtItem } from "./discover.ts";
import { db } from "./db.ts";
import { inLibraryOf } from "./library.ts";
import { embedCover, EMBED_TRACK_LIMIT, parseEmbedEntity, type ResolvedSpotifyPlaylist } from "./spotify.ts";
import type { SpotifyTrackRef } from "./types.ts";
import { collect, innertubeRequest } from "./ytmusic.ts";
import { log, parseDurationText } from "./util.ts";

// ---------------------------------------------------------------- types

export type PlaylistSource = "spotify" | "youtube";

/** One playlist card. `coverUrl` null: the client draws a generated cover. */
export interface PlaylistCardData {
  source: PlaylistSource;
  id: string;
  title: string;
  description: string;
  coverUrl: string | null;
  /** Null when the source does not say (Spotify: the first ~100 are all the embed shows). */
  trackCount: number | null;
  /** The playlist's own page — and what an import is started from for Spotify. */
  url: string;
}

export interface PlaylistShelfData {
  id: string;
  title: string;
  subtitle: string | null;
  cards: PlaylistCardData[];
  /** Where it goes among Discover's shelves, when the account's taste moved it (rankForTaste). */
  order?: number;
}

/** A track of a previewed playlist: a YouTube song, or a Spotify one that has no video yet. */
export interface PreviewTrack extends YtItem {
  /** Spotify's 30-second MP3 clip (Spotify tracks only); YouTube ones preview by `videoId`. */
  previewUrl: string | null;
}

export interface PlaylistDetailData {
  playlist: PlaylistCardData;
  tracks: PreviewTrack[];
  /** The source showed only part of the list (Spotify's embed stops at 100). */
  truncated: boolean;
}

// ---------------------------------------------------------------- the curated lists

interface SpotifyEntry {
  id: string;
  /** Used until the embed page says the playlist's own title, and when it never answers. */
  title: string;
  blurb: string;
}

interface SpotifyShelf {
  id: string;
  title: string;
  subtitle: string;
  playlists: SpotifyEntry[];
}

/**
 * Editorial playlists, checked against open.spotify.com/embed/playlist/<id> on 2026-11-25:
 * every one below answered with a title, a cover and 50–100 tracks. Tried and dropped: Viral 50
 * Global (37i9dQZEVXbLiRSasKsNU9) and Hot Hits UK (37i9dQZF1DX0iGlfl6mQSn) — the page held no
 * playlist — and ids that now name something else (Rock This → "MARROW", "Acoustic Hits" →
 * "calm vibes", a duplicate of Calm Vibes). A playlist that dies later just drops out of its
 * shelf; nothing here is load-bearing.
 */
export const SPOTIFY_SHELVES: SpotifyShelf[] = [
  {
    id: "spotify-charts",
    title: "Popular on Spotify",
    subtitle: "The charts and the biggest editorial playlists",
    playlists: [
      { id: "37i9dQZF1DXcBWIGoYBM5M", title: "Today's Top Hits", blurb: "The biggest songs right now" },
      { id: "37i9dQZEVXbMDoHDwVN2tF", title: "Top 50 - Global", blurb: "The most played songs in the world" },
      { id: "37i9dQZEVXbNG2KDcFcKOF", title: "Top Songs - Global", blurb: "This week's most streamed songs worldwide" },
      { id: "37i9dQZEVXbLRQDuF5jeBp", title: "Top 50 - USA", blurb: "The most played songs in the United States" },
      { id: "37i9dQZEVXbLnolsZ8PSNw", title: "Top 50 - United Kingdom", blurb: "The most played songs in the UK" },
      { id: "37i9dQZF1DX0BcQWzuB7ZO", title: "Dance Hits", blurb: "Dance floor fillers" },
      { id: "37i9dQZF1DWUa8ZRTfalHk", title: "Pop Rising", blurb: "The pop songs on their way up" },
      { id: "37i9dQZF1DWTwnEm1IYyoj", title: "Soft Pop Hits", blurb: "Easy-going pop" },
    ],
  },
  {
    id: "spotify-genres",
    title: "Genres on Spotify",
    subtitle: "Hip-hop, rock, country, Latin, K-pop and more",
    playlists: [
      { id: "37i9dQZF1DX0XUsuxWHRQd", title: "RapCaviar", blurb: "New music from the hip-hop world" },
      { id: "37i9dQZF1DX2RxBh64BHjQ", title: "Most Necessary", blurb: "Hip-hop's must-hear tracks" },
      { id: "37i9dQZF1DWXRqgorJj26U", title: "Rock Classics", blurb: "Rock hits from the 70s, 80s and 90s" },
      { id: "37i9dQZF1DWTcqUzwhNmKv", title: "Kickass Metal", blurb: "Heavy riffs and big choruses" },
      { id: "37i9dQZF1DX1lVhptIYRda", title: "Hot Country", blurb: "Today's country hits" },
      { id: "37i9dQZF1DX10zKzsJ2jva", title: "Viva Latino", blurb: "Today's top Latin hits" },
      { id: "37i9dQZF1DX9tPFwDMOaN1", title: "K-Pop ON!", blurb: "The best of K-pop right now" },
      { id: "37i9dQZF1DX4dyzvuaRJ0n", title: "mint", blurb: "Dance and electronic, freshly picked" },
      { id: "37i9dQZF1DWWjGdmeTyeJ6", title: "Fresh Finds", blurb: "New and rising independent artists" },
      { id: "37i9dQZF1DWWEJlAGA9gs0", title: "Classical Essentials", blurb: "The classical pieces to know" },
      { id: "37i9dQZF1DX0SM0LYsmbMT", title: "Jazz Vibes", blurb: "Mellow jazz for any time of day" },
    ],
  },
  {
    id: "spotify-moods",
    title: "Moods on Spotify",
    subtitle: "Chill, focus, feel-good and sad",
    playlists: [
      { id: "37i9dQZF1DX4WYpdgoIcn6", title: "Chill Hits", blurb: "Kick back to the best new and recent chill hits" },
      { id: "37i9dQZF1DWWQRwui0ExPn", title: "lofi beats", blurb: "Beats to relax and study to" },
      { id: "37i9dQZF1DX4sWSpwq3LiO", title: "Peaceful Piano", blurb: "Relax and indulge with beautiful piano pieces" },
      { id: "37i9dQZF1DWZeKCadgRdKQ", title: "Deep Focus", blurb: "Keep calm and focus" },
      { id: "37i9dQZF1DX8NTLI2TtZa6", title: "Intense Studying", blurb: "Music to concentrate to" },
      { id: "37i9dQZF1DXdPec7aLTmlC", title: "Happy Hits!", blurb: "Hits to boost your mood" },
      { id: "37i9dQZF1DX3YSRoSdA634", title: "Life Sucks", blurb: "For when it all gets a bit much" },
      { id: "37i9dQZF1DX7qK8ma5wgG1", title: "Sad Songs", blurb: "Songs for when you need a good cry" },
      { id: "37i9dQZF1DXbvABJXBIyiY", title: "Rainy Day", blurb: "Soft songs for a grey day" },
      { id: "37i9dQZF1DWZd79rJ6a7lp", title: "Sleep", blurb: "Gentle music to drift off to" },
      { id: "37i9dQZF1DX889U0CL85jj", title: "Chill Vibes", blurb: "Laid-back tracks" },
    ],
  },
  {
    id: "spotify-active",
    title: "Workout & road trip",
    subtitle: "Music to move to",
    playlists: [
      { id: "37i9dQZF1DX76Wlfdnj7AP", title: "Beast Mode", blurb: "Hard-hitting tracks for the gym" },
      { id: "37i9dQZF1DX70RN3TfWWJh", title: "Workout", blurb: "Get your workout going" },
      { id: "37i9dQZF1DX4eRPd9frC1m", title: "Hype", blurb: "Songs to get you pumped" },
      { id: "37i9dQZF1DWWMOmoXKqHTD", title: "Songs to Sing in the Car", blurb: "Windows down, volume up" },
    ],
  },
  {
    id: "spotify-decades",
    title: "Throwbacks",
    subtitle: "A decade at a time",
    playlists: [
      { id: "37i9dQZF1DX4UtSsGT1Sbe", title: "All Out 80s", blurb: "The biggest songs of the 1980s" },
      { id: "37i9dQZF1DXbTxeAdrVG2l", title: "All Out 90s", blurb: "The biggest songs of the 1990s" },
      { id: "37i9dQZF1DX4o1oenSJRJd", title: "All Out 2000s", blurb: "The biggest songs of the 2000s" },
      { id: "37i9dQZF1DX5Ejj0EkURtP", title: "All Out 2010s", blurb: "The biggest songs of the 2010s" },
    ],
  },
];

interface YoutubeShelf {
  id: string;
  title: string;
  subtitle: string;
  /** "featured": YouTube Music's own playlists; "community": playlists people made. */
  kind: "featured" | "community";
  queries: string[];
}

/**
 * InnerTube search filter params for playlists (what the YouTube Music site sends when "Featured
 * playlists" / "Community playlists" is picked). Checked live: "featured" answers `RDCLAK5uy_…`
 * playlists by "YouTube Music", "community" answers user playlists with view counts.
 */
const SEARCH_PARAMS = {
  featured: "EgeKAQQoADgBagwQDhAKEAMQBRAJEAQ%3D",
  community: "EgeKAQQoAEABagwQDhAKEAMQBRAJEAQ%3D",
} as const;

export const YOUTUBE_SHELVES: YoutubeShelf[] = [
  { id: "yt-trending", title: "Trending on YouTube Music", subtitle: "YouTube Music's own hit playlists", kind: "featured", queries: ["english pop hits", "top 40 hits", "billboard hot 100", "dance party hits"] },
  { id: "yt-hiphop", title: "Hip-hop, R&B & country on YouTube", subtitle: "Rap, R&B and country playlists", kind: "featured", queries: ["american hip hop", "r&b hits", "country hits"] },
  { id: "yt-chill", title: "Chill & focus on YouTube", subtitle: "For studying, relaxing and sleep", kind: "featured", queries: ["lofi", "deep focus", "sleep music", "chill pop"] },
  { id: "yt-rock", title: "Rock & indie on YouTube", subtitle: "Classic rock, rock anthems and indie", kind: "featured", queries: ["classic rock", "rock classics", "indie"] },
  { id: "yt-world", title: "Around the world on YouTube", subtitle: "K-pop, Latin, Afrobeats and more", kind: "featured", queries: ["k-pop", "latin hits", "reggaeton", "afrobeats"] },
  { id: "yt-community", title: "Big community playlists", subtitle: "Playlists people on YouTube made and play on repeat", kind: "community", queries: ["best songs playlist", "top hits", "workout music"] },
];

// ---------------------------------------------------------------- network sources (swappable)

type InnertubeFn = typeof innertubeRequest;
/** One Spotify embed page, parsed; null: unreachable or not a playlist. */
export type SpotifyEmbedFn = (id: string) => Promise<SpotifyPlaylistData | null>;

let innertube: InnertubeFn = innertubeRequest;
let spotifyEmbed: SpotifyEmbedFn = fetchSpotifyEmbed;

/** Tests swap the network out for fixtures (and start from an empty cache). */
export function setDiscoverPlaylistSourcesForTests(sources: { innertube?: InnertubeFn; spotifyEmbed?: SpotifyEmbedFn }): void {
  if (sources.innertube) innertube = sources.innertube;
  if (sources.spotifyEmbed) spotifyEmbed = sources.spotifyEmbed;
  // clears discover.ts's cache, which this module shares
  setDiscoverSourcesForTests({});
}

/** Reset to the real network (tests that swapped it out put it back). */
export function useRealDiscoverPlaylistSources(): void {
  innertube = innertubeRequest;
  spotifyEmbed = fetchSpotifyEmbed;
  setDiscoverSourcesForTests({});
}

// ---------------------------------------------------------------- Spotify

export interface SpotifyPlaylistData {
  id: string;
  title: string;
  description: string;
  coverUrl: string | null;
  tracks: { ref: SpotifyTrackRef; previewUrl: string | null }[];
  /** The embed listed as many tracks as it ever does: there may be more. */
  truncated: boolean;
}

const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

interface EmbedTrackWithPreview {
  title?: string;
  audioPreview?: { url?: string };
}
interface EmbedEntityLike {
  type?: string;
  name?: string;
  title?: string;
  subtitle?: string;
  trackList?: EmbedTrackWithPreview[];
  coverArt?: { sources?: { url?: string }[] };
  visualIdentity?: { image?: { url?: string; maxWidth?: number }[] };
}

/** The `entity` of an embed page's `__NEXT_DATA__` payload; null when the page has none. */
export function embedEntityOf(html: string): EmbedEntityLike | null {
  const match = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!match?.[1]) return null;
  try {
    const next = JSON.parse(match[1]) as { props?: { pageProps?: { state?: { data?: { entity?: EmbedEntityLike } } } } };
    return next.props?.pageProps?.state?.data?.entity ?? null;
  } catch {
    return null;
  }
}

/** A playlist from an embed page's HTML (pure: tested against a saved page). Null: not a playlist. */
export function parseSpotifyEmbed(html: string, id: string): SpotifyPlaylistData | null {
  const entity = embedEntityOf(html);
  if (!entity || (entity.type !== undefined && entity.type !== "playlist")) return null;
  const refs = parseEmbedEntity(entity as Parameters<typeof parseEmbedEntity>[0]);
  if (refs.length === 0) return null;
  // parseEmbedEntity drops tracks without a title, so previews are matched by title + order
  const list = entity.trackList ?? [];
  const previews = list.filter((t) => (t.title ?? "").trim().length > 0).map((t) => t.audioPreview?.url ?? null);
  const subtitle = (entity.subtitle ?? "").trim();
  return {
    id,
    title: (entity.name ?? entity.title ?? "").trim(),
    // the embed's subtitle is only the owner ("Spotify"): not a description
    description: subtitle.toLowerCase() === "spotify" ? "" : subtitle,
    coverUrl: embedCover(entity as Parameters<typeof embedCover>[0]),
    tracks: refs.map((ref, i) => ({ ref, previewUrl: previews[i] ?? null })),
    truncated: list.length >= EMBED_TRACK_LIMIT,
  };
}

async function fetchSpotifyEmbed(id: string): Promise<SpotifyPlaylistData | null> {
  const res = await fetch(`https://open.spotify.com/embed/playlist/${id}`, {
    headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    log("discover-playlists", `spotify embed ${id}: HTTP ${res.status}`);
    return null;
  }
  return parseSpotifyEmbed(await res.text(), id);
}

const SPOTIFY_ID = /^[A-Za-z0-9]{22}$/;

/** Whether `id` can name a playlist of that source (anything else is a 400, not an unreachable playlist). */
export function isPlaylistId(source: PlaylistSource, id: string): boolean {
  return source === "spotify" ? SPOTIFY_ID.test(id) : YT_PLAYLIST_ID.test(id);
}
const spotifyUrl = (id: string): string => `https://open.spotify.com/playlist/${id}`;

/** One Spotify playlist, cached (its card and its preview are the same page). */
function spotifyPlaylist(id: string): Promise<SpotifyPlaylistData | null> {
  return cached(`dp:spotify:${id}`, PLAYLIST_TTL_MS, () => spotifyEmbed(id));
}

function spotifyCard(data: SpotifyPlaylistData, entry?: SpotifyEntry): PlaylistCardData {
  return {
    source: "spotify",
    id: data.id,
    title: data.title || entry?.title || "Spotify playlist",
    description: entry?.blurb ?? data.description,
    coverUrl: data.coverUrl,
    // the embed lists up to 100 and never says how many more there are
    trackCount: data.truncated ? null : data.tracks.length,
    url: spotifyUrl(data.id),
  };
}

/** Library tracks that are these Spotify tracks: same title, and the first credited artist in theirs. */
function libraryMatches(refs: SpotifyTrackRef[], userId: string): Map<number, number> {
  const find = db.query(
    `SELECT id FROM tracks t WHERE t.missing = 0 AND ${inLibraryOf("t")} AND t.title = ? COLLATE NOCASE
        AND instr(lower(t.artist), lower(?)) > 0 LIMIT 1`,
  );
  const found = new Map<number, number>();
  for (const ref of refs) {
    const first = ref.artist.split(",")[0]?.trim();
    if (!first) continue;
    const row = find.get(userId, ref.title, first) as { id: number } | null;
    if (row) found.set(ref.position, row.id);
  }
  return found;
}

function spotifyPreviewTracks(data: SpotifyPlaylistData, userId: string): PreviewTrack[] {
  const matches = libraryMatches(
    data.tracks.map((t) => t.ref),
    userId,
  );
  return data.tracks.map(({ ref, previewUrl }) => {
    const trackId = matches.get(ref.position) ?? null;
    return {
      type: "song",
      title: ref.title,
      subtitle: ref.artist,
      artist: ref.artist,
      thumbnailUrl: null,
      videoId: null,
      playlistId: null,
      durationMs: ref.durationMs ?? 0,
      downloaded: trackId !== null,
      trackId,
      previewUrl,
    };
  });
}

// ---------------------------------------------------------------- YouTube

type J = any;

const YT_PLAYLIST_ID = /^[A-Za-z0-9_-]{2,120}$/;
const ytUrl = (id: string): string => `https://music.youtube.com/playlist?list=${id}`;

/** "50 songs" / "1,234 songs" in a subtitle → 50 / 1234. */
function songCountOf(text: string): number | null {
  const m = text.match(/(\d[\d,.]*)\s+(?:songs?|tracks?|videos?)/i);
  if (!m?.[1]) return null;
  const n = Number(m[1].replace(/[,.]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** The playlist cards of an InnerTube `search` response (a playlists filter); other result kinds are skipped. */
export function parseSearchPlaylists(data: unknown): PlaylistCardData[] {
  const out: PlaylistCardData[] = [];
  for (const node of collect(data, "musicResponsiveListItemRenderer")) {
    const item = node as J;
    const browseId: unknown = item?.navigationEndpoint?.browseEndpoint?.browseId;
    // playlists are browsed as "VL" + the watch playlist id; albums ("MPREb…") and artists are not
    if (typeof browseId !== "string" || !browseId.startsWith("VL")) continue;
    const id = browseId.slice(2);
    if (!YT_PLAYLIST_ID.test(id)) continue;
    const columns: J[] = Array.isArray(item?.flexColumns) ? item.flexColumns : [];
    const text = (i: number) => runsText(columns[i]?.musicResponsiveListItemFlexColumnRenderer?.text).trim();
    const title = text(0);
    if (!title) continue;
    const subtitle = text(1);
    out.push({
      source: "youtube",
      id,
      title,
      description: subtitle,
      coverUrl: bestThumb(item?.thumbnail),
      trackCount: songCountOf(subtitle),
      url: ytUrl(id),
    });
  }
  return out;
}

/** A playlist's browse page: its card (title and cover from the page's microformat) and every track. */
export function parsePlaylistBrowse(data: unknown, id: string): { card: PlaylistCardData; tracks: YtItem[] } | null {
  const tracks: YtItem[] = [];
  const seen = new Set<string>();
  for (const node of collect(data, "musicResponsiveListItemRenderer")) {
    const item = listItem(node as J);
    if (!item?.videoId || seen.has(item.videoId)) continue;
    seen.add(item.videoId);
    // a playlist page puts the length in its own column, not among the credits
    const fixed: J[] = Array.isArray((node as J)?.fixedColumns) ? (node as J).fixedColumns : [];
    const length = parseDurationText(runsText(fixed[0]?.musicResponsiveListItemFixedColumnRenderer?.text).trim());
    tracks.push({ ...item, type: "song", durationMs: item.durationMs || length || 0 });
  }
  if (tracks.length === 0) return null;
  const micro = (data as J)?.microformat?.microformatDataRenderer;
  const header = (collect(data, "musicResponsiveHeaderRenderer")[0] ?? {}) as J;
  const title = String(micro?.title ?? runsText(header.title)).trim();
  const coverUrl = bestThumb(micro?.thumbnail) ?? bestThumb(header.thumbnail);
  const sub = runsText(header.secondSubtitle);
  return {
    card: {
      source: "youtube",
      id,
      title: title || "YouTube playlist",
      description: "",
      coverUrl,
      trackCount: songCountOf(sub) ?? tracks.length,
      url: ytUrl(id),
    },
    tracks,
  };
}

async function searchPlaylists(query: string, kind: YoutubeShelf["kind"]): Promise<PlaylistCardData[] | null> {
  const { data } = await innertube("search", { query, params: decodeURIComponent(SEARCH_PARAMS[kind]) });
  if (!data) return null;
  const cards = parseSearchPlaylists(data);
  return cards.length > 0 ? cards : null;
}

function youtubeSearch(query: string, kind: YoutubeShelf["kind"]): Promise<PlaylistCardData[] | null> {
  return cached(`dp:ytsearch:${kind}:${query}`, PLAYLIST_TTL_MS, () => searchPlaylists(query, kind));
}

function youtubePlaylist(id: string): Promise<{ card: PlaylistCardData; tracks: YtItem[] } | null> {
  return cached(`dp:youtube:${id}`, PLAYLIST_TTL_MS, async () => {
    const { data } = await innertube("browse", { browseId: `VL${id}` });
    return data ? parsePlaylistBrowse(data, id) : null;
  });
}

// ---------------------------------------------------------------- shelves

/** Hours: these lists barely move, and a visit must not wait on 50 requests. */
const PLAYLIST_TTL_MS = Math.max(DISCOVER_CACHE_TTL_MS, 6 * 3600_000);
const SHELF_CARDS = 20;

/** Run `fn` over `items`, at most `limit` at a time, results in order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function spotifyShelves(): Promise<PlaylistShelfData[]> {
  const entries = SPOTIFY_SHELVES.flatMap((s) => s.playlists);
  const loaded = new Map<string, SpotifyPlaylistData | null>();
  const results = await mapLimit(entries, 8, async (entry) => [entry.id, await spotifyPlaylist(entry.id)] as const);
  for (const [id, data] of results) loaded.set(id, data);
  return SPOTIFY_SHELVES.map((shelf) => ({
    id: shelf.id,
    title: shelf.title,
    subtitle: shelf.subtitle,
    cards: shelf.playlists.flatMap((entry) => {
      const data = loaded.get(entry.id);
      return data ? [spotifyCard(data, entry)] : [];
    }),
  }));
}

async function youtubeShelves(): Promise<PlaylistShelfData[]> {
  const jobs = YOUTUBE_SHELVES.flatMap((shelf) => shelf.queries.map((query) => ({ shelf, query })));
  const found = await mapLimit(jobs, 4, async ({ shelf, query }) => ({ shelf, cards: (await youtubeSearch(query, shelf.kind)) ?? [] }));
  return YOUTUBE_SHELVES.map((shelf) => {
    // the queries' results take turns, so one query does not fill the whole shelf
    const lists = found.filter((f) => f.shelf === shelf).map((f) => f.cards);
    const cards: PlaylistCardData[] = [];
    for (let i = 0; cards.length < SHELF_CARDS && lists.some((l) => i < l.length); i++) {
      for (const l of lists) if (l[i]) cards.push(l[i] as PlaylistCardData);
    }
    return { id: shelf.id, title: shelf.title, subtitle: shelf.subtitle, cards: cards.slice(0, SHELF_CARDS) };
  });
}

/** The same playlist on a later shelf is left out there; shelves left empty are dropped. */
export function dedupeShelves(shelves: PlaylistShelfData[]): PlaylistShelfData[] {
  const seen = new Set<string>();
  const out: PlaylistShelfData[] = [];
  for (const shelf of shelves) {
    const cards = shelf.cards.filter((card) => {
      const key = `${card.source}:${card.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (cards.length > 0) out.push({ ...shelf, cards });
  }
  return out;
}

/**
 * Every popular-playlists shelf: Spotify's, then YouTube's. The two sources load side by side,
 * and one that throws or has nothing simply contributes no shelves.
 */
export async function popularPlaylistShelves(): Promise<PlaylistShelfData[]> {
  const [spotify, youtube] = await Promise.all([
    spotifyShelves().catch((err) => (log("discover-playlists", "spotify shelves failed:", (err as Error).message), [])),
    youtubeShelves().catch((err) => (log("discover-playlists", "youtube shelves failed:", (err as Error).message), [])),
  ]);
  return dedupeShelves([...spotify, ...youtube]);
}

// ---------------------------------------------------------------- one playlist

/** A playlist's card and tracks for the preview, marked with what the account already has. Null: unreachable. */
export async function playlistDetail(source: PlaylistSource, id: string, userId: string): Promise<PlaylistDetailData | null> {
  if (source === "spotify") {
    if (!SPOTIFY_ID.test(id)) return null;
    const data = await spotifyPlaylist(id);
    if (!data) return null;
    const entry = SPOTIFY_SHELVES.flatMap((s) => s.playlists).find((e) => e.id === id);
    return { playlist: spotifyCard(data, entry), tracks: spotifyPreviewTracks(data, userId), truncated: data.truncated };
  }
  if (!YT_PLAYLIST_ID.test(id)) return null;
  const data = await youtubePlaylist(id);
  if (!data) return null;
  const tracks = annotateItems(data.tracks, userId).map((t) => ({ ...t, previewUrl: null }));
  return { playlist: data.card, tracks, truncated: false };
}

/**
 * A YouTube playlist as an import source (POST /api/import/jobs { youtubePlaylistId }): the
 * same shape a Spotify list resolves to, so the usual job matches it and fills a library
 * playlist with the playlist's cover. Null: unreachable.
 */
export async function resolveYoutubePlaylist(id: string): Promise<ResolvedSpotifyPlaylist | null> {
  if (!YT_PLAYLIST_ID.test(id)) return null;
  const data = await youtubePlaylist(id);
  if (!data) return null;
  return {
    name: data.card.title,
    description: null,
    coverUrl: data.card.coverUrl,
    sourceUrl: data.card.url,
    source: "youtube",
    via: "pasted",
    truncated: false,
    tracks: data.tracks.map((t, position) => ({
      position,
      title: t.title,
      artist: t.artist,
      album: null,
      durationMs: t.durationMs > 0 ? t.durationMs : null,
      isrc: null,
    })),
  };
}

// ---------------------------------------------------------------- for one account's taste

/** Cards in the "Picked for your taste" shelf. */
const FOR_YOU_SIZE = 12;

/**
 * The same popular playlists, in this account's order: a "Picked for your taste" shelf of the
 * ones that name its genres goes first, and inside every shelf the fitting ones lead and the ones
 * naming a genre it never plays (pop, for a metal listener) trail. The headline charts shelf
 * moves down the page when the account does not play pop. Nothing changes before a taste is known.
 */
export function rankForTaste(shelves: PlaylistShelfData[], taste: Taste): PlaylistShelfData[] {
  if (taste.genres.length === 0) return shelves;
  const text = (card: PlaylistCardData) => `${card.title} ${card.description}`;
  const picks = shelves
    .flatMap((shelf) => shelf.cards)
    .map((card) => ({ card, score: tasteScore(text(card), taste) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, FOR_YOU_SIZE)
    .map((x) => x.card);
  const ranked = shelves.map((shelf) => {
    const cards = byTaste(shelf.cards, text, taste);
    const fit = Math.max(...cards.map((card) => tasteScore(text(card), taste)), -1);
    // the charts are pop: for an account that does not play it, they make way
    const order = shelf.id === "spotify-charts" && taste.confident && fit <= 0 ? 85 : shelf.order;
    return order === undefined ? { ...shelf, cards } : { ...shelf, cards, order };
  });
  const forYou: PlaylistShelfData[] =
    picks.length >= 3
      ? [{ id: "for-your-taste", title: "Picked for your taste", subtitle: `Playlists for ${taste.genres.slice(0, 3).map((g) => g.label.toLowerCase()).join(", ")}`, cards: picks, order: 21 }]
      : [];
  // a playlist shows on one shelf only: the picks keep theirs
  return dedupeShelves([...forYou, ...ranked]);
}

