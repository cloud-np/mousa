/**
 * Play-order arithmetic shared by the audio engine, the download manager (offline.ts), the local
 * (offline) transport and the queue view. Pure functions over a PlayerState: no DOM, no
 * network, no imports beyond types — so any module can use them without a cycle.
 */
import type { PlayerState, QueueItem, Track } from "./api.ts";

/** Queue indices in the order they will actually play (shuffle included). */
export function playOrderOf(state: PlayerState): number[] | null {
  if (Array.isArray(state.playOrder) && state.playOrder.length > 0) return state.playOrder;
  // an older server sends no order: without shuffle that is plain queue order, with
  // shuffle the real order is unknown here
  if (state.shuffle) return null;
  return state.queue.map((item) => item.index);
}

/** Where in that order the current item is. */
export function playOrderIndexOf(state: PlayerState, order: number[]): number {
  if (typeof state.playOrderIndex === "number" && order[state.playOrderIndex] === state.queueIndex) {
    return state.playOrderIndex;
  }
  return order.indexOf(state.queueIndex);
}

/**
 * Walk the play order from the current item in direction `step` and return the first
 * queue item `playable` accepts — what the next (or previous) button lands on. `wrap` goes
 * round the end of the order (repeat all), and then the walk ends back on the current item:
 * with `wrap`, the current item itself is returned (if `playable` accepts it) whenever nothing
 * else qualifies — a one-item queue, or every other item unplayable. A caller that must move
 * away from it (the current track failed) has to exclude it in `playable`. Null when nothing
 * qualifies or the order is unknown.
 */
export function pickAdjacent(
  state: PlayerState,
  playable: (item: QueueItem) => boolean,
  { step = 1, wrap = state.repeat === "all" }: { step?: 1 | -1; wrap?: boolean } = {},
): { item: QueueItem; orderIndex: number } | null {
  const order = playOrderOf(state);
  if (!order || order.length === 0) return null;
  const at = playOrderIndexOf(state, order);
  const byIndex = new Map(state.queue.map((item) => [item.index, item]));
  const n = order.length;
  for (let k = 1; k <= n; k++) {
    let position = (at < 0 ? (step === 1 ? -1 : n) : at) + k * step;
    if (position < 0 || position >= n) {
      if (!wrap) return null;
      position = ((position % n) + n) % n;
    }
    const item = byIndex.get(order[position] as number);
    if (item && playable(item)) return { item, orderIndex: position };
  }
  return null;
}

/**
 * The tracks that will play after the current one, in play order, at most `limit` of them
 * (wrapping only with repeat all): each file once, and none whose file is missing. Used to
 * decide which copies to have ready — downloaded ones (offline.ts) and the songs fetched ahead
 * (prefetch.ts).
 */
export function upcomingTracks(state: PlayerState, limit: number): Track[] {
  const order = playOrderOf(state);
  if (!order || order.length === 0 || limit <= 0) return [];
  const at = playOrderIndexOf(state, order);
  const byIndex = new Map(state.queue.map((item) => [item.index, item]));
  const tracks: Track[] = [];
  const seen = new Set<number>();
  const n = order.length;
  for (let k = 1; k < n + 1 && tracks.length < limit; k++) {
    let position = at + k;
    if (position >= n) {
      if (state.repeat !== "all") break;
      position %= n;
    }
    if (position === at) break;
    const item = byIndex.get(order[position] as number);
    if (item && !item.track.missing && !seen.has(item.track.id)) {
      seen.add(item.track.id);
      tracks.push(item.track);
    }
  }
  return tracks;
}

/** The ids of upcomingTracks(). */
export function upcomingTrackIds(state: PlayerState, limit: number): number[] {
  return upcomingTracks(state, limit).map((track) => track.id);
}
