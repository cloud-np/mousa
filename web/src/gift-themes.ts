/**
 * Song gifts: the three looks a gift can open with, their palettes and emoji, and the
 * reactions a recipient can send back. Pure data, shared by the composer, the reveal and the
 * Messages thread. (STUB: builder B fills in the real content; keep the exported names/types.)
 */
import type { GiftTheme } from "../../server/src/types.ts";

export interface GiftThemeInfo {
  id: GiftTheme;
  /** "With love", "For a friend", "For family" */
  label: string;
  /** one line under the label in the composer */
  tagline: string;
  /** the theme's own glyph (shown on its card and on a sealed gift) */
  glyph: string;
  /** what the emoji picker starts with when the sender has picked none */
  defaultEmojis: string[];
  /** the curated set the picker offers for this theme (12–20 emoji) */
  suggestions: string[];
  /** CSS colours for cards and bubbles: [from, to] of a gradient, plus an accent */
  gradient: [string, string];
  accent: string;
}

export const GIFT_THEMES: Record<GiftTheme, GiftThemeInfo> = {
  love: { id: "love", label: "With love", tagline: "For your person", glyph: "💌", defaultEmojis: ["❤️"], suggestions: ["❤️"], gradient: ["#ff5f8f", "#a1236b"], accent: "#ff8fb1" },
  friends: { id: "friends", label: "For a friend", tagline: "Made me think of you", glyph: "🎉", defaultEmojis: ["🎉"], suggestions: ["🎉"], gradient: ["#ffb347", "#6a3df0"], accent: "#ffd166" },
  family: { id: "family", label: "For family", tagline: "Something warm", glyph: "🏡", defaultEmojis: ["🌻"], suggestions: ["🌻"], gradient: ["#f6c177", "#c0582f"], accent: "#ffe0a3" },
};

export const GIFT_THEME_ORDER: GiftTheme[] = ["love", "friends", "family"];

/** The reactions a recipient can send back, in picker order. */
export const GIFT_REACTIONS: string[] = ["❤️", "🥹", "😍", "🔥", "😭", "🎶", "🤗", "😂"];

/** At most this many emoji per gift (the server enforces the same). */
export const MAX_GIFT_EMOJIS = 3;
/** A clip is at least this long (the server enforces the same). */
export const MIN_CLIP_MS = 5000;
/** The note's limit (the server enforces the same). */
export const MAX_GIFT_NOTE = 280;
