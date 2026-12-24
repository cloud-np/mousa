/**
 * The colour side of the Theme page, with nothing of the DOM: the default look, the presets,
 * and the arithmetic that makes a whole scheme from a few colours (theme.ts applies a scheme,
 * theme-view.ts edits one). Colours are "#rrggbb" throughout.
 */
import type { ThemeColors, ThemeSettings } from "../../server/src/types.ts";

/** mousa's own look (the stylesheet's :root). */
export const DEFAULT_COLORS: ThemeColors = {
  bg: "#0b0b0d",
  bgSoft: "#121215",
  bgRaised: "#17171b",
  bgHover: "#1e1e23",
  line: "#26262c",
  text: "#f2f2f4",
  textDim: "#a5a5ad",
  accent: "#1db954",
  danger: "#e5484d",
  warn: "#f5a524",
};

export const DEFAULT_THEME: ThemeSettings = {
  preset: "mousa",
  colors: DEFAULT_COLORS,
  background: { id: null, strength: 0.35, blur: 0, fade: "bottom" },
};

/** What each colour is for, in the order the Theme page lists them. */
export const COLOR_FIELDS: { key: keyof ThemeColors; name: string; hint: string }[] = [
  { key: "bg", name: "Background", hint: "Behind everything" },
  { key: "bgSoft", name: "Panels", hint: "Sidebar, player bar, queue" },
  { key: "bgRaised", name: "Raised", hint: "Fields, buttons, dialogs" },
  { key: "bgHover", name: "Hover", hint: "Under the pointer" },
  { key: "line", name: "Lines", hint: "Borders and dividers" },
  { key: "text", name: "Text", hint: "Titles and labels" },
  { key: "textDim", name: "Dim text", hint: "Artists, notes, times" },
  { key: "accent", name: "Accent", hint: "Play, the song playing, links" },
  { key: "danger", name: "Danger", hint: "Delete, errors" },
  { key: "warn", name: "Warning", hint: "Notices" },
];

type Rgb = [number, number, number];

function toRgb(hex: string): Rgb {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function toHex([r, g, b]: Rgb): string {
  const part = (v: number) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0");
  return `#${part(r)}${part(g)}${part(b)}`;
}

/** `amount` of the way from one colour to the other. */
export function mix(from: string, to: string, amount: number): string {
  const a = toRgb(from);
  const b = toRgb(to);
  return toHex([0, 1, 2].map((i) => a[i]! + (b[i]! - a[i]!) * amount) as Rgb);
}

/** WCAG relative luminance, 0 (black) to 1 (white). */
export function luminance(hex: string): number {
  const [r, g, b] = toRgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio, 1 to 21. */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** A light background: the page then wants dark text, light scrollbars and form controls. */
export function isLight(bg: string): boolean {
  return luminance(bg) > 0.4;
}

function toHsl(hex: string): Rgb {
  const [r, g, b] = toRgb(hex).map((v) => v / 255) as Rgb;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h / 6, s, l];
}

function fromHsl([h, s, l]: Rgb): string {
  if (s === 0) return toHex([l * 255, l * 255, l * 255]);
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const channel = (t: number) => {
    const u = t < 0 ? t + 1 : t > 1 ? t - 1 : t;
    if (u < 1 / 6) return p + (q - p) * 6 * u;
    if (u < 1 / 2) return q;
    if (u < 2 / 3) return p + (q - p) * (2 / 3 - u) * 6;
    return p;
  };
  return toHex([channel(h + 1 / 3) * 255, channel(h) * 255, channel(h - 1 / 3) * 255]);
}

/** The accent under the pointer: a little brighter on a dark background, a little deeper on a light one. */
export function accentStrong(accent: string, bg: string): string {
  const [h, s, l] = toHsl(accent);
  return fromHsl([h, Math.min(1, s + 0.03), Math.max(0, Math.min(1, l + (isLight(bg) ? -0.06 : 0.06)))]);
}

/** Text and icons on the accent: a deep shade of it on a light accent (as mousa's green has), white on a dark one. */
export function onAccent(accent: string): string {
  return luminance(accent) > 0.25 ? mix(accent, "#000000", 0.85) : "#ffffff";
}

/** The panels, the lines and the dim text of a scheme, mixed from its background and text. */
export function surfacesFrom(bg: string, text: string): Pick<ThemeColors, "bgSoft" | "bgRaised" | "bgHover" | "line" | "textDim"> {
  return {
    bgSoft: mix(bg, text, 0.035),
    bgRaised: mix(bg, text, 0.055),
    bgHover: mix(bg, text, 0.085),
    line: mix(bg, text, 0.12),
    // on a light page dim text fades faster: it stays closer to the text there
    textDim: mix(text, bg, isLight(bg) ? 0.28 : 0.35),
  };
}

/** Smallest contrast for text (WCAG AA). */
export const READABLE = 4.5;

/** `color`, moved towards black (white, on a dark surface) only as far as it takes to read on `surface`. */
export function readable(color: string, surface: string): string {
  const towards = isLight(surface) ? "#000000" : "#ffffff";
  let out = color;
  for (let amount = 0.02; contrast(out, surface) < READABLE && amount <= 1; amount += 0.02) out = mix(color, towards, amount);
  return out;
}

/** The colours of a scheme that are hard to read as text, each with its contrast on the worst surface it is used on. */
export function hardToRead(colors: ThemeColors): { key: keyof ThemeColors; name: string; ratio: number }[] {
  const surfaces = [colors.bg, colors.bgSoft, colors.bgRaised];
  return COLOR_FIELDS.filter(({ key }) => key === "text" || key === "textDim" || key === "accent")
    .map(({ key, name }) => ({ key, name, ratio: Math.min(...surfaces.map((surface) => contrast(colors[key], surface))) }))
    .filter(({ ratio }) => ratio < READABLE);
}

/** A whole scheme from three colours (danger and warning chosen to read on that background). */
export function scheme(bg: string, text: string, accent: string): ThemeColors {
  const light = isLight(bg);
  const surfaces = surfacesFrom(bg, text);
  // on a light page a colour bright enough for a button is too pale for words: a shade deeper
  const words = (color: string) => (light ? readable(color, surfaces.bgHover) : color);
  return {
    bg,
    text,
    accent: words(accent),
    ...surfaces,
    danger: words(light ? "#d4343a" : "#e5484d"),
    warn: words(light ? "#a86400" : "#f5a524"),
  };
}

export interface Preset {
  id: string;
  name: string;
  colors: ThemeColors;
}

export const PRESETS: Preset[] = [
  { id: "mousa", name: "mousa", colors: DEFAULT_COLORS },
  { id: "oled", name: "OLED black", colors: scheme("#000000", "#ffffff", "#1ed760") },
  { id: "midnight", name: "Midnight", colors: scheme("#0a0f1f", "#e8ecf8", "#5b8cff") },
  { id: "grape", name: "Grape", colors: scheme("#120d1a", "#f1ecf8", "#a974ff") },
  { id: "rose", name: "Rose", colors: scheme("#160b11", "#f8ecf1", "#ff5c8a") },
  { id: "ember", name: "Ember", colors: scheme("#140d0a", "#f6eee9", "#ff7a3d") },
  { id: "ocean", name: "Ocean", colors: scheme("#061416", "#e6f4f4", "#22c3b5") },
  { id: "daylight", name: "Daylight", colors: scheme("#f6f6f4", "#17171a", "#15803d") },
  { id: "sand", name: "Sand", colors: scheme("#f3ece2", "#2b2118", "#b9512a") },
];

const HEX = /^#[0-9a-f]{6}$/i;

/** Whether a value (localStorage, an old server) really is a theme this client can draw. */
export function isTheme(value: unknown): value is ThemeSettings {
  const theme = value as ThemeSettings | null;
  if (!theme || typeof theme !== "object" || !theme.colors || !theme.background) return false;
  if (!COLOR_FIELDS.every(({ key }) => typeof theme.colors[key] === "string" && HEX.test(theme.colors[key]))) return false;
  const { id, strength, blur, fade } = theme.background;
  return (
    (id === null || typeof id === "string") &&
    typeof strength === "number" &&
    typeof blur === "number" &&
    (fade === "even" || fade === "bottom" || fade === "vignette")
  );
}
