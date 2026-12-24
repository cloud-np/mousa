/**
 * The local transport: playback with the server out of reach.
 *
 * Normally every player command goes to the server and the device follows its answer.
 * Offline that answer never comes — the pause on the lock screen failed, every button
 * toasted. So in "local mode" (store `localMode`) the device drives itself: the same commands
 * build a PlayerState here from the one held — with the same `updatedAt`, so applyPlayer
 * takes it — and apply it locally, through the same path as a server state (UI, lock screen,
 * offline snapshot). Only what the device holds can play (audio.isPlayable). Queue editing
 * and shuffle need the server and say so.
 *
 * Local mode starts when the server becomes unreachable while there is a player to drive
 * (or the app opens offline on its snapshot). Server frames are held back meanwhile (main.ts
 * applyPlayer). When the server answers again the two are reconciled: if nothing happened
 * here the server's state is taken; otherwise what this device played is handed back — PUT
 * /sync (same queue), or PUT /play with the device's queue (one made up offline, or the
 * server's was replaced meanwhile) and a seek — and local mode ends.
 */
import { api, ApiError, isNetworkError, type PlayerState, type Track } from "./api.ts";
import { audio, isPlayable, type StateOrigin } from "./audio.ts";
import { buildLocalQueue, localStep, reconcilePlan, settingsToPush, withCurrentItem, withPosition } from "./audio-policy.ts";
import { isReachable, onReachabilityChange } from "./connectivity.ts";
import { isThisDevice, thisDevice } from "./device.ts";
import { isCached } from "./offline.ts";
import { pickAdjacent, playOrderOf } from "./play-order.ts";
import { getState, setState, toast } from "./store.ts";
import { onTabAudio } from "./tab-audio.ts";

type Apply = (state: PlayerState, origin: StateOrigin) => void;

const NOT_DOWNLOADED = "Not downloaded on this device";
const NEEDS_SERVER = "Needs the server";
/** A reconcile that failed is tried again after this, unless the server is out of reach again by then. */
const RECONCILE_RETRY_MS = 10_000;
/** A device paused this close to the end of a track goes on from the next one on play (as the server's resume). */
const END_SLACK_MS = 1000;

let apply: Apply = () => undefined;
let started = false;
/** Something was played, paused, skipped or changed on this device since local mode began. */
let dirty = false;
let reconciling: Promise<void> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
/**
 * Bumped when local mode is abandoned (another account): a reconcile still in flight belongs
 * to the account that left and must neither send another request nor apply its answer.
 */
let generation = 0;
/**
 * What the last state the server gave this device said (the snapshot, when the app opened
 * offline): what the device left when it went its own way. Settings that differ from it were
 * changed here (settingsToPush); its session is the queue the device left (reconcilePlan).
 */
let fromServer: Pick<PlayerState, "volume" | "muted" | "repeat" | "sessionId"> | null = null;

/** Wire the transport: `applyState` is main.ts's applyPlayer. Idempotent. */
export function startLocalPlayer(applyState: Apply): void {
  apply = applyState;
  if (started) return;
  started = true;
  // another tab plays from here on: what it does is for it to hand back
  onTabAudio((change) => {
    if (change === "lost") dirty = false;
  });
  onReachabilityChange((reachable) => {
    if (!reachable) {
      if (getState().player) enterLocalMode();
      return;
    }
    if (getState().localMode) void reconcile();
  });
}

/** Whether a player command is handled here: in local mode, or with the server known to be out of reach. */
export function playsLocally(): boolean {
  return getState().localMode || !isReachable();
}

/**
 * applyPlayer calls this after every state it applied. The first state applied with the
 * server out of reach (the snapshot, when the app opens offline) starts local mode; a local
 * state applied in it is something to hand back later.
 */
export function noteApplied(origin: StateOrigin): void {
  const player = getState().player;
  if (origin === "server" && player) {
    fromServer = { volume: player.volume, muted: player.muted, repeat: player.repeat, sessionId: player.sessionId };
  }
  if (!getState().localMode && !isReachable() && player) enterLocalMode();
  if (origin === "local" && getState().localMode) dirty = true;
}

function enterLocalMode(): void {
  if (getState().localMode) return;
  // a track the engine moved on to, or a play or pause, that the server never heard of is
  // something to hand back: a call pauses the music and takes the network with it, and the
  // server, still "playing", would start it again on the way back
  dirty = audio.hasUnconfirmedAdvance || audio.hasUnconfirmedIntent;
  setState({ localMode: true });
  console.info("[mousa] playing on this device until the server answers again");
}

function held(): PlayerState | null {
  return getState().player;
}

/**
 * The held state with a volume still being dragged to (the engine folds it into the state a
 * moment later). The mute flag is left alone: a later command must not undo a mute.
 */
function base(state: PlayerState): PlayerState {
  const volume = audio.pendingVolumeLevel;
  return volume === null ? state : { ...state, volume };
}

function applyLocal(state: PlayerState): void {
  if (!getState().localMode) enterLocalMode();
  dirty = true;
  // a command given here, offline, plays here: this device is the active one now
  apply(isThisDevice(state.activeDevice) ? state : { ...state, activeDevice: thisDevice }, "local");
}

/** Start a queue item from its beginning (the element restarts it even when it is the same file). */
function startItem(state: PlayerState, item: PlayerState["queue"][number], orderIndex: number): void {
  if (item.track.id === state.track?.id) audio.seekLocal(0);
  applyLocal(withCurrentItem(base(state), item, orderIndex, Date.now(), true));
}

function play(): void {
  const state = held();
  if (!state || state.queue.length === 0) return;
  if (state.isPlaying) {
    // The state says playing but the element is stopped: the system paused it (a call,
    // Bluetooth gone) without that being taken for a pause. Go on from where it stopped —
    // here, inside the gesture.
    if (state.track && audio.el.paused) applyLocal(withPosition(base(state), audio.heardPosition(state), true, Date.now()));
    return;
  }
  const current = state.queue.find((item) => item.index === state.queueIndex);
  if (!state.track) {
    // nothing loaded (the queue ran out): start where the queue points
    if (current && isPlayable(current)) {
      const order = playOrderOf(state) ?? state.queue.map((q) => q.index);
      startItem(state, current, Math.max(0, order.indexOf(current.index)));
      return;
    }
  } else {
    const positionMs = audio.position(state);
    const atEnd = state.durationMs > 0 && positionMs >= state.durationMs - END_SLACK_MS;
    if (current && isPlayable(current) && !atEnd) {
      applyLocal(withPosition(base(state), positionMs, true, Date.now()));
      return;
    }
  }
  // not on this device (or finished): the next track that is, going round if need be
  const pick = pickAdjacent(state, isPlayable, { step: 1, wrap: true });
  if (!pick) {
    toast(NOT_DOWNLOADED, "error");
    return;
  }
  startItem(state, pick.item, pick.orderIndex);
}

function pause(): void {
  const state = held();
  if (!state) return;
  // the element stops now; the state says so, and nothing from the server can undo it — at
  // the element's own position (the clock may be seconds off it, and resuming would jump)
  audio.pauseElement();
  applyLocal(withPosition(base(state), audio.heardPosition(state), false, Date.now()));
}

function toggle(): void {
  if (held()?.isPlaying) pause();
  else play();
}

/** Next / previous on this device; `skip`: back to the previous song even well into this one (a swipe). */
function step(direction: 1 | -1, skip = false): void {
  const state = held();
  if (!state) return;
  const target = localStep(state, direction, audio.position(state), isPlayable, { skip });
  if (target.kind === "item") {
    startItem(state, target.item, target.orderIndex);
  } else if (target.kind === "restart") {
    audio.seekLocal(0);
    applyLocal(withPosition(base(state), 0, state.isPlaying, Date.now()));
  } else {
    toast(state.queue.length > 1 ? "Nothing further in the queue is downloaded on this device" : "Nothing further in the queue", "info");
  }
}

function seek(positionMs: number): void {
  const state = held();
  if (!state?.track) return;
  audio.seekLocal(positionMs);
  applyLocal(withPosition(base(state), positionMs, state.isPlaying, Date.now()));
}

/** Jump to a queue item (QueueItem.index). The queue stays as it is: rebuilding it needs the server. */
function jumpTo(index: number): void {
  const state = held();
  if (!state) return;
  const item = state.queue.find((q) => q.index === index);
  if (!item) return;
  if (!isPlayable(item)) {
    toast(NOT_DOWNLOADED, "error");
    return;
  }
  const order = playOrderOf(state) ?? state.queue.map((q) => q.index);
  startItem(state, item, Math.max(0, order.indexOf(index)));
}

function cycleRepeat(): void {
  const state = held();
  if (!state) return;
  const repeat = state.repeat === "off" ? "all" : state.repeat === "all" ? "one" : "off";
  applyLocal({ ...base(state), repeat });
}

function toggleMute(): void {
  const state = held();
  if (!state) return;
  applyLocal({ ...state, muted: !state.muted });
}

/**
 * Play a list (a view's tracks, an artist, a playlist) from `startTrackId` (null: the top,
 * or anywhere when shuffling) as a queue of the tracks this device holds. Tapping a track it
 * does not hold says so instead.
 */
function playTracks(tracks: Track[], startTrackId: number | null, context: string | null, shuffle = held()?.shuffle ?? false): void {
  const stored = tracks.filter((track) => !track.missing && isCached(track.id));
  if (startTrackId !== null && !stored.some((track) => track.id === startTrackId)) {
    toast(NOT_DOWNLOADED, "error");
    return;
  }
  const current = held();
  const state = buildLocalQueue({
    base: current ? base(current) : null,
    tracks: stored,
    startTrackId,
    context,
    shuffle,
    sessionId: `local-${Math.random().toString(36).slice(2, 10)}`,
    now: Date.now(),
    random: Math.random,
  });
  if (!state) {
    toast("Nothing here is downloaded on this device", "error");
    return;
  }
  if (state.track && state.track.id === current?.track?.id) audio.seekLocal(0);
  applyLocal(state);
}

function needsServer(): void {
  toast(NEEDS_SERVER, "info");
}

/** The offline versions of the player commands (main.ts routes to them while playsLocally()). */
export const localPlayer = {
  play,
  pause,
  toggle,
  next: () => step(1),
  previous: (skip = false) => step(-1, skip),
  seek,
  jumpTo,
  cycleRepeat,
  toggleMute,
  playTracks,
  needsServer,
};

// ---------------------------------------------------------------- back online

/** Item, play/pause: what a reconcile pushed, to notice the device moving on meanwhile. */
function playbackKey(state: PlayerState | null): string {
  return `${state?.sessionId ?? ""}:${state?.queueIndex ?? ""}:${state?.track?.id ?? ""}:${state?.isPlaying ?? ""}`;
}

/** Thrown inside a reconcile whose account has left (abandonLocalMode): it stops, quietly. */
class Abandoned extends Error {}

/** Before every request of a reconcile: still the account it started for? */
type Alive = () => void;

/**
 * The device's queue as a fresh server queue: PUT /play in queue order, then the position. The
 * songs the user queued that follow the current one there stay queued — and only those: the
 * server's own queued songs are in this queue already, or belong to one that replaced it.
 */
async function replay(local: PlayerState, server: PlayerState, alive: Alive): Promise<PlayerState> {
  const items = [...local.queue].sort((a, b) => a.index - b.index);
  const startIndex = Math.max(0, items.findIndex((item) => item.index === local.queueIndex));
  const queued = new Set(local.queued ?? []);
  let ahead = 0;
  while (queued.has(items[startIndex + 1 + ahead]?.index ?? -1)) ahead++;
  alive();
  // the shuffle mode set offline goes in the same call (it used to be a round trip of its own)
  let next = await api.play({
    trackIds: items.map((item) => item.track.id),
    context: local.context,
    startIndex,
    queued: ahead,
    ...(local.shuffle !== server.shuffle ? { shuffle: local.shuffle } : {}),
  });
  const positionMs = Math.round(audio.position(local));
  alive();
  if (positionMs > 1000 && next.track?.id === local.track?.id) next = await api.seek(positionMs);
  return next;
}

/**
 * Settings changed here that the server does not have (settingsToPush): the volume first, then
 * the mute — PUT /volume unmutes, so the other order would lose a mute made offline.
 */
async function pushSettings(local: PlayerState, result: PlayerState, alive: Alive): Promise<PlayerState> {
  const push = settingsToPush({ local, before: fromServer, server: result });
  let next = result;
  alive();
  if (push.volume !== null) next = await api.volume(push.volume);
  alive();
  if (push.repeat !== null && push.repeat !== next.repeat) next = await api.repeat(push.repeat);
  alive();
  if (push.mute && local.muted !== next.muted) next = await api.setMuted(local.muted);
  return next;
}

async function handBack(local: PlayerState, server: PlayerState, alive: Alive): Promise<PlayerState> {
  const elsewhere = !!server.activeDevice && !isThisDevice(server.activeDevice);
  // the server paused only because it took this device for gone, and the music never stopped here
  if (server.pausedAway && !elsewhere && local.isPlaying && !audio.el.paused) dirty = true;
  const plan = reconcilePlan({ dirty, local, server, leftSessionId: fromServer?.sessionId ?? null, elsewhere });
  if (plan === "adopt" || !local.track) return dirty ? pushSettings(local, server, alive) : server;
  let result: PlayerState;
  alive();
  // What this device played offline is what is heard now: it becomes the device that plays
  // first (the server takes reports only from that one), and the others fall silent.
  if (local.isPlaying && elsewhere) await api.transfer({});
  alive();
  if (plan === "pause") {
    // paused here on a queue of its own, while the server's clock ran on with nobody
    // listening: stop that, rather than take a playing state into a pocket
    result = await api.pause();
  } else if (plan === "sync") {
    try {
      result = await api.playerSync({
        sessionId: local.sessionId,
        trackId: local.track.id,
        queueIndex: local.queueIndex,
        positionMs: Math.round(audio.position(local)),
        isPlaying: local.isPlaying,
      });
    } catch (err) {
      // the queue moved on elsewhere meanwhile: a playing device brings its own back
      if (!(err instanceof ApiError && err.status === 409)) throw err;
      if (!local.isPlaying) return pushSettings(local, server, alive);
      result = await replay(local, server, alive);
    }
  } else {
    result = await replay(local, server, alive);
  }
  return pushSettings(local, result, alive);
}

/** The server answers again: hand back what happened here (or take its state), then leave local mode. */
function reconcile(): Promise<void> {
  if (reconciling) return reconciling;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  const started = generation;
  const alive: Alive = () => {
    if (generation !== started) throw new Abandoned();
  };
  let run: Promise<void> | null = null;
  run = (async () => {
    try {
      alive();
      let server = await api.player();
      let result = server;
      // the device may move on while the requests are out (a track ends): push again then
      for (let round = 0; round < 3; round++) {
        alive();
        const local = held();
        const key = playbackKey(local);
        result = local ? await handBack(local, server, alive) : server;
        if (playbackKey(held()) === key) break;
        server = result;
      }
      alive();
      leave(result);
    } catch (err) {
      if (err instanceof Abandoned || generation !== started) return;
      // Out of reach again: stay local; the next time it answers, this runs again. But one lost
      // request need not make the flag fall, and then nothing would call this a second time: the
      // device kept to itself, deaf to the others, until the app was reloaded.
      if (!isNetworkError(err)) console.warn("[mousa] could not hand playback back to the server:", (err as Error).message);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (getState().localMode && isReachable()) void reconcile();
      }, RECONCILE_RETRY_MS);
    } finally {
      if (reconciling === run) reconciling = null;
    }
  })();
  reconciling = run;
  return run;
}

/** Resolves once a hand-back under way (if any) is over: local mode has ended, or failed to. */
export async function localPlayerSettled(): Promise<void> {
  if (getState().localMode && isReachable() && !reconciling) void reconcile();
  await reconciling?.catch(() => undefined);
}

/**
 * Another account signed in on this device: what was played here belongs to the one that
 * left, so nothing is handed back — local mode simply ends (the caller loads the new
 * account's player; if the server is out of reach, its snapshot starts local mode afresh).
 * A reconcile still in flight is cut off: it sends nothing more and applies nothing.
 */
export function abandonLocalMode(): void {
  generation++;
  reconciling = null;
  dirty = false;
  fromServer = null;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  audio.clearAdvance();
  if (getState().localMode) setState({ localMode: false });
}

function leave(server: PlayerState): void {
  dirty = false;
  // whatever the engine did on its own is in `server` now (or deliberately not)
  audio.dropPending();
  setState({ localMode: false });
  apply(server, "server");
  audio.flushVolume();
  console.info("[mousa] the server drives playback again");
}
