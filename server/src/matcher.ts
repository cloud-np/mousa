/**
 * Match a Spotify track reference to the same music on YouTube.
 *
 * Candidates come from YouTube Music's catalogue first (its "songs" are the
 * official audio uploads) and plain YouTube search second, for tracks the
 * catalogue lacks.
 *
 * Signals, in order of trust:
 *   1. an official upload: a catalogue song or an "<Artist> - Topic" channel by that artist
 *   2. duration agreement with the Spotify duration
 *   3. title/artist token overlap (any script: Greek and Cyrillic fold onto Latin)
 *   4. penalties for covers/karaoke/live/remix/sped-up uploads, and for any
 *      bracketed qualifier ("(Drumless Edition)", "(Live Session)") the
 *      Spotify title does not have
 *
 * The score is deliberately conservative: anything under MATCH_THRESHOLD is
 * reported as "ambiguous" so the user picks from `alternatives` instead of the
 * importer silently downloading a karaoke version. A junk word or a title that
 * does not cover the Spotify title keeps a candidate under the threshold however
 * well everything else fits.
 */
import { MATCH_CANDIDATES } from "./config.ts";
import { foldText, foldToken, JUNK_WORDS, junkIn, normalize, plain, tokenOverlap, tokens } from "./util.ts";
import { searchYouTubeFlatDetailed } from "./ytdlp.ts";
import { searchYtMusicSongsDetailed } from "./ytmusic.ts";
import type { SearchResult, SpotifyTrackRef } from "./types.ts";

export const MATCH_THRESHOLD = 0.6;

/** Kept as an alias: the junk-word list is shared with the search ranking. */
const BAD_WORDS = JUNK_WORDS;

const WEIGHT = {
  title: 0.45,
  artist: 0.25,
  channel: 0.25,
  durationExact: 0.3,
  durationClose: 0.15,
  artistTrack: 0.05,
  junk: 0.3,
  qualifier: 0.15,
};

/** Without this much of the title, a candidate is another song however well the rest fits. */
const MIN_TITLE_COVERAGE = 0.5;

/** Bracket words that describe packaging or a harmless re-release, not a different recording. */
const BENIGN_QUALIFIERS = new Set([
  "official", "music", "video", "audio", "lyric", "lyrics", "visualizer", "visualiser", "hd", "hq", "4k", "mv",
  "explicit", "clean", "remaster", "remastered", "remasterizado", "radio", "edit", "single", "album", "version",
  "original", "mono", "stereo", "bonus", "track", "deluxe", "oficial", "videoclip", "clip", "letra", "paroles",
  "testo", "release", "premiere", "στιχοι", "βιντεο", "βιντεοκλιπ", "επισημο",
]);

/** Bracket groups that credit people or a source rather than name a version. */
const CREDIT_GROUP = /^\s*(?:feat|ft|featuring|with|prod|produced|from|de|aus|από|απο)(?![\p{L}\p{N}])/u;

export interface ScoredCandidate {
  result: SearchResult;
  /** 0..1, capped — this is what the UI shows and what the threshold uses. */
  confidence: number;
  /** Uncapped total, used only to rank candidates that all saturate. */
  raw: number;
  rejected: boolean;
  reason?: string;
}

/** Folded, space-free key: "The Weeknd" / "TheWeekndVEVO" / "Θεοδωράκης" compare as one. */
function squash(name: string): string {
  return foldText(name).replace(/ /g, "");
}

/** Every credited name of a Spotify artist string, plus the whole string. */
function artistKeys(artist: string): string[] {
  const parts = artist.split(/\s*(?:,|&|\+|\s+x\s+|\s+and\s+|\s+feat\.?\s+|\s+ft\.?\s+|\s+with\s+)\s*/i);
  return [...new Set([artist, ...parts].map(squash).filter((key) => key.length >= 2))];
}

/** Does `name` (a channel or a credited artist) name one of the reference's artists? */
function namesArtist(refArtist: string, name: string | null | undefined): boolean {
  if (!refArtist.trim() || !name) return false;
  const have = squash(name.replace(/\s*-\s*Topic$/i, "").replace(/\s*vevo$/i, ""));
  if (have.length < 2) return false;
  return artistKeys(refArtist).some(
    (want) => have === want || (want.length >= 4 && have.includes(want)) || (have.length >= 4 && want.includes(have)),
  );
}

/** Spotify's "Title - Remastered 2011" / "Title - From 'Film'": the song is the part before the dash. */
function coreTitle(title: string): string {
  return title.split(/\s[-–—]\s/)[0]?.trim() || title;
}

/** Share of the reference title the candidate title carries (falls back to a phrase check for "Me", "It"). */
function titleCoverage(refTitle: string, candTitle: string): number {
  const want = tokens(refTitle);
  if (want.length > 0) return tokenOverlap(want, tokens(candTitle));
  const phrase = foldText(refTitle);
  return phrase && ` ${foldText(candTitle)} `.includes(` ${phrase} `) ? 1 : 0;
}

/**
 * Bracketed qualifiers on the candidate that the reference cannot explain:
 * "(Drumless Edition)", "(Live Session)", "(Taylor's Version)" when Spotify's title
 * has none of those words. Packaging ("(Official Audio)"), credits ("(feat. X)",
 * "(From 'Barbie')") and years are fine; junk words are already penalised.
 */
function unexplainedQualifiers(ref: SpotifyTrackRef, candTitle: string, reference: string): number {
  const known = new Set([...tokens(ref.title), ...tokens(ref.artist), ...tokens(ref.album ?? "")].map(foldToken));
  let count = 0;
  for (const group of candTitle.matchAll(/[([]([^)\]]*)[)\]]/g)) {
    const inner = plain(group[1] ?? "");
    if (CREDIT_GROUP.test(inner) || junkIn(inner, reference).length > 0) continue;
    const words = tokens(inner).filter((t) => !BENIGN_QUALIFIERS.has(t) && !/^\d+$/.test(t));
    if (words.length > 0 && !words.every((w) => known.has(foldToken(w)))) count++;
  }
  return count;
}

export function scoreCandidate(ref: SpotifyTrackRef, candidate: SearchResult): ScoredCandidate {
  const candAll = tokens(`${candidate.title} ${candidate.artist} ${candidate.channel ?? ""}`);
  // The catalogue credits the primary artist and often leaves featured ones to the
  // title, so the first credited name carries most of the artist weight; otherwise a
  // lyric video spelling out "A, B, C - Song" outscores A's own upload.
  const primary = tokens(ref.artist.split(/\s*(?:,|&|\s+x\s+|\s+feat\.?\s+|\s+ft\.?\s+)\s*/i)[0] ?? "");
  const artistCoverage =
    primary.length > 0
      ? 0.7 * tokenOverlap(primary, candAll) + 0.3 * tokenOverlap(tokens(ref.artist), candAll)
      : tokenOverlap(tokens(ref.artist), candAll);

  const coverage = titleCoverage(ref.title, candidate.title);
  const core = coreTitle(ref.title);
  const coreCoverage = core === ref.title ? coverage : titleCoverage(core, candidate.title);

  let score = 0;
  score += coverage * WEIGHT.title;
  score += artistCoverage * WEIGHT.artist;

  // YouTube Music's own upload of this artist's track: a catalogue song (no channel
  // in InnerTube results) or a video on the artist's "- Topic" channel. Nothing is
  // official for a reference without an artist — any Topic upload would qualify.
  const isTopic = /-\s*topic$/i.test(candidate.channel ?? "");
  const catalogue = isTopic || (candidate.kind === "song" && !candidate.channel);
  const official = catalogue && (namesArtist(ref.artist, candidate.channel) || namesArtist(ref.artist, candidate.artist));
  if (official) {
    score += WEIGHT.channel + WEIGHT.artistTrack;
  } else if (!isTopic && namesArtist(ref.artist, candidate.channel)) {
    score += WEIGHT.channel * 0.8;
  }

  // duration agreement (only when both sides are known)
  let durationNote = "";
  if (ref.durationMs && candidate.durationMs) {
    const diff = Math.abs(ref.durationMs - candidate.durationMs);
    if (diff <= 4000) score += WEIGHT.durationExact;
    else if (diff <= 10_000) score += WEIGHT.durationClose;
    else if (diff > 25_000) {
      return { result: candidate, confidence: 0, raw: -1, rejected: true, reason: `duration off by ${Math.round(diff / 1000)}s` };
    }
    // nearer is better even inside a band: two uploads of one song differ by a second or two
    score -= (diff / 25_000) * 0.04;
    durationNote = ` (${Math.round(diff / 1000)}s off)`;
  }

  // Penalties look at the raw title, so "(HD Karaoke)" counts, and at the album as well
  // as the title, so a track from "MTV Unplugged" may be the unplugged recording.
  const reference = `${ref.title} ${ref.album ?? ""}`;
  const junk = junkIn(candidate.title, reference);
  if (junk.length > 0) score -= WEIGHT.junk + 0.1 * (junk.length - 1);
  score -= Math.min(2, unexplainedQualifiers(ref, candidate.title, reference)) * WEIGHT.qualifier;

  let confidence = Math.max(0, Math.min(1, score));
  // An official upload with the right length tops out at 1.3, so a penalty alone still
  // leaves a karaoke or Drumless upload "matched". Those are a different recording:
  // they may be offered, never picked unreviewed. Neither is another song entirely.
  if (junk.length > 0) confidence = Math.min(confidence, MATCH_THRESHOLD - 0.05);
  if (Math.max(coverage, coreCoverage) < MIN_TITLE_COVERAGE) confidence = Math.min(confidence, MATCH_THRESHOLD - 0.1);

  const notes = [official ? "official YT Music upload" : "", junk.length > 0 ? junk.join(", ") : ""].filter(Boolean);
  return {
    result: candidate,
    confidence,
    raw: score,
    rejected: false,
    reason: notes.length > 0 ? `${notes.join("; ")}${durationNote}` : durationNote.trim() || undefined,
  };
}

export interface MatchResult {
  match: SearchResult | null;
  confidence: number;
  alternatives: SearchResult[];
  /** true when the best candidate was clearly wrong (no usable match) */
  unmatched: boolean;
  /**
   * Set when nothing could be matched because the searches *failed* (HTTP 429, YouTube's
   * bot check, no network) rather than came back empty. Such a result says nothing about
   * the track, so it is never cached, and a batch import retries it later instead of
   * recording it as unmatched.
   */
  error?: string;
}

function dedupe(results: SearchResult[]): SearchResult[] {
  const seen = new Set<string>();
  return results.filter((r) => {
    if (seen.has(r.videoId)) return false;
    seen.add(r.videoId);
    return true;
  });
}

/**
 * Find the best YouTube match for a Spotify track.
 * `cache` short-circuits repeated lookups (same track in several playlists).
 */
export async function matchTrack(
  ref: SpotifyTrackRef,
  cache?: Map<string, MatchResult>,
): Promise<MatchResult> {
  const key = `${normalize(ref.artist)}|${normalize(ref.title)}|${ref.durationMs ?? 0}`;
  const cached = cache?.get(key);
  if (cached) return cached;

  const primaryQuery = [ref.artist, ref.title].filter(Boolean).join(" ").trim();
  // The catalogue holds the official audio; ytsearch adds uploads it does not carry.
  // Catalogue hits go first so they win the dedupe (same videoId as the Topic upload).
  const [songs, videos] = await Promise.all([
    searchYtMusicSongsDetailed(primaryQuery, MATCH_CANDIDATES).catch((err: unknown) => ({
      results: [] as SearchResult[],
      error: (err as Error)?.message ?? String(err),
    })),
    searchYouTubeFlatDetailed(primaryQuery, MATCH_CANDIDATES),
  ]);
  let candidates = dedupe([...songs.results, ...videos.results]);
  // Nothing found while a search failed is not "this track does not exist on YouTube":
  // report the failure, and do not hammer a rate-limited YouTube with the second pass.
  const failed = [songs.error, videos.error].filter((e): e is string => !!e);
  if (candidates.length === 0 && failed.length > 0) return searchFailure(failed);

  // Second pass helps with awkward titles ("Song (feat. X) - Radio Edit").
  if (candidates.length === 0) {
    const retry = await searchYouTubeFlatDetailed(`${ref.title} ${ref.artist}`, MATCH_CANDIDATES);
    if (retry.error) return searchFailure([retry.error]);
    candidates = retry.results;
  }

  const scored = candidates
    .map((c) => scoreCandidate(ref, c))
    .filter((c) => !c.rejected)
    // rank by the uncapped score so candidates that all saturate at 1.0 still order
    // correctly (official upload + matching duration first)
    .sort((a, b) => b.raw - a.raw);

  const best = scored[0];
  const alternatives = scored.slice(best ? 1 : 0, 6).map((c) => ({ ...c.result, score: c.confidence }));

  const result: MatchResult =
    best && best.confidence >= MATCH_THRESHOLD
      ? {
          match: { ...best.result, score: best.confidence },
          confidence: best.confidence,
          alternatives,
          unmatched: false,
        }
      : {
          match: null,
          confidence: best?.confidence ?? 0,
          alternatives: best ? [{ ...best.result, score: best.confidence }, ...alternatives] : [],
          unmatched: true,
        };

  cache?.set(key, result);
  return result;
}

function searchFailure(errors: string[]): MatchResult {
  return { match: null, confidence: 0, alternatives: [], unmatched: true, error: [...new Set(errors)].join("; ") };
}

/** Run matching over many tracks with bounded concurrency (yt-dlp is the bottleneck). */
export async function matchTracks(
  refs: SpotifyTrackRef[],
  concurrency = 3,
  onProgress?: (done: number, total: number) => void,
): Promise<Map<number, MatchResult>> {
  const results = new Map<number, MatchResult>();
  const cache = new Map<string, MatchResult>();
  let index = 0;
  let done = 0;

  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, refs.length)) }, async () => {
    while (true) {
      const current = index++;
      if (current >= refs.length) return;
      const ref = refs[current] as SpotifyTrackRef;
      try {
        results.set(ref.position, await matchTrack(ref, cache));
      } catch (err) {
        results.set(ref.position, searchFailure([(err as Error)?.message ?? String(err)]));
      }
      done++;
      onProgress?.(done, refs.length);
    }
  });

  await Promise.all(workers);
  return results;
}

export { BAD_WORDS };
