/**
 * Context menus, after Spotify's: right-click a song — a row, a card, an entry in the queue,
 * the song in the player bar — a playlist, or a search result, for what can be done with it.
 * The "⋯" buttons open the same menus under themselves. On a phone (a long press, the "⋯")
 * each menu is an action sheet from the bottom instead (mobile.ts finds the long press).
 *
 * Every item is an ordinary data-action button, so picking one runs main.ts's handler, as
 * the row's own buttons do. Only "Add to playlist" acts here: it opens the account's
 * playlists beside the menu (on a phone, the playlist picker dialog).
 *
 * Text fields and links keep the browser's own menu, and Shift + right-click shows it anywhere.
 */
import type { Playlist, SearchResult } from "../../server/src/types.ts";
import { coverUrl, type Track } from "./api.ts";
import { isCached, isQueued, listDownloadState, manifestPlaylist } from "./offline.ts";
import { isPreviewing } from "./preview.ts";
import { placeAtPoint, placeBeside, placeUnder } from "./placement.ts";
import { getState, subscribe } from "./store.ts";
import { filterWords, textMatches } from "./text-filter.ts";
import { defaultDesc, sortDirectionLabel, sortLabel, TRACK_SORT_KEYS } from "../../server/src/track-sort.ts";
import { esc, icon, sleepLeft } from "./ui.ts";
import { coverArt } from "./covers.ts";
import { isUploadedCover } from "./cover-gen.ts";
import { SEPARATOR, trackMenuEntries, type MenuEntry, type MenuItem, type TrackPlace } from "./track-menu.ts";

interface Menu {
  /** what the phone's sheet shows on top: a cover, a title, a line under it */
  head: { art: string; title: string; sub: string };
  entries: MenuEntry[];
}

// ---------------------------------------------------------------- what is in each menu

function cover(url: string | null, name: string): string {
  return url
    ? `<img class="art art-sm" src="${esc(url)}" alt="" />`
    : `<div class="art art-sm art-fallback">${esc(name.slice(0, 1).toUpperCase())}</div>`;
}

/** Where a song stands on this device: downloaded, waiting for its download, or neither. */
function onDevice(id: number): Pick<TrackPlace, "stored" | "queued"> {
  return { stored: isCached(id), queued: isQueued(id) };
}

function trackMenu(track: Track, place: TrackPlace = {}): Menu {
  const entries = trackMenuEntries(track, { ...onDevice(track.id), ...place });
  return {
    head: { art: cover(coverUrl(track), track.title), title: track.title, sub: [track.artist || "Unknown artist", track.album].filter(Boolean).join(" · ") },
    entries,
  };
}

/**
 * A playlist's download entry, as its page's Download button: stop while its songs download,
 * remove once every one is here, else download them all. Its songs as the open page or the
 * offline manifest know them; unknown, "Download all" (main.ts fetches them).
 */
function playlistDownloadEntry(id: number, tracks: readonly Track[] | null): MenuItem {
  const state = tracks ? listDownloadState(tracks, isCached, isQueued) : null;
  if (state && state.queued > 0) return { label: "Stop downloading", icon: "close", action: "cancel-playlist-downloads", data: { id } };
  if (state && state.total > 0 && state.stored === state.total) {
    return { label: "Remove downloads", icon: "cloudOff", action: "remove-playlist-downloads", data: { id } };
  }
  return { label: "Download all", icon: "download", action: "download-playlist", data: { id } };
}

function playlistMenu(playlist: Playlist): Menu {
  const id = playlist.id;
  const entries: MenuEntry[] = [];
  if (playlist.trackCount > 0) {
    const open = getState().currentPlaylist;
    const tracks = open?.playlist.id === id ? open.tracks : (manifestPlaylist(id)?.tracks ?? null);
    entries.push(
      { label: "Play", icon: "play", action: "play-all", data: { source: "playlist", id } },
      { label: "Shuffle play", icon: "shuffle", action: "shuffle-play", data: { source: "playlist", id } },
      SEPARATOR,
      { label: "Play next", icon: "queue", action: "queue-next-playlist", data: { id } },
      { label: "Add to queue", icon: "queueAdd", action: "queue-add-playlist", data: { id } },
      SEPARATOR,
      playlistDownloadEntry(id, tracks),
      SEPARATOR,
    );
  }
  // ---- friends & sharing ----
  if (playlist.readOnly) {
    // someone else's: follow or leave it, or keep a copy of your own
    entries.push(
      playlist.following
        ? { label: "Unfollow", icon: "close", action: "fr-unfollow", data: { id } }
        : { label: "Follow", icon: "plus", action: "fr-follow", data: { id } },
      { label: "Save a copy", icon: "download", action: "fr-copy", data: { id } },
    );
  } else {
    entries.push(
      { label: "Share…", icon: "person", action: "fr-share", data: { id }, hint: playlist.visibility === "private" ? undefined : playlist.visibility === "friends" ? "Friends" : "Everyone" },
      { label: "Rename", icon: "edit", action: "rename-playlist", data: { id } },
      { label: "Change cover", icon: "addImage", action: "change-playlist-cover", data: { id } },
      ...(isUploadedCover(playlist.coverUrl)
        ? [{ label: "Reset cover", icon: "refresh", action: "reset-playlist-cover", data: { id } }]
        : []),
      { label: "Delete playlist", icon: "trash", action: "delete-playlist", data: { id }, danger: true },
    );
  }
  const songs = `${playlist.trackCount} song${playlist.trackCount === 1 ? "" : "s"}`;
  return { head: { art: coverArt(playlist.coverUrl, playlist.name, "art art-sm"), title: playlist.name, sub: `${playlist.owner ? `By ${playlist.owner.name}` : "Playlist"} · ${songs}` }, entries };
}

/**
 * A search result's menu. One not in the library can be listened to first (preview.ts),
 * downloaded, or added to a playlist, which downloads it into the playlist.
 */
function resultMenu(result: SearchResult): Menu {
  const head = { art: cover(result.thumbnailUrl, result.title), title: result.title, sub: result.artist || result.channel || "" };
  if (!result.downloaded || !result.trackId) {
    const video = result.videoId;
    const playing = isPreviewing(video);
    return {
      head,
      entries: [
        { label: playing ? "Pause" : "Play", icon: playing ? "pause" : "play", action: "preview-video", data: { video }, hint: playing ? undefined : "Not downloaded" },
        { label: "Download", icon: "download", action: "download-video", data: { video } },
        SEPARATOR,
        { label: "Add to playlist", icon: "plus", action: "add-to-playlist", data: { video }, playlists: true },
      ],
    };
  }
  const id = result.trackId;
  return {
    head,
    entries: [
      { label: "Play", icon: "play", action: "play-track", data: { id } },
      { label: "Play next", icon: "queue", action: "queue-next", data: { id } },
      { label: "Add to queue", icon: "queueAdd", action: "queue-add", data: { id } },
      SEPARATOR,
      { label: "Add to playlist", icon: "plus", action: "add-to-playlist", data: { id }, playlists: true },
    ],
  };
}

function sortHead(sub: string): Menu["head"] {
  return { art: `<div class="art art-sm art-fallback">${icon("sort")}</div>`, title: "Sort by", sub };
}

/**
 * The open playlist's "Sort by", as Spotify's: its own order or a field; the field in use is
 * ticked and picking it again turns it round. Sorted, its order can be kept as the playlist's own.
 */
function playlistSortMenu(playlist: Playlist): Menu {
  const id = playlist.id;
  const sort = getState().playlistSorts[id];
  const entries: MenuEntry[] = [
    { label: "Custom order", icon: sort ? "" : "check", action: "sort-playlist", data: { id, by: "custom" }, checked: !sort },
    ...TRACK_SORT_KEYS.map((by): MenuItem => {
      const on = sort?.by === by;
      return { label: sortLabel(by), icon: on ? "check" : "", action: "sort-playlist", data: { id, by }, checked: on, hint: on ? sortDirectionLabel(sort) : undefined };
    }),
  ];
  if (sort) entries.push(SEPARATOR, { label: "Keep this order", icon: "edit", action: "save-playlist-sort", data: { id } });
  return { head: sortHead(playlist.name), entries };
}

/** The queue drawer's "Sort": the songs that come next, sorted once (the server reorders them). */
function queueSortMenu(): Menu {
  return {
    head: sortHead("The songs that come next"),
    entries: [
      ...TRACK_SORT_KEYS.map((by): MenuItem => ({
        label: sortLabel(by),
        icon: "",
        action: "sort-queue",
        data: { by },
        hint: sortDirectionLabel({ by, desc: defaultDesc(by) }),
      })),
      SEPARATOR,
      { label: "Reverse order", icon: "swap", action: "sort-queue", data: { by: "reverse" } },
    ],
  };
}

/** A track the UI is showing, wherever it is listed. */
function findTrack(id: number): Track | undefined {
  const state = getState();
  const lists: Track[][] = [
    state.currentPlaylist?.tracks ?? [],
    state.library,
    state.searchLibrary,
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

/** What can have a menu: a right-click, a long press (mobile.ts) or a "⋯" on (or in) one of these opens it. */
export const MENU_TARGETS = [
  '[data-action="now-playing-menu"]',
  "#playerbar .pb-left",
  "#queue .queue-row[data-index]",
  '[data-action="open-playlist"][data-id]',
  '[data-action="playlist-menu"][data-id]',
  ".result-row[data-video]",
  "#view .track-row[data-id]",
  '#view .card[data-action="play-track"][data-id]',
  '[data-action="track-menu"][data-id]',
].join(", ");

/** The menu for what `target` is in; null when it has none (the browser's menu then shows). */
function menuFor(target: Element): Menu | null {
  const state = getState();
  if (target.closest('[data-action="queue-sort-menu"]')) return queueSortMenu();
  const sorting = target.closest<HTMLElement>('[data-action="sort-menu"][data-id]');
  if (sorting) {
    const open = state.currentPlaylist?.playlist;
    return open && open.id === Number(sorting.dataset.id) ? playlistSortMenu(open) : null;
  }
  if (target.closest('[data-action="now-playing-menu"], #playerbar .pb-left')) {
    const track = state.player?.track;
    return track ? trackMenu(track, { playing: true, sleep: sleepLeft(state.player) ?? "" }) : null;
  }
  const queued = target.closest<HTMLElement>("#queue .queue-row[data-index]");
  if (queued) {
    const index = Number(queued.dataset.index);
    const item = state.player?.queue.find((q) => q.index === index);
    return item ? trackMenu(item.track, { queueIndex: index, current: queued.classList.contains("current") }) : null;
  }
  const list = target.closest<HTMLElement>('[data-action="open-playlist"][data-id], [data-action="playlist-menu"][data-id]');
  if (list) {
    const id = Number(list.dataset.id);
    const open = state.currentPlaylist?.playlist;
    const playlist = state.playlists.find((p) => p.id === id) ?? (open?.id === id ? open : undefined);
    return playlist ? playlistMenu(playlist) : null;
  }
  const result = target.closest<HTMLElement>(".result-row[data-video]");
  if (result) {
    const found = state.searchResults.find((r) => r.videoId === result.dataset.video);
    return found ? resultMenu(found) : null;
  }
  const row = target.closest<HTMLElement>('#view .track-row[data-id], #view .card[data-action="play-track"][data-id], [data-action="track-menu"][data-id]');
  if (row) {
    const track = findTrack(Number(row.dataset.id));
    if (!track) return null;
    const page = row.closest<HTMLElement>("[data-playlist-id]");
    // a playlist that is someone else's has no "Remove from playlist"
    const playlist = page?.dataset.readonly ? undefined : (page?.dataset.playlistId ?? row.dataset.playlist);
    return trackMenu(track, {
      playlistId: playlist ? Number(playlist) : undefined,
      inList: row.closest('[data-action="play-from-row"]') !== null,
    });
  }
  return null;
}

/** No separator first, last, or twice in a row (an entry left out can leave one so). */
function tidy(entries: MenuEntry[]): MenuEntry[] {
  return entries.filter((entry, i) => entry !== SEPARATOR || (i > 0 && i < entries.length - 1 && entries[i + 1] !== SEPARATOR));
}

function dataAttrs(data: MenuItem["data"]): string {
  return Object.entries(data ?? {})
    .map(([key, value]) => ` data-${key}="${esc(value)}"`)
    .join("");
}

function hintHtml(item: MenuItem): string {
  return item.hint ? `<span class="ctx-hint small muted">${esc(item.hint)}</span>` : "";
}

// ---------------------------------------------------------------- the phone's action sheet

function openSheet(menu: Menu): void {
  const host = document.getElementById("modal");
  if (!host) return;
  // a sheet has no room for a second list beside it: "Add to playlist" opens the picker dialog
  const items = tidy(menu.entries)
    .filter((entry): entry is MenuItem => entry !== SEPARATOR)
    .map(
      (item) =>
        `<li><button class="sheet-item${item.danger ? " danger" : ""}${item.checked ? " checked" : ""}" data-action="${item.action}"${dataAttrs(item.data)}>${icon(item.icon)}<span>${esc(item.label)}</span>${hintHtml(item)}</button></li>`,
    )
    .join("");
  host.classList.add("open");
  host.innerHTML = `
    <div class="modal-card action-sheet" role="dialog" aria-label="${esc(menu.head.title)}">
      <div class="sheet-track">
        ${menu.head.art}
        <div class="col-main">
          <div class="t-title">${esc(menu.head.title)}</div>
          <div class="t-artist small muted">${esc(menu.head.sub)}</div>
        </div>
      </div>
      <ul class="sheet-list">${items}</ul>
      <button class="btn ghost block" data-action="close-modal">Cancel</button>
    </div>`;
}

/** A long press on a phone (mobile.ts): the sheet for what was pressed. False when it has none. */
export function openMenuFor(target: Element): boolean {
  const menu = menuFor(target);
  if (menu) openSheet(menu);
  return !!menu;
}

// ---------------------------------------------------------------- the floating menu (wider screens)

/** The phone layout's breakpoint (mobile.ts, styles.css): sheets there, floating menus above it. */
const phoneQuery = window.matchMedia("(max-width: 767px)");

let open: {
  layer: HTMLElement;
  main: HTMLElement;
  /** the playlists beside "Add to playlist", while open */
  sub: HTMLElement | null;
  subOwner: HTMLElement | null;
  /** what the menu is for (lit while it is open: the row, or the "⋯" itself) */
  target: Element | null;
  /** the "⋯" that opened it: pressing it again closes it */
  opener: HTMLElement | null;
  /** focus goes back here when Escape closes the menu */
  restore: HTMLElement | null;
  timer: number;
} | null = null;

function viewport(): { width: number; height: number } {
  return { width: window.innerWidth, height: window.innerHeight };
}

function itemHtml(entry: MenuEntry): string {
  if (entry === SEPARATOR) return `<div class="ctx-sep" role="separator"></div>`;
  const label = `${icon(entry.icon)}<span class="ctx-label">${esc(entry.label)}</span>`;
  if (entry.playlists) {
    return `<button class="ctx-item" role="menuitem" aria-haspopup="menu" aria-expanded="false" data-sub="playlists"${dataAttrs(entry.data)}>${label}<span class="ctx-chevron">${icon("chevronRight")}</span></button>`;
  }
  if (entry.checked !== undefined) {
    return `<button class="ctx-item${entry.checked ? " checked" : ""}" role="menuitemradio" aria-checked="${entry.checked}" data-action="${entry.action}"${dataAttrs(entry.data)}>${label}${hintHtml(entry)}</button>`;
  }
  return `<button class="ctx-item${entry.danger ? " danger" : ""}" role="menuitem" data-action="${entry.action}"${dataAttrs(entry.data)}>${label}${hintHtml(entry)}</button>`;
}

interface FloatOptions {
  /** opened from the keyboard: the first item takes focus */
  keyboard?: boolean;
  target?: Element | null;
  opener?: HTMLElement | null;
}

function openFloating(menu: Menu, at: { x: number; y: number } | Element, { keyboard = false, target = null, opener = null }: FloatOptions = {}): void {
  const layer = document.getElementById("ctxmenu");
  if (!layer) return;
  closeMenu();
  const restore = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
  layer.innerHTML = `<div class="ctx-menu" role="menu" tabindex="-1" aria-label="${esc(menu.head.title)}">${tidy(menu.entries).map(itemHtml).join("")}</div>`;
  layer.hidden = false;
  const main = layer.firstElementChild as HTMLElement;
  const size = { width: main.offsetWidth, height: main.offsetHeight };
  const spot = at instanceof Element ? placeUnder(at.getBoundingClientRect(), size, viewport()) : placeAtPoint(at.x, at.y, size, viewport());
  main.style.left = `${spot.left}px`;
  main.style.top = `${spot.top}px`;
  target?.classList.add("menu-open");
  open = { layer, main, sub: null, subOwner: null, target, opener, restore, timer: 0 };
  // opened from the keyboard, the first item takes focus (and shows it); by mouse, the menu
  // itself, so the arrow keys still work without an item lighting up
  if (keyboard) itemsOf(main)[0]?.focus();
  else main.focus({ preventScroll: true });
}

export function closeMenu(): void {
  if (!open) return;
  window.clearTimeout(open.timer);
  open.target?.classList.remove("menu-open");
  open.layer.hidden = true;
  // the picked item's click is still on its way to main.ts: its button keeps its data-* detached
  open.layer.innerHTML = "";
  open = null;
}

/** The items of a panel that can take focus now (the playlist filter hides some). */
function itemsOf(panel: Element): HTMLElement[] {
  return [...panel.querySelectorAll<HTMLElement>(".ctx-item")].filter((item) => !item.hidden);
}

/** "Add to playlist ›": songs of the library (`data-tracks`), or a search result (`data-video`, downloaded into it). */
function playlistsPanel(owner: HTMLElement): string {
  const playlists = getState().playlists;
  const what = owner.dataset.video ? `data-video="${esc(owner.dataset.video)}"` : `data-tracks="${esc(owner.dataset.id ?? "")}"`;
  return `
    ${
      playlists.length > 6
        ? `<label class="ctx-find">${icon("search")}<input type="search" placeholder="Find a playlist" aria-label="Find a playlist" autocomplete="off" spellcheck="false" /></label>`
        : ""
    }
    <button class="ctx-item" role="menuitem" data-action="new-playlist-with" ${what}>${icon("plus")}<span class="ctx-label">New playlist</span></button>
    ${playlists.length > 0 ? `<div class="ctx-sep" role="separator"></div>` : ""}
    <div class="ctx-scroll">
      ${playlists
        .map(
          (p) =>
            `<button class="ctx-item" role="menuitem" data-action="pick-playlist" data-id="${p.id}" ${what} data-name="${esc(p.name)}">${icon("playlists")}<span class="ctx-label">${esc(p.name)}</span></button>`,
        )
        .join("")}
      <p class="ctx-none small muted" hidden>No playlist by that name</p>
    </div>`;
}

function openSub(owner: HTMLElement, focus = false): void {
  if (!open) return;
  window.clearTimeout(open.timer);
  if (open.subOwner === owner) {
    if (focus && open.sub) (open.sub.querySelector<HTMLElement>("input") ?? itemsOf(open.sub)[0])?.focus();
    return;
  }
  closeSub();
  const sub = document.createElement("div");
  sub.className = "ctx-menu ctx-sub";
  sub.setAttribute("role", "menu");
  sub.setAttribute("aria-label", "Add to playlist");
  sub.tabIndex = -1;
  sub.innerHTML = playlistsPanel(owner);
  open.layer.appendChild(sub);
  const spot = placeBeside(owner.getBoundingClientRect(), open.main.getBoundingClientRect(), { width: sub.offsetWidth, height: sub.offsetHeight }, viewport());
  sub.style.left = `${spot.left}px`;
  sub.style.top = `${spot.top}px`;
  owner.setAttribute("aria-expanded", "true");
  owner.classList.add("open");
  open.sub = sub;
  open.subOwner = owner;
  // the filter, when there is one, takes the typing at once
  const find = sub.querySelector<HTMLElement>("input");
  if (find) find.focus({ preventScroll: true });
  else if (focus) itemsOf(sub)[0]?.focus();
}

function closeSub(focusOwner = false): void {
  if (!open?.sub) return;
  const owner = open.subOwner;
  open.sub.remove();
  open.sub = null;
  open.subOwner = null;
  owner?.setAttribute("aria-expanded", "false");
  owner?.classList.remove("open");
  if (focusOwner) owner?.focus();
}

/** Arrow keys: the next (or previous) item of the panel, round the ends. */
function moveFocus(panel: HTMLElement, step: 1 | -1 | "first" | "last"): void {
  const items = itemsOf(panel);
  if (items.length === 0) return;
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next =
    step === "first" ? 0 : step === "last" ? items.length - 1 : at === -1 ? (step === 1 ? 0 : items.length - 1) : (at + step + items.length) % items.length;
  items[next]?.focus();
}

function filterPlaylists(input: HTMLInputElement): void {
  const sub = input.closest(".ctx-sub");
  if (!sub) return;
  const words = filterWords(input.value);
  let shown = 0;
  sub.querySelectorAll<HTMLElement>('.ctx-scroll [data-action="pick-playlist"]').forEach((item) => {
    const match = textMatches(item.dataset.name ?? "", words);
    item.hidden = !match;
    if (match) shown++;
  });
  const none = sub.querySelector<HTMLElement>(".ctx-none");
  if (none) none.hidden = shown > 0;
}

export function installMenus(): void {
  const layer = document.getElementById("ctxmenu");
  if (!layer) return;

  document.addEventListener("contextmenu", (event) => {
    const target = event.target as Element;
    if (open?.layer.contains(target)) {
      event.preventDefault();
      return;
    }
    // a phone's long press is mobile.ts's (the sheet); Shift asks for the browser's own menu
    if (event.shiftKey || phoneQuery.matches) return;
    if (target.closest("input, textarea, select, a[href], [contenteditable='true']")) return;
    const menu = menuFor(target);
    if (!menu) return;
    event.preventDefault();
    const element = target.closest(MENU_TARGETS);
    // the keyboard's context-menu key on a focused button has no pointer position
    const keyboard = event.clientX === 0 && event.clientY === 0 && !!element;
    openFloating(menu, keyboard ? (element as Element) : { x: event.clientX, y: event.clientY }, { keyboard, target: element });
  });

  // the "⋯" buttons: under themselves on wider screens, the sheet on a phone; a second press closes
  document.addEventListener("click", (event) => {
    const button = (event.target as Element).closest<HTMLElement>(
      '[data-action="track-menu"], [data-action="result-menu"], [data-action="playlist-menu"], [data-action="now-playing-menu"], [data-action="sort-menu"], [data-action="queue-sort-menu"]',
    );
    if (!button) return;
    event.preventDefault();
    const menu = menuFor(button);
    if (!menu) return;
    if (phoneQuery.matches) {
      openSheet(menu);
      return;
    }
    if (open?.opener === button) {
      closeMenu();
      return;
    }
    const target = button.closest(".track-row, .result-row") ?? button;
    openFloating(menu, button, { keyboard: event.detail === 0, target, opener: button });
  });

  // picking an item: the menu goes, and the click goes on to main.ts's handler
  layer.addEventListener("click", (event) => {
    const item = (event.target as Element).closest<HTMLElement>(".ctx-item");
    if (!item) return;
    if (item.dataset.sub) {
      openSub(item, event.detail === 0);
      return;
    }
    if (item.dataset.action) closeMenu();
  });

  // hovering "Add to playlist" opens the playlists; hovering another item closes them again —
  // after a moment, so a diagonal path to them over the next item does not
  layer.addEventListener("pointerover", (event) => {
    if (!open || (event as PointerEvent).pointerType === "touch") return;
    const item = (event.target as Element).closest<HTMLElement>(".ctx-item");
    if (!item || item.closest(".ctx-sub")) {
      if (item) window.clearTimeout(open.timer);
      return;
    }
    if (item === open.subOwner) {
      window.clearTimeout(open.timer);
      return;
    }
    window.clearTimeout(open.timer);
    if (item.dataset.sub) open.timer = window.setTimeout(() => openSub(item), 150);
    else if (open.sub) open.timer = window.setTimeout(() => closeSub(), 300);
  });

  layer.addEventListener("input", (event) => {
    if (event.target instanceof HTMLInputElement) filterPlaylists(event.target);
  });

  // while a menu is open the keyboard is the menu's: the player's shortcuts (space, the arrows,
  // Escape closing a dialog) wait — capture, ahead of main.ts
  document.addEventListener(
    "keydown",
    (event) => {
      if (!open) return;
      const active = document.activeElement as HTMLElement | null;
      const panel = (active?.closest<HTMLElement>(".ctx-menu") ?? open.main) as HTMLElement;
      const inFind = active instanceof HTMLInputElement;
      const take = () => {
        event.preventDefault();
        event.stopImmediatePropagation();
      };
      switch (event.key) {
        case "Escape":
          take();
          if (open.sub && panel === open.sub) closeSub(true);
          else {
            const back = open.restore;
            closeMenu();
            back?.focus({ preventScroll: true });
          }
          return;
        case "Tab":
          closeMenu();
          return;
        case "ArrowDown":
        case "ArrowUp":
          take();
          moveFocus(panel, event.key === "ArrowDown" ? 1 : -1);
          return;
        case "Home":
        case "End":
          if (inFind) break;
          take();
          moveFocus(panel, event.key === "Home" ? "first" : "last");
          return;
        case "ArrowRight":
          if (inFind) break;
          take();
          if (active?.dataset.sub) openSub(active, true);
          return;
        case "ArrowLeft":
          if (inFind) break;
          take();
          if (panel === open.sub) closeSub(true);
          return;
        case "Enter":
          if (!inFind) break;
          // Enter in "Find a playlist": the first playlist it leaves
          take();
          itemsOf(panel).find((item) => item.dataset.action === "pick-playlist")?.click();
          return;
      }
      // Enter / space press the focused item natively; nothing else may reach the player
      event.stopImmediatePropagation();
    },
    true,
  );

  // a press anywhere else, the page scrolling or resizing, the window losing focus: it closes
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (!open) return;
      const target = event.target as Node;
      if (open.layer.contains(target) || open.opener?.contains(target)) return;
      closeMenu();
    },
    true,
  );
  document.addEventListener(
    "scroll",
    (event) => {
      if (open && !open.layer.contains(event.target as Node)) closeMenu();
    },
    true,
  );
  window.addEventListener("resize", closeMenu);
  window.addEventListener("blur", closeMenu);
  subscribe((_state, changed) => {
    if (changed.has("view")) closeMenu();
  });
}
