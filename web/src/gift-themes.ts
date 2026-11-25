/**
 * Song gifts: the three looks a gift can open with, their palettes and emoji, and the
 * reactions a recipient can send back. Pure data, shared by the composer, the reveal and the
 * Messages thread.
 *
 * The gradients are the theme's own, not the app theme's: a gift looks the same to both
 * people, whatever colours each of them picked. Both ends are saturated mid-tones, so white
 * text sits on them, and they stand out from a dark background as well as from a light one.
 * The accent is a pale tint of the same hue, for what is drawn on top of the gradient (a seal,
 * a ribbon, a glow) — never for text on the page's own background.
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
  love: {
    id: "love",
    label: "With love",
    tagline: "For your person",
    glyph: "💌",
    defaultEmojis: ["❤️"],
    suggestions: ["❤️", "💖", "💕", "💘", "💞", "🥰", "😘", "🫶", "🌹", "💐", "🦋", "🌙", "✨", "💋", "🍓", "🕊️"],
    gradient: ["#ff5c8d", "#9c1c66"],
    accent: "#ffc2d4",
  },
  friends: {
    id: "friends",
    label: "For a friend",
    tagline: "Made me think of you",
    glyph: "🎉",
    defaultEmojis: ["🎉"],
    suggestions: ["🎉", "🥳", "🔥", "🙌", "😎", "🤘", "🕺", "💃", "🎸", "🎧", "⚡", "🌈", "🚀", "🍕", "🍻", "👯", "🤪", "💥"],
    gradient: ["#ff9a3d", "#6a3df0"],
    accent: "#ffd166",
  },
  family: {
    id: "family",
    label: "For family",
    tagline: "Something warm",
    glyph: "🏡",
    defaultEmojis: ["🌻"],
    suggestions: ["🌻", "🏡", "🌞", "🤗", "🫂", "🧡", "🌼", "🌷", "🌳", "🍂", "☕", "🍰", "🥧", "🕯️", "🐣", "🧸"],
    gradient: ["#f5b04a", "#b54a2a"],
    accent: "#ffe2a6",
  },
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
