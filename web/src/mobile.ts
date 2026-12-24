/**
 * The phone layout (≤ 767 px), modelled on Spotify's mobile app:
 *
 * - a bottom tab bar (Discover, Library, Friends, Messages) instead of the sidebar, which
 *   shrinks to a top bar holding the account avatar and the view's title;
 * - the player bar becomes a mini player docked above the tabs; tapping (or swiping it up)
 *   opens it as a full-screen Now Playing sheet — the same element and the same controls
 *   (#seek, data-action="toggle" …), only laid out differently, so nothing is duplicated;
 *   the chevron, Escape, a swipe down or the back button closes it (the sheet is in the URL,
 *   #now-playing, so back folds it away instead of leaving the app);
 * - while music plays on the phone, back at the root does not close the app (which would stop
 *   the music): it goes to Discover, and on Discover it stays;
 * - swiping sideways across the song (the mini player's, or the sheet's cover and title)
 *   goes to the next or previous song, which slides in as the finger moves;
 * - track rows get a "⋯" button and a long press that open an action sheet (play next, add
 *   to queue / playlist, remove, delete) instead of the desktop's hover buttons — the same
 *   menus a right-click opens on wider screens (menu.ts draws both); playlists, search results
 *   and the songs in the queue have one too;
 * - every dialog is a sheet from the bottom, which a swipe down closes (as a tap outside it,
 *   Cancel, or back does).
 *
 * The actions on the sheet are the ordinary data-action buttons, handled by main.ts. Wider
 * screens never see any of this: the CSS keeps it hidden and the handlers check isPhone().
 */
import { closeTips, tipsOpen } from "./tips.ts";
import { coverUrl, type Track } from "./api.ts";
import { GUARD, planPop, planSync, readEntry, rootBackStep, type BackEntry } from "./back-history.ts";
import { handheld, isThisDevice } from "./device.ts";
import { jobWorking } from "./imports.ts";
import { MENU_TARGETS, openMenuFor } from "./menu.ts";
import { pickAdjacent } from "./play-order.ts";
import { getState, setState, subscribe, toast, type AppState, type StateKey } from "./store.ts";
import { closeModal, esc, icon, setHtml } from "./ui.ts";
import { countUnopened } from "./gift-threads.ts";
import { messagesTitle } from "./messages-view.ts";
import { closeGiftReveal, GIFT_REVEAL_EVENT, giftRevealOpen } from "./gift-reveal.ts";

const phoneQuery = window.matchMedia("(max-width: 767px)");
export const isPhone = (): boolean => phoneQuery.matches;

/**
 * The views under the Library tab (with a back arrow to it, except the tab's own). Friends and
 * Messages are tabs of their own, so they have no back arrow.
 */
const LIBRARY_VIEWS = new Set(["playlists", "playlist", "library", "import", "downloads", "theme", "rewind"]);
const SUB_VIEWS = new Set(["playlist", "library", "import", "downloads", "theme", "rewind"]);

const TABS: { view: string; label: string; icon: string }[] = [
  { view: "discover", label: "Discover", icon: "explore" },
  { view: "playlists", label: "Library", icon: "library" },
  { view: "friends", label: "Friends", icon: "group" },
  { view: "messages", label: "Messages", icon: "mail" },
];

const TITLES: Record<string, () => string> = {
  discover: () => "Discover",
  playlists: () => "Library",
  library: () => "All songs",
  import: () => "Import",
  downloads: () => "Downloads",
  theme: () => "Theme",
  friends: () => "Friends",
  // the open conversation's person, else "Messages"
  messages: () => messagesTitle(getState()),
  rewind: () => "Your Rewind",
  // the playlist's own header says its name
  playlist: () => "",
};

// ---------------------------------------------------------------- tab bar + top bar

function renderTabBar(state: AppState): void {
  const bar = document.getElementById("tabbar");
  if (!bar) return;
  const active = LIBRARY_VIEWS.has(state.view) ? "playlists" : state.view;
  const busy = state.importJobs.filter(jobWorking).length + state.downloadsActive > 0;
  // each count sits on the tab it belongs to: friend requests on Friends, unopened songs on Messages
  const requests = state.friends.overview?.incoming.length ?? 0;
  const unopened = countUnopened(state.gifts.overview?.gifts ?? []);
  const counts: Record<string, { n: number; label: string }> = {
    friends: { n: requests, label: `${requests} friend request${requests === 1 ? "" : "s"}` },
    messages: { n: unopened, label: `${unopened} unopened song${unopened === 1 ? "" : "s"}` },
  };
  setHtml(
    bar,
    TABS.map(
      (tab) => `
      <button class="tab ${active === tab.view ? "active" : ""}" data-action="set-view" data-view="${tab.view}"
              ${active === tab.view ? 'aria-current="page"' : ""}>
        <span class="tab-icon">${icon(tab.icon)}${
          counts[tab.view]?.n
            ? `<span class="tab-badge" aria-label="${counts[tab.view]!.label}">${counts[tab.view]!.n > 9 ? "9+" : counts[tab.view]!.n}</span>`
            : tab.view === "playlists" && busy
              ? `<span class="tab-dot" aria-label="working"></span>`
              : ""
        }</span>
        <span class="tab-label">${esc(tab.label)}</span>
      </button>`,
    ).join(""),
  );
}

function renderTopBar(state: AppState): void {
  const bar = document.getElementById("topbar");
  if (!bar) return;
  const view = state.view as string;
  const title = (TITLES[view] ?? (() => view.charAt(0).toUpperCase() + view.slice(1)))();
  const back =
    view === "messages" && state.messagesWith
      ? // a conversation is open: back is the list of them
        `<button class="icon-btn topbar-back" data-action="msg-back" aria-label="Back to Messages">${icon("back")}</button>`
      : SUB_VIEWS.has(view)
        ? `<button class="icon-btn topbar-back" data-action="set-view" data-view="playlists" aria-label="Back to Library">${icon("back")}</button>`
        : "";
  // Library: Theme is the gear, a quiet settings entry rather than a peer of the music
  const actions =
    view === "playlists"
      ? `<button class="icon-btn" data-action="create-playlist-prompt" title="New playlist" aria-label="New playlist">${icon("plus")}</button>` +
        `<button class="icon-btn" data-action="set-view" data-view="theme" title="Theme" aria-label="Theme">${icon("settings")}</button>`
      : "";
  setHtml(bar, `${back}<div class="topbar-title">${esc(title)}</div><div class="topbar-actions">${actions}</div>`);
}

// ---------------------------------------------------------------- Now Playing sheet

let npOpen = false;
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

function playerBar(): HTMLElement | null {
  return document.getElementById("playerbar");
}

export function openNowPlaying(): void {
  const bar = playerBar();
  if (!bar || npOpen || !isPhone()) return;
  dropTrackSwipe();
  npOpen = true;
  bar.style.transition = "";
  bar.style.transform = "";
  bar.classList.add("np-expanded");
  document.body.classList.add("np-open");
  if (!reducedMotion.matches) {
    bar.classList.add("np-entering");
    window.setTimeout(() => bar.classList.remove("np-entering"), 400);
  }
  paintArtBackground();
  syncHistory();
}

export function closeNowPlaying(immediately = false): void {
  const bar = playerBar();
  if (!bar || !npOpen) return;
  dropTrackSwipe();
  npOpen = false;
  syncHistory();
  const done = () => {
    bar.classList.remove("np-expanded", "np-entering");
    document.body.classList.remove("np-open");
    bar.style.transition = "";
    bar.style.transform = "";
  };
  if (immediately || reducedMotion.matches) {
    done();
    return;
  }
  // slide down from wherever a drag left it, then fold back into the mini player
  bar.style.transition = "transform 0.24s cubic-bezier(0.4, 0, 1, 1)";
  bar.style.transform = "translateY(100%)";
  window.setTimeout(done, 250);
}

/** The sheet's backdrop is the cover art, blurred (CSS reads --np-art). */
function paintArtBackground(): void {
  const bar = playerBar();
  if (!bar) return;
  const img = bar.querySelector<HTMLImageElement>(".pb-left img.art");
  const src = img && !img.classList.contains("art-broken") ? img.currentSrc || img.src : "";
  if (src) bar.style.setProperty("--np-art", `url(${JSON.stringify(src)})`);
  else bar.style.removeProperty("--np-art");
}

/** A sideways swipe just ended: the click some browsers send after it must not open the sheet. */
let swipedAt = -Infinity;

/**
 * Touch gestures on the player: up on the mini player opens the sheet, down on the sheet
 * closes it, and sideways across the song — the mini player's song, the sheet's cover and
 * title — changes track. The first few pixels of a drag decide which, so one drag never
 * does both.
 */
function followSwipes(bar: HTMLElement): void {
  let drag: {
    x0: number;
    y0: number;
    t0: number;
    dx: number;
    dy: number;
    open: boolean;
    /** started on the song, so it may change track */
    sideways: boolean;
    axis: "x" | "y" | null;
  } | null = null;
  bar.addEventListener(
    "touchstart",
    (event) => {
      drag = null;
      if (!isPhone() || event.touches.length !== 1) return;
      const target = event.target as Element;
      // a slider keeps its own drag
      if (target.closest("input")) return;
      // a new touch while a changed track settles: what is underneath shows now
      dropTrackSwipe();
      const onSong = npOpen ? target.closest(".pb-left > .art, .pb-meta") : target.closest(".pb-left") && !target.closest("button");
      const touch = event.touches[0]!;
      drag = {
        x0: touch.clientX,
        y0: touch.clientY,
        t0: performance.now(),
        dx: 0,
        dy: 0,
        open: npOpen,
        sideways: !!onSong && !!stepTrack && !!getState().player?.track,
        axis: null,
      };
    },
    { passive: true },
  );
  bar.addEventListener(
    "touchmove",
    (event) => {
      if (!drag) return;
      const touch = event.touches[0]!;
      drag.dx = touch.clientX - drag.x0;
      drag.dy = touch.clientY - drag.y0;
      if (!drag.axis) {
        if (Math.max(Math.abs(drag.dx), Math.abs(drag.dy)) < 8) return;
        drag.axis = drag.sideways && Math.abs(drag.dx) > Math.abs(drag.dy) && beginTrackSwipe(bar) ? "x" : "y";
      }
      if (drag.axis === "x") {
        moveTrackSwipe(drag.dx);
        return;
      }
      if (!drag.open) return;
      const down = Math.max(0, drag.dy);
      if (down > 4) {
        bar.style.transition = "none";
        bar.style.transform = `translateY(${down}px)`;
      }
    },
    { passive: true },
  );
  const end = (cancelled: boolean) => {
    if (!drag) return;
    const { dx, dy, t0, open, axis } = drag;
    drag = null;
    const elapsed = Math.max(1, performance.now() - t0);
    if (axis === "x") {
      swipedAt = performance.now();
      endTrackSwipe(cancelled ? 0 : dx, Math.abs(dx) / elapsed);
      return;
    }
    const speed = Math.abs(dy) / elapsed;
    if (!open) {
      if (!cancelled && dy < -30) openNowPlaying();
      return;
    }
    const down = Math.max(0, dy);
    if (!cancelled && (down > 120 || (down > 30 && speed > 0.5))) {
      closeNowPlaying();
      return;
    }
    bar.style.transition = "transform 0.2s ease";
    bar.style.transform = "";
    window.setTimeout(() => (bar.style.transition = ""), 220);
  };
  bar.addEventListener("touchend", () => end(false));
  bar.addEventListener("touchcancel", () => end(true));
}

// ---------------------------------------------------------------- swipe to change track

export type TrackStep = 1 | -1;

let stepTrack: ((step: TrackStep) => void) | null = null;

/**
 * How a swipe changes track: main.ts hands in the path the next / previous buttons take. A
 * swipe back always goes to the previous song (the button restarts one that has played a
 * few seconds): that song is what slid into view.
 */
export function onTrackSwipe(handler: (step: TrackStep) => void): void {
  stepTrack = handler;
}

/**
 * One moving part of the song: a copy of it (`current`) and of the song either side of it
 * (`peeks`) in a box laid over it, while the real one is hidden. The player bar re-renders
 * whenever the state changes, so the moving parts cannot be the real elements.
 */
interface Stage {
  box: HTMLElement;
  current: HTMLElement;
  peeks: Map<TrackStep, HTMLElement>;
  /** how far a song travels to leave: past the screen edge for the sheet's cover */
  travel: number;
  source: HTMLElement;
}

let swipe: {
  bar: HTMLElement;
  stages: Stage[];
  targets: Map<TrackStep, Track | null>;
  fromTrackId: number | null;
  fromIndex: number;
  /** committed: the stages wait for the new song's state before the real elements come back */
  committed: boolean;
  slid: boolean;
  timers: number[];
} | null = null;

/** The song a swipe that way lands on, by the play order; null springs it back. */
function adjacentTrack(step: TrackStep): Track | null {
  const player = getState().player;
  if (!player?.track) return null;
  const found = pickAdjacent(player, (item) => !item.track.missing && item.index !== player.queueIndex, { step });
  return found?.item.track ?? null;
}

function coverHtml(track: Track, cls: string): string {
  const url = coverUrl(track);
  if (!url) return `<div class="${cls} art-fallback">${esc(track.title.slice(0, 1).toUpperCase())}</div>`;
  return `<img class="${cls}" src="${esc(url)}" alt="" />`;
}

/** The peek of `track` for one moving part: the mini player's whole song, or the sheet's cover or title. */
function peekHtml(source: HTMLElement, track: Track): string {
  const meta = `<div class="pb-meta"><div class="pb-title">${esc(track.title)}</div><div class="pb-artist small muted">${esc(track.artist || "Unknown")}</div></div>`;
  if (source.classList.contains("pb-left")) return `<div class="pb-left">${coverHtml(track, "art art-md")}${meta}</div>`;
  if (source.classList.contains("art")) return coverHtml(track, "art art-md");
  return meta;
}

function makeStage(bar: HTMLElement, source: HTMLElement): Stage {
  const box = document.createElement("div");
  box.className = "pb-stage";
  box.setAttribute("aria-hidden", "true");
  const at = source.getBoundingClientRect();
  const frame = bar.getBoundingClientRect();
  box.style.left = `${at.left - frame.left - bar.clientLeft}px`;
  box.style.top = `${at.top - frame.top - bar.clientTop}px`;
  box.style.width = `${at.width}px`;
  box.style.height = `${at.height}px`;
  const cover = source.classList.contains("art");
  // the cover flies across the sheet; the rest stays inside its own box (clear of the buttons)
  box.classList.toggle("clip", !cover);
  const current = source.cloneNode(true) as HTMLElement;
  box.appendChild(current);
  bar.appendChild(box);
  return { box, current, peeks: new Map(), travel: cover ? frame.width : at.width + 24, source };
}

/** Start following a sideways drag; false when there is nothing to move. */
function beginTrackSwipe(bar: HTMLElement): boolean {
  dropTrackSwipe();
  const left = bar.querySelector<HTMLElement>(":scope > .pb-left");
  if (!left) return false;
  const sources = npOpen
    ? [left.querySelector<HTMLElement>(":scope > .art"), left.querySelector<HTMLElement>(":scope > .pb-meta")]
    : [left];
  const stages = sources.filter((el): el is HTMLElement => !!el && el.offsetWidth > 0).map((el) => makeStage(bar, el));
  if (stages.length === 0) return false;
  const player = getState().player;
  swipe = {
    bar,
    stages,
    targets: new Map(),
    fromTrackId: player?.track?.id ?? null,
    fromIndex: player?.queueIndex ?? -1,
    committed: false,
    slid: false,
    timers: [],
  };
  bar.classList.add("swiping");
  return true;
}

/** The song that way, looked up (and its peek built) the first time the drag heads there. */
function targetFor(step: TrackStep): Track | null {
  if (!swipe) return null;
  if (!swipe.targets.has(step)) {
    const track = adjacentTrack(step);
    swipe.targets.set(step, track);
    if (track) {
      for (const stage of swipe.stages) {
        const holder = document.createElement("div");
        holder.innerHTML = peekHtml(stage.source, track);
        const peek = holder.firstElementChild as HTMLElement;
        stage.box.appendChild(peek);
        stage.peeks.set(step, peek);
      }
    }
  }
  return swipe.targets.get(step) ?? null;
}

/** Move every part by `dx` — or, leaving, each by its own travel, so each peek lands in place. */
function place(dx: number | ((stage: Stage) => number), transition: string): void {
  for (const stage of swipe?.stages ?? []) {
    const by = typeof dx === "number" ? dx : dx(stage);
    stage.current.style.transition = transition;
    stage.current.style.transform = `translateX(${by}px)`;
    for (const [step, peek] of stage.peeks) {
      peek.style.transition = transition;
      // the next song waits off to the right, the previous one off to the left
      peek.style.transform = `translateX(${by + step * stage.travel}px)`;
    }
  }
}

/** Swiping left brings the next song in; with nothing that way the song resists the finger. */
function moveTrackSwipe(dx: number): void {
  if (!swipe || swipe.committed) return;
  const step: TrackStep = dx < 0 ? 1 : -1;
  place(targetFor(step) ? dx : dx * 0.25, "none");
}

function endTrackSwipe(dx: number, speed: number): void {
  if (!swipe || swipe.committed) return;
  const active = swipe;
  const step: TrackStep = dx < 0 ? 1 : -1;
  const travel = active.stages[0]!.travel;
  const far = Math.abs(dx) > travel * 0.3 || (Math.abs(dx) > 30 && speed > 0.45);
  const duration = reducedMotion.matches ? 0 : 220;
  const curve = `transform ${duration}ms cubic-bezier(0.2, 0.8, 0.2, 1)`;
  if (!far || !targetFor(step) || !stepTrack) {
    place(0, curve);
    active.timers.push(window.setTimeout(() => swipe === active && dropTrackSwipe(), duration + 20));
    return;
  }
  active.committed = true;
  // the command goes out first: the slide costs nothing while it travels
  stepTrack(step);
  place((stage) => -step * stage.travel, curve);
  active.timers.push(
    window.setTimeout(() => {
      active.slid = true;
      settleTrackSwipe();
    }, duration + 20),
    // the change never came (an error, already said in a toast): show what is really there
    window.setTimeout(() => swipe === active && dropTrackSwipe(), 4000),
  );
}

/** Once the new song is on the real elements, the copies make way for them. */
function settleTrackSwipe(): void {
  if (!swipe?.committed || !swipe.slid) return;
  const player = getState().player;
  if ((player?.track?.id ?? null) === swipe.fromTrackId && (player?.queueIndex ?? -1) === swipe.fromIndex) return;
  dropTrackSwipe();
}

function dropTrackSwipe(): void {
  if (!swipe) return;
  for (const timer of swipe.timers) window.clearTimeout(timer);
  for (const stage of swipe.stages) stage.box.remove();
  swipe.bar.classList.remove("swiping");
  swipe = null;
}

// ---------------------------------------------------------------- the back button

/**
 * On a phone, back (Android's gesture or button, the browser's) closes what is on top — a
 * dialog, the queue, the Now Playing sheet — instead of leaving the app. Every open layer
 * holds a history entry: opening one pushes an entry (from the sheet up, the URL ends in
 * #now-playing), closing one from the UI takes its entry off again, and going back closes
 * the topmost layer still open. Each entry records how many layers it sits on, which is how
 * a popstate knows how many to close.
 *
 * While music plays on this phone, a guard entry sits under the layers, so that back at the
 * root does not leave: an installed app's window closes on a back with nothing left to go
 * back to, and the music stops with it (Spotify's app goes to the background instead, which a
 * page cannot do). The caught press steps out to Discover, and on Discover it stays, with a word on
 * how to leave. With nothing playing, back at the root leaves as it always did.
 * back-history.ts has the rules, and why the guard is never pushed twice.
 */
const NP_HASH = "#now-playing";
/** How long the guard outlasts the music (the gap between two songs) before it comes off. */
const GUARD_RELEASE_MS = 1500;
/** The "how to leave" hint on Discover, at most this often. */
const HINT_EVERY_MS = 60_000;
/** A history.go() of ours is under way: the popstate it ends in is not the back button. */
let unwinding = 0;
/** That move is a forward onto the entry a back just left, to be the guard when it lands. */
let regaining = false;
/** Layers are being closed for a popstate: those closes must not move history again. */
let reconciling = false;
/** The music stopped here a moment ago: a guard in history stays until this runs out. */
let releaseTimer = 0;
let playedHere = false;
let hintedAt = 0;

function modalOpen(): boolean {
  return document.getElementById("modal")?.classList.contains("open") ?? false;
}

/** How many layers are open. Wider screens have no back gesture to catch: none there. */
function openLayers(): number {
  if (!isPhone()) return 0;
  // a gift's reveal sits above everything, the composer's dialog included (its Preview)
  return Number(npOpen) + Number(getState().queueOpen) + Number(modalOpen()) + Number(giftRevealOpen()) + Number(tipsOpen());
}

/**
 * Music comes out of this device, a phone or tablet (whatever its width: a phone on its side
 * is wider than the phone layout). A computer's back button leaves the page as the user asked.
 */
function playingHere(): boolean {
  const { player, autoplayBlocked } = getState();
  return handheld && !!player?.track && player.isPlaying && isThisDevice(player.activeDevice) && !autoplayBlocked;
}

function currentEntry(): BackEntry {
  return readEntry(history.state);
}

/** history.state for `entry`, keeping whatever else the state holds. */
function entryState(entry: BackEntry): Record<string, unknown> {
  const state = history.state && typeof history.state === "object" ? (history.state as Record<string, unknown>) : {};
  return { ...state, mousaLayers: entry.layers, mousaGuard: entry.guard };
}

function layerUrl(sheet: boolean): string {
  return `${location.pathname}${location.search}${sheet ? NP_HASH : ""}`;
}

/** Move through history ourselves: the popstate it ends in is not the back button. */
function unwind(move: () => void): void {
  // the popstate ends it; the timer is for a browser that never sends one
  unwinding = window.setTimeout(() => {
    unwinding = 0;
    regaining = false;
    syncHistory();
  }, 1000);
  move();
}

/** The guard belongs in history: the music plays here, or stopped a moment ago (and it is there). */
function guardWanted(have: BackEntry): boolean {
  return playingHere() || (have.guard && releaseTimer !== 0);
}

/** Bring history in line with what is open and with the music (back-history.ts: planSync). */
function syncHistory(): void {
  if (unwinding || reconciling) return;
  const have = currentEntry();
  const move = planSync(have, openLayers(), guardWanted(have));
  if (move.kind === "push") {
    for (const entry of move.entries) history.pushState(entryState(entry), "", layerUrl(npOpen && entry.layers > 0));
  } else if (move.kind === "go") {
    unwind(() => history.go(move.delta));
  } else if (move.kind === "relabel") {
    history.replaceState(entryState(move.entry), "", layerUrl(npOpen && move.entry.layers > 0));
  }
}

/** A guard in history comes off GUARD_RELEASE_MS from now, unless the music plays by then. */
function releaseGuardSoon(): void {
  window.clearTimeout(releaseTimer);
  releaseTimer = window.setTimeout(() => {
    releaseTimer = 0;
    syncHistory();
  }, GUARD_RELEASE_MS);
}

/** The music started or stopped here: the guard goes in at once, and comes off a moment after. */
function notePlaying(): void {
  const playing = playingHere();
  if (playing === playedHere) return;
  playedHere = playing;
  window.clearTimeout(releaseTimer);
  releaseTimer = 0;
  if (playing) syncHistory();
  else releaseGuardSoon();
}

/** A back at the root, caught by the guard: step out of where the app is, or say how to leave. */
function backAtRoot(): void {
  const state = getState();
  // an open conversation steps back to the list of them first (as its top bar arrow does)
  if (state.view === "messages" && state.messagesWith && !modalOpen() && !state.queueOpen) {
    setState({ messagesWith: null });
    return;
  }
  const step = rootBackStep({
    dialog: modalOpen(),
    queue: state.queueOpen,
    view: state.view,
    parent: SUB_VIEWS.has(state.view) ? "playlists" : null,
  });
  if (step.kind === "close-dialog") closeModal();
  else if (step.kind === "close-queue") setState({ queueOpen: false });
  else if (step.kind === "view") {
    // the tab itself (or the sidebar's entry), so main.ts loads the view as for a tap
    document.querySelector<HTMLElement>(`#nav [data-view="${step.view}"], #tabbar [data-view="${step.view}"]`)?.click();
  } else if (Date.now() - hintedAt > HINT_EVERY_MS) {
    hintedAt = Date.now();
    toast("mousa stays open so the music keeps playing — go to your home screen to leave");
  }
}

function followBackButton(): void {
  window.addEventListener("popstate", () => {
    if (unwinding) {
      window.clearTimeout(unwinding);
      unwinding = 0;
      // forward onto the entry a back just left: it is the guard from now on, whatever it held
      if (regaining) {
        regaining = false;
        const here = currentEntry();
        if (here.layers > 0 || !here.guard) history.replaceState(entryState(GUARD), "", layerUrl(false));
      }
      // something may have opened or closed while our entries came off
      syncHistory();
      return;
    }
    const landed = currentEntry();
    const openBefore = openLayers();
    reconciling = true;
    try {
      // back: close from the top until what is open matches the entry we are on
      while (openLayers() > landed.layers) {
        if (tipsOpen()) closeTips();
        else if (giftRevealOpen()) closeGiftReveal();
        else if (modalOpen()) closeModal();
        else if (getState().queueOpen) setState({ queueOpen: false });
        else if (npOpen) closeNowPlaying();
        else break;
      }
      // forward onto the sheet's entry: it opens again
      if (!npOpen && landed.layers > 0 && location.hash === NP_HASH) openNowPlaying();
    } finally {
      reconciling = false;
    }
    const step = planPop(landed, openBefore, playingHere());
    if (step !== "follow") {
      // on the app's own entry with the music playing, which the next back would close: forward
      // again onto the entry just left — never a new one (back-history.ts)
      regaining = true;
      unwind(() => history.forward());
      if (step === "catch") backAtRoot();
      return;
    }
    // forward past what cannot come back by itself (a dialog): the entry says what is open
    const here = currentEntry();
    if (here.layers !== openLayers()) history.replaceState(entryState({ ...here, layers: openLayers() }), "", layerUrl(npOpen));
    // a guard the music no longer needs comes off
    syncHistory();
  });

  // a reload on the sheet (or a link to it) opens it again; elsewhere the URL just loses it
  const reloaded = currentEntry();
  const sheet = location.hash === NP_HASH;
  if (sheet && isPhone()) {
    // our own entry, reloaded: the app's entry (or the guard) is right below it; a link opened
    // as is gets one
    history.replaceState(entryState({ layers: reloaded.layers > 0 ? 1 : 0, guard: reloaded.guard }), "", layerUrl(reloaded.layers > 0));
    openNowPlaying();
  } else if (sheet || reloaded.layers > 0) {
    history.replaceState(entryState({ layers: 0, guard: reloaded.guard }), "", layerUrl(false));
  }
  // a guard from before the reload stays only if the music plays again
  if (reloaded.guard) releaseGuardSoon();

  const modal = document.getElementById("modal");
  if (modal) new MutationObserver(() => syncHistory()).observe(modal, { attributes: true, attributeFilter: ["class"] });
  window.addEventListener(GIFT_REVEAL_EVENT, () => syncHistory());
}

// ---------------------------------------------------------------- dialogs: swipe down to close

/**
 * A dialog on a phone is a sheet from the bottom (styles.css), and dragging it down closes it,
 * as on every phone's own sheets: from its handle, or from anywhere on it while what it holds
 * is scrolled to the top (scrolled down, the drag scrolls it back up first). It follows the
 * finger, and lets go past SHEET_CLOSE_PX — or on a flick — else springs back. Closing goes
 * through closeModal(), as a tap outside it does, so back and history stay as they were.
 */
const SHEET_CLOSE_PX = 110;
const SHEET_FLICK_SPEED = 0.5; // px per ms
const SHEET_OUT_MS = 180;

function followSheetDrag(): void {
  const host = document.getElementById("modal");
  if (!host) return;
  let drag: { card: HTMLElement; x0: number; y0: number; t0: number; dy: number; moving: boolean } | null = null;
  let draggedAt = -Infinity;
  const reset = (card: HTMLElement) => {
    card.style.transition = "";
    card.style.transform = "";
    host.style.backgroundColor = "";
  };
  host.addEventListener(
    "touchstart",
    (event) => {
      drag = null;
      if (!isPhone() || event.touches.length !== 1) return;
      const target = event.target as Element;
      const card = target.closest<HTMLElement>(".modal-card");
      // a text field or a slider keeps its own gestures
      if (!card || card.parentElement !== host || target.closest("input, textarea, select")) return;
      const touch = event.touches[0]!;
      drag = { card, x0: touch.clientX, y0: touch.clientY, t0: performance.now(), dy: 0, moving: false };
    },
    { passive: true },
  );
  host.addEventListener(
    "touchmove",
    (event) => {
      if (!drag) return;
      const touch = event.touches[0]!;
      const dx = touch.clientX - drag.x0;
      const dy = touch.clientY - drag.y0;
      if (!drag.moving) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
        // down, more than sideways, with nothing above to scroll back to: the sheet moves
        if (dy <= 0 || Math.abs(dx) > Math.abs(dy) || drag.card.scrollTop > 0) {
          drag = null;
          return;
        }
        drag.moving = true;
        // no opening animation to fight the finger (it only runs as the sheet comes in)
        drag.card.style.animation = "none";
        drag.card.style.transition = "none";
      }
      // the sheet moves, not what it holds (nor the page under it)
      if (event.cancelable) event.preventDefault();
      drag.dy = Math.max(0, dy);
      drag.card.style.transform = `translateY(${drag.dy}px)`;
      const left = 1 - Math.min(1, drag.dy / Math.max(1, drag.card.offsetHeight));
      host.style.backgroundColor = `rgba(0, 0, 0, ${(0.6 * left).toFixed(3)})`;
    },
    { passive: false },
  );
  const end = (cancelled: boolean) => {
    const done = drag;
    drag = null;
    if (!done?.moving) return;
    draggedAt = performance.now();
    const { card, dy, t0 } = done;
    const speed = dy / Math.max(1, performance.now() - t0);
    if (!cancelled && (dy > SHEET_CLOSE_PX || (dy > 30 && speed > SHEET_FLICK_SPEED))) {
      card.style.transition = `transform ${SHEET_OUT_MS}ms ease-in`;
      card.style.transform = "translateY(100%)";
      host.style.transition = `background-color ${SHEET_OUT_MS}ms ease-in`;
      host.style.backgroundColor = "rgba(0, 0, 0, 0)";
      window.setTimeout(() => {
        host.style.transition = "";
        host.style.backgroundColor = "";
        // still the same sheet (nothing else opened meanwhile): close it
        if (card.isConnected && card.parentElement === host) closeModal();
      }, SHEET_OUT_MS);
      return;
    }
    card.style.transition = "transform 0.2s ease";
    card.style.transform = "";
    host.style.transition = "background-color 0.2s ease";
    host.style.backgroundColor = "";
    window.setTimeout(() => {
      host.style.transition = "";
      if (card.isConnected) reset(card);
    }, 220);
  };
  host.addEventListener("touchend", () => end(false));
  host.addEventListener("touchcancel", () => end(true));
  // the click some browsers send at the end of a drag must not pick what the finger started on
  host.addEventListener(
    "click",
    (event) => {
      if (performance.now() - draggedAt > 350) return;
      event.stopPropagation();
      event.preventDefault();
    },
    true,
  );
}

// ---------------------------------------------------------------- track action sheet

/**
 * Long-pressing a track row (or a card, a playlist, a search result, a song in the queue)
 * opens its action sheet (menu.ts). The click that follows the press must not also play the
 * track, so it is swallowed.
 */
function followLongPress(): void {
  const SELECTOR = MENU_TARGETS;
  let timer = 0;
  let start: { x: number; y: number } | null = null;
  let fired = false;
  let swallowUntil = 0;
  const cancel = () => {
    window.clearTimeout(timer);
    timer = 0;
    start = null;
  };
  document.addEventListener(
    "touchstart",
    (event) => {
      if (!isPhone() || event.touches.length !== 1) return;
      const target = event.target as Element;
      if (target.closest("button:not(.track-row):not(.card), input, select, textarea, .queue-grip")) return;
      const row = target.closest<HTMLElement>(SELECTOR);
      // the player's song swipes instead (the Now Playing sheet has a "⋯")
      if (!row || row.closest("#playerbar")) return;
      cancel();
      fired = false;
      start = { x: event.touches[0]!.clientX, y: event.touches[0]!.clientY };
      timer = window.setTimeout(() => {
        fired = true;
        timer = 0;
        if (openMenuFor(row)) navigator.vibrate?.(8);
      }, 480);
    },
    { passive: true },
  );
  document.addEventListener(
    "touchmove",
    (event) => {
      if (!start) return;
      const touch = event.touches[0]!;
      if (Math.abs(touch.clientX - start.x) > 10 || Math.abs(touch.clientY - start.y) > 10) cancel();
    },
    { passive: true },
  );
  document.addEventListener("touchend", () => {
    cancel();
    if (fired) swallowUntil = performance.now() + 700;
    fired = false;
  });
  document.addEventListener("touchcancel", () => {
    cancel();
    fired = false;
  });
  // before main.ts's handler (capture): the press already did its job
  document.addEventListener(
    "click",
    (event) => {
      if (performance.now() > swallowUntil) return;
      swallowUntil = 0;
      event.stopPropagation();
      event.preventDefault();
    },
    true,
  );
  // Android's long press would open the browser's own menu over ours
  document.addEventListener("contextmenu", (event) => {
    if (isPhone() && (event.target as Element).closest(SELECTOR)) event.preventDefault();
  });
}

// ---------------------------------------------------------------- install

export function installMobile(): void {
  const ios = /iP(hone|od|ad)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  // iOS ignores a media element's volume (the hardware buttons own it): no slider there
  document.documentElement.classList.toggle("ios", ios);

  const draw = (state: AppState, changed?: ReadonlySet<StateKey>) => {
    const has = (...keys: StateKey[]) => !changed || keys.some((key) => changed.has(key));
    if (has("view")) document.body.dataset.view = state.view;
    if (has("view", "importJobs", "downloadsActive", "friends", "gifts")) renderTabBar(state);
    if (has("view", "currentPlaylist", "messagesWith", "gifts", "friends")) renderTopBar(state);
    if (has("player") && npOpen) paintArtBackground();
    if (changed?.has("player")) settleTrackSwipe();
    // a new view under the sheet: the sheet steps aside (a tab was tapped through it)
    if (changed?.has("view") && npOpen) closeNowPlaying(true);
    if (changed?.has("queueOpen")) syncHistory();
    // the back button's guard follows the music (it does on a phone held sideways, too)
    if (has("player", "autoplayBlocked")) notePlaying();
  };
  subscribe(draw);
  draw(getState());

  document.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const actionEl = target.closest<HTMLElement>("[data-action]");
    const action = actionEl?.dataset.action;
    if (action === "np-close") {
      closeNowPlaying();
      return;
    }
    // a tap on the mini player (anywhere but its buttons) opens Now Playing — not the click
    // that can trail a swipe across it
    if (performance.now() - swipedAt < 350) return;
    if (!actionEl && !npOpen && isPhone() && target.closest("#playerbar") && !target.closest("input")) openNowPlaying();
  });

  // an action picked from the track sheet closes it before main.ts runs the action (which may
  // open the next dialog — the playlist picker — in the same place)
  document.getElementById("modal")?.addEventListener("click", (event) => {
    const actionEl = (event.target as HTMLElement).closest<HTMLElement>("[data-action]");
    if (!actionEl || actionEl.dataset.action === "close-modal") return;
    if (actionEl.closest(".action-sheet")) closeModal();
  });

  // Escape closes the sheet — after a dialog or the queue on top of it (capture: main.ts closes those)
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || !npOpen) return;
      const modalOpen = document.getElementById("modal")?.classList.contains("open");
      if (!modalOpen && !getState().queueOpen) closeNowPlaying();
    },
    true,
  );

  const bar = playerBar();
  if (bar) {
    followSwipes(bar);
    // the page ends above the mini player, whose height grows by the "Playing on" strip; the
    // full-screen sheet's height is not the mini player's, so it is left out
    const measure = () => {
      if (isPhone() && !bar.classList.contains("np-expanded") && bar.offsetHeight > 0) {
        document.documentElement.style.setProperty("--mini-h", `${bar.offsetHeight}px`);
      }
    };
    if (typeof ResizeObserver === "function") new ResizeObserver(measure).observe(bar);
    phoneQuery.addEventListener("change", measure);
  }
  followLongPress();
  followSheetDrag();
  followBackButton();
  phoneQuery.addEventListener("change", () => {
    if (!isPhone()) closeNowPlaying(true);
  });
}
