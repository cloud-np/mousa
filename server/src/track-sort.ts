/**
 * Sorting a list of songs the way Spotify's "Sort by" does: title, artist, album, date added,
 * duration. Pure, no imports — the server sorts the queue with it (player.ts) and the web app
 * sorts the open playlist with it (store.ts), so both order songs the same way.
 *
 * The sort is stable: songs that compare equal keep the order they had. Blank fields (no
 * album) go last whichever way round.
 */

export type TrackSortKey = "title" | "artist" | "album" | "added" | "duration";

export interface TrackSort {
  by: TrackSortKey;
  /** the other way round from A–Z / oldest first / shortest first */
  desc: boolean;
}

export const TRACK_SORT_KEYS: readonly TrackSortKey[] = ["title", "artist", "album", "added", "duration"];

export function isTrackSortKey(value: unknown): value is TrackSortKey {
  return typeof value === "string" && (TRACK_SORT_KEYS as readonly string[]).includes(value);
}

/** The direction a key starts in when picked: newest first for the date added, as in Spotify. */
export function defaultDesc(by: TrackSortKey): boolean {
  return by === "added";
}

/** "Title", and the direction in words: "A–Z", "Newest first"… */
export function sortLabel(by: TrackSortKey): string {
  return { title: "Title", artist: "Artist", album: "Album", added: "Date added", duration: "Duration" }[by];
}

export function sortDirectionLabel({ by, desc }: TrackSort): string {
  if (by === "added") return desc ? "Newest first" : "Oldest first";
  if (by === "duration") return desc ? "Longest first" : "Shortest first";
  return desc ? "Z–A" : "A–Z";
}

export interface SortableTrack {
  title: string;
  artist?: string | null;
  album?: string | null;
  albumArtist?: string | null;
  discNumber?: number | null;
  trackNumber?: number | null;
  durationMs: number;
  addedAt: number;
}

// "track 2" before "track 10", case and accents ignored
const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

/** Text compared, blanks last (in either direction: `dir` is applied to filled ones only). */
function text(a: string | null | undefined, b: string | null | undefined, dir: number): number {
  const x = a?.trim() ?? "";
  const y = b?.trim() ?? "";
  if (!x || !y) return x ? -1 : y ? 1 : 0;
  return dir * collator.compare(x, y);
}

/** An album's own order: disc, then track number (songs without tags after the ones with). */
function albumOrder(a: SortableTrack, b: SortableTrack): number {
  const disc = (a.discNumber ?? 1) - (b.discNumber ?? 1);
  if (disc) return disc;
  const at = a.trackNumber ?? Number.MAX_SAFE_INTEGER;
  const bt = b.trackNumber ?? Number.MAX_SAFE_INTEGER;
  return at - bt;
}

function compare(a: SortableTrack, b: SortableTrack, { by, desc }: TrackSort): number {
  const dir = desc ? -1 : 1;
  switch (by) {
    case "title":
      return text(a.title, b.title, dir) || text(a.artist, b.artist, 1);
    // an artist's songs album by album, each album in its own order (Spotify's artist sort)
    case "artist":
      return text(a.artist, b.artist, dir) || text(a.album, b.album, 1) || albumOrder(a, b) || text(a.title, b.title, 1);
    case "album":
      return text(a.album, b.album, dir) || text(a.albumArtist || a.artist, b.albumArtist || b.artist, 1) || albumOrder(a, b) || text(a.title, b.title, 1);
    case "added":
      return dir * (a.addedAt - b.addedAt);
    case "duration":
      return dir * (a.durationMs - b.durationMs);
  }
}

/** The positions of `tracks` in sorted order (ties keep their order). */
export function sortedIndices(tracks: readonly SortableTrack[], sort: TrackSort): number[] {
  return tracks.map((_, i) => i).sort((i, j) => compare(tracks[i] as SortableTrack, tracks[j] as SortableTrack, sort) || i - j);
}
