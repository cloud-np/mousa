/** The Theme page's colour arithmetic and presets (web/src/theme-colors.ts). */
import { describe, expect, test } from "bun:test";
import {
  accentStrong,
  contrast,
  DEFAULT_COLORS,
  DEFAULT_THEME,
  hardToRead,
  isLight,
  isTheme,
  mix,
  onAccent,
  PRESETS,
  surfacesFrom,
} from "../../web/src/theme-colors.ts";

describe("mixing colours", () => {
  test("mix goes the given part of the way", () => {
    expect(mix("#000000", "#ffffff", 0)).toBe("#000000");
    expect(mix("#000000", "#ffffff", 1)).toBe("#ffffff");
    expect(mix("#000000", "#ffffff", 0.5)).toBe("#808080");
  });

  test("surfaces made from mousa's background and text come out as its own", () => {
    const made = surfacesFrom(DEFAULT_COLORS.bg, DEFAULT_COLORS.text);
    // within a step or two of the hand-picked ones
    for (const key of ["bgSoft", "bgRaised", "bgHover", "line", "textDim"] as const) {
      const delta = Number.parseInt(made[key].slice(1, 3), 16) - Number.parseInt(DEFAULT_COLORS[key].slice(1, 3), 16);
      expect(Math.abs(delta)).toBeLessThanOrEqual(4);
    }
  });

  test("on the accent: mousa's dark green text on its green, white on a dark blue", () => {
    expect(onAccent("#1db954")).toBe("#041c0d");
    expect(onAccent("#2554c7")).toBe("#ffffff");
  });

  test("the hover accent is brighter on a dark page and deeper on a light one", () => {
    const lightness = (hex: string) => Math.max(...[1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)));
    expect(lightness(accentStrong("#1db954", "#0b0b0d"))).toBeGreaterThan(lightness("#1db954"));
    expect(lightness(accentStrong("#16a34a", "#f6f6f4"))).toBeLessThan(lightness("#16a34a"));
    // mousa's own: within a step or two of the green it always had (#1ed760)
    const strong = accentStrong("#1db954", "#0b0b0d");
    for (const [i, want] of [[1, 0x1e], [3, 0xd7], [5, 0x60]] as const) {
      expect(Math.abs(Number.parseInt(strong.slice(i, i + 2), 16) - want)).toBeLessThanOrEqual(3);
    }
  });

  test("light and dark backgrounds are told apart", () => {
    expect(isLight("#f6f6f4")).toBe(true);
    expect(isLight("#0b0b0d")).toBe(false);
  });
});

describe("the presets", () => {
  test("every one has a unique id, and mousa's is first and the default", () => {
    expect(new Set(PRESETS.map((p) => p.id)).size).toBe(PRESETS.length);
    expect(PRESETS[0]!.colors).toEqual(DEFAULT_THEME.colors);
  });

  test("every one is readable: text on the background, the dim text, the accent and text on it", () => {
    for (const preset of PRESETS) {
      const { bg, bgSoft, text, textDim, accent } = preset.colors;
      expect({ preset: preset.id, text: contrast(text, bg) >= 7 }).toEqual({ preset: preset.id, text: true });
      expect({ preset: preset.id, dim: contrast(textDim, bgSoft) >= 4.5 }).toEqual({ preset: preset.id, dim: true });
      expect({ preset: preset.id, onAccent: contrast(onAccent(accent), accent) >= 4.5 }).toEqual({ preset: preset.id, onAccent: true });
      // the accent is text too (the song playing, links)
      expect({ preset: preset.id, accent: contrast(accent, bg) >= 4.5 }).toEqual({ preset: preset.id, accent: true });
      expect({ preset: preset.id, hard: hardToRead(preset.colors) }).toEqual({ preset: preset.id, hard: [] });
      if (isLight(bg)) {
        // under the pointer too, and the words of an error or a notice
        for (const key of ["accent", "danger", "warn"] as const) {
          expect({ preset: preset.id, key, ok: contrast(preset.colors[key], preset.colors.bgHover) >= 4.5 }).toEqual({ preset: preset.id, key, ok: true });
        }
      }
    }
  });

  test("every one is a theme this client can draw", () => {
    for (const preset of PRESETS) expect(isTheme({ ...DEFAULT_THEME, preset: preset.id, colors: preset.colors })).toBe(true);
  });
});

describe("a scheme of one's own", () => {
  test("colours that are hard to read on its background are named", () => {
    expect(hardToRead({ ...DEFAULT_COLORS, accent: "#333333" }).map((c) => c.key)).toEqual(["accent"]);
    expect(hardToRead({ ...DEFAULT_COLORS, bg: "#ffffff", bgSoft: "#ffffff", bgRaised: "#ffffff" }).map((c) => c.key)).toContain("text");
  });
});

describe("a stored theme", () => {
  test("only a well-formed one is taken (localStorage may hold anything)", () => {
    expect(isTheme(DEFAULT_THEME)).toBe(true);
    expect(isTheme(null)).toBe(false);
    expect(isTheme({ ...DEFAULT_THEME, colors: { ...DEFAULT_COLORS, bg: "red" } })).toBe(false);
    expect(isTheme({ ...DEFAULT_THEME, background: { ...DEFAULT_THEME.background, fade: "sideways" } })).toBe(false);
    const { warn: _, ...missing } = DEFAULT_COLORS;
    expect(isTheme({ ...DEFAULT_THEME, colors: missing })).toBe(false);
  });
});
