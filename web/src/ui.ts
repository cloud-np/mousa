/**
 * All rendering. Views are pure functions of state that return HTML strings;
 * clicks are handled by one delegated listener in main.ts (data-action attributes).
 *
 * Only what a change affects is redrawn: the main view is rebuilt when ITS data changes
 * (never for a player heartbeat or a downloads poll), the player bar is built once and
 * then updated in place, and position ticks touch only the seek bar and clock. Rebuilding
 * everything on every update used to wipe a pasted CSV, close open <select>s and cut
 * slider drags short.
 */
import type { DeviceInfo, DownloadJob, Playlist, RepeatMode, SearchResult } from "../../server/src/types.ts";
import { coverUrl, api, token, type PlayerState, type QueueItem, type Track } from "./api.ts";
import { accountConfig, accountHandle, currentAccount, initials } from "./account.ts";
import { audio, playOrderIndexOf, playOrderOf } from "./audio.ts";
import { deviceKind, isThisDevice, thisDevice } from "./device.ts";
import { albumKey, getState, shownPlaylistTracks, type AppState, type StateKey, type ViewName } from "./store.ts";
import { sortLabel } from "../../server/src/track-sort.ts";
import { jobWorking } from "./imports.ts";
import { renderImportRegions, renderImportSkeleton } from "./import-view.ts";
import { markOfflineRows, markPlayerCached, playlistDownloadButton, renderNetBar, renderOfflinePanel } from "./offline-ui.ts";
import { discoverViewKey, renderDiscover } from "./discover-view.ts";
import { filterWords, trackMatches } from "./text-filter.ts";
import { renderThemeView } from "./theme-view.ts";
import { coverArt } from "./covers.ts";
import { generatedCoverHtml } from "./cover-gen.ts";
import { renderFriendsView, visibilityLabel } from "./friends-view.ts";
import { renderRewind } from "./rewind-view.ts";
import { countUnopened } from "./gift-threads.ts";
import { noteThreadScroll, placeThreadScroll, renderMessagesView } from "./messages-view.ts";

/** Write markup only when it differs, so identical re-renders leave the DOM (and focus) alone. */
const lastHtml = new WeakMap<Element, string>();
export function setHtml(el: Element | null, html: string): boolean {
  if (!el) return false;
  if (lastHtml.get(el) === html) return false;
  el.innerHTML = html;
  lastHtml.set(el, html);
  return true;
}

export function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function fmtDuration(ms: number | null | undefined): string {
  if (!ms || ms < 0) return "0:00";
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function fmtBytes(bytes: number): string {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export function fmtCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}K`;
  return String(n);
}

export function totalDuration(tracks: { durationMs: number }[]): number {
  return tracks.reduce((sum, t) => sum + (t.durationMs || 0), 0);
}

function art(track: { artUrl: string | null; thumbnailUrl: string | null; title: string }, cls: string): string {
  const url = coverUrl({ artUrl: track.artUrl, thumbnailUrl: track.thumbnailUrl } as Track);
  if (!url) return `<div class="${cls} art-fallback">${esc(track.title.slice(0, 1).toUpperCase())}</div>`;
  return `<img class="${cls}" src="${esc(url)}" alt="" loading="lazy" onerror="this.classList.add('art-broken');this.src='data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E'">`;
}

/**
 * Material Design icon paths, fetched from Google's material-design-icons repository.
 * Refresh with:  python3 web/scripts/fetch-icons.py --write
 * (Hand-drawn paths previously produced unreadable squiggles and one invisible icon.)
 */
const ICON_PATHS: Record<string, string> = {
  play: '<path d="M8 5v14l11-7z"/>',
  pause: '<path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>',
  next: '<path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/>',
  prev: '<path d="M6 6h2v12H6zm3.5 6l8.5 6V6z"/>',
  shuffle: '<path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/>',
  repeat: '<path d="M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z"/>',
  repeatOne: '<path d="M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4zm-4-2V9h-1l-2 1v1h1.5v4H13z"/>',
  volume: '<path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/>',
  muted: '<path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"/>',
  queue: '<path d="M15,6H3v2h12V6z M15,10H3v2h12V10z M3,16h8v-2H3V16z M17,6v8.18C16.69,14.07,16.35,14,16,14c-1.66,0-3,1.34-3,3s1.34,3,3,3 s3-1.34,3-3V8h3V6H17z"/>',
  devices: '<path d="M17 2H7c-1.1 0-2 .9-2 2v16c0 1.1.9 1.99 2 1.99L17 22c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zM12 4c1.1 0 2 .9 2 2s-.9 2-2 2a2 2 0 110-4zm0 16c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z"/>',
  queueAdd: '<path d="M14 10H2v2h12v-2zm0-4H2v2h12V6zm4 8v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zM2 16h8v-2H2v2z"/>',
  download: '<path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/>',
  trash: '<path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/>',
  search: '<path d="M15.5 14h-.79l-.28-.27C15.41 12.59 16 11.11 16 9.5 16 5.91 13.09 3 9.5 3S3 5.91 3 9.5 5.91 16 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/>',
  plus: '<path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/>',
  close: '<path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/>',
  refresh: '<path d="M17.65 6.35C16.2 4.9 14.21 4 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08c-.82 2.33-3.04 4-5.65 4-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/>',
  swap: '<path d="M16 17.01V10h-2v7.01h-3L15 21l4-3.99h-3zM9 3L5 6.99h3V14h2V6.99h3L9 3z"/>',
  sort: '<path d="M3 18h6v-2H3v2zM3 6v2h18V6H3zm0 7h12v-2H3v2z"/>',
  check: '<path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/>',
  // the device list ("Connect to a device"): what kind of device each one is
  smartphone: '<path d="M17 1.01L7 1c-1.1 0-1.99.9-1.99 2v18c0 1.1.89 2 1.99 2h10c1.1 0 2-.9 2-2V3c0-1.1-.9-1.99-2-1.99zM17 19H7V5h10v14z"/>',
  tablet: '<path d="M21 4H3c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h18c1.1 0 1.99-.9 1.99-2L23 6c0-1.1-.9-2-2-2zm-2 14H5V6h14v12z"/>',
  computer: '<path d="M20 18c1.1 0 1.99-.9 1.99-2L22 6c0-1.1-.9-2-2-2H4c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2H0v2h24v-2h-4zM4 6h16v10H4V6z"/>',
  edit: '<path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34c-.39-.39-1.02-.39-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/>',
  home: '<path d="M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z"/>',
  library: '<path d="M20 2H8c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-2 5h-3v5.5c0 1.38-1.12 2.5-2.5 2.5S10 13.88 10 12.5s1.12-2.5 2.5-2.5c.57 0 1.08.19 1.5.51V5h4v2zM4 6H2v14c0 1.1.9 2 2 2h14v-2H4V6z"/>',
  settings: '<path d="M19.14,12.94c0.04-0.3,0.06-0.61,0.06-0.94c0-0.32-0.02-0.64-0.07-0.94l2.03-1.58c0.18-0.14,0.23-0.41,0.12-0.61 l-1.92-3.32c-0.12-0.22-0.37-0.29-0.59-0.22l-2.39,0.96c-0.5-0.38-1.03-0.7-1.62-0.94L14.4,2.81c-0.04-0.24-0.24-0.41-0.48-0.41 h-3.84c-0.24,0-0.43,0.17-0.47,0.41L9.25,5.35C8.66,5.59,8.12,5.92,7.63,6.29L5.24,5.33c-0.22-0.08-0.47,0-0.59,0.22L2.74,8.87 C2.62,9.08,2.66,9.34,2.86,9.48l2.03,1.58C4.84,11.36,4.8,11.69,4.8,12s0.02,0.64,0.07,0.94l-2.03,1.58 c-0.18,0.14-0.23,0.41-0.12,0.61l1.92,3.32c0.12,0.22,0.37,0.29,0.59,0.22l2.39-0.96c0.5,0.38,1.03,0.7,1.62,0.94l0.36,2.54 c0.05,0.24,0.24,0.41,0.48,0.41h3.84c0.24,0,0.44-0.17,0.47-0.41l0.36-2.54c0.59-0.24,1.13-0.56,1.62-0.94l2.39,0.96 c0.22,0.08,0.47,0,0.59-0.22l1.92-3.32c0.12-0.22,0.07-0.47-0.12-0.61L19.14,12.94z M12,15.6c-1.98,0-3.6-1.62-3.6-3.6 s1.62-3.6,3.6-3.6s3.6,1.62,3.6,3.6S13.98,15.6,12,15.6z"/>',
  back: '<path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/>',
  // phone layout (mobile.ts): the Now Playing sheet's close chevron, row "⋯" menus, Discover's tab
  chevronDown: '<path d="M16.59 8.59L12 13.17 7.41 8.59 6 10l6 6 6-6z"/>',
  chevronRight: '<path d="M10 6L8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z"/>',
  more: '<path d="M6 10c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm12 0c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm-6 0c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z"/>',
  insights:
    '<path d="M21 8c-1.45 0-2.26 1.44-1.93 2.51l-3.55 3.56c-.3-.09-.74-.09-1.04 0l-2.55-2.55C12.27 10.45 11.46 9 10 9c-1.45 0-2.27 1.44-1.93 2.52l-4.56 4.55C2.44 15.74 1 16.55 1 18c0 1.1.9 2 2 2 1.45 0 2.26-1.44 1.93-2.51l4.55-4.56c.3.09.74.09 1.04 0l2.55 2.55C12.73 16.55 13.54 18 15 18c1.45 0 2.27-1.44 1.93-2.52l3.56-3.55c1.07.33 2.51-.48 2.51-1.93 0-1.1-.9-2-2-2z"/><path d="M15 9l.94-2.07L18 6l-2.06-.93L15 3l-.92 2.07L12 6l2.08.93zM3.5 11L4 9l2-.5L4 8l-.5-2L3 8l-2 .5L3 9z"/>',
  explore: '<path d="M12 10.9c-.61 0-1.1.49-1.1 1.1s.49 1.1 1.1 1.1c.61 0 1.1-.49 1.1-1.1s-.49-1.1-1.1-1.1zM12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm2.19 12.19L6 18l3.81-8.19L18 6l-3.81 8.19z"/>',
  person: '<path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 4c1.93 0 3.5 1.57 3.5 3.5S13.93 13 12 13s-3.5-1.57-3.5-3.5S10.07 6 12 6zm0 14c-2.03 0-4.43-.82-6.14-2.88C7.55 15.8 9.68 15 12 15s4.45.8 6.14 2.12C16.43 19.18 14.03 20 12 20z"/>',
  bedtime: '<path d="M12.34 2.02C6.59 1.82 2 6.42 2 12c0 5.52 4.48 10 10 10 3.71 0 6.93-2.02 8.66-5.02-7.51-.25-12.09-8.43-8.32-14.96z"/>',
  cloudOff: '<path d="M19.35 10.04C18.67 6.59 15.64 4 12 4c-1.48 0-2.85.43-4.01 1.17l1.46 1.46C10.21 6.23 11.08 6 12 6c3.04 0 5.5 2.46 5.5 5.5v.5H19c1.66 0 3 1.34 3 3 0 1.13-.64 2.11-1.56 2.62l1.45 1.45C23.16 18.16 24 16.68 24 15c0-2.64-2.05-4.78-4.65-4.96zM3 5.27l2.75 2.74C2.56 8.15 0 10.77 0 14c0 3.31 2.69 6 6 6h11.73l2 2L21 20.73 4.27 4 3 5.27zM7.73 10l8 8H6c-2.21 0-4-1.79-4-4s1.79-4 4-4h1.73z"/>',
  offlinePin: '<path d="M12,2C6.5,2,2,6.5,2,12s4.5,10,10,10s10-4.5,10-10S17.5,2,12,2z M17,18H7v-2h10V18z M10.3,14L7,10.7l1.4-1.4l1.9,1.9 l5.3-5.3L17,7.3L10.3,14z"/>',
  // the Theme page (Material's palette, add_photo_alternate)
  group: '<path d="M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5C6.34 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z"/>',
  palette: '<path d="M12,2C6.49,2,2,6.49,2,12s4.49,10,10,10c1.38,0,2.5-1.12,2.5-2.5c0-0.61-0.23-1.2-0.64-1.67c-0.08-0.1-0.13-0.21-0.13-0.33 c0-0.28,0.22-0.5,0.5-0.5H16c3.31,0,6-2.69,6-6C22,6.04,17.51,2,12,2z M17.5,13c-0.83,0-1.5-0.67-1.5-1.5c0-0.83,0.67-1.5,1.5-1.5 s1.5,0.67,1.5,1.5C19,12.33,18.33,13,17.5,13z M14.5,9C13.67,9,13,8.33,13,7.5C13,6.67,13.67,6,14.5,6S16,6.67,16,7.5 C16,8.33,15.33,9,14.5,9z M5,11.5C5,10.67,5.67,10,6.5,10S8,10.67,8,11.5C8,12.33,7.33,13,6.5,13S5,12.33,5,11.5z M11,7.5 C11,8.33,10.33,9,9.5,9S8,8.33,8,7.5C8,6.67,8.67,6,9.5,6S11,6.67,11,7.5z"/>',
  addImage: '<path d="M19 7v2.99s-1.99.01-2 0V7h-3s.01-1.99 0-2h3V2h2v3h3v2h-3zm-3 4V8h-3V5H5c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2v-8h-3zM5 19l3-4 2 3 3-4 4 5H5z"/>',
  // the sidebar and buttons (Material's music_note, playlist_play, move_to_inbox, logout, vpn_key, link)
  musicNote: '<path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/>',
  playlists: '<path d="M19 9H2v2h17V9zm0-4H2v2h17V5zM2 15h13v-2H2v2zm15-2v6l5-3-5-3z"/>',
  import: '<path d="M19 3H4.99c-1.11 0-1.98.9-1.98 2L3 19c0 1.1.88 2 1.99 2H19c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 12h-4c0 1.66-1.35 3-3 3s-3-1.34-3-3H4.99V5H19v10zm-3-5h-2V7h-4v3H8l4 4 4-4z"/>',
  logout: '<path d="M17 7l-1.41 1.41L18.17 11H8v2h10.17l-2.58 2.58L17 17l5-5zM4 5h8V3H4c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h8v-2H4V5z"/>',
  key: '<path d="M12.65 10C11.83 7.67 9.61 6 7 6c-3.31 0-6 2.69-6 6s2.69 6 6 6c2.61 0 4.83-1.67 5.65-4H17v4h4v-4h2v-4H12.65zM7 14c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2z"/>',
  link: '<path d="M3.9 12c0-1.71 1.39-3.1 3.1-3.1h4V7H7c-2.76 0-5 2.24-5 5s2.24 5 5 5h4v-1.9H7c-1.71 0-3.1-1.39-3.1-3.1zM8 13h8v-2H8v2zm9-6h-4v1.9h4c1.71 0 3.1 1.39 3.1 3.1s-1.39 3.1-3.1 3.1h-4V17h4c2.76 0 5-2.24 5-5s-2.24-5-5-5z"/>',
  // the queue's drag grips (Material's drag_indicator)
  // song gifts (Material's mail, favorite): the Messages view and "Send to a friend…"
  mail: '<path d="M20 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 4l-8 5-8-5V6l8 5 8-5v2z"/>',
  heart: '<path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/>',
  dragHandle: '<path d="M11 18c0 1.1-.9 2-2 2s-2-.9-2-2 .9-2 2-2 2 .9 2 2zm-2-8c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0-6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm6 4c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z"/>',
};

export function icon(name: string): string {
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${ICON_PATHS[name] ?? ""}</svg>`;
}

function button(action: string, label: string, extra: Record<string, string | number> = {}, cls = "icon-btn", iconName = ""): string {
  const attrs = Object.entries(extra)
    .map(([k, v]) => `data-${k}="${esc(v)}"`)
    .join(" ");
  const inner = iconName ? icon(iconName) : esc(label);
  const title = label ? ` title="${esc(label)}"` : "";
  return `<button class="${cls}" data-action="${action}" ${attrs}${title} aria-label="${esc(label)}">${inner}</button>`;
}

// ---------------------------------------------------------------- sidebar

function renderSidebar(state: AppState): void {
  const nav = document.getElementById("nav");
  if (nav) {
    type NavItem = { view: AppState["view"]; label: string; icon: string; badge?: number };
    // grouped by intent; a group's label is small and uppercase, the first group has none
    const groups: { label: string; items: NavItem[] }[] = [
      { label: "", items: [{ view: "discover", label: "Discover", icon: "explore" }] },
      {
        label: "Library",
        items: [
          { view: "library", label: "Library", icon: "musicNote" },
          { view: "playlists", label: "Playlists", icon: "playlists" },
        ],
      },
      {
        label: "Social",
        items: [
          { view: "friends", label: "Friends", icon: "group", badge: state.friends.overview?.incoming.length ?? 0 },
          // ---- song gifts ---- songs sent to me that are still sealed
          { view: "messages", label: "Messages", icon: "mail", badge: unopenedOf(state) },
        ],
      },
      {
        label: "You",
        items: [
          { view: "rewind", label: "Rewind", icon: "insights" },
          // imports run in the background: the badge says how many are still working
          { view: "import", label: "Import", icon: "import", badge: state.importJobs.filter(jobWorking).length },
          { view: "downloads", label: "Downloads", icon: "download", badge: state.downloadsActive },
        ],
      },
    ];
    const item = (it: NavItem) => `
      <button class="nav-item ${state.view === it.view ? "active" : ""}" data-action="set-view" data-view="${it.view}">
        ${icon(it.icon)}<span class="nav-label">${esc(it.label)}</span>
        ${it.badge ? `<span class="badge">${it.badge}</span>` : ""}
      </button>`;
    setHtml(
      nav,
      groups
        .map(
          (g) => `
      <div class="nav-group" role="group"${g.label ? ` aria-label="${esc(g.label)}"` : ""}>
        ${g.label ? `<div class="nav-group-label" aria-hidden="true">${esc(g.label)}</div>` : ""}
        ${g.items.map(item).join("")}
      </div>`,
        )
        .join("") +
        // the compact top bar has no sidebar foot: Theme's gear sits at the end of the row instead
        `<button class="nav-item nav-settings-compact ${state.view === "theme" ? "active" : ""}" data-action="set-view" data-view="theme" title="Theme" aria-label="Theme">${icon("settings")}</button>`,
    );
  }
  const gear = document.getElementById("nav-settings");
  if (gear) {
    setHtml(gear, icon("settings"));
    gear.classList.toggle("active", state.view === "theme");
  }

  const list = document.getElementById("playlist-list");
  if (list) {
    if (state.playlists.length === 0) {
      setHtml(list, `<li class="muted small">No playlists yet</li>`);
    } else {
      setHtml(
        list,
        state.playlists
          .map((p) => {
            const tracks = `${p.trackCount} track${p.trackCount === 1 ? "" : "s"}`;
            const by = p.owner ? ` · by ${p.owner.name}` : "";
            return `
        <li>
          <button class="playlist-link ${state.view === "playlist" && state.currentPlaylist?.playlist.id === p.id ? "active" : ""}"
                  data-action="open-playlist" data-id="${p.id}" title="${esc(p.name)} · ${tracks}${esc(by)}" aria-label="${esc(p.name)}, ${tracks}${esc(by)}">
            <span class="pl-name">${esc(p.name)}</span>${p.owner ? `<span class="pl-by" aria-hidden="true">${icon("person")}</span>` : ""}
            <span class="pl-count" aria-hidden="true">${p.trackCount}</span>
          </button>
        </li>`;
          })
          .join(""),
      );
    }
  }

  const stats = document.getElementById("sidebar-stats");
  if (stats && state.health) {
    // the whole library, not whatever the Library view's filter currently narrows it to
    setHtml(
      stats,
      `
      <div class="small muted">${state.home.total} tracks · ${state.playlists.length} playlists</div>
      <div class="small muted" title="${esc(state.health.musicDir)}">${esc(truncatePath(state.health.musicDir))}</div>`,
    );
  }
}

/** How many songs sent to me wait unopened (the Messages entry's badge, in the sidebar and the tab bar). */
function unopenedOf(state: AppState): number {
  return countUnopened(state.gifts.overview?.gifts ?? []);
}

function truncatePath(path: string): string {
  return path.length > 34 ? `…${path.slice(-33)}` : path;
}

// ---------------------------------------------------------------- views

/** "3", or "2·03" on a multi-disc album — the number a track has on its album. */
function albumNumber(track: Track): string {
  if (typeof track.trackNumber !== "number") return "–";
  const disc = track.discNumber ?? 1;
  return disc > 1 ? `${disc}·${String(track.trackNumber).padStart(2, "0")}` : String(track.trackNumber);
}

/** Classes and a tooltip for a track whose file is temporarily gone. */
function missingAttrs(track: Track): { cls: string; title: string } {
  return track.missing
    ? { cls: "missing", title: ` title="The audio file is missing right now — it stays here and plays again once it is back"` }
    : { cls: "", title: "" };
}

/**
 * The row's play button, for the keyboard and screen readers: a row is a list item, which
 * neither can press. It lies over the cover and has no action of its own, so pressing it is a
 * click on the row. Drawn only while it has focus, or under a mouse.
 */
function rowPlay(track: Pick<Track, "title" | "artist">): string {
  return `<button class="row-play" aria-label="Play ${esc(track.title)}${track.artist ? ` by ${esc(track.artist)}` : ""}">${icon("play")}</button>`;
}

function trackRow(track: Track, options: { index?: number; playlistId?: number; number?: string; action?: string } = {}): string {
  // "current" is applied in place by markCurrentRows(), so this markup does not depend on
  // the player and a track change does not rebuild the list
  const missing = missingAttrs(track);
  const indexLabel = options.number ?? (options.index !== undefined ? String(options.index + 1) : null);
  return `
    <li class="track-row ${missing.cls}" data-action="${options.action ?? "play-from-row"}" data-id="${track.id}"${missing.title} ${
      options.playlistId ? `data-playlist="${options.playlistId}"` : ""
    }>
      ${indexLabel !== null ? `<span class="col-index">${esc(indexLabel)}</span>` : ""}
      <div class="col-art">${art(track, "art art-sm")}${rowPlay(track)}</div>
      <div class="col-main">
        <div class="t-title">${esc(track.title)}</div>
        <div class="t-artist small muted">${esc(track.artist || "Unknown artist")}</div>
      </div>
      <div class="col-album small muted">${esc(track.album ?? "")}</div>
      <div class="col-actions">
        ${button("queue-next", "Play next", { id: track.id }, "icon-btn tiny", "queue")}
        ${button("queue-add", "Add to queue", { id: track.id }, "icon-btn tiny", "queueAdd")}
        ${button("add-to-playlist", "Add to playlist", { id: track.id }, "icon-btn tiny", "plus")}
        ${
          // tracks from an external (read-only) library can be played but never deleted here
          track.readOnly
            ? ""
            : `<button class="icon-btn tiny danger-only" data-action="delete-track" data-id="${track.id}" title="Delete from library" aria-label="Delete ${esc(track.title)} from your library">${icon("trash")}</button>`
        }
        ${rowMore(track)}
      </div>
      <div class="col-duration small muted">${fmtDuration(track.durationMs)}</div>
    </li>`;
}

/**
 * The row's "⋯": the song's menu (menu.ts) — the one a right-click opens, under the button on
 * wider screens (shown on hover, beside the row's own buttons), the action sheet on a phone,
 * where it stands in for those buttons.
 */
function rowMore(track: Track, playlistId?: number): string {
  return `<button class="icon-btn row-more" data-action="track-menu" data-id="${track.id}"${
    playlistId ? ` data-playlist="${playlistId}"` : ""
  } title="More" aria-label="More options for ${esc(track.title)}">${icon("more")}</button>`;
}

/**
 * A search result: play (a song in the library plays as any other; one that is not is listened
 * to before downloading, preview.ts), add to a playlist (one not in the library is downloaded
 * into it), download, and its menu. On a phone, play and the "⋯" (the rest is in the sheet).
 */
function searchResultRow(result: SearchResult, index: number): string {
  const badge = result.downloaded
    ? `<span class="pill ok">${icon("check")} In library</span>`
    : `<span class="pill">${result.kind === "song" ? "Song" : "Video"}</span>`;
  const preview = getState().preview;
  const mine = preview?.videoId === result.videoId ? preview : null;
  const sounding = mine !== null && mine.status !== "paused";
  const inLibrary = result.downloaded && result.trackId !== null;
  const play = inLibrary
    ? button("play-track", "Play", { id: result.trackId as number }, "btn small primary result-play", "play")
    : `<button class="icon-btn result-play${mine ? " active" : ""}${mine?.status === "loading" ? " loading" : ""}" data-action="preview-video" data-video="${esc(result.videoId)}"
               title="${sounding ? "Pause" : "Play without downloading"}" aria-label="${sounding ? "Pause" : "Play without downloading"}: ${esc(result.title)}">${icon(sounding ? "pause" : "play")}</button>`;
  const add = inLibrary
    ? button("add-to-playlist", "Add to playlist", { id: result.trackId as number }, "icon-btn result-add", "plus")
    : button("add-to-playlist", "Add to playlist (downloads it)", { video: result.videoId }, "icon-btn result-add", "plus");
  const download = inLibrary
    ? ""
    : downloadBlocked()
      ? `<button class="btn small primary" disabled title="${esc(downloadBlocked())}" aria-label="Download (unavailable)">${icon("download")}</button>`
      : button("download-video", "Download", { video: result.videoId }, "btn small primary", "download");
  const more = `<button class="icon-btn row-more" data-action="result-menu" title="More" aria-label="More options for ${esc(result.title)}">${icon("more")}</button>`;
  return `
    <li class="result-row${mine ? " previewing" : ""}" data-video="${esc(result.videoId)}">
      <span class="col-index">${index + 1}</span>
      <div class="col-art">${art({ artUrl: null, thumbnailUrl: result.thumbnailUrl, title: result.title }, "art art-sm")}</div>
      <div class="col-main">
        <div class="t-title">${esc(result.title)}</div>
        <div class="t-artist small muted">
          ${
            // the server fetches it first (a few seconds): say so, where the eye is
            mine?.status === "loading"
              ? `<span class="preview-wait">Loading…</span> · `
              : ""
          }${esc(result.artist || result.channel || "")}
          ${result.viewCount ? `· ${fmtCount(result.viewCount)} views` : ""}
        </div>
      </div>
      <div class="col-badge">${badge}</div>
      <div class="col-duration small muted">${fmtDuration(result.durationMs)}</div>
      <div class="col-actions">${play}${add}${download}${more}</div>
    </li>`;
}

/** Why downloading cannot work right now (yt-dlp missing on the server), or "" when it can. */
function downloadBlocked(): string {
  const health = getState().health;
  if (!health || health.ytdlpAvailable) return "";
  return `Downloading is unavailable: ${health.ytdlpError || "yt-dlp is not installed on the server"}`;
}

/**
 * A view only the server can serve (YouTube Music search, imports, yt-dlp downloads) while
 * the server is out of reach: say so instead of drawing controls that cannot work. The
 * real view comes back by itself once the server answers again.
 */
function serverOnlyView(title: string, what: string): string {
  return `
    <header class="view-head">
      <div><h1>${esc(title)}</h1></div>
    </header>
    <div class="empty offline-empty">
      ${icon("cloudOff")}
      <h2>Needs the server — you're offline</h2>
      <p class="muted">${esc(what)} This page comes back once the server is reachable; your downloaded songs keep playing meanwhile.</p>
    </div>`;
}

/** The search box, at the top of Discover. Typing is handled in main.ts through `#search-input`. */
export function searchBar(state: AppState): string {
  return `
    <div class="search-bar">
      ${icon("search")}
      <input id="search-input" type="search" placeholder="Search your library and YouTube Music…" aria-label="Search your library and YouTube Music"
             value="${esc(state.searchQuery)}" autocomplete="off" spellcheck="false" />
      ${state.searchLoading ? `<span class="spinner"></span>` : ""}
    </div>`;
}

/** What replaces Discover's shelves while the search box has a query: suggestions and results. */
export function renderSearchResults(state: AppState): string {
  const mine = state.searchLibrary;
  const library =
    mine.length > 0
      ? `<section>
            <h2>In your library</h2>
            <ul class="track-list">${mine.map((track, index) => trackRow(track, { index, action: "play-track" })).join("")}</ul>
          </section>`
      : "";
  if (!state.reachable) {
    return `${library}<div class="empty"><h2>${mine.length > 0 ? "Only your library for now" : "Nothing in your library"}</h2><p class="muted">Searching YouTube Music needs the server, which is out of reach.</p></div>`;
  }
  const songs = state.searchResults.filter((r) => r.kind === "song");
  const videos = state.searchResults.filter((r) => r.kind === "video");
  return `
    ${
      // Completions come from YouTube Music itself (/api/suggest), so a half-remembered
      // title can be finished instead of guessed at.
      state.searchSuggestions.length > 0
        ? `<ul class="suggestion-list">
             <li class="small upper muted">Suggestions</li>
             ${state.searchSuggestions
               .map(
                 (suggestion) =>
                   `<li><button class="suggestion" data-action="pick-suggestion" data-value="${esc(suggestion)}">${esc(suggestion)}</button></li>`,
               )
               .join("")}
           </ul>`
        : ""
    }

    ${library}

    ${
      state.searchQuery && !state.searchLoading && state.searchResults.length === 0
        ? `<div class="empty"><h2>No results</h2><p class="muted">Nothing on YouTube Music matched “${esc(state.searchQuery)}”.</p></div>`
        : ""
    }

    ${
      songs.length > 0
        ? `<section>
            <h2>Songs <span class="muted small">${songs.length}</span></h2>
            <ul class="track-list">${songs.map((r, i) => searchResultRow(r, i)).join("")}</ul>
          </section>`
        : ""
    }
    ${
      videos.length > 0
        ? `<section>
            <h2>Videos <span class="muted small">${videos.length}</span></h2>
            <ul class="track-list">${videos.map((r, i) => searchResultRow(r, i)).join("")}</ul>
          </section>`
        : ""
    }`;
}

function renderLibrary(state: AppState): string {
  return `
    <header class="view-head">
      <div>
        <h1>Library</h1>
        <p class="muted">${state.libraryTotal} tracks · ${fmtBytes(state.library.reduce((s, t) => s + t.fileSize, 0))} on disk · ${fmtDuration(totalDuration(state.library))} of music</p>
      </div>
      <div class="head-actions">
        <select id="library-sort" class="select" aria-label="Sort">
          ${(["added", "title", "artist", "album", "plays"] as const)
            .map((s) => `<option value="${s}" ${state.librarySort === s ? "selected" : ""}>${s === "added" ? "Recently added" : s[0]!.toUpperCase() + s.slice(1)}</option>`)
            .join("")}
        </select>
        <button class="btn" data-action="scan">${icon("refresh")}<span>Rescan folder</span></button>
        <button class="btn primary" data-action="play-all" data-source="library">${icon("play")}<span>Play all</span></button>
      </div>
    </header>

    <div class="search-bar compact">
      ${icon("search")}
      <input id="library-filter" type="search" placeholder="Filter your library…" value="${esc(state.libraryFilter)}" />
    </div>

    <ul class="track-list">
      ${
        state.librarySort === "album"
          ? // grouped under an album heading, numbered the way the album numbers them
            state.library
              .map((track, index) => {
                const previous = state.library[index - 1];
                const album = track.album?.trim() || "No album";
                const by = track.albumArtist?.trim();
                const heading =
                  !previous || albumKey(previous) !== albumKey(track)
                    ? `<li class="album-head small upper muted">${esc(album)}${by ? ` · ${esc(by)}` : ""}</li>`
                    : "";
                return heading + trackRow(track, { index, number: albumNumber(track) });
              })
              .join("")
          : state.library.map((track, index) => trackRow(track, { index })).join("")
      }
    </ul>
    ${state.library.length === 0 ? `<div class="empty"><h2>Nothing here</h2><p class="muted">Download something from Search, or rescan the folder.</p></div>` : ""}`;
}

function renderPlaylists(state: AppState): string {
  const playlists = state.playlists;
  return `
    <header class="view-head">
      <div>
        <h1>Playlists</h1>
        <p class="muted">${playlists.length} playlist${playlists.length === 1 ? "" : "s"}</p>
      </div>
      <div class="head-actions">
        <button class="btn primary" data-action="create-playlist-prompt">${icon("plus")}<span>New playlist</span></button>
      </div>
    </header>

    ${libraryShortcuts(state)}

    ${
      playlists.length === 0
        ? `<div class="empty">
             <h2>No playlists yet</h2>
             <p class="muted">Create one, then add songs from your library or search results.</p>
             <button class="btn primary" data-action="create-playlist-prompt">${icon("plus")}<span>New playlist</span></button>
           </div>`
        : `<div class="card-grid playlist-grid">
             ${playlists
               .map(
                 (p) => `
               <button class="card" data-action="open-playlist" data-id="${p.id}">
                 ${coverArt(p.coverUrl, p.name, "art")}
                 <div class="card-title">${esc(p.name)}</div>
                 <div class="card-sub small muted">${p.trackCount} track${p.trackCount === 1 ? "" : "s"}${
                   p.totalDurationMs ? ` · ${fmtDuration(p.totalDurationMs)}` : ""
                 }</div>
                 ${p.owner ? `<div class="card-sub small muted">by ${esc(p.owner.name)}</div>` : ""}
               </button>`,
               )
               .join("")}
           </div>`
    }`;
}

/**
 * Phone layout only (hidden from 768 px up, where the sidebar has them): the Library tab is
 * the way in to the songs, Import, Downloads and Rewind, the way Spotify's Library tab lists
 * more than playlists. Friends and Messages are tabs of their own; Theme is the top bar's gear.
 */
function libraryShortcuts(state: AppState): string {
  const importing = state.importJobs.filter(jobWorking).length;
  const row = (view: string, iconName: string, title: string, sub: string, badge = 0, cls = "") => `
    <button class="lib-row" data-action="set-view" data-view="${view}">
      <span class="lib-icon ${cls}">${icon(iconName)}</span>
      <span class="lib-text"><span class="lib-title">${esc(title)}</span><span class="small muted">${esc(sub)}</span></span>
      ${badge ? `<span class="badge">${badge}</span>` : ""}
      <span class="lib-chevron">${icon("chevronRight")}</span>
    </button>`;
  return `
    <div class="lib-shortcuts">
      ${row("library", "library", "All songs", `${state.home.total} track${state.home.total === 1 ? "" : "s"}`, 0, "songs")}
      ${row("import", "plus", "Import from Spotify", importing ? `${importing} import${importing === 1 ? "" : "s"} running` : "Playlists, albums, Liked Songs", importing)}
      ${row("downloads", "download", "Downloads", state.downloadsActive ? `${state.downloadsActive} in progress` : "From YouTube Music", state.downloadsActive)}
      ${row("rewind", "insights", "Your Rewind", "Your top songs, artists and genres")}
    </div>`;
}

function renderPlaylist(state: AppState): string {
  const data = state.currentPlaylist;
  if (!data) return `<div class="empty"><h2>Playlist not found</h2></div>`;
  const { playlist, tracks } = data;
  const sort = state.playlistSorts[playlist.id];
  // sorted, the rows are not dragged: a drop would not say where in the playlist's own order it goes
  const shown = shownPlaylistTracks(state);
  // ---- friends & sharing ---- someone else's playlist (followed or shared with me): read-only
  const readOnly = !!playlist.readOnly;
  const ownerName = playlist.owner?.name ?? "someone";
  return `
    <header class="view-head playlist-head">
      <div class="playlist-hero">
        <div class="cover-edit-wrap">
          ${
            // its own picture (uploaded, or the source's), then the first song's art, then a generated one
            playlist.coverUrl
              ? coverArt(playlist.coverUrl, playlist.name, "art art-lg")
              : tracks[0]
                ? art(tracks[0], "art art-lg")
                : generatedCoverHtml(playlist.name, "art art-lg")
          }
          ${readOnly ? "" : `<button class="cover-edit" data-action="change-playlist-cover" data-id="${playlist.id}" title="Change cover" aria-label="Change cover">${icon("addImage")}</button>`}
        </div>
        <div>
          <p class="small muted upper">${readOnly ? `Playlist by ${esc(ownerName)}` : playlist.source === "spotify" ? "Imported from Spotify" : "Playlist"}</p>
          <h1 contenteditable="false">${esc(playlist.name)}</h1>
          <p class="muted small">
            ${tracks.length} track${tracks.length === 1 ? "" : "s"} · ${fmtDuration(totalDuration(tracks))}
            ${playlist.sourceUrl ? `· <a href="${esc(playlist.sourceUrl)}" target="_blank" rel="noreferrer">source</a>` : ""}
          </p>
        </div>
      </div>
      <div class="head-actions">
        <button class="btn primary" data-action="play-all" data-source="playlist" data-id="${playlist.id}">${icon("play")}<span>Play</span></button>
        <button class="btn" data-action="shuffle-play" data-source="playlist" data-id="${playlist.id}">${icon("shuffle")}<span>Shuffle</span></button>
        ${playlistDownloadButton(playlist.id, tracks)}
        ${
          readOnly
            ? `${
                playlist.following
                  ? `<button class="btn" data-action="fr-unfollow" data-id="${playlist.id}">${icon("check")}<span>Following</span></button>`
                  : `<button class="btn" data-action="fr-follow" data-id="${playlist.id}">${icon("plus")}<span>Follow</span></button>`
              }
               <button class="btn" data-action="fr-copy" data-id="${playlist.id}">${icon("download")}<span>Save a copy</span></button>`
            : `<button class="btn" data-action="fr-share" data-id="${playlist.id}" title="Who can see this playlist">${icon("person")}<span>Share · ${esc(visibilityLabel(playlist.visibility))}</span></button>
               <button class="btn" data-action="rename-playlist" data-id="${playlist.id}">${icon("edit")}<span>Rename</span></button>
               <button class="btn danger" data-action="delete-playlist" data-id="${playlist.id}">${icon("trash")}<span>Delete</span></button>`
        }
        <button class="icon-btn" data-action="playlist-menu" data-id="${playlist.id}" title="More options" aria-label="More options for ${esc(playlist.name)}">${icon("more")}</button>
      </div>
    </header>

    ${
      // the rows it does not match are hidden in place as it is typed in (applyPlaylistFilter)
      tracks.length > 0
        ? `<div class="playlist-tools">
             <div class="search-bar compact playlist-search">
               ${icon("search")}
               <input id="playlist-filter" type="search" placeholder="Search in this playlist" aria-label="Search in this playlist"
                      value="${esc(state.playlistFilter)}" autocomplete="off" spellcheck="false" />
               <span class="playlist-filter-count small muted" aria-live="polite"></span>
             </div>
             <button class="btn small ghost sort-button" data-action="sort-menu" data-id="${playlist.id}" aria-haspopup="menu"
                     title="Sort this playlist">${esc(sort ? sortLabel(sort.by) : "Custom order")}${icon("sort")}</button>
           </div>`
        : ""
    }

    <ul class="track-list" data-playlist-id="${playlist.id}"${readOnly ? " data-readonly=\"1\"" : ""}>
      ${shown
        .map((track, index) => {
          const missing = missingAttrs(track);
          return `
        <li class="track-row ${sort || readOnly ? "" : "draggable"} ${missing.cls}"${missing.title}
            data-track-id="${track.id}" data-action="play-from-row" data-id="${track.id}">
          <span class="col-index drag-handle">${index + 1}</span>
          <div class="col-art">${art(track, "art art-sm")}${rowPlay(track)}</div>
          <div class="col-main">
            <div class="t-title">${esc(track.title)}</div>
            <div class="t-artist small muted">${esc(track.artist)}</div>
          </div>
          <div class="col-album small muted">${esc(track.album ?? "")}</div>
          <div class="col-actions">
            ${button("queue-next", "Play next", { id: track.id }, "icon-btn tiny", "queue")}
            ${button("queue-add", "Add to queue", { id: track.id }, "icon-btn tiny", "queueAdd")}
            ${
              readOnly
                ? ""
                : `<button class="icon-btn tiny danger-only" data-action="remove-from-playlist"
                    data-id="${track.id}" data-playlist="${playlist.id}" title="Remove from playlist" aria-label="Remove ${esc(track.title)} from this playlist">${icon("close")}</button>`
            }
            ${rowMore(track, readOnly ? undefined : playlist.id)}
            ${sort || readOnly ? "" : `<span class="queue-grip" title="Drag to move" aria-hidden="true">${icon("dragHandle")}</span>`}
          </div>
          <div class="col-duration small muted">${fmtDuration(track.durationMs)}</div>
        </li>`;
        })
        .join("")}
    </ul>
    <div class="empty playlist-nomatch" hidden>
      <h2>No songs found</h2>
      <p class="muted">Nothing in this playlist matches “<span class="nomatch-query"></span>”.</p>
    </div>
    ${tracks.length === 0 ? `<div class="empty"><h2>Nothing in this playlist yet</h2><p class="muted">Downloads still in progress will appear here as they finish.</p></div>` : ""}`;
}

/**
 * The search inside a playlist. The rows it does not match are hidden in place — never a
 * rebuilt list per key, which for a 2,000-song playlist a phone feels — and the rest keep
 * their numbers in the playlist. A row still plays the whole playlist from that song, as in
 * Spotify. Dragging to reorder waits while a filter hides rows (a drop between two shown rows
 * would not say where among the hidden ones it goes), and while the playlist is sorted.
 */
function applyPlaylistFilter(state: AppState): void {
  const list = document.querySelector<HTMLElement>("#view .track-list[data-playlist-id]");
  if (!list || !state.currentPlaylist) return;
  // the rows are the tracks, in the order shown (sorted or not)
  const tracks = shownPlaylistTracks(state);
  const words = filterWords(state.playlistFilter);
  const filtering = words.length > 0;
  const sorted = !!state.playlistSorts[state.currentPlaylist.playlist.id];
  const readOnly = list.dataset.readonly !== undefined;
  let shown = 0;
  list.querySelectorAll<HTMLElement>(":scope > .track-row").forEach((row, i) => {
    const track = tracks[i];
    const match = !!track && trackMatches(track, words);
    if (row.hidden === match) row.hidden = !match;
    row.classList.toggle("draggable", !filtering && !sorted && !readOnly);
    if (match) shown++;
  });
  const count = document.querySelector("#view .playlist-filter-count");
  if (count) count.textContent = filtering ? `${shown} of ${tracks.length}` : "";
  const none = document.querySelector<HTMLElement>("#view .playlist-nomatch");
  if (none) {
    none.hidden = !filtering || shown > 0;
    const query = none.querySelector(".nomatch-query");
    if (query) query.textContent = state.playlistFilter.trim();
  }
}

function renderDownloads(state: AppState): string {
  if (!state.reachable) return serverOnlyView("Downloads", "The server downloads new songs into your library.");
  const jobs = state.downloads;
  const active = jobs.filter((j) => j.status === "queued" || j.status === "running");
  const finished = jobs.filter((j) => j.status !== "queued" && j.status !== "running");
  const jobRow = (job: DownloadJob) => `
    <li class="download-row">
      <div class="col-art">${art({ artUrl: null, thumbnailUrl: job.thumbnailUrl, title: job.title }, "art art-sm")}</div>
      <div class="col-main">
        <div class="t-title">${esc(job.title)}</div>
        <div class="small muted">
          ${esc(job.artist || "")}
          ${
            job.status === "running"
              ? `· ${(job.progress * 100).toFixed(0)}% ${job.speed ? `· ${esc(job.speed)}` : ""} ${job.eta ? `· ETA ${esc(job.eta)}` : ""}`
              : job.status === "done"
                ? `· saved ${fmtBytes(0) && ""}<span class="pill ok">done</span>`
                : job.status === "error"
                  ? `<span class="pill danger" title="${esc(job.error ?? "")}">${esc((job.error ?? "failed").slice(0, 80))}</span>`
                  : `<span class="pill">${esc(job.status)}</span>`
          }
        </div>
        ${
          job.status === "running" || job.status === "queued"
            ? `<div class="progress"><div class="progress-bar" style="width:${Math.max(2, job.progress * 100).toFixed(1)}%"></div></div>`
            : ""
        }
      </div>
      <div class="col-actions">
        ${
          job.trackId
            ? button("play-track", "Play", { id: job.trackId }, "btn small primary", "play")
            : ""
        }
        ${
          job.status === "queued" || job.status === "running"
            ? button("cancel-server-download", "Cancel", { id: job.id }, "btn small")
            : button("dismiss-download", "Dismiss", { id: job.id }, "btn small ghost")
        }
      </div>
    </li>`;

  return `
    <header class="view-head">
      <div>
        <h1>Downloads</h1>
        <p class="muted">${active.length} active · ${finished.length} finished</p>
      </div>
      <div class="head-actions">
        <button class="btn" data-action="clear-downloads">${icon("trash")}<span>Clear finished</span></button>
      </div>
    </header>
    ${
      jobs.length === 0
        ? `<div class="empty"><h2>No downloads</h2><p class="muted">Search for music and hit Download, or import a playlist.</p></div>`
        : `<section><h2>Active</h2><ul class="track-list">${active.map(jobRow).join("") || '<li class="muted small pad">Nothing downloading right now</li>'}</ul></section>
           <section><h2>Finished</h2><ul class="track-list">${finished.map(jobRow).join("") || '<li class="muted small pad">—</li>'}</ul></section>`
    }`;
}

/**
 * The last view we rendered, so a re-render caused by a state tick (a progress or
 * playback update) does not yank the page back to the top. Only an actual view
 * change should reset the scroll position.
 */
let lastViewKey: string | null = null;

/**
 * What each view is drawn from. A change to anything else — the player's heartbeat, the
 * downloads poll, a toast — leaves the view's DOM untouched, so a half-typed CSV, an open
 * <select> or a text selection survives it.
 */
const VIEW_DEPS: Record<ViewName, StateKey[]> = {
  // Discover also holds the search box (and its results, in place of the shelves) and the Rewind card
  discover: ["discover", "health", "reachable", "preview", "importBusy", "rewind", "searchQuery", "searchResults", "searchLibrary", "searchSuggestions", "searchLoading"],
  library: ["library", "libraryTotal", "librarySort"],
  // (+ what the phone layout's Library shortcuts count: songs, imports, downloads)
  playlists: ["playlists", "home", "importJobs", "downloadsActive"],
  playlist: ["currentPlaylist", "playlistSorts"],
  // a fixed frame: its regions are redrawn on their own (import-view.ts), never by the jobs poll
  import: ["reachable"],
  downloads: ["downloads", "reachable"],
  // its inputs change the theme without a redraw (theme-view.ts); themeRev says when one is due
  theme: ["themeRev", "reachable"],
  friends: ["friends", "reachable"],
  messages: ["gifts", "friends", "messagesWith", "reachable"],
  rewind: ["rewind", "reachable"],
};

/** Returns whether the DOM was actually rewritten. */
function renderView(state: AppState): boolean {
  const container = document.getElementById("view");
  if (!container) return false;
  let html = "";
  let changed: boolean | null = null;
  switch (state.view) {
    case "rewind":
      html = renderRewind(state);
      break;
    case "discover":
      html = renderDiscover(state);
      break;
    case "library":
      html = renderLibrary(state);
      break;
    case "playlist":
      html = renderPlaylist(state);
      break;
    case "playlists":
      html = renderPlaylists(state);
      break;
    case "import":
      html = state.reachable ? renderImportSkeleton() : serverOnlyView("Import", "Importing playlists runs on the server.");
      break;
    case "downloads":
      html = renderDownloads(state);
      break;
    case "theme":
      html = renderThemeView(state);
      break;
    case "friends":
      html = state.reachable ? renderFriendsView(state) : serverOnlyView("Friends", "Friends and sharing live on the server.");
      break;
    case "messages":
      // the thread keeps its place across a redraw (or goes to the newest): noted before, put back after
      noteThreadScroll();
      html = state.reachable ? renderMessagesView(state) : serverOnlyView("Messages", "Songs from friends arrive through the server.");
      break;
  }
  if (changed === null) changed = setHtml(container, html);
  if (changed && state.view === "messages") placeThreadScroll();
  // Opening a different playlist counts as a view change even though the view name is the same.
  const key =
    state.view === "playlist"
      ? `playlist:${state.currentPlaylist?.playlist.id ?? "none"}`
      : state.view === "discover"
        ? discoverViewKey(state)
        : state.view;
  if (key !== lastViewKey) {
    container.scrollTop = 0;
    lastViewKey = key;
  }
  return changed;
}

/** Highlight the playing track's rows in place instead of rebuilding the list. */
function markCurrentRows(trackId: number | null): void {
  document.querySelectorAll<HTMLElement>("#view .track-row").forEach((row) => {
    row.classList.toggle("current", trackId !== null && Number(row.dataset.id) === trackId);
  });
}

// ---------------------------------------------------------------- player bar

/**
 * Slider interaction. While a finger or the mouse holds the seek thumb, the progress loop
 * must not move it; the same goes for the volume thumb and incoming volume updates. This
 * used to be "is the slider focused", which froze the seek bar for good after one click
 * (a clicked range input keeps focus) and made the arrow keys seek from 0.
 */
const sliders = {
  seek: { held: false, touchedAt: -Infinity },
  volume: { held: false, touchedAt: -Infinity },
};

export function setSliderHeld(id: "seek" | "volume", held: boolean): void {
  sliders[id].held = held;
  sliders[id].touchedAt = performance.now();
}

export function noteSliderInput(id: "seek" | "volume"): void {
  sliders[id].touchedAt = performance.now();
}

/** Held, or moved within the last moment (touch browsers do not always report the hold). */
function sliderBusy(id: "seek" | "volume"): boolean {
  const slider = sliders[id];
  return slider.held || performance.now() - slider.touchedAt < 700;
}

/** The fixed skeleton. Built once; everything inside is then updated in place. */
function buildPlayerBar(bar: HTMLElement): void {
  bar.innerHTML = `
    <!-- another device plays (Spotify Connect's coloured bar): opens the device list -->
    <div class="connect-bar hidden">
      <button class="connect-open" data-action="connect" title="Connect to a device">
        <span class="connect-icon">${icon("volume")}</span>
        <span class="connect-label">Playing on <span class="connect-name"></span></span>
      </button>
      <button class="connect-here" data-action="listen-here" title="Move playback to this device">Listen here</button>
    </div>
    <button class="listen-here hidden" data-action="listen-here" title="Play on this device">
      ${icon("play")}<span class="listen-here-label">Tap to listen here</span>
    </button>
    <!-- phone only: the head of the full-screen Now Playing sheet the bar opens into (mobile.ts) -->
    <div class="np-head">
      <button class="icon-btn np-close" data-action="np-close" title="Close" aria-label="Close Now Playing">${icon("chevronDown")}</button>
      <div class="np-label small upper">Now playing</div>
      <button class="icon-btn np-more" data-action="now-playing-menu" title="More options" aria-label="More options for this song">${icon("more")}</button>
    </div>
    <div class="pb-left"></div>

    <div class="pb-center">
      <div class="pb-controls">
        <button class="icon-btn" data-action="toggle-shuffle" title="Shuffle (s)" aria-label="Shuffle">${icon("shuffle")}</button>
        <button class="icon-btn" data-action="previous" title="Previous (←)" aria-label="Previous">${icon("prev")}</button>
        <button class="icon-btn play" data-action="toggle" title="Play/Pause (space)" aria-label="Play">${icon("play")}</button>
        <button class="icon-btn" data-action="next" title="Next (→)" aria-label="Next">${icon("next")}</button>
        <button class="icon-btn" data-action="cycle-repeat" title="Repeat (r)" aria-label="Repeat">${icon("repeat")}</button>
      </div>
      <div class="pb-seek">
        <span class="time small muted" id="time-current">0:00</span>
        <input id="seek" class="seek" type="range" min="0" max="1000" value="0" step="1" aria-label="Seek" />
        <span class="time small muted" id="time-total">0:00</span>
      </div>
    </div>

    <div class="pb-right">
      <button class="icon-btn" data-action="toggle-queue" title="Queue (q)" aria-label="Queue">${icon("queue")}</button>
      <button class="icon-btn" data-action="devices" title="Connect to a device" aria-label="Devices">${icon("devices")}</button>
      <button class="icon-btn" data-action="toggle-mute" title="Mute (m)" aria-label="Mute">${icon("volume")}</button>
      <input id="volume" class="volume" type="range" min="0" max="100" value="80" aria-label="Volume" />
    </div>`;
}

function playerLeft(track: Track | null, queued: number): string {
  if (track) {
    return `${art(track, "art art-md")}
       <div class="pb-meta">
         <div class="pb-title" title="${esc(track.title)}">${esc(track.title)}</div>
         <div class="pb-artist small muted">${esc(track.artist || "Unknown")}</div>
       </div>
       <button class="icon-btn tiny pb-add" data-action="add-to-playlist" data-id="${track.id}" title="Add to playlist" aria-label="Add to playlist">${icon("plus")}</button>`;
  }
  // the queue ran out (repeat off) but is still there: play starts it over
  const sub = queued > 0 ? `${queued} track${queued === 1 ? "" : "s"} queued — press play to start again` : "Pick something to start";
  return `<div class="art art-md art-fallback">♪</div><div class="pb-meta"><div class="pb-title muted">${queued > 0 ? "Stopped" : "Nothing playing"}</div><div class="small muted">${sub}</div></div>`;
}

function renderPlayerBar(state: AppState): void {
  const bar = document.getElementById("playerbar");
  if (!bar) return;
  if (!bar.querySelector("#seek")) buildPlayerBar(bar);
  const player = state.player;
  const track = player?.track ?? null;
  const find = <T extends Element = HTMLElement>(selector: string) => bar.querySelector(selector) as T | null;

  setHtml(find(".pb-left"), playerLeft(track, player?.queue.length ?? 0));

  const toggle = find('[data-action="toggle"]');
  if (toggle) {
    setHtml(toggle, icon(player?.isPlaying ? "pause" : "play"));
    toggle.setAttribute("aria-label", player?.isPlaying ? "Pause" : "Play");
  }
  const shuffleButton = find('[data-action="toggle-shuffle"]');
  shuffleButton?.classList.toggle("on", !!player?.shuffle);
  shuffleButton?.setAttribute("aria-pressed", String(!!player?.shuffle));
  const repeat: RepeatMode = player?.repeat ?? "off";
  const repeatButton = find('[data-action="cycle-repeat"]');
  if (repeatButton) {
    const repeatIcon: Record<RepeatMode, string> = { off: "repeat", all: "repeat", one: "repeatOne" };
    repeatButton.classList.toggle("on", repeat !== "off");
    setHtml(repeatButton, icon(repeatIcon[repeat]));
    repeatButton.title = `Repeat: ${repeat} (r)`;
    // three states: pressed says that it is on, the label which way
    repeatButton.setAttribute("aria-pressed", String(repeat !== "off"));
    repeatButton.setAttribute("aria-label", repeat === "one" ? "Repeat this song" : "Repeat");
  }
  const total = find("#time-total");
  if (total) total.textContent = fmtDuration(player?.durationMs ?? 0);

  find('[data-action="toggle-queue"]')?.classList.toggle("on", state.queueOpen);

  const volumeValue = player?.muted ? 0 : (player?.volume ?? 0.8);
  const mute = find('[data-action="toggle-mute"]');
  if (mute) {
    setHtml(mute, icon(volumeValue === 0 ? "muted" : "volume"));
    mute.title = `${volumeValue === 0 ? "Unmute" : "Mute"} (m)`;
    mute.setAttribute("aria-pressed", String(volumeValue === 0));
  }
  const volume = find<HTMLInputElement>("#volume");
  if (volume && !sliderBusy("volume")) {
    volume.value = String(Math.round(volumeValue * 100));
    volume.style.setProperty("--fill", `${Math.round(volumeValue * 100)}%`);
  }

  renderListenHere(bar, state);
}

/**
 * Where the music plays, on the player bar. Another device plays: the coloured "Playing on
 * <it>" bar (Spotify Connect's) — tapping it opens the device list, "Listen here" moves
 * playback to this device. This device plays but the browser refused to autoplay: the "Tap to
 * listen here" pill (starts it in the tap). Neither otherwise.
 */
function renderListenHere(bar: HTMLElement, state: AppState): void {
  const player = state.player;
  // another tab of this browser plays: worth saying while it does (paused, play plays here)
  const otherTab = isThisDevice(player?.activeDevice);
  const elsewhere = !!player?.track && !!player.activeDevice && !audio.isActiveHere(player) && (!otherTab || player.isPlaying);
  // playing, but on no device yet (started by a script, or from before devices were tracked)
  const unclaimed = !!player?.track && player.isPlaying && !player.activeDevice;
  const blocked = !elsewhere && !!player?.isPlaying && (state.autoplayBlocked || unclaimed);
  const connect = bar.querySelector<HTMLElement>(".connect-bar");
  if (connect) {
    connect.classList.toggle("hidden", !elsewhere);
    const name = connect.querySelector(".connect-name");
    const text = otherTab ? "another tab" : (player?.activeDevice?.name ?? "another device");
    if (name && name.textContent !== text) name.textContent = text;
    setHtml(connect.querySelector(".connect-icon"), icon(elsewhere && player?.activeDevice ? deviceIcon(player.activeDevice.name) : "volume"));
  }
  const button = bar.querySelector<HTMLElement>(".listen-here");
  button?.classList.toggle("hidden", !blocked);
  bar.classList.toggle("blocked", blocked);
  bar.classList.toggle("remote", elsewhere);
  bar.querySelector('.pb-right [data-action="devices"]')?.classList.toggle("on", elsewhere);
}

function deviceIcon(name: string): string {
  const kind = deviceKind(name);
  return kind === "phone" ? "smartphone" : kind;
}

/** Bars that bounce while the device they sit next to plays (a still speaker while paused). */
function playingMark(playing: boolean): string {
  return playing
    ? `<span class="eq" aria-label="Playing"><span></span><span></span><span></span></span>`
    : `<span class="device-speaker" aria-label="Paused">${icon("volume")}</span>`;
}

/** The device list is showing its rename field (a redraw must not throw away what is typed). */
let renamingDevice = false;

/**
 * "Connect to a device", after Spotify's: this device at the top ("Listening on" when it is the
 * one that plays), then "Select a device" — every other device with the player open. The one
 * that plays is in the accent colour, with bars that move while it plays. Picking a device
 * moves playback there, from where it is (main.ts "transfer-to"); this device's name can be
 * changed here. Redrawn as devices come and go (refreshDevicesModal).
 */
export function renderDevicesModal({ rename = false }: { rename?: boolean } = {}): void {
  const host = document.getElementById("modal");
  if (!host) return;
  renamingDevice = rename;
  const state = getState();
  const player = state.player;
  const active = player?.activeDevice?.id ?? null;
  const playing = !!player?.track && !!player.isPlaying;
  const others = state.devices.filter((device) => device.id !== thisDevice.id);
  // the device that plays, when it has not shown up in the list (yet): it is listed all the same
  if (player?.activeDevice && active !== thisDevice.id && !others.some((device) => device.id === active)) {
    others.unshift(player.activeDevice);
  }
  const playingHere = active === thisDevice.id;
  const status = (id: string) => (id !== active ? "" : !player?.track ? "Ready" : playing ? "Playing" : "Paused");
  const row = (device: DeviceInfo, here: boolean) => {
    const current = device.id === active;
    const note = here ? [current ? status(device.id) : "", device.name].filter(Boolean).join(" · ") : status(device.id) || "Available";
    return `<li class="device-item">
      <button class="device-row${current ? " current" : ""}${here ? " here" : ""}" data-action="transfer-to" data-device-id="${esc(device.id)}"${current ? ' aria-current="true"' : ""}>
        <span class="device-icon">${icon(deviceIcon(here ? thisDevice.name : device.name))}</span>
        <span class="device-text"><span class="device-name">${esc(here ? "This device" : device.name)}</span><span class="device-note small">${esc(note)}</span></span>
        ${current ? playingMark(playing) : ""}
      </button>
      ${here ? `<button class="icon-btn device-rename" data-action="rename-device" title="Rename this device" aria-label="Rename this device">${icon("edit")}</button>` : ""}
    </li>`;
  };
  const renameForm = `
      <div class="modal-new device-rename-form">
        <input id="device-name-input" type="text" maxlength="40" value="${esc(thisDevice.name)}" aria-label="This device's name" autocomplete="off" />
        <button class="btn primary" data-action="save-device-name">${icon("check")}<span>Save</span></button>
      </div>`;
  host.classList.add("open");
  host.innerHTML = `
    <div class="modal-card devices-card" role="dialog" aria-label="Connect to a device">
      <h2>Connect to a device</h2>
      <h3 class="device-heading small upper">${playingHere ? "Listening on" : "This device"}</h3>
      <ul class="device-list">${row(thisDevice, true)}</ul>
      ${rename ? renameForm : ""}
      <h3 class="device-heading small upper">Select a device</h3>
      ${
        others.length > 0
          ? `<ul class="device-list">${others.map((device) => row(device, false)).join("")}</ul>`
          : `<p class="small muted device-empty">No other devices. Open mousa on another phone or computer signed in to this account and it shows up here.</p>`
      }
      <button class="btn ghost" data-action="close-modal">Close</button>
    </div>`;
  if (rename) {
    const input = document.getElementById("device-name-input") as HTMLInputElement | null;
    input?.focus();
    input?.select();
  }
}

/** The device list, if it is open: drawn again for the devices and player now held. */
function refreshDevicesModal(): void {
  if (renamingDevice || !document.querySelector("#modal.open .devices-card")) return;
  renderDevicesModal();
}

/** Paint the volume thumb's fill while it is being dragged (the state lags behind). */
export function paintVolume(percent: number): void {
  const volume = document.getElementById("volume") as HTMLInputElement | null;
  volume?.style.setProperty("--fill", `${Math.max(0, Math.min(100, percent))}%`);
}

/**
 * One entry of the queue drawer. `upcoming` entries can be removed and dragged to another place
 * among the upcoming ones (row-drag.ts: by the grip, or with the mouse anywhere on the row).
 */
function queueRow(item: QueueItem, cls: string, { removable = false, upcoming = false } = {}): string {
  const missing = missingAttrs(item.track);
  return `
          <li class="queue-row ${cls} ${missing.cls}${upcoming ? " upcoming" : ""}" data-action="jump-queue" data-index="${item.index}" data-track="${item.track.id}"${missing.title}>
            <div class="col-art">${art(item.track, "art art-sm")}${rowPlay(item.track)}</div>
            <div class="col-main">
              <div class="t-title">${esc(item.track.title)}</div>
              <div class="small muted">${esc(item.track.artist)}</div>
            </div>
            <div class="queue-row-actions">
              ${removable ? `<button class="icon-btn tiny" data-action="remove-queue" data-index="${item.index}" title="Remove from queue" aria-label="Remove ${esc(item.track.title)} from the queue">${icon("close")}</button>` : ""}
              ${upcoming ? `<span class="queue-grip" title="Drag to move" aria-hidden="true">${icon("dragHandle")}</span>` : ""}
            </div>
          </li>`;
}

/** A song found by the drawer's "Add songs" field: added to the queue (the row) or to play next (its button). */
function queueAddRow(track: Track): string {
  const missing = missingAttrs(track);
  return `
          <li class="queue-row add-row ${missing.cls}" data-action="queue-add" data-id="${track.id}"${missing.title}>
            <div class="col-art">${art(track, "art art-sm")}</div>
            <div class="col-main">
              <div class="t-title">${esc(track.title)}</div>
              <div class="small muted">${esc(track.artist || "Unknown artist")}</div>
            </div>
            <div class="queue-row-actions">
              ${button("queue-next", "Play next", { id: track.id }, "icon-btn tiny", "queue")}
              ${button("queue-add", "Add to queue", { id: track.id }, "icon-btn tiny", "queueAdd")}
            </div>
          </li>`;
}

/** Where the music is from, for the drawer: a playlist's name, the library, an artist. */
function contextLabel(state: AppState, context: string | null | undefined): string {
  if (!context) return "";
  if (context === "library") return "Your library";
  if (context.startsWith("artist:")) return context.slice("artist:".length);
  if (context.startsWith("playlist:")) {
    const id = Number(context.slice("playlist:".length));
    return state.playlists.find((p) => p.id === id)?.name ?? "";
  }
  return "";
}

function songCount(n: number): string {
  return `${n.toLocaleString()} song${n === 1 ? "" : "s"}`;
}

/**
 * The queue in the order it will actually PLAY. With shuffle on that is the server's
 * permutation (`playOrder`), not the list order — showing the list order meant "Up next"
 * named songs that were not going to play next. A server too old to send the order gets
 * the list order with a note that says so.
 *
 * `queued` is how many of `upcoming`, from the top, are songs the user queued (Spotify's "Next
 * in queue", above "Next from …"): only those right after the current one count, as only those
 * play next — the server keeps them there; a state this device moved on by itself may still
 * name the one it moved on to, which is the current one now.
 */
export function queueInPlayOrder(player: PlayerState | null): {
  current: QueueItem | null;
  upcoming: QueueItem[];
  queued: number;
  played: QueueItem[];
  exact: boolean;
} {
  if (!player || player.queue.length === 0) return { current: null, upcoming: [], queued: 0, played: [], exact: true };
  // always by QueueItem.index: after a library delete the array position no longer matches
  const byIndex = new Map(player.queue.map((item) => [item.index, item]));
  const known = playOrderOf(player);
  const order = known ?? player.queue.map((item) => item.index);
  const pick = (indices: number[]) => indices.map((i) => byIndex.get(i)).filter((item): item is QueueItem => !!item);
  if (!player.track) {
    // stopped at the end with the queue kept: play starts again from queueIndex
    let from = order.indexOf(player.queueIndex);
    if (from < 0) from = 0;
    return { current: null, upcoming: pick(order.slice(from)), queued: 0, played: pick(order.slice(0, from)), exact: known !== null };
  }
  const at = playOrderIndexOf(player, order);
  if (at < 0) return { current: byIndex.get(player.queueIndex) ?? null, upcoming: pick(order), queued: 0, played: [], exact: known !== null };
  const upcoming = pick(order.slice(at + 1));
  const queuedSet = new Set(player.queued ?? []);
  let queued = 0;
  while (queued < upcoming.length && queuedSet.has((upcoming[queued] as QueueItem).index)) queued++;
  return {
    current: byIndex.get(order[at] as number) ?? null,
    upcoming,
    queued,
    played: pick(order.slice(0, at)),
    exact: known !== null,
  };
}

/** While a queue entry is dragged (row-drag.ts), the lists hold still: a redraw would pull the row from under the pointer. */
let queueHeld = false;

/** The page was changed by hand (a dragged row): the next render writes it again, the same or not. */
export function invalidateView(): void {
  const view = document.getElementById("view");
  if (view) lastHtml.delete(view);
}

export function holdQueue(held: boolean): void {
  queueHeld = held;
  if (held) return;
  // let go: drawn again from the state, whatever arrived meanwhile — and even if nothing did,
  // since the dragged row was moved by hand (a refused move must put it back)
  const lists = document.querySelector("#queue .queue-lists");
  if (lists) lastHtml.delete(lists);
  renderQueue(getState());
}

/**
 * The drawer's frame, built once: the "Add songs" field keeps what is typed, and its focus,
 * while the lists under it are redrawn.
 */
function buildQueueDrawer(drawer: HTMLElement): void {
  drawer.innerHTML = `
    <header class="drawer-head">
      <h2>Queue</h2>
      <div class="row gap">
        <button class="btn small ghost sort-button queue-sort" data-action="queue-sort-menu" aria-haspopup="menu" title="Sort the songs that come next">Sort${icon("sort")}</button>
        <button class="btn small ghost queue-autoplay" data-action="toggle-autoplay" aria-pressed="false"
                title="When the queue runs out, keep playing songs picked from your library">Autoplay</button>
        <button class="btn small ghost queue-clear" data-action="clear-queue" title="Remove every song but the one playing">${icon("close")}<span>Clear queue</span></button>
        <button class="icon-btn" data-action="toggle-queue" title="Close (q)" aria-label="Close the queue">${icon("close")}</button>
      </div>
    </header>
    <div class="drawer-body">
      <div class="queue-add">
        <div class="search-bar compact">
          ${icon("search")}
          <input id="queue-add-input" type="search" placeholder="Add songs from your library" aria-label="Find songs to add to the queue"
                 autocomplete="off" spellcheck="false" />
        </div>
        <div class="queue-add-results"></div>
      </div>
      <div class="queue-lists"></div>
    </div>`;
}

function queueAddResults(state: AppState): string {
  const { query, results, loading } = state.queueSearch;
  if (!query.trim()) return "";
  if (!state.reachable) return `<p class="small muted pad">Adding to the queue needs the server — you're offline.</p>`;
  if (results.length === 0) return loading ? "" : `<p class="small muted pad">No songs in your library match “${esc(query.trim())}”.</p>`;
  return `<ul class="queue-list">${results.map(queueAddRow).join("")}</ul>`;
}

function queueLists(state: AppState): string {
  const player = state.player;
  const { current, upcoming, queued, played, exact } = queueInPlayOrder(player);
  const stopped = !!player && !player.track && upcoming.length > 0;
  const from = contextLabel(state, player?.context);
  const heading = (title: string, note = "") =>
    `<h3 class="small upper muted">${esc(title)}${note ? `<span class="queue-note"> · ${esc(note)}</span>` : ""}</h3>`;
  const summary = (items: QueueItem[]) => `${songCount(items.length)} · ${fmtDuration(totalDuration(items.map((item) => item.track)))}`;
  const list = (items: QueueItem[]) =>
    `<ul class="queue-list" data-queue-upcoming>${items.map((item) => queueRow(item, "", { removable: true, upcoming: true })).join("")}</ul>`;
  if (!current && upcoming.length === 0 && played.length === 0) {
    return `
      <div class="queue-empty">
        <h3>Your queue is empty</h3>
        <p class="small muted">Find songs above, or pick <strong>Add to queue</strong> on any song or playlist — right-click it, or its ⋯.</p>
      </div>`;
  }
  // stopped (the queue ran out): the first upcoming one is where play starts again
  const next = stopped ? upcoming.slice(1) : upcoming;
  const head = current ?? (stopped ? upcoming[0] : undefined);
  // as in Spotify: what the user queued plays first ("Next in queue"), then the rest of what
  // was started ("Next from" it) — both draggable, as one list (row-drag.ts)
  const mine = next.slice(0, queued);
  const rest = next.slice(queued);
  const restTitle = from ? `Next from: ${from}` : "Next up";
  return `
      ${
        head
          ? `${heading(stopped ? "Stopped — play starts here" : "Now playing", from && rest.length === 0 ? `from ${from}` : "")}
             <ul class="queue-list">${queueRow(head, current ? "current" : "", { removable: true, upcoming: stopped })}</ul>`
          : ""
      }
      ${mine.length > 0 ? `${heading("Next in queue", summary(mine))}${list(mine)}` : ""}
      ${
        rest.length > 0
          ? `${heading(restTitle, summary(rest))}${list(rest)}`
          : mine.length > 0
            ? ""
            : `${heading("Next up")}<p class="small muted pad">Nothing after this song. Add some from the field above${
                player?.autoplay === false ? ", or turn on Autoplay to keep the music going" : ""
              }.</p>`
      }
      ${
        !exact
          ? `<p class="small muted pad">Shuffle is on: this is the list order — this server does not say which song it will pick next.</p>`
          : ""
      }
      ${
        played.length > 0
          ? `${heading("Played")}
             <ul class="queue-list dim">${played.map((item) => queueRow(item, "")).join("")}</ul>`
          : ""
      }`;
}

/** Returns whether the drawer's lists were actually rewritten. */
function renderQueue(state: AppState): boolean {
  const drawer = document.getElementById("queue");
  if (!drawer) return false;
  drawer.classList.toggle("open", state.queueOpen);
  // A closed drawer is only slid off-screen, so its rows are laid out like any others. Drawn
  // on every queue or track change, a long queue (a 2,000-song playlist is a megabyte of
  // rows) held a phone's main thread for most of a second after every tap — and the audio
  // the tap had just started waited behind it. So it is drawn when it opens, and while open.
  if (!state.queueOpen) return false;
  if (!drawer.querySelector(".queue-lists")) buildQueueDrawer(drawer);
  const added = setHtml(drawer.querySelector(".queue-add-results"), queueAddResults(state));
  const clear = drawer.querySelector<HTMLButtonElement>(".queue-clear");
  // nothing but (at most) the song that plays: nothing to clear
  if (clear) clear.disabled = (state.player?.queue.length ?? 0) <= (state.player?.track ? 1 : 0);
  const autoplay = drawer.querySelector<HTMLButtonElement>(".queue-autoplay");
  if (autoplay) {
    // an older server, or a queue made up offline, says nothing: it cannot be switched
    const on = state.player?.autoplay;
    autoplay.hidden = on === undefined;
    autoplay.classList.toggle("on", !!on);
    autoplay.setAttribute("aria-pressed", String(!!on));
  }
  const sort = drawer.querySelector<HTMLButtonElement>(".queue-sort");
  // fewer than two songs to come: nothing to sort
  if (sort) sort.disabled = queueInPlayOrder(state.player ?? null).upcoming.length < 2;
  if (queueHeld) return added;
  return setHtml(drawer.querySelector(".queue-lists"), queueLists(state)) || added;
}

function renderToast(state: AppState): void {
  const host = document.getElementById("toasts");
  if (!host) return;
  const shown = state.toast;
  const action = shown?.action ? `<button class="toast-action" data-action="toast-action">${esc(shown.action.label)}</button>` : "";
  setHtml(host, shown ? `<div class="toast ${shown.kind}"><span>${esc(shown.text)}</span>${action}</div>` : "");
}

let lastTrackId: number | null | undefined;

/**
 * Render what changed, then restore focus and caret position.
 *
 * A rebuilt view replaces its DOM wholesale (`innerHTML`), which destroys whatever input
 * the user is typing into, so focus and the selection are put back afterwards. `changed`
 * lists the state keys that changed since the last render; without it everything is
 * drawn (boot, account changes).
 */
export function render(state: AppState, changed?: ReadonlySet<StateKey>): void {
  const all = !changed;
  const has = (...keys: StateKey[]) => all || keys.some((key) => changed.has(key));

  const active = document.activeElement;
  const isText =
    (active instanceof HTMLInputElement && active.type !== "range") || active instanceof HTMLTextAreaElement;
  const focusId = isText && active.id ? active.id : null;
  const selectionStart = isText ? active.selectionStart : null;
  const selectionEnd = isText ? active.selectionEnd : null;

  if (has("reachable", "waitingForServer")) renderNetBar(state.reachable, state.waitingForServer);
  if (has("view", "playlists", "currentPlaylist", "downloadsActive", "home", "health", "importJobs", "friends", "gifts")) renderSidebar(state);
  if (all) renderAccount();
  const drawn = has("view", ...VIEW_DEPS[state.view]) ? renderView(state) : false;
  // the Import view's regions follow their own state; a freshly drawn frame gets all of them
  // (offline the frame is not there: the view says it needs the server)
  const regions =
    state.view === "import" && state.reachable ? renderImportRegions(state, drawn || all ? undefined : changed) : false;
  const viewChanged = drawn || regions;
  if (state.view === "playlist" && (viewChanged || has("playlistFilter"))) applyPlaylistFilter(state);
  const trackId = state.player?.track?.id ?? null;
  if (viewChanged || trackId !== lastTrackId) {
    markCurrentRows(trackId);
    lastTrackId = trackId;
  }
  if (has("player", "queueOpen", "autoplayBlocked")) renderPlayerBar(state);
  if (has("player", "devices")) refreshDevicesModal();
  if (has("player", "offlineRev")) markPlayerCached(state);
  const queueDrawn = has("player", "queueOpen", "queueSearch", "reachable", "playlists") ? renderQueue(state) : false;
  // "downloaded" / "not on this device" marks, in place like the current-track highlight:
  // a finished download only toggles classes, it never rebuilds a view
  if (viewChanged || queueDrawn || has("offlineRev", "reachable")) markOfflineRows(state.reachable);
  if (has("toast")) renderToast(state);

  if (!focusId || !viewChanged) return;
  const restored = document.getElementById(focusId);
  if (!(restored instanceof HTMLInputElement) && !(restored instanceof HTMLTextAreaElement)) return;
  if (restored === active) return; // same node survived, nothing to restore
  restored.focus();
  if (selectionStart !== null && selectionEnd !== null) {
    try {
      restored.setSelectionRange(selectionStart, selectionEnd);
    } catch {
      /* some input types reject selection APIs */
    }
  }
}

function paintProgress(positionMs: number, durationMs: number): void {
  const seek = document.getElementById("seek") as HTMLInputElement | null;
  const current = document.getElementById("time-current");
  if (current) current.textContent = fmtDuration(positionMs);
  if (seek) {
    const ratio = durationMs > 0 ? Math.max(0, Math.min(1, positionMs / durationMs)) : 0;
    seek.value = String(Math.round(ratio * 1000));
    seek.style.setProperty("--fill", `${(ratio * 100).toFixed(2)}%`);
  }
}

/** Update only the seek bar + clock (called every frame while playing). */
export function updateProgress(positionMs: number, durationMs: number): void {
  // while the thumb is held it shows where the user is dragging, not where playback is
  if (sliderBusy("seek")) return;
  paintProgress(positionMs, durationMs);
}

/** Show a dragged-to position before it is committed. */
export function previewSeek(positionMs: number, durationMs: number): void {
  paintProgress(positionMs, durationMs);
}

// ---------------------------------------------------------------- playlist picker

/** What a playlist pick adds: songs of the library (their ids), or a search result (downloaded into it). */
function pickWhat(tracks: number[], video?: string): string {
  return video ? `data-video="${esc(video)}"` : `data-tracks="${tracks.join(",")}"`;
}

/** "Add to…": the account's playlists, and a new one. `video`: a search result, downloaded into the one picked. */
export function renderPlaylistPicker(tracks: number[], video?: string): void {
  const state = getState();
  const host = document.getElementById("modal");
  if (!host) return;
  const what = pickWhat(tracks, video);
  host.classList.add("open");
  host.innerHTML = `
    <div class="modal-card">
      <h2>Add ${tracks.length > 1 ? `${tracks.length} tracks` : video ? "song" : "track"} to…</h2>
      ${video ? `<p class="small muted">It is downloaded, and goes into the playlist once it is in your library.</p>` : ""}
      <ul class="modal-list">
        ${state.playlists
          .map(
            (p: Playlist) =>
              `<li><button class="modal-item" data-action="pick-playlist" data-id="${p.id}" data-name="${esc(p.name)}" ${what}>
                 ${icon("playlists")}<span class="modal-item-name">${esc(p.name)}</span> <span class="muted small">${p.trackCount}</span>
               </button></li>`,
          )
          .join("")}
      </ul>
      <div class="modal-new">
        <input id="new-playlist-name" type="text" placeholder="New playlist name" />
        <button class="btn primary" data-action="create-playlist-for" ${what}>${icon("plus")}<span>Create</span></button>
      </div>
      <button class="btn ghost" data-action="close-modal">Cancel</button>
    </div>`;
}

/** A new, empty playlist — or, given tracks (a context menu's "Add to playlist › New playlist"), one with them in it. */
export function renderNewPlaylistModal(tracks: number[] = [], video?: string): void {
  const host = document.getElementById("modal");
  if (!host) return;
  host.classList.add("open");
  host.innerHTML = `
    <div class="modal-card">
      <h2>New playlist</h2>
      <div class="modal-new">
        <input id="new-playlist-name" type="text" placeholder="Playlist name" autofocus />
        ${
          tracks.length > 0 || video
            ? `<button class="btn primary" data-action="create-playlist-for" ${pickWhat(tracks, video)}>${icon("plus")}<span>Create</span></button>`
            : `<button class="btn primary" data-action="create-playlist">${icon("plus")}<span>Create</span></button>`
        }
      </div>
      <button class="btn ghost" data-action="close-modal">Cancel</button>
    </div>`;
  setTimeout(() => (document.getElementById("new-playlist-name") as HTMLInputElement | null)?.focus(), 0);
}

/** How long the sleep timer has left, in words; null when none is set. */
export function sleepLeft(player: PlayerState | null): string | null {
  if (player?.sleepAfterTrack) return "After this song";
  const left = player?.sleepAt ? player.sleepAt - Date.now() : 0;
  return left > 0 ? `${Math.max(1, Math.round(left / 60_000))} min left` : null;
}

/** The sleep timer, from the menu of the song that plays: the music pauses by itself. */
export function renderSleepModal(): void {
  const host = document.getElementById("modal");
  if (!host) return;
  const player = getState().player;
  const left = sleepLeft(player);
  const choice = (label: string, minutes: string, checked = false) =>
    `<li><button class="sheet-item${checked ? " checked" : ""}" data-action="set-sleep" data-minutes="${minutes}">${icon(checked ? "check" : "bedtime")}<span>${label}</span></button></li>`;
  host.classList.add("open");
  host.innerHTML = `
    <div class="modal-card" role="dialog" aria-label="Sleep timer">
      <h2>Sleep timer</h2>
      <p class="small muted">${left ? `On: ${player?.sleepAfterTrack ? "the music pauses when this song ends" : left}.` : "Pause the music after a while, on whichever device plays it."}</p>
      <ul class="sheet-list">
        ${[15, 30, 60].map((minutes) => choice(`${minutes} minutes`, String(minutes))).join("")}
        ${choice("End of this song", "track", !!player?.sleepAfterTrack)}
        ${left ? choice("Turn off", "off") : ""}
      </ul>
      <button class="btn ghost block" data-action="close-modal">Cancel</button>
    </div>`;
}

export function closeModal(): void {
  const host = document.getElementById("modal");
  renamingDevice = false;
  if (!host) return;
  host.classList.remove("open");
  host.innerHTML = "";
}

// ---------------------------------------------------------------- account

/**
 * The account chip in the sidebar: avatar, name, and either "Sign in to sync" (anonymous)
 * or "Sign out". Signing in is what makes the data portable — it links this browser's
 * anonymous account to the real one, so playlists and history follow the account.
 */
export function renderAccount(): void {
  const host = document.getElementById("account");
  if (!host) return;
  const account = currentAccount();
  const config = accountConfig();

  if (!account) {
    host.innerHTML = `
      <button class="account-chip" data-action="sign-in-prompt" aria-label="Sign in">
        <div class="avatar">?</div>
        <div class="account-text">
          <div class="account-name small">Not signed in</div>
        </div>
        <span class="account-cta">Sign in</span>
      </button>`;
    return;
  }

  const avatar = account.image
    ? `<img class="avatar" src="${esc(account.image)}" alt="" referrerpolicy="no-referrer" />`
    : `<div class="avatar">${esc(initials(account))}</div>`;

  const label = account.isAnonymous
    ? "Guest"
    : (account.name?.trim() || accountHandle(account) || "Account");
  const sub = account.isAnonymous
    ? "Data stays on this device"
    : account.username && account.email
      ? `${account.username} · ${account.email}`
      : accountHandle(account);

  // The chip itself opens the account dialog: on a phone the sidebar shrinks to a top bar
  // and the chip (just the avatar there) is the way in to sign-in, car access and sign-out.
  host.innerHTML = `
    <button class="account-chip" data-action="sign-in-prompt" title="${esc(sub)}" aria-label="Account: ${esc(label)}">
      ${avatar}
      <div class="account-text">
        <div class="account-name">${esc(label)}</div>
        <div class="account-sub small muted">${esc(sub)}</div>
      </div>
      ${account.isAnonymous ? `<span class="account-cta">Sign in</span>` : ""}
    </button>
    ${
      account.isAnonymous
        ? // Google only exists here once the server has its credentials
          config.googleEnabled
          ? `<button class="btn primary small block" data-action="sign-in-google">Continue with Google</button>
             <button class="btn ghost small block" data-action="sign-in-prompt">Sign in another way</button>`
          : `<button class="btn primary small block" data-action="sign-in-prompt">Sign in with email</button>`
        : `<div class="account-actions">
             <button class="btn ghost small" data-action="sign-in-prompt" title="Device tokens for scripts and other clients">${icon("key")}<span>Device tokens</span></button>
             <button class="btn ghost small" data-action="sign-out">${icon("logout")}<span>Sign out</span></button>
           </div>`
    }`;
}

/**
 * The sign-in page. With sign-in required (the default) it is all there is until an account
 * is signed in: the app shell stays hidden (`body[data-auth="gate"]`) and nothing is loaded.
 * Email + password; "Continue with Google" only when the server has Google credentials.
 * "Create one" only when the server takes sign-ups (`signUpEnabled`) — mousa's sign-up is
 * closed, so the page says to ask the owner instead. The fields and actions are the sign-in
 * modal's, so main.ts handles both the same way.
 *
 * A real <form>: Enter submits it (the browser clicks the submit button, which carries the
 * data-action), and password managers recognise it as a login form.
 *
 * `notice` is a status line above the form ("Can't reach the server — retrying…").
 */
export function renderSignInPage(mode: "signin" | "signup" = "signin", needsToken = false, notice: string | null = null): void {
  const host = document.getElementById("gate");
  if (!host) return;
  const config = accountConfig();
  const signingUp = mode === "signup" && config.signUpEnabled;
  host.innerHTML = `
    <div class="gate-card">
      <div class="gate-brand">
        <img class="gate-logo" src="/icons/icon.svg" alt="" width="40" height="40" />
        <span class="brand-mark">mousa</span>
      </div>
      <h1 class="gate-title">${signingUp ? "Create an account" : "Sign in"}</h1>
      ${notice ? `<p class="small" role="status">${esc(notice)}</p>` : ""}
      <p class="small muted">
        ${
          signingUp
            ? "One account per person: your playlists, queue and history live with it, on every device."
            : "Sign in to listen. Your playlists, queue and history live with your account."
        }
      </p>
      ${
        config.googleEnabled
          ? `<button class="btn primary block" data-action="sign-in-google">Continue with Google</button>
             <div class="divider"><span>or</span></div>`
          : ""
      }
      <form class="form-col" id="gate-form" onsubmit="return false" novalidate>
        ${signingUp ? `<input id="account-name" type="text" placeholder="Your name" autocomplete="name" />` : ""}
        ${
          signingUp
            ? `<input id="account-email" type="email" placeholder="you@example.com" autocomplete="email" autocapitalize="off" spellcheck="false" />`
            : `<input id="account-email" type="text" placeholder="Email or username" autocomplete="username" autocapitalize="off" spellcheck="false" />`
        }
        <input id="account-password" type="password" placeholder="${signingUp ? "Password (at least 4 characters)" : "Password"}" autocomplete="${signingUp ? "new-password" : "current-password"}" />
        <button class="btn ${config.googleEnabled ? "" : "primary "}block" data-action="${signingUp ? "sign-up-email" : "sign-in-email"}">${signingUp ? "Create account" : "Sign in"}</button>
      </form>
      <div class="modal-switch small muted">
        ${
          signingUp
            ? `Already have an account? <button class="linklike" data-action="sign-in-prompt">Sign in</button>`
            : config.signUpEnabled
              ? `No account yet? <button class="linklike" data-action="sign-up-prompt">Create one</button>`
              : `No account yet? Ask the owner for an account.`
        }
      </div>
      ${needsToken || token() ? `<button class="btn ghost block small" data-action="token-prompt">Server token…</button>` : ""}
    </div>`;
  const firstField = signingUp ? "account-name" : "account-email";
  setTimeout(() => (document.getElementById(firstField) as HTMLInputElement | null)?.focus(), 0);
}

/**
 * The server-wide access token (MOUSA_TOKEN). An app installed to the iOS home screen keeps
 * its own storage, apart from Safari's, and always starts at "/" — so a ?token= once opened
 * in Safari never reaches it. When the server refuses us for want of the token, or from the
 * account dialog, it can be pasted, changed or cleared here.
 */
export function renderTokenModal(reason: "rejected" | "settings"): void {
  const host = document.getElementById("modal");
  if (!host) return;
  // already asking: do not wipe what is being typed when the next request fails too
  if (host.classList.contains("open") && document.getElementById("token-input")) return;
  const stored = token();
  host.classList.add("open");
  host.innerHTML = `
    <div class="modal-card">
      <h2>Server token</h2>
      <p class="small muted">
        ${
          reason === "rejected"
            ? stored
              ? "The server refused the token this app has stored. Paste the current one."
              : "This server is protected by an access token. Paste it once — this app keeps it."
            : stored
              ? "This app has a server token stored. Replace it, or clear it if the server no longer uses one."
              : "Only needed when the server was started with MOUSA_TOKEN."
        }
      </p>
      <form class="form-col" onsubmit="return false">
        <input id="token-input" type="password" placeholder="Server token" autocomplete="off" autocapitalize="off" spellcheck="false" />
        <button class="btn primary block" data-action="save-token">${icon("check")}<span>Save and reload</span></button>
      </form>
      ${stored ? `<button class="btn block" data-action="clear-token">${icon("trash")}<span>Clear the stored token</span></button>` : ""}
      <button class="btn ghost block" data-action="close-modal">Close</button>
    </div>`;
  setTimeout(() => (document.getElementById("token-input") as HTMLInputElement | null)?.focus(), 0);
}

/** Sign-in modal: Google when configured, email + password always, plus car access. */
export function renderSignInModal(mode: "signin" | "signup" = "signin"): void {
  const host = document.getElementById("modal");
  if (!host) return;
  const account = currentAccount();
  const config = accountConfig();
  const signedIn = !!account && !account.isAnonymous;
  // "Create account" exists only on a server that takes sign-ups (mousa's are closed)
  const signingUp = !signedIn && mode === "signup" && config.signUpEnabled;

  host.classList.add("open");
  host.innerHTML = `
    <div class="modal-card">
      <h2>${signedIn ? "Account & car access" : signingUp ? "Create an account" : "Sign in"}</h2>
      ${
        signedIn
          ? `<p class="small muted">
               Signed in as <strong>${esc(account ? accountHandle(account) : "")}</strong>${
                 account?.username && account.email ? ` (${esc(account.email)})` : ""
               }.
               Your playlists, queue and history live with this account.
             </p>`
          : signingUp
            ? `<p class="small muted">
                 Creating an account moves the playlists and history you already have here onto it,
                 so you keep them and can sign in from anywhere.
               </p>`
            : `<p class="small muted">
                 Signing in keeps the playlists and history you already have here — they move with
                 this account instead of staying on this device.
               </p>`
      }

      ${
        // Google appears only once the server has its credentials (GOOGLE_CLIENT_ID/SECRET)
        !signedIn && config.googleEnabled
          ? `<button class="btn primary block" data-action="sign-in-google">Continue with Google</button>
             <div class="divider"><span>or</span></div>`
          : ""
      }

      ${
        !signedIn
          ? signingUp
            ? `<div class="form-col">
                 <input id="account-name" type="text" placeholder="Your name" autocomplete="name" />
                 <input id="account-email" type="email" placeholder="you@example.com" autocomplete="email" />
                 <input id="account-password" type="password" placeholder="Password (at least 4 characters)" autocomplete="new-password" />
                 <button class="btn primary block" data-action="sign-up-email">Create account</button>
               </div>
               <div class="modal-switch small muted">
                 Already have an account?
                 <button class="linklike" data-action="sign-in-prompt">Sign in</button>
               </div>`
            : `<div class="form-col">
                 <input id="account-email" type="text" placeholder="Email or username" autocomplete="username" autocapitalize="off" spellcheck="false" />
                 <input id="account-password" type="password" placeholder="Your password" autocomplete="current-password" />
                 <button class="btn primary block" data-action="sign-in-email">Sign in</button>
               </div>
               <div class="modal-switch small muted">
                 No account yet?
                 ${
                   config.signUpEnabled
                     ? `<button class="linklike" data-action="sign-up-prompt">Create one</button>`
                     : "Ask the owner for an account."
                 }
               </div>`
          : ""
      }

      ${
        // this device's downloads (offline-ui.ts draws and live-updates it)
        account ? `<section id="offline-panel" class="offline-panel" aria-label="Downloads on this device"></section>` : ""
      }

      ${
        signedIn
          ? `<div class="account-section">
               <button class="btn ghost small" data-action="show-tips">Show tips again</button>
             </div>
             <div class="device-tokens">
               <h3 class="small">Device tokens</h3>
               <p class="small muted">
                 Create a token for a script or another client (e.g. Lidarr). It stays valid until you revoke it.
               </p>
               <div class="form-row">
                 <input id="device-token-label" type="text" placeholder="Label (e.g. lidarr)" />
                 <button class="btn primary" data-action="create-device-token">${icon("plus")}<span>Create token</span></button>
               </div>
               <div id="device-token-list" class="small">Loading…</div>
             </div>
             <div class="account-section">
               <h3 class="small">Password</h3>
               <p class="small muted">
                 Type the new password twice — there is no email to confirm it, and no need for the
                 old one. You are signed in, so that is all it takes.
               </p>
               <form class="form-col" id="password-form" novalidate>
                 <!-- tells a password manager which account the new password belongs to, so it
                      never files it under a blank or wrong username -->
                 <input type="text" name="username" autocomplete="username" value="${esc(account ? accountHandle(account) : "")}" readonly hidden />
                 <input id="password-new" name="new-password" type="password" placeholder="New password (at least 4 characters)" autocomplete="new-password" />
                 <input id="password-confirm" name="confirm-password" type="password" placeholder="New password again" autocomplete="new-password" />
                 <button type="button" class="btn primary block" data-action="change-password">${icon("check")}<span>Change password</span></button>
               </form>
             </div>
             <button class="btn block" data-action="sign-out">${icon("logout")}<span>Sign out</span></button>`
          : ""
      }
      ${
        getState().health?.authRequired || token()
          ? `<button class="btn ghost block" data-action="token-prompt">Server token…</button>`
          : ""
      }

      <button class="btn ghost block" data-action="close-modal">Close</button>
    </div>`;

  if (signedIn) void renderDeviceTokens();
  renderOfflinePanel();

  // Enter submits, like any other login form
  const submitAction = signedIn ? "change-password" : signingUp ? "sign-up-email" : "sign-in-email";
  host.querySelector(".form-col")?.addEventListener("keydown", (event) => {
    if ((event as KeyboardEvent).key !== "Enter") return;
    event.preventDefault();
    (host.querySelector(`[data-action="${submitAction}"]`) as HTMLElement | null)?.click();
  });

  // never a real form submission (a page load): the button's click does the work
  host.querySelector("#password-form")?.addEventListener("submit", (event) => event.preventDefault());

  const firstField = signedIn ? "device-token-label" : "account-email";
  setTimeout(() => (document.getElementById(firstField) as HTMLInputElement | null)?.focus(), 0);
}

/**
 * List the account's device tokens (values are never shown again after creation).
 *
 * The whole list is rewritten rather than appended to: the element survives re-renders,
 * so appending would leave revoked tokens visible underneath the new list. The "copy this
 * now" block is likewise only ever shown for a token created in this call — keeping it
 * across refreshes would invite copying a value that has since been revoked.
 */
export async function renderDeviceTokens(justCreated?: string): Promise<void> {
  const host = document.getElementById("device-token-list");
  if (!host) return;
  const created = justCreated ?? "";

  const res = await api.deviceTokens().catch(() => null);
  if (!res) {
    host.innerHTML = `<span class="muted">Could not load tokens.</span>`;
    return;
  }
  const list = res.tokens.length
    ? `<ul class="token-ul">${res.tokens
        .map(
          (t) => `<li>
            <span>${esc(t.label ?? "device")}</span>
            <span class="muted small">${new Date(t.createdAt).toLocaleDateString()}${
              t.lastUsedAt ? ` · used ${new Date(t.lastUsedAt).toLocaleDateString()}` : " · never used"
            }</span>
            <button class="icon-btn tiny danger-only" data-action="revoke-device-token" data-id="${esc(t.id)}" title="Revoke">${icon("trash")}</button>
          </li>`,
        )
        .join("")}</ul>`
    : `<span class="muted small">No tokens yet.</span>`;

  host.innerHTML = `
    ${
      created
        ? `<div class="token-new">
             <div class="small">Copy this now — it is shown only once:</div>
             <code class="token-value">${esc(created)}</code>
           </div>`
        : ""
    }
    ${list}`;
}
