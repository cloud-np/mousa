/**
 * Match a Spotify track reference to the same music on YouTube.
 *
 * Signals, in order of trust:
 *   1. an official "<Artist> - Topic" channel (that IS the YouTube Music upload)
 *   2. duration agreement with the Spotify duration
 *   3. title/artist token overlap
 *   4. penalties for covers/karaoke/live/remix/sped-up uploads
 *
 * The score is deliberately conservative: anything under MATCH_THRESHOLD is
 * reported as "ambiguous" so the user picks from `alternatives` instead of the
 * importer silently downloading a karaoke version.
 */
import { MATCH_CANDIDATES } from "./config.ts";
import { JUNK_WORDS, normalize, tokenOverlap, tokens } from "./util.ts";
import { searchYouTubeFlat } from "./ytdlp.ts";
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
};

export interface ScoredCandidate {
  result: SearchResult;
  /** 0..1, capped — this is what the UI shows and what the threshold uses. */
  confidence: number;
  /** Uncapped total, used only to rank candidates that all saturate. */
  raw: number;
  rejected: boolean;
  reason?: string;
}

export function scoreCandidate(ref: SpotifyTrackRef, candidate: SearchResult): ScoredCandidate {
  const wantTitle = tokens(ref.title);
  const wantArtist = tokens(ref.artist);
  const candTitle = tokens(candidate.title);
  const candAll = tokens(`${candidate.title} ${candidate.artist} ${candidate.channel ?? ""}`);

  let score = 0;
  score += tokenOverlap(wantTitle, candTitle) * WEIGHT.title;
  score += tokenOverlap(wantArtist, candAll) * WEIGHT.artist;

  const channelNorm = normalize(candidate.channel ?? "");
  const artistNorm = normalize(ref.artist);
  const isTopic = /- topic$/.test((candidate.channel ?? "").toLowerCase());
  if (isTopic && (channelNorm.includes(artistNorm) || artistNorm.includes(channelNorm.replace(/ topic$/, "")))) {
    score += WEIGHT.channel;
  } else if (channelNorm && artistNorm && (channelNorm === artistNorm || channelNorm.includes(artistNorm))) {
    score += WEIGHT.channel * 0.8;
  } else if (candidate.kind === "song") {
    score += WEIGHT.channel * 0.5;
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
    durationNote = ` (${Math.round(diff / 1000)}s off)`;
  }

  // "Artist - Topic" is the strongest single signal that this is the real upload
  if (isTopic) score += WEIGHT.artistTrack;

  const candTitleNorm = normalize(candidate.title);
  const refTitleNorm = normalize(ref.title);
  for (const bad of BAD_WORDS) {
    if (candTitleNorm.includes(bad) && !refTitleNorm.includes(bad)) score -= 0.3;
  }

  return {
    result: candidate,
    confidence: Math.max(0, Math.min(1, score)),
    raw: score,
    rejected: false,
    reason: isTopic ? `official YT Music upload${durationNote}` : durationNote.trim() || undefined,
  };
}

export interface MatchResult {
  match: SearchResult | null;
  confidence: number;
  alternatives: SearchResult[];
  /** true when the best candidate was clearly wrong (no usable match) */
  unmatched: boolean;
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
  let candidates = await searchYouTubeFlat(primaryQuery, MATCH_CANDIDATES);

  // Second pass helps with awkward titles ("Song (feat. X) - Radio Edit").
  if (candidates.length === 0) {
    candidates = await searchYouTubeFlat(`${ref.title} ${ref.artist}`, MATCH_CANDIDATES);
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
      } catch {
        results.set(ref.position, { match: null, confidence: 0, alternatives: [], unmatched: true });
      }
      done++;
      onProgress?.(done, refs.length);
    }
  });

  await Promise.all(workers);
  return results;
}

export { BAD_WORDS };
