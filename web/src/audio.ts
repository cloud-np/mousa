/**
 * Audio engine.
 *
 * The server owns playback state; this element follows it. That means every client stays
 * in lockstep: pausing on the phone pauses the browser tab (the SSE stream delivers the
 * new state) and vice versa.
 *
 * There is exactly one <audio> element for the life of the page, and a track change only
 * swaps its `src` and calls play() in the same task. iOS lets a page keep playing in the
 * background (lock screen, CarPlay) only while that element stays "blessed" by an earlier
 * user gesture — a new element, or anything that waits for a tap, would stop the music.
 */
import { api, ApiError, streamUrl, type PlayerState } from "./api.ts";

const DRIFT_TOLERANCE_MS = 1500;
/** Transient failures (network blips, a 5xx) are retried this many times per track. */
const MAX_RETRIES = 3;
/** After this many tracks in a row fail for good, stop moving the queue on. */
const MAX_FAILED_TRACKS = 5;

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

class AudioEngine {
  readonly el: HTMLAudioElement = new Audio();
  private loadedTrackId: number | null = null;
  private state: PlayerState | null = null;
  /**
   * Where the server says playback is, and when (on OUR clock) we heard it. Extrapolating
   * from local receipt time instead of comparing Date.now() with the server's timestamp
   * keeps a device whose clock is a few seconds off from seeking constantly.
   */
  private anchor = { positionMs: 0, at: 0, playing: false, durationMs: 0 };
  /** Seek once the element knows its duration (setting currentTime earlier is unreliable). */
  private seekOnMetadata = false;
  /** A volume the user is dragging to that the server has not confirmed yet. */
  private pendingVolume: number | null = null;
  private volumeTimer: ReturnType<typeof setTimeout> | null = null;
  private retries = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private failedTracks = 0;
  /** Set once /api/player/finished answered 404: an older server advances on its own. */
  private finishedUnsupported = false;
  /**
   * The next track we started locally the moment the last one ended, before the server
   * confirmed it. Until it does, a frame still showing the old track at its very end is
   * stale and must not drag the element back.
   */
  private advance: { from: number; to: number; at: number } | null = null;
  /** True once play() has run inside a user gesture, which iOS requires once per element. */
  private primed = false;
  private blocked = false;
  private apply: ((state: PlayerState) => void) | null = null;
  private onBlockedChange: ((blocked: boolean) => void) | null = null;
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
      if (!this.seekOnMetadata) return;
      this.seekOnMetadata = false;
      const expected = this.expectedMs();
      if (expected > DRIFT_TOLERANCE_MS / 3) this.seekElement(expected);
    });
    this.el.addEventListener("playing", () => {
      this.retries = 0;
      this.failedTracks = 0;
      this.primed = true;
      this.setBlocked(false);
      this.onPlaybackChange?.();
    });
    this.el.addEventListener("pause", () => this.onPlaybackChange?.());
  }

  /** How server states that come back from the engine's own calls get applied. */
  setApply(apply: (state: PlayerState) => void): void {
    this.apply = apply;
  }

  /** Told when autoplay was refused (and when that stops being true). */
  setBlockedListener(listener: (blocked: boolean) => void): void {
    this.onBlockedChange = listener;
  }

  /** Told when the element starts or stops making sound. */
  setPlaybackListener(listener: () => void): void {
    this.onPlaybackChange = listener;
  }

  get isBlocked(): boolean {
    return this.blocked;
  }

  /** Reconcile the element with the authoritative server state. */
  sync(state: PlayerState | null): void {
    if (!state) return;
    if (this.isStaleBeforeAdvance(state)) {
      this.state = state;
      return;
    }
    this.advance = null;
    this.state = state;
    this.anchor = { positionMs: state.positionMs, at: performance.now(), playing: state.isPlaying, durationMs: state.durationMs };

    const trackId = state.track?.id ?? null;
    if (trackId !== this.loadedTrackId) this.load(trackId);

    this.applyVolume(state);

    if (trackId === null) {
      if (!this.el.paused) this.el.pause();
      this.setBlocked(false);
      return;
    }

    this.correctDrift();

    if (state.isPlaying) {
      if (this.el.paused && !this.waitingForServerToAdvance()) this.play();
    } else {
      if (!this.el.paused) this.el.pause();
      this.setBlocked(false);
    }
  }

  /** Forget everything about the previous account's playback (sign-in / sign-out). */
  reset(): void {
    // silent until the new account's state says what (if anything) to play
    if (!this.el.paused) this.el.pause();
    this.state = null;
    this.advance = null;
    this.pendingVolume = null;
    this.failedTracks = 0;
    this.setBlocked(false);
  }

  /**
   * Call synchronously from a user gesture (a click, a key, a media key). iOS only lets a
   * page start audio from a gesture once per element; after that, programmatic play() —
   * the one that runs when the server's answer arrives, or the next track starts in the
   * background — is allowed. The element is blessed without making a sound: whether it
   * should then play is the server answer's call (the gesture may well be "pause").
   */
  prime(): void {
    if (this.primed) return;
    this.primed = true;
    if (!this.el.paused) return;
    const attempt = this.el.play();
    this.el.pause();
    attempt?.catch(() => undefined);
  }

  /** "Tap to listen here": start the audio on this device. A local play(), not a server toggle. */
  listenHere(): void {
    this.primed = true;
    if (this.loadedTrackId === null) return;
    this.correctDrift();
    this.play();
  }

  /** Move the element right away (lock-screen scrubbing); the server call follows. */
  seekLocal(positionMs: number): void {
    this.anchor = { ...this.anchor, positionMs, at: performance.now() };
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
      // Compared with what the server holds, not with what this tab sent last: that
      // started at 0, so dragging to 0 was never sent at all.
      const server = this.state;
      if (server && !server.muted && Math.abs(server.volume - clamped) < 0.005) {
        this.pendingVolume = null;
        return;
      }
      void api
        .volume(clamped)
        .then((next) => {
          if (this.pendingVolume === clamped) this.pendingVolume = null;
          this.apply?.(next);
        })
        .catch(() => {
          this.pendingVolume = null;
          if (this.state) this.applyVolume(this.state);
        });
    }, 150);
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

  // ------------------------------------------------------------ internals

  /** Server position extrapolated with the local monotonic clock. */
  private expectedMs(): number {
    const { positionMs, at, playing, durationMs } = this.anchor;
    const position = positionMs + (playing ? Math.max(0, performance.now() - at) : 0);
    return durationMs > 0 ? Math.min(position, durationMs) : position;
  }

  private load(trackId: number | null): void {
    this.loadedTrackId = trackId;
    this.retries = 0;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (trackId === null) {
      this.el.removeAttribute("src");
      this.el.load();
      return;
    }
    // assigning src starts loading by itself; the caller calls play() right after,
    // in the same task, which is what keeps iOS background playback going
    this.el.src = streamUrl(trackId);
    this.seekOnMetadata = true;
  }

  private play(): void {
    const attempt = this.el.play();
    attempt
      ?.then(() => this.setBlocked(false))
      .catch((err: Error) => {
        // browsers refuse to start audio until the user has interacted with the page
        if (err.name === "NotAllowedError" && this.state?.isPlaying) this.setBlocked(true);
        // AbortError: a newer load or pause replaced this play() — nothing to do
      });
  }

  private setBlocked(blocked: boolean): void {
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

  private correctDrift(): void {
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
    const muted = this.pendingVolume !== null ? this.pendingVolume === 0 : state.muted || state.volume === 0;
    // iOS ignores element.volume (the hardware buttons own it) but honours muted
    if (this.el.muted !== muted) this.el.muted = muted;
    const target = muted ? 0 : level;
    if (Math.abs(this.el.volume - target) > 0.001) this.el.volume = target;
  }

  /** The element ran off the end and the server has not moved on yet: do not replay. */
  private waitingForServerToAdvance(): boolean {
    if (!this.el.ended) return false;
    const durationMs = Number.isFinite(this.el.duration) ? this.el.duration * 1000 : this.anchor.durationMs;
    return this.expectedMs() >= durationMs - DRIFT_TOLERANCE_MS;
  }

  private isStaleBeforeAdvance(state: PlayerState): boolean {
    const advance = this.advance;
    if (!advance) return false;
    if (performance.now() - advance.at > 4000) return false;
    if (state.track?.id !== advance.from || !state.isPlaying) return false;
    // still the old track, still playing, still at its very end: the server simply has
    // not processed the end yet
    return state.durationMs > 0 && state.positionMs >= state.durationMs - 3000;
  }

  private handleEnded(): void {
    const state = this.state;
    const trackId = this.loadedTrackId;
    if (!state || trackId === null || state.track?.id !== trackId) return;
    this.startNextLocally(state, trackId);
    this.reportFinished(trackId, state.queueIndex);
  }

  /**
   * Start what the server is about to pick, without waiting for it. On iOS a backgrounded
   * page may be suspended moments after its audio stops, so the gap between tracks has to
   * be as short as possible; the server's answer (or SSE) then confirms or corrects it.
   */
  private startNextLocally(state: PlayerState, trackId: number): void {
    if (state.repeat === "one") {
      this.anchor = { ...this.anchor, positionMs: 0, at: performance.now(), playing: true };
      this.seekElement(0);
      this.play();
      return;
    }
    const order = playOrderOf(state);
    if (!order) return;
    const at = playOrderIndexOf(state, order);
    if (at < 0) return;
    for (let step = 1; step <= order.length; step++) {
      let position = at + step;
      if (position >= order.length) {
        if (state.repeat !== "all") return;
        position %= order.length;
      }
      const item = state.queue.find((q) => q.index === order[position]);
      if (!item || item.track.missing) continue;
      if (item.track.id === trackId) {
        this.seekElement(0);
      } else {
        this.advance = { from: trackId, to: item.track.id, at: performance.now() };
        this.load(item.track.id);
        this.seekOnMetadata = false;
      }
      this.anchor = { positionMs: 0, at: performance.now(), playing: true, durationMs: item.track.durationMs };
      this.play();
      return;
    }
  }

  /** C1: tell the server the track ended. It decides what plays next (repeat rules included). */
  private reportFinished(trackId: number, queueIndex: number): void {
    if (this.finishedUnsupported) return;
    void api
      .finished(trackId, queueIndex)
      .then((next) => this.apply?.(next))
      .catch((err) => {
        if (err instanceof ApiError && (err.status === 404 || err.status === 405)) {
          // an older server: its own ticker moves to the next track a moment later
          this.finishedUnsupported = true;
          return;
        }
        console.warn("[mousa] could not report the end of the track:", (err as Error).message);
      });
  }

  private handleError(): void {
    const trackId = this.loadedTrackId;
    const code = this.el.error?.code ?? 0;
    if (trackId === null || code === MediaError.MEDIA_ERR_ABORTED) return;
    void this.recover(trackId, code);
  }

  /**
   * A transient failure (connection dropped, server restarting) reloads the same track at
   * the same position; only a failure that will not go away moves the queue on.
   */
  private async recover(trackId: number, code: number): Promise<void> {
    let status = 0;
    try {
      status = (await fetch(streamUrl(trackId), { method: "HEAD", cache: "no-store" })).status;
    } catch {
      status = 0; // offline, or the server is down: worth another try
    }
    if (this.loadedTrackId !== trackId) return;
    // a refused credential fails every track alike: skipping through the queue cannot help
    if (status === 401 || status === 403) {
      console.warn(`[mousa] the server refused the audio stream (HTTP ${status})`);
      return;
    }

    const gone = status === 404 || status === 410;
    const undecodable = status >= 200 && status < 300 && code !== MediaError.MEDIA_ERR_NETWORK;
    if (!gone && !undecodable && this.retries < MAX_RETRIES) {
      this.retries++;
      const delay = 1000 * 2 ** (this.retries - 1);
      console.warn(`[mousa] playback error on track ${trackId}, retrying in ${delay} ms`);
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => this.reload(trackId), delay);
      return;
    }

    this.failedTracks++;
    console.warn(`[mousa] track ${trackId} cannot be played (HTTP ${status || "unreachable"}), moving on`);
    if (this.failedTracks > MAX_FAILED_TRACKS) {
      console.warn("[mousa] too many tracks failed in a row, not skipping any further");
      return;
    }
    const state = this.state;
    if (!state || state.track?.id !== trackId) return;
    const queueIndex = state.queueIndex;
    // "finished" is the wrong report here: the server ignores it for a track that has not
    // played past half way (and repeat-one would only restart the broken file), so skip
    // explicitly. Every client of the account fails on the same file at about the same
    // moment, so wait a little (jittered) and only skip if nobody else has already.
    await new Promise((resolve) => setTimeout(resolve, 300 + Math.random() * 1200));
    const latest = await api.player().catch(() => null);
    if (!latest || latest.track?.id !== trackId || latest.queueIndex !== queueIndex || this.loadedTrackId !== trackId) {
      if (latest) this.apply?.(latest);
      return;
    }
    await api
      .next()
      .then((next) => this.apply?.(next))
      .catch(() => undefined);
  }

  private reload(trackId: number): void {
    this.retryTimer = null;
    if (this.loadedTrackId !== trackId) return;
    this.el.src = streamUrl(trackId);
    this.seekOnMetadata = true;
    if (this.state?.isPlaying) this.play();
  }
}

export const audio = new AudioEngine();
