/**
 * The account's look, on this device: its colours as the stylesheet's custom properties on
 * <html>, its background image as body::before (styles.css, html[data-backdrop]). The theme
 * lives on the server, one per account (GET / PUT /api/theme), so it follows the account to
 * every device. An edit on the Theme page (theme-view.ts) shows at once and is saved a moment
 * after the last change — a dragged slider or colour picker sends many.
 *
 * The theme last shown here is kept in localStorage as well and applied before the app draws
 * anything, so a light theme does not open dark and then switch (and offline it is all there is).
 */
import type { ThemeBackground, ThemeColors, ThemeSettings } from "../../server/src/types.ts";
import { api, isNetworkError, token, type ThemeAnswer } from "./api.ts";
import { getState, setState, toast } from "./store.ts";
import { accentStrong, DEFAULT_THEME, isLight, isTheme, onAccent, PRESETS } from "./theme-colors.ts";

const STORAGE_KEY = "mousa.theme";
const SAVE_DELAY_MS = 600;
/** Pictures are scaled to fit this (long edge, px) and re-encoded before they are uploaded. */
const MAX_EDGE_PX = 2560;

const VARS: Record<keyof ThemeColors, string> = {
  bg: "--bg",
  bgSoft: "--bg-soft",
  bgRaised: "--bg-raised",
  bgHover: "--bg-hover",
  line: "--line",
  text: "--text",
  textDim: "--text-dim",
  accent: "--accent",
  danger: "--danger",
  warn: "--warn",
};

let theme: ThemeSettings = structuredClone(DEFAULT_THEME);
let backgrounds: ThemeBackground[] = [];
/** Edits not saved yet: the server's copy (another load) must not overwrite them. */
let dirty = false;
let saveTimer = 0;
let uploading = false;

export function currentTheme(): ThemeSettings {
  return theme;
}

export function themeBackgrounds(): ThemeBackground[] {
  return backgrounds;
}

export function isUploading(): boolean {
  return uploading;
}

/** Image requests carry no Authorization header: the server token rides in the query. */
export function backgroundUrl(id: string): string {
  const current = token();
  return `/api/theme/backgrounds/${encodeURIComponent(id)}${current ? `?token=${encodeURIComponent(current)}` : ""}`;
}

function paint(next: ThemeSettings): void {
  const root = document.documentElement;
  const { colors, background } = next;
  for (const key of Object.keys(VARS) as (keyof ThemeColors)[]) root.style.setProperty(VARS[key], colors[key]);
  root.style.setProperty("--accent-strong", accentStrong(colors.accent, colors.bg));
  root.style.setProperty("--on-accent", onAccent(colors.accent));
  // the browser's own parts — scrollbars, form controls, the colour picker — follow the page
  root.style.colorScheme = isLight(colors.bg) ? "light" : "dark";
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", colors.bg);
  if (background.id) {
    root.style.setProperty("--backdrop-image", `url("${backgroundUrl(background.id)}")`);
    root.style.setProperty("--backdrop-strength", String(background.strength));
    root.style.setProperty("--backdrop-blur", `${background.blur}px`);
    root.dataset.backdrop = background.fade;
  } else {
    for (const name of ["--backdrop-image", "--backdrop-strength", "--backdrop-blur"]) root.style.removeProperty(name);
    delete root.dataset.backdrop;
  }
}

function remember(): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(theme));
  } catch {
    /* storage blocked: the theme comes from the server on every start instead */
  }
}

/** The Theme page draws from this (state.themeRev): bumped when what it shows changes shape. */
function redraw(): void {
  setState({ themeRev: getState().themeRev + 1 });
}

/** The Theme page's "Saved" line, updated in place (a redraw would close an open colour picker). */
function status(text: string): void {
  const line = document.getElementById("theme-status");
  if (line) line.textContent = text;
}

/** A theme saved with a preset untouched has that preset's colours as they are now, not as they were then. */
function asPresetIsNow(saved: ThemeSettings): ThemeSettings {
  const preset = PRESETS.find((p) => p.id === saved.preset);
  return preset ? { ...saved, colors: { ...preset.colors } } : saved;
}

/** Before anything draws: the look this device showed last. */
export function applyStoredTheme(): void {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
    if (isTheme(stored)) theme = asPresetIsNow(stored);
  } catch {
    /* nothing stored, or not readable: the default look */
  }
  paint(theme);
}

function adopt(answer: ThemeAnswer): void {
  backgrounds = answer.backgrounds;
  theme = answer.theme && isTheme(answer.theme) ? asPresetIsNow(answer.theme) : structuredClone(DEFAULT_THEME);
  paint(theme);
  remember();
  redraw();
}

/** The signed-in account's look, from the server. Offline the device's copy stays. */
export async function loadTheme(): Promise<void> {
  try {
    const answer = await api.theme();
    // edited here meanwhile: those edits are on their way and win
    if (dirty) return;
    adopt(answer);
  } catch (err) {
    if (!isNetworkError(err)) throw err;
  }
}

/** Signed out: the default look again, and this device forgets the account's. */
export function forgetTheme(): void {
  window.clearTimeout(saveTimer);
  dirty = false;
  backgrounds = [];
  theme = structuredClone(DEFAULT_THEME);
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* storage blocked */
  }
  paint(theme);
  redraw();
}

/**
 * An edit from the Theme page: drawn now, saved after a short pause. `reshape`: the page's
 * markup depends on it (a preset picked, another background) and is drawn again; edits from
 * its own inputs leave it alone, so a colour picker or slider in use stays open under the finger.
 */
export function editTheme(change: (draft: ThemeSettings) => void, { reshape = false } = {}): void {
  const draft = structuredClone(theme);
  change(draft);
  theme = draft;
  paint(theme);
  remember();
  if (reshape) redraw();
  dirty = true;
  status("Saving…");
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void save(), SAVE_DELAY_MS);
}

async function save(): Promise<void> {
  const sending = theme;
  try {
    const answer = await api.saveTheme(sending);
    backgrounds = answer.backgrounds;
    // edited again while this was on its way: the next save carries that
    if (theme !== sending) return;
    dirty = false;
    status("Saved to your account");
  } catch (err) {
    if (isNetworkError(err)) {
      // kept here, sent once the server answers again (flushTheme)
      status("Saved on this device — sent to your account once the server is back");
      return;
    }
    dirty = false;
    status("");
    toast(`The theme was not saved: ${(err as Error).message}`, "error");
  }
}

/** The server is reachable again: edits made without it go now. */
export function flushTheme(): void {
  if (!dirty) return;
  window.clearTimeout(saveTimer);
  void save();
}

/** Draw the picture into a canvas no bigger than MAX_EDGE_PX and take it as a JPEG. */
async function shrinkImage(file: File): Promise<Blob> {
  if (!file.type.startsWith("image/")) throw new Error("that file is not an image");
  let source: ImageBitmap | HTMLImageElement;
  try {
    // the photo's own orientation (EXIF) is applied
    source = await createImageBitmap(file);
  } catch {
    const url = URL.createObjectURL(file);
    try {
      source = await new Promise<HTMLImageElement>((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error("this browser cannot read that image"));
        img.src = url;
      });
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  const width = "naturalWidth" in source ? source.naturalWidth : source.width;
  const height = "naturalHeight" in source ? source.naturalHeight : source.height;
  const scale = Math.min(1, MAX_EDGE_PX / Math.max(width, height, 1));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  canvas.getContext("2d")?.drawImage(source, 0, 0, canvas.width, canvas.height);
  if ("close" in source) source.close();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.86));
  if (!blob) throw new Error("this browser could not prepare that image");
  return blob;
}

/** A picture chosen on the Theme page: scaled down here, uploaded, and shown at once. */
export async function uploadBackground(file: File): Promise<void> {
  uploading = true;
  redraw();
  try {
    const answer = await api.uploadBackground(await shrinkImage(file));
    backgrounds = answer.backgrounds;
    editTheme((draft) => (draft.background.id = answer.background.id), { reshape: true });
  } finally {
    uploading = false;
    redraw();
  }
}

export async function deleteBackground(id: string): Promise<void> {
  const answer = await api.deleteBackground(id);
  backgrounds = answer.backgrounds;
  if (theme.background.id === id) editTheme((draft) => (draft.background.id = null), { reshape: true });
  else redraw();
}
