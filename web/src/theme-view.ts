/**
 * The Theme page: presets, every colour of the scheme, and the account's background images
 * with how one of them shows. Everything changes the app at once (theme.ts paints it) and is
 * saved to the account a moment later.
 *
 * The page is drawn from state.themeRev — bumped when its markup has to change (a preset
 * picked, an image added). Its colour pickers and sliders change the theme without a redraw:
 * one would close a native colour picker under the finger. Their values and labels are kept
 * in step in place (syncInputs).
 */
import type { BackgroundFade, ThemeColors } from "../../server/src/types.ts";
import { toast, type AppState } from "./store.ts";
import { COLOR_FIELDS, DEFAULT_THEME, hardToRead, PRESETS, surfacesFrom } from "./theme-colors.ts";
import { backgroundUrl, currentTheme, deleteBackground, editTheme, isUploading, themeBackgrounds, uploadBackground } from "./theme.ts";
import { esc, icon } from "./ui.ts";

/** The three colours a scheme is made from: changing one remakes the shades between them. */
const MAIN_COLORS: (keyof ThemeColors)[] = ["bg", "text", "accent"];

const FADES: { value: BackgroundFade; label: string }[] = [
  { value: "bottom", label: "Fade towards the bottom" },
  { value: "vignette", label: "Fade at the edges" },
  { value: "even", label: "Even all over" },
];

function colorRow(key: keyof ThemeColors, scope: "main" | "all"): string {
  const field = COLOR_FIELDS.find((f) => f.key === key)!;
  const value = currentTheme().colors[key];
  const id = `theme-color-${scope}-${key}`;
  return `
    <label class="theme-color" for="${id}">
      <input type="color" id="${id}" data-key="${key}" value="${esc(value)}" />
      <span class="theme-color-text">
        <span class="theme-color-name">${esc(field.name)}</span>
        <span class="small muted">${esc(field.hint)} · <span class="theme-color-hex" data-hex="${key}">${esc(value)}</span></span>
      </span>
    </label>`;
}

export function renderThemeView(state: AppState): string {
  const theme = currentTheme();
  const { background } = theme;
  const images = themeBackgrounds();
  const uploading = isUploading();
  const full = images.length >= 12;
  return `
    <header class="view-head">
      <div>
        <h1>Theme</h1>
        <p class="muted">Colours and a background for your account — they follow you to every device.</p>
      </div>
      <div class="head-actions">
        <span id="theme-status" class="small muted" aria-live="polite"></span>
        <button class="btn" data-action="theme-reset">${icon("refresh")}<span>Reset to default</span></button>
      </div>
    </header>

    <section class="theme-section">
      <h2>Presets</h2>
      <div class="theme-presets">
        ${PRESETS.map(
          (preset) => `
          <button class="theme-preset${theme.preset === preset.id ? " active" : ""}" data-action="theme-preset" data-preset="${preset.id}"
                  style="--p-bg:${preset.colors.bg};--p-soft:${preset.colors.bgSoft};--p-raised:${preset.colors.bgRaised};--p-text:${preset.colors.text};--p-dim:${preset.colors.textDim};--p-accent:${preset.colors.accent}"
                  aria-pressed="${theme.preset === preset.id}">
            <span class="theme-swatch" aria-hidden="true">
              <span class="sw-side"></span>
              <span class="sw-body"><span class="sw-line"></span><span class="sw-line short"></span><span class="sw-chip"></span></span>
              <span class="sw-dot"></span>
            </span>
            <span class="theme-preset-name">${esc(preset.name)}</span>
          </button>`,
        ).join("")}
      </div>
    </section>

    <section class="theme-section">
      <h2>Colours</h2>
      <p class="small muted">Pick a background, a text colour and an accent — the shades between them follow.${theme.preset ? "" : " (Your own scheme.)"}</p>
      <div class="theme-colors">${MAIN_COLORS.map((key) => colorRow(key, "main")).join("")}</div>
      <p id="theme-contrast" class="small theme-contrast" role="status">${esc(contrastNote())}</p>
      <details class="theme-more">
        <summary>Every colour</summary>
        <div class="theme-colors">${COLOR_FIELDS.map(({ key }) => colorRow(key, "all")).join("")}</div>
      </details>
    </section>

    <section class="theme-section">
      <h2>Background image</h2>
      <p class="small muted">Shown faded behind the app. Pictures are scaled down before they are uploaded; your account keeps up to 12.</p>
      <div class="theme-backgrounds">
        <button class="theme-bg none${background.id ? "" : " active"}" data-action="theme-background" data-id="" aria-pressed="${!background.id}">None</button>
        ${images
          .map(
            (image) => `
          <div class="theme-bg-item">
            <button class="theme-bg${background.id === image.id ? " active" : ""}" data-action="theme-background" data-id="${esc(image.id)}"
                    style="background-image:url('${esc(backgroundUrl(image.id))}')" aria-pressed="${background.id === image.id}" aria-label="Use this background"></button>
            <button class="icon-btn tiny theme-bg-delete" data-action="theme-background-delete" data-id="${esc(image.id)}" title="Delete this image" aria-label="Delete this image">${icon("close")}</button>
          </div>`,
          )
          .join("")}
        ${
          !state.reachable
            ? `<div class="theme-bg add disabled" title="Adding an image needs the server">${icon("cloudOff")}<span>Offline</span></div>`
            : full
              ? ""
              : `<label class="theme-bg add${uploading ? " busy" : ""}">
                   <input type="file" id="theme-upload" accept="image/*" ${uploading ? "disabled" : ""} hidden />
                   ${icon("addImage")}<span>${uploading ? "Uploading…" : "Add an image"}</span>
                 </label>`
        }
      </div>
      <div class="theme-sliders${background.id ? "" : " off"}">
        <label class="theme-slider">
          <span class="theme-slider-head">Strength <span class="muted" id="theme-strength-value">${Math.round(background.strength * 100)}%</span></span>
          <input type="range" id="theme-strength" min="5" max="80" step="1" value="${Math.round(background.strength * 100)}" ${background.id ? "" : "disabled"} />
        </label>
        <label class="theme-slider">
          <span class="theme-slider-head">Blur <span class="muted" id="theme-blur-value">${background.blur} px</span></span>
          <input type="range" id="theme-blur" min="0" max="30" step="1" value="${background.blur}" ${background.id ? "" : "disabled"} />
        </label>
        <label class="theme-slider">
          <span class="theme-slider-head">Fade</span>
          <select id="theme-fade" class="select" ${background.id ? "" : "disabled"}>
            ${FADES.map((fade) => `<option value="${fade.value}"${background.fade === fade.value ? " selected" : ""}>${esc(fade.label)}</option>`).join("")}
          </select>
        </label>
      </div>
    </section>`;
}

/** The pickers and labels shown for each colour, after a change made elsewhere on the page. */
/** Which colours are hard to read on this background, or "". */
function contrastNote(): string {
  const hard = hardToRead(currentTheme().colors);
  if (hard.length === 0) return "";
  const names = hard.map(({ name, ratio }) => `${name} (${ratio.toFixed(1)} to 1)`).join(", ");
  return `Hard to read on this background: ${names}. 4.5 to 1 or more is comfortable.`;
}

function syncInputs(except?: HTMLInputElement): void {
  const { colors } = currentTheme();
  document.querySelectorAll<HTMLInputElement>('#view input[type="color"][data-key]').forEach((input) => {
    const value = colors[input.dataset.key as keyof ThemeColors];
    if (input !== except && value && input.value !== value) input.value = value;
  });
  document.querySelectorAll<HTMLElement>("#view [data-hex]").forEach((label) => {
    const value = colors[label.dataset.hex as keyof ThemeColors];
    if (value && label.textContent !== value) label.textContent = value;
  });
  const note = document.getElementById("theme-contrast");
  const text = contrastNote();
  if (note && note.textContent !== text) note.textContent = text;
  document.querySelectorAll(".theme-preset.active").forEach((button) => {
    button.classList.remove("active");
    button.setAttribute("aria-pressed", "false");
  });
}

/** Clicks: a preset, a background, deleting one, the reset. */
export async function handleThemeAction(action: string, target: HTMLElement): Promise<void> {
  switch (action) {
    case "theme-preset": {
      const preset = PRESETS.find((p) => p.id === target.dataset.preset);
      if (!preset) return;
      editTheme(
        (draft) => {
          draft.preset = preset.id;
          draft.colors = { ...preset.colors };
        },
        { reshape: true },
      );
      return;
    }
    case "theme-reset":
      editTheme((draft) => Object.assign(draft, structuredClone(DEFAULT_THEME)), { reshape: true });
      return;
    case "theme-background":
      editTheme((draft) => (draft.background.id = target.dataset.id || null), { reshape: true });
      return;
    case "theme-background-delete":
      if (!window.confirm("Delete this background image?")) return;
      await deleteBackground(target.dataset.id ?? "");
      return;
  }
}

/** A colour picker or a slider moving: the app follows as it moves. */
export function handleThemeInput(input: HTMLInputElement): void {
  if (input.type === "color") {
    const key = input.dataset.key as keyof ThemeColors;
    const value = input.value.toLowerCase();
    const main = input.id.startsWith("theme-color-main-");
    editTheme((draft) => {
      draft.preset = null;
      draft.colors[key] = value;
      // the background or the text from the three main pickers: the shades between follow
      if (main && (key === "bg" || key === "text")) Object.assign(draft.colors, surfacesFrom(draft.colors.bg, draft.colors.text));
    });
    syncInputs(input);
    return;
  }
  if (input.id === "theme-strength") {
    const percent = Number(input.value);
    editTheme((draft) => (draft.background.strength = percent / 100));
    const label = document.getElementById("theme-strength-value");
    if (label) label.textContent = `${percent}%`;
    return;
  }
  if (input.id === "theme-blur") {
    const px = Number(input.value);
    editTheme((draft) => (draft.background.blur = px));
    const label = document.getElementById("theme-blur-value");
    if (label) label.textContent = `${px} px`;
  }
}

/** The fade chosen, or a picture picked to upload. */
export function handleThemeChange(target: HTMLElement): void {
  if (target.id === "theme-fade") {
    editTheme((draft) => (draft.background.fade = (target as HTMLSelectElement).value as BackgroundFade));
    return;
  }
  if (target.id === "theme-upload") {
    const input = target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    void uploadBackground(file).catch((err: Error) => toast(`That image could not be added: ${err.message}`, "error"));
  }
}
