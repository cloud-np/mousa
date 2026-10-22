/**
 * The phone layout (≤ 767 px), modelled on Spotify's mobile app:
 *
 * - a bottom tab bar (Home, Discover, Search, Your Library) instead of the sidebar, which
 *   shrinks to a top bar holding the account avatar and the view's title;
 * - the player bar becomes a mini player docked above the tabs; tapping (or swiping it up)
 *   opens it as a full-screen Now Playing sheet — the same element and the same controls
 *   (#seek, data-action="toggle" …), only laid out differently, so nothing is duplicated;
 *   the chevron, Escape or a swipe down closes it;
 * - track rows get a "⋯" button and a long press that open an action sheet (play next, add
 *   to queue / playlist, remove, delete) instead of the desktop's hover buttons.
 *
 * The actions on the sheet are the ordinary data-action buttons, handled by main.ts. Wider
 * screens never see any of this: the CSS keeps it hidden and the handlers check isPhone().
 */
import { coverUrl, type Track } from "./api.ts";
import { jobWorking } from "./imports.ts";
import { getState, subscribe, type AppState, type StateKey } from "./store.ts";
import { closeModal, esc, icon, setHtml } from "./ui.ts";

const phoneQuery = window.matchMedia("(max-width: 767px)");
export const isPhone = (): boolean => phoneQuery.matches;

/** The views under the Your Library tab (with a back arrow to it, except the tab's own). */
const LIBRARY_VIEWS = new Set(["playlists", "playlist", "library", "import", "downloads"]);
const SUB_VIEWS = new Set(["playlist", "library", "import", "downloads"]);

const TABS: { view: string; label: string; icon: string }[] = [
  { view: "home", label: "Home", icon: "home" },
  { view: "discover", label: "Discover", icon: "explore" },
  { view: "search", label: "Search", icon: "search" },
  { view: "playlists", label: "Your Library", icon: "library" },
];

function greeting(): string {
  const hour = new Date().getHours();
  if (hour < 5) return "Good night";
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}

const TITLES: Record<string, () => string> = {
  home: greeting,
  discover: () => "Discover",
  search: () => "Search",
  playlists: () => "Your Library",
  library: () => "All songs",
  import: () => "Import",
  downloads: () => "Downloads",
  // the playlist's own header says its name
  playlist: () => "",
};

// ---------------------------------------------------------------- tab bar + top bar

function renderTabBar(state: AppState): void {
  const bar = document.getElementById("tabbar");
  if (!bar) return;
  const active = LIBRARY_VIEWS.has(state.view) ? "playlists" : state.view;
  const busy = state.importJobs.filter(jobWorking).length + state.downloadsActive > 0;
  setHtml(
    bar,
    TABS.map(
      (tab) => `
      <button class="tab ${active === tab.view ? "active" : ""}" data-action="set-view" data-view="${tab.view}"
              ${active === tab.view ? 'aria-current="page"' : ""}>
        <span class="tab-icon">${icon(tab.icon)}${tab.view === "playlists" && busy ? `<span class="tab-dot" aria-label="working"></span>` : ""}</span>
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
  const back = SUB_VIEWS.has(view)
    ? `<button class="icon-btn topbar-back" data-action="set-view" data-view="playlists" aria-label="Back to Your Library">${icon("back")}</button>`
    : "";
  const actions =
    view === "playlists"
      ? `<button class="icon-btn" data-action="create-playlist-prompt" title="New playlist" aria-label="New playlist">${icon("plus")}</button>`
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
}

export function closeNowPlaying(immediately = false): void {
  const bar = playerBar();
  if (!bar || !npOpen) return;
  npOpen = false;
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

/** Swipe the sheet down to close it, or the mini player up to open it. */
function followSwipes(bar: HTMLElement): void {
  let drag: { y0: number; t0: number; dy: number; open: boolean } | null = null;
  bar.addEventListener(
    "touchstart",
    (event) => {
      if (!isPhone() || event.touches.length !== 1) return;
      // a slider keeps its own drag
      if ((event.target as Element).closest("input")) return;
      drag = { y0: event.touches[0]!.clientY, t0: performance.now(), dy: 0, open: npOpen };
    },
    { passive: true },
  );
  bar.addEventListener(
    "touchmove",
    (event) => {
      if (!drag || !drag.open) {
        if (drag) drag.dy = event.touches[0]!.clientY - drag.y0;
        return;
      }
      drag.dy = Math.max(0, event.touches[0]!.clientY - drag.y0);
      if (drag.dy > 4) {
        bar.style.transition = "none";
        bar.style.transform = `translateY(${drag.dy}px)`;
      }
    },
    { passive: true },
  );
  const end = (cancelled: boolean) => {
    if (!drag) return;
    const { dy, t0, open } = drag;
    drag = null;
    const speed = Math.abs(dy) / Math.max(1, performance.now() - t0);
    if (!open) {
      if (!cancelled && dy < -30) openNowPlaying();
      return;
    }
    if (!cancelled && (dy > 120 || (dy > 30 && speed > 0.5))) {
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

// ---------------------------------------------------------------- track action sheet

function findTrack(id: number): Track | undefined {
  const state = getState();
  const lists: Track[][] = [
    state.currentPlaylist?.tracks ?? [],
    state.library,
    state.home.tracks,
    state.recent,
    (state.player?.queue ?? []).map((item) => item.track),
    state.player?.track ? [state.player.track] : [],
  ];
  for (const list of lists) {
    const track = list.find((t) => t.id === id);
    if (track) return track;
  }
  return undefined;
}

export function openTrackMenu(id: number, playlistId?: number): void {
  const track = findTrack(id);
  const host = document.getElementById("modal");
  if (!track || !host) return;
  const url = coverUrl(track);
  const cover = url
    ? `<img class="art art-sm" src="${esc(url)}" alt="" />`
    : `<div class="art art-sm art-fallback">${esc(track.title.slice(0, 1).toUpperCase())}</div>`;
  const item = (action: string, iconName: string, label: string, extra = "", cls = "") =>
    `<li><button class="sheet-item ${cls}" data-action="${action}" data-id="${track.id}"${extra}>${icon(iconName)}<span>${esc(label)}</span></button></li>`;
  host.classList.add("open");
  host.innerHTML = `
    <div class="modal-card action-sheet" role="dialog" aria-label="${esc(track.title)}">
      <div class="sheet-track">
        ${cover}
        <div class="col-main">
          <div class="t-title">${esc(track.title)}</div>
          <div class="t-artist small muted">${esc(track.artist || "Unknown artist")}${track.album ? ` · ${esc(track.album)}` : ""}</div>
        </div>
      </div>
      <ul class="sheet-list">
        ${item("queue-next", "queue", "Play next")}
        ${item("queue-add", "queueAdd", "Add to queue")}
        ${item("add-to-playlist", "plus", "Add to playlist")}
        ${playlistId ? item("remove-from-playlist", "close", "Remove from this playlist", ` data-playlist="${playlistId}"`) : ""}
        ${track.artist ? item("play-artist", "person", `Play ${track.artist}`, ` data-artist="${esc(track.artist)}"`) : ""}
        ${track.readOnly ? "" : item("delete-track", "trash", "Delete from library", "", "danger")}
      </ul>
      <button class="btn ghost block" data-action="close-modal">Cancel</button>
    </div>`;
}

/**
 * Long-pressing a track row (or a card) opens its action sheet. The click that follows the
 * press must not also play the track, so it is swallowed.
 */
function followLongPress(): void {
  const SELECTOR = '#view .track-row[data-id], #view .card[data-action="play-track"][data-id]';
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
      if (target.closest("button:not(.track-row):not(.card), input, select, textarea")) return;
      const row = target.closest<HTMLElement>(SELECTOR);
      if (!row) return;
      cancel();
      fired = false;
      start = { x: event.touches[0]!.clientX, y: event.touches[0]!.clientY };
      timer = window.setTimeout(() => {
        fired = true;
        timer = 0;
        navigator.vibrate?.(8);
        const list = row.closest<HTMLElement>("[data-playlist-id]");
        openTrackMenu(Number(row.dataset.id), list ? Number(list.dataset.playlistId) : undefined);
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
    if (has("view", "importJobs", "downloadsActive")) renderTabBar(state);
    if (has("view", "currentPlaylist")) renderTopBar(state);
    if (has("player") && npOpen) paintArtBackground();
    // a new view under the sheet: the sheet steps aside (a tab was tapped through it)
    if (changed?.has("view") && npOpen) closeNowPlaying(true);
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
    if (action === "track-menu" && actionEl) {
      event.preventDefault();
      openTrackMenu(Number(actionEl.dataset.id), actionEl.dataset.playlist ? Number(actionEl.dataset.playlist) : undefined);
      return;
    }
    // a tap on the mini player (anywhere but its buttons) opens Now Playing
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
  phoneQuery.addEventListener("change", () => {
    if (!isPhone()) closeNowPlaying(true);
  });
}
