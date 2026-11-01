/**
 * The offline side of the UI: the "you're offline" strip, the "downloaded" marks on track
 * rows, and the "Offline on this device" panel in the account dialog.
 *
 * Self-installing: importing this module wires its own click handler (the `offline-*`
 * actions, which main.ts's handler has no case for) and its offline.ts listener. Marks are
 * applied to rows in place, like the "current" highlight, so a finished download never
 * rebuilds the page someone is typing into — it only toggles classes.
 */
import {
  isCached,
  offlineSettings,
  offlineStats,
  offlineRevision,
  onOfflineChange,
  removeAllDownloads,
  requestPersistentStorage,
  setOfflineSettings,
  type OfflineSettings,
  type OfflineStats,
} from "./offline.ts";
import { getState, setState, toast, type AppState } from "./store.ts";
import { esc, fmtBytes, icon, setHtml } from "./ui.ts";

// ---------------------------------------------------------------- network strip

/** Show or hide the strip above the app that says the server is out of reach. */
export function renderNetBar(reachable: boolean): void {
  const bar = document.getElementById("netbar");
  if (!bar) return;
  // filled only while shown, so the live region announces it when it appears
  setHtml(
    bar,
    reachable
      ? ""
      : `${icon("cloudOff")}<span><strong>Offline</strong> — playing what's downloaded on this device. Changes sync when the server is back.</span>`,
  );
  bar.classList.toggle("hidden", reachable);
  measureNetBar();
}

/** The strip's height (it wraps on phones): the page and the queue drawer sit below it. */
function measureNetBar(): void {
  const bar = document.getElementById("netbar");
  if (bar) document.documentElement.style.setProperty("--net-h", `${bar.offsetHeight}px`);
}

const netbar = document.getElementById("netbar");
if (netbar && typeof ResizeObserver === "function") new ResizeObserver(measureNetBar).observe(netbar);
window.addEventListener("resize", measureNetBar);

// ---------------------------------------------------------------- downloaded marks

function markRow(row: HTMLElement, trackId: number, reachable: boolean): void {
  const cached = Number.isFinite(trackId) && isCached(trackId);
  row.classList.toggle("cached", cached);
  // with the server out of reach only what is stored here can play
  row.classList.toggle("unavailable", !reachable && !cached);
}

/**
 * Mark the track rows and cards on screen (the view and the queue drawer) as downloaded,
 * or — while the server is out of reach — as unavailable. In place: called after a redraw
 * and whenever the stored set or reachability changes.
 */
export function markOfflineRows(reachable: boolean): void {
  document
    .querySelectorAll<HTMLElement>('#view .track-row[data-id], #view .card[data-action="play-track"][data-id]')
    .forEach((row) => markRow(row, Number(row.dataset.id), reachable));
  document
    .querySelectorAll<HTMLElement>("#queue .queue-row[data-track]")
    .forEach((row) => markRow(row, Number(row.dataset.track), reachable));
}

/** The player bar's "playing from this device" mark, beside the artist. */
export function markPlayerCached(state: AppState): void {
  const left = document.querySelector("#playerbar .pb-left");
  const track = state.player?.track ?? null;
  left?.classList.toggle("cached", !!track && isCached(track.id));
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
    <h3 class="small">${icon("offlinePin")}<span>Offline on this device</span></h3>
    <p class="small muted">Songs saved here keep playing when the server is out of reach. Only songs from your playlists are downloaded, as they play or come up next, and each is removed after 2 weeks without a play. To remove one now, right-click it (press and hold on a phone) and choose Remove download.</p>
    <div id="offline-stats" class="offline-stats"></div>
    <div id="offline-current" class="offline-current"></div>
    <div id="offline-controls" class="offline-controls"></div>`;
  refreshOfflinePanel();
}

/**
 * Redraw the open panel's parts, each only when its markup changed: a progress tick moves
 * the bar and the byte count, and leaves the switches (and a finger on one) alone.
 */
function refreshOfflinePanel(): void {
  if (!document.getElementById("offline-panel")) return;
  const stats = offlineStats();
  const settings = offlineSettings();
  setHtml(document.getElementById("offline-stats"), statsHtml(stats, settings));
  paintCurrent(document.getElementById("offline-current"), stats.downloading);
  setHtml(document.getElementById("offline-controls"), controlsHtml(stats, settings));
}

/** Why downloading stopped, in plain words. */
function blockedLabel(reason: string | null, settings: OfflineSettings): { text: string; tone: string } | null {
  switch (reason) {
    case null:
      return null;
    case "storage_full":
      return { text: "Storage is full", tone: "warn" };
    case "paused":
      return { text: "Paused", tone: "" };
    case "offline":
      return { text: "Waiting for the server", tone: "" };
    case "disabled":
      return { text: settings.autoDownload ? "Not downloading in this browser" : "Automatic downloads are off", tone: "" };
    default:
      return { text: reason, tone: "" };
  }
}

function statsHtml(stats: OfflineStats, settings: OfflineSettings): string {
  const songs = `${stats.cachedCount} song${stats.cachedCount === 1 ? "" : "s"}`;
  const room = stats.quotaBytes ? ` <span class="muted">of ${fmtBytes(stats.quotaBytes)} available</span>` : "";
  const todo =
    stats.pendingCount > 0
      ? `${stats.pendingCount} more to download`
      : stats.wantedCount > 0
        ? "Everything is downloaded"
        : settings.autoDownload && !stats.blockedReason
          ? "Playlist songs download as they play or come up next"
          : !settings.autoDownload
            ? "Nothing new is downloaded; songs stream. What is here stays until it expires"
            : "";
  const blocked = blockedLabel(stats.blockedReason, settings);
  const status = [
    todo ? `<span>${esc(todo)}</span>` : "",
    blocked ? `<span class="pill ${blocked.tone}">${esc(blocked.text)}</span>` : "",
  ].join("");
  return `
    <div class="offline-summary"><strong>${songs}</strong> · ${fmtBytes(stats.cachedBytes)}${room}</div>
    ${status ? `<div class="offline-status small muted">${status}</div>` : ""}
    ${
      stats.blockedReason === "storage_full"
        ? `<p class="small muted">Remove some downloads, or free up space on this device. Songs download again as they play or come up next.</p>`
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

const SETTING_KEYS = ["autoDownload", "paused"] as const;

function switchRow(key: keyof OfflineSettings, label: string, hint: string, on: boolean, disabled = false): string {
  return `
    <button class="switch-row" role="switch" aria-checked="${on}" data-action="offline-setting" data-key="${key}"${disabled ? " disabled" : ""}>
      <span class="switch-text"><span>${esc(label)}</span><span class="small muted">${esc(hint)}</span></span>
      <span class="switch" aria-hidden="true"></span>
    </button>`;
}

function controlsHtml(stats: OfflineStats, settings: OfflineSettings): string {
  const switches = [
    switchRow("autoDownload", "Download songs automatically", "Songs from your playlists as they come up, kept 2 weeks after you last play them", settings.autoDownload),
    switchRow("paused", "Pause downloads", "Stops new downloads for now; what is here stays and still plays", settings.paused),
  ].join("");

  // null: the browser cannot say (or keep) it, so there is nothing to offer
  const keep =
    stats.persisted === false
      ? `<button class="btn small block wrap" data-action="offline-persist">Keep downloads (don't let the browser clear them)</button>`
      : "";

  const count = `${stats.cachedCount} downloaded song${stats.cachedCount === 1 ? "" : "s"}`;
  const freed = fmtBytes(stats.cachedBytes);
  const remove = confirmingRemove
    ? `<div class="offline-confirm">
         <div class="small">
           Remove all ${count} from this device and free ${freed}? Your music on the server stays. A song downloads again only when you play it again.
         </div>
         <div class="row gap">
           <button class="btn small danger" data-action="offline-remove-confirm">Remove</button>
           <button class="btn small ghost" data-action="offline-remove-cancel">Cancel</button>
         </div>
       </div>`
    : `<button class="btn small danger block" data-action="offline-remove"${stats.cachedCount === 0 || removing ? " disabled" : ""}>${
        removing ? "Removing…" : "Remove all downloads"
      }</button>`;

  return `<div class="switch-list">${switches}</div>${keep}${remove}`;
}

// ---------------------------------------------------------------- wiring

// The panel's own controls. main.ts's click handler sees these too and has no case for them.
document.addEventListener("click", (event) => {
  const target = (event.target as Element | null)?.closest<HTMLElement>("[data-action]");
  const action = target?.dataset.action ?? "";
  if (!target || !action.startsWith("offline-")) return;
  event.preventDefault();

  switch (action) {
    case "offline-setting": {
      const key = SETTING_KEYS.find((k) => k === target.dataset.key);
      if (!key) return;
      const patch: Partial<OfflineSettings> = {};
      patch[key] = !offlineSettings()[key];
      setOfflineSettings(patch);
      refreshOfflinePanel();
      break;
    }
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
 * offline.ts reports every stored track and every progress tick. At most ~4 redraws a
 * second: refresh the open panel, and bump `offlineRev` (the row marks follow it) only when
 * the set of stored tracks really changed — a progress tick must not re-mark every row.
 */
const REFRESH_MS = 250;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let lastRefresh = 0;
let markedRevision = offlineRevision();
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
      refreshOfflinePanel();
    },
    Math.max(0, lastRefresh + REFRESH_MS - Date.now()),
  );
});
