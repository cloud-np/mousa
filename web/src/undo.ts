/**
 * "Undo" after taking a song off a playlist or out of the queue: the toast that says so has a
 * button that puts it back where it was. The lists may have changed meanwhile (the next song
 * started, another device edited), so "where" is found again from the song that followed it.
 */
import { api, type PlayerState } from "./api.ts";

/** Where a song goes back into a playlist: in front of the one that followed it, else after the one before, else the end. */
export function putBack(ids: readonly number[], trackId: number, before: readonly number[]): number[] {
  const rest = ids.filter((id) => id !== trackId);
  const at = before.indexOf(trackId);
  if (at === -1) return [...rest, trackId];
  const place = (index: number) => [...rest.slice(0, index), trackId, ...rest.slice(index)];
  for (const id of before.slice(at + 1)) {
    const index = rest.indexOf(id);
    if (index !== -1) return place(index);
  }
  for (const id of before.slice(0, at).reverse()) {
    const index = rest.indexOf(id);
    if (index !== -1) return place(index + 1);
  }
  return [...rest, trackId];
}

/** Put a song back into a playlist whose songs were `before`. */
export async function restoreToPlaylist(playlistId: number, trackId: number, before: readonly number[]): Promise<void> {
  await api.addToPlaylist(playlistId, [trackId]);
  const now = (await api.playlist(playlistId)).tracks.map((track) => track.id);
  const order = putBack(now, trackId, before);
  if (order.some((id, i) => id !== now[i])) await api.reorderPlaylist(playlistId, order);
}

/** An entry taken out of the queue, and the one that followed it (its index once the entry was gone). */
export interface RemovedFromQueue {
  trackId: number;
  sessionId: string;
  /** the user had queued it: it goes back as one of the queued songs, else as part of the list */
  queued: boolean;
  follower: { index: number; trackId: number } | null;
}

/** What removing `index` from `before` took out; `after` is the server's answer. Null when it took nothing. */
export function removedFromQueue(before: PlayerState, after: PlayerState, index: number): RemovedFromQueue | null {
  const item = before.queue.find((q) => q.index === index);
  if (!item || after.queue.length >= before.queue.length) return null;
  const next = before.playOrder?.[before.playOrder.indexOf(index) + 1];
  const following = next === undefined ? undefined : before.queue.find((q) => q.index === next);
  return {
    trackId: item.track.id,
    sessionId: after.sessionId,
    queued: before.queued?.includes(index) ?? false,
    follower: following ? { index: following.index > index ? following.index - 1 : following.index, trackId: following.track.id } : null,
  };
}

/**
 * How to put it back, from the queue as it is now: added to play next, then moved in front of
 * the song that followed it. Null when it stays next: the follower is not to be found (the queue
 * was sorted, replaced, or has played past it).
 */
export function restorePlan(now: PlayerState, added: PlayerState, removed: RemovedFromQueue): { index: number; before: number | null } | null {
  const order = now.playOrder ?? [];
  const entry = added.playOrder?.[(added.playOrderIndex ?? -1) + 1];
  if (entry === undefined || now.sessionId !== removed.sessionId || !now.track) return null;
  if (added.queue.find((q) => q.index === entry)?.track.id !== removed.trackId) return null;
  // it was the last one
  if (!removed.follower) return { index: entry, before: null };
  const { index, trackId } = removed.follower;
  if (now.queue.find((q) => q.index === index)?.track.id !== trackId) return null;
  const at = order.indexOf(index);
  if (at <= (now.playOrderIndex ?? -1)) return null;
  // one more entry in front of it now
  const before = added.playOrder?.[at + 1];
  return before === undefined ? null : { index: entry, before };
}

/** Put a removed entry back into the queue. Answers the player's state after it. */
export async function restoreToQueue(removed: RemovedFromQueue): Promise<PlayerState> {
  const now = await api.player();
  const added = await api.queueAdd(removed.trackId, true);
  const move = restorePlan(now, added, removed);
  return move ? await api.queueMove(move.index, move.before, removed.trackId, removed.queued) : added;
}
