/**
 * Song gifts: playing a gift's song (or the chosen part of it) on its own <audio> element,
 * apart from the player — like preview.ts. Starting a clip pauses the player if it makes sound
 * on this device; the player starting again stops the clip. One clip at a time.
 * (STUB: builder B implements; keep the exported names/types.)
 */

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

/** Start the clip of `trackId` (call inside a tap: phones only start audio from one). Fades in. */
export function playClip(_trackId: number, _range: ClipRange, _listeners: ClipListeners = {}, _options: { fade?: boolean } = {}): void {}
/** Pause / resume the current clip. */
export function toggleClip(): void {}
/** Stop the current clip (fades out quickly), if any. */
export function stopClip(): void {}
/** Whether a clip is loaded (playing or paused). */
export function clipActive(): boolean {
  return false;
}
/** Wire to the player (main.ts calls it once at start, like installPreview). */
export function installGiftAudio(_options: { playerElement: HTMLMediaElement; pausePlayer: () => void }): void {}
