/**
 * Audio engine.
 *
 * The server owns the queue and the shared clock, and this element follows it: pausing on
 * the phone pauses the browser tab (the SSE stream delivers the new state) and vice versa.
 * With one exception that matters a lot — moving on when a track ends. The element knows
 * the moment the music stopped; the server can only guess from its clock, which started
 * before the first bytes arrived. So the device that plays starts the next track itself, at
 * once, and then tells the server (PUT /finished, or PUT /sync when it picked something the
 * server would not). The server's ticker only ends a track a few seconds after its clock
 * says it is over, for when nobody is listening.
 *
 * The same goes for a press on the device that plays: a list started, next, previous, resume.
 * Waiting for the server's answer put a round trip — and, with a long queue, a megabyte of
 * state — between the tap and the music. So the device that will play (wouldPlayHere) starts
 * the track itself, inside the tap (playNow, resumeHere), and the command goes to the server
 * alongside; the answer, naming the same track, then changes nothing that is heard.
 *
 * There is exactly one <audio> element for the life of the page, and a track change only
 * swaps its `src` and calls play() in the same task. iOS lets a page keep playing in the
 * background (lock screen, CarPlay) only while that element stays "blessed" by an earlier
 * user gesture — a new element, or anything that waits for a tap, would stop the music. The
 * same goes for skipping a track that cannot play: a backgrounded page may be suspended
 * moments after its audio stops, so the skip happens in the event handler (or timer) that
 * noticed, synchronously, and the server is told afterwards — never the other way round.
 *
 * Only the account's *active device* makes a sound (state.activeDevice, Spotify Connect
 * style): every other device signed in is a remote control. Its element holds no source and
 * it never reports positions or track ends, so two devices can no longer play over each other
 * or fight over the server's clock. "Listen here" (listenHere) moves playback to this device.
 *
 * Where the audio comes from: the device's own copy when it has one ready — a download
 * (offline.ts), or the next song fetched ahead while this one played (prefetch.ts) — which is
 * instant and needs no network, else the server's stream. Offline, a track the device holds
 * no copy of is not playable and is skipped. sources.ts holds that rule, for every caller.
 *
 * A song that cannot play only because the server is out of reach does not end the music: the
 * engine holds on it, still "playing", and starts it the moment the server answers again (see
 * waitForServer). A phone loses its network for a minute many times a day, and a stop there was
 * a stop for good — someone had to take the phone out and press play.
 *
 * Every decision that can stop the music — a song's end, a stall, an error, a stop — goes to
 * the playback log (playback-log.ts), which reaches the server's log once it can. When music
 * stops on a phone nobody was looking at, that log says why (docs/PLAYBACK.md).
 */
import {
  api,
  ApiError,
  authHeaders,
  fetchWithTimeout,
  isNetworkError,
  streamUrl,
  type PlayerState,
  type QueueItem,
} from "./api.ts";
import {
  advanceReport,
  advanceTarget,
  DRIFT_TOLERANCE_MS,
  driftAction,
  errorAction,
  isFreshStart,
  isLocalSession,
  isMuted,
  isNetworkMediaError,
  isOwnReportEcho,
  isStaleFrame,
  metadataSeekTarget,
  playbackMoved,
  predictPlaysHere,
  stallAction,
  strandedAction,
  watchdogVerdict,
  withCurrentItem,
  withPosition,
  withVolume,
  type PlaybackPoint,
} from "./audio-policy.ts";
import { isReachable, noteHeard, onReachabilityChange, probeNow } from "./connectivity.ts";
import { isThisDevice, thisDevice } from "./device.ts";
import { ensureObjectUrl, evictBroken, isCached } from "./offline.ts";
import { pickAdjacent, playOrderIndexOf, playOrderOf } from "./play-order.ts";
import { logPlayback } from "./playback-log.ts";
import { dropPrefetched, songSounds } from "./prefetch.ts";
import { hasSource, isPlayable, readyUrl, sourceName } from "./sources.ts";
import { getState, setState } from "./store.ts";
import { isAudioTab, onTabAudio, takeAudio } from "./tab-audio.ts";

/** Transient failures (network blips, a 5xx) are retried this many times per track. */
const MAX_RETRIES = 3;
/**
 * After this many tracks in a row are skipped for failing (no 'playing' in between, and no
 * track or play chosen by someone — see sync), stop: a whole pass of a queue that cannot play
 * must end in silence, not spin.
 */
const MAX_FAILED_TRACKS = 5;
/** Playing, but no sound for this long after 'waiting' / 'stalled': the stream is stuck. */
const STALL_TIMEOUT_MS = 8000;
/**
 * After "Listen here", frames no newer than the state it was pressed on still name the old
 * device: for this long they do not silence this one again (the server's answer is on its way).
 */
const CLAIM_HOLD_MS = 8000;
/**
 * A pause from elsewhere lands on the server clock, which may run ahead of what this device
 * plays by a second or two. Within this distance the element stays where it stopped (and tells
 * the server so) instead of seeking forward — the jump people heard on every resume.
 */
const PAUSE_IN_PLACE_MS = 10_000;
/** A new source asked to play that has made no sound after this long is stuck too. */
const START_TIMEOUT_MS = 10_000;
/** A probe answered no sooner than this: the link is slow, and the song waits in the same queue (onStuck)… */
const SLOW_ANSWER_MS = 1500;
/** …for this long at most. */
const SLOW_LINK_LIMIT_MS = 60_000;
/** The HEAD request that asks the server why a stream failed. */
const PROBE_TIMEOUT_MS = 5000;
/**
 * With the server taken for unreachable, a track this close to its end has it asked again: a
 * server that answers by now (a probe that failed in the background, a network handover) gets
 * the next song fetched or streamed, instead of it being skipped as "not on this device".
 */
const END_PROBE_MS = 30_000;
/**
 * While this device plays with the server taken for unreachable, and the next song is not on
 * the device, the server is asked again this often: the flag is what keeps that song from being
 * fetched ahead, and its own probes back off to one a minute.
 */
const PLAYING_PROBE_MS = 15_000;
/** Holding on a song for the server (waitForServer): how often it is asked again. */
const WAIT_PROBE_MS = 10_000;
/** …and for how long, before the engine stops after all (the phone is offline for the day). */
const WAIT_LIMIT_MS = 15 * 60_000;
/** Retries when telling the server that the system paused or resumed the music fails on the way. */
const TELL_RETRY_MS = [0, 1000, 3000, 10_000];
/**
 * Presses of next / previous closer together than this are someone looking for a song: the ones
 * on the way are not streamed (each stream costs a slow link megabytes nobody hears, and the
 * song landed on waits behind them), nor told to the server one by one. A song on the device
 * plays at once all the same.
 */
const RAPID_STEP_MS = 1500;
/**
 * …and after this long without another press, that is the song: hardly a wait where streams start
 * at once, and longer than the pause between two presses where they do not (settleMs).
 */
const STEP_SETTLE_MS = { fast: 250, unknown: 600, slow: 1200 };
/** A stream that sounds within this is on a fast link; one that takes longer than SLOW is on a slow one. */
const FAST_START_MS = 500;
const SLOW_START_MS = 900;
/** Retries when telling the server where a press went fails on the way. */
const STEP_RETRY_MS = [0, 2000, 5000, 10_000];
/** Retries when telling the server about a local advance fails on the way. */
const REPORT_RETRY_MS = [2000, 5000, 10_000];
/** A local advance the server has not confirmed after this long is looked into. */
const CONFIRM_AFTER_MS = 15_000;

// play-order helpers live in play-order.ts (shared with the offline modules), and where a song
// plays from in sources.ts; re-exported here for the modules that already import them from the engine
export { isPlayable, playOrderIndexOf, playOrderOf };

/** Where a state applied through the app came from: the server, or this device (local-player.ts, the engine's own moves). */
export type StateOrigin = "server" | "local";

/**
 * A track the engine moved to without the server — by itself (the last one ended, or failed),
 * or for a command given here that the server has not answered yet (playNow: a list started,
 * next, previous) — not confirmed by the server yet.
 */
interface Advance {
  /** updatedAt of the state it moved on from: frames no newer than that describe the past */
  fromUpdatedAt: number;
  toTrackId: number;
  toQueueIndex: number;
  /**
   * The items this chain of moves has left (A and B in A → B → C, B having failed, or been
   * skipped, before the server confirmed it): the server showing those is old news (see
   * isStaleFrame). `queueIndex` null: any index (a list started here: the server's may differ).
   */
  passed: Array<{ trackId: number; queueIndex: number | null }>;
  /**
   * A new queue started here (a list, a row): its session is made up on this device, so the
   * server's answer confirms it by the track alone — its queue indices may differ (it leaves
   * out what its library no longer knows) — and nothing is reported against it meanwhile.
   */
  start?: boolean;
  /**
   * That start failed (stuck, gone, would not decode) before the answer came: there is no
   * queue to move on in yet, so the answer, once here, is moved on from (see sync).
   */
  failed?: boolean;
  /** Stepped on from a list started here that the server has not answered yet (see rebase). */
  afterStart?: boolean;
  /** The song that list was started on: what tells the server's answer to it from an older one's. */
  startTrackId?: number;
}

/** A PUT /sync this device sent, and when (performance.now()). */
type SentReport = PlaybackPoint & { at: number };

class AudioEngine {
  readonly el: HTMLAudioElement = new Audio();
  private loadedTrackId: number | null = null;
  /** The element plays the device's own copy (an object URL), not the server's stream. */
  private loadedFromLocal = false;
  /** Offline, and the loaded track is not on the device: nothing to play it from. */
  private unloadable = false;
  private state: PlayerState | null = null;
  /** The updatedAt of the last state applied: an equal one is a heartbeat, a new one a real change. */
  private lastUpdatedAt: number | null = null;
  /**
   * Where the server says playback is, and when (on OUR clock) we heard it. Extrapolating
   * from local receipt time instead of comparing Date.now() with the server's timestamp
   * keeps a device whose clock is a few seconds off from seeking constantly.
   */
  private anchor = { positionMs: 0, at: 0, playing: false, durationMs: 0 };
  /** Seek once the element knows its duration (setting currentTime earlier is unreliable). */
  private seekOnMetadata = false;
  /**
   * The loaded track started at (or near) its beginning: it plays from its first note. The
   * clock kept running while the bytes were in flight, and seeking to it on arrival used to
   * clip every intro by however long loading took.
   */
  private freshStart = false;
  /** Where to resume once metadata is in (a reload after a stall or error), instead of the clock. */
  private resumeAtMs: number | null = null;
  /** Whether the loaded source has reached its metadata (a reload before that starts over). */
  private metadataSeen = false;
  /** The element's last position on this track, for reloads (a new src resets currentTime). */
  private lastPositionMs = 0;
  /** The server was asked again near the end of the loaded track (END_PROBE_MS). */
  private endProbed = false;
  /** When (performance.now()) the server was last asked again while this device played without it. */
  private lastPlayingProbeAt = -Infinity;
  /**
   * The loaded song cannot play only because the server is out of reach: the engine holds on it
   * (the state still says playing) and starts it at `atMs` once the server answers (null: where
   * the clock says, for a song that never started). See waitForServer.
   */
  private waiting: { trackId: number; atMs: number | null; since: number; timer: ReturnType<typeof setTimeout> | null } | null = null;
  /** When (performance.now()) the loaded song first had to wait for the server: WAIT_LIMIT_MS runs from here. */
  private waitingSince: number | null = null;
  /**
   * The server is being told that the system paused the music, or started it again (tellServer):
   * what it should end up saying, until it has answered that.
   */
  private telling: { playing: boolean; positionMs: number } | null = null;
  /** The system paused the music here, on this track, then: until it plays again or pause is pressed. */
  private systemPause: { trackId: number; at: number } | null = null;
  /** The `updatedAt` of the last pause of the server's that reclaim() answered: once is enough. */
  private reclaimed: number | null = null;
  /** The account (epoch) keepTelling() is running for, if it is: one request at a time. */
  private tellingFor: number | null = null;
  /** A stream not asked for yet, because the presses are still coming (RAPID_STEP_MS). */
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  /** When (performance.now()) a song was last chosen here (playNow). */
  private chosenAt = Number.NEGATIVE_INFINITY;
  /** The queue the unconfirmed moves (`advance`) began in. */
  private leftSessionId: string | null = null;
  /** How long the last stream took to make a sound (or was given without making one). */
  private startMs: number | null = null;
  /** The last choice came right after another one. */
  private rapid = false;
  /** The account (epoch) keepTellingSteps() is running for, if it is: one request at a time. */
  private steppingFor: number | null = null;
  /** When (performance.now()) bytes of the loaded stream last arrived. */
  private streamedAt = Number.NEGATIVE_INFINITY;
  /** When the loaded source was set (performance.now()), until it first made a sound: the playback log's gap. */
  private loadedAt: number | null = null;
  /** A volume the user is dragging to that the server has not confirmed yet. */
  private pendingVolume: number | null = null;
  private volumeTimer: ReturnType<typeof setTimeout> | null = null;
  private retries = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private failedTracks = 0;
  /** Stalls on the loaded track: the first reloads it, the second skips it. */
  private stalls = 0;
  /** Since when (performance.now()) a stream has been waited for because the link, not the stream, is slow. */
  private slowSince: number | null = null;
  /** Fires when the element should be making sound and is not (see armWatchdog). */
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private watchdogFrom = 0;
  /** Set once /api/player/finished answered 404: an older server advances on its own. */
  private finishedUnsupported = false;
  /**
   * The track the engine started by itself (the last one ended, or failed), before the
   * server confirmed it. Until a newer frame arrives, frames still showing the item it left
   * are stale and must not drag the element back.
   */
  private advance: Advance | null = null;
  /**
   * Play or pause pressed here and shown at once (resumeHere, pauseHere), on the state with this
   * updatedAt: until the server's answer, a frame no newer than it that says otherwise is old
   * news — a heartbeat sent just before the press would start the music it had just stopped.
   */
  private intent: { playing: boolean; fromUpdatedAt: number } | null = null;
  private confirmTimer: ReturnType<typeof setTimeout> | null = null;
  /** When (performance.now()) the engine last told the server its position. */
  private lastReportAt = -Infinity;
  /** The last PUT /sync sent, to know its echo (isOwnReportEcho). */
  private lastSent: SentReport | null = null;
  /** Report retries waiting to go (cleared on an account switch). */
  private reportTimers = new Set<ReturnType<typeof setTimeout>>();
  /**
   * Bumped by reset() (another account): an answer to a request sent before it belongs to the
   * account that left and is not applied.
   */
  private epoch = 0;
  /**
   * Pauses this engine (or the app, through pauseElement) asked for whose 'pause' event has
   * not arrived yet. Any other pause came from the system — AirPods taken out, a phone call,
   * another app taking the audio — and is a real pause, not something to undo.
   *
   * Back to zero whenever the element is given a new source or unloaded: loading drops the
   * events the element still had to deliver, the 'pause' of a pause() made just before among
   * them. Counted on, each of those (the first tap: prime() and the load that follows it; a
   * device going quiet) made the next pause of the system's look like our own — it was not
   * passed on, and the server's next heartbeat started the music again.
   */
  private ownPauses = 0;
  /** True once play() has run inside a user gesture, which iOS requires once per element. */
  private primed = false;
  private blocked = false;
  /** "Listen here" was pressed on the state with this updatedAt, at this time (see CLAIM_HOLD_MS). */
  private claim: { fromUpdatedAt: number; at: number } | null = null;
  private apply: ((state: PlayerState, origin: StateOrigin) => void) | null = null;
  private onBlockedChange: ((blocked: boolean) => void) | null = null;
  private onWaitingChange: ((waiting: boolean) => void) | null = null;
  private onPlaybackChange: (() => void) | null = null;

  constructor() {
    this.el.preload = "auto";
    this.el.crossOrigin = "anonymous";
    this.el.setAttribute("playsinline", "");
    this.el.setAttribute("x-webkit-airplay", "allow");
    // keep the element in the DOM: some browsers are happier, and it makes the
    // player inspectable from devtools
    this.el.style.display = "none";
    if (document.body) document.body.appendChild(this.el);
    else document.addEventListener("DOMContentLoaded", () => document.body.appendChild(this.el), { once: true });

    this.el.addEventListener("ended", () => this.handleEnded());
    this.el.addEventListener("error", () => this.handleError());
    this.el.addEventListener("loadedmetadata", () => {
      this.metadataSeen = true;
      if (!this.seekOnMetadata) return;
      this.seekOnMetadata = false;
      const target = metadataSeekTarget({ expectedMs: this.expectedMs(), freshStart: this.freshStart, resumeAtMs: this.resumeAtMs });
      this.resumeAtMs = null;
      if (target !== null) this.seekElement(target);
    });
    // On 'play', not only once there is sound: a stream whose connection went with the call has
    // to buffer first, and until the state says playing any frame would pause it again.
    this.el.addEventListener("play", () => this.noteResumedBySystem());
    this.el.addEventListener("playing", () => {
      if (this.loadedAt !== null) {
        if (!this.loadedFromLocal) this.startMs = performance.now() - this.loadedAt;
        logPlayback("playing", { track: this.loadedTrackId, from: this.loadedFromLocal ? "copy" : "stream", afterMs: performance.now() - this.loadedAt });
        this.loadedAt = null;
      }
      this.slowSince = null;
      songSounds();
      this.retries = 0;
      this.failedTracks = 0;
      this.primed = true;
      this.systemPause = null;
      this.disarmWatchdog();
      this.setBlocked(false);
      // it plays after all (the browser picked a stalled request up again by itself)
      this.endWait();
      this.waitingSince = null;
      this.noteResumedBySystem();
      this.onPlaybackChange?.();
    });
    this.el.addEventListener("pause", () => {
      const own = this.ownPauses > 0;
      if (own) this.ownPauses--;
      // a src swap queues a 'pause' that lands after the play() which followed it: only a
      // pause that is still true counts
      if (this.el.paused) {
        this.disarmWatchdog();
        if (!own) this.notePausedBySystem();
      }
      this.onPlaybackChange?.();
    });
    // A request can hang without ever failing: no 'error', the element just waits, and
    // nothing else would ever notice. The watchdog does.
    this.el.addEventListener("waiting", () => this.armWatchdog(STALL_TIMEOUT_MS));
    this.el.addEventListener("stalled", () => this.armWatchdog(STALL_TIMEOUT_MS));
    this.el.addEventListener("timeupdate", () => this.noteProgress());
    // bytes of a stream: slow, then, not stuck — and proof that the server answers
    this.el.addEventListener("progress", () => {
      if (this.loadedFromLocal || !this.el.getAttribute("src")) return;
      this.streamedAt = performance.now();
      noteHeard();
    });
    // a volume still on its way when the server went out of reach becomes part of the device's
    // own state (flushVolume); back online outside local mode, one still pending is sent (in
    // local mode, local-player.ts hands it back once it leaves)
    onReachabilityChange((reachable) => {
      // first: the song held for the server starts before anything else is sent
      if (reachable) this.retryWaiting("the server answers again");
      if (!reachable || !getState().localMode) this.flushVolume();
    });
    onTabAudio((change) => {
      const state = this.state;
      if (change === "lost") this.goQuiet();
      if (!state) return;
      if (change === "inherited" && state.isPlaying && this.isActiveHere(state)) this.pausedHere(state, this.expectedMs());
      // the page was open before it was known to be the one that plays: follow what it holds
      if (change === "first") this.sync(withPosition(state, this.expectedMs(), state.isPlaying, Date.now()));
      // the player bar says where the music plays
      setState({ player: getState().player });
    });
  }

  /** How states the engine produces (its own moves, the server's answers to it) get applied. */
  setApply(apply: (state: PlayerState, origin: StateOrigin) => void): void {
    this.apply = apply;
  }

  /** Told when autoplay was refused (and when that stops being true). */
  setBlockedListener(listener: (blocked: boolean) => void): void {
    this.onBlockedChange = listener;
  }

  /** Told when the engine starts (and stops) holding on a song until the server can be reached. */
  setWaitingListener(listener: (waiting: boolean) => void): void {
    this.onWaitingChange = listener;
  }

  /** Told when the element starts or stops making sound. */
  setPlaybackListener(listener: () => void): void {
    this.onPlaybackChange = listener;
  }

  get isBlocked(): boolean {
    return this.blocked;
  }

  /** The engine moved on by itself and the server has not confirmed it yet. */
  get hasUnconfirmedAdvance(): boolean {
    return this.advance !== null;
  }

  /** Play or pause happened here (a press, the system) and the server has not confirmed it yet. */
  get hasUnconfirmedIntent(): boolean {
    return this.intent !== null;
  }

  /** The song here streams, and has yet to make a sound. */
  get isStarting(): boolean {
    return this.settleTimer !== null || (this.loadedAt !== null && !this.loadedFromLocal);
  }

  /** A list started here (playNow with `start`) that the server has not answered yet. */
  get hasPendingStart(): boolean {
    return this.advance?.start === true || this.advance?.afterStart === true;
  }

  /**
   * The server's answer to a list started here, when this device has stepped on in that list
   * since: the server's queue, on the song this device is on now. The server is told (tellStep).
   * Null for any other state. `refused`: the server would not take the step, the queue it was
   * in being gone, and shows a song this device has left: on in the queue it has now.
   */
  rebase(state: PlayerState, { refused = false }: { refused?: boolean } = {}): PlayerState | null {
    const advance = this.advance;
    const current = this.state;
    if (!advance || advance.start || !current?.track || isLocalSession(state.sessionId) || !state.track) return null;
    // (two lists started one right after the other: the first one's answer is not the second's)
    if (!refused && (!advance.afterStart || state.track.id !== advance.startTrackId)) return null;
    if (state.updatedAt <= advance.fromUpdatedAt || !isThisDevice(state.activeDevice) || !this.isStale(state)) return null;
    // the song left when the list was started, its queue still the server's: no answer yet
    if (!refused && state.sessionId === this.leftSessionId) return null;
    const trackId = current.track.id;
    const item = state.queue.find((q) => q.index === current.queueIndex && q.track.id === trackId) ?? state.queue.find((q) => q.track.id === trackId);
    if (!item) {
      this.clearAdvance();
      return null;
    }
    const order = playOrderOf(state) ?? state.queue.map((q) => q.index);
    const moved = withPosition(
      withCurrentItem(state, item, Math.max(0, order.indexOf(item.index)), Date.now(), current.isPlaying),
      this.position(current),
      current.isPlaying,
      Date.now(),
    );
    this.advance = { ...advance, fromUpdatedAt: state.updatedAt, toTrackId: trackId, toQueueIndex: item.index, afterStart: false, startTrackId: undefined };
    this.state = moved;
    this.anchor = { positionMs: moved.positionMs, at: performance.now(), playing: moved.isPlaying, durationMs: moved.durationMs };
    this.armConfirm(this.advance);
    this.tellStep();
    return moved;
  }

  /** The volume the user set that the server has not taken yet, if any. */
  get pendingVolumeLevel(): number | null {
    return this.pendingVolume;
  }

  /**
   * Whether a server frame describes the past: it still shows the item the engine moved on
   * from, and is no newer than the state it moved on from. applyPlayer drops those.
   */
  isStale(
    state: Pick<PlayerState, "queueIndex" | "updatedAt" | "isPlaying" | "pausedAway"> & { track: { id: number } | null; activeDevice?: PlayerState["activeDevice"] },
  ): boolean {
    // The server has yet to hear that the system paused (or resumed) the music here. Until it
    // has, a frame that says otherwise is from before that, however new it is: its clock ran on
    // while this phone was in a call, or it is only now taking the pause the resume undid.
    // (Playback moved to another device meanwhile is news all the same.)
    if (this.telling && state.isPlaying !== this.telling.playing && (!state.activeDevice || isThisDevice(state.activeDevice))) return true;
    // Paused by the server because this device seemed gone (its stream was), while the music never
    // stopped here: say so, instead of stopping it.
    if (state.pausedAway && this.reclaim(state.updatedAt)) return true;
    const intent = this.intent;
    if (intent && typeof state.updatedAt === "number" && state.updatedAt <= intent.fromUpdatedAt && state.isPlaying !== intent.playing) {
      return true;
    }
    const current = this.state;
    // playback moved to another device after a step here: news, whatever song it is on
    if (this.advance && !this.advance.start && state.activeDevice && !isThisDevice(state.activeDevice) && (state.updatedAt ?? 0) > this.advance.fromUpdatedAt) return false;
    return isStaleFrame(state, this.advance, current ? { trackId: current.track?.id ?? null, queueIndex: current.queueIndex } : null);
  }

  /**
   * Whether play pressed here now will play here (predictPlaysHere: the server's claimFor rule,
   * as far as this device can tell). Only then does a command start the audio inside the tap.
   */
  wouldPlayHere(state: PlayerState | null = this.state): boolean {
    if (!state) return false;
    if (this.isActiveHere(state)) return true;
    const holder = state.activeDevice ?? null;
    const devices = getState().devices.length > 0 ? getState().devices : (state.devices ?? []);
    return predictPlaysHere({
      holderId: holder?.id ?? null,
      thisDeviceId: thisDevice.id,
      isPlaying: state.isPlaying,
      holderConnected: holder !== null && devices.some((device) => device.id === holder.id),
      pausedForMs: Date.now() - state.positionUpdatedAt,
    });
  }

  /** Forget a local advance (the local transport hands playback back and takes the server's word). */
  clearAdvance(): void {
    this.advance = null;
    if (this.confirmTimer) clearTimeout(this.confirmTimer);
    this.confirmTimer = null;
  }

  /**
   * Whether this device is the one that plays `state`: the server names it (activeDevice), and
   * the local transport names this device for what it plays offline. A state that names none
   * plays nowhere — it used to play everywhere (for servers from before devices), which is
   * every device at once the moment such a state turns up (an old offline snapshot). Just
   * after "Listen here", until the server's answer arrives, this device plays.
   */
  isActiveHere(state: PlayerState | null = this.state): boolean {
    // one tab of this browser makes the sound; the others are remotes of it (tab-audio.ts)
    if (!state || !isAudioTab()) return false;
    if (isThisDevice(state.activeDevice)) {
      this.claim = null;
      return true;
    }
    const claim = this.claim;
    if (claim) {
      const pending = performance.now() - claim.at < CLAIM_HOLD_MS && (typeof state.updatedAt !== "number" || state.updatedAt <= claim.fromUpdatedAt);
      if (pending) return true;
      this.claim = null;
    }
    return false;
  }

  /** Reconcile the element with the state the app holds (the server's, or one built locally). */
  sync(state: PlayerState | null): void {
    if (!state) return;
    // the engine's own move (advanceLocally, stopLocally), applied through the app
    const own = state === this.state;
    const previous = this.state;
    // where the clock held so far has got to by now, before the new state re-anchors it
    const previousMs = this.expectedMs();
    const updatedAt = typeof state.updatedAt === "number" ? state.updatedAt : null;
    const newUpdate = updatedAt === null || updatedAt !== this.lastUpdatedAt;
    let confirmsAdvance = false;
    let failedStart = false;
    const advance = this.advance;
    if (advance && (updatedAt === null || updatedAt > advance.fromUpdatedAt)) {
      // anything newer than the state the engine moved on from is the server's answer — to
      // us (it confirms the item we started) or to someone else (and then it wins)
      confirmsAdvance = state.track?.id === advance.toTrackId && (advance.start === true || state.queueIndex === advance.toQueueIndex);
      failedStart = confirmsAdvance && advance.failed === true;
      this.clearAdvance();
    } else if (advance?.start && !own) {
      // a start not answered yet, replaced by a state built on this device (the server went out
      // of reach on the way and the local transport took the list over): that one plays now
      this.clearAdvance();
    }
    // the answer to a play or pause pressed here (or anything newer), or the local transport's
    // own state: the press is no longer the thing to hold on to
    if (this.intent && (updatedAt === null || updatedAt > this.intent.fromUpdatedAt || !own)) this.intent = null;
    this.lastUpdatedAt = updatedAt;
    this.state = state;
    this.anchor = { positionMs: state.positionMs, at: performance.now(), playing: state.isPlaying, durationMs: state.durationMs };

    const trackId = state.track?.id ?? null;
    if (!this.isActiveHere(state)) {
      // a remote control: silent, no source (nothing buffers), nothing reported
      this.goQuiet();
      this.applyVolume(state);
      return;
    }
    // Someone chose what plays now (a command here or elsewhere, the server's pick): a fresh
    // run of failures starts — else, once MAX_FAILED_TRACKS tripped, every later failure
    // would stop playback instead of skipping the track.
    if (!own && ((trackId !== this.loadedTrackId && trackId !== null) || (state.isPlaying && !previous?.isPlaying))) {
      this.failedTracks = 0;
    }
    // the track a list started here on could not play, and this is the server's queue for it at
    // last: go on from it to the next one that can, as if it had failed just now
    if (failedStart && trackId !== null && trackId === this.loadedTrackId && state.isPlaying) {
      this.advanceLocally("skip");
      return;
    }
    // a track that could not load offline gets another chance once it can (online again, or downloaded)
    // a track the server picked arrives after a round trip anyway: worth opening the device's
    // copy for it (a few ms) rather than streaming what is already here
    if (trackId !== this.loadedTrackId || (this.unloadable && trackId !== null && hasSource(trackId))) {
      this.load(trackId, { preferStored: true });
    }

    this.applyVolume(state);

    if (trackId === null) {
      this.pauseElement();
      this.setBlocked(false);
      return;
    }

    if (this.waiting) {
      // holding on this song until the server can be reached: that starts it (retryWaiting),
      // not a state that says nothing new about it. Paused meanwhile, the hold is over.
      if (state.isPlaying && this.waiting.trackId === trackId) return;
      this.endWait();
    }

    if (this.unloadable) {
      // offline, and this track is not on the device: go on to one that is
      if (state.isPlaying) this.advanceLocally("skip");
      else this.pauseElement();
      return;
    }

    const actual =
      this.el.readyState >= HTMLMediaElement.HAVE_METADATA && Number.isFinite(this.el.currentTime) ? this.el.currentTime * 1000 : null;
    let moved = false;
    if (newUpdate) {
      const next: PlaybackPoint = { trackId, queueIndex: state.queueIndex, isPlaying: state.isPlaying, positionMs: state.positionMs };
      const sent = this.lastSent;
      if (isOwnReportEcho(next, sent ? { ...sent, sinceMs: performance.now() - sent.at } : null)) {
        this.lastSent = null; // one echo per report (the PUT answer and the broadcast share an updatedAt)
      } else {
        const held = previous
          ? { trackId: previous.track?.id ?? null, queueIndex: previous.queueIndex, isPlaying: previous.isPlaying, positionMs: previousMs }
          : null;
        moved = playbackMoved(held, next);
      }
    }
    // paused from elsewhere while this element plays: stop right here, and say where that is
    if (
      newUpdate &&
      !state.isPlaying &&
      previous?.isPlaying &&
      previous.track?.id === trackId &&
      !this.el.paused &&
      actual !== null &&
      Math.abs(actual - state.positionMs) <= PAUSE_IN_PLACE_MS
    ) {
      this.pauseElement();
      this.disarmWatchdog();
      this.setBlocked(false);
      if (Math.abs(actual - state.positionMs) > DRIFT_TOLERANCE_MS / 3) {
        this.anchor = { ...this.anchor, positionMs: actual };
        this.reportPosition();
      }
      return;
    }
    const action = driftAction({
      newUpdate,
      moved,
      confirmsAdvance,
      elementPlaying: !this.el.paused,
      readyState: this.el.readyState,
      driftMs: actual === null ? null : actual - this.expectedMs(),
      sinceReportMs: performance.now() - this.lastReportAt,
    });
    if (action === "follow") this.correctDrift();
    else if (action === "report") this.reportPosition();

    if (state.isPlaying) {
      if (this.el.paused && !this.waitingForServerToAdvance()) this.play();
    } else {
      this.pauseElement();
      this.disarmWatchdog();
      this.setBlocked(false);
    }
  }

  /** Forget everything about the previous account's playback (sign-in / sign-out). */
  reset(): void {
    // silent until the new account's state says what (if anything) to play
    this.pauseElement();
    // answers still on their way, and reports waiting to be retried, are the old account's
    this.epoch++;
    this.endSettle();
    for (const timer of this.reportTimers) clearTimeout(timer);
    this.reportTimers.clear();
    this.lastSent = null;
    this.state = null;
    this.lastUpdatedAt = null;
    this.clearAdvance();
    this.intent = null;
    this.disarmWatchdog();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.pendingVolume = null;
    this.failedTracks = 0;
    this.claim = null;
    this.endWait();
    this.waitingSince = null;
    this.telling = null;
    this.setBlocked(false);
  }

  /** Another device plays: stop, drop the source and anything this device had going on its own. */
  private goQuiet(): void {
    this.pauseElement();
    this.endSettle();
    this.disarmWatchdog();
    this.clearAdvance();
    this.endWait();
    this.waitingSince = null;
    this.telling = null;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.loadedTrackId !== null || this.el.getAttribute("src")) {
      this.loadedTrackId = null;
      this.unloadable = false;
      this.unloadElement();
    }
    this.setBlocked(false);
  }

  /**
   * Call synchronously from a user gesture (a click, a key, a media key). iOS only lets a
   * page start audio from a gesture once per element; after that, programmatic play() —
   * the one that runs when the server's answer arrives, or the next track starts in the
   * background — is allowed. The element is blessed without making a sound: whether it
   * should then play is the server answer's call (the gesture may well be "pause").
   */
  /** Stop the sound now, as this app's own decision (see ownPauses). */
  pauseElement(): void {
    if (this.el.paused) return;
    this.ownPauses++;
    this.el.pause();
  }

  prime(): void {
    takeAudio();
    if (this.primed) return;
    this.primed = true;
    if (!this.el.paused) return;
    const attempt = this.el.play();
    this.pauseElement();
    attempt?.catch(() => undefined);
  }

  /**
   * "Listen here": play on this device, from where playback is. Call it inside the tap: the
   * audio starts in the gesture (iOS needs that), and the others go silent once the server has
   * made this the active device. With this device already the active one (the browser refused
   * to autoplay) it only starts the element.
   */
  listenHere(): void {
    takeAudio();
    this.primed = true;
    const state = this.state;
    if (!state?.track) return;
    const alreadyHere = this.isActiveHere(state);
    // the source has to be set in this task (no stored copy to open first): play() follows at once
    if (this.loadedTrackId !== state.track.id) this.load(state.track.id);
    if (!alreadyHere) {
      this.claim = { fromUpdatedAt: typeof state.updatedAt === "number" ? state.updatedAt : 0, at: performance.now() };
      // follow the held state as the active device from here on, playing (sync plays it)
      const wasPlaying = state.isPlaying;
      this.sync({ ...state, isPlaying: true });
      if (!wasPlaying) this.anchor = { ...this.anchor, playing: true, at: performance.now() };
    } else {
      this.correctDrift();
      this.play();
    }
    // a device already playing here has nothing to ask
    if (alreadyHere && state.isPlaying) return;
    if (!isReachable()) return;
    const epoch = this.epoch;
    void api
      .transfer({ play: true })
      .then((next) => {
        if (epoch === this.epoch) this.apply?.(next, "server");
      })
      .catch((err: Error) => {
        this.claim = null;
        console.warn("[mousa] could not move playback to this device:", err.message);
        if (epoch === this.epoch) this.takeServerState();
      });
  }

  /**
   * Play `next` here at once — a state built on this device for a command the server has not
   * answered yet: a list started (`start`), next, previous. Call it inside the gesture, once
   * wouldPlayHere() said yes: the source is swapped and play() called in this task (from the
   * device's copy when it has one ready, else the stream), and the state goes through the app,
   * so the player bar, the lock screen and the queue show it in the same frame. The caller
   * sends the command; its answer naming the same track is taken without touching the audio
   * (sync: it confirms the advance), and frames from before it are old news (isStale). An
   * answer naming another track or device wins, as any server state does.
   *
   * This is what the engine does by itself at the end of a track (advanceLocally), for a press.
   */
  playNow(next: PlayerState, { start = false }: { start?: boolean } = {}): void {
    const track = next.track;
    if (!track) return;
    takeAudio();
    // the gesture blesses the element (iOS); this play() is inside it
    this.primed = true;
    this.disarmWatchdog();
    const held = this.state;
    const now = performance.now();
    this.rapid = now - this.chosenAt < RAPID_STEP_MS;
    this.chosenAt = now;
    // on top of a move the server has not confirmed yet it chains, as the engine's own moves do
    const earlier = this.advance;
    if (!earlier) this.leftSessionId = held?.sessionId ?? null;
    const advance: Advance = {
      fromUpdatedAt: earlier?.fromUpdatedAt ?? held?.updatedAt ?? next.updatedAt,
      toTrackId: track.id,
      toQueueIndex: next.queueIndex,
      passed: this.leaving(held),
      ...(start ? { start: true, startTrackId: track.id } : {}),
      ...(!start && (earlier?.start || earlier?.afterStart) ? { afterStart: true, startTrackId: earlier.startTrackId } : {}),
    };
    this.advance = advance;
    this.telling = null; // the command tells the server itself
    // someone chose this: a fresh run of failures starts (see sync)
    this.failedTracks = 0;
    this.state = next;
    this.anchor = { positionMs: next.positionMs, at: performance.now(), playing: next.isPlaying, durationMs: next.durationMs };
    if (track.id === this.loadedTrackId && !this.unloadable && !this.waiting && this.el.getAttribute("src") && !this.el.error) {
      // the same file again (the row of the track that plays): from its start
      this.seekElement(0);
    } else {
      // A stored copy whose URL is not open yet is worth the few milliseconds it takes to open
      // (no network at all) — in front. In the background, where iOS may suspend a page the
      // moment its audio stops, the source has to be set in this task: the stream it is.
      const inFront = typeof document === "undefined" || document.visibilityState === "visible";
      this.load(track.id, { preferStored: inFront, settle: inFront && this.rapid });
    }
    if (next.isPlaying) this.play();
    this.apply?.(next, "local");
    // a step on the server's queue is looked into if it goes unconfirmed (the command got lost
    // on the way): the server is told where this device went (checkConfirm). A start has no
    // server queue to report against — the caller deals with its command failing (dropPending).
    if (!start) this.armConfirm(advance);
  }

  /** The items a move from `held` leaves behind: what the chain so far has passed, and this one. */
  private leaving(held: PlayerState | null): Advance["passed"] {
    const passed = this.advance?.passed ?? [];
    if (!held?.track) return passed;
    // (started here: the server's index for it may be another one)
    const queueIndex: number | null = isLocalSession(held.sessionId) ? null : held.queueIndex;
    return [...passed, { trackId: held.track.id, queueIndex }];
  }

  /**
   * Tell the server where a press of next / previous went: that item (PUT /sync), not "one
   * further". Ten quick presses are then one or two requests instead of ten that a slow link
   * answers half a minute later, one song after the other; and one that got lost can be sent
   * again without going a song too far. One request at a time, always about the latest press.
   */
  tellStep(): void {
    const epoch = this.epoch;
    if (this.steppingFor === epoch) return;
    this.steppingFor = epoch;
    void this.keepTellingSteps(epoch).finally(() => {
      if (this.steppingFor === epoch) this.steppingFor = null;
    });
  }

  private async keepTellingSteps(epoch: number): Promise<void> {
    let failures = 0;
    let refusals = 0;
    for (;;) {
      if (epoch !== this.epoch) return;
      const quiet = performance.now() - this.chosenAt;
      const settle = this.settleMs();
      if (this.rapid && quiet < settle) {
        await new Promise((resolve) => setTimeout(resolve, settle - quiet));
        continue;
      }
      const advance = this.advance;
      const state = this.state;
      // confirmed or replaced; out of reach (local-player.ts hands it back); or a list started
      // here whose answer is still to come (rebase)
      if (!advance || !state?.track || !this.canReport(state)) return;
      const sent: SentReport = {
        trackId: state.track.id,
        queueIndex: state.queueIndex,
        positionMs: Math.round(this.heardPosition(state)),
        isPlaying: state.isPlaying,
        at: performance.now(),
      };
      this.lastSent = sent;
      this.lastReportAt = sent.at;
      try {
        const next = await api.playerSync({ sessionId: state.sessionId, trackId: state.track.id, queueIndex: state.queueIndex, positionMs: sent.positionMs, isPlaying: sent.isPlaying });
        if (epoch !== this.epoch) return;
        failures = 0;
        if (this.advance !== advance) {
          // confirmed by the live stream meanwhile — or pressed on: that is what to tell now
          if (!this.advance) return;
          continue;
        }
        // (an answer that does not confirm the step: another device plays, and wins)
        if (next.track?.id !== sent.trackId || next.queueIndex !== sent.queueIndex) this.clearAdvance();
        this.apply?.(next, "server");
        return;
      } catch (err) {
        if (epoch !== this.epoch) return;
        if (this.lastSent === sent) this.lastSent = null;
        if (this.advance !== advance) {
          if (!this.advance) return;
          continue;
        }
        if (!isNetworkError(err)) {
          // refused: the queue it was in is gone. Showing a song left here, the server has only
          // not heard yet; showing any other, someone chose that, and it plays
          const latest = refusals++ < 2 ? await api.player().catch(() => null) : null;
          if (epoch !== this.epoch) return;
          if (this.advance !== advance) {
            if (!this.advance) return;
            continue;
          }
          const moved = latest && this.rebase(latest, { refused: true });
          if (moved) {
            this.apply?.(moved, "local");
            continue;
          }
          if (latest) {
            this.clearAdvance();
            this.apply?.(latest, "server");
          } else this.takeServerState();
          return;
        }
        const delay = STEP_RETRY_MS[failures++];
        if (delay === undefined || !(await probeNow())) return;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  /**
   * Resume pressed here, where this device plays (or will: wouldPlayHere): the element goes on
   * at once, inside the gesture, from where it stopped — the server resumes from the same place
   * (the pause told it where that was) and its answer confirms it. False when it cannot be done
   * here and the caller just waits for the server, as before: nothing loaded, another device
   * plays, or paused on the very end of a track (the server goes on to the next one then).
   */
  resumeHere(): boolean {
    const state = this.state;
    if (!state?.track || !this.wouldPlayHere(state)) return false;
    if (state.isPlaying && !this.el.paused) return false;
    const positionMs = this.heardPosition(state);
    if (state.durationMs > 0 && positionMs >= state.durationMs - DRIFT_TOLERANCE_MS) return false;
    this.primed = true;
    const resumed: PlayerState = { ...withPosition(state, positionMs, true, Date.now()), activeDevice: { id: thisDevice.id, name: thisDevice.name } };
    this.intent = { playing: true, fromUpdatedAt: state.updatedAt };
    this.telling = null; // the press tells the server itself
    this.state = resumed;
    this.anchor = { positionMs: resumed.positionMs, at: performance.now(), playing: true, durationMs: resumed.durationMs };
    // a remote control taking playback over has no source yet: from where the clock says
    if (this.loadedTrackId !== state.track.id || this.unloadable || this.waiting || this.el.error) this.load(state.track.id);
    this.play();
    this.apply?.(resumed, "local");
    return true;
  }

  /**
   * The command a playNow() was for failed (the server refused it, or never had it): forget
   * the move, so the server's state — fetched by the caller — is followed again.
   */
  dropPending(): void {
    if (this.advance) this.clearAdvance();
    this.intent = null;
  }

  /**
   * Pause pressed here: the sound stops now (whichever device this is, nothing plays here
   * after it), and the state says paused at once — at the element's own position — so the
   * player bar, the lock screen and the next press of the toggle (play, not pause again) agree
   * with what is heard. The caller tells the server; its answer confirms it.
   */
  pauseHere(): void {
    this.pauseElement();
    this.systemPause = null;
    this.telling = null; // the press tells the server itself
    const state = this.state;
    if (!state?.track || !state.isPlaying) return;
    this.intent = { playing: false, fromUpdatedAt: state.updatedAt };
    const paused = withPosition(state, this.heardPosition(state), false, Date.now());
    this.state = paused;
    this.anchor = { positionMs: paused.positionMs, at: performance.now(), playing: false, durationMs: paused.durationMs };
    this.disarmWatchdog();
    this.apply?.(paused, "local");
  }

  /** This device's identity (for the UI: "Playing on …"). */
  get device(): typeof thisDevice {
    return thisDevice;
  }

  /**
   * Play pressed (lock screen, headphones) while the element claims to play but has no data
   * — a request that hangs. Load it again where it stopped, inside the gesture.
   */
  kick(): void {
    // held for the server: someone pressing play is worth a try whatever the flag says
    if (this.waiting) {
      this.retryWaiting("play pressed", true);
      return;
    }
    const trackId = this.loadedTrackId;
    if (trackId === null || this.el.paused || this.el.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) return;
    if (!this.state?.isPlaying) return;
    this.reload(trackId, this.resumePositionMs());
  }

  /** Move the element right away (lock-screen scrubbing); the server call follows. */
  seekLocal(positionMs: number): void {
    this.anchor = { ...this.anchor, positionMs, at: performance.now() };
    // an explicit position wins over "a new track starts at its beginning"
    this.freshStart = false;
    this.resumeAtMs = null;
    this.seekElement(positionMs);
  }

  /** Volume is the one thing the client owns; report it back (debounced). */
  setVolume(volume: number): void {
    const clamped = Math.max(0, Math.min(1, volume));
    this.pendingVolume = clamped;
    if (this.state) this.applyVolume(this.state);
    else this.el.volume = clamped;
    if (this.volumeTimer) clearTimeout(this.volumeTimer);
    this.volumeTimer = setTimeout(() => {
      this.volumeTimer = null;
      this.flushVolume();
    }, 150);
  }

  /**
   * Send the volume the server has not taken yet. Offline it becomes part of the device's own
   * state instead — as the server would set it, see withVolume — so it shows, holds against
   * later local commands, and is handed back with the rest (local-player.ts). In local mode
   * with the server answering again (the hand-back under way) it waits: local-player.ts sends
   * it once it has left local mode.
   */
  flushVolume(): void {
    const clamped = this.pendingVolume;
    if (clamped === null || this.volumeTimer) return;
    if (!isReachable()) {
      const state = this.state;
      // no state to hold it yet: it waits, as set here
      if (!state) return;
      this.pendingVolume = null;
      this.apply?.(withVolume(state, clamped), "local");
      return;
    }
    if (getState().localMode) return;
    // Compared with what the server holds, not with what this tab sent last: that
    // started at 0, so dragging to 0 was never sent at all.
    const server = this.state;
    if (server && !server.muted && Math.abs(server.volume - clamped) < 0.005) {
      this.pendingVolume = null;
      return;
    }
    const epoch = this.epoch;
    void api
      .volume(clamped)
      .then((next) => {
        if (epoch !== this.epoch) return;
        if (this.pendingVolume === clamped) this.pendingVolume = null;
        this.apply?.(next, "server");
      })
      .catch((err) => {
        // kept: the server went out of reach on the way, and that turned it into a local
        // state already (the reachability listener) — or it is sent once the server answers
        if (isNetworkError(err) || epoch !== this.epoch) return;
        this.pendingVolume = null;
        if (this.state) this.applyVolume(this.state);
      });
  }

  get currentMs(): number {
    return this.el.currentTime * 1000;
  }

  /** Playback position for the UI: the element while it plays, else the server's clock. */
  position(state: PlayerState | null = this.state): number {
    if (!state) return 0;
    if (
      state.track?.id === this.loadedTrackId &&
      !this.el.paused &&
      this.el.readyState >= HTMLMediaElement.HAVE_METADATA &&
      Number.isFinite(this.el.currentTime)
    ) {
      return this.el.currentTime * 1000;
    }
    return this.expectedMs();
  }

  /**
   * Where the element itself is on this state's track, playing or paused — what was last
   * heard, which is where a pause holds and a resume goes on from. The clock only when the
   * element knows no position (yet).
   */
  heardPosition(state: PlayerState | null = this.state): number {
    if (!state) return 0;
    if (
      state.track?.id === this.loadedTrackId &&
      !this.unloadable &&
      this.el.readyState >= HTMLMediaElement.HAVE_METADATA &&
      Number.isFinite(this.el.currentTime)
    ) {
      return this.el.currentTime * 1000;
    }
    return this.expectedMs();
  }

  /**
   * Where this device's audio is, for a pause it sends — only when it is the device that plays
   * and its element knows a position. The server then pauses there instead of on its clock.
   */
  heardPositionIfPlayer(): number | undefined {
    const state = this.state;
    if (!state?.track || !this.isActiveHere(state) || state.track.id !== this.loadedTrackId) return undefined;
    if (this.unloadable || this.el.readyState < HTMLMediaElement.HAVE_METADATA || !Number.isFinite(this.el.currentTime)) return undefined;
    return Math.round(this.el.currentTime * 1000);
  }

  // ------------------------------------------------------------ internals

  /** Server position extrapolated with the local monotonic clock. */
  private expectedMs(): number {
    const { positionMs, at, playing, durationMs } = this.anchor;
    // holding for the server, nothing is heard: the clock stands still
    const position = positionMs + (playing && !this.waiting ? Math.max(0, performance.now() - at) : 0);
    return durationMs > 0 ? Math.min(position, durationMs) : position;
  }

  /**
   * Point the element at a track. Assigning src starts loading by itself; the caller calls
   * play() right after, in the same task, which is what keeps iOS background playback going
   * — so the source has to be known synchronously: the device's ready copy, else the stream.
   * Offline, a stored copy outside offline.ts's prepared window is opened first (async: it
   * then plays when ready), and a track the device does not hold is marked unloadable.
   * `preferStored` does the same online for a load the server asked for (it is async already):
   * only the engine's own advance at a track's end has to stay in the event's task, and
   * that one finds its copy prepared. `hopeful` sets the stream as the source although the
   * server is taken for unreachable: the flag is a hint, and the request itself is the proof.
   * `settle`: a stream is asked for only once no other song is chosen for a moment (settleMs).
   */
  private load(
    trackId: number | null,
    { preferStored = false, hopeful = false, settle = false }: { preferStored?: boolean; hopeful?: boolean; settle?: boolean } = {},
  ): void {
    this.endSettle();
    // left before it made a sound: it would have taken at least this long
    if (this.loadedAt !== null && !this.loadedFromLocal) this.startMs = Math.max(this.startMs ?? 0, performance.now() - this.loadedAt);
    this.loadedAt = null;
    this.endWait();
    this.waitingSince = null;
    this.loadedTrackId = trackId;
    this.retries = 0;
    this.stalls = 0;
    this.lastPositionMs = 0;
    this.endProbed = false;
    this.metadataSeen = false;
    this.unloadable = false;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.disarmWatchdog();
    if (trackId === null) {
      this.unloadElement();
      return;
    }
    this.freshStart = isFreshStart(this.expectedMs());
    this.resumeAtMs = null;
    this.seekOnMetadata = true;
    const local = readyUrl(trackId);
    const online = isReachable();
    if (!local && settle && online && !isCached(trackId)) {
      this.unloadElement();
      this.settleTimer = setTimeout(() => {
        this.settleTimer = null;
        if (this.loadedTrackId !== trackId || this.el.getAttribute("src")) return;
        const ready = readyUrl(trackId);
        logPlayback("load", { track: trackId, from: ready ? sourceName(trackId) : "stream" });
        this.setSource(ready ?? streamUrl(trackId), ready !== null);
        if (this.state?.isPlaying && this.state.track?.id === trackId) this.play();
      }, this.settleMs());
      return;
    }
    if (local || ((online || hopeful) && !(preferStored && isCached(trackId)))) {
      logPlayback("load", { track: trackId, from: local ? sourceName(trackId) : "stream" });
      this.setSource(local ?? streamUrl(trackId), local !== null);
      return;
    }
    // offline (or a stored copy worth the wait): only the device's copy plays — stop the old
    // source either way
    this.unloadElement();
    if (!isCached(trackId)) {
      logPlayback("load", { track: trackId, from: "none" });
      this.unloadable = true;
      return;
    }
    logPlayback("load", { track: trackId, from: "stored" });
    void ensureObjectUrl(trackId).then((url) => {
      if (this.loadedTrackId !== trackId || this.el.getAttribute("src")) return;
      if (!url) {
        // the copy is gone after all: online the stream still has it
        if (isReachable()) {
          this.setSource(streamUrl(trackId), false);
        } else {
          this.unloadable = true;
          if (this.state?.isPlaying && this.state.track?.id === trackId) this.advanceLocally("skip");
          return;
        }
      } else {
        this.setSource(url, true);
      }
      if (this.state?.isPlaying && this.state.track?.id === trackId) this.play();
    });
  }

  private settleMs(): number {
    if (this.startMs === null) return STEP_SETTLE_MS.unknown;
    return this.startMs <= FAST_START_MS ? STEP_SETTLE_MS.fast : this.startMs >= SLOW_START_MS ? STEP_SETTLE_MS.slow : STEP_SETTLE_MS.unknown;
  }

  private endSettle(): void {
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = null;
  }

  private setSource(url: string, local: boolean): void {
    this.endSettle();
    this.streamedAt = Number.NEGATIVE_INFINITY;
    this.loadedFromLocal = local;
    this.loadedAt = performance.now();
    this.slowSince = null;
    // (a new source drops the element's pending events: see ownPauses)
    this.ownPauses = 0;
    this.el.src = url;
  }

  /** Take the source off the element. */
  private unloadElement(): void {
    this.ownPauses = 0;
    this.el.removeAttribute("src");
    this.el.load();
  }

  private play(): void {
    // nothing to play yet (a stored copy still opening): that load plays when it is ready
    if (!this.el.getAttribute("src")) return;
    const attempt = this.el.play();
    // a source that makes no sound within a while — a request that hangs without an error —
    // is caught by the watchdog
    if (this.el.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) this.armWatchdog(START_TIMEOUT_MS);
    attempt
      ?.then(() => this.setBlocked(false))
      .catch((err: Error) => {
        if (err.name !== "AbortError") logPlayback("play-refused", { track: this.loadedTrackId, error: err.name });
        // browsers refuse to start audio until the user has interacted with the page
        if (err.name === "NotAllowedError" && this.state?.isPlaying) this.setBlocked(true);
        // AbortError: a newer load or pause replaced this play() — nothing to do
      });
  }

  private setBlocked(blocked: boolean): void {
    if (blocked) this.disarmWatchdog(); // waiting for a tap is not a stall
    if (this.blocked === blocked) return;
    this.blocked = blocked;
    if (blocked) console.info("[mousa] the browser wants a tap before it plays audio here");
    this.onBlockedChange?.(blocked);
  }

  private seekElement(positionMs: number): void {
    try {
      if (this.el.readyState < HTMLMediaElement.HAVE_METADATA) {
        this.seekOnMetadata = true;
        return;
      }
      this.el.currentTime = Math.max(0, positionMs / 1000);
    } catch {
      /* metadata not ready yet */
      this.seekOnMetadata = true;
    }
  }

  /** Seek to the server clock. Before metadata, the loadedmetadata handler decides (see freshStart). */
  private correctDrift(): void {
    // following a state that is well into the track (a seek elsewhere, joining part-way):
    // that position is meant, not the slack of a track that has just started
    if (!isFreshStart(this.anchor.positionMs)) this.freshStart = false;
    if (this.el.readyState < HTMLMediaElement.HAVE_METADATA) {
      this.seekOnMetadata = true;
      return;
    }
    const expected = this.expectedMs();
    const actual = this.el.currentTime * 1000;
    if (Number.isFinite(actual) && Math.abs(actual - expected) > DRIFT_TOLERANCE_MS) this.seekElement(expected);
  }

  private applyVolume(state: PlayerState): void {
    const level = this.pendingVolume ?? state.volume;
    const muted = isMuted(state.muted, level);
    // iOS ignores element.volume (the hardware buttons own it) but honours muted
    if (this.el.muted !== muted) this.el.muted = muted;
    const target = muted ? 0 : level;
    if (Math.abs(this.el.volume - target) > 0.001) this.el.volume = target;
  }

  /** The element ran off the end and nothing has moved on yet: do not replay. */
  private waitingForServerToAdvance(): boolean {
    if (!this.el.ended) return false;
    const durationMs = Number.isFinite(this.el.duration) ? this.el.duration * 1000 : this.anchor.durationMs;
    return this.expectedMs() >= durationMs - DRIFT_TOLERANCE_MS;
  }

  /**
   * The element stopped although nothing here told it to: a phone call, AirPods out, the car's
   * Bluetooth gone. That is a pause like the pause button's (pauseHere): the state says so, where
   * the music stopped, and the server is told — else its next heartbeat, still "playing", would
   * start the music again: into the call, or out of the phone's speaker.
   *
   * Not a pause of that kind: our own (the state already says paused by the time the event
   * lands), the end of a track ('ended' follows), a failed source ('error' deals with it), a
   * source still opening (no src yet), autoplay refused (blocked).
   */
  private notePausedBySystem(): void {
    const state = this.state;
    if (!state?.isPlaying || !state.track || state.track.id !== this.loadedTrackId) return;
    if (!this.isActiveHere(state)) return;
    if (this.el.ended || this.el.error || !this.el.getAttribute("src") || this.blocked) return;
    logPlayback("paused-by-system", { track: state.track.id, atMs: this.heardPosition(state) });
    this.pausedHere(state, this.heardPosition(state));
    this.systemPause = { trackId: state.track.id, at: Date.now() };
  }

  /**
   * How long ago the system paused the music here (a call, earbuds out), if nobody has pressed
   * anything since and it is still that song, stopped there; else null. No browser tells a page
   * that a call is over, and an iPhone does not start the music again by itself: main.ts offers to.
   */
  pausedBySystemFor(): number | null {
    const paused = this.systemPause;
    const state = this.state;
    if (!paused || !state?.track || state.track.id !== paused.trackId || state.isPlaying || !this.el.paused || !this.isActiveHere(state)) return null;
    return Date.now() - paused.at;
  }

  /** Nothing plays here any more, though no one pressed pause: say so, here and to the server. */
  private pausedHere(state: PlayerState, positionMs: number): void {
    const paused = withPosition(state, positionMs, false, Date.now());
    this.intent = { playing: false, fromUpdatedAt: state.updatedAt };
    this.state = paused;
    this.anchor = { positionMs: paused.positionMs, at: performance.now(), playing: false, durationMs: paused.durationMs };
    this.apply?.(paused, "local");
    this.tellServer(false, paused.positionMs);
  }

  /**
   * The element plays although the state says paused, and nothing here started it: the system
   * took back the pause it made — the call ended, Siri finished, the earbud is back in. That is
   * a resume like the play button's: the state has to say so (here, and on the server), or the
   * next frame from the server, still saying "paused", stops the music it never knew had started
   * again — a second after it came back. (Our own starts set the state first: resumeHere,
   * playNow, sync on a playing state.)
   */
  private noteResumedBySystem(): void {
    const state = this.state;
    if (!state?.track || state.isPlaying || state.track.id !== this.loadedTrackId) return;
    if (this.el.paused || !this.isActiveHere(state)) return;
    const resumed = withPosition(state, this.heardPosition(state), true, Date.now());
    logPlayback("resumed-by-system", { track: state.track.id, atMs: resumed.positionMs });
    // frames no newer than the paused state held are old news from here on (isStale)
    this.intent = { playing: true, fromUpdatedAt: state.updatedAt };
    this.state = resumed;
    this.anchor = { positionMs: resumed.positionMs, at: performance.now(), playing: true, durationMs: resumed.durationMs };
    this.apply?.(resumed, "local");
    // no data yet (the connection went with the call): the watchdog sees to it that it comes
    if (this.el.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) this.armWatchdog(START_TIMEOUT_MS);
    this.tellServer(true, resumed.positionMs);
  }

  /**
   * Tell the server that the system paused the music here, or started it again. Calls come with
   * the network changing hands, so a request lost on the way is sent again for as long as the
   * server can be reached; out of reach, local-player.ts hands the state over with the rest (it
   * knows from hasUnconfirmedIntent). One request at a time, and the last word wins: a call that
   * ends before the pause was answered sends the play after it, never next to it.
   */
  private tellServer(playing: boolean, positionMs: number): void {
    if (!isReachable() || getState().localMode) return;
    this.telling = { playing, positionMs };
    const epoch = this.epoch;
    if (this.tellingFor === epoch) return;
    this.tellingFor = epoch;
    void this.keepTelling(epoch).finally(() => {
      if (this.tellingFor === epoch) this.tellingFor = null;
    });
  }

  private async keepTelling(epoch: number): Promise<void> {
    let failures = 0;
    for (;;) {
      const telling = this.telling;
      if (!telling || epoch !== this.epoch) return;
      // changed meanwhile, playing elsewhere, or handed back by local-player.ts
      if (this.state?.isPlaying !== telling.playing || !this.isActiveHere() || !isReachable() || getState().localMode) {
        this.telling = null;
        return;
      }
      try {
        const next = await (telling.playing ? api.play() : api.pause(Math.round(telling.positionMs)));
        if (epoch !== this.epoch) return;
        // turned round meanwhile: this answer, and frames up to it, are old news
        if (this.telling !== telling) {
          if (this.intent) this.intent = { ...this.intent, fromUpdatedAt: Math.max(this.intent.fromUpdatedAt, next.updatedAt) };
          continue;
        }
        this.telling = null;
        if (this.state?.isPlaying === telling.playing) this.apply?.(next, "server");
        return;
      } catch (err) {
        if (epoch !== this.epoch) return;
        if (this.telling !== telling) continue;
        const delay = TELL_RETRY_MS[failures++];
        if (!isNetworkError(err) || delay === undefined) {
          console.warn("[mousa] could not tell the server that the system paused or resumed the music:", (err as Error).message);
          // what is heard stays as it is; the next report or command settles it
          this.telling = null;
          return;
        }
        // (out of reach after all: local mode starts here, and has the rest)
        if (await probeNow()) await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  // ------------------------------------------------------------ the watchdog

  /** Start counting: unless the element makes progress within `ms`, it is stuck. */
  private armWatchdog(ms: number): void {
    if (this.watchdog || this.el.paused || this.blocked) return;
    const trackId = this.loadedTrackId;
    if (trackId === null || !this.state?.isPlaying) return;
    const from = this.el.currentTime;
    const armedAt = performance.now();
    this.watchdogFrom = from;
    this.watchdog = setTimeout(() => {
      this.watchdog = null;
      // its bytes are coming in, only slowly: loading it again would throw them away
      if (!this.loadedFromLocal && this.loadedTrackId === trackId && this.streamedAt > armedAt) {
        this.armWatchdog(STALL_TIMEOUT_MS);
        return;
      }
      this.onStuck(trackId, from);
    }, ms);
  }

  private disarmWatchdog(): void {
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = null;
  }

  private noteProgress(): void {
    const time = this.el.currentTime;
    if (!Number.isFinite(time) || this.el.readyState < HTMLMediaElement.HAVE_METADATA) return;
    this.lastPositionMs = time * 1000;
    this.probeWhilePlaying(time * 1000);
    // playing again (the 'playing' event does not always follow a short stall)
    if (
      this.watchdog &&
      !this.el.paused &&
      this.el.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA &&
      Math.abs(time - this.watchdogFrom) >= 0.5
    ) {
      this.disarmWatchdog();
    }
  }

  /**
   * Offline, as far as this device knows, while a track plays here: ask the server again — once
   * when the track is about to end, and every PLAYING_PROBE_MS before that while the song after
   * it is not on the device. The flag may be old news — a probe that failed while the phone was
   * locked, backed off to a minute since — and while it stands nothing is fetched ahead, and a
   * next song the device does not hold has to be tried blind. The page is surely awake now (its
   * audio plays); between two songs it may not be. (With the next song on the device there is
   * no hurry: someone playing their downloads with the server away for hours is left in peace.)
   */
  private probeWhilePlaying(positionMs: number): void {
    if (isReachable() || this.el.paused || this.loadedTrackId === null) return;
    const now = performance.now();
    const durationMs = Number.isFinite(this.el.duration) ? this.el.duration * 1000 : this.anchor.durationMs;
    if (!this.endProbed && durationMs > 0 && durationMs - positionMs <= END_PROBE_MS) {
      this.endProbed = true;
      logPlayback("probe-near-end", { track: this.loadedTrackId });
    } else {
      if (now - this.lastPlayingProbeAt < PLAYING_PROBE_MS) return;
      this.lastPlayingProbeAt = now;
      const state = this.state;
      const next = state ? pickAdjacent(state, (item) => !item.track.missing) : null;
      if (!next || isPlayable(next.item)) return;
    }
    this.lastPlayingProbeAt = now;
    void probeNow();
  }

  /**
   * No sound for a while although there should be. Offline (or with the server gone, which
   * a probe settles for a streamed track) only the next stored track can help: skip to it.
   * Online the first stall reloads the track where it stopped, the second skips it — but not
   * when the server's answer to the probe crawled in as well: then the link is what is slow, the
   * song is in the queue behind something else, and asking for it again only loses its place.
   */
  private onStuck(trackId: number, fromSec: number): void {
    const stillStuck = () =>
      this.loadedTrackId === trackId && !this.el.paused && !!this.state?.isPlaying && this.state.track?.id === trackId;
    if (!stillStuck()) return;
    // 'timeupdate' is what disarms the watchdog, and a page in the background may get few of
    // them: the element itself says whether it has played on since
    const verdict = watchdogVerdict({ fromSec, nowSec: this.el.currentTime, readyState: this.el.readyState });
    if (verdict !== "stuck") {
      if (verdict === "look-again") this.armWatchdog(STALL_TIMEOUT_MS);
      return;
    }
    console.warn(`[mousa] track ${trackId} makes no sound (stalled or never started)`);
    const askedAt = performance.now();
    const act = (reachable: boolean) => {
      if (!stillStuck()) return;
      const now = performance.now();
      if (reachable && !this.loadedFromLocal && now - askedAt >= SLOW_ANSWER_MS && now - (this.slowSince ?? now) < SLOW_LINK_LIMIT_MS) {
        this.slowSince ??= now;
        this.armWatchdog(STALL_TIMEOUT_MS);
        return;
      }
      this.stalls++;
      const action = stallAction({
        reachable,
        localSource: this.loadedFromLocal,
        localCopy: readyUrl(trackId) !== null,
        stalls: this.stalls,
      });
      logPlayback("stuck", {
        track: trackId,
        from: this.loadedFromLocal ? "copy" : "stream",
        readyState: this.el.readyState,
        networkState: this.el.networkState,
        stalls: this.stalls,
        then: action,
      });
      if (action === "reload") this.reload(trackId, this.resumePositionMs(), this.loadedFromLocal);
      else this.advanceLocally("skip");
    };
    // known offline, or the device's copy stalls: decide now; a stuck stream asks the server first
    if (!isReachable() || this.loadedFromLocal || readyUrl(trackId) !== null) act(isReachable());
    else void probeNow().then(act);
  }

  /** Where a reload should resume: where the element stopped, or (never started) the clock's say. */
  private resumePositionMs(): number | null {
    if (this.resumeAtMs !== null) return this.resumeAtMs;
    if (!this.metadataSeen) return null;
    const time = this.el.currentTime;
    if (this.el.readyState >= HTMLMediaElement.HAVE_METADATA && Number.isFinite(time) && time > 0) return time * 1000;
    return this.lastPositionMs;
  }

  /**
   * Load the same track again, at `atMs` (null: where the clock says, as a first load would),
   * from the device's copy when there is one (unless `avoidLocal`: that copy is the problem).
   * `hopeful`: the stream is tried although the server is taken for unreachable.
   */
  private reload(trackId: number, atMs: number | null, avoidLocal = false, hopeful = false): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.loadedTrackId !== trackId) return;
    const local = avoidLocal ? null : readyUrl(trackId);
    if (!local && !isReachable() && !hopeful) {
      this.advanceLocally("skip");
      return;
    }
    this.disarmWatchdog();
    this.metadataSeen = false;
    this.setSource(local ?? streamUrl(trackId), local !== null);
    if (atMs !== null) {
      this.freshStart = false;
      this.resumeAtMs = atMs;
    }
    this.seekOnMetadata = true;
    if (this.state?.isPlaying) this.play();
  }

  // ------------------------------------------------------------ moving on by itself

  private handleEnded(): void {
    const state = this.state;
    const trackId = this.loadedTrackId;
    logPlayback("ended", { track: trackId, state: state?.track?.id ?? null });
    if (!state || trackId === null || state.track?.id !== trackId) return;
    this.advanceLocally("ended");
  }

  /**
   * Start the next playable track now, without waiting for the server: on iOS a backgrounded
   * page may be suspended moments after its audio stops, so the gap between tracks has to be
   * as short as possible. The new state is built here (same updatedAt as the one held) and
   * applied through the app, so the UI, the lock screen and the offline snapshot show it at
   * once; the server is told afterwards and its answer confirms (or overrides) it.
   *
   * `ended`: the track played to its end (repeat one restarts it). `skip`: it cannot play
   * (stuck, broken, not on the device offline) — repeat one moves on all the same.
   */
  private advanceLocally(reason: "ended" | "skip"): void {
    const state = this.state;
    const fromTrackId = this.loadedTrackId;
    if (!state?.track || fromTrackId === null || state.track.id !== fromTrackId) return;
    this.disarmWatchdog();
    const now = Date.now();

    if (this.advance?.start) {
      // A list started here, not answered yet: its queue is made up on this device, and moving
      // on in it would leave the server's answer (still naming this track) looking like old
      // news. Wait for that answer — it is a round trip away — and move on from it (sync).
      this.advance.failed = true;
      logPlayback("advance-waits", { from: fromTrackId, reason, why: "the list started here is not answered yet" });
      return;
    }

    // the sleep timer's "end of this song": hold here, and the server holds too (/finished)
    if (reason === "ended" && state.sleepAfterTrack) {
      logPlayback("sleep", { track: fromTrackId });
      this.stopLocally({ ...state, sleepAfterTrack: false }, true);
      return;
    }

    if (reason === "ended" && state.repeat === "one") {
      this.anchor = { positionMs: 0, at: performance.now(), playing: true, durationMs: state.durationMs };
      this.seekElement(0);
      this.play();
      const restarted = withPosition(state, 0, true, now);
      this.state = restarted;
      this.apply?.(restarted, "local");
      // the server restarts it too (and counts the play)
      if (this.canReport(state)) this.report("finished", null, { trackId: fromTrackId, queueIndex: state.queueIndex });
      return;
    }

    // Paused, and the song's stream broke off because the server is out of reach (a call that took
    // the network with it): nothing is wrong with the song, and nobody asked for another one, let
    // alone for music. It stays, paused where it was, and loads again once it can (sync).
    if (reason === "skip" && !state.isPlaying && !isReachable() && !state.track.missing) {
      this.unloadable = true;
      return;
    }

    // repeat all with nothing else playable here (offline, one track stored) goes round on this
    // one when it ended; a track that failed is never picked again (advanceTarget)
    let pick = advanceTarget(state, reason, isPlayable);
    // Nothing this device holds can play, and the server is taken for out of reach. That is the
    // network's doing, and it comes back: no reason to end the music over it.
    let hopeful = false;
    if (!pick) {
      const exists = (item: QueueItem) => !item.track.missing;
      const following = advanceTarget(state, reason, exists);
      const stranded = strandedAction({ reason, reachable: isReachable(), following: following !== null, missing: !!state.track.missing });
      if (stranded === "wait") {
        // this song stopped (or never started) for want of the server: hold on it
        this.waitForServer("it cannot play without the server");
        return;
      }
      if (stranded === "try") {
        // A song ended and the next one is not on the device. Its stream is asked for all the
        // same, in this task: the flag is a hint (a probe that failed in a pocket), and a phone
        // in the background gets no second chance once its audio has stopped. If the request
        // fails too, the engine holds on that song (the "skip" above) until the server answers.
        pick = following;
        hopeful = true;
        void probeNow();
      }
    }

    if (reason === "skip" && ++this.failedTracks > MAX_FAILED_TRACKS) {
      console.warn("[mousa] too many tracks failed in a row, not skipping any further");
      logPlayback("stop", { from: fromTrackId, why: `${MAX_FAILED_TRACKS} songs in a row failed` });
      this.stopLocally(state, false);
      return;
    }

    if (!pick) {
      // the end of the queue (repeat off), or nothing else can play here
      if (reason === "skip") console.warn("[mousa] nothing else in the queue can play here, stopping");
      const following = pickAdjacent(state, (item) => !item.track.missing && item.track.id !== fromTrackId);
      logPlayback("stop", {
        from: fromTrackId,
        reason,
        // the end of the queue, or a next song this device could not play from anywhere (sources.ts)
        why: following ? `the next song (${following.item.track.id}) has no source here` : "the end of the queue",
      });
      this.stopLocally(state, reason === "ended");
      return;
    }
    logPlayback("advance", {
      from: fromTrackId,
      reason,
      to: pick.item.track.id,
      source: hopeful ? "stream" : sourceName(pick.item.track.id),
      ...(hopeful ? { untried: true } : {}),
    });

    const earlier = this.advance;
    const chained = earlier !== null;
    const advance: Advance = {
      // a chain of local moves is stale against the state the first one left
      fromUpdatedAt: earlier?.fromUpdatedAt ?? state.updatedAt,
      toTrackId: pick.item.track.id,
      toQueueIndex: pick.item.index,
      passed: this.leaving(state),
      ...(earlier?.afterStart ? { afterStart: true, startTrackId: earlier.startTrackId } : {}),
    };
    if (!earlier) this.leftSessionId = state.sessionId ?? null;
    this.advance = advance;
    // a track that fails while paused is passed over, and the next one waits paused too
    const playing = reason === "ended" || state.isPlaying;
    const next = withCurrentItem(state, pick.item, pick.orderIndex, now, playing);
    this.state = next;
    this.anchor = { positionMs: 0, at: performance.now(), playing, durationMs: next.durationMs };
    if (pick.item.track.id === fromTrackId && !this.unloadable) {
      // the same file again after its end (a one-track queue going round, or the track queued
      // twice) — never after a failure: an element in error cannot just be played again
      this.seekElement(0);
    } else {
      this.load(pick.item.track.id, { hopeful });
    }
    if (playing) this.play();
    this.apply?.(next, "local");

    if (this.canReport(next)) {
      const serverPick = pickAdjacent(state, (item) => !item.track.missing);
      const kind = advanceReport({ reason, chained, chosenIndex: pick.item.index, serverPickIndex: serverPick?.item.index ?? null });
      this.report(kind, advance, { trackId: fromTrackId, queueIndex: state.queueIndex });
    }
    this.armConfirm(advance);
  }

  // ------------------------------------------------------------ waiting for the server

  /**
   * The loaded song cannot play, and only because the server is out of reach: its stream
   * stalled or failed, or it is the next song and the device holds no copy of it. Stopping here
   * was a stop for good — nothing started the music again when the network came back a moment
   * later, which on a phone it does many times a day (a lift, a tunnel, leaving the house).
   *
   * So the engine holds: the state still says playing, on this song, where it stopped (the
   * clock stands still — expectedMs), and the song starts again the moment the server answers
   * (the reachability flag flipping, a probe of our own every WAIT_PROBE_MS, play pressed).
   * Pause ends the hold like any pause; another song chosen replaces it; after WAIT_LIMIT_MS
   * the engine stops after all. On iOS a page whose audio went silent in the background is
   * suspended sooner or later, and then nothing here runs: the hold is picked up when the app
   * is opened (connectivity.ts probes at once) — the music comes back without a press.
   */
  private waitForServer(why: string): void {
    const state = this.state;
    const trackId = this.loadedTrackId;
    if (!state?.track || trackId === null || state.track.id !== trackId) return;
    this.disarmWatchdog();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const earlier = this.waiting;
    if (earlier?.timer) clearTimeout(earlier.timer);
    const now = performance.now();
    this.waitingSince ??= now;
    // where it stopped — or, never started, where the clock says it should be
    const atMs = this.resumePositionMs();
    const positionMs = atMs ?? this.expectedMs();
    logPlayback("wait", { track: trackId, atMs: positionMs, why });
    const waiting: NonNullable<AudioEngine["waiting"]> = { trackId, atMs, since: this.waitingSince, timer: null };
    this.waiting = waiting;
    const tick = (): void => {
      waiting.timer = null;
      if (this.waiting !== waiting) return;
      if (performance.now() - waiting.since > WAIT_LIMIT_MS) {
        logPlayback("stop", { from: trackId, why: `the server stayed out of reach for ${Math.round(WAIT_LIMIT_MS / 60_000)} min` });
        if (this.state) this.stopLocally(this.state, false);
        return;
      }
      void probeNow().then((reachable) => {
        if (this.waiting !== waiting) return;
        // (the flag flipping has started the song already; this is for a flag that never fell)
        if (reachable) this.retryWaiting("the server answers");
        if (this.waiting === waiting) waiting.timer = setTimeout(tick, WAIT_PROBE_MS);
      });
    };
    waiting.timer = setTimeout(tick, WAIT_PROBE_MS);
    const held = withPosition(state, positionMs, true, Date.now());
    this.state = held;
    this.anchor = { positionMs: held.positionMs, at: now, playing: true, durationMs: held.durationMs };
    if (!earlier) this.onWaitingChange?.(true);
    this.apply?.(held, "local");
  }

  /** No longer holding on a song for the server (it plays, was paused, or another one was chosen). */
  private endWait(): void {
    const waiting = this.waiting;
    if (!waiting) return;
    if (waiting.timer) clearTimeout(waiting.timer);
    this.waiting = null;
    // the clock runs again from here, not from when the hold began
    this.anchor = { ...this.anchor, at: performance.now() };
    this.onWaitingChange?.(false);
  }

  /**
   * The server may answer again: start the song the engine holds on, where it stopped — from a
   * copy if one has arrived meanwhile, else the stream. `hopeful` tries the stream whatever the
   * flag says (play pressed). If it fails again the engine is back to waiting, on the same clock.
   */
  private retryWaiting(why: string, hopeful = false): void {
    const waiting = this.waiting;
    if (!waiting) return;
    const state = this.state;
    const trackId = waiting.trackId;
    if (!state?.isPlaying || state.track?.id !== trackId || this.loadedTrackId !== trackId || !this.isActiveHere(state)) {
      this.endWait();
      return;
    }
    if (!hopeful && !isReachable() && readyUrl(trackId) === null) return;
    logPlayback("wait-over", { track: trackId, why, afterMs: performance.now() - waiting.since });
    this.endWait();
    this.unloadable = false;
    this.stalls = 0;
    this.retries = 0;
    this.reload(trackId, waiting.atMs, false, hopeful);
  }

  /** Nothing (more) can play: stop here, at the end of the track or where it failed. */
  private stopLocally(state: PlayerState, atEnd: boolean): void {
    this.pauseElement();
    this.disarmWatchdog();
    this.endWait();
    this.waitingSince = null;
    const positionMs = atEnd ? state.durationMs : this.position(state);
    const stopped = withPosition(state, positionMs, false, Date.now());
    this.state = stopped;
    this.anchor = { positionMs: stopped.positionMs, at: performance.now(), playing: false, durationMs: stopped.durationMs };
    this.apply?.(stopped, "local");
    if (!this.canReport(state)) return;
    // at the natural end the server holds at the end too; otherwise say where we stopped
    if (atEnd && !this.advance) this.report("finished", null, { trackId: state.track?.id ?? 0, queueIndex: state.queueIndex });
    else this.report("sync", this.advance);
  }

  /** The server can be told about this state: it is reachable, and the queue is the server's. */
  private canReport(state: PlayerState): boolean {
    return (
      isReachable() &&
      !getState().localMode &&
      !!state.sessionId &&
      !isLocalSession(state.sessionId) &&
      this.isActiveHere(state)
    );
  }

  /**
   * Tell the server about a move the engine made: PUT /finished (the natural end) or PUT
   * /sync (this item, this position). A failure on the way is retried (2 s, 5 s, 10 s) while
   * the server is reachable; offline, local-player.ts hands everything back when it returns.
   * A report tied to an advance stops once that advance is confirmed or superseded, and none
   * outlives an account switch (reset). A PUT /sync is remembered (lastSent) so its echo is not
   * mistaken for someone else's seek.
   */
  private report(
    kind: "finished" | "sync",
    advance: Advance | null,
    finished?: { trackId: number; queueIndex: number },
    { onlyIfUnchanged = false }: { onlyIfUnchanged?: boolean } = {},
  ): void {
    const epoch = this.epoch;
    // replaced by a later move — or the account changed (reset)
    const superseded = () => epoch !== this.epoch || (advance !== null && this.advance !== null && this.advance !== advance);
    const attempt = (n: number): void => {
      if (superseded() || (advance !== null && this.advance === null && n > 0)) return;
      const state = this.state;
      if (!state?.track || !this.canReport(state)) return;
      let request: Promise<PlayerState>;
      let sent: SentReport | null = null;
      if (kind === "finished" && finished && !this.finishedUnsupported) {
        request = api.finished(finished.trackId, finished.queueIndex);
      } else {
        this.lastReportAt = performance.now();
        sent = {
          trackId: state.track.id,
          queueIndex: state.queueIndex,
          // what the element plays, playing or paused (the clock only when it knows none yet)
          positionMs: Math.round(this.heardPosition(state)),
          isPlaying: state.isPlaying,
          at: performance.now(),
        };
        this.lastSent = sent;
        request = api.playerSync({
          sessionId: state.sessionId,
          trackId: state.track.id,
          queueIndex: sent.queueIndex,
          positionMs: sent.positionMs,
          isPlaying: sent.isPlaying,
          // a plain correction must not undo a command given meanwhile (play right after a pause)
          ...(onlyIfUnchanged && typeof state.updatedAt === "number" ? { ifUpdatedAt: state.updatedAt } : {}),
        });
      }
      request
        .then((next) => {
          // an answer about a move a later one replaced would drag the element back
          if (!superseded()) this.apply?.(next, "server");
        })
        .catch((err) => {
          // no echo of this report is coming
          if (sent !== null && this.lastSent === sent) this.lastSent = null;
          if (superseded()) return;
          if (isNetworkError(err)) {
            const delay = REPORT_RETRY_MS[n];
            if (delay === undefined) return;
            const timer = setTimeout(() => {
              this.reportTimers.delete(timer);
              if (isReachable()) attempt(n + 1);
            }, delay);
            this.reportTimers.add(timer);
            return;
          }
          if (err instanceof ApiError && kind === "finished" && (err.status === 404 || err.status === 405)) {
            // an older server: its own ticker moves to the next track a moment later
            this.finishedUnsupported = true;
            return;
          }
          if (err instanceof ApiError && err.status === 409) {
            // the queue moved on elsewhere (replaced, edited, or the track left the library):
            // what the server holds wins
            this.takeServerState();
            return;
          }
          console.warn(`[mousa] could not tell the server where playback is: ${(err as Error).message}`);
        });
    };
    attempt(0);
  }

  /** Take back a pause the server made at `updatedAt` for want of this device. False when nothing plays here. */
  private reclaim(updatedAt: number): boolean {
    const state = this.state;
    if (!state?.isPlaying || !state.track || state.track.id !== this.loadedTrackId) return false;
    if (this.el.paused || this.el.error || !this.canReport(state)) return false;
    if (this.reclaimed === updatedAt) return true;
    this.reclaimed = updatedAt;
    logPlayback("reclaimed", { track: state.track.id, atMs: this.heardPosition(state) });
    // not from inside applyPlayer, which asks isStale() first
    queueMicrotask(() => this.report("sync", this.advance));
    return true;
  }

  /** Re-anchor the server clock to this element (it is the one people hear). */
  private reportPosition(): void {
    const state = this.state;
    if (!state || !this.canReport(state)) return;
    this.lastReportAt = performance.now();
    this.report("sync", null, undefined, { onlyIfUnchanged: true });
  }

  /** Drop whatever this device did on its own and follow the server's state. */
  private takeServerState(): void {
    this.clearAdvance();
    const epoch = this.epoch;
    void api
      .player()
      .then((latest) => {
        if (epoch === this.epoch) this.apply?.(latest, "server");
      })
      .catch(() => undefined);
  }

  /**
   * A local advance the server has not confirmed after a while: if the server still holds
   * the item we left (the report got lost), tell it ours; if it moved on, follow it.
   */
  private armConfirm(advance: Advance): void {
    if (this.confirmTimer) clearTimeout(this.confirmTimer);
    this.confirmTimer = setTimeout(() => {
      this.confirmTimer = null;
      void this.checkConfirm(advance);
    }, CONFIRM_AFTER_MS);
  }

  private async checkConfirm(advance: Advance): Promise<void> {
    const state = this.state;
    if (this.advance !== advance || !state || !this.canReport(state)) return;
    const latest = await api.player().catch(() => null);
    if (!latest || this.advance !== advance) return;
    // the server moved on (to someone else's choice, or ours) — unless all it did was catch up
    // with an earlier step of this chain of local moves: then it still needs telling
    const newer = typeof latest.updatedAt !== "number" || latest.updatedAt > advance.fromUpdatedAt;
    if (newer && !this.isStale(latest)) {
      this.apply?.(latest, "server");
      return;
    }
    this.report("sync", advance);
    this.armConfirm(advance);
  }

  // ------------------------------------------------------------ errors

  private handleError(): void {
    const trackId = this.loadedTrackId;
    const code = this.el.error?.code ?? 0;
    if (trackId === null || !this.el.getAttribute("src")) return;
    const decision = errorAction({
      code,
      localSource: this.loadedFromLocal,
      localCopy: !this.loadedFromLocal && readyUrl(trackId) !== null,
      reachable: isReachable(),
    });
    if (decision.action === "ignore") return;
    logPlayback("error", { track: trackId, code, from: this.loadedFromLocal ? "copy" : "stream", then: decision.action });
    this.disarmWatchdog();
    // drops the object URL at once, so nothing loads that copy again (a download is fetched
    // again; a copy fetched ahead just goes, and the song streams)
    if (decision.evict) {
      if (isCached(trackId)) void evictBroken(trackId);
      else dropPrefetched(trackId);
    }
    switch (decision.action) {
      case "stream":
        console.warn(`[mousa] the stored copy of track ${trackId} failed, streaming it instead`);
        this.reload(trackId, this.resumePositionMs(), true);
        return;
      case "local":
        this.reload(trackId, this.resumePositionMs());
        return;
      case "skip":
        console.warn(`[mousa] track ${trackId} cannot play here offline, moving on`);
        this.advanceLocally("skip");
        return;
      case "probe":
        void this.recover(trackId, code);
        return;
    }
  }

  /**
   * A streamed track failed with the server apparently reachable. A transient failure
   * (connection dropped, server restarting) reloads the same track where it stopped; a file
   * that is gone or will not decode is skipped — locally and at once, the server told after.
   */
  private async recover(trackId: number, code: number): Promise<void> {
    const epoch = this.epoch;
    let status = 0;
    try {
      const res = await fetchWithTimeout(
        streamUrl(trackId),
        { method: "HEAD", cache: "no-store", headers: authHeaders() },
        PROBE_TIMEOUT_MS,
      );
      status = res.status;
    } catch {
      status = 0; // the server cannot be reached (connectivity.ts now knows)
    }
    if (this.loadedTrackId !== trackId || epoch !== this.epoch) return;
    logPlayback("error-probe", { track: trackId, status, retries: this.retries });
    // a refused credential fails every track alike: skipping through the queue cannot help
    if (status === 401 || status === 403) {
      console.warn(`[mousa] the server refused the audio stream (HTTP ${status})`);
      return;
    }
    if (status === 0 && !isReachable()) {
      // offline after all: go on with what the device holds
      if (readyUrl(trackId)) this.reload(trackId, this.resumePositionMs());
      else this.advanceLocally("skip");
      return;
    }

    const gone = status === 404 || status === 410;
    const undecodable = status >= 200 && status < 300 && !isNetworkMediaError(code);
    if (!gone && !undecodable && this.retries < MAX_RETRIES) {
      this.retries++;
      const delay = 1000 * 2 ** (this.retries - 1);
      console.warn(`[mousa] playback error on track ${trackId}, retrying in ${delay} ms`);
      const at = this.resumePositionMs();
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => this.reload(trackId, at), delay);
      return;
    }

    console.warn(`[mousa] track ${trackId} cannot be played (HTTP ${status || "unreachable"}), moving on`);
    if (this.state?.track?.id !== trackId) return;
    this.advanceLocally("skip");
  }
}

export const audio = new AudioEngine();
