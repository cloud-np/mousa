/**
 * Song gifts: the full-screen opening experience. Used to open a gift sent to me, to replay
 * one, and by the composer's Preview (the sender sees exactly what the recipient will).
 * Self-contained: it builds its own overlay on document.body and removes it on close.
 * (STUB: builder B implements; keep the exported names/types.)
 */
import type { GiftTheme, PersonRef } from "../../server/src/types.ts";
import type { Track } from "./api.ts";

/** What the reveal needs: a Gift, or a draft from the composer. */
export interface RevealGift {
  from: PersonRef;
  to: PersonRef;
  track: Track;
  theme: GiftTheme;
  emojis: string[];
  note: string;
  startMs: number | null;
  endMs: number | null;
  /** the current reaction (open mode), shown selected */
  reaction?: string | null;
}

export interface RevealOptions {
  gift: RevealGift;
  /**
   * open: a gift sent to me (reactions live); replay: one already opened (sent or received),
   * skips the sealed stage unless `sealed` is set; preview: the composer's preview, with a
   * "This is what <to.name> will see" ribbon and demo reactions.
   */
  mode: "open" | "replay" | "preview";
  /** start on the sealed card (default: true for open and preview, false for replay) */
  sealed?: boolean;
  /** the sealed card was tapped open (open mode: the caller marks it opened on the server) */
  onOpened?(): void;
  /** a reaction was picked (null = taken back); only offered when set and mode is open/replay of an "in" gift */
  onReact?(emoji: string | null): void | Promise<void>;
  /** "Play the whole song" was pressed (the caller hands it to the player) */
  onPlayFull?(): void;
  /** the overlay closed (any way) */
  onClose?(): void;
}

/** Open the overlay; returns a function that closes it. */
export function openGiftReveal(_options: RevealOptions): () => void {
  return () => undefined;
}
