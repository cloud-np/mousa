/**
 * Rewind: an account's listening, Spotify Wrapped style — how much it played, its top songs,
 * artists and genres, when in the day and week it listens, its biggest day and longest streak.
 *
 * Read from `play_history` (one row per play, per account) and nothing else: only this
 * account's own plays, never anyone else's. Minutes are each play counted at the song's
 * length — a skipped song counts in full — so they are an estimate, and the page says so.
 *
 * Not shared with anyone yet: friends seeing each other's Rewind comes later.
 */
import { db, toTrack, type ExportTrack, type TrackRow } from "./db.ts";
import { genreLabel, knownGenres, queueGenreLookups, artistKey } from "./genres.ts";

export type RewindRange = "4w" | "6m" | "year" | "all";
export const REWIND_RANGES: readonly RewindRange[] = ["4w", "6m", "year", "all"];

const DAY_MS = 86_400_000;

export interface RewindTrack {
  track: ExportTrack;
  plays: number;
  minutes: number;
}

export interface RewindArtist {
  name: string;
  plays: number;
  minutes: number;
  /** Different songs of theirs played. */
  tracks: number;
  artUrl: string | null;
  thumbnailUrl: string | null;
}

export interface Rewind {
  range: RewindRange;
  /** The period, ms since epoch (from: the first play when the range is "all"). */
  from: number;
  to: number;
  totals: { plays: number; minutes: number; tracks: number; artists: number; days: number };
  topTracks: RewindTrack[];
  topArtists: RewindArtist[];
  /** Shares of the plays whose artist's genre is known; `genreCoverage` says how many those are. */
  topGenres: { id: string; label: string; share: number }[];
  genreCoverage: number;
  /** Plays per hour of the day (0 = midnight), in the viewer's time zone. */
  byHour: number[];
  /** Plays per day of the week, Monday first. */
  byWeekday: number[];
  /** Plays per day (4 weeks) or per month (longer ranges), oldest first. */
  timeline: { label: string; plays: number }[];
  timelineUnit: "day" | "month";
  topDay: { date: string; plays: number } | null;
  /** The longest run of days in a row with at least one play. */
  longestStreak: number;
  /** The first song of the period. */
  firstPlay: { track: ExportTrack; at: number } | null;
}

/** Where a range starts, in the viewer's local time (`tzOffsetMin` as Date#getTimezoneOffset gives it). */
export function rangeStart(range: RewindRange, now: number, tzOffsetMin: number): number {
  if (range === "4w") return now - 28 * DAY_MS;
  if (range === "6m") return now - 182 * DAY_MS;
  if (range === "year") {
    const local = new Date(now - tzOffsetMin * 60_000);
    return Date.UTC(local.getUTCFullYear(), 0, 1) + tzOffsetMin * 60_000;
  }
  return 0;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "2026-11-25" of a moment, in the viewer's local time. */
function localDate(at: number, tzOffsetMin: number): Date {
  return new Date(at - tzOffsetMin * 60_000);
}

function dayKey(d: Date): string {
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function monthKey(d: Date): string {
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
}

export function rewind(userId: string, range: RewindRange, options: { now?: number; tzOffsetMin?: number } = {}): Rewind {
  const now = options.now ?? Date.now();
  // a sane offset only (UTC-12 … UTC+14)
  const tz = Math.max(-840, Math.min(720, Math.trunc(options.tzOffsetMin ?? 0)));
  const start = rangeStart(range, now, tz);

  const plays = db
    .query(
      `SELECT h.track_id AS trackId, h.played_at AS at, t.artist AS artist, t.duration_ms AS durationMs
         FROM play_history h JOIN tracks t ON t.id = h.track_id
        WHERE h.user_id = ? AND h.played_at >= ? AND h.played_at <= ?
        ORDER BY h.played_at`,
    )
    .all(userId, start, now) as { trackId: number; at: number; artist: string; durationMs: number }[];

  const byTrack = new Map<number, { plays: number; ms: number }>();
  const byArtist = new Map<string, { name: string; plays: number; ms: number; tracks: Set<number> }>();
  const byDay = new Map<string, number>();
  const byMonth = new Map<string, number>();
  const byHour = Array.from({ length: 24 }, () => 0);
  const byWeekday = Array.from({ length: 7 }, () => 0);
  let totalMs = 0;

  for (const play of plays) {
    const ms = Math.max(0, play.durationMs || 0);
    totalMs += ms;
    const track = byTrack.get(play.trackId) ?? { plays: 0, ms: 0 };
    track.plays++;
    track.ms += ms;
    byTrack.set(play.trackId, track);
    if (play.artist) {
      const key = artistKey(play.artist);
      const artist = byArtist.get(key) ?? { name: play.artist, plays: 0, ms: 0, tracks: new Set<number>() };
      artist.plays++;
      artist.ms += ms;
      artist.tracks.add(play.trackId);
      byArtist.set(key, artist);
    }
    const local = localDate(play.at, tz);
    byHour[local.getUTCHours()]!++;
    byWeekday[(local.getUTCDay() + 6) % 7]!++;
    const day = dayKey(local);
    byDay.set(day, (byDay.get(day) ?? 0) + 1);
    const month = monthKey(local);
    byMonth.set(month, (byMonth.get(month) ?? 0) + 1);
  }

  const topTrackIds = [...byTrack.entries()].sort((a, b) => b[1].plays - a[1].plays || b[1].ms - a[1].ms).slice(0, 50);
  const rows = topTrackIds.length
    ? (db.query(`SELECT * FROM tracks WHERE id IN (${topTrackIds.map(() => "?").join(",")})`).all(...topTrackIds.map(([id]) => id)) as TrackRow[])
    : [];
  const trackById = new Map(rows.map((r) => [r.id, toTrack(r)]));
  const topTracks = topTrackIds
    .map(([id, s]) => {
      const track = trackById.get(id);
      return track ? { track: { ...track, playCount: s.plays }, plays: s.plays, minutes: Math.round(s.ms / 60_000) } : null;
    })
    .filter((t): t is RewindTrack => t !== null);

  const artistsRanked = [...byArtist.values()].sort((a, b) => b.plays - a.plays || b.ms - a.ms);
  const picture = db.query(
    `SELECT * FROM tracks WHERE artist = ? COLLATE NOCASE AND (cover_path IS NOT NULL OR thumbnail_url IS NOT NULL)
      ORDER BY cover_path IS NULL, id DESC LIMIT 1`,
  );
  const topArtists = artistsRanked.slice(0, 20).map((a) => {
    // their most played song of the period with a picture, else any of theirs
    const best = [...a.tracks].map((id) => trackById.get(id)).find((t) => t && (t.artUrl || t.thumbnailUrl));
    const row = best ? null : (picture.get(a.name) as TrackRow | null);
    const art = best ?? (row ? toTrack(row) : null);
    return {
      name: a.name,
      plays: a.plays,
      minutes: Math.round(a.ms / 60_000),
      tracks: a.tracks.size,
      artUrl: art?.artUrl ?? null,
      thumbnailUrl: art?.thumbnailUrl ?? null,
    };
  });

  // genres: each play counts for its artist's genres
  const names = artistsRanked.map((a) => a.name);
  const known = knownGenres(names);
  queueGenreLookups(names.slice(0, 60).filter((n) => !known.has(artistKey(n))));
  const genreSums: Record<string, number> = {};
  let genrePlays = 0;
  for (const artist of artistsRanked) {
    const genres = known.get(artistKey(artist.name));
    if (!genres || Object.keys(genres).length === 0) continue;
    genrePlays += artist.plays;
    for (const [id, share] of Object.entries(genres)) genreSums[id] = (genreSums[id] ?? 0) + share * artist.plays;
  }
  const topGenres = genrePlays
    ? Object.entries(genreSums)
        .map(([id, sum]) => ({ id, label: genreLabel(id), share: sum / genrePlays }))
        .filter((g) => g.share >= 0.01)
        .sort((a, b) => b.share - a.share)
        .slice(0, 8)
    : [];

  const first = plays[0];
  const from = range === "all" ? (first?.at ?? now) : start;
  const timelineUnit: Rewind["timelineUnit"] = range === "4w" ? "day" : "month";
  const timeline = buildTimeline(timelineUnit, from, now, tz, timelineUnit === "day" ? byDay : byMonth);

  let topDay: Rewind["topDay"] = null;
  for (const [date, n] of byDay) if (!topDay || n > topDay.plays) topDay = { date, plays: n };

  return {
    range,
    from,
    to: now,
    totals: {
      plays: plays.length,
      minutes: Math.round(totalMs / 60_000),
      tracks: byTrack.size,
      artists: byArtist.size,
      days: byDay.size,
    },
    topTracks,
    topArtists,
    topGenres,
    genreCoverage: plays.length ? genrePlays / plays.length : 0,
    byHour,
    byWeekday,
    timeline,
    timelineUnit,
    topDay,
    longestStreak: longestStreak([...byDay.keys()]),
    firstPlay: first ? firstPlayOf(first, trackById) : null,
  };
}

function firstPlayOf(play: { trackId: number; at: number }, known: Map<number, ExportTrack>): Rewind["firstPlay"] {
  const cached = known.get(play.trackId);
  if (cached) return { track: cached, at: play.at };
  const row = db.query("SELECT * FROM tracks WHERE id = ?").get(play.trackId) as TrackRow | null;
  return row ? { track: toTrack(row), at: play.at } : null;
}

/** Every day (or month) of the period, the empty ones included, so the chart has no gaps. */
function buildTimeline(unit: "day" | "month", from: number, to: number, tz: number, counts: Map<string, number>): { label: string; plays: number }[] {
  const out: { label: string; plays: number }[] = [];
  const start = localDate(from, tz);
  const end = localDate(to, tz);
  if (unit === "day") {
    const cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
    while (cursor <= end && out.length < 400) {
      const key = dayKey(cursor);
      out.push({ label: key, plays: counts.get(key) ?? 0 });
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    return out;
  }
  const cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
  while (cursor <= end && out.length < 240) {
    const key = monthKey(cursor);
    out.push({ label: key, plays: counts.get(key) ?? 0 });
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return out;
}

/** The longest run of consecutive days among "YYYY-MM-DD" keys. */
export function longestStreak(days: string[]): number {
  if (days.length === 0) return 0;
  const sorted = [...new Set(days)].map((d) => Date.parse(`${d}T00:00:00Z`) / DAY_MS).sort((a, b) => a - b);
  let best = 1;
  let run = 1;
  for (let i = 1; i < sorted.length; i++) {
    run = sorted[i]! - sorted[i - 1]! === 1 ? run + 1 : 1;
    best = Math.max(best, run);
  }
  return best;
}
