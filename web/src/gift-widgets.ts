/**
 * Song gifts: the composer's interactive pieces — the clip range picker (with its own
 * listen-to-the-range button) and the emoji picker. Each mounts into a host element, manages
 * its own listeners, and reports through callbacks (it never touches the store).
 *
 * The range picker reports a change when it is committed — a handle let go, a key pressed,
 * "Whole song" — not on every pixel of a drag; get() always has the live range. The composer
 * should keep the picker mounted across those changes (re-mounting would cut a drag and a
 * listen short).
 */
import type { GiftTheme } from "../../server/src/types.ts";
import { GIFT_THEMES, MAX_GIFT_EMOJIS, MIN_CLIP_MS } from "./gift-themes.ts";
import { playClip, stopClip } from "./gift-audio.ts";
import { esc, fmtDuration, icon } from "./ui.ts";

const EASE_OUT = "cubic-bezier(0.23, 1, 0.32, 1)";
/** Handles move in steps of this (ms): finer than anyone can hear, coarse enough to read. */
const STEP_MS = 100;
/** After the end handle moves, listening plays this much before the new end (ms). */
const TAIL_MS = 3000;
/** Keys that move a handle restart the listening this long after the last press (ms). */
const KEY_SETTLE_MS = 350;

function reducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

// ---------------------------------------------------------------- range picker

export interface RangePicker {
  /** current range; null start/end mean the song's start/end */
  get(): { startMs: number | null; endMs: number | null };
  destroy(): void;
}

export function mountRangePicker(
  host: HTMLElement,
  options: {
    trackId: number;
    durationMs: number;
    startMs: number | null;
    endMs: number | null;
    onChange(startMs: number | null, endMs: number | null): void;
  },
): RangePicker {
  const duration = Math.max(0, Math.round(options.durationMs));
  const root = document.createElement("div");
  root.className = "gift-range";

  if (duration < MIN_CLIP_MS * 2) {
    // nothing to choose from: a song of unknown length, or one barely longer than a clip
    root.innerHTML = `<p class="gift-range-none">${duration > 0 ? "This song is too short to pick a part of — it plays whole." : "This song's length isn't known yet, so it plays whole."}</p>`;
    host.appendChild(root);
    return { get: () => ({ startMs: null, endMs: null }), destroy: () => root.remove() };
  }

  const snap = (ms: number): number => Math.round(ms / STEP_MS) * STEP_MS;
  const clamp = (ms: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, ms));
  let start = clamp(snap(options.startMs ?? 0), 0, duration - MIN_CLIP_MS);
  let end = clamp(options.endMs === null ? duration : snap(options.endMs), start + MIN_CLIP_MS, duration);
  let listening = false;
  let keyTimer = 0;
  let destroyed = false;

  root.innerHTML = `
    <div class="gift-range-top">
      <span class="gift-range-len"></span>
      <button type="button" class="gift-range-whole">Whole song</button>
    </div>
    <div class="gift-range-track">
      <div class="gift-range-rail"></div>
      <div class="gift-range-sel"></div>
      <div class="gift-range-headwrap"><div class="gift-range-head"></div></div>
      <div class="gift-range-handle" data-h="start" role="slider" tabindex="0" aria-label="Clip start" aria-valuemin="0"><span class="gift-range-tip"></span></div>
      <div class="gift-range-handle" data-h="end" role="slider" tabindex="0" aria-label="Clip end"><span class="gift-range-tip"></span></div>
    </div>
    <div class="gift-range-scale"><span>0:00</span><span>${fmtDuration(duration)}</span></div>
    <button type="button" class="gift-range-listen">${icon("play")}<span>Listen to this part</span></button>`;
  host.appendChild(root);

  const track = root.querySelector(".gift-range-track") as HTMLElement;
  const startHandle = root.querySelector('[data-h="start"]') as HTMLElement;
  const endHandle = root.querySelector('[data-h="end"]') as HTMLElement;
  const len = root.querySelector(".gift-range-len") as HTMLElement;
  const whole = root.querySelector(".gift-range-whole") as HTMLButtonElement;
  const listen = root.querySelector(".gift-range-listen") as HTMLButtonElement;
  const headwrap = root.querySelector(".gift-range-headwrap") as HTMLElement;

  const value = (): { startMs: number | null; endMs: number | null } => ({
    startMs: start <= 0 ? null : start,
    endMs: end >= duration ? null : end,
  });

  function paint(): void {
    root.style.setProperty("--a", `${((start / duration) * 100).toFixed(3)}%`);
    root.style.setProperty("--b", `${((end / duration) * 100).toFixed(3)}%`);
    (startHandle.firstElementChild as HTMLElement).textContent = fmtDuration(start);
    (endHandle.firstElementChild as HTMLElement).textContent = fmtDuration(end);
    for (const [handle, ms, lo, hi] of [
      [startHandle, start, 0, end - MIN_CLIP_MS],
      [endHandle, end, start + MIN_CLIP_MS, duration],
    ] as const) {
      handle.setAttribute("aria-valuenow", String(ms));
      handle.setAttribute("aria-valuemin", String(lo));
      handle.setAttribute("aria-valuemax", String(hi));
      handle.setAttribute("aria-valuetext", fmtDuration(ms));
    }
    const full = start <= 0 && end >= duration;
    len.innerHTML = full ? `The whole song · <b>${fmtDuration(duration)}</b>` : `<b>${fmtDuration(end - start)}</b> from ${fmtDuration(start)} to ${fmtDuration(end)}`;
    whole.disabled = full;
  }

  function paintListen(status: "loading" | "playing" | "paused"): void {
    listening = status !== "paused";
    listen.classList.toggle("gift-on", listening);
    listen.classList.toggle("gift-loading", status === "loading");
    listen.innerHTML = listening ? `${icon("pause")}<span>Stop</span>` : `${icon("play")}<span>Listen to this part</span>`;
    root.classList.toggle("gift-range-listening", listening);
  }

  /** Play the range (or, after the end moved, the few seconds before the end). */
  function play(tail = false): void {
    const from = tail ? Math.max(start, end - TAIL_MS) : start;
    playClip(
      options.trackId,
      { startMs: from, endMs: end },
      {
        progress: (ms) => {
          if (!destroyed) headwrap.style.transform = `translateX(${((clamp(ms, 0, duration) / duration) * 100).toFixed(3)}%)`;
        },
        status: (status) => {
          if (!destroyed) paintListen(status);
        },
        ended: () => {
          if (!destroyed) paintListen("paused");
        },
      },
      { fade: false },
    );
    headwrap.style.transform = `translateX(${((from / duration) * 100).toFixed(3)}%)`;
  }

  function commit(moved: "start" | "end" | "both" | null): void {
    paint();
    const v = value();
    options.onChange(v.startMs, v.endMs);
    if (listening && moved) play(moved === "end");
  }

  // pointer: a handle drags itself; the selection between them drags both; elsewhere the nearer handle jumps there
  let drag: { id: number; what: "start" | "end" | "both"; grabMs: number; start0: number; end0: number } | null = null;

  const msAt = (clientX: number): number => {
    const rect = track.getBoundingClientRect();
    return clamp(((clientX - rect.left) / Math.max(1, rect.width)) * duration, 0, duration);
  };

  function onDown(event: PointerEvent): void {
    if (event.button !== 0) return;
    const at = msAt(event.clientX);
    const handle = (event.target as HTMLElement).closest<HTMLElement>(".gift-range-handle");
    let what: "start" | "end" | "both";
    if (handle) what = handle.dataset.h === "start" ? "start" : "end";
    else {
      const rect = track.getBoundingClientRect();
      const px = (ms: number): number => rect.left + (ms / duration) * rect.width;
      const nearStart = Math.abs(event.clientX - px(start));
      const nearEnd = Math.abs(event.clientX - px(end));
      if (at > start && at < end && Math.min(nearStart, nearEnd) > 16) what = "both";
      else what = nearStart <= nearEnd ? "start" : "end";
    }
    event.preventDefault();
    track.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, what, grabMs: at, start0: start, end0: end };
    root.classList.add("gift-range-dragging");
    (what === "end" ? endHandle : startHandle).focus({ preventScroll: true });
    if (what !== "both") onMove(event);
  }

  function onMove(event: PointerEvent): void {
    if (!drag || event.pointerId !== drag.id) return;
    const at = msAt(event.clientX);
    if (drag.what === "start") start = clamp(snap(at), 0, end - MIN_CLIP_MS);
    else if (drag.what === "end") end = clamp(snap(at), start + MIN_CLIP_MS, duration);
    else {
      const length = drag.end0 - drag.start0;
      start = clamp(snap(drag.start0 + at - drag.grabMs), 0, duration - length);
      end = start + length;
    }
    paint();
  }

  function onUp(event: PointerEvent): void {
    if (!drag || event.pointerId !== drag.id) return;
    const what = drag.what;
    const changed = start !== drag.start0 || end !== drag.end0;
    drag = null;
    root.classList.remove("gift-range-dragging");
    if (changed) commit(what);
  }

  function onKey(event: KeyboardEvent): void {
    const handle = (event.target as HTMLElement).closest<HTMLElement>(".gift-range-handle");
    if (!handle) return;
    const which = handle.dataset.h === "start" ? "start" : "end";
    const step = event.shiftKey ? 5000 : 1000;
    const current = which === "start" ? start : end;
    let next: number;
    switch (event.key) {
      case "ArrowLeft":
      case "ArrowDown":
        next = current - step;
        break;
      case "ArrowRight":
      case "ArrowUp":
        next = current + step;
        break;
      case "PageDown":
        next = current - 10_000;
        break;
      case "PageUp":
        next = current + 10_000;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = duration;
        break;
      default:
        return;
    }
    event.preventDefault();
    // the app's own shortcuts (arrows seek the player) must not see it
    event.stopPropagation();
    if (which === "start") start = clamp(snap(next), 0, end - MIN_CLIP_MS);
    else end = clamp(snap(next), start + MIN_CLIP_MS, duration);
    paint();
    const v = value();
    options.onChange(v.startMs, v.endMs);
    window.clearTimeout(keyTimer);
    if (listening) keyTimer = window.setTimeout(() => !destroyed && listening && play(which === "end"), KEY_SETTLE_MS);
  }

  track.addEventListener("pointerdown", onDown);
  track.addEventListener("pointermove", onMove);
  track.addEventListener("pointerup", onUp);
  track.addEventListener("pointercancel", onUp);
  root.addEventListener("keydown", onKey);
  whole.addEventListener("click", () => {
    start = 0;
    end = duration;
    commit("both");
  });
  listen.addEventListener("click", () => {
    if (listening) stopClip();
    else play();
  });
  paint();

  return {
    get: value,
    destroy(): void {
      if (destroyed) return;
      if (listening) stopClip();
      destroyed = true;
      window.clearTimeout(keyTimer);
      root.remove();
    },
  };
}

// ---------------------------------------------------------------- emoji picker

export interface EmojiPicker {
  /** follow a theme change (its suggestions; the selection is kept) */
  setTheme(theme: GiftTheme): void;
  get(): string[];
  destroy(): void;
}

const PICTOGRAPHIC = /\p{Extended_Pictographic}/u;
/** The server's limit for one emoji, in UTF-16 units (a family ZWJ sequence fits). */
const MAX_EMOJI_UNITS = 16;

/** The emoji in what was typed or pasted, one per grapheme (a flag, a ZWJ family stay whole). */
function emojiIn(text: string): string[] {
  const graphemes =
    typeof Intl !== "undefined" && "Segmenter" in Intl
      ? Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text), (s) => s.segment)
      : Array.from(text);
  return graphemes.map((g) => g.trim()).filter((g) => g.length > 0 && g.length <= MAX_EMOJI_UNITS && PICTOGRAPHIC.test(g));
}

export function mountEmojiPicker(host: HTMLElement, options: { theme: GiftTheme; selected: string[]; onChange(emojis: string[]): void }): EmojiPicker {
  let theme = options.theme;
  let selected = options.selected.filter((e) => PICTOGRAPHIC.test(e)).slice(0, MAX_GIFT_EMOJIS);
  let justAdded: string | null = null;
  let msgTimer = 0;

  const root = document.createElement("div");
  root.className = "gift-emoji";
  root.innerHTML = `
    <div class="gift-emoji-chosen" aria-live="polite"></div>
    <div class="gift-emoji-grid" role="group" aria-label="Suggested emoji"></div>
    <div class="gift-emoji-paste">
      <input type="text" class="gift-emoji-input" placeholder="Or paste any emoji" aria-label="Add any emoji" autocomplete="off" spellcheck="false" maxlength="48">
      <button type="button" class="gift-emoji-add">Add</button>
    </div>
    <div class="gift-emoji-msg" role="status"></div>`;
  host.appendChild(root);

  const chosen = root.querySelector(".gift-emoji-chosen") as HTMLElement;
  const grid = root.querySelector(".gift-emoji-grid") as HTMLElement;
  const input = root.querySelector(".gift-emoji-input") as HTMLInputElement;
  const msg = root.querySelector(".gift-emoji-msg") as HTMLElement;

  function say(text: string, error = false): void {
    msg.textContent = text;
    msg.classList.toggle("gift-error", error);
    window.clearTimeout(msgTimer);
    if (text) msgTimer = window.setTimeout(() => say(""), 3200);
  }

  function shake(el: HTMLElement): void {
    if (reducedMotion()) return;
    el.animate(
      [{ transform: "none" }, { transform: "translateX(-5px)" }, { transform: "translateX(5px)" }, { transform: "translateX(-3px)" }, { transform: "none" }],
      { duration: 320, easing: "ease-in-out" },
    );
  }

  function paintChosen(): void {
    const chips = selected.map(
      (emoji) =>
        `<button type="button" class="gift-emoji-chip" data-emoji="${esc(emoji)}" aria-label="Remove ${esc(emoji)}"><span>${esc(emoji)}</span><i aria-hidden="true">×</i></button>`,
    );
    const slots = Array.from({ length: MAX_GIFT_EMOJIS - selected.length }, () => `<span class="gift-emoji-slot" aria-hidden="true"></span>`);
    chosen.innerHTML = `${chips.join("")}${slots.join("")}<span class="gift-emoji-count">${selected.length === 0 ? "Pick up to 3" : `${selected.length}/${MAX_GIFT_EMOJIS}`}</span>`;
    if (justAdded && !reducedMotion()) {
      const chip = chosen.querySelector<HTMLElement>(`.gift-emoji-chip[data-emoji="${CSS.escape(justAdded)}"]`);
      chip?.animate(
        [
          { transform: "scale(0.6)", opacity: 0 },
          { transform: "scale(1.12)", opacity: 1, offset: 0.6 },
          { transform: "scale(1)", opacity: 1 },
        ],
        { duration: 300, easing: EASE_OUT },
      );
    }
    justAdded = null;
  }

  function paintGrid(): void {
    const full = selected.length >= MAX_GIFT_EMOJIS;
    grid.innerHTML = GIFT_THEMES[theme].suggestions
      .map((emoji) => {
        const on = selected.includes(emoji);
        return `<button type="button" class="gift-emoji-opt${on ? " gift-on" : full ? " gift-dim" : ""}" data-emoji="${esc(emoji)}" aria-pressed="${on}" aria-label="${esc(emoji)}">${esc(emoji)}</button>`;
      })
      .join("");
  }

  function paint(): void {
    paintChosen();
    paintGrid();
  }

  function changed(): void {
    paint();
    options.onChange([...selected]);
  }

  /** Add one; false (and a word why) when it cannot go in. */
  function add(emoji: string): boolean {
    if (selected.includes(emoji)) return true;
    if (selected.length >= MAX_GIFT_EMOJIS) {
      say(`Up to ${MAX_GIFT_EMOJIS} — tap one above to take it out`, true);
      shake(chosen);
      return false;
    }
    selected = [...selected, emoji];
    justAdded = emoji;
    return true;
  }

  function addTyped(): void {
    const found = emojiIn(input.value);
    if (input.value.trim() === "") return;
    if (found.length === 0) {
      say("That doesn't look like an emoji", true);
      shake(input);
      return;
    }
    let any = false;
    for (const emoji of found) {
      if (!add(emoji)) break;
      any = true;
    }
    input.value = "";
    if (any) {
      say("");
      changed();
    }
  }

  root.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const chip = target.closest<HTMLElement>(".gift-emoji-chip");
    if (chip) {
      selected = selected.filter((e) => e !== chip.dataset.emoji);
      say("");
      changed();
      return;
    }
    const opt = target.closest<HTMLElement>(".gift-emoji-opt");
    if (opt) {
      const emoji = opt.dataset.emoji ?? "";
      if (selected.includes(emoji)) selected = selected.filter((e) => e !== emoji);
      else if (!add(emoji)) return;
      changed();
      return;
    }
    if (target.closest(".gift-emoji-add")) addTyped();
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      addTyped();
    }
  });
  // a paste (or the OS emoji keyboard) goes straight in, no Add needed
  input.addEventListener("input", (event) => {
    const kind = (event as InputEvent).inputType ?? "";
    if ((kind === "insertFromPaste" || kind === "insertText" || kind === "insertReplacementText") && emojiIn(input.value).length > 0) addTyped();
  });
  paint();

  return {
    setTheme(next: GiftTheme): void {
      if (next === theme) return;
      theme = next;
      paintGrid();
    },
    get: () => [...selected],
    destroy(): void {
      window.clearTimeout(msgTimer);
      root.remove();
    },
  };
}

// ---------------------------------------------------------------- theme swatch

/** Where each swatch particle starts and how it moves (as CSS variables, read by the keyframes). */
function swatchParticles(theme: GiftTheme, emojis: string[]): string {
  const list = emojis.length > 0 ? emojis : GIFT_THEMES[theme].defaultEmojis;
  const at = (i: number): string => esc(list[i % list.length] as string);
  if (theme === "love") {
    const xs = [16, 34, 52, 70, 86, 44];
    return xs
      .map((x, i) => {
        const heart = i % 2 === 1;
        return `<span class="gift-sw-p${heart ? " gift-sw-heart" : ""}" style="--x:${x}%;--d:${(-i * 0.62).toFixed(2)}s;--s:${heart ? 0.8 : 1}">${heart ? "\u2665\uFE0E" : at(i)}</span>`;
      })
      .join("");
  }
  if (theme === "friends") {
    const n = 8;
    return Array.from({ length: n }, (_, i) => {
      const angle = (-90 + (i - (n - 1) / 2) * 24) * (Math.PI / 180);
      // near and far in turn, so the burst reads as a spray rather than a ring
      const reach = i % 2 === 0 ? 1 : 0.6;
      const dx = Math.cos(angle) * 50 * reach;
      const dy = Math.sin(angle) * 36 * reach;
      return `<span class="gift-sw-p" style="--dx:${dx.toFixed(0)}px;--dy:${dy.toFixed(0)}px;--r:${(i % 2 ? 1 : -1) * (40 + i * 12)}deg;--d:${(i * 0.07).toFixed(2)}s">${at(i)}</span>`;
    }).join("");
  }
  return `<span class="gift-sw-sun"></span><span class="gift-sw-ring">${Array.from(
    { length: 4 },
    (_, i) => `<span class="gift-sw-orbiter" style="--i:${i}"><span class="gift-sw-p">${at(i)}</span></span>`,
  ).join("")}</span>`;
}

/**
 * A small looping animation of a theme for its card in the composer (emoji drifting the way
 * the full reveal will). Returns a stop function.
 *
 * Pure CSS animations (cheap, off the main thread), filling the host — which gives it its size
 * (at least 72px tall). They pause while the swatch is off screen or the page is hidden.
 */
export function mountThemeSwatch(host: HTMLElement, theme: GiftTheme, emojis: string[]): () => void {
  const info = GIFT_THEMES[theme];
  const el = document.createElement("div");
  el.className = `gift-swatch gift-swatch-${theme}`;
  el.setAttribute("aria-hidden", "true");
  el.style.setProperty("--gift-from", info.gradient[0]);
  el.style.setProperty("--gift-to", info.gradient[1]);
  el.style.setProperty("--gift-accent", info.accent);
  el.innerHTML = swatchParticles(theme, emojis);
  host.appendChild(el);

  let visible = true;
  const sync = (): void => {
    el.classList.toggle("gift-swatch-paused", !visible || document.hidden);
  };
  const observer =
    typeof IntersectionObserver === "undefined"
      ? null
      : new IntersectionObserver((entries) => {
          for (const entry of entries) visible = entry.isIntersecting;
          sync();
        });
  observer?.observe(el);
  document.addEventListener("visibilitychange", sync);
  sync();

  return () => {
    observer?.disconnect();
    document.removeEventListener("visibilitychange", sync);
    el.remove();
  };
}
