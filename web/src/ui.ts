/**
 * All rendering. Views are pure functions of state that return HTML strings;
 * clicks are handled by one delegated listener in main.ts (data-action attributes).
 * Position ticks update only the seek bar, so typing/focus is never interrupted.
 */
import type { DownloadJob, ImportTrack, PlayerState, Playlist, RepeatMode, SearchResult } from "../../server/src/types.ts";
import { coverUrl, api, type Track } from "./api.ts";
import { accountConfig, currentAccount, initials } from "./account.ts";
import { getState, type AppState } from "./store.ts";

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
  queueAdd: '<path d="M14 10H2v2h12v-2zm0-4H2v2h12V6zm4 8v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zM2 16h8v-2H2v2z"/>',
  download: '<path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/>',
  trash: '<path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/>',
  search: '<path d="M15.5 14h-.79l-.28-.27C15.41 12.59 16 11.11 16 9.5 16 5.91 13.09 3 9.5 3S3 5.91 3 9.5 5.91 16 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/>',
  plus: '<path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/>',
  close: '<path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/>',
  refresh: '<path d="M17.65 6.35C16.2 4.9 14.21 4 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08c-.82 2.33-3.04 4-5.65 4-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/>',
  check: '<path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/>',
  home: '<path d="M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z"/>',
  library: '<path d="M20 2H8c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-2 5h-3v5.5c0 1.38-1.12 2.5-2.5 2.5S10 13.88 10 12.5s1.12-2.5 2.5-2.5c.57 0 1.08.19 1.5.51V5h4v2zM4 6H2v14c0 1.1.9 2 2 2h14v-2H4V6z"/>',
  settings: '<path d="M19.14,12.94c0.04-0.3,0.06-0.61,0.06-0.94c0-0.32-0.02-0.64-0.07-0.94l2.03-1.58c0.18-0.14,0.23-0.41,0.12-0.61 l-1.92-3.32c-0.12-0.22-0.37-0.29-0.59-0.22l-2.39,0.96c-0.5-0.38-1.03-0.7-1.62-0.94L14.4,2.81c-0.04-0.24-0.24-0.41-0.48-0.41 h-3.84c-0.24,0-0.43,0.17-0.47,0.41L9.25,5.35C8.66,5.59,8.12,5.92,7.63,6.29L5.24,5.33c-0.22-0.08-0.47,0-0.59,0.22L2.74,8.87 C2.62,9.08,2.66,9.34,2.86,9.48l2.03,1.58C4.84,11.36,4.8,11.69,4.8,12s0.02,0.64,0.07,0.94l-2.03,1.58 c-0.18,0.14-0.23,0.41-0.12,0.61l1.92,3.32c0.12,0.22,0.37,0.29,0.59,0.22l2.39-0.96c0.5,0.38,1.03,0.7,1.62,0.94l0.36,2.54 c0.05,0.24,0.24,0.41,0.48,0.41h3.84c0.24,0,0.44-0.17,0.47-0.41l0.36-2.54c0.59-0.24,1.13-0.56,1.62-0.94l2.39,0.96 c0.22,0.08,0.47,0,0.59-0.22l1.92-3.32c0.12-0.22,0.07-0.47-0.12-0.61L19.14,12.94z M12,15.6c-1.98,0-3.6-1.62-3.6-3.6 s1.62-3.6,3.6-3.6s3.6,1.62,3.6,3.6S13.98,15.6,12,15.6z"/>',
  back: '<path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/>',
  person: '<path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 4c1.93 0 3.5 1.57 3.5 3.5S13.93 13 12 13s-3.5-1.57-3.5-3.5S10.07 6 12 6zm0 14c-2.03 0-4.43-.82-6.14-2.88C7.55 15.8 9.68 15 12 15s4.45.8 6.14 2.12C16.43 19.18 14.03 20 12 20z"/>',
};

function icon(name: string): string {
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
    const items: { view: AppState["view"]; label: string; badge?: number }[] = [
      { view: "home", label: "Home" },
      { view: "search", label: "Search" },
      { view: "library", label: "Library" },
      { view: "playlists", label: "Playlists" },
      { view: "import", label: "Import" },
      { view: "downloads", label: "Downloads", badge: state.downloadsActive },
    ];
    nav.innerHTML = items
      .map(
        (item) => `
      <button class="nav-item ${state.view === item.view ? "active" : ""}" data-action="set-view" data-view="${item.view}">
        <span>${esc(item.label)}</span>
        ${item.badge ? `<span class="badge">${item.badge}</span>` : ""}
      </button>`,
      )
      .join("");
  }

  const list = document.getElementById("playlist-list");
  if (list) {
    if (state.playlists.length === 0) {
      list.innerHTML = `<li class="muted small">No playlists yet</li>`;
    } else {
      list.innerHTML = state.playlists
        .map(
          (p) => `
        <li>
          <button class="playlist-link ${state.view === "playlist" && state.currentPlaylist?.playlist.id === p.id ? "active" : ""}"
                  data-action="open-playlist" data-id="${p.id}">
            <span class="pl-name">${esc(p.name)}</span>
            <span class="pl-count small muted">${p.trackCount}</span>
          </button>
        </li>`,
        )
        .join("");
    }
  }

  const stats = document.getElementById("sidebar-stats");
  if (stats && state.health) {
    stats.innerHTML = `
      <div class="small muted">${state.libraryTotal} tracks · ${state.playlists.length} playlists</div>
      <div class="small muted" title="${esc(state.health.musicDir)}">${esc(truncatePath(state.health.musicDir))}</div>`;
  }
}

function truncatePath(path: string): string {
  return path.length > 34 ? `…${path.slice(-33)}` : path;
}

// ---------------------------------------------------------------- views

function trackRow(track: Track, options: { index?: number; playlistId?: number } = {}): string {
  const state = getState();
  const isCurrent = state.player?.track?.id === track.id;
  return `
    <li class="track-row ${isCurrent ? "current" : ""}" data-action="play-from-row" data-id="${track.id}" ${
      options.playlistId ? `data-playlist="${options.playlistId}"` : ""
    }>
      ${options.index !== undefined ? `<span class="col-index">${options.index + 1}</span>` : ""}
      <div class="col-art">${art(track, "art art-sm")}</div>
      <div class="col-main">
        <div class="t-title">${esc(track.title)}</div>
        <div class="t-artist small muted">${esc(track.artist || "Unknown artist")}</div>
      </div>
      <div class="col-album small muted">${esc(track.album ?? "")}</div>
      <div class="col-actions">
        ${button("queue-next", "Play next", { id: track.id }, "icon-btn tiny", "queue")}
        ${button("queue-add", "Add to queue", { id: track.id }, "icon-btn tiny", "queueAdd")}
        ${button("add-to-playlist", "Add to playlist", { id: track.id }, "icon-btn tiny", "plus")}
        <button class="icon-btn tiny danger-only" data-action="delete-track" data-id="${track.id}" title="Delete from library">${icon("trash")}</button>
      </div>
      <div class="col-duration small muted">${fmtDuration(track.durationMs)}</div>
    </li>`;
}

/** A card in a grid — used by "Recently added", "Recently played" and the playlists view. */
function trackCard(track: Track): string {
  return `
    <button class="card" data-action="play-track" data-id="${track.id}">
      ${art(track, "art")}
      <div class="card-title">${esc(track.title)}</div>
      <div class="card-sub small muted">${esc(track.artist || "Unknown")}</div>
    </button>`;
}

function renderHome(state: AppState): string {
  const recent = state.library.slice(0, 24);
  const topArtists = new Map<string, { count: number; track: Track }>();
  for (const track of state.library) {
    if (!track.artist) continue;
    const entry = topArtists.get(track.artist);
    if (entry) entry.count++;
    else topArtists.set(track.artist, { count: 1, track });
  }
  const artists = [...topArtists.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 12);

  return `
    <header class="view-head">
      <div>
        <h1>Home</h1>
        <p class="muted">${state.health?.version ? `mousa v${esc(state.health.version)} · ` : ""}${state.libraryTotal} tracks in your library</p>
      </div>
      <div class="head-actions">
        <button class="btn" data-action="scan">${icon("refresh")}<span>Rescan folder</span></button>
        <button class="btn primary" data-action="play-all" data-source="library">${icon("play")}<span>Play all</span></button>
      </div>
    </header>

    ${
      state.library.length === 0
        ? `<div class="empty">
             <h2>Your library is empty</h2>
             <p class="muted">Search YouTube Music and download something, or import a Spotify playlist.</p>
             <div class="row gap">
               <button class="btn primary" data-action="set-view" data-view="search">Search YouTube Music</button>
               <button class="btn" data-action="set-view" data-view="import">Import from Spotify</button>
             </div>
           </div>`
        : `
      <section>
        <h2>Recently added</h2>
        <div class="card-grid">
          ${recent.map((track) => trackCard(track)).join("")}
        </div>
      </section>

      ${
        state.recent.length > 0
          ? `<section>
              <h2>Recently played</h2>
              <div class="card-grid">
                ${state.recent.slice(0, 12).map((track) => trackCard(track)).join("")}
              </div>
            </section>`
          : ""
      }

      ${
        artists.length > 1
          ? `<section>
              <h2>Artists</h2>
              <div class="chip-row">
                ${artists
                  .map(
                    ([name, info]) =>
                      `<button class="chip" data-action="play-artist" data-artist="${esc(name)}">${esc(name)} <span class="muted small">${info.count}</span></button>`,
                  )
                  .join("")}
              </div>
            </section>`
          : ""
      }

      <section>
        <h2>All songs</h2>
        <ul class="track-list">
          ${state.library
            .slice(0, 40)
            .map((track, index) => trackRow(track, { index }))
            .join("")}
        </ul>
        ${
          state.library.length > 40
            ? `<button class="btn ghost" data-action="set-view" data-view="library">Show all ${state.libraryTotal} tracks</button>`
            : ""
        }
      </section>`
    }`;
}

function searchResultRow(result: SearchResult, index: number): string {
  const badge = result.downloaded
    ? `<span class="pill ok">${icon("check")} In library</span>`
    : `<span class="pill">${result.kind === "song" ? "Song" : "Video"}</span>`;
  return `
    <li class="result-row">
      <span class="col-index">${index + 1}</span>
      <div class="col-art">${art({ artUrl: null, thumbnailUrl: result.thumbnailUrl, title: result.title }, "art art-sm")}</div>
      <div class="col-main">
        <div class="t-title">${esc(result.title)}</div>
        <div class="t-artist small muted">
          ${esc(result.artist || result.channel || "")}
          ${result.viewCount ? `· ${fmtCount(result.viewCount)} views` : ""}
        </div>
      </div>
      <div class="col-badge">${badge}</div>
      <div class="col-duration small muted">${fmtDuration(result.durationMs)}</div>
      <div class="col-actions">
        ${
          result.downloaded && result.trackId
            ? button("play-track", "Play", { id: result.trackId }, "btn small primary", "play")
            : button("download-video", "Download", { video: result.videoId }, "btn small primary", "download")
        }
      </div>
    </li>`;
}

function renderSearch(state: AppState): string {
  const songs = state.searchResults.filter((r) => r.kind === "song");
  const videos = state.searchResults.filter((r) => r.kind === "video");
  return `
    <header class="view-head">
      <div>
        <h1>Search</h1>
        <p class="muted">Searches the YouTube Music catalogue. Downloading saves the audio to your library.</p>
      </div>
    </header>

    <div class="search-bar">
      ${icon("search")}
      <input id="search-input" type="search" placeholder="Songs, artists, albums…"
             value="${esc(state.searchQuery)}" autocomplete="off" spellcheck="false" />
      ${state.searchLoading ? `<span class="spinner"></span>` : ""}
    </div>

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
    }
    ${
      !state.searchQuery
        ? `<div class="empty"><h2>What do you want to listen to?</h2><p class="muted">Type a song or artist above.</p></div>`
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
        <select id="library-sort" class="select">
          ${(["added", "title", "artist", "plays"] as const)
            .map((s) => `<option value="${s}" ${state.librarySort === s ? "selected" : ""}>${s === "added" ? "Recently added" : s[0]!.toUpperCase() + s.slice(1)}</option>`)
            .join("")}
        </select>
        <button class="btn primary" data-action="play-all" data-source="library">${icon("play")}<span>Play all</span></button>
      </div>
    </header>

    <div class="search-bar compact">
      ${icon("search")}
      <input id="library-filter" type="search" placeholder="Filter your library…" value="${esc(state.libraryFilter)}" />
    </div>

    <ul class="track-list">
      ${state.library.map((track, index) => trackRow(track, { index })).join("")}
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

    ${
      playlists.length === 0
        ? `<div class="empty">
             <h2>No playlists yet</h2>
             <p class="muted">Create one, then add songs from your library or search results.</p>
             <button class="btn primary" data-action="create-playlist-prompt">New playlist</button>
           </div>`
        : `<div class="card-grid">
             ${playlists
               .map(
                 (p) => `
               <button class="card" data-action="open-playlist" data-id="${p.id}">
                 <div class="art art-fallback">${esc(p.name.slice(0, 1).toUpperCase())}</div>
                 <div class="card-title">${esc(p.name)}</div>
                 <div class="card-sub small muted">${p.trackCount} track${p.trackCount === 1 ? "" : "s"}${
                   p.totalDurationMs ? ` · ${fmtDuration(p.totalDurationMs)}` : ""
                 }</div>
               </button>`,
               )
               .join("")}
           </div>`
    }`;
}

function renderPlaylist(state: AppState): string {
  const data = state.currentPlaylist;
  if (!data) return `<div class="empty"><h2>Playlist not found</h2></div>`;
  const { playlist, tracks } = data;
  return `
    <header class="view-head playlist-head">
      <div class="playlist-hero">
        ${
          tracks[0]
            ? art(tracks[0], "art art-lg")
            : `<div class="art art-lg art-fallback">${esc(playlist.name.slice(0, 1).toUpperCase())}</div>`
        }
        <div>
          <p class="small muted upper">${playlist.source === "spotify" ? "Imported from Spotify" : "Playlist"}</p>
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
        <button class="btn" data-action="rename-playlist" data-id="${playlist.id}">Rename</button>
        <button class="btn danger" data-action="delete-playlist" data-id="${playlist.id}">Delete</button>
      </div>
    </header>

    <ul class="track-list" data-playlist-id="${playlist.id}">
      ${tracks
        .map(
          (track, index) => `
        <li class="track-row draggable ${state.player?.track?.id === track.id ? "current" : ""}"
            draggable="true" data-track-id="${track.id}" data-action="play-from-row" data-id="${track.id}">
          <span class="col-index drag-handle">${index + 1}</span>
          <div class="col-art">${art(track, "art art-sm")}</div>
          <div class="col-main">
            <div class="t-title">${esc(track.title)}</div>
            <div class="t-artist small muted">${esc(track.artist)}</div>
          </div>
          <div class="col-album small muted">${esc(track.album ?? "")}</div>
          <div class="col-actions">
            ${button("queue-next", "Play next", { id: track.id }, "icon-btn tiny", "queue")}
            ${button("queue-add", "Add to queue", { id: track.id }, "icon-btn tiny", "queueAdd")}
            <button class="icon-btn tiny danger-only" data-action="remove-from-playlist"
                    data-id="${track.id}" data-playlist="${playlist.id}" title="Remove from playlist">${icon("close")}</button>
          </div>
          <div class="col-duration small muted">${fmtDuration(track.durationMs)}</div>
        </li>`,
        )
        .join("")}
    </ul>
    ${tracks.length === 0 ? `<div class="empty"><h2>Nothing in this playlist yet</h2><p class="muted">Downloads still in progress will appear here as they finish.</p></div>` : ""}`;
}

function importStatusPill(track: ImportTrack): string {
  switch (track.status) {
    case "matched":
      return `<span class="pill ok">${icon("check")} ${Math.round(track.confidence * 100)}%</span>`;
    case "already-in-library":
      return `<span class="pill ok">In library</span>`;
    case "ambiguous":
      return `<span class="pill warn">Needs review</span>`;
    default:
      return `<span class="pill danger">No match</span>`;
  }
}

function renderImport(state: AppState): string {
  const preview = state.importPreview;
  return `
    <header class="view-head">
      <div>
        <h1>Copy a Spotify playlist</h1>
        <p class="muted">
          Paste a playlist link and mousa finds the same music on YouTube and downloads it.
          ${state.health?.spotifyApi ? "Spotify API credentials detected — full playlists." : "Public playlists only (first ~100 tracks) unless you set SPOTIFY_CLIENT_ID/SECRET."}
        </p>
      </div>
    </header>

    <div class="search-bar">
      ${icon("search")}
      <input id="import-url" type="url" placeholder="https://open.spotify.com/playlist/…"
             value="${esc(state.importUrl)}" spellcheck="false" />
      <button class="btn primary" data-action="import-preview" ${state.importing ? "disabled" : ""}>
        ${state.importing ? "Matching…" : "Find matches"}
      </button>
    </div>
    ${state.importing ? `<p class="muted small">Matching each track against YouTube — this takes a few seconds per song.</p>` : ""}

    ${
      preview
        ? `
      <section class="import-summary">
        <h2>${esc(preview.name)}</h2>
        <p class="muted">${preview.total} tracks · ${preview.matched} matched ·
          ${preview.tracks.filter((t) => t.status === "ambiguous").length} need review ·
          ${preview.tracks.filter((t) => t.status === "unmatched").length} unmatched</p>
        ${
          preview.truncated
            ? `<p class="muted small">Spotify only publishes the first ${preview.total} tracks of a playlist to anything
                 without credentials — anything beyond that is invisible to us here. Set SPOTIFY_CLIENT_ID/SECRET for your
                 own playlists, or paste an Exportify CSV for the whole list.</p>`
            : ""
        }
        <div class="row gap">
          <button class="btn primary" data-action="import-run" ${preview.matched === 0 ? "disabled" : ""}>${icon("download")}<span>Import ${preview.matched} matched tracks</span></button>
          <button class="btn" data-action="import-clear">Cancel</button>
        </div>
        ${
          preview.matched === 0
            ? `<p class="muted small">Nothing matched yet, so there is nothing to download. Pick a match for the rows
                 that offer one below, then import.</p>`
            : ""
        }
      </section>

      <ul class="track-list import-list">
        ${preview.tracks
          .map(
            (track) => `
          <li class="import-row">
            <div class="col-main">
              <div class="t-title">${esc(track.title)}</div>
              <div class="t-artist small muted">${esc(track.artist)}${track.durationMs ? ` · ${fmtDuration(track.durationMs)}` : ""}</div>
            </div>
            <div class="col-match">
              ${
                track.match
                  ? `<div class="small">${esc(track.match.title)}<div class="muted">${esc(track.match.artist || track.match.channel || "")}</div></div>`
                  : track.alternatives.length > 0
                    ? `<select class="select small" data-action="pick-alt" data-position="${track.position}">
                         <option value="">— pick a match —</option>
                         ${track.alternatives
                           .map(
                             (alt) =>
                               `<option value="${esc(alt.videoId)}" data-title="${esc(alt.title)}" data-artist="${esc(alt.artist)}">
                                  ${esc(alt.title)} — ${esc(alt.artist || alt.channel || "")}
                                </option>`,
                           )
                           .join("")}
                       </select>`
                    : `<span class="muted small">nothing found</span>`
              }
            </div>
            <div class="col-badge">${importStatusPill(track)}</div>
          </li>`,
          )
          .join("")}
      </ul>`
        : ""
    }

    <section class="paste-section">
      <h2>Or paste an Exportify CSV</h2>
      <p class="muted small">
        Private playlists can't be scraped. Export them at
        <a href="https://exportify.net" target="_blank" rel="noreferrer">exportify.net</a> and paste the CSV here.
      </p>
      <textarea id="import-text" rows="4" placeholder="Track Name,Artist Name(s),Album Name,Duration (ms)…"></textarea>
      <button class="btn" data-action="import-text">Import pasted list</button>
    </section>`;
}

function renderDownloads(state: AppState): string {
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
            ? button("cancel-download", "Cancel", { id: job.id }, "btn small")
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
        <button class="btn" data-action="clear-downloads">Clear finished</button>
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

function renderView(state: AppState): void {
  const container = document.getElementById("view");
  if (!container) return;
  switch (state.view) {
    case "home":
      container.innerHTML = renderHome(state);
      break;
    case "search":
      container.innerHTML = renderSearch(state);
      break;
    case "library":
      container.innerHTML = renderLibrary(state);
      break;
    case "playlist":
      container.innerHTML = renderPlaylist(state);
      break;
    case "playlists":
      container.innerHTML = renderPlaylists(state);
      break;
    case "import":
      container.innerHTML = renderImport(state);
      break;
    case "downloads":
      container.innerHTML = renderDownloads(state);
      break;
  }
  // Opening a different playlist counts as a view change even though the view name is the same.
  const key = state.view === "playlist" ? `playlist:${state.currentPlaylist?.playlist.id ?? "none"}` : state.view;
  if (key !== lastViewKey) {
    container.scrollTop = 0;
    lastViewKey = key;
  }
}

// ---------------------------------------------------------------- player bar

function renderPlayerBar(state: AppState): void {
  const bar = document.getElementById("playerbar");
  if (!bar) return;
  const player = state.player;
  const track = player?.track ?? null;

  const repeatIcon: Record<RepeatMode, string> = { off: "repeat", all: "repeat", one: "repeatOne" };
  const volumeValue = player?.muted ? 0 : (player?.volume ?? 0.8);

  bar.innerHTML = `
    <div class="pb-left">
      ${
        track
          ? `${art(track, "art art-md")}
             <div class="pb-meta">
               <div class="pb-title" title="${esc(track.title)}">${esc(track.title)}</div>
               <div class="pb-artist small muted">${esc(track.artist || "Unknown")}</div>
             </div>
             <button class="icon-btn tiny" data-action="add-to-playlist" data-id="${track.id}" title="Add to playlist">${icon("plus")}</button>`
          : `<div class="art art-md art-fallback">♪</div><div class="pb-meta"><div class="pb-title muted">Nothing playing</div><div class="small muted">Pick something to start</div></div>`
      }
    </div>

    <div class="pb-center">
      <div class="pb-controls">
        <button class="icon-btn ${player?.shuffle ? "on" : ""}" data-action="toggle-shuffle" title="Shuffle (s)">${icon("shuffle")}</button>
        <button class="icon-btn" data-action="previous" title="Previous (←)">${icon("prev")}</button>
        <button class="icon-btn play" data-action="toggle" title="Play/Pause (space)">${icon(player?.isPlaying ? "pause" : "play")}</button>
        <button class="icon-btn" data-action="next" title="Next (→)">${icon("next")}</button>
        <button class="icon-btn ${player && player.repeat !== "off" ? "on" : ""}" data-action="cycle-repeat" title="Repeat (r)">${icon(repeatIcon[player?.repeat ?? "off"])}</button>
      </div>
      <div class="pb-seek">
        <span class="time small muted" id="time-current">0:00</span>
        <input id="seek" class="seek" type="range" min="0" max="1000" value="0" step="1" aria-label="Seek" />
        <span class="time small muted" id="time-total">${fmtDuration(player?.durationMs ?? 0)}</span>
      </div>
    </div>

    <div class="pb-right">
      <button class="icon-btn ${state.queueOpen ? "on" : ""}" data-action="toggle-queue" title="Queue (q)">${icon("queue")}</button>
      <button class="icon-btn" data-action="toggle-mute" title="${volumeValue === 0 ? "Unmute" : "Mute"} (m)">${icon(volumeValue === 0 ? "muted" : "volume")}</button>
      <input id="volume" class="volume" type="range" min="0" max="100" value="${Math.round(volumeValue * 100)}" aria-label="Volume" />
    </div>`;
}

function renderQueue(state: AppState): void {
  const drawer = document.getElementById("queue");
  if (!drawer) return;
  const player = state.player;
  const upcoming = player?.queue.slice(player.queueIndex) ?? [];
  const history = player?.queue.slice(0, player.queueIndex) ?? [];
  drawer.classList.toggle("open", state.queueOpen);
  drawer.innerHTML = `
    <header class="drawer-head">
      <h2>Queue</h2>
      <div class="row gap">
        <button class="btn small ghost" data-action="clear-queue">Clear</button>
        <button class="icon-btn" data-action="toggle-queue" title="Close">${icon("close")}</button>
      </div>
    </header>
    <div class="drawer-body">
      <h3 class="small upper muted">Now playing</h3>
      <ul class="queue-list">
        ${
          upcoming.length === 0
            ? `<li class="muted small pad">Queue is empty</li>`
            : upcoming
                .map(
                  (item, index) => `
          <li class="queue-row ${index === 0 ? "current" : ""}" data-action="jump-queue" data-index="${item.index}">
            <div class="col-art">${art(item.track, "art art-sm")}</div>
            <div class="col-main">
              <div class="t-title">${esc(item.track.title)}</div>
              <div class="small muted">${esc(item.track.artist)}</div>
            </div>
            <button class="icon-btn tiny" data-action="remove-queue" data-index="${item.index}" title="Remove">${icon("close")}</button>
          </li>`,
                )
                .join("")
        }
      </ul>
      ${
        history.length > 0
          ? `<h3 class="small upper muted">Played</h3>
             <ul class="queue-list dim">${history
               .map(
                 (item) => `
               <li class="queue-row" data-action="jump-queue" data-index="${item.index}">
                 <div class="col-art">${art(item.track, "art art-sm")}</div>
                 <div class="col-main"><div class="t-title">${esc(item.track.title)}</div><div class="small muted">${esc(item.track.artist)}</div></div>
               </li>`,
               )
               .join("")}</ul>`
          : ""
      }
    </div>`;
}

function renderToast(state: AppState): void {
  const host = document.getElementById("toasts");
  if (!host) return;
  if (!state.toast) {
    host.innerHTML = "";
    return;
  }
  host.innerHTML = `<div class="toast ${state.toast.kind}">${esc(state.toast.text)}</div>`;
}

/**
 * Render everything, then restore focus and caret position.
 *
 * The views replace their DOM wholesale (`innerHTML`), which destroys whatever input the
 * user is typing into. Every keystroke updates state and re-renders, so without this the
 * search box lost focus after a single character.
 */
export function render(state: AppState): void {
  const active = document.activeElement;
  const isText = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement;
  const focusId = isText && active.id ? active.id : null;
  const selectionStart = isText ? active.selectionStart : null;
  const selectionEnd = isText ? active.selectionEnd : null;

  renderSidebar(state);
  renderAccount();
  renderView(state);
  renderPlayerBar(state);
  renderQueue(state);
  renderToast(state);

  if (!focusId) return;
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

/** Update only the seek bar + clock (called ~4x/second while playing). */
export function updateProgress(positionMs: number, durationMs: number): void {
  const seek = document.getElementById("seek") as HTMLInputElement | null;
  const current = document.getElementById("time-current");
  if (current) current.textContent = fmtDuration(positionMs);
  if (seek && document.activeElement !== seek) {
    const ratio = durationMs > 0 ? positionMs / durationMs : 0;
    seek.value = String(Math.round(Math.max(0, Math.min(1, ratio)) * 1000));
    seek.style.setProperty("--fill", `${(Math.max(0, Math.min(1, ratio)) * 100).toFixed(2)}%`);
  }
}

// ---------------------------------------------------------------- playlist picker

export function renderPlaylistPicker(tracks: number[]): void {
  const state = getState();
  const host = document.getElementById("modal");
  if (!host) return;
  host.classList.add("open");
  host.innerHTML = `
    <div class="modal-card">
      <h2>Add ${tracks.length > 1 ? `${tracks.length} tracks` : "track"} to…</h2>
      <ul class="modal-list">
        ${state.playlists
          .map(
            (p: Playlist) =>
              `<li><button class="modal-item" data-action="pick-playlist" data-id="${p.id}" data-tracks="${tracks.join(",")}">
                 ${esc(p.name)} <span class="muted small">${p.trackCount}</span>
               </button></li>`,
          )
          .join("")}
      </ul>
      <div class="modal-new">
        <input id="new-playlist-name" type="text" placeholder="New playlist name" />
        <button class="btn primary" data-action="create-playlist-for" data-tracks="${tracks.join(",")}">Create</button>
      </div>
      <button class="btn ghost" data-action="close-modal">Cancel</button>
    </div>`;
}

export function renderNewPlaylistModal(): void {
  const host = document.getElementById("modal");
  if (!host) return;
  host.classList.add("open");
  host.innerHTML = `
    <div class="modal-card">
      <h2>New playlist</h2>
      <div class="modal-new">
        <input id="new-playlist-name" type="text" placeholder="Playlist name" autofocus />
        <button class="btn primary" data-action="create-playlist">Create</button>
      </div>
      <button class="btn ghost" data-action="close-modal">Cancel</button>
    </div>`;
  setTimeout(() => (document.getElementById("new-playlist-name") as HTMLInputElement | null)?.focus(), 0);
}

export function closeModal(): void {
  const host = document.getElementById("modal");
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
      <div class="account-chip">
        <div class="avatar">?</div>
        <div class="account-text">
          <div class="account-name small">Not signed in</div>
        </div>
      </div>`;
    return;
  }

  const avatar = account.image
    ? `<img class="avatar" src="${esc(account.image)}" alt="" referrerpolicy="no-referrer" />`
    : `<div class="avatar">${esc(initials(account))}</div>`;

  const label = account.isAnonymous
    ? "Guest"
    : (account.name?.trim() || account.email || "Account");
  const sub = account.isAnonymous ? "Data stays on this device" : (account.email ?? "");

  host.innerHTML = `
    <div class="account-chip" title="${esc(sub)}">
      ${avatar}
      <div class="account-text">
        <div class="account-name">${esc(label)}</div>
        <div class="account-sub small muted">${esc(sub)}</div>
      </div>
    </div>
    ${
      account.isAnonymous
        ? // The Google button is shown even before it is configured: hiding it made the
          // feature invisible, and clicking it explains exactly what still needs setting up.
          `<button class="btn primary small block" data-action="sign-in-google">Continue with Google</button>
           ${
             config.googleEnabled
               ? `<button class="btn ghost small block" data-action="sign-in-prompt">Sign in another way</button>`
               : `<button class="btn ghost small block" data-action="sign-in-prompt">Sign in with email</button>
                  <div class="account-hint small muted" title="Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to enable it">Google not set up on this server yet</div>`
           }`
        : `<div class="account-actions">
             <button class="btn ghost small" data-action="sign-in-prompt" title="Device token for the car">Car access</button>
             <button class="btn ghost small" data-action="sign-out">Sign out</button>
           </div>`
    }`;
}

/**
 * Shown when someone clicks "Continue with Google" before the server has credentials.
 * It states exactly what is missing and which redirect URI to register, using this page's
 * own origin so there is nothing to guess.
 */
export function renderGoogleSetupModal(): void {
  const host = document.getElementById("modal");
  if (!host) return;
  const redirectUri = `${window.location.origin}/api/auth/callback/google`;
  host.classList.add("open");
  host.innerHTML = `
    <div class="modal-card">
      <h2>Continue with Google</h2>
      <p class="small muted">
        Google sign-in is not set up on this server yet, so there is nothing to redirect to.
        Email and password sign-in works right now.
      </p>
      <ol class="setup-steps small">
        <li>
          In the Google Cloud Console open <em>APIs &amp; Services → Credentials</em>, then
          <em>Create credentials → OAuth client ID → Web application</em>.
        </li>
        <li>
          Add this exact redirect URI:
          <code class="token-value">${esc(redirectUri)}</code>
        </li>
        <li>
          Start the server with the pair set — or put them in <code>.env</code>
          (there is a commented <code>.env.example</code> to copy):
          <code class="token-value">GOOGLE_CLIENT_ID=…<br />GOOGLE_CLIENT_SECRET=…</code>
        </li>
        <li>Reload this page. This button then goes straight to Google, one click.</li>
      </ol>
      <button class="btn primary block" data-action="sign-in-prompt">Sign in with email instead</button>
      <button class="btn ghost block" data-action="close-modal">Close</button>
    </div>`;
}

/** Sign-in modal: Google when configured, email + password always, plus car access. */
export function renderSignInModal(mode: "signin" | "signup" = "signin"): void {
  const host = document.getElementById("modal");
  if (!host) return;
  const account = currentAccount();
  const config = accountConfig();
  const signedIn = !!account && !account.isAnonymous;
  const signingUp = !signedIn && mode === "signup";

  host.classList.add("open");
  host.innerHTML = `
    <div class="modal-card">
      <h2>${signedIn ? "Account & car access" : signingUp ? "Create an account" : "Sign in"}</h2>
      ${
        signedIn
          ? `<p class="small muted">
               Signed in as <strong>${esc(account?.email ?? account?.name ?? "")}</strong>.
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
        !signedIn
          ? `<button class="btn primary block" data-action="sign-in-google">Continue with Google</button>
             ${
               config.googleEnabled
                 ? ""
                 : `<div class="small muted">Not configured on this server yet — the button shows the setup steps.</div>`
             }
             <div class="divider"><span>or</span></div>`
          : ""
      }

      ${
        !signedIn
          ? signingUp
            ? `<div class="form-col">
                 <input id="account-name" type="text" placeholder="Your name" autocomplete="name" />
                 <input id="account-email" type="email" placeholder="you@example.com" autocomplete="email" />
                 <input id="account-password" type="password" placeholder="Password (at least 8 characters)" autocomplete="new-password" />
                 <button class="btn primary block" data-action="sign-up-email">Create account</button>
               </div>
               <div class="modal-switch small muted">
                 Already have an account?
                 <button class="linklike" data-action="sign-in-prompt">Sign in</button>
               </div>`
            : `<div class="form-col">
                 <input id="account-email" type="email" placeholder="you@example.com" autocomplete="email" />
                 <input id="account-password" type="password" placeholder="Your password" autocomplete="current-password" />
                 <button class="btn primary block" data-action="sign-in-email">Sign in</button>
               </div>
               <div class="modal-switch small muted">
                 No account yet?
                 <button class="linklike" data-action="sign-up-prompt">Create one</button>
               </div>`
          : ""
      }

      ${
        signedIn
          ? `<div class="device-tokens">
               <h3 class="small">Android Automotive / other devices</h3>
               <p class="small muted">
                 Create a token, then paste it into the car app. It stays valid until you revoke it.
               </p>
               <div class="form-row">
                 <input id="device-token-label" type="text" placeholder="Label (e.g. Car)" />
                 <button class="btn primary" data-action="create-device-token">Create token</button>
               </div>
               <div id="device-token-list" class="small">Loading…</div>
             </div>`
          : ""
      }

      <button class="btn ghost block" data-action="close-modal">Close</button>
    </div>`;

  if (signedIn) void renderDeviceTokens();

  // Enter submits, like any other login form
  const submitAction = signingUp ? "sign-up-email" : "sign-in-email";
  host.querySelector(".form-col")?.addEventListener("keydown", (event) => {
    if ((event as KeyboardEvent).key !== "Enter") return;
    event.preventDefault();
    (host.querySelector(`[data-action="${submitAction}"]`) as HTMLElement | null)?.click();
  });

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
