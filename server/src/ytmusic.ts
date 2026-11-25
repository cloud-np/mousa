/**
 * YouTube Music search via the public InnerTube endpoint (WEB_REMIX client).
 *
 * Why not yt-dlp search: extracting 10 search hits through yt-dlp takes ~40s
 * because it resolves every result individually. A single InnerTube POST returns
 * the whole result set in ~0.6s and is literally YouTube Music's own catalogue
 * (clean titles, real artist names, albums, durations).
 *
 * yt-dlp stays the fallback if this breaks (key rotation, layout change, offline).
 */
import { YTM_SEARCH, SEARCH_LIMIT } from "./config.ts";
import {
  foldText,
  foldToken,
  hasPhrase,
  junkIn,
  log,
  parseDurationText,
  splitTitle,
  thumbFor,
  tokenOverlap,
  tokens,
} from "./util.ts";
import type { SearchResult } from "./types.ts";
import { searchYouTubeFlat } from "./ytdlp.ts";

const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

/** YouTube Music's "songs only" and "videos only" search filters. */
const FILTER_SONGS = "EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D";
const FILTER_VIDEOS = "EgWKAQIQAWoKEAkQChAFEAMQBA%3D%3D";

interface InnertubeConfig {
  apiKey: string;
  clientVersion: string;
  fetchedAt: number;
}

let config: InnertubeConfig | null = null;
let configPromise: Promise<InnertubeConfig | null> | null = null;
/** Why the last config fetch failed, for searches that have to say why they could not run. */
let configError: string | null = null;

const CONFIG_TTL_MS = 6 * 60 * 60 * 1000;

async function loadConfig(): Promise<InnertubeConfig | null> {
  if (config && Date.now() - config.fetchedAt < CONFIG_TTL_MS) return config;
  if (configPromise) return configPromise;
  configPromise = (async () => {
    try {
      const res = await fetch("https://music.youtube.com/", {
        headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9" },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const html = await res.text();
      const key = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/)?.[1];
      const ver = html.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/)?.[1];
      if (!key || !ver) throw new Error("innertube config not found in page");
      config = { apiKey: key, clientVersion: ver, fetchedAt: Date.now() };
      configError = null;
      return config;
    } catch (err) {
      log("ytmusic", "innertube config failed:", (err as Error).message);
      configError = (err as Error).message;
      return null;
    } finally {
      configPromise = null;
    }
  })();
  return configPromise;
}

async function innertubeSearch(query: string, params: string | null): Promise<unknown[] | null> {
  return (await innertubeQuery(query, params)).items;
}

/** One InnerTube search: the raw result items, or (items null) the reason it could not run. */
async function innertubeQuery(query: string, params: string | null): Promise<{ items: unknown[] | null; error: string | null }> {
  const cfg = await loadConfig();
  if (!cfg) return { items: null, error: `YouTube Music is unreachable (${configError ?? "no client config"})` };
  const body = {
    context: {
      client: {
        clientName: "WEB_REMIX",
        clientVersion: cfg.clientVersion,
        hl: "en",
        gl: "US",
        userAgent: UA,
      },
    },
    query,
    ...(params ? { params } : {}),
  };
  try {
    const res = await fetch(
      `https://music.youtube.com/youtubei/v1/search?key=${cfg.apiKey}&prettyPrint=false`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      },
    );
    if (!res.ok) {
      log("ytmusic", `search HTTP ${res.status}`);
      return { items: null, error: `YouTube Music search answered HTTP ${res.status}` };
    }
    const data: unknown = await res.json();
    return { items: collect(data, "musicResponsiveListItemRenderer"), error: null };
  } catch (err) {
    log("ytmusic", "search failed:", (err as Error).message);
    return { items: null, error: `YouTube Music search failed: ${(err as Error).message}` };
  }
}

/**
 * Any other InnerTube call (`browse`, `next`) with the WEB_REMIX client context — used by
 * the Discover page (discover.ts). The raw JSON, or (data null) why it could not run.
 */
export async function innertubeCall(
  endpoint: "browse" | "next",
  payload: Record<string, unknown>,
  timeoutMs = 12_000,
): Promise<{ data: unknown; error: string | null }> {
  return innertubeRequest(endpoint, payload, timeoutMs);
}

/** The same with `search` too (a filtered search: Discover's popular playlists, discover-playlists.ts). */
export async function innertubeRequest(
  endpoint: "browse" | "next" | "search",
  payload: Record<string, unknown>,
  timeoutMs = 12_000,
): Promise<{ data: unknown; error: string | null }> {
  const cfg = await loadConfig();
  if (!cfg) return { data: null, error: `YouTube Music is unreachable (${configError ?? "no client config"})` };
  try {
    const res = await fetch(`https://music.youtube.com/youtubei/v1/${endpoint}?key=${cfg.apiKey}&prettyPrint=false`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9" },
      body: JSON.stringify({
        context: { client: { clientName: "WEB_REMIX", clientVersion: cfg.clientVersion, hl: "en", gl: "US", userAgent: UA } },
        ...payload,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { data: null, error: `YouTube Music ${endpoint} answered HTTP ${res.status}` };
    return { data: await res.json(), error: null };
  } catch (err) {
    log("ytmusic", `${endpoint} failed:`, (err as Error).message);
    return { data: null, error: `YouTube Music ${endpoint} failed: ${(err as Error).message}` };
  }
}

/** Recursively collect every value stored under `key`, in document order. */
export function collect(node: unknown, key: string): unknown[] {
  const out: unknown[] = [];
  const visit = (current: unknown): void => {
    if (Array.isArray(current)) {
      // arrays are ordered: visit them in order so results keep YouTube's ranking
      for (const item of current) visit(item);
    } else if (current && typeof current === "object") {
      for (const [k, v] of Object.entries(current as Record<string, unknown>)) {
        if (k === key) out.push(v);
        visit(v);
      }
    }
  };
  visit(node);
  return out;
}

const TYPE_WORDS = new Set(["Song", "Video", "Album", "Single", "EP", "Artist", "Playlist", "Profile"]);

interface Run {
  text?: string;
  navigationEndpoint?: {
    browseEndpoint?: { pageType?: string; browseId?: string };
    watchEndpoint?: { videoId?: string };
  };
}

interface RawItem {
  flexColumns?: { musicResponsiveListItemFlexColumnRenderer?: { text?: { runs?: Run[] } } }[];
  playlistItemData?: { videoId?: string };
  thumbnail?: { musicThumbnailRenderer?: { thumbnail?: { thumbnails?: { url?: string }[] } } };
  overlay?: unknown;
}

function textOf(item: RawItem): string | null {
  const runs = item.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs;
  const text = runs?.[0]?.text ?? runs?.map((r) => r.text ?? "").join("");
  return text?.trim() || null;
}

function subtitleRuns(item: RawItem): Run[] {
  const runs = item.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs;
  return Array.isArray(runs) ? runs : [];
}

function thumbOf(item: RawItem): string | null {
  const list = item.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails;
  if (!Array.isArray(list) || list.length === 0) return null;
  const url = list[list.length - 1]?.url; // last entry is the largest
  return url ? url.replace(/^http:/, "https:") : null;
}

function parseItem(item: RawItem): { result: SearchResult; itemType: string | null } | null {
  const videoId = item.playlistItemData?.videoId;
  const rawTitle = textOf(item);
  if (!videoId || !rawTitle) return null;

  const runs = subtitleRuns(item);
  let artist = "";
  let album: string | null = null;
  let durationMs = 0;
  let itemType: string | null = null;
  let viewCount: number | null = null;
  const artistParts: string[] = [];

  for (const run of runs) {
    const text = (run.text ?? "").trim();
    if (!text) continue;
    const pageType = run.navigationEndpoint?.browseEndpoint?.pageType;
    if (pageType === "MUSIC_PAGE_TYPE_ARTIST") {
      artistParts.push(text);
      continue;
    }
    if (pageType === "MUSIC_PAGE_TYPE_ALBUM" || pageType === "MUSIC_PAGE_TYPE_ALBUM_RELEASE") {
      album = text;
      continue;
    }
    const dur = parseDurationText(text);
    if (dur !== null) {
      durationMs = dur;
      continue;
    }
    const views = text.match(/^([\d.,]+[KMB]?)\s+views$/i);
    if (views) {
      viewCount = parseViewCount(views[1] as string);
      continue;
    }
    if (TYPE_WORDS.has(text)) {
      itemType = text;
      continue;
    }
  }
  // artists are separated by "&" runs; join what we found
  artist = artistParts.join(", ");
  if (!artist) {
    // fall back to the first non-noise subtitle run
    const first = runs.find((r) => {
      const t = (r.text ?? "").trim();
      return t && t !== "•" && t !== "&" && !TYPE_WORDS.has(t) && parseDurationText(t) === null;
    });
    artist = (first?.text ?? "").trim();
  }

  const kind: "song" | "video" = itemType === "Song" ? "song" : "video";
  const cleaned = splitTitle(rawTitle, null);
  return {
    result: {
      videoId,
      title: rawTitle,
      rawTitle,
      artist: artist || cleaned.artist,
      channel: null,
      durationMs,
      thumbnailUrl: thumbOf(item) ?? thumbFor(videoId),
      downloaded: false,
      trackId: null,
      viewCount,
      kind,
      score: 0,
    },
    itemType,
  };
}

function parseViewCount(text: string): number | null {
  const m = text.replace(/,/g, "").match(/^([\d.]+)\s*([KMB])?$/i);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  const mult = { k: 1e3, m: 1e6, b: 1e9 }[(m[2] ?? "").toLowerCase()] ?? 1;
  return Math.round(n * mult);
}

function dedupe(results: SearchResult[]): SearchResult[] {
  const seen = new Set<string>();
  const out: SearchResult[] = [];
  for (const r of results) {
    if (seen.has(r.videoId)) continue;
    seen.add(r.videoId);
    out.push(r);
  }
  return out;
}

/** Parse one InnerTube result list, keeping only playable hits of the given kind. */
function parseList(raw: unknown[] | null, kind: "song" | "video"): SearchResult[] {
  const out: SearchResult[] = [];
  for (const item of raw ?? []) {
    const parsed = parseItem(item as RawItem);
    if (!parsed) continue;
    // a "video" with no duration is a live stream or an upcoming premiere
    if (kind === "video" && parsed.result.durationMs <= 0) continue;
    out.push({ ...parsed.result, kind });
  }
  return out;
}

/**
 * YouTube Music's catalogue songs for a query, in YouTube's own order and unranked.
 * These are the official "Art Track" uploads (the same videos as "<Artist> - Topic"),
 * which is what the Spotify matcher wants first. null when InnerTube is unavailable.
 */
export async function searchYtMusicSongs(query: string, limit = 10): Promise<SearchResult[] | null> {
  const { results, error } = await searchYtMusicSongsDetailed(query, limit);
  return error ? null : results;
}

/** The same, with the reason when the search could not run (rate limit, network) instead of null. */
export async function searchYtMusicSongsDetailed(
  query: string,
  limit = 10,
): Promise<{ results: SearchResult[]; error: string | null }> {
  const trimmed = query.trim();
  if (!trimmed) return { results: [], error: null };
  const { items, error } = await innertubeQuery(trimmed, FILTER_SONGS);
  if (items === null) return { results: [], error: error ?? "YouTube Music search failed" };
  return { results: dedupe(parseList(items, "song")).slice(0, limit), error: null };
}

/** Past this an upload is a mix, a full album or a live set, unless the query asks for one. */
const LONG_UPLOAD_MS = 15 * 60_000;
const LONG_OK = ["album", "mix", "live", "set", "concert", "hour", "hours", "playlist", "compilation", "medley"];

/**
 * Rank search hits by how well they answer the query. Used for InnerTube results
 * and the yt-dlp fallback alike, so both come back in the same order of quality.
 *
 * Coverage is joint: a query word counts wherever it appears, so "radiohead" is
 * covered by a catalogue song's *artist* just as by a lyric video's *title*. The
 * catalogue bonus then decides, and an exact answer (the whole title, or the
 * artist's own name) adds a little more. Scores are 0..1 for display; the order
 * comes from the uncapped value.
 */
export function rankResults(query: string, results: SearchResult[]): SearchResult[] {
  const qTokens = tokens(query);
  const qKeys = new Set(qTokens.map(foldToken));
  const qFold = foldText(query);
  const scored = results.map((r, index) => {
    const titleTokens = tokens(r.title);
    const credited = r.artist.split(/\s*(?:,|&|\s+x\s+|\s+and\s+)\s*/i).filter(Boolean);
    const channel = (r.channel ?? "").replace(/\s*-\s*Topic$/i, "");
    const coverage = tokenOverlap(qTokens, [...titleTokens, ...tokens(r.artist), ...tokens(channel)]);

    let score = coverage * 0.55;
    // catalogue songs are the YouTube Music equivalent of "the real track"
    if (r.kind === "song") score += 0.25;
    if (coverage === 1 && qFold) {
      const namesTitle = titleTokens.length > 0 && titleTokens.every((t) => qKeys.has(foldToken(t)));
      const isArtist = [r.artist, ...credited, channel].some((name) => name && foldText(name) === qFold);
      if (namesTitle || isArtist) score += 0.1;
    }

    const junk = junkIn(r.title, query);
    if (junk.length > 0) score -= 0.35 + 0.1 * (junk.length - 1);
    if (r.durationMs > LONG_UPLOAD_MS && !LONG_OK.some((word) => hasPhrase(query, word))) score -= 0.3;
    // Shorts and clips (a real song under a minute shows up as a catalogue song instead),
    // and hashtag-stuffed titles, which are Shorts whatever their length
    if (r.kind === "video" && r.durationMs > 0 && r.durationMs <= 60_000) score -= 0.15;
    else if (r.kind === "video" && (r.title.match(/#[\p{L}\p{N}_]+/gu)?.length ?? 0) >= 2) score -= 0.15;
    return { result: r, score, index };
  });
  // ties keep the incoming order (YouTube Music's own relevance)
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map(({ result, score }) => ({ ...result, score: Math.max(0, Math.min(1, score)) }));
}

/**
 * Search YouTube Music. Returns catalogue songs first, then matching videos.
 * Never throws: falls back to a yt-dlp search when InnerTube is unavailable.
 */
export async function searchYtMusic(query: string, limit = SEARCH_LIMIT): Promise<SearchResult[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const [songsRaw, videosRaw] = await Promise.all([
    innertubeSearch(trimmed, FILTER_SONGS),
    innertubeSearch(trimmed, FILTER_VIDEOS),
  ]);

  if (songsRaw === null && videosRaw === null) {
    log("ytmusic", "falling back to yt-dlp search");
    return rankResults(trimmed, await searchYouTubeFlat(trimmed, limit));
  }

  const songs = parseList(songsRaw, "song");
  const videos = parseList(videosRaw, "video");

  // A song already covered by a video hit would just be noise; keep songs dominant.
  const songIds = new Set(songs.map((s) => s.videoId));
  const merged = dedupe([...songs, ...videos.filter((v) => !songIds.has(v.videoId))]);

  if (merged.length === 0) {
    log("ytmusic", "no innertube results, falling back to yt-dlp");
    return rankResults(trimmed, await searchYouTubeFlat(trimmed, limit));
  }
  return rankResults(trimmed, merged).slice(0, limit);
}

/** Search suggestions for the typeahead. Best-effort: [] on any failure. */
export async function suggest(query: string): Promise<string[]> {
  const cfg = await loadConfig();
  if (!cfg || !query.trim()) return [];
  try {
    const res = await fetch(
      `https://music.youtube.com/youtubei/v1/music/get_search_suggestions?key=${cfg.apiKey}&prettyPrint=false`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": UA },
        body: JSON.stringify({
          context: { client: { clientName: "WEB_REMIX", clientVersion: cfg.clientVersion, hl: "en", gl: "US" } },
          input: query,
        }),
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!res.ok) return [];
    const data: unknown = await res.json();
    const suggestions: string[] = [];
    for (const node of collect(data, "searchSuggestionRenderer")) {
      const runs = (node as { suggestion?: { runs?: { text?: string }[] } }).suggestion?.runs;
      const text = runs?.map((r) => r.text ?? "").join("").trim();
      if (text && !suggestions.includes(text)) suggestions.push(text);
      if (suggestions.length >= 10) break;
    }
    return suggestions;
  } catch {
    return [];
  }
}

/** Exposed for diagnostics: does the InnerTube path currently work? */
export async function ytMusicHealthy(): Promise<boolean> {
  const cfg = await loadConfig();
  if (!cfg) return false;
  const items = await innertubeSearch("test", null);
  return items !== null;
}

export { YTM_SEARCH };
