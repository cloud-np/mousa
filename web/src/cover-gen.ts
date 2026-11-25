/**
 * A cover drawn from nothing but a title, for playlists with no picture of their own: a
 * gradient whose colours come from a hash of the title, with the title written on it. Pure
 * CSS — no image, no external service — and deterministic: the same title always looks the
 * same, on every device, so a playlist keeps its face (and two playlists rarely share one).
 *
 * No imports: the server tests load this file as it is.
 */

/** FNV-1a: small, stable across engines, and spreads similar titles apart well enough. */
export function hashTitle(title: string): number {
  let h = 2166136261;
  for (let i = 0; i < title.length; i++) {
    h ^= title.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export interface GeneratedCover {
  /** CSS colours of the two ends of the gradient. */
  from: string;
  to: string;
  /** Degrees. */
  angle: number;
  /** What is written on it: the title, tidied and cut to what fits. */
  text: string;
}

const MAX_TEXT = 44;

/** The look of a title's cover (pure: the same input gives the same output, always). */
export function generatedCover(title: string): GeneratedCover {
  const clean = title.replace(/\s+/g, " ").trim();
  const h = hashTitle(clean.toLowerCase());
  const hue = h % 360;
  // the second colour sits a third to a quarter-turn away: related, never the same
  const hue2 = (hue + 50 + ((h >>> 9) % 70)) % 360;
  const sat = 55 + ((h >>> 17) % 20);
  return {
    from: `hsl(${hue} ${sat}% 42%)`,
    to: `hsl(${hue2} ${sat}% 26%)`,
    angle: 120 + ((h >>> 5) % 60),
    text: clean.length > MAX_TEXT ? `${clean.slice(0, MAX_TEXT - 1).trimEnd()}…` : clean,
  };
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}

/** The cover as markup; `cls` sizes it (an `.art`, `.dsc-img`, …). */
export function generatedCoverHtml(title: string, cls: string): string {
  const cover = generatedCover(title);
  const style = `--gc-from:${cover.from};--gc-to:${cover.to};--gc-angle:${cover.angle}deg`;
  return `<div class="${escapeHtml(cls)} gen-cover" style="${style}" aria-hidden="true"><span>${escapeHtml(cover.text)}</span></div>`;
}

/** Whether a playlist's `coverUrl` is a picture uploaded to this server (it can be reset) rather than a source's. */
export function isUploadedCover(coverUrl: string | null | undefined): boolean {
  return !!coverUrl && /^\/api\/playlists\/\d+\/cover(\?|$)/.test(coverUrl);
}
