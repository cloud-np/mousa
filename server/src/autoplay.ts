/**
 * Autoplay: what plays once the queue runs out, so music never just stops.
 *
 * When the last song in an account's queue starts (repeat off, autoplay on), the player asks
 * a picker for more and appends them, the way Spotify carries on after an album. Adding them
 * as soon as the last song starts — not when it ends — lets the device that plays see what
 * comes next in good time, so the change of track is as quick as any other (the lock screen
 * on iOS must not wait for a round trip).
 *
 * The picker is a plain function so a smarter one (genre taste, popularity, similar artists)
 * can replace the random one without the player knowing.
 */
import { existsSync } from "node:fs";
import { db } from "./db.ts";
import { inLibraryOf } from "./library.ts";

export interface AutoplayRequest {
  userId: string;
  /** how many tracks to come back with (fewer is fine when the library is small) */
  count: number;
  /** tracks not to pick: what is already in the queue */
  exclude: ReadonlySet<number>;
}

/** Track ids to append, in the order they should play. */
export type AutoplayPicker = (request: AutoplayRequest) => number[];

/** Songs the account played this recently are not picked again while the library has others. */
const RECENT_PLAYS = 200;

/**
 * Random songs from the account's library, skipping what is queued and, while there is
 * enough else, what the account played lately. Only songs whose audio is on disk qualify.
 */
export const randomPicker: AutoplayPicker = ({ userId, count, exclude }) => {
  if (count <= 0) return [];
  const recent = new Set(
    (
      db
        .query("SELECT track_id FROM play_history WHERE user_id = ? ORDER BY played_at DESC LIMIT ?")
        .all(userId, RECENT_PLAYS) as { track_id: number }[]
    ).map((r) => r.track_id),
  );
  const picked: number[] = [];
  const taken = new Set<number>();
  // first pass avoids recent plays; a small library falls back to anything not queued
  for (const avoidRecent of [true, false]) {
    // oversample so the exclusions and missing files still leave enough
    const rows = db
      .query(`SELECT id, file_path FROM tracks t WHERE t.missing = 0 AND ${inLibraryOf("t")} ORDER BY RANDOM() LIMIT ?`)
      .all(userId, count * 4 + exclude.size + (avoidRecent ? recent.size : 0)) as { id: number; file_path: string }[];
    for (const { id, file_path } of rows) {
      if (picked.length >= count) return picked;
      if (taken.has(id) || exclude.has(id) || (avoidRecent && recent.has(id))) continue;
      if (!existsSync(file_path)) continue;
      taken.add(id);
      picked.push(id);
    }
  }
  return picked;
};

let picker: AutoplayPicker = randomPicker;

/** Swap the picker (a smarter algorithm, or a fixed one in tests). */
export function setAutoplayPicker(next: AutoplayPicker): void {
  picker = next;
}

export function pickAutoplay(request: AutoplayRequest): number[] {
  return picker(request);
}
