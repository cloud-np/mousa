/**
 * Audio engine.
 *
 * The server owns playback state; this element follows it. That means the browser
 * and the Android Automotive client stay in lockstep: pausing in the car pauses the
 * browser tab (the SSE stream delivers the new state) and vice versa.
 */
import { api, streamUrl } from "./api.ts";
import type { PlayerState } from "../../server/src/types.ts";

const DRIFT_TOLERANCE_MS = 1500;

class AudioEngine {
  readonly el: HTMLAudioElement = new Audio();
  private loadedTrackId: number | null = null;
  private lastVolumeSent = 0;
  private volumeTimer: ReturnType<typeof setTimeout> | null = null;
  private errorCount = 0;
  private onStateChange: (() => void) | null = null;

  constructor() {
    this.el.preload = "auto";
    this.el.crossOrigin = "anonymous";
    // keep the element in the DOM: some browsers are happier, and it makes the
    // player inspectable from devtools
    this.el.style.display = "none";
    if (document.body) document.body.appendChild(this.el);
    else document.addEventListener("DOMContentLoaded", () => document.body.appendChild(this.el), { once: true });

    this.el.addEventListener("ended", () => {
      // the server ticker normally handles this; this keeps it snappy
      void api.next().then((state) => this.onStateChange?.() ?? void state);
    });
    this.el.addEventListener("error", () => {
      this.errorCount++;
      if (this.errorCount > 4) {
        console.error("[mousa] too many playback errors, stopping");
        return;
      }
      console.warn("[mousa] playback error on track", this.loadedTrackId, "skipping");
      void api.next();
    });
    this.el.addEventListener("playing", () => {
      this.errorCount = 0;
    });
  }

  setStateListener(listener: () => void): void {
    this.onStateChange = listener;
  }

  /** Reconcile the element with the authoritative server state. */
  sync(state: PlayerState | null): void {
    if (!state) return;

    const trackId = state.track?.id ?? null;
    if (trackId !== this.loadedTrackId) {
      this.loadedTrackId = trackId;
      if (trackId === null) {
        this.el.removeAttribute("src");
        this.el.load();
      } else {
        this.el.src = streamUrl(trackId);
        this.el.load();
      }
    }

    const targetVolume = state.muted ? 0 : state.volume;
    if (Math.abs(this.el.volume - targetVolume) > 0.01) this.el.volume = targetVolume;

    if (trackId === null) {
      if (!this.el.paused) this.el.pause();
      return;
    }

    const expected = state.positionMs + (state.isPlaying ? Date.now() - state.positionUpdatedAt : 0);
    const actual = this.el.currentTime * 1000;
    if (Number.isFinite(actual) && Math.abs(actual - expected) > DRIFT_TOLERANCE_MS) {
      try {
        this.el.currentTime = Math.max(0, expected / 1000);
      } catch {
        /* metadata not ready yet */
      }
    }

    if (state.isPlaying && this.el.paused) {
      void this.el.play().catch((err: Error) => {
        // browsers block autoplay until the user interacts
        if (err.name === "NotAllowedError") console.info("[mousa] waiting for a user gesture to start playback");
      });
    } else if (!state.isPlaying && !this.el.paused) {
      this.el.pause();
    }
  }

  /** Volume is the one thing the client owns; report it back (debounced). */
  setVolume(volume: number): void {
    const clamped = Math.max(0, Math.min(1, volume));
    this.el.volume = clamped;
    if (this.volumeTimer) clearTimeout(this.volumeTimer);
    if (Math.abs(clamped - this.lastVolumeSent) < 0.01) return;
    this.volumeTimer = setTimeout(() => {
      this.lastVolumeSent = clamped;
      void api.volume(clamped);
    }, 200);
  }

  get currentMs(): number {
    return this.el.currentTime * 1000;
  }

  /** Playback position, preferring the live element position once it is playing. */
  position(state: PlayerState | null): number {
    if (!state) return 0;
    if (state.isPlaying && !this.el.paused && Number.isFinite(this.el.currentTime)) {
      return this.el.currentTime * 1000;
    }
    return state.positionMs;
  }
}

export const audio = new AudioEngine();
