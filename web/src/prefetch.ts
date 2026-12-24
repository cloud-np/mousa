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
 * So while a song plays on this device, the songs after it (in play order: the next one, then
 * the one after that) are fetched whole and kept as object URLs. The audio engine (audio.ts)
 * plays the next one from there the moment this one ends — in the same task, no network — and
 * counts it as playable with the server out of reach. The second one is the slack: a phone
 * between two networks, in a lift or a tunnel is without the server for longer than the rest of
 * one song, and with one song held the music stopped at the end of it. This is not a download:
 * nothing is stored, nothing shows as downloaded, and a copy goes once its song has played (or
 * the queue went elsewhere). At most three are held: the song playing (when it came from here)
 * and the two after it.
 *
 * A fetch that fails is tried again for as long as its song is still coming up: on a phone the
 * failures come in bursts (the screen locking, a network handover), and a song given up on had
 * to stream at the worst moment after all. What had arrived is kept, and the next attempt asks
 * for the rest only (a Range request) — a big file on a poor connection would otherwise start
 * over each time, and never arrive.
 *
 * Nothing is fetched on a device that is not the one playing (a remote control), while paused,
 * with the server out of reach, for a song downloaded already (offline.ts has its copy ready),
 * or for a file too big to hold in memory — that one streams, as before.
 */
import { authHeaders, fetchWithTimeout, type PlayerState, type Track } from "./api.ts";
import { isReachable, noteHeard, onReachabilityChange } from "./connectivity.ts";
import { answeredSize, bodyComplete, isCached, isNotAudio, mimeOf } from "./offline.ts";
import { upcomingTracks } from "./play-order.ts";
import { logPlayback } from "./playback-log.ts";

/** Files bigger than this are not held in memory: they stream. */
export const MAX_PREFETCH_BYTES = 100 * 1024 * 1024;
/** How many songs after the one playing are fetched ahead. */
export const PREFETCH_AHEAD = 2;
/**
 * What the songs fetched ahead may weigh together. The next one always fits (it is at most
 * MAX_PREFETCH_BYTES); the one after it only comes along while both stay under this.
 */
export const MAX_AHEAD_BYTES = MAX_PREFETCH_BYTES;
/**
 * How long a song plays before the next one is fetched: the song that just started has the
 * connection to itself first, and a run of skips fetches nothing for the songs skipped past.
 */
let startDelayMs = 2_000;
/** …and has made a sound (songSounds): on a slow link the two would share it, and both come late. */
let sounds = true;
/**
 * Waits before another attempt after a failure, one per attempt; from then on the last one,
 * for as long as the song is still coming up. iOS fails whatever is in flight when the screen
 * locks, and a phone changing networks fails a few in a row.
 */
let retryDelaysMs = [5_000, 15_000, 30_000];
/** A fetch that receives nothing for this long is dropped and tried again. */
const STALL_TIMEOUT_MS = 30_000;
/** A copy let go lives this long more: the <audio> element may still be reading it. */
const REVOKE_DELAY_MS = 60_000;

// ---------------------------------------------------------------- pure parts

/**
 * The songs to fetch ahead, soonest first: of the PREFETCH_AHEAD songs that play after the
 * current one (in play order, files that exist, round again with repeat all), those the device
 * has no copy of yet. None when nothing follows or when repeat one plays this one again. Left
 * out: this very file coming up again (the engine just seeks back), a downloaded song
 * (`isStored`: its copy is ready), a file too big to hold, and a second song that would take
 * the two over MAX_AHEAD_BYTES.
 */
export function prefetchTargets(state: PlayerState | null, isStored: (id: number) => boolean): Track[] {
  if (!state?.track || state.repeat === "one") return [];
  const targets: Track[] = [];
  let bytes = 0;
  for (const next of upcomingTracks(state, PREFETCH_AHEAD)) {
    if (next.id === state.track.id || isStored(next.id)) continue;
    if (next.fileSize > MAX_PREFETCH_BYTES || bytes + next.fileSize > MAX_AHEAD_BYTES) continue;
    bytes += next.fileSize;
    targets.push(next);
  }
  return targets;
}

// ---------------------------------------------------------------- state

/** Copies held, by track id (object URLs). */
const ready = new Map<number, string>();
/** The one fetch under way. */
let inflight: { trackId: number; controller: AbortController; aside?: boolean } | null = null;
/** The songs to fetch now, soonest first. */
let targets: Track[] = [];
/** The song playing when they were last worked out, and since when (for startDelayMs). */
let currentId: number | null = null;
let currentSince = 0;
/** Per song still coming up: failed attempts, when the next one may go, and whether another can help at all. */
const attempts = new Map<number, { failures: number; retryAt: number; givenUp: boolean }>();
/**
 * The part of a song that arrived before its fetch failed, to go on from (a Range request).
 * `etag` is the file it is a part of: the server sends the whole file again if that changed.
 */
let partial: { trackId: number; etag: string; chunks: BlobPart[]; bytes: number } | null = null;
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
  attemptsOf(trackId).givenUp = true;
}

/**
 * The player moved (main.ts applyPlayer, after every state applied): fetch the songs after the
 * current one when this device is the one that plays (`here`), and let go of every copy that
 * is neither playing nor coming up. `starting`: the current one has yet to make a sound (the
 * engine says when it does: songSounds) — until then it has the link to itself.
 */
export function prefetchFor(state: PlayerState | null, here: boolean, starting = false): void {
  start();
  sounds = !starting;
  held = state;
  playingHere = here;
  targets = here ? prefetchTargets(state, isCached) : [];
  const playing = here ? (state?.track?.id ?? null) : null;
  if (playing !== currentId) {
    currentId = playing;
    currentSince = Date.now();
  }
  const keep = new Set<number>(targets.map((track) => track.id));
  if (playing !== null) keep.add(playing);
  for (const id of [...ready.keys()]) if (!keep.has(id)) release(id);
  // what is no longer coming up starts from nothing if it ever does again
  for (const id of [...attempts.keys()]) if (!keep.has(id)) attempts.delete(id);
  if (partial && !keep.has(partial.trackId)) partial = null;
  if (inflight && !targets.some((track) => track.id === inflight?.trackId)) abort();
  // still wanted, only not now: what has arrived is kept
  if (inflight && starting) {
    inflight.aside = true;
    inflight.controller.abort();
  }
  pump();
}

/** The song playing here has made a sound: the ones after it may come. */
export function songSounds(): void {
  if (sounds) return;
  sounds = true;
  pump();
}

/** Test hook: shorter waits. */
export function setPrefetchDelays(delays: { startMs?: number; retryMs?: number[] }): void {
  if (delays.startMs !== undefined) startDelayMs = delays.startMs;
  if (delays.retryMs !== undefined && delays.retryMs.length > 0) retryDelaysMs = delays.retryMs;
}

// ---------------------------------------------------------------- internals

function attemptsOf(trackId: number): { failures: number; retryAt: number; givenUp: boolean } {
  let entry = attempts.get(trackId);
  if (!entry) {
    entry = { failures: 0, retryAt: 0, givenUp: false };
    attempts.set(trackId, entry);
  }
  return entry;
}

function start(): void {
  if (started) return;
  started = true;
  onReachabilityChange((reachable) => {
    if (!reachable) return;
    // The network is back: no need to sit out a wait it caused. (Going out of reach stops
    // nothing: the flag is a hint, and a fetch that still receives is worth more than it — one
    // that does not is dropped by its own stall timer.)
    for (const entry of attempts.values()) entry.retryAt = 0;
    pump();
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

/** Start the next fetch that is due, or look again once one is. */
function pump(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  if (inflight || targets.length === 0) return;
  if (!playingHere || !held?.isPlaying || !sounds || !isReachable()) return;
  const now = Date.now();
  let wakeAt = Infinity;
  // the soonest song first; while that one sits out a wait after a failure, the one after it goes
  for (const track of targets) {
    if (ready.has(track.id)) continue;
    const entry = attemptsOf(track.id);
    if (entry.givenUp) continue;
    const dueAt = Math.max(currentSince + startDelayMs, entry.retryAt);
    if (dueAt <= now) {
      void fetchAhead(track);
      return;
    }
    wakeAt = Math.min(wakeAt, dueAt);
  }
  if (wakeAt !== Infinity) timer = setTimeout(pump, wakeAt - now);
}

/** Where a 206's bytes start in the file, or null. */
function rangeStart(res: Response): number | null {
  const from = /^bytes\s+(\d+)-/.exec(res.headers.get("content-range") ?? "")?.[1];
  return from === undefined ? null : Number(from);
}

async function fetchAhead(track: Track): Promise<void> {
  const controller = new AbortController();
  const job: NonNullable<typeof inflight> = { trackId: track.id, controller };
  inflight = job;
  const entry = attemptsOf(track.id);
  const resume = partial?.trackId === track.id ? partial : null;
  partial = null;
  let chunks: BlobPart[] = [];
  let received = 0;
  let etag: string | null = null;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  const armStallTimer = (): void => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => controller.abort(), STALL_TIMEOUT_MS);
  };
  /** Keep what arrived for the next attempt (a weak validator cannot vouch for byte ranges). */
  const keepPart = (): void => {
    if (received > 0 && etag && !etag.startsWith("W/")) partial = { trackId: track.id, etag, chunks, bytes: received };
    else if (received === 0 && resume) partial = resume;
  };
  /** Another attempt later — or none, when it cannot help (`final`: the file is gone, or too big). */
  const failed = (why: string, final = false): void => {
    entry.failures++;
    if (final) {
      entry.givenUp = true;
      console.warn(`[mousa] could not fetch track ${track.id} ahead (${why}): it streams when it comes`);
      logPlayback("prefetch-gave-up", { track: track.id, why, attempts: entry.failures });
      return;
    }
    const delay = retryDelaysMs[Math.min(entry.failures, retryDelaysMs.length) - 1] as number;
    logPlayback("prefetch-failed", { track: track.id, why, attempt: entry.failures, keptBytes: partial?.bytes ?? 0, retryInMs: delay });
    entry.retryAt = Date.now() + delay;
  };
  const startedAt = Date.now();
  try {
    armStallTimer();
    const headers = authHeaders();
    if (resume) {
      headers.set("Range", `bytes=${resume.bytes}-`);
      headers.set("If-Range", resume.etag);
    }
    const res = await fetchWithTimeout(
      `/api/tracks/${track.id}/stream?pace=1`,
      { headers, credentials: "same-origin", cache: "no-store", signal: controller.signal },
      0,
    );
    if (inflight !== job) {
      void res.body?.cancel().catch(() => undefined);
      return;
    }
    // 206: the rest of a fetch that failed part-way; 200: the whole file (nothing to go on
    // from, or the file changed since — If-Range)
    const resumed = res.status === 206 && resume !== null && rangeStart(res) === resume.bytes;
    const expected = answeredSize(res);
    if ((res.status !== 200 && !resumed) || (expected !== null && expected > MAX_PREFETCH_BYTES)) {
      void res.body?.cancel().catch(() => undefined);
      // gone from the server: the engine finds that out (and skips it) when it comes up
      const gone = res.status === 404 || res.status === 410;
      const tooBig = res.status === 200 || resumed;
      failed(tooBig ? "too big to hold" : `HTTP ${res.status}`, gone || tooBig);
      return;
    }
    if (isNotAudio(res)) {
      void res.body?.cancel().catch(() => undefined);
      failed("a page came instead of the song");
      return;
    }
    etag = res.headers.get("etag");
    if (resumed && resume) {
      chunks = resume.chunks;
      received = resume.bytes;
    }
    const reader = res.body?.getReader();
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        noteHeard();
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
      received += blob.size;
    }
    if (inflight !== job) return;
    if (!bodyComplete(received, expected)) {
      keepPart();
      failed(`received ${received} of ${expected ?? "?"} bytes`);
      return;
    }
    ready.set(track.id, URL.createObjectURL(new Blob(chunks, { type: mimeOf(track) })));
    attempts.delete(track.id);
    logPlayback("prefetch-ready", {
      track: track.id,
      bytes: received,
      ms: Date.now() - startedAt,
      ...(resumed && resume ? { resumedAt: resume.bytes } : {}),
    });
  } catch (err) {
    // let go meanwhile (the queue moved on): not its fault, and nothing of it is wanted
    if (inflight !== job) return;
    keepPart();
    if (job.aside) return;
    failed((err as Error).message || String(err));
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    if (inflight === job) inflight = null;
    pump();
  }
}
