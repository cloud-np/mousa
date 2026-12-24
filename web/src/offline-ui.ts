/**
 * The offline side of the UI: the "you're offline" strip, the "downloaded" and "waiting to
 * download" marks on track rows, a playlist's Download button, and the "Downloads on this
 * device" panel in the account dialog.
 *
 * Self-installing: importing this module wires its own click handler (the `offline-*`
 * actions, which main.ts's handler has no case for) and its offline.ts listener. Marks and
 * the Download button are updated in place, like the "current" highlight, so a finished
 * download never rebuilds the page someone is typing into — it only toggles classes.
 */
import type { Track } from "./api.ts";
import {
  cancelAllDownloads,
  isCached,
  isQueued,
  listDownloadState,
  offlineStats,
  offlineRevision,
  onOfflineChange,
  removeAllDownloads,
  requestPersistentStorage,
  retryDownloads,
  type ListDownloadState,
  type OfflineStats,
} from "./offline.ts";
import { getState, setState, toast, type AppState } from "./store.ts";
import { esc, fmtBytes, icon, setHtml } from "./ui.ts";

// ---------------------------------------------------------------- network strip

/**
 * Show or hide the strip above the app that says the server is out of reach. `waiting`: the
 * song that should play is not on this device, and starts by itself once the server is back.
 */
export function renderNetBar(reachable: boolean, waiting = false): void {
  const bar = document.getElementById("netbar");
  if (!bar) return;
  const text = waiting
    ? "<strong>Offline</strong> — this song isn't on this device. The music goes on by itself when the server is back."
    : "<strong>Offline</strong> — playing what's downloaded on this device. Changes sync when the server is back.";
  // filled only while shown, so the live region announces it when it appears
  setHtml(bar, reachable ? "" : `${icon("cloudOff")}<span>${text}</span>`);
  bar.classList.toggle("hidden", reachable);
  measureNetBar();
}

/**
 * The heights of the strip and of the server's own warning below it (both wrap on phones, and
 * are 0 while hidden): the page is that much shorter, so its end is not under the player bar.
 */
function measureNetBar(): void {
  const root = document.documentElement.style;
  root.setProperty("--net-h", `${document.getElementById("netbar")?.offsetHeight ?? 0}px`);
  root.setProperty("--banner-h", `${document.getElementById("banner")?.offsetHeight ?? 0}px`);
}

if (typeof ResizeObserver === "function") {
  const sizes = new ResizeObserver(measureNetBar);
  for (const id of ["netbar", "banner"]) {
    const bar = document.getElementById(id);
    if (bar) sizes.observe(bar);
  }
}
window.addEventListener("resize", measureNetBar);

// ---------------------------------------------------------------- downloaded marks

function markRow(row: HTMLElement, trackId: number, reachable: boolean): void {
  const known = Number.isFinite(trackId);
  const cached = known && isCached(trackId);
  row.classList.toggle("cached", cached);
  row.classList.toggle("queued", known && !cached && isQueued(trackId));
  // with the server out of reach only what is stored here can play
  row.classList.toggle("unavailable", !reachable && !cached);
}

/**
 * Mark the track rows and cards on screen (the view and the queue drawer) as downloaded or
 * waiting to download, or — while the server is out of reach — as unavailable, and bring the
 * open playlist's Download button up to date. In place: called after a redraw and whenever
 * the stored set, the queue or reachability changes.
 */
export function markOfflineRows(reachable: boolean): void {
  document
    .querySelectorAll<HTMLElement>('#view .track-row[data-id], #view .card[data-action="play-track"][data-id]')
    .forEach((row) => markRow(row, Number(row.dataset.id), reachable));
  document
    .querySelectorAll<HTMLElement>("#queue .queue-row[data-track]")
    .forEach((row) => markRow(row, Number(row.dataset.track), reachable));
  markPlaylistDownload();
}

/** The player bar's "playing from this device" mark, beside the artist. */
export function markPlayerCached(state: AppState): void {
  const left = document.querySelector("#playerbar .pb-left");
  const track = state.player?.track ?? null;
  left?.classList.toggle("cached", !!track && isCached(track.id));
}

// ---------------------------------------------------------------- a playlist's Download button

interface DownloadButton {
  /** what pressing it does (main.ts) */
  action: string;
  /** "busy" while its songs download, "on" once all of them are here */
  tone: string;
  iconName: string;
  label: string;
  /** the phone's icon-only button says only this beside the icon (the progress), if anything */
  short: string;
  title: string;
  disabled: boolean;
}

/** What a playlist's Download button does and says, from how its songs stand on this device. */
function downloadButtonFor(state: ListDownloadState): DownloadButton {
  if (state.queued > 0) {
    const progress = `${state.stored} / ${state.total}`;
    return {
      action: "cancel-playlist-downloads",
      tone: "busy",
      iconName: "download",
      label: `Downloading ${progress}`,
      short: progress,
      title: "Downloading to this device — press to stop",
      disabled: false,
    };
  }
  if (state.total > 0 && state.stored === state.total) {
    return {
      action: "remove-playlist-downloads",
      tone: "on",
      iconName: "offlinePin",
      label: "Downloaded",
      short: "",
      title: "Every song is on this device — press to remove them",
      disabled: false,
    };
  }
  return {
    action: "download-playlist",
    tone: "",
    iconName: "download",
    label: "Download all",
    short: "",
    title:
      state.total === 0
        ? "Nothing here to download"
        : state.stored > 0
          ? `${state.stored} of ${state.total} songs are on this device — download the rest`
          : "Download every song to this device",
    disabled: state.total === 0,
  };
}

function downloadButtonInner(button: DownloadButton): string {
  return `${icon(button.iconName)}<span class="dl-label">${esc(button.label)}</span>${
    button.short ? `<span class="dl-short">${esc(button.short)}</span>` : ""
  }`;
}

/** A playlist page's Download button, as its songs stand now (markPlaylistDownload keeps it so). */
export function playlistDownloadButton(playlistId: number, tracks: readonly Track[]): string {
  const button = downloadButtonFor(listDownloadState(tracks, isCached, isQueued));
  return `<button class="btn dl-button ${button.tone}" data-action="${button.action}" data-id="${playlistId}"
                  title="${esc(button.title)}" aria-label="${esc(button.label)}"${button.disabled ? " disabled" : ""}>${downloadButtonInner(button)}</button>`;
}

/** Bring the open playlist's Download button up to date, in place (a download finished, the queue moved). */
function markPlaylistDownload(): void {
  const element = document.querySelector<HTMLButtonElement>("#view .dl-button[data-id]");
  const open = getState().currentPlaylist;
  if (!element || !open || Number(element.dataset.id) !== open.playlist.id) return;
  const button = downloadButtonFor(listDownloadState(open.tracks, isCached, isQueued));
  element.dataset.action = button.action;
  element.className = `btn dl-button ${button.tone}`;
  element.title = button.title;
  element.setAttribute("aria-label", button.label);
  element.disabled = button.disabled;
  setHtml(element, downloadButtonInner(button));
}

// ---------------------------------------------------------------- account dialog panel

/** "Remove all downloads" asks first, in the panel itself (no browser dialog). */
let confirmingRemove = false;
let removing = false;

/** Draw the panel into the account dialog's #offline-panel (a freshly opened dialog). */
export function renderOfflinePanel(): void {
  const host = document.getElementById("offline-panel");
  if (!host) return;
  confirmingRemove = false;
  host.innerHTML = `
    <h3 class="small">${icon("offlinePin")}<span>Downloads on this device</span></h3>
    <p class="small muted">Downloaded songs play without the server. Download a whole playlist with Download all on its page, or one song from its menu (right-click it, or press and hold on a phone). Each song is stored once, whatever playlists it is in, and stays until you remove it.</p>
    <div id="offline-stats" class="offline-stats"></div>
    <div id="offline-current" class="offline-current"></div>
    <div id="offline-controls" class="offline-controls"></div>`;
  refreshOfflinePanel();
}

/**
 * Redraw the open panel's parts, each only when its markup changed: a progress tick moves
 * the bar and the byte count, and leaves the buttons (and a finger on one) alone.
 */
function refreshOfflinePanel(): void {
  if (!document.getElementById("offline-panel")) return;
  const stats = offlineStats();
  setHtml(document.getElementById("offline-stats"), statsHtml(stats));
  paintCurrent(document.getElementById("offline-current"), stats.downloading);
  setHtml(document.getElementById("offline-controls"), controlsHtml(stats));
}

/** Why downloading stopped, in plain words. */
function blockedLabel(reason: string | null): { text: string; tone: string } | null {
  switch (reason) {
    case null:
      return null;
    case "storage_full":
      return { text: "Storage is full", tone: "warn" };
    case "offline":
      return { text: "Waiting for the server", tone: "" };
    case "disabled":
      return { text: "This browser can't keep downloads", tone: "warn" };
    default:
      return { text: reason, tone: "" };
  }
}

function statsHtml(stats: OfflineStats): string {
  const songs = `${stats.cachedCount} song${stats.cachedCount === 1 ? "" : "s"}`;
  const room = stats.quotaBytes ? ` <span class="muted">of ${fmtBytes(stats.quotaBytes)} available</span>` : "";
  const todo =
    stats.queuedCount > 0
      ? `${stats.queuedCount} waiting to download`
      : stats.cachedCount === 0
        ? "Nothing downloaded yet"
        : "";
  const blocked = blockedLabel(stats.blockedReason);
  const status = [
    todo ? `<span>${esc(todo)}</span>` : "",
    blocked ? `<span class="pill ${blocked.tone}">${esc(blocked.text)}</span>` : "",
  ].join("");
  return `
    <div class="offline-summary"><strong>${songs}</strong> · ${fmtBytes(stats.cachedBytes)}${room}</div>
    ${status ? `<div class="offline-status small muted">${status}</div>` : ""}
    ${
      stats.blockedReason === "storage_full"
        ? `<p class="small muted">Remove some downloads, or free up space on this device and try again. Nothing is deleted to make room.</p>`
        : ""
    }`;
}

/** The download in progress: rebuilt when it is a different track, otherwise moved in place. */
function paintCurrent(host: HTMLElement | null, current: OfflineStats["downloading"]): void {
  if (!host) return;
  if (!current) {
    if (host.dataset.track) host.innerHTML = "";
    host.dataset.track = "";
    return;
  }
  if (host.dataset.track !== String(current.trackId)) {
    host.dataset.track = String(current.trackId);
    host.innerHTML = `
      <div class="offline-current-head small"><span class="muted">Downloading</span> ${esc(current.title)}</div>
      <div class="progress"><div class="progress-bar"></div></div>
      <div class="offline-bytes small muted"></div>`;
  }
  const known = current.totalBytes > 0;
  const ratio = known ? Math.min(1, current.receivedBytes / current.totalBytes) : 0;
  const bar = host.querySelector<HTMLElement>(".progress-bar");
  if (bar) bar.style.width = `${Math.max(2, ratio * 100).toFixed(1)}%`;
  const bytes = host.querySelector(".offline-bytes");
  if (bytes) {
    bytes.textContent = known
      ? `${fmtBytes(current.receivedBytes)} of ${fmtBytes(current.totalBytes)}`
      : fmtBytes(current.receivedBytes);
  }
}

function controlsHtml(stats: OfflineStats): string {
  const stop =
    stats.queuedCount > 0
      ? `<button class="btn small block" data-action="offline-stop">${icon("close")}<span>Stop downloading (${stats.queuedCount} left)</span></button>`
      : "";
  const retry =
    stats.blockedReason === "storage_full" ? `<button class="btn small block" data-action="offline-retry">${icon("refresh")}<span>Try again</span></button>` : "";

  // null: the browser cannot say (or keep) it, so there is nothing to offer
  const keep =
    stats.persisted === false
      ? `<button class="btn small block wrap" data-action="offline-persist">${icon("offlinePin")}<span>Keep downloads (don't let the browser clear them)</span></button>`
      : "";

  const count = `${stats.cachedCount} downloaded song${stats.cachedCount === 1 ? "" : "s"}`;
  const freed = fmtBytes(stats.cachedBytes);
  const remove = confirmingRemove
    ? `<div class="offline-confirm">
         <div class="small">
           Remove all ${count} from this device and free ${freed}? Your music on the server stays.
         </div>
         <div class="row gap">
           <button class="btn small danger" data-action="offline-remove-confirm">${icon("trash")}<span>Remove</span></button>
           <button class="btn small ghost" data-action="offline-remove-cancel">Cancel</button>
         </div>
       </div>`
    : `<button class="btn small danger block" data-action="offline-remove"${stats.cachedCount === 0 || removing ? " disabled" : ""}>${
        removing ? "Removing…" : "Remove all downloads"
      }</button>`;

  return `${stop}${retry}${keep}${remove}`;
}

// ---------------------------------------------------------------- wiring

// The panel's own controls. main.ts's click handler sees these too and has no case for them.
document.addEventListener("click", (event) => {
  const target = (event.target as Element | null)?.closest<HTMLElement>("[data-action]");
  const action = target?.dataset.action ?? "";
  if (!target || !action.startsWith("offline-")) return;
  event.preventDefault();

  switch (action) {
    case "offline-stop": {
      const stopped = cancelAllDownloads();
      toast(`Stopped — ${stopped} song${stopped === 1 ? "" : "s"} not downloaded`, "ok");
      refreshOfflinePanel();
      break;
    }
    case "offline-retry":
      retryDownloads();
      refreshOfflinePanel();
      break;
    case "offline-persist":
      // asked inside the click: Firefox prompts, and only for a user gesture
      void requestPersistentStorage().then(
        (kept) => {
          toast(
            kept
              ? "Downloads are kept on this device"
              : "The browser did not agree — it may still clear downloads when space runs low",
            kept ? "ok" : "info",
          );
          refreshOfflinePanel();
        },
        () => toast("Could not ask the browser to keep downloads", "error"),
      );
      break;
    case "offline-remove":
      confirmingRemove = true;
      refreshOfflinePanel();
      break;
    case "offline-remove-cancel":
      confirmingRemove = false;
      refreshOfflinePanel();
      break;
    case "offline-remove-confirm": {
      confirmingRemove = false;
      removing = true;
      // taken first: once removed there is nothing left to measure
      const freedBytes = offlineStats().cachedBytes;
      refreshOfflinePanel();
      void removeAllDownloads()
        .then(
          () => toast(`Removed every download, freeing ${fmtBytes(freedBytes)}`, "ok"),
          (err) => toast(`Remove downloads: ${(err as Error).message}`, "error"),
        )
        .finally(() => {
          removing = false;
          refreshOfflinePanel();
        });
      break;
    }
  }
});

/**
 * offline.ts reports every stored track, every queue change and every progress tick. At most
 * ~4 redraws a second: refresh the open panel, and bump `offlineRev` (the row marks and the
 * Download button follow it) only when the stored set or the queue really changed — a progress
 * tick must not re-mark every row. Running out of space is said once, as it happens.
 */
const REFRESH_MS = 250;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let lastRefresh = 0;
let markedRevision = offlineRevision();
let lastBlocked: string | null = null;
onOfflineChange(() => {
  if (refreshTimer !== null) return;
  refreshTimer = setTimeout(
    () => {
      refreshTimer = null;
      lastRefresh = Date.now();
      const revision = offlineRevision();
      if (revision !== markedRevision) {
        markedRevision = revision;
        setState({ offlineRev: getState().offlineRev + 1 });
      }
      const blocked = offlineStats().blockedReason;
      if (blocked === "storage_full" && lastBlocked !== "storage_full") {
        toast("This device is out of space — downloads stopped. Remove some downloads to make room", "error");
      }
      lastBlocked = blocked;
      refreshOfflinePanel();
    },
    Math.max(0, lastRefresh + REFRESH_MS - Date.now()),
  );
});
