/**
 * Song gifts: the full-screen opening experience. Used to open a gift sent to me, to replay
 * one, and by the composer's Preview (the sender sees exactly what the recipient will).
 * Self-contained: it builds its own overlay on document.body and removes it on close.
 *
 * Three stages. Sealed: a card in the theme's colours with the cover blurred past recognising,
 * who it is from, their emoji, and one big Open button — the tap that opens it is also what
 * lets a phone start the audio. Opening: about two seconds of the theme's own animation while
 * the clip fades in (love: the envelope's seal pops, the flap folds back and hearts float up
 * as the letter rises out of it; friends: the ribbons fly off, the sender's emoji burst out as
 * confetti and the card flips over; family: a sun rises behind it and the emoji drift into a
 * slow orbit while the cover comes out of the blur). Revealed: the song, the note, the clip's
 * progress, and a row of reactions.
 *
 * The sender's emoji are the particles; with none, the theme's defaults are. Everything moves
 * with the Web Animations API on transform, opacity and (for the cover's blur) filter, so the
 * whole timeline is cancelled in one go on close. Reduced motion keeps the stages and the
 * cross-fades between them, and drops the flying and the flipping.
 *
 * One overlay at a time: opening another closes the first. Esc and the close button close it
 * (Esc is caught before main.ts's own handler, so a composer under a preview stays open); the
 * phone's back button is mobile.ts's to route here, through closeGiftReveal().
 */
import type { GiftTheme, PersonRef } from "../../server/src/types.ts";
import { coverUrl, type Track } from "./api.ts";
import { coverArt } from "./covers.ts";
import { esc, fmtDuration, icon } from "./ui.ts";
import { GIFT_REACTIONS, GIFT_THEMES } from "./gift-themes.ts";
import { clipActive, playClip, stopClip, toggleClip } from "./gift-audio.ts";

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

/** The strong ease-out for things arriving, and the ease-in-out for things moving on screen. */
const EASE_OUT = "cubic-bezier(0.23, 1, 0.32, 1)";
const EASE_IN_OUT = "cubic-bezier(0.77, 0, 0.175, 1)";
/** The first half of a flip speeds up into the edge-on moment (easeInCubic). */
const EASE_IN_FLIP = "cubic-bezier(0.32, 0, 0.67, 0)";
/**
 * The plain heart mixed in with the love theme's emoji (hearts float up whatever was picked),
 * forced to its text form so it takes a colour instead of turning into the red emoji.
 */
const TEXT_HEART = "♥︎";
const LOVE_HEART_COLOURS = ["#ffc2d4", "#ff8fb1", "#ff5c8d", "#ffffff"];

let active: { close(): void } | null = null;

/** Fired on window when a reveal opens or closes (mobile.ts keeps the back button's history in step). */
export const GIFT_REVEAL_EVENT = "mousa:gift-reveal";

/** Whether a reveal is on screen (mobile.ts: the back button closes it first). */
export function giftRevealOpen(): boolean {
  return active !== null;
}

/** Close the reveal on screen, if any; whether there was one. */
export function closeGiftReveal(): boolean {
  if (!active) return false;
  active.close();
  return true;
}

function avatar(person: PersonRef, cls: string): string {
  if (person.image) return `<img class="${cls}" src="${esc(person.image)}" alt="" referrerpolicy="no-referrer">`;
  const letter = (Array.from(person.name.trim())[0] ?? "?").toUpperCase();
  return `<span class="${cls} gift-avatar-letter" aria-hidden="true">${esc(letter)}</span>`;
}

function rand(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

function pick<T>(list: readonly T[], i: number): T {
  return list[i % list.length] as T;
}

function center(rect: DOMRect): { x: number; y: number } {
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

/** The theme's decorations over the sealed cover: an envelope, a ribboned box, a dawn. */
function wrapDecor(theme: GiftTheme): string {
  if (theme === "love") {
    return `<div class="gift-env-pocket"></div><div class="gift-env-flap"><div class="gift-env-flap-face"></div></div><div class="gift-env-seal">${TEXT_HEART}</div>`;
  }
  if (theme === "friends") {
    return `<div class="gift-box-ribbon gift-box-ribbon-v"></div><div class="gift-box-ribbon gift-box-ribbon-h"></div><div class="gift-box-bow">🎀</div>`;
  }
  return `<div class="gift-dawn"></div><div class="gift-dawn-sun"></div>`;
}

/** Open the overlay; returns a function that closes it. */
export function openGiftReveal(options: RevealOptions): () => void {
  active?.close();
  const { gift, mode } = options;
  const theme = GIFT_THEMES[gift.theme];
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const startSealed = options.sealed ?? mode !== "replay";
  const particles = gift.emojis.length > 0 ? gift.emojis : theme.defaultEmojis;
  const reactable = mode === "preview" || !!options.onReact;
  const cover = coverUrl(gift.track);
  const rangeStart = gift.startMs ?? 0;
  const rangeEnd = gift.endMs ?? (gift.track.durationMs > 0 ? gift.track.durationMs : null);
  const trimmed = gift.startMs !== null || gift.endMs !== null;
  let reaction = gift.reaction ?? null;
  let opened = false;
  let closed = false;
  let audioStarted = false;
  let fullPlayed = false;
  let lastRatio = 0;
  const timers = new Set<number>();
  const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const root = document.createElement("div");
  root.className = `gift-reveal gift-theme-${gift.theme} gift-mode-${mode}${reduced ? " gift-reduced" : ""}`;
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-label", `A song from ${gift.from.name}`);
  root.style.setProperty("--gift-from", theme.gradient[0]);
  root.style.setProperty("--gift-to", theme.gradient[1]);
  root.style.setProperty("--gift-accent", theme.accent);

  const emojiRow = particles.map((emoji) => `<span>${esc(emoji)}</span>`).join("");
  const reactRow = GIFT_REACTIONS.map(
    (emoji) =>
      `<button type="button" class="gift-react-btn" data-gift="react" data-emoji="${esc(emoji)}" aria-pressed="false" aria-label="React ${esc(emoji)}"><span>${esc(emoji)}</span></button>`,
  ).join("");

  root.innerHTML = `
    <div class="gift-scene" aria-hidden="true">
      ${cover ? `<img class="gift-ambient" src="${esc(cover)}" alt="">` : ""}
      <div class="gift-glow"></div>
      ${gift.theme === "family" ? `<div class="gift-sun"><div class="gift-sun-rays"></div><div class="gift-sun-core"></div></div>` : ""}
    </div>
    ${
      mode === "preview"
        ? `<div class="gift-preview-ribbon"><span>Preview — this is what <b>${esc(gift.to.name)}</b> will see</span><button type="button" class="gift-preview-back" data-gift="close">Back to editing</button></div>`
        : `<button type="button" class="gift-close" data-gift="close" aria-label="Close">${icon("close")}</button>`
    }
    <div class="gift-stage">
      <section class="gift-sealed"${startSealed ? "" : " hidden"}>
        <div class="gift-sealed-card">
          <div class="gift-from">
            ${avatar(gift.from, "gift-avatar")}
            <div class="gift-from-text">
              <span class="gift-from-label">A song from</span>
              <span class="gift-from-name">${esc(gift.from.name)}</span>
            </div>
          </div>
          <div class="gift-wrap">
            <div class="gift-wrap-cover">${coverArt(cover, gift.track.title, "gift-wrap-img")}</div>
            ${wrapDecor(gift.theme)}
          </div>
          <div class="gift-sealed-emoji" aria-label="${esc(particles.join(" "))}">${emojiRow}</div>
          ${gift.note.trim() ? `<div class="gift-sealed-hint">There's a note inside</div>` : `<div class="gift-sealed-hint">${esc(theme.label)}</div>`}
          <button type="button" class="gift-open-btn" data-gift="open">Open</button>
        </div>
      </section>
      <section class="gift-opened" hidden>
        <div class="gift-art">${coverArt(cover, gift.track.title, "gift-art-img")}</div>
        <div class="gift-details">
          <div class="gift-from-line" data-gift-in>
            ${avatar(gift.from, "gift-avatar gift-avatar-sm")}
            <span>From <b>${esc(gift.from.name)}</b></span>
            <span class="gift-from-emoji">${emojiRow}</span>
          </div>
          <h2 class="gift-title" data-gift-in>${esc(gift.track.title)}</h2>
          <div class="gift-artist" data-gift-in>${esc(gift.track.artist)}</div>
          ${gift.note.trim() ? `<p class="gift-note" data-gift-in>${esc(gift.note.trim())}</p>` : ""}
          <div class="gift-player" data-gift-in>
            <div class="gift-bar"><div class="gift-bar-fill"></div></div>
            <div class="gift-times">
              <span class="gift-time-now">${fmtDuration(rangeStart)}</span>
              ${trimmed && rangeEnd !== null ? `<span class="gift-clip-badge">Clip ${fmtDuration(rangeStart)} – ${fmtDuration(rangeEnd)}</span>` : ""}
              <span class="gift-time-end">${rangeEnd !== null ? fmtDuration(rangeEnd) : "–:––"}</span>
            </div>
            <div class="gift-ctrls">
              <button type="button" class="gift-ctrl" data-gift="replay" aria-label="From the start">${icon("refresh")}</button>
              <button type="button" class="gift-ctrl gift-ctrl-main" data-gift="toggle" aria-label="Play">${icon("play")}</button>
              <span class="gift-ctrl-gap"></span>
            </div>
            ${options.onPlayFull ? `<button type="button" class="gift-full" data-gift="full">${icon("musicNote")}<span>Play the whole song</span></button>` : ""}
          </div>
          ${
            reactable
              ? `<div class="gift-react" data-gift-in>
                  <div class="gift-react-label">${mode === "preview" ? `${esc(gift.to.name)} can react with` : "Send a reaction"}</div>
                  <div class="gift-react-row" role="group" aria-label="Reactions">${reactRow}</div>
                </div>`
              : ""
          }
        </div>
      </section>
    </div>
    <div class="gift-fx" aria-hidden="true"></div>`;
  document.body.appendChild(root);

  const $ = <T extends HTMLElement>(selector: string): T => root.querySelector(selector) as T;
  const sealed = $<HTMLElement>(".gift-sealed");
  const sealedCard = $<HTMLElement>(".gift-sealed-card");
  const openedEl = $<HTMLElement>(".gift-opened");
  const art = $<HTMLElement>(".gift-art");
  const fx = $<HTMLElement>(".gift-fx");
  const fill = $<HTMLElement>(".gift-bar-fill");
  const timeNow = $<HTMLElement>(".gift-time-now");
  const toggleBtn = $<HTMLButtonElement>('[data-gift="toggle"]');
  const ambient = root.querySelector<HTMLElement>(".gift-ambient");

  function later(fn: () => void, ms: number): void {
    const id = window.setTimeout(() => {
      timers.delete(id);
      if (!closed) fn();
    }, ms);
    timers.add(id);
  }

  // ------------------------------------------------------------ audio

  function paintStatus(status: "loading" | "playing" | "paused"): void {
    toggleBtn.innerHTML = icon(status === "paused" ? "play" : "pause");
    toggleBtn.setAttribute("aria-label", status === "paused" ? "Play" : "Pause");
    toggleBtn.classList.toggle("gift-loading", status === "loading");
    root.classList.toggle("gift-playing", status === "playing");
  }

  function paintProgress(positionMs: number): void {
    timeNow.textContent = fmtDuration(Math.max(0, positionMs));
    if (rangeEnd === null || rangeEnd <= rangeStart) return;
    const ratio = Math.max(0, Math.min(1, (positionMs - rangeStart) / (rangeEnd - rangeStart)));
    // the ticker's steps glide (the transition is as long as a tick); a jump back does not
    fill.classList.toggle("gift-bar-jump", ratio < lastRatio);
    fill.style.transform = `scaleX(${ratio.toFixed(4)})`;
    lastRatio = ratio;
  }

  function startAudio(fade: boolean): void {
    audioStarted = true;
    paintProgress(rangeStart);
    playClip(
      gift.track.id,
      { startMs: gift.startMs, endMs: gift.endMs },
      {
        progress: (ms) => {
          if (!closed) paintProgress(ms);
        },
        status: (status) => {
          if (!closed) paintStatus(status);
        },
        ended: () => {
          if (!closed) paintStatus("paused");
        },
      },
      { fade },
    );
  }

  // ------------------------------------------------------------ particles

  /** A particle at a viewport point, animated and then removed. */
  function particle(text: string, x: number, y: number, keyframes: Keyframe[], timing: KeyframeAnimationOptions, cls = ""): HTMLElement {
    const el = document.createElement("span");
    el.className = `gift-p${cls ? ` ${cls}` : ""}`;
    el.textContent = text;
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    fx.appendChild(el);
    const anim = el.animate(keyframes, { fill: "both", easing: "linear", ...timing });
    anim.onfinish = () => el.remove();
    anim.oncancel = () => el.remove();
    return el;
  }

  /** Love: hearts and the emoji rise softly from `from`, swaying as they go. */
  function floatUp(from: DOMRect, count: number, spreadDelay: number): void {
    const vh = window.innerHeight;
    for (let i = 0; i < count; i++) {
      const isHeart = gift.theme === "love" && i % 3 === 2;
      const text = isHeart ? TEXT_HEART : pick(particles, i);
      const x0 = (Math.random() - 0.5) * from.width * 0.8;
      const rise = vh * rand(0.4, 0.75);
      const sway = rand(14, 42) * (Math.random() < 0.5 ? -1 : 1);
      const phase = rand(0, Math.PI * 2);
      const size = isHeart ? rand(16, 30) : rand(22, 38);
      const frames: Keyframe[] = [];
      for (let s = 0; s <= 10; s++) {
        const t = s / 10;
        const y = -rise * (1 - (1 - t) * (1 - t));
        const x = x0 + sway * Math.sin(phase + t * Math.PI * 1.6);
        const scale = 0.55 + 0.5 * Math.min(1, t * 4);
        const opacity = t < 0.12 ? t / 0.12 : t > 0.7 ? (1 - t) / 0.3 : 1;
        const rot = Math.sin(phase + t * 5) * 14;
        frames.push({ transform: `translate(-50%, -50%) translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) rotate(${rot.toFixed(1)}deg) scale(${scale.toFixed(3)})`, opacity });
      }
      const el = particle(text, center(from).x, from.top + from.height * 0.45, frames, { duration: rand(2600, 3800), delay: rand(0, spreadDelay) }, isHeart ? "gift-heart" : "");
      el.style.fontSize = `${size.toFixed(0)}px`;
      if (isHeart) el.style.color = pick(LOVE_HEART_COLOURS, i);
    }
  }

  /** Friends: the emoji (and paper bits in the theme's colours) burst out and fall. */
  function burst(at: { x: number; y: number }, count: number): void {
    const unit = Math.min(window.innerWidth, window.innerHeight);
    const gravity = unit * 1.5;
    const papers = [theme.gradient[0], theme.gradient[1], theme.accent, "#ff6fa8", "#ffffff"];
    for (let i = 0; i < count; i++) {
      const paper = i % 2 === 1;
      const angle = ((-90 + rand(-78, 78)) * Math.PI) / 180;
      const speed = unit * rand(0.75, 1.35);
      const vx = Math.cos(angle) * speed;
      const vy = Math.sin(angle) * speed;
      const duration = rand(2.2, 3);
      const spin = rand(180, 620) * (Math.random() < 0.5 ? -1 : 1);
      const frames: Keyframe[] = [];
      for (let s = 0; s <= 14; s++) {
        const p = s / 14;
        const t = p * duration;
        const x = vx * t * (1 - 0.4 * p);
        const y = vy * t + 0.5 * gravity * t * t;
        const scale = p < 0.06 ? 0.4 + (p / 0.06) * 0.6 : 1;
        const flutter = paper ? Math.cos(t * 9 + i).toFixed(2) : "1";
        const opacity = p < 0.04 ? p / 0.04 : p > 0.78 ? (1 - p) / 0.22 : 1;
        frames.push({
          transform: `translate(-50%, -50%) translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) rotate(${(spin * t).toFixed(0)}deg) scale(${scale.toFixed(2)}, ${(scale * Number(flutter)).toFixed(2)})`,
          opacity,
        });
      }
      const el = particle(paper ? "" : pick(particles, i >> 1), at.x, at.y, frames, { duration: duration * 1000, delay: rand(0, 90) }, paper ? "gift-paper" : "");
      if (paper) el.style.background = pick(papers, i);
      else el.style.fontSize = `${rand(24, 40).toFixed(0)}px`;
    }
  }

  /** Family: the emoji drift into a slow orbit around the cover, then fade away. */
  function orbit(around: DOMRect, delay: number, stayMs: number): void {
    const ring = document.createElement("div");
    ring.className = "gift-orbit";
    const c = center(around);
    ring.style.left = `${c.x}px`;
    ring.style.top = `${c.y}px`;
    fx.appendChild(ring);
    const rx = around.width * 0.66;
    const ry = around.height * 0.56;
    const slots = Math.max(6, particles.length * 2);
    for (let i = 0; i < slots; i++) {
      const el = document.createElement("span");
      el.className = "gift-p gift-orbiter";
      el.textContent = pick(particles, i);
      ring.appendChild(el);
      const start = (i / slots) * Math.PI * 2;
      const frames: Keyframe[] = [];
      for (let s = 0; s <= 24; s++) {
        const theta = start + (s / 24) * Math.PI * 2;
        // nearer (lower on the ellipse) is bigger and brighter: a tilted ring, not a flat one
        const depth = (Math.sin(theta) + 1) / 2;
        frames.push({
          transform: `translate(-50%, -50%) translate(${(rx * Math.cos(theta)).toFixed(1)}px, ${(ry * Math.sin(theta)).toFixed(1)}px) scale(${(0.7 + 0.5 * depth).toFixed(3)})`,
          opacity: 0.55 + 0.45 * depth,
        });
      }
      el.animate(frames, { duration: 16000, iterations: Infinity, easing: "linear" });
    }
    ring.animate(
      [
        { transform: "scale(0.6) rotate(-20deg)", opacity: 0 },
        { transform: "scale(1) rotate(0deg)", opacity: 1 },
      ],
      { duration: 1600, delay, easing: EASE_OUT, fill: "both" },
    );
    later(() => {
      const out = ring.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 1800, easing: EASE_OUT, fill: "forwards" });
      out.onfinish = () => ring.remove();
    }, delay + stayMs);
  }

  /** Family: warm motes rising slowly in the sun's light. */
  function motes(count: number): void {
    const w = window.innerWidth;
    const h = window.innerHeight;
    for (let i = 0; i < count; i++) {
      const rise = h * rand(0.25, 0.55);
      const drift = rand(-40, 40);
      const el = particle(
        "",
        w * rand(0.15, 0.85),
        h * rand(0.75, 1),
        [
          { transform: "translate(-50%, -50%) translate(0, 0) scale(0.6)", opacity: 0 },
          { transform: `translate(-50%, -50%) translate(${drift * 0.4}px, ${-rise * 0.35}px) scale(1)`, opacity: 0.85, offset: 0.35 },
          { transform: `translate(-50%, -50%) translate(${drift}px, ${-rise}px) scale(0.8)`, opacity: 0 },
        ],
        { duration: rand(4200, 7000), delay: rand(0, 1800) },
        "gift-mote",
      );
      el.style.setProperty("--mote", `${rand(4, 9).toFixed(1)}px`);
    }
  }

  /** A soft flash of the theme's light behind a point: the moment of opening. */
  function flash(at: { x: number; y: number }, size: number): void {
    const el = particle(
      "",
      at.x,
      at.y,
      [
        { transform: "translate(-50%, -50%) scale(0.5)", opacity: 0.85 },
        { transform: "translate(-50%, -50%) scale(1.6)", opacity: 0 },
      ],
      { duration: 900, easing: EASE_OUT },
      "gift-flash",
    );
    el.style.width = el.style.height = `${size}px`;
  }

  /** A little extra of the theme, for a replay. */
  function sprinkle(): void {
    if (reduced) return;
    const rect = art.getBoundingClientRect();
    if (gift.theme === "love") floatUp(rect, 8, 500);
    else if (gift.theme === "friends") burst(center(rect), 14);
    else floatUp(rect, 6, 600);
  }

  // ------------------------------------------------------------ stages

  /** The revealed details arrive one after another. */
  function staggerIn(delay: number): void {
    const items = Array.from(root.querySelectorAll<HTMLElement>("[data-gift-in]"));
    items.forEach((item, i) => {
      item.animate(
        reduced
          ? [{ opacity: 0 }, { opacity: 1 }]
          : [
              { transform: "translateY(14px)", opacity: 0 },
              { transform: "none", opacity: 1 },
            ],
        { duration: reduced ? 300 : 520, delay: delay + i * 70, easing: EASE_OUT, fill: "both" },
      );
    });
  }

  function showAmbient(delay: number): void {
    ambient?.animate([{ opacity: 0 }, { opacity: 0.32 }], { duration: 1600, delay, easing: EASE_OUT, fill: "both" });
  }

  /** Swap the sealed card for the revealed layout; returns where the cover now sits. */
  function showOpened(): DOMRect {
    // the details' staggerIn (fill: both) is always set up in the same task: no frame shows them early
    openedEl.hidden = false;
    return art.getBoundingClientRect();
  }

  function hideSealed(): void {
    sealed.hidden = true;
  }

  /** The blurred cover on the card becomes the sharp one in the revealed layout (FLIP). */
  function flyCover(from: DOMRect, to: DOMRect, duration: number, blurFrom: number): void {
    const a = center(from);
    const b = center(to);
    const scale = to.width > 0 ? from.width / to.width : 1;
    art.animate(
      [
        { transform: `translate(${(a.x - b.x).toFixed(1)}px, ${(a.y - b.y).toFixed(1)}px) scale(${scale.toFixed(3)})`, filter: `blur(${blurFrom}px) saturate(1.3)`, opacity: 0 },
        { opacity: 1, offset: 0.15 },
        { transform: "none", filter: "blur(0px) saturate(1)", opacity: 1 },
      ],
      { duration, easing: EASE_OUT, fill: "both" },
    );
  }

  function openLove(): void {
    const wrap = $<HTMLElement>(".gift-wrap");
    const from = wrap.getBoundingClientRect();
    $<HTMLElement>(".gift-env-seal").animate(
      [
        { transform: "translate(-50%, -50%) scale(1)", opacity: 1 },
        { transform: "translate(-50%, -50%) scale(1.45)", opacity: 0 },
      ],
      { duration: 280, easing: EASE_OUT, fill: "forwards" },
    );
    flash(center(from), from.width * 1.4);
    $<HTMLElement>(".gift-env-flap").animate([{ transform: "rotateX(0deg)" }, { transform: "rotateX(180deg)" }], {
      duration: 640,
      delay: 140,
      easing: EASE_IN_OUT,
      fill: "forwards",
    });
    later(() => floatUp(from, 18, 1100), 380);
    later(() => {
      const coverFrom = $<HTMLElement>(".gift-wrap-cover").getBoundingClientRect();
      sealedCard.animate(
        [
          { transform: "none", opacity: 1 },
          { transform: "translateY(90px) scale(0.96)", opacity: 0 },
        ],
        { duration: 700, easing: EASE_OUT, fill: "forwards" },
      ).onfinish = hideSealed;
      const to = showOpened();
      flyCover(coverFrom, to, 1600, 26);
      showAmbient(200);
      staggerIn(500);
    }, 620);
  }

  function openFriends(): void {
    const wrap = $<HTMLElement>(".gift-wrap");
    const from = wrap.getBoundingClientRect();
    sealedCard.animate([{ transform: "scale(1)" }, { transform: "scale(0.94)" }], { duration: 150, easing: EASE_OUT, fill: "forwards" });
    later(() => {
      $<HTMLElement>(".gift-box-ribbon-h").animate([{ transform: "none", opacity: 1 }, { transform: "translateX(130%)", opacity: 0 }], {
        duration: 420,
        easing: EASE_OUT,
        fill: "forwards",
      });
      $<HTMLElement>(".gift-box-ribbon-v").animate([{ transform: "none", opacity: 1 }, { transform: "translateY(-130%)", opacity: 0 }], {
        duration: 420,
        easing: EASE_OUT,
        fill: "forwards",
      });
      $<HTMLElement>(".gift-box-bow").animate(
        [
          { transform: "translate(-50%, -50%)", opacity: 1 },
          { transform: "translate(-50%, -50%) translate(30px, -90px) rotate(35deg) scale(1.3)", opacity: 0 },
        ],
        { duration: 520, easing: EASE_OUT, fill: "forwards" },
      );
      flash(center(from), from.width * 1.6);
      burst(center(from), 44);
    }, 150);
    later(() => {
      sealedCard.animate([{ transform: "perspective(1200px) scale(0.94) rotateY(0deg)" }, { transform: "perspective(1200px) scale(0.94) rotateY(90deg)" }], {
        duration: 300,
        easing: EASE_IN_FLIP,
        fill: "forwards",
      }).onfinish = () => {
        if (closed) return;
        hideSealed();
        showOpened();
        openedEl.animate(
          [
            { transform: "perspective(1600px) rotateY(-90deg) scale(0.92)" },
            { transform: "perspective(1600px) rotateY(0deg) scale(1)" },
          ],
          { duration: 760, easing: EASE_OUT, fill: "both" },
        );
        art.animate([{ filter: "blur(22px) saturate(1.3)" }, { filter: "blur(0px) saturate(1)" }], { duration: 1100, easing: EASE_OUT, fill: "both" });
        showAmbient(100);
        staggerIn(260);
      };
    }, 330);
  }

  function openFamily(): void {
    root.querySelector<HTMLElement>(".gift-sun")?.animate(
      [
        { transform: "translate(-50%, 0) translateY(30%) scale(0.85)", opacity: 0.55 },
        { transform: "translate(-50%, 0) translateY(6%) scale(1.08)", opacity: 1 },
      ],
      { duration: 2600, easing: EASE_OUT, fill: "forwards" },
    );
    const coverFrom = $<HTMLElement>(".gift-wrap-cover").getBoundingClientRect();
    sealedCard.animate(
      [
        { transform: "none", opacity: 1 },
        { transform: "translateY(-10px) scale(1.03)", opacity: 0 },
      ],
      { duration: 800, delay: 80, easing: EASE_OUT, fill: "forwards" },
    ).onfinish = hideSealed;
    motes(12);
    later(() => {
      const to = showOpened();
      flyCover(coverFrom, to, 2100, 30);
      orbit(to, 500, 7000);
      showAmbient(300);
      staggerIn(1000);
    }, 240);
  }

  function openReduced(): void {
    sealedCard.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 250, easing: EASE_OUT, fill: "forwards" }).onfinish = () => {
      if (closed) return;
      hideSealed();
      showOpened();
      openedEl.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 400, easing: EASE_OUT, fill: "both" });
      showAmbient(0);
      staggerIn(100);
    };
  }

  /** The tap on Open: the audio starts in it (a phone allows nothing else), then the show. */
  function open(): void {
    if (opened || closed) return;
    opened = true;
    root.classList.add("gift-is-open");
    sealed.inert = true;
    startAudio(true);
    options.onOpened?.();
    $<HTMLElement>(".gift-open-btn").animate([{ opacity: 1 }, { opacity: 0, transform: "scale(0.96)" }], { duration: 180, easing: EASE_OUT, fill: "forwards" });
    if (reduced) openReduced();
    else if (gift.theme === "love") openLove();
    else if (gift.theme === "friends") openFriends();
    else openFamily();
    // focus moves to the controls once they are there
    later(() => toggleBtn.focus({ preventScroll: true }), reduced ? 400 : 1400);
  }

  /** Straight to the revealed stage (a replay): a shorter entrance, and the audio at once. */
  function enterOpened(): void {
    opened = true;
    root.classList.add("gift-is-open");
    const to = showOpened();
    if (reduced) {
      openedEl.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 300, easing: EASE_OUT, fill: "both" });
    } else {
      art.animate(
        [
          { transform: "scale(0.94)", filter: "blur(16px)", opacity: 0 },
          { transform: "none", filter: "blur(0px)", opacity: 1 },
        ],
        { duration: 800, easing: EASE_OUT, fill: "both" },
      );
      root.querySelector<HTMLElement>(".gift-sun")?.animate([{ transform: "translate(-50%, 0) translateY(6%) scale(1.08)", opacity: 1 }], { fill: "forwards", duration: 1 });
      later(() => {
        if (gift.theme === "family") orbit(to, 0, 5000);
        else sprinkle();
      }, 250);
    }
    showAmbient(0);
    staggerIn(150);
    startAudio(true);
    toggleBtn.focus({ preventScroll: true });
  }

  // ------------------------------------------------------------ reactions

  function paintReactions(): void {
    for (const button of root.querySelectorAll<HTMLElement>(".gift-react-btn")) {
      const on = button.dataset.emoji === reaction;
      button.classList.toggle("gift-react-on", on);
      button.setAttribute("aria-pressed", String(on));
    }
  }

  function pop(button: HTMLElement, emoji: string): void {
    if (reduced) return;
    button.animate(
      [
        { transform: "scale(1)" },
        { transform: "scale(1.45)", offset: 0.35 },
        { transform: "scale(0.92)", offset: 0.7 },
        { transform: "scale(1)" },
      ],
      { duration: 480, easing: EASE_OUT },
    );
    const rect = button.getBoundingClientRect();
    const c = center(rect);
    for (let i = 0; i < 7; i++) {
      const dx = rand(-56, 56);
      const dy = -rand(50, 110);
      const el = particle(
        emoji,
        c.x,
        c.y,
        [
          { transform: "translate(-50%, -50%) scale(0.5)", opacity: 0 },
          { transform: `translate(-50%, -50%) translate(${(dx * 0.5).toFixed(0)}px, ${(dy * 0.6).toFixed(0)}px) scale(1)`, opacity: 1, offset: 0.3 },
          { transform: `translate(-50%, -50%) translate(${dx.toFixed(0)}px, ${dy.toFixed(0)}px) scale(0.8)`, opacity: 0 },
        ],
        { duration: rand(700, 1000), delay: i * 25, easing: EASE_OUT },
      );
      el.style.fontSize = `${rand(16, 24).toFixed(0)}px`;
    }
  }

  async function react(button: HTMLElement): Promise<void> {
    const emoji = button.dataset.emoji ?? "";
    const before = reaction;
    reaction = reaction === emoji ? null : emoji;
    paintReactions();
    if (reaction) pop(button, reaction);
    if (mode === "preview" || !options.onReact) return;
    try {
      await options.onReact(reaction);
    } catch {
      // the caller says what went wrong; the row goes back to what the server has
      if (closed) return;
      reaction = before;
      paintReactions();
    }
  }

  // ------------------------------------------------------------ wiring

  function onClick(event: MouseEvent): void {
    const target = (event.target as HTMLElement).closest<HTMLElement>("[data-gift]");
    if (!target || !root.contains(target)) return;
    const act = target.dataset.gift;
    if (act === "close") close();
    else if (act === "open") open();
    else if (act === "toggle") {
      if (fullPlayed || !audioStarted || !clipActive()) {
        fullPlayed = false;
        startAudio(false);
      } else toggleClip();
    } else if (act === "replay") {
      fullPlayed = false;
      startAudio(false);
      sprinkle();
    } else if (act === "full") {
      fullPlayed = true;
      stopClip();
      paintStatus("paused");
      options.onPlayFull?.();
    } else if (act === "react") void react(target);
  }

  function focusables(): HTMLElement[] {
    return Array.from(root.querySelectorAll<HTMLElement>("button, [href], input, textarea, [tabindex]")).filter(
      (el) => !el.closest("[hidden]") && !el.closest("[inert]") && !(el as HTMLButtonElement).disabled && el.offsetParent !== null,
    );
  }

  function onKey(event: KeyboardEvent): void {
    // the overlay is on top of everything: no key reaches the app under it (Space would
    // otherwise play the player, Escape close the composer), but a button's own Space/Enter
    // still works — only propagation stops, not the default
    event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }
    if (event.key === "Tab") {
      const list = focusables();
      if (list.length === 0) return;
      const first = list[0] as HTMLElement;
      const last = list[list.length - 1] as HTMLElement;
      const inside = root.contains(document.activeElement);
      if (event.shiftKey && (document.activeElement === first || !inside)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !inside)) {
        event.preventDefault();
        first.focus();
      }
    }
  }

  function close(): void {
    if (closed) return;
    closed = true;
    if (active === handle) {
      active = null;
      window.dispatchEvent(new Event(GIFT_REVEAL_EVENT));
    }
    for (const id of timers) window.clearTimeout(id);
    timers.clear();
    window.removeEventListener("keydown", onKey, true);
    root.removeEventListener("click", onClick);
    if (audioStarted) stopClip();
    root.inert = true;
    for (const anim of root.getAnimations({ subtree: true })) anim.pause();
    const out = root.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 200, easing: EASE_OUT, fill: "forwards" });
    const remove = (): void => {
      if (!root.isConnected) return;
      // the orbit loops forever: cancel everything, so nothing is left running on a detached node
      for (const anim of root.getAnimations({ subtree: true })) anim.cancel();
      root.remove();
    };
    out.onfinish = remove;
    // a hidden tab's timeline stands still: the fade may never finish there
    window.setTimeout(remove, 400);
    if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    options.onClose?.();
  }

  const handle = { close };
  active = handle;
  window.dispatchEvent(new Event(GIFT_REVEAL_EVENT));
  root.addEventListener("click", onClick);
  window.addEventListener("keydown", onKey, true);
  paintReactions();
  paintStatus("paused");

  root.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 280, easing: EASE_OUT });
  if (startSealed) {
    if (!reduced) {
      sealedCard.animate(
        [
          { transform: "translateY(28px) scale(0.96)", opacity: 0 },
          { transform: "none", opacity: 1 },
        ],
        { duration: 620, delay: 60, easing: EASE_OUT, fill: "backwards" },
      );
    }
    $<HTMLElement>(".gift-open-btn").focus({ preventScroll: true });
  } else {
    enterOpened();
  }
  return close;
}
