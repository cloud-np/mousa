/**
 * The decisions behind the audio engine (audio.ts) and the local transport (local-player.ts),
 * as pure functions: no DOM, no network, no timers. The engine's event handlers stay about
 * wiring, and the rules themselves are unit-tested (server/test/audio-policy.test.ts).
 */
import type { PlayerState, QueueItem, Track } from "./api.ts";
import { pickAdjacent } from "./play-order.ts";

/** Below this the element and the server clock agree well enough: no seek. */
export const DRIFT_TOLERANCE_MS = 1500;
/** A playing device this far from the server clock tells the server where it is (PUT /sync). */
export const REPORT_DRIFT_MS = 2500;
/** At most one such report per this long, when only heartbeats disagree. */
export const REPORT_EVERY_MS = 15_000;
/**
 * A track the server says is less than this far in counts as starting fresh: it plays from
 * its first note, whatever the clock says by the time its bytes arrived.
 */
export const FRESH_START_MS = 5000;
/** "Previous" further in than this restarts the track instead (as the server's previous). */
export const RESTART_THRESHOLD_MS = 3000;

// HTMLMediaElement.readyState values, without needing the DOM here
const HAVE_FUTURE_DATA = 3;
// MediaError codes
const MEDIA_ERR_ABORTED = 1;
const MEDIA_ERR_NETWORK = 2;
const MEDIA_ERR_DECODE = 3;
const MEDIA_ERR_SRC_NOT_SUPPORTED = 4;

/** Whether a queue item can play here: its file exists, and the device has it or can stream it. */
export function canPlayItem(item: QueueItem, cached: boolean, reachable: boolean): boolean {
  return !item.track.missing && (cached || reachable);
}

/**
 * A frame from before a track the engine moved on to by itself, which the server has not
 * confirmed yet. `updatedAt` grows with every real change, so a frame no newer than the state
 * the engine moved on from describes the past — unless it is the engine's own (built locally
 * with that same updatedAt), which shows the item playing now. Anything newer is the
 * server's answer, to us or to someone else, and wins — except one that shows an item the
 * engine has already passed in a chain of local moves (`passed`): that is the server catching
 * up with an earlier step (B failed before the server had taken "A → B"), and following it
 * would load the broken B again on top of the C the engine has moved on to since. The item the
 * chain began on is one of them: a report about it that crossed the press on a slow link makes
 * the server's state newer without it being an answer. An entry without a `queueIndex` (a list
 * started here) goes by the track alone.
 */
export function isStaleFrame(
  frame: { track: { id: number } | null; queueIndex: number; updatedAt?: number },
  advance: { fromUpdatedAt: number; passed?: ReadonlyArray<{ trackId: number; queueIndex: number | null }> } | null,
  current: { trackId: number | null; queueIndex: number } | null,
): boolean {
  if (!advance) return false;
  const shows = (item: { trackId: number | null; queueIndex: number | null }) =>
    (frame.track?.id ?? null) === item.trackId && (item.queueIndex === null || frame.queueIndex === item.queueIndex);
  const own = current !== null && shows(current);
  const updatedAt = typeof frame.updatedAt === "number" ? frame.updatedAt : 0;
  if (updatedAt > advance.fromUpdatedAt) return !own && (advance.passed ?? []).some(shows);
  return !own;
}

/** Where a state says playback is: the item, play/pause, and the position. */
export interface PlaybackPoint {
  trackId: number | null;
  queueIndex: number;
  isPlaying: boolean;
  positionMs: number;
}

/** How long after a PUT /sync its echo (the server's answer, or the frame it broadcasts) is expected. */
export const OWN_REPORT_ECHO_MS = 10_000;

/**
 * Whether a new state is the echo of this device's own PUT /sync: the item and play state it
 * sent, at the position it sent — or up to the time since further on, the server's clock
 * having run from the moment it took the report. On a slow link the element is ahead of that
 * echo by the round trip, and following it would seek this device back over its own report.
 */
export function isOwnReportEcho(next: PlaybackPoint, sent: (PlaybackPoint & { sinceMs: number }) | null): boolean {
  if (!sent || sent.sinceMs > OWN_REPORT_ECHO_MS) return false;
  if (next.trackId !== sent.trackId || next.queueIndex !== sent.queueIndex || next.isPlaying !== sent.isPlaying) return false;
  const ahead = next.positionMs - sent.positionMs;
  return ahead >= -DRIFT_TOLERANCE_MS && ahead <= (sent.isPlaying ? sent.sinceMs : 0) + DRIFT_TOLERANCE_MS;
}

/**
 * Whether a new state (a new updatedAt) moved playback: another track, play/pause, or a clock
 * that jumped — its position is not where the clock held so far has got to by now (someone
 * seeked, or started an item over). Anything else changed beside playback (volume, mute,
 * repeat, shuffle, the queue around the current item) and the server's clock simply ran on: no
 * reason to seek. The queue index alone is not compared: queue indices are positions, and
 * removing an item before the current one renumbers it while the same track plays on.
 * `previous.positionMs` is the held clock extrapolated to now; null when nothing was held.
 */
export function playbackMoved(previous: PlaybackPoint | null, next: PlaybackPoint): boolean {
  if (!previous) return true;
  if (previous.trackId !== next.trackId || previous.isPlaying !== next.isPlaying) return true;
  return Math.abs(next.positionMs - previous.positionMs) > DRIFT_TOLERANCE_MS;
}

export type DriftAction = "follow" | "report" | "none";

/**
 * What to do when a state arrives and the element is not where the server clock says.
 *
 * - `follow`: seek the element to the server's position.
 * - `report`: tell the server where the element is (PUT /sync) — the audible device is the
 *   truth, and seeking a playing element throws its buffer away (more stalling).
 * - `none`.
 *
 * A NEW updatedAt that moved playback (a seek, play, next — by anyone; see playbackMoved) is
 * followed, unless it only confirms the item the engine already started by itself. A new
 * updatedAt that changed only something else (a volume, the queue), or is this device's own
 * report coming back, is treated as what the SAME updatedAt is — a heartbeat: never seek a
 * playing element for one. Paused, the element simply follows the clock.
 */
export function driftAction(input: {
  /** the state's updatedAt differs from the last one applied */
  newUpdate: boolean;
  /** that new state moved playback (playbackMoved), and is not the echo of our own report */
  moved: boolean;
  /** it is the server confirming the item the engine moved on to by itself */
  confirmsAdvance: boolean;
  /** the element is playing (or trying to: not paused) */
  elementPlaying: boolean;
  readyState: number;
  /** element position minus server position; null while the element knows no position yet */
  driftMs: number | null;
  /** since the last position report */
  sinceReportMs: number;
}): DriftAction {
  const off = input.driftMs === null ? null : Math.abs(input.driftMs);
  if (!input.elementPlaying || (input.newUpdate && input.moved && !input.confirmsAdvance)) {
    return off === null || off > DRIFT_TOLERANCE_MS ? "follow" : "none";
  }
  if (off === null || off <= REPORT_DRIFT_MS) return "none";
  // still buffering: the position means nothing yet (the stall watchdog deals with a stuck one)
  if (input.readyState < HAVE_FUTURE_DATA) return "none";
  if (input.confirmsAdvance) return "report";
  return input.sinceReportMs >= REPORT_EVERY_MS ? "report" : "none";
}

/**
 * Where to seek once a new source knows its duration, or null to stay at its start.
 * `resumeAtMs` is an explicit position (a reload after a stall or an error, where the music
 * stopped). A fresh start never seeks forward: the clock ran on while the bytes were in
 * flight, and following it clipped every intro by however long loading took.
 */
export function metadataSeekTarget(input: { expectedMs: number; freshStart: boolean; resumeAtMs: number | null }): number | null {
  if (input.resumeAtMs !== null) return input.resumeAtMs > 0 ? input.resumeAtMs : null;
  if (input.freshStart) return null;
  return input.expectedMs > DRIFT_TOLERANCE_MS / 3 ? input.expectedMs : null;
}

/** Whether a track loaded with the server clock at `positionMs` starts fresh (see FRESH_START_MS). */
export function isFreshStart(positionMs: number): boolean {
  return positionMs < FRESH_START_MS;
}

/**
 * The element has made no sound for a while although it should. `reload` loads the same track
 * again where it stopped (from the device's copy when there is one); `skip` moves on.
 */
export function stallAction(input: {
  reachable: boolean;
  /** the element plays the device's own copy */
  localSource: boolean;
  /** the device has a ready copy of this track */
  localCopy: boolean;
  /** stalls on this track so far, this one included */
  stalls: number;
}): "reload" | "skip" {
  // streaming a track the device holds: switch to the copy (instant, and needs no server)
  if (!input.localSource && input.localCopy) return "reload";
  if (!input.reachable) return "skip";
  return input.stalls <= 1 ? "reload" : "skip";
}

/**
 * The watchdog fired: is the element stuck? It was armed when the element should have been
 * making sound and was not (`fromSec`: its position then). `fine`: it has played on since — the
 * 'timeupdate' that normally disarms the watchdog did not come (a page in the background gets
 * few). `look-again`: it played on and has run dry once more — another full wait from here.
 * `stuck`: it has not moved.
 */
export function watchdogVerdict(input: { fromSec: number; nowSec: number; readyState: number }): "stuck" | "fine" | "look-again" {
  const moved = Number.isFinite(input.nowSec) && Number.isFinite(input.fromSec) && Math.abs(input.nowSec - input.fromSec) >= 0.5;
  if (!moved) return "stuck";
  return input.readyState >= HAVE_FUTURE_DATA ? "fine" : "look-again";
}

/**
 * Nothing this device can play from here (advanceTarget found none): what then?
 *
 * With the server reachable that is the end: the queue ran out, or what is left is broken —
 * `stop`. With the server out of reach it is the network's doing, and the network comes back:
 *
 * - a song that `ended` with one after it that the device simply does not hold (`following`):
 *   `try` its stream all the same. The reachability flag is a hint — a probe that failed in a
 *   pocket — and the request itself is the proof either way.
 * - a song that cannot play (`skip`: its stream stalled or failed, it is not on the device):
 *   `wait` on it until the server answers, then start it where it stopped. Unless its file is
 *   `missing` from the server's disk: no network brings that back.
 */
export function strandedAction(input: {
  reason: "ended" | "skip";
  reachable: boolean;
  /** some song follows whose file exists (whether or not this device can play it now) */
  following: boolean;
  /** the current song's file is gone from the server */
  missing: boolean;
}): "stop" | "try" | "wait" {
  if (input.reachable) return "stop";
  if (input.reason === "ended") return input.following ? "try" : "stop";
  return input.missing ? "stop" : "wait";
}

/**
 * The element reported an error. `stream`: load the server's stream instead (the device's
 * copy is bad); `local`: load the device's copy instead; `skip`: move on at once; `probe`: ask
 * the server what is wrong first (a blip is retried, a file that is gone is skipped);
 * `ignore`: nothing failed (a newer load aborted the old one). `evict` drops a stored copy
 * that does not decode, so it is downloaded again.
 */
export function errorAction(input: {
  code: number;
  localSource: boolean;
  localCopy: boolean;
  reachable: boolean;
}): { action: "ignore" | "stream" | "local" | "skip" | "probe"; evict: boolean } {
  if (input.code === MEDIA_ERR_ABORTED) return { action: "ignore", evict: false };
  if (input.localSource) {
    const evict = input.code === MEDIA_ERR_DECODE || input.code === MEDIA_ERR_SRC_NOT_SUPPORTED;
    return { action: input.reachable ? "stream" : "skip", evict };
  }
  // the stream failed but the device holds the file: play that instead
  if (input.localCopy) return { action: "local", evict: false };
  if (!input.reachable) return { action: "skip", evict: false };
  return { action: "probe", evict: false };
}

/** Whether an error says the connection failed (as opposed to the file itself). */
export function isNetworkMediaError(code: number): boolean {
  return code === MEDIA_ERR_NETWORK;
}

/**
 * How to tell the server about an item the engine moved on to by itself. PUT /finished is
 * the natural end — the server then picks what follows, which is what we picked if we chose
 * as it would (the first non-missing item after the current one). Anything else — a skip
 * past a broken or not-downloaded track, an advance on top of one the server has not heard
 * of yet — is stated outright with PUT /sync.
 */
export function advanceReport(input: {
  reason: "ended" | "skip";
  /** an earlier local advance is still unconfirmed: the server is not on the item we left */
  chained: boolean;
  chosenIndex: number;
  /** what the server would pick next (queue index), or null if nothing */
  serverPickIndex: number | null;
}): "finished" | "sync" {
  if (input.reason === "ended" && !input.chained && input.serverPickIndex === input.chosenIndex) return "finished";
  return "sync";
}

/**
 * Where the engine goes on by itself from the current item: the next one `playable` accepts in
 * play order (round again with repeat all). A track that ended may come round again (a
 * one-track queue on repeat all plays it once more). One that failed (`skip`) never does — no
 * item holding the same file is taken, so with nothing else playable there is nowhere to go
 * (null), where pickAdjacent alone would hand back the broken track and the engine would try
 * it again forever, silently.
 */
export function advanceTarget(
  state: PlayerState,
  reason: "ended" | "skip",
  playable: (item: QueueItem) => boolean,
): { item: QueueItem; orderIndex: number } | null {
  const failed = reason === "skip" ? (state.track?.id ?? null) : null;
  return pickAdjacent(state, failed === null ? playable : (item) => item.track.id !== failed && playable(item));
}

/** The state with another queue item current, from its start. Same updatedAt: a local state. */
export function withCurrentItem(state: PlayerState, item: QueueItem, orderIndex: number, now: number, isPlaying = true): PlayerState {
  return {
    ...state,
    track: item.track,
    queueIndex: item.index,
    playOrderIndex: orderIndex,
    positionMs: 0,
    positionUpdatedAt: now,
    durationMs: item.track.durationMs,
    isPlaying,
  };
}

/** The state at another position (and play/pause), same item. */
export function withPosition(state: PlayerState, positionMs: number, isPlaying: boolean, now: number): PlayerState {
  const durationMs = state.durationMs;
  const clamped = Math.max(0, durationMs > 0 ? Math.min(positionMs, durationMs) : positionMs);
  return { ...state, positionMs: Math.round(clamped), positionUpdatedAt: now, isPlaying };
}

/**
 * The state at another volume, as the server sets one (PUT /volume): a level of 0 mutes, any
 * other unmutes. Mute is its own flag after that — later commands leave it alone.
 */
export function withVolume(state: PlayerState, volume: number): PlayerState {
  const level = Math.max(0, Math.min(1, volume));
  return { ...state, volume: level, muted: level === 0 };
}

/**
 * Whether the element is muted: the state's mute flag, or a level of 0. A level set here that
 * the server has not taken yet changes the level, never the flag — muting (on this device or
 * any other) holds until a state says otherwise.
 */
export function isMuted(muted: boolean, level: number): boolean {
  return muted || level === 0;
}

type Settings = Pick<PlayerState, "volume" | "muted" | "repeat">;

/**
 * Coming back online: which settings this device changed while it played on its own, to send
 * to the server — only those that differ from the last state the server gave it (`before`), so
 * a volume someone else set meanwhile is not undone by a device that never touched it.
 *
 * Volume goes first and mute after (`mute`: send this device's flag if the server's then
 * differs): PUT /volume unmutes, so "volume, then mute" offline must reach the server in that
 * order, or the mute is lost. A volume set here settles the mute too (it unmuted here, as it
 * does on the server). A null `before` (no server state known) sends whatever differs.
 */
export function settingsToPush(input: { local: Settings; before: Settings | null; server: Settings }): {
  volume: number | null;
  repeat: Settings["repeat"] | null;
  mute: boolean;
} {
  const { local, before, server } = input;
  const differs = (a: number, b: number) => Math.abs(a - b) >= 0.005;
  const volumeChanged = !before || differs(local.volume, before.volume);
  return {
    volume: volumeChanged && differs(local.volume, server.volume) ? local.volume : null,
    repeat: (!before || local.repeat !== before.repeat) && local.repeat !== server.repeat ? local.repeat : null,
    mute: !before || local.muted !== before.muted || volumeChanged,
  };
}

/**
 * What "next" / "previous" lands on locally: an item, a restart of this one, or nothing.
 * `skip` (a swipe back) always goes to the previous item, however far into this one.
 */
export function localStep(
  state: PlayerState,
  step: 1 | -1,
  positionMs: number,
  playable: (item: QueueItem) => boolean,
  { skip = false }: { skip?: boolean } = {},
): { kind: "item"; item: QueueItem; orderIndex: number } | { kind: "restart" } | { kind: "none" } {
  if (step === -1 && !skip && state.track && positionMs > RESTART_THRESHOLD_MS) return { kind: "restart" };
  const pick = pickAdjacent(state, playable, { step });
  if (pick) return { kind: "item", item: pick.item, orderIndex: pick.orderIndex };
  return step === -1 && state.track ? { kind: "restart" } : { kind: "none" };
}

/** A random order of 0..n-1 with `start` first (a fresh shuffle starting at the chosen track). */
export function shuffledOrder(n: number, start: number, random: () => number): number[] {
  const rest: number[] = [];
  for (let i = 0; i < n; i++) if (i !== start) rest.push(i);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [rest[i], rest[j]] = [rest[j] as number, rest[i] as number];
  }
  return start >= 0 && start < n ? [start, ...rest] : rest;
}

/**
 * A queue built on the device: the tracks in list order, the chosen one current, in a session
 * of its own so the server never mistakes it for its queue. Offline that is the queue ("play
 * from here"); online it is what a list started here plays until the server's answer replaces
 * it (main.ts startPlayback). Volume, mute and repeat carry over from the state held;
 * `updatedAt` too, so applyPlayer takes it. Null when there is nothing to play.
 *
 * The start is `startIndex` when given (a list may hold a track twice), else `startTrackId`,
 * else the top — or anywhere when shuffling. `keepOrder`: the tracks are already in play order
 * (the queue drawer's jump), so shuffle leaves them as they are, as the server does. `queued`:
 * that many tracks after the start are songs the user queued, next in the play order, as the
 * server keeps them.
 */
export function buildLocalQueue(input: {
  base: PlayerState | null;
  tracks: Track[];
  startTrackId: number | null;
  startIndex?: number;
  context: string | null;
  shuffle: boolean;
  keepOrder?: boolean;
  queued?: number;
  sessionId: string;
  now: number;
  random: () => number;
}): PlayerState | null {
  const { base, tracks } = input;
  if (tracks.length === 0) return null;
  let start =
    input.startIndex !== undefined && input.startIndex >= 0 && input.startIndex < tracks.length
      ? input.startIndex
      : input.startTrackId === null
        ? -1
        : tracks.findIndex((t) => t.id === input.startTrackId);
  if (start < 0) start = input.shuffle ? Math.floor(input.random() * tracks.length) : 0;
  const queue = tracks.map((track, index) => ({ index, track }));
  const queued = queue.slice(start + 1, start + 1 + Math.max(0, input.queued ?? 0)).map((item) => item.index);
  const dealt =
    input.shuffle && !input.keepOrder
      ? shuffledOrder(tracks.length, start, input.random)
      : input.shuffle
        ? [start, ...queue.map((item) => item.index).filter((index) => index !== start)]
        : queue.map((item) => item.index);
  // the queued ones right after the start (already there unless shuffled)
  const others = dealt.filter((index) => !queued.includes(index));
  const after = others.indexOf(start) + 1;
  const playOrder = [...others.slice(0, after), ...queued, ...others.slice(after)];
  const track = tracks[start] as Track;
  return {
    track,
    isPlaying: true,
    positionMs: 0,
    positionUpdatedAt: input.now,
    durationMs: track.durationMs,
    volume: base?.volume ?? 1,
    muted: base?.muted ?? false,
    shuffle: input.shuffle,
    repeat: base?.repeat ?? "off",
    context: input.context,
    queue,
    queueIndex: start,
    playOrder,
    playOrderIndex: playOrder.indexOf(start),
    ...(queued.length > 0 ? { queued } : {}),
    updatedAt: base?.updatedAt ?? 0,
    sessionId: input.sessionId,
  };
}

/** Sessions the device made up (offline, or a list started here the server has not answered yet): the server has never seen them. */
export function isLocalSession(sessionId: string | null | undefined): boolean {
  return typeof sessionId === "string" && sessionId.startsWith("local-");
}

/**
 * As the server's IDLE_TAKEOVER_MS (player.ts): a paused device keeps playback this long. The
 * prediction below adds a margin for clocks that disagree by a few seconds.
 */
export const IDLE_TAKEOVER_MS = 5 * 60_000;
const IDLE_TAKEOVER_SLACK_MS = 30_000;

/**
 * Whether play pressed on this device will make the sound here — the server's claimFor rule,
 * as far as a device can tell it — so the audio can start inside the tap instead of a round
 * trip later. A device takes playback over unless another one is using it: playing (and
 * connected, or gone less than a minute — a phone switching networks), or paused less than
 * IDLE_TAKEOVER_MS ago with its stream open.
 *
 * Where it cannot be told from here it says no, and the device waits for the server as before:
 * another device holding a playing state although it is not in the device list may still be
 * within its grace (the list cannot say for how long it has been gone). Saying yes wrongly
 * would play a moment of music here before the server's answer silences it.
 */
export function predictPlaysHere(input: {
  /** the device the state names as the one that plays (null: none) */
  holderId: string | null;
  thisDeviceId: string;
  isPlaying: boolean;
  /** the holder is in the account's connected-device list */
  holderConnected: boolean;
  /** how long the state has been paused (now − positionUpdatedAt) */
  pausedForMs: number;
}): boolean {
  if (input.holderId === null || input.holderId === input.thisDeviceId) return true;
  if (input.isPlaying) return false;
  if (!input.holderConnected) return true;
  return input.pausedForMs > IDLE_TAKEOVER_MS + IDLE_TAKEOVER_SLACK_MS;
}

/**
 * Where a shuffled start of `tracks` begins: a random one — among those `instant` accepts (the
 * device holds the file, so it starts with no network at all) when there are any, since any
 * song is as good as another to start a shuffle with. -1 for an empty list.
 */
export function shuffleStart(tracks: readonly Track[], instant: (track: Track) => boolean, random: () => number): number {
  if (tracks.length === 0) return -1;
  const ready: number[] = [];
  tracks.forEach((track, index) => {
    if (instant(track)) ready.push(index);
  });
  if (ready.length > 0) return ready[Math.floor(random() * ready.length)] as number;
  return Math.floor(random() * tracks.length);
}

/**
 * Coming back online: how to hand the device's playback back to the server.
 *
 * - `adopt`: take the server's state (nothing happened here, or this device is paused and
 *   has no claim on what plays).
 * - `sync`: PUT /sync the item and position (same queue as the server's).
 * - `replay`: the device plays a queue the server does not have (made up offline, or the
 *   server's was replaced meanwhile): PUT /play it, then seek.
 * - `pause`: PUT /pause, then take the server's (paused) state.
 *
 * A paused device still pushes its pause when the server's clock simply ran on, with nobody
 * listening: otherwise a pause made on the lock screen offline would turn into music the
 * moment the connection came back. On the server's own queue that is `sync` (item, position,
 * paused). Paused on a queue made up offline, the server is paused (`pause`) when it still
 * plays the session this device left (`leftSessionId`: the server's session it last knew of
 * when it went its own way; unknown — or one of its own made up offline, restored from a
 * snapshot — counts as that) — a queue someone else started meanwhile is theirs to hear.
 * Nor is a pause pushed when the server names another device as the one that plays
 * (`elsewhere`): that one has someone listening to it, and this device was only its remote.
 */
export function reconcilePlan(input: {
  dirty: boolean;
  local: PlayerState | null;
  server: PlayerState;
  leftSessionId?: string | null;
  elsewhere?: boolean;
}): "adopt" | "sync" | "replay" | "pause" {
  const { local, server } = input;
  if (!input.dirty || !local?.track) return "adopt";
  const sameSession = !isLocalSession(local.sessionId) && local.sessionId === server.sessionId;
  if (local.isPlaying) return sameSession ? "sync" : "replay";
  if (!server.isPlaying || input.elsewhere) return "adopt";
  if (sameSession) return "sync";
  const left = input.leftSessionId ?? null;
  const leftKnown = left !== null && !isLocalSession(left);
  return isLocalSession(local.sessionId) && (!leftKnown || left === server.sessionId) ? "pause" : "adopt";
}
