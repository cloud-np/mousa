/**
 * The next song, fetched ahead into memory while this one plays.
 *
 * A song that is not downloaded streams from the server, and the next one used to be asked for
 * only once this one had ended. With the screen off that is the worst moment to need the
 * network: between two songs the phone keeps the app on a short leash (iOS suspends a page
 * moments after its audio stops, Android lets a silent page's network go), and the new request
 * either never got its answer — or was not even made, the server having been taken for
 * unreachable after a request failed in the background: the song was skipped as "not on this
 * device", and the music stopped until someone opened the app. A downloaded song never had
 * that problem: its file is open already, and the change of song needs nothing but memory.
 *
 * So while a song plays on this device, the one after it (in play order) is fetched whole and
 * kept as an object URL. The audio engine (audio.ts) plays it from there the moment this one
 * ends — in the same task, no network — and counts it as playable with the server out of reach.
 * This is not a download: nothing is stored, nothing shows as downloaded, and the copy goes once
 * the song has played (or the queue went elsewhere). At most two are held: the song playing
 * (when it came from here) and the next one.
 *
 * Nothing is fetched on a device that is not the one playing (a remote control), while paused,
 * with the server out of reach, for a song downloaded already (offline.ts has its copy ready),
 * or for a file too big to hold in memory — that one streams, as before.
 */
import { authHeaders, fetchWithTimeout, type PlayerState, type Track } from "./api.ts";
import { isReachable, onReachabilityChange } from "./connectivity.ts";
import { answeredSize, bodyComplete, isCached, mimeOf } from "./offline.ts";
import { pickAdjacent } from "./play-order.ts";
import { logPlayback } from "./playback-log.ts";

/** Files bigger than this are not held in memory (two may be at a time): they stream. */
export const MAX_PREFETCH_BYTES = 100 * 1024 * 1024;
/**
 * How long a song plays before the next one is fetched: the song that just started has the
 * connection to itself first, and a run of skips fetches nothing for the songs skipped past.
 */
let startDelayMs = 2_000;
/**
 * Waits before another attempt after a failure, one per attempt; then the song streams. Enough
 * of them to outlast a burst: iOS fails whatever is in flight when the screen locks.
 */
let retryDelaysMs = [5_000, 15_000, 30_000, 30_000, 30_000];
/** A fetch that receives nothing for this long is dropped and tried again. */
const STALL_TIMEOUT_MS = 30_000;
/** A copy let go lives this long more: the <audio> element may still be reading it. */
const REVOKE_DELAY_MS = 60_000;

// ---------------------------------------------------------------- pure parts

/**
 * The song to fetch ahead: the one that plays when the current one ends — the next in play
 * order whose file exists, round again with repeat all. None when nothing follows, when repeat
 * one plays this one again, when it is this very file again (the engine just seeks back), when
 * it is downloaded (`isStored`), or when it is too big to hold.
 */
export function prefetchTarget(state: PlayerState | null, isStored: (id: number) => boolean): Track | null {
  if (!state?.track || state.repeat === "one") return null;
  const next = pickAdjacent(state, (item) => !item.track.missing)?.item.track;
  if (!next || next.id === state.track.id || isStored(next.id)) return null;
  return next.fileSize > MAX_PREFETCH_BYTES ? null : next;
}

// ---------------------------------------------------------------- state

/** Copies held, by track id (object URLs). */
const ready = new Map<number, string>();
/** The one fetch under way. */
let inflight: { trackId: number; controller: AbortController } | null = null;
/** The song to fetch now, and since when (for startDelayMs). */
let target: Track | null = null;
let targetSince = 0;
/** Failed attempts at `target`, and when the next one may go. */
let failures = 0;
let retryAt = 0;
/** A failure that another attempt cannot mend (the file is gone, too big): the song streams. */
let givenUp = false;
/** What prefetchFor() last heard: the state, and whether this device makes the sound. */
let held: PlayerState | null = null;
let playingHere = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let started = false;

// ---------------------------------------------------------------- what the engine asks

/** A copy of this song fetched ahead, ready to play (synchronous: the engine swaps `src` in the same task). */
export function prefetchedUrl(trackId: number): string | null {
  return ready.get(trackId) ?? null;
}

/** That copy does not play (it would not decode): let it go now — the song streams instead. */
export function dropPrefetched(trackId: number): void {
  const url = ready.get(trackId);
  if (!url) return;
  ready.delete(trackId);
  URL.revokeObjectURL(url);
  if (target?.id === trackId) givenUp = true;
}

/**
 * The player moved (main.ts applyPlayer, after every state applied): fetch the song after the
 * current one when this device is the one that plays (`here`), and let go of every copy that
 * is neither playing nor next.
 */
export function prefetchFor(state: PlayerState | null, here: boolean): void {
  start();
  held = state;
  playingHere = here;
  const next = here ? prefetchTarget(state, isCached) : null;
  if (next?.id !== target?.id) {
    target = next;
    targetSince = Date.now();
    failures = 0;
    retryAt = 0;
    givenUp = false;
  } else if (next) {
    target = next;
  }
  const keep = new Set<number>();
  if (here && state?.track) keep.add(state.track.id);
  if (target) keep.add(target.id);
  for (const id of [...ready.keys()]) if (!keep.has(id)) release(id);
  if (inflight && inflight.trackId !== target?.id) abort();
  pump();
}

/** Test hook: shorter waits. */
export function setPrefetchDelays(delays: { startMs?: number; retryMs?: number[] }): void {
  if (delays.startMs !== undefined) startDelayMs = delays.startMs;
  if (delays.retryMs !== undefined) retryDelaysMs = delays.retryMs;
}

// ---------------------------------------------------------------- internals

function start(): void {
  if (started) return;
  started = true;
  onReachabilityChange((reachable) => {
    if (reachable) {
      // the network is back: no need to sit out a wait it caused
      retryAt = 0;
      pump();
    } else {
      abort();
    }
  });
}

/** Let go of a copy. Revoked later, and never while its song plays here (the element may be reading it). */
function release(trackId: number): void {
  const url = ready.get(trackId);
  if (!url) return;
  ready.delete(trackId);
  const revoke = (): void => {
    if (playingHere && held?.track?.id === trackId) setTimeout(revoke, REVOKE_DELAY_MS);
    else URL.revokeObjectURL(url);
  };
  setTimeout(revoke, REVOKE_DELAY_MS);
}

function abort(): void {
  const job = inflight;
  if (!job) return;
  // cleared first: the fetch, failing on the abort, then knows it was not its own fault
  inflight = null;
  job.controller.abort();
}

/** Start the fetch now if it is due, or look again once it is. */
function pump(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  const track = target;
  if (!track || givenUp || inflight || ready.has(track.id)) return;
  if (!playingHere || !held?.isPlaying || !isReachable()) return;
  const wait = Math.max(targetSince + startDelayMs, retryAt) - Date.now();
  if (wait > 0) {
    timer = setTimeout(pump, wait);
    return;
  }
  void fetchAhead(track);
}

async function fetchAhead(track: Track): Promise<void> {
  const controller = new AbortController();
  const job = { trackId: track.id, controller };
  inflight = job;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  const armStallTimer = (): void => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => controller.abort(), STALL_TIMEOUT_MS);
  };
  /** Another attempt later — or none, when it cannot help. */
  const failed = (why: string, final = false): void => {
    failures++;
    const delay = retryDelaysMs[failures - 1];
    if (final || delay === undefined) {
      givenUp = true;
      console.warn(`[mousa] could not fetch track ${track.id} ahead (${why}): it streams when it comes`);
      logPlayback("prefetch-gave-up", { track: track.id, why, attempts: failures });
      return;
    }
    logPlayback("prefetch-failed", { track: track.id, why, retryInMs: delay });
    retryAt = Date.now() + delay;
  };
  const startedAt = Date.now();
  try {
    armStallTimer();
    const res = await fetchWithTimeout(
      `/api/tracks/${track.id}/stream`,
      { headers: authHeaders(), credentials: "same-origin", cache: "no-store", signal: controller.signal },
      0,
    );
    if (inflight !== job) {
      void res.body?.cancel().catch(() => undefined);
      return;
    }
    const expected = answeredSize(res);
    if (res.status !== 200 || (expected !== null && expected > MAX_PREFETCH_BYTES)) {
      void res.body?.cancel().catch(() => undefined);
      // gone from the server: the engine finds that out (and skips it) when it comes up
      const gone = res.status === 404 || res.status === 410;
      failed(res.status === 200 ? "too big to hold" : `HTTP ${res.status}`, gone || res.status === 200);
      return;
    }
    const chunks: BlobPart[] = [];
    let received = 0;
    const reader = res.body?.getReader();
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.byteLength;
        if (received > MAX_PREFETCH_BYTES) {
          controller.abort();
          failed("too big to hold", true);
          return;
        }
        armStallTimer();
      }
    } else {
      const blob = await res.blob();
      chunks.push(blob);
      received = blob.size;
    }
    if (inflight !== job) return;
    if (!bodyComplete(received, expected)) {
      failed(`received ${received} of ${expected ?? "?"} bytes`);
      return;
    }
    ready.set(track.id, URL.createObjectURL(new Blob(chunks, { type: mimeOf(track) })));
    logPlayback("prefetch-ready", { track: track.id, bytes: received, ms: Date.now() - startedAt });
  } catch (err) {
    // let go meanwhile (the queue moved on, the server went out of reach): not its fault
    if (inflight !== job) return;
    failed((err as Error).message || String(err));
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    if (inflight === job) inflight = null;
    pump();
  }
}
