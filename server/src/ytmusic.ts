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
import { JUNK_WORDS, log, normalize, parseDurationText, splitTitle, thumbFor, tokenOverlap, tokens } from "./util.ts";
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
      return config;
    } catch (err) {
      log("ytmusic", "innertube config failed:", (err as Error).message);
      return null;
    } finally {
      configPromise = null;
    }
  })();
  return configPromise;
}

async function innertubeSearch(query: string, params: string | null): Promise<unknown[] | null> {
  const cfg = await loadConfig();
  if (!cfg) return null;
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
      return null;
    }
    const data: unknown = await res.json();
    return collect(data, "musicResponsiveListItemRenderer");
  } catch (err) {
    log("ytmusic", "search failed:", (err as Error).message);
    return null;
  }
}

/** Recursively collect every value stored under `key`, in document order. */
function collect(node: unknown, key: string): unknown[] {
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
    return searchYouTubeFlat(trimmed, limit);
  }

  const songs: SearchResult[] = [];
  for (const raw of songsRaw ?? []) {
    const parsed = parseItem(raw as RawItem);
    if (parsed) songs.push({ ...parsed.result, kind: "song" });
  }
  const videos: SearchResult[] = [];
  for (const raw of videosRaw ?? []) {
    const parsed = parseItem(raw as RawItem);
    if (parsed && parsed.result.durationMs > 0) videos.push({ ...parsed.result, kind: "video" });
  }

  // A song already covered by a video hit would just be noise; keep songs dominant.
  const songIds = new Set(songs.map((s) => s.videoId));
  const merged = dedupe([...songs, ...videos.filter((v) => !songIds.has(v.videoId))]);

  // Rank by how much of the query each hit actually covers, split by field so a
  // lyrics re-upload whose *title* happens to contain the whole query cannot beat
  // the official catalogue song (whose title and artist are separate fields).
  const qTokens = tokens(trimmed);
  const qNorm = normalize(trimmed);
  for (const r of merged) {
    const titleCoverage = tokenOverlap(qTokens, tokens(r.title));
    const artistCoverage = tokenOverlap(qTokens, tokens(r.artist));
    const channelCoverage = tokenOverlap(qTokens, tokens(r.channel ?? ""));

    let score = titleCoverage * 0.5 + artistCoverage * 0.28 + channelCoverage * 0.12;
    // catalogue songs are the YouTube Music equivalent of "the real track"
    if (r.kind === "song") score += 0.18;
    if (qNorm && normalize(r.title) === qNorm) score += 0.15;
    if (qNorm && normalize(`${r.artist} ${r.title}`) === qNorm) score += 0.1;

    const titleNorm = normalize(r.title);
    for (const junk of JUNK_WORDS) {
      if (titleNorm.includes(junk) && !qNorm.includes(junk)) score -= 0.35;
    }

    r.score = Math.max(0, Math.min(1, score));
  }
  // Stable sort keeps YouTube Music's own relevance for genuine ties.
  merged.sort((a, b) => b.score - a.score);

  if (merged.length === 0) {
    log("ytmusic", "no innertube results, falling back to yt-dlp");
    return searchYouTubeFlat(trimmed, limit);
  }
  return merged.slice(0, limit);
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
