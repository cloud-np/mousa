/**
 * Drawing the Discover page (discover.ts holds its data and actions): Spotify-style shelves —
 * a heading, a horizontally scrolling row of cards (scroll-snap; arrows on wide screens),
 * "Show all" — plus the pages opened from it: a whole shelf as a grid, a YouTube album /
 * playlist / radio as a track list, and a moods & genres page.
 *
 * Cards use one shape: a transparent button stretched over the card does the main thing,
 * and the small buttons on top (play, download) sit above it — no button inside a button.
 */
import { coverUrl, type Track } from "./api.ts";
import type { DiscoverDetail, DiscoverShelf, MoodChip, PlaylistCard, ArtistCard, YtItem } from "./discover.ts";
import type { AppState } from "./store.ts";
import { esc, fmtDuration, icon, renderSearchResults, searchBar } from "./ui.ts";
import { rewindTeaser } from "./rewind-view.ts";
import { popularCard, popularRoot, renderPopularDetail } from "./discover-playlists-view.ts";
import { coverArt } from "./covers.ts";

const CHEVRON_LEFT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15.41 7.41L14 6l-6 6 6 6 1.41-1.41L10.83 12z"/></svg>';
const CHEVRON_RIGHT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 6L8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z"/></svg>';

/** Cards a shelf shows before "Show all" is worth offering. */
const ROW_LIMIT = 20;

export function attrs(data: Record<string, string | number | null | undefined>): string {
  return Object.entries(data)
    .filter(([, v]) => v !== null && v !== undefined)
    .map(([k, v]) => `data-${k}="${esc(v)}"`)
    .join(" ");
}

function img(url: string | null, title: string, cls = "dsc-img"): string {
  if (!url) return `<div class="${cls} art-fallback">${esc(title.slice(0, 1).toUpperCase())}</div>`;
  return `<img class="${cls}" src="${esc(url)}" alt="" loading="lazy" decoding="async" onerror="this.classList.add('art-broken');this.removeAttribute('src')">`;
}

function trackArt(track: Pick<Track, "artUrl" | "thumbnailUrl" | "title">): string {
  return img(coverUrl(track as Track), track.title);
}

/** Why downloading cannot work right now, or "" when it can. */
function downloadBlocked(state: AppState): string {
  const health = state.health;
  if (!health || health.ytdlpAvailable) return "";
  return `Downloading is unavailable: ${health.ytdlpError || "yt-dlp is not installed on the server"}`;
}

export interface CardSpec {
  /** the main action, on a button stretched over the whole card */
  hit: { action: string; data: Record<string, string | number | null | undefined>; label: string };
  art: string;
  title: string;
  sub: string;
  round?: boolean;
  /** the round play button over the art */
  play?: { action: string; data: Record<string, string | number | null | undefined>; label: string } | null;
  /** a small button in the art's corner (download) */
  corner?: string;
  badge?: string;
  cls?: string;
}

export function card(spec: CardSpec): string {
  const play = spec.play
    ? `<button class="dsc-play" data-action="${spec.play.action}" ${attrs(spec.play.data)} title="${esc(spec.play.label)}" aria-label="${esc(spec.play.label)}">${icon("play")}</button>`
    : "";
  return `
    <div class="dsc-card${spec.round ? " round" : ""}${spec.cls ? ` ${spec.cls}` : ""}" role="listitem">
      <button class="dsc-hit" data-action="${spec.hit.action}" ${attrs(spec.hit.data)} aria-label="${esc(spec.hit.label)}" title="${esc(spec.hit.label)}"></button>
      <div class="dsc-art">${spec.art}${play}${spec.corner ?? ""}${spec.badge ?? ""}</div>
      <div class="dsc-card-title">${esc(spec.title)}</div>
      <div class="dsc-card-sub small muted">${spec.sub}</div>
    </div>`;
}

function trackCard(track: Track, shelfId: string): string {
  const missing = track.missing ? " missing" : "";
  return card({
    hit: { action: "dsc-play", data: { shelf: shelfId, id: track.id }, label: `Play ${track.title}` },
    art: trackArt(track),
    title: track.title,
    sub: esc(track.artist || "Unknown artist"),
    play: { action: "dsc-play", data: { shelf: shelfId, id: track.id }, label: `Play ${track.title}` },
    cls: missing.trim() || undefined,
  });
}

function artistCard(artist: ArtistCard): string {
  const sub = artist.plays > 0 ? `${artist.plays} play${artist.plays === 1 ? "" : "s"} · ${artist.trackCount} songs` : `${artist.trackCount} song${artist.trackCount === 1 ? "" : "s"}`;
  return card({
    hit: { action: "play-artist", data: { artist: artist.name }, label: `Play ${artist.name}` },
    art: img(coverUrl({ artUrl: artist.artUrl, thumbnailUrl: artist.thumbnailUrl } as Track), artist.name),
    title: artist.name,
    sub: esc(sub),
    round: true,
    play: { action: "play-artist", data: { artist: artist.name }, label: `Play ${artist.name}` },
  });
}

function playlistCard({ playlist, covers }: PlaylistCard): string {
  const urls = covers.map((c) => coverUrl(c as Track)).filter((u): u is string => !!u);
  // its own cover (uploaded, or the source's), then a mosaic of its songs' art, then a generated cover
  const art = playlist.coverUrl
    ? coverArt(playlist.coverUrl, playlist.name, "dsc-img")
    : urls.length >= 4
      ? `<div class="dsc-mosaic">${urls.slice(0, 4).map((u) => img(u, playlist.name)).join("")}</div>`
      : urls[0]
        ? img(urls[0], playlist.name)
        : coverArt(null, playlist.name, "dsc-img");
  return card({
    hit: { action: "open-playlist", data: { id: playlist.id }, label: `Open ${playlist.name}` },
    art,
    title: playlist.name,
    sub: esc(`${playlist.trackCount} song${playlist.trackCount === 1 ? "" : "s"}`),
    play: { action: "play-all", data: { source: "playlist", id: playlist.id }, label: `Play ${playlist.name}` },
  });
}

const TYPE_LABEL: Record<YtItem["type"], string> = { song: "Song", video: "Video", album: "Album", playlist: "Playlist", artist: "Artist" };

function ytCard(item: YtItem, state: AppState): string {
  const art = img(item.thumbnailUrl, item.title);
  if (item.type === "artist") {
    return card({
      hit: { action: "dsc-search", data: { q: item.title }, label: `Search YouTube Music for ${item.title}` },
      art,
      title: item.title,
      sub: esc(item.subtitle || "Artist"),
      round: true,
    });
  }
  if (item.type === "album" || item.type === "playlist") {
    return card({
      hit: { action: "dsc-open-list", data: { playlist: item.playlistId }, label: `Open ${item.title}` },
      art,
      title: item.title,
      sub: esc(item.subtitle || TYPE_LABEL[item.type]),
    });
  }
  // a song or a video
  const sub = esc(item.artist || item.subtitle);
  if (item.trackId !== null) {
    return card({
      hit: { action: "play-track", data: { id: item.trackId }, label: `Play ${item.title}` },
      art,
      title: item.title,
      sub,
      play: { action: "play-track", data: { id: item.trackId }, label: `Play ${item.title}` },
      badge: `<span class="dsc-badge" title="In your library">${icon("check")}</span>`,
      cls: item.type === "video" ? "wide" : undefined,
    });
  }
  const blocked = downloadBlocked(state);
  if (blocked) {
    return card({
      hit: { action: "dsc-search", data: { q: `${item.artist} ${item.title}`.trim() }, label: blocked },
      art,
      title: item.title,
      sub,
      cls: item.type === "video" ? "wide" : undefined,
    });
  }
  return card({
    hit: { action: "dsc-get", data: { video: item.videoId }, label: `Download and play ${item.title}` },
    art,
    title: item.title,
    sub,
    play: { action: "dsc-get", data: { video: item.videoId }, label: "Download and play" },
    corner: `<button class="dsc-corner" data-action="dsc-download" ${attrs({ video: item.videoId })} title="Download to your library" aria-label="Download ${esc(item.title)}">${icon("download")}</button>`,
    cls: item.type === "video" ? "wide" : undefined,
  });
}

function moodTile(mood: MoodChip): string {
  const style = mood.color ? ` style="--mood:${esc(mood.color)}"` : "";
  return `<button class="dsc-mood" role="listitem" data-action="dsc-open-mood" ${attrs({ title: mood.title, params: mood.params, color: mood.color })}${style}><span>${esc(mood.title)}</span></button>`;
}

function shelfCards(shelf: DiscoverShelf, state: AppState, limit = ROW_LIMIT): string {
  switch (shelf.layout) {
    case "tracks":
      return shelf.tracks.slice(0, limit).map((t) => trackCard(t, shelf.id)).join("");
    case "artists":
      return shelf.artists.slice(0, limit).map(artistCard).join("");
    case "playlists":
      return shelf.playlists.slice(0, limit).map(playlistCard).join("");
    case "youtube":
      return shelf.items.slice(0, limit).map((item) => ytCard(item, state)).join("");
    case "moods":
      return shelf.moods.map(moodTile).join("");
    case "popular":
      return shelf.cards.slice(0, limit).map(popularCard).join("");
  }
}

function shelfSize(shelf: DiscoverShelf): number {
  switch (shelf.layout) {
    case "tracks":
      return shelf.tracks.length;
    case "artists":
      return shelf.artists.length;
    case "playlists":
      return shelf.playlists.length;
    case "youtube":
      return shelf.items.length;
    case "moods":
      return shelf.moods.length;
    case "popular":
      return shelf.cards.length;
  }
}

export function shelfSection(shelf: DiscoverShelf, state: AppState): string {
  const canShowAll = shelf.layout !== "moods" && (shelfSize(shelf) > 6 || !!shelf.playlistId);
  const playAll =
    shelf.layout === "tracks"
      ? `<button class="dsc-head-play" data-action="dsc-play" ${attrs({ shelf: shelf.id })} title="Play all" aria-label="Play ${esc(shelf.title)}">${icon("play")}</button>`
      : "";
  return `
    <section class="dsc-shelf" aria-label="${esc(shelf.title)}">
      <div class="dsc-shelf-head">
        <div class="dsc-shelf-titles">
          <h2>${esc(shelf.title)}</h2>
          ${shelf.subtitle ? `<p class="small muted">${esc(shelf.subtitle)}</p>` : ""}
        </div>
        <div class="dsc-shelf-actions">
          ${playAll}
          ${canShowAll ? `<button class="dsc-link" data-action="dsc-show-all" ${attrs({ shelf: shelf.id })}>Show all</button>` : ""}
          <button class="dsc-arrow" data-action="dsc-scroll" data-dir="-1" aria-label="Scroll left">${CHEVRON_LEFT}</button>
          <button class="dsc-arrow" data-action="dsc-scroll" data-dir="1" aria-label="Scroll right">${CHEVRON_RIGHT}</button>
        </div>
      </div>
      <div class="dsc-row${shelf.layout === "moods" ? " dsc-moods" : ""}" role="list" ${attrs({ shelf: shelf.id })}>
        ${shelfCards(shelf, state)}
      </div>
    </section>`;
}

export function skeletonShelf(): string {
  const cards = Array.from({ length: 6 }, () => `<div class="dsc-card dsc-skeleton"><div class="dsc-art"></div><div class="dsc-card-title"></div><div class="dsc-card-sub"></div></div>`).join("");
  return `
    <section class="dsc-shelf" aria-hidden="true">
      <div class="dsc-shelf-head"><div class="dsc-shelf-titles"><div class="dsc-skeleton-line"></div></div></div>
      <div class="dsc-row">${cards}</div>
    </section>`;
}

function renderRoot(state: AppState): string {
  const d = state.discover;
  const filters: { id: typeof d.filter; label: string }[] = [
    { id: "all", label: "All" },
    { id: "library", label: "Your library" },
    { id: "youtube", label: "YouTube Music" },
    { id: "popular", label: "Popular playlists" },
  ];
  const showLibrary = d.filter === "all" || d.filter === "library";
  const showYoutube = d.filter === "all" || d.filter === "youtube";
  // offline, YouTube items could be neither downloaded nor opened: they wait for the server
  const youtube = showYoutube && state.reachable ? (d.youtube ?? []) : [];
  const popular = popularRoot(state);
  const shelves = [...(showLibrary ? (d.library ?? []) : []), ...youtube, ...popular.shelves].sort((a, b) => a.order - b.order);

  const notes: string[] = [];
  if (showYoutube && !state.reachable) {
    notes.push(`${icon("cloudOff")}<span>YouTube Music picks need the server — you're offline. Your library still plays.</span>`);
  } else if (showYoutube && !d.youtubeLoading && d.youtube !== null && d.youtube.length === 0) {
    notes.push(`<span>YouTube Music picks are unavailable right now${d.youtubeError ? ` (${esc(d.youtubeError)})` : ""}. Your library shelves still work.</span>`);
  }

  const loadingLibrary = showLibrary && d.library === null;
  const loadingYoutube = showYoutube && state.reachable && d.youtubeLoading && (d.youtube === null || d.youtube.length === 0);
  const empty = shelves.length === 0 && !loadingLibrary && !loadingYoutube && !popular.loading;

  return `
    <header class="view-head dsc-head">
      <div>
        <h1>Discover</h1>
        <p class="muted">Search YouTube Music, or pick up from your listening and your library</p>
      </div>
      <div class="head-actions">
        <button class="btn" data-action="dsc-refresh" title="Refresh">${icon("refresh")}<span>Refresh</span></button>
      </div>
    </header>

    ${searchBar(state)}
    ${
      // a query replaces the shelves with the search results; clearing it brings them back
      state.searchQuery.trim()
        ? renderSearchResults(state)
        : `${rewindTeaser(state)}
    <div class="dsc-filters" role="tablist" aria-label="Show">
      ${filters
        .map(
          (f) =>
            `<button class="chip${d.filter === f.id ? " active" : ""}" role="tab" aria-selected="${d.filter === f.id}" data-action="dsc-filter" data-filter="${f.id}">${esc(f.label)}</button>`,
        )
        .join("")}
    </div>

    ${notes.map((n) => `<p class="dsc-note small muted">${n}</p>`).join("")}

    ${loadingLibrary ? skeletonShelf() : ""}
    ${shelves.map((shelf) => shelfSection(shelf, state)).join("")}
    ${loadingYoutube ? skeletonShelf() + skeletonShelf() : ""}
    ${popular.loading ? skeletonShelf() + skeletonShelf() : ""}

    ${
      empty
        ? `<div class="empty">
             <h2>Nothing to discover yet</h2>
             <p class="muted">Play a few songs, search YouTube Music above and download something, or import a Spotify playlist — this page fills up from what you listen to.</p>
             <div class="row gap">
               <button class="btn primary" data-action="set-view" data-view="import">${icon("import")}<span>Import from Spotify</span></button>
             </div>
           </div>`
        : ""
    }`
    }`;
}

export function backButton(): string {
  return `<button class="icon-btn dsc-back" data-action="dsc-back" title="Back" aria-label="Back">${icon("back")}</button>`;
}

function listRow(item: YtItem, index: number, state: AppState): string {
  const blocked = downloadBlocked(state);
  const badge = item.downloaded
    ? `<span class="pill ok">${icon("check")} In library</span>`
    : `<span class="pill">${item.type === "song" ? "Song" : "Video"}</span>`;
  const actions =
    item.trackId !== null
      ? `<button class="btn small primary" data-action="play-track" data-id="${item.trackId}" title="Play" aria-label="Play">${icon("play")}</button>`
      : blocked
        ? `<button class="btn small primary" disabled title="${esc(blocked)}" aria-label="Download (unavailable)">${icon("download")}</button>`
        : `<button class="btn small" data-action="dsc-download" ${attrs({ video: item.videoId })} title="Download" aria-label="Download">${icon("download")}</button>
           <button class="btn small primary" data-action="dsc-get" ${attrs({ video: item.videoId })} title="Download and play" aria-label="Download and play">${icon("play")}</button>`;
  return `
    <li class="result-row dsc-list-row">
      <span class="col-index">${index + 1}</span>
      <div class="col-art">${img(item.thumbnailUrl, item.title, "art art-sm")}</div>
      <div class="col-main">
        <div class="t-title">${esc(item.title)}</div>
        <div class="t-artist small muted">${esc(item.artist || item.subtitle)}</div>
      </div>
      <div class="col-badge">${badge}</div>
      <div class="col-duration small muted">${item.durationMs ? fmtDuration(item.durationMs) : ""}</div>
      <div class="col-actions">${actions}</div>
    </li>`;
}

function renderList(detail: Extract<DiscoverDetail, { kind: "list" }>, state: AppState): string {
  const items = detail.items ?? [];
  const inLibrary = items.filter((i) => i.downloaded).length;
  const kind = detail.listType === "album" ? "Album" : detail.listType === "radio" ? "Radio" : "Playlist";
  const count = detail.items ? `${items.length} song${items.length === 1 ? "" : "s"}${inLibrary ? ` · ${inLibrary} in your library` : ""}` : "";
  const blocked = downloadBlocked(state);
  const offline = !state.reachable;
  const canDownload = items.length > 0 && !offline;
  return `
    <div class="dsc-detail-bar">${backButton()}</div>
    <header class="dsc-hero">
      <div class="dsc-hero-art">${img(detail.thumbnailUrl, detail.title)}</div>
      <div class="dsc-hero-text">
        <p class="small upper muted">${kind} · YouTube Music</p>
        <h1>${esc(detail.title)}</h1>
        <p class="muted">${esc(detail.subtitle)}${detail.subtitle && count ? " · " : ""}${esc(count)}</p>
        <div class="row gap dsc-hero-actions">
          ${inLibrary > 0 ? `<button class="btn primary" data-action="dsc-play-list">${icon("play")}<span>Play ${inLibrary === items.length ? "all" : "downloaded"}</span></button>` : ""}
          <button class="btn${inLibrary > 0 ? "" : " primary"}" data-action="dsc-save-list" ${canDownload && (!blocked || inLibrary === items.length) ? "" : "disabled"} title="${esc(blocked || "Download every song into a new playlist")}">${icon("plus")}<span>Save as playlist</span></button>
          <button class="btn" data-action="dsc-download-list" ${canDownload && !blocked && inLibrary < items.length ? "" : "disabled"} title="${esc(blocked || "Download every song to your library")}">${icon("download")}<span>Download all</span></button>
        </div>
      </div>
    </header>
    ${
      detail.items === null
        ? `<div class="dsc-loading"><span class="spinner"></span><span class="muted">Loading…</span></div>`
        : detail.error
          ? `<div class="empty"><h2>Could not load this list</h2><p class="muted">${esc(detail.error)}</p></div>`
          : items.length === 0
            ? `<div class="empty"><h2>No songs</h2><p class="muted">YouTube Music listed nothing playable here.</p></div>`
            : `<ul class="track-list">${items.map((item, i) => listRow(item, i, state)).join("")}</ul>`
    }`;
}

function renderMood(detail: Extract<DiscoverDetail, { kind: "mood" }>, state: AppState): string {
  const style = detail.color ? ` style="--mood:${esc(detail.color)}"` : "";
  return `
    <div class="dsc-detail-bar">${backButton()}</div>
    <header class="dsc-mood-hero"${style}>
      <p class="small upper">Moods & genres</p>
      <h1>${esc(detail.title)}</h1>
    </header>
    ${
      detail.shelves === null
        ? `<div class="dsc-loading"><span class="spinner"></span><span class="muted">Loading…</span></div>`
        : detail.error
          ? `<div class="empty"><h2>Could not load ${esc(detail.title)}</h2><p class="muted">${esc(detail.error)}</p></div>`
          : detail.shelves.length === 0
            ? `<div class="empty"><h2>Nothing here</h2><p class="muted">YouTube Music has no playlists for this right now.</p></div>`
            : detail.shelves.map((shelf) => shelfSection(shelf, state)).join("")
    }`;
}

function renderShelfPage(shelf: DiscoverShelf, state: AppState): string {
  return `
    <div class="dsc-detail-bar">${backButton()}</div>
    <header class="view-head">
      <div>
        <h1>${esc(shelf.title)}</h1>
        ${shelf.subtitle ? `<p class="muted">${esc(shelf.subtitle)}</p>` : ""}
      </div>
      ${
        shelf.layout === "tracks"
          ? `<div class="head-actions"><button class="btn primary" data-action="dsc-play" ${attrs({ shelf: shelf.id })}>${icon("play")}<span>Play all</span></button></div>`
          : ""
      }
    </header>
    <div class="dsc-grid${shelf.layout === "moods" ? " dsc-moods" : ""}" role="list">${shelfCards(shelf, state, 200)}</div>`;
}

export function renderDiscover(state: AppState): string {
  const top = state.discover.stack.at(-1);
  if (!top) return renderRoot(state);
  if (top.kind === "list") return renderList(top, state);
  if (top.kind === "mood") return renderMood(top, state);
  if (top.kind === "popular") return renderPopularDetail(top, state);
  return renderShelfPage(top.shelf, state);
}

/** Changes whenever a different page of Discover is showing, so the view scrolls back to the top. */
export function discoverViewKey(state: AppState): string {
  const top = state.discover.stack.at(-1);
  // a query swaps the shelves for results: a new page to start at the top of
  if (!top) return state.searchQuery.trim() ? "discover:search" : "discover";
  const id =
    top.kind === "list" ? top.playlistId : top.kind === "mood" ? top.params : top.kind === "popular" ? `${top.card.source}:${top.card.id}` : top.shelf.id;
  return `discover:${state.discover.stack.length}:${top.kind}:${id}`;
}
