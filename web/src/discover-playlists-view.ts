/**
 * Drawing Discover's popular playlists (discover-playlists.ts holds their data and actions):
 * a card for the shelves — the playlist's cover, or a generated one when it has none — and the
 * preview page: cover, title, Import to library, and the tracks to listen to before importing.
 *
 * Every title, description and artist here comes from Spotify or YouTube: escaped on the way in.
 */
import { coverArt } from "./covers.ts";
import type { PopularCard, PopularTrack } from "./discover-playlists.ts";
import { importKey } from "./discover-playlists.ts";
import { attrs, backButton, card } from "./discover-view.ts";
import type { DiscoverDetail } from "./discover.ts";
import type { AppState } from "./store.ts";
import { esc, fmtDuration, icon } from "./ui.ts";

const SOURCE_NAME = { spotify: "Spotify", youtube: "YouTube Music" } as const;

function countText(count: number | null, truncated = false): string {
  if (count === null) return "";
  return `${count}${truncated ? "+" : ""} song${count === 1 ? "" : "s"}`;
}

/** A card of a "popular" shelf: the cover, the title, a line about it, and where it comes from. */
export function popularCard(playlist: PopularCard): string {
  // YouTube's own line already says who made it and how many songs
  const sub = playlist.source === "youtube" ? [playlist.description] : [playlist.description, countText(playlist.trackCount)];
  return card({
    hit: { action: "dsc-pl-open", data: { source: playlist.source, id: playlist.id }, label: `Open ${playlist.title}` },
    art: coverArt(playlist.coverUrl, playlist.title, "dsc-img"),
    title: playlist.title,
    sub: esc(sub.filter(Boolean).join(" · ") || SOURCE_NAME[playlist.source]),
    badge: `<span class="dsc-src ${playlist.source}" title="${SOURCE_NAME[playlist.source]}">${SOURCE_NAME[playlist.source]}</span>`,
  });
}

/**
 * The play button of a track: one in the library plays as any other; a YouTube one is listened
 * to before downloading (preview.ts); a Spotify one plays Spotify's own 30-second clip.
 */
function playButton(track: PopularTrack, state: AppState): string {
  if (track.trackId !== null) {
    return `<button class="btn small primary" data-action="play-track" data-id="${track.trackId}" title="Play" aria-label="Play">${icon("play")}</button>`;
  }
  const key = track.videoId ?? track.previewUrl;
  if (!key) return "";
  const mine = state.preview?.videoId === key ? state.preview : null;
  const sounding = mine !== null && mine.status !== "paused";
  const label = sounding ? "Pause" : track.videoId ? "Play without downloading" : "Play a 30-second preview";
  return `<button class="icon-btn result-play${mine ? " active" : ""}${mine?.status === "loading" ? " loading" : ""}" data-action="preview-video" data-video="${esc(key)}"
            title="${label}" aria-label="${label}: ${esc(track.title)}">${icon(sounding ? "pause" : "play")}</button>`;
}

function trackRow(track: PopularTrack, index: number, state: AppState): string {
  const key = track.videoId ?? track.previewUrl;
  const mine = key !== null && state.preview?.videoId === key ? state.preview : null;
  const badge = track.downloaded ? `<span class="pill ok">${icon("check")} In library</span>` : "";
  const download =
    track.videoId && track.trackId === null
      ? `<button class="btn small" data-action="dsc-download" ${attrs({ video: track.videoId })} title="Download" aria-label="Download ${esc(track.title)}">${icon("download")}</button>`
      : "";
  return `
    <li class="result-row dsc-list-row${mine ? " previewing" : ""}"${key ? ` data-video="${esc(key)}"` : ""}>
      <span class="col-index">${index + 1}</span>
      <div class="col-art">${coverArt(track.thumbnailUrl, track.title, "art art-sm")}</div>
      <div class="col-main">
        <div class="t-title">${esc(track.title)}</div>
        <div class="t-artist small muted">${mine?.status === "loading" ? `<span class="preview-wait">Loading…</span> · ` : ""}${esc(track.artist || track.subtitle)}</div>
      </div>
      <div class="col-badge">${badge}</div>
      <div class="col-duration small muted">${track.durationMs ? fmtDuration(track.durationMs) : ""}</div>
      <div class="col-actions">${playButton(track, state)}${download}</div>
    </li>`;
}

/** The preview page of one popular playlist. */
export function renderPopularDetail(detail: Extract<DiscoverDetail, { kind: "popular" }>, state: AppState): string {
  const { card: playlist, tracks } = detail;
  const source = SOURCE_NAME[playlist.source];
  const count = tracks ? countText(tracks.length, detail.truncated) : countText(playlist.trackCount);
  const busy = state.importBusy === importKey(playlist);
  const offline = !state.reachable;
  const canImport = !!tracks && tracks.length > 0 && !busy && !offline;
  const blocked = state.health && !state.health.ytdlpAvailable ? `Importing downloads songs, which is unavailable: ${state.health.ytdlpError || "yt-dlp is not installed on the server"}` : "";
  return `
    <div class="dsc-detail-bar">${backButton()}</div>
    <header class="dsc-hero">
      <div class="dsc-hero-art">${coverArt(playlist.coverUrl, playlist.title, "dsc-img")}</div>
      <div class="dsc-hero-text">
        <p class="small upper muted">Playlist · ${source}</p>
        <h1>${esc(playlist.title)}</h1>
        <p class="muted">${esc([playlist.source === "youtube" ? "" : playlist.description, count].filter(Boolean).join(" · "))}</p>
        <div class="row gap dsc-hero-actions">
          <button class="btn primary" data-action="dsc-pl-import" ${canImport && !blocked ? "" : "disabled"} title="${esc(blocked || "Match every song on YouTube and download it into a new playlist in your library")}">
            ${busy ? `<span class="spinner"></span>` : icon("import")}<span>${busy ? "Starting…" : "Import to library"}</span>
          </button>
          <a class="btn" href="${esc(playlist.url)}" target="_blank" rel="noreferrer noopener">${icon("link")}<span>Open in ${esc(source)}</span></a>
        </div>
        ${
          detail.truncated
            ? `<p class="small muted dsc-note">${esc(source)}'s public page shows the first ${tracks?.length ?? 100} songs of this playlist; that is what an import brings.</p>`
            : ""
        }
      </div>
    </header>
    ${
      tracks === null
        ? `<div class="dsc-loading"><span class="spinner"></span><span class="muted">Loading…</span></div>`
        : detail.error
          ? `<div class="empty"><h2>Could not load this playlist</h2><p class="muted">${esc(detail.error)}</p></div>`
          : tracks.length === 0
            ? `<div class="empty"><h2>No songs</h2><p class="muted">${esc(source)} listed nothing playable here.</p></div>`
            : `<ul class="track-list">${tracks.map((t, i) => trackRow(t, i, state)).join("")}</ul>`
    }`;
}

/** The popular shelves the root page shows, and whether they are still on their way. */
export function popularRoot(state: AppState): { shelves: import("./discover.ts").DiscoverShelf[]; loading: boolean } {
  const d = state.discover;
  const show = d.filter === "all" || d.filter === "popular";
  // offline, nothing can be opened or imported: they wait for the server
  const shelves = show && state.reachable ? (d.popular ?? []) : [];
  const loading = show && state.reachable && d.popularLoading && shelves.length === 0;
  return { shelves, loading };
}
