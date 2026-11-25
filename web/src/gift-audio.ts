/**
 * Song gifts: playing a gift's song (or the chosen part of it) on its own <audio> element,
 * apart from the player — like preview.ts. Starting a clip pauses the player if it makes sound
 * on this device; the player starting again stops the clip. One clip at a time.
 *
 * A clip is a range of the song: the element seeks to its start once it knows the song's
 * length (or at once, when the same song is still loaded — a replay, or the range picker
 * nudged), and a ticker four times a second reports the position and watches for the end. The
 * last FADE_OUT_MS fade out, so a clip ending mid-phrase sounds deliberate rather than cut.
 *
 * Every clip is an object of its own, and every event and timer checks that it is still the
 * current one before it touches anything: replays come quickly (the reveal's replay button,
 * the range picker restarting as a handle is dropped), and an old clip's late "pause" or
 * fade must never reach the new clip's listeners.
 */
import { streamUrl } from "./api.ts";
import { toast } from "./store.ts";

export interface ClipRange {
  /** null = from the beginning */
  startMs: number | null;
  /** null = to the end */
  endMs: number | null;
}

export interface ClipListeners {
  /** about 4×/s while playing: the position in ms (absolute in the song) */
  progress?(positionMs: number): void;
  /** playing / paused / loading changed */
  status?(status: "loading" | "playing" | "paused"): void;
  /** the range played to its end (or the song ended) — not called on stopClip() */
  ended?(): void;
}

type Status = "loading" | "playing" | "paused";

interface Clip {
  trackId: number;
  url: string;
  startMs: number;
  endMs: number | null;
  listeners: ClipListeners;
  /** what the user asked for; the element follows (a pause waits for its short fade) */
  want: "play" | "pause";
  /** the element sits at startMs (or did, before playing on) */
  seeked: boolean;
  /** the last FADE_OUT_MS are under way */
  fadingOut: boolean;
  /** played to its end: the next toggle starts it over */
  done: boolean;
  status: Status | null;
}

/** The fade-in of a clip that starts with a flourish (the reveal), ms. */
const FADE_IN_MS = 1400;
/** The quick fade of a resume, ms. */
const RESUME_FADE_MS = 250;
/** Before the end of a range, ms. */
const FADE_OUT_MS = 600;
/** stopClip() and pause: short enough to feel immediate, long enough not to click, ms. */
const STOP_FADE_MS = 160;
const TICK_MS = 250;

let el: HTMLAudioElement | null = null;
let current: Clip | null = null;
let ticker = 0;
let rampTimer = 0;
let playerElement: HTMLMediaElement | null = null;
let pausePlayer: () => void = () => undefined;

/** The level to fade up to: the player's own volume, so a gift is no louder than the music was. */
function targetVolume(): number {
  if (!playerElement || playerElement.muted || playerElement.volume < 0.05) return 1;
  return playerElement.volume;
}

function setStatus(clip: Clip, status: Status): void {
  if (current !== clip || clip.status === status) return;
  clip.status = status;
  clip.listeners.status?.(status);
}

/** Move the volume to `to` over `ms`; a newer ramp (or a stop) cancels this one, `done` included. */
function rampTo(to: number, ms: number, done?: () => void): void {
  const audio = el;
  window.clearInterval(rampTimer);
  rampTimer = 0;
  if (!audio) return;
  const from = audio.volume;
  if (ms <= 0 || Math.abs(to - from) < 0.005) {
    audio.volume = to;
    done?.();
    return;
  }
  const began = performance.now();
  // by elapsed time, not by steps: a throttled background tab gets a coarser fade, not a longer one
  rampTimer = window.setInterval(() => {
    const t = Math.min(1, (performance.now() - began) / ms);
    // squared toward the quiet end: loudness is heard on a log scale, so a linear fade seems to jump
    const eased = to > from ? t * t : 1 - (1 - t) * (1 - t);
    audio.volume = Math.max(0, Math.min(1, from + (to - from) * eased));
    if (t >= 1) {
      window.clearInterval(rampTimer);
      rampTimer = 0;
      done?.();
    }
  }, 30);
}

function stopTicker(): void {
  window.clearInterval(ticker);
  ticker = 0;
}

function startTicker(): void {
  stopTicker();
  ticker = window.setInterval(tick, TICK_MS);
}

function tick(): void {
  const clip = current;
  const audio = el;
  if (!clip || !audio || !clip.seeked || clip.want !== "play") return;
  const position = audio.currentTime * 1000;
  clip.listeners.progress?.(position);
  if (clip.endMs === null) return;
  if (position >= clip.endMs - 40) {
    finish(clip);
  } else if (!clip.fadingOut && position >= clip.endMs - FADE_OUT_MS) {
    clip.fadingOut = true;
    rampTo(0, clip.endMs - position);
  }
}

/** The range (or the song) played to its end. */
function finish(clip: Clip): void {
  if (current !== clip || clip.done) return;
  clip.done = true;
  clip.want = "pause";
  stopTicker();
  window.clearInterval(rampTimer);
  rampTimer = 0;
  el?.pause();
  const audio = el;
  const end = clip.endMs ?? (audio && Number.isFinite(audio.duration) ? audio.duration * 1000 : clip.startMs);
  clip.listeners.progress?.(end);
  setStatus(clip, "paused");
  clip.listeners.ended?.();
}

/** Put the element at the clip's start (once it knows the song's length). */
function seekToStart(clip: Clip): void {
  if (!el || clip.seeked) return;
  clip.seeked = true;
  el.currentTime = clip.startMs / 1000;
  clip.listeners.progress?.(clip.startMs);
}

function element(): HTMLAudioElement {
  if (el) return el;
  const audio = new Audio();
  audio.preload = "auto";
  audio.setAttribute("playsinline", "");
  // in the page, like the preview's: inspectable from devtools
  audio.className = "gift-audio";
  audio.style.display = "none";
  document.body.appendChild(audio);
  audio.addEventListener("loadedmetadata", () => {
    if (current && audio.getAttribute("src") === current.url) seekToStart(current);
  });
  audio.addEventListener("playing", () => {
    if (current && current.want === "play") setStatus(current, "playing");
  });
  audio.addEventListener("waiting", () => {
    if (current && !audio.paused) setStatus(current, "loading");
  });
  audio.addEventListener("pause", () => {
    // the event is queued: by the time it runs a new clip may already be playing
    // (audio.paused is then false again). A pause we did not ask for (headphones out, the OS)
    // is a pause all the same.
    const clip = current;
    if (!clip || clip.done || !audio.paused || !audio.getAttribute("src")) return;
    clip.want = "pause";
    setStatus(clip, "paused");
  });
  audio.addEventListener("ended", () => {
    if (current) finish(current);
  });
  audio.addEventListener("error", () => {
    const clip = current;
    if (!clip || audio.getAttribute("src") !== clip.url) return;
    toast("Can't play this song right now", "error");
    clip.want = "pause";
    setStatus(clip, "paused");
    stopTicker();
  });
  el = audio;
  return audio;
}

/** Start the clip of `trackId` (call inside a tap: phones only start audio from one). Fades in. */
export function playClip(trackId: number, range: ClipRange, listeners: ClipListeners = {}, options: { fade?: boolean } = {}): void {
  const audio = element();
  const previous = current;
  current = null;
  // a clip that is replaced hears it once, now — never later from a stray event
  if (previous && previous.status !== "paused") previous.listeners.status?.("paused");
  window.clearInterval(rampTimer);
  rampTimer = 0;
  // the player, if it makes sound here, pauses as it would for the pause button
  if (playerElement && !playerElement.paused) pausePlayer();

  const startMs = Math.max(0, Math.round(range.startMs ?? 0));
  const endMs = range.endMs === null ? null : Math.max(startMs + 1, Math.round(range.endMs));
  const url = streamUrl(trackId);
  const clip: Clip = { trackId, url, startMs, endMs, listeners, want: "play", seeked: false, fadingOut: false, done: false, status: null };
  current = clip;

  const fade = options.fade !== false;
  audio.volume = fade ? 0 : targetVolume();
  if (audio.getAttribute("src") === url) {
    // the same song still loaded (a replay, a nudged range): seek in place, no new request
    if (audio.readyState >= HTMLMediaElement.HAVE_METADATA) seekToStart(clip);
  } else {
    audio.src = url;
    if (startMs === 0) clip.seeked = true;
  }
  setStatus(clip, "loading");
  startTicker();
  void audio
    .play()
    .then(() => {
      if (current !== clip || clip.want !== "play") return;
      setStatus(clip, "playing");
      rampTo(targetVolume(), fade ? FADE_IN_MS : 0);
    })
    .catch((err: Error) => {
      if (current !== clip) return;
      if (err.name === "AbortError") return; // replaced (or stopped) before it began
      clip.want = "pause";
      setStatus(clip, "paused");
      if (err.name === "NotAllowedError") toast("Tap play to listen", "error");
    });
}

/** Pause / resume the current clip. */
export function toggleClip(): void {
  const clip = current;
  const audio = el;
  if (!clip || !audio) return;
  if (clip.done) {
    // played to its end: from the start again
    playClip(clip.trackId, { startMs: clip.startMs, endMs: clip.endMs }, clip.listeners, { fade: false });
    return;
  }
  if (clip.want === "play") {
    clip.want = "pause";
    setStatus(clip, "paused");
    rampTo(0, STOP_FADE_MS, () => {
      if (current === clip && clip.want === "pause") audio.pause();
    });
    return;
  }
  clip.want = "play";
  if (playerElement && !playerElement.paused) pausePlayer();
  // resuming inside the fade-out zone would fade straight out again: let the ticker re-arm it
  clip.fadingOut = false;
  setStatus(clip, audio.paused ? "loading" : "playing");
  void audio
    .play()
    .then(() => {
      if (current !== clip || clip.want !== "play") return;
      setStatus(clip, "playing");
      rampTo(targetVolume(), RESUME_FADE_MS);
    })
    .catch(() => {
      if (current !== clip) return;
      clip.want = "pause";
      setStatus(clip, "paused");
    });
}

/**
 * Stop the current clip (fades out quickly), if any. Its listeners hear "paused" once, now:
 * the player starting stops a clip too, and whatever shows the clip's controls must know.
 */
export function stopClip(): void {
  const clip = current;
  if (!clip) return;
  current = null;
  if (clip.status !== "paused") clip.listeners.status?.("paused");
  stopTicker();
  const audio = el;
  if (!audio) return;
  const unload = (): void => {
    // a new clip started during the fade owns the element now
    if (current) return;
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
  };
  if (audio.paused) unload();
  else rampTo(0, STOP_FADE_MS, unload);
}

/** Whether a clip is loaded (playing or paused). */
export function clipActive(): boolean {
  return current !== null;
}

/** Wire to the player (main.ts calls it once at start, like installPreview). */
export function installGiftAudio(options: { playerElement: HTMLMediaElement; pausePlayer: () => void }): void {
  playerElement = options.playerElement;
  pausePlayer = options.pausePlayer;
  playerElement.addEventListener("playing", () => stopClip());
}
