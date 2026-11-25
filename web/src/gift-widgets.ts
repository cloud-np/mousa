/**
 * Song gifts: the composer's interactive pieces — the clip range picker (with its own
 * listen-to-the-range button) and the emoji picker. Each mounts into a host element, manages
 * its own listeners, and reports through callbacks (it never touches the store).
 * (STUB: builder B implements; keep the exported names/types.)
 */
import type { GiftTheme } from "../../server/src/types.ts";

export interface RangePicker {
  /** current range; null start/end mean the song's start/end */
  get(): { startMs: number | null; endMs: number | null };
  destroy(): void;
}

export function mountRangePicker(
  _host: HTMLElement,
  _options: {
    trackId: number;
    durationMs: number;
    startMs: number | null;
    endMs: number | null;
    onChange(startMs: number | null, endMs: number | null): void;
  },
): RangePicker {
  return { get: () => ({ startMs: null, endMs: null }), destroy: () => undefined };
}

export interface EmojiPicker {
  /** follow a theme change (its suggestions; the selection is kept) */
  setTheme(theme: GiftTheme): void;
  get(): string[];
  destroy(): void;
}

export function mountEmojiPicker(
  _host: HTMLElement,
  _options: { theme: GiftTheme; selected: string[]; onChange(emojis: string[]): void },
): EmojiPicker {
  return { setTheme: () => undefined, get: () => [], destroy: () => undefined };
}

/**
 * A small looping animation of a theme for its card in the composer (emoji drifting the way
 * the full reveal will). Returns a stop function.
 */
export function mountThemeSwatch(_host: HTMLElement, _theme: GiftTheme, _emojis: string[]): () => void {
  return () => undefined;
}
