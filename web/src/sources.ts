/**
 * Where a song plays from on this device. This is the one rule that every part of the audio
 * engine (audio.ts) asks — a load, a reload, a stall, an error, the end of a song — and that
 * the local transport (local-player.ts) asks before it offers a song:
 *
 * 1. A copy ready in memory: the song's download (offline.ts), or the song fetched ahead while
 *    the one before it played (prefetch.ts). Instant, with no network at all.
 * 2. Else the server's stream, while the server is taken for reachable (connectivity.ts).
 * 3. Else a download whose copy is not open yet. Opening it is async, so the engine does that
 *    only where it can wait; offline it is the only way.
 * 4. Else nothing: the server is out of reach and the song is not on the device. It is skipped
 *    for one that is — and when none is, the engine waits on it for the server rather than
 *    stop (audio.ts waitForServer).
 *
 * The end of a song is where this matters most, and where it kept going wrong on phones. With
 * the screen off the system gives the app the least room at exactly that moment: iOS may
 * suspend a page moments after its audio stops, and a phone waking its radio and the tailnet
 * easily takes longer than the reachability probe waits — which then says "unreachable" for up
 * to a minute. A song that needed the network then never started, or was not even tried (rule
 * 4), and the music stopped until someone opened the app. So the next song is fetched ahead
 * (rule 1) and the change of song needs nothing but memory. docs/PLAYBACK.md has the whole
 * story, and how to read the playback log (playback-log.ts) when it happens again.
 */
import type { QueueItem } from "./api.ts";
import { canPlayItem } from "./audio-policy.ts";
import { isReachable } from "./connectivity.ts";
import { isCached, objectUrlFor } from "./offline.ts";
import { prefetchedUrl } from "./prefetch.ts";

/** A copy of the song this device can play at once, and which kind it is. */
export interface ReadyCopy {
  url: string;
  from: "download" | "prefetch";
}

/** Rule 1: a copy ready to play now (synchronous: the engine swaps `src` in the same task). */
export function readyCopy(trackId: number): ReadyCopy | null {
  const download = objectUrlFor(trackId);
  if (download) return { url: download, from: "download" };
  const fetched = prefetchedUrl(trackId);
  if (fetched) return { url: fetched, from: "prefetch" };
  return null;
}

/** The URL of readyCopy(), for the engine's loads. */
export function readyUrl(trackId: number): string | null {
  return readyCopy(trackId)?.url ?? null;
}

/** Rules 1–3: something to play this track from — a ready copy, the stream, or a download to open. */
export function hasSource(trackId: number): boolean {
  return readyCopy(trackId) !== null || isReachable() || isCached(trackId);
}

/**
 * Whether a queue item can play on this device right now: its file exists, and the device holds
 * a copy of it (downloaded, or fetched ahead) or can stream it. What the engine moves on to
 * when a song ends or fails, and what the local transport offers, offline.
 */
export function isPlayable(item: QueueItem): boolean {
  const id = item.track.id;
  return canPlayItem(item, isCached(id) || prefetchedUrl(id) !== null, isReachable());
}

/** Where a song would come from now, in a word, for the playback log. */
export function sourceName(trackId: number): "download" | "prefetch" | "stream" | "stored" | "none" {
  const copy = readyCopy(trackId);
  if (copy) return copy.from;
  if (isReachable()) return "stream";
  return isCached(trackId) ? "stored" : "none";
}
