/**
 * The Discover page's data and actions (discover-view.ts draws it).
 *
 * Two halves load side by side: the library shelves (GET /api/discover — history, playlists,
 * the library; instant) and the YouTube Music shelves (GET /api/discover/youtube — cached on
 * the server, may take a few seconds cold, may come back empty). With the server out of reach
 * the library shelves are built here from what the device already holds (recent plays,
 * playlists, Home's library list), so the page still plays; YouTube shelves just stay away.
 *
 * YouTube items that are not in the library yet are downloaded through POST /api/downloads,
 * like search does — or downloaded and then played: the job is watched through the downloads
 * poll and the track starts when it lands.
 */
import { onAccountChange } from "./account.ts";
import { api, isNetworkError, type Track } from "./api.ts";
import { isReachable, onReachabilityChange } from "./connectivity.ts";
import type { Playlist } from "../../server/src/types.ts";
import { getState, refreshDownloads, refreshPlaylists, setState, subscribe, toast } from "./store.ts";
import { handlePopularAction, loadPopular, popularItems, type PopularCard, type PopularTrack } from "./discover-playlists.ts";
import { stopPreview } from "./preview.ts";

// ---------------------------------------------------------------- wire types (server/src/discover.ts)

export type YtItemType = "song" | "video" | "album" | "playlist" | "artist";

export interface YtItem {
  type: YtItemType;
  title: string;
  subtitle: string;
  artist: string;
  thumbnailUrl: string | null;
  videoId: string | null;
  playlistId: string | null;
  durationMs: number;
  downloaded: boolean;
  trackId: number | null;
}

export interface MoodChip {
  title: string;
  params: string;
  color: string | null;
}

export interface ArtistCard {
  name: string;
  trackCount: number;
  plays: number;
  artTrackId: number | null;
  artUrl: string | null;
  thumbnailUrl: string | null;
}

export interface PlaylistCard {
  playlist: Playlist;
  covers: { artUrl: string | null; thumbnailUrl: string | null }[];
}

export type ShelfContent =
  | { layout: "tracks"; tracks: Track[] }
  | { layout: "artists"; artists: ArtistCard[] }
  | { layout: "playlists"; playlists: PlaylistCard[] }
  | { layout: "youtube"; items: YtItem[] }
  | { layout: "moods"; moods: MoodChip[] }
  // ---- discover playlists (discover-playlists.ts): popular Spotify / YouTube playlists
  | { layout: "popular"; cards: PopularCard[] };

export type DiscoverShelf = {
  id: string;
  title: string;
  subtitle: string | null;
  source: "library" | "youtube" | "popular";
  order: number;
  playlistId?: string | null;
  seedVideoId?: string | null;
} & ShelfContent;

/** A page opened from Discover; they stack, and "back" pops one. */
export type DiscoverDetail =
  | { kind: "shelf"; shelf: DiscoverShelf }
  | {
      kind: "list";
      /** album, playlist, or a radio ("Because you listened to …") */
      listType: "album" | "playlist" | "radio";
      title: string;
      subtitle: string;
      thumbnailUrl: string | null;
      playlistId: string;
      videoId: string | null;
      items: YtItem[] | null;
      error: string | null;
    }
  | { kind: "mood"; title: string; params: string; color: string | null; shelves: DiscoverShelf[] | null; error: string | null }
  // a popular Spotify / YouTube playlist being previewed (tracks null while they load)
  | { kind: "popular"; card: PopularCard; tracks: PopularTrack[] | null; truncated: boolean; error: string | null };

export type DiscoverFilter = "all" | "library" | "youtube" | "popular";

export interface DiscoverState {
  /** null until the first load */
  library: DiscoverShelf[] | null;
  /** the library shelves were built on this device (server out of reach) */
  libraryLocal: boolean;
  youtube: DiscoverShelf[] | null;
  youtubeError: string | null;
  youtubeLoading: boolean;
  /** popular Spotify / YouTube playlists (discover-playlists.ts): null until loaded; their own request */
  popular: DiscoverShelf[] | null;
  popularLoading: boolean;
  filter: DiscoverFilter;
  stack: DiscoverDetail[];
  /** The view a detail page was opened from (Home's shelves open into Discover): back returns there. */
  origin: "home" | null;
}

export const EMPTY_DISCOVER: DiscoverState = {
  library: null,
  libraryLocal: false,
  youtube: null,
  youtubeError: null,
  youtubeLoading: false,
  popular: null,
  popularLoading: false,
  filter: "all",
  stack: [],
  origin: null,
};

// ---------------------------------------------------------------- what main.ts lends us

interface DiscoverDeps {
  /** Play `tracks` as a queue, from `startId` (null: the first). Offline-aware. */
  playTracks: (tracks: Track[], startId: number | null, context: string) => Promise<void>;
  /** Play library tracks known only by id (a YouTube list's downloaded songs). Needs the server. */
  playIds: (ids: number[], context: string) => Promise<void>;
  /** Play one library track. */
  playTrack: (id: number) => Promise<void>;
  /** Show YouTube Music search results for `query`. */
  search: (query: string) => Promise<void>;
}

let deps: DiscoverDeps | null = null;

// ---------------------------------------------------------------- state helpers

export function current(): DiscoverState {
  return getState().discover;
}

/**
 * Write the Discover state. The view is rebuilt from scratch on a change, which would throw
 * every shelf back to its first card — so each row's horizontal scroll is put back after.
 */
export function patch(change: Partial<DiscoverState>): void {
  const rows = new Map<string, number>();
  if (typeof document !== "undefined") {
    document.querySelectorAll<HTMLElement>("#view .dsc-row[data-shelf]").forEach((row) => {
      if (row.scrollLeft > 0) rows.set(row.dataset.shelf as string, row.scrollLeft);
    });
  }
  setState({ discover: { ...current(), ...change } });
  if (rows.size === 0 || typeof requestAnimationFrame !== "function") return;
  requestAnimationFrame(() => {
    for (const [id, left] of rows) {
      const row = document.querySelector<HTMLElement>(`#view .dsc-row[data-shelf="${CSS.escape(id)}"]`);
      if (row) row.scrollLeft = left;
    }
  });
}

/** Replace the top page of the stack (a list or mood page that finished loading). */
export function patchTop(match: (detail: DiscoverDetail) => boolean, change: Partial<DiscoverDetail>): void {
  const stack = current().stack.map((detail) => (match(detail) ? ({ ...detail, ...change } as DiscoverDetail) : detail));
  patch({ stack });
}

/** Every shelf the page holds, detail pages included. */
function allShelves(): DiscoverShelf[] {
  const state = current();
  const out = [...(state.library ?? []), ...(state.youtube ?? []), ...(state.popular ?? [])];
  for (const detail of state.stack) {
    if (detail.kind === "shelf") out.push(detail.shelf);
    if (detail.kind === "mood") out.push(...(detail.shelves ?? []));
  }
  return out;
}

function findShelf(id: string): DiscoverShelf | undefined {
  // the newest copy wins: a detail page's shelf may be fresher than the root's
  return allShelves().reverse().find((shelf) => shelf.id === id);
}

/** Every YouTube item on the page, detail lists included. */
function allItems(): YtItem[] {
  const out: YtItem[] = [];
  for (const shelf of allShelves()) if (shelf.layout === "youtube") out.push(...shelf.items);
  for (const detail of current().stack) if (detail.kind === "list") out.push(...(detail.items ?? []));
  out.push(...popularItems());
  return out;
}

export function discoverItem(videoId: string): YtItem | undefined {
  return allItems().find((item) => item.videoId === videoId);
}

/** A library track the page shows (main.ts's findTrack looks here too). */
export function discoverTrack(id: number): Track | undefined {
  for (const shelf of allShelves()) {
    if (shelf.layout !== "tracks") continue;
    const track = shelf.tracks.find((t) => t.id === id);
    if (track) return track;
  }
  return undefined;
}

// ---------------------------------------------------------------- loading

/** Library shelves from what this device already holds: the server is out of reach. */
function localLibraryShelves(): DiscoverShelf[] {
  const state = getState();
  const shelves: DiscoverShelf[] = [];
  if (state.recent.length > 0) {
    shelves.push({ id: "jump-back-in", title: "Jump back in", subtitle: "Your recent plays", source: "library", order: 10, layout: "tracks", tracks: state.recent.slice(0, 20) });
  }
  const artists = state.home.artists.slice(0, 12);
  if (artists.length >= 2) {
    shelves.push({
      id: "top-artists",
      title: "Artists in your library",
      subtitle: "By number of tracks",
      source: "library",
      order: 30,
      layout: "artists",
      artists: artists.map((a) => {
        const art = state.home.tracks.find((t) => t.artist === a.name && (t.artUrl || t.thumbnailUrl));
        return { name: a.name, trackCount: a.trackCount, plays: 0, artTrackId: art?.id ?? null, artUrl: art?.artUrl ?? null, thumbnailUrl: art?.thumbnailUrl ?? null };
      }),
    });
  }
  const playlists = state.playlists.filter((p) => p.trackCount > 0);
  if (playlists.length > 0) {
    shelves.push({ id: "your-playlists", title: "Your playlists", subtitle: null, source: "library", order: 40, layout: "playlists", playlists: playlists.map((playlist) => ({ playlist, covers: [] })) });
  }
  // a daily handful of the library not in the recent plays, the same all day
  const recent = new Set(state.recent.map((t) => t.id));
  const day = Math.floor(Date.now() / 86_400_000);
  const pool = state.home.tracks.filter((t) => !recent.has(t.id) && !t.missing);
  const again = pool
    .map((track) => ({ track, key: (track.id * 2654435761 + day * 7919) % 1_000_003 }))
    .sort((a, b) => a.key - b.key)
    .slice(0, 20)
    .map((x) => x.track);
  if (again.length >= 3) {
    shelves.push({ id: "rediscover", title: "Rediscover your library", subtitle: "Songs from your library — a new handful every day", source: "library", order: 70, layout: "tracks", tracks: again });
  }
  return shelves;
}

let loadedAt = 0;
let loading: Promise<void> | null = null;
/** Bumped by an account switch, so a slow answer for the account being left is dropped. */
let generation = 0;
export const discoverGeneration = (): number => generation;
const STALE_AFTER_MS = 3 * 60_000;

async function loadLibrary(gen: number): Promise<void> {
  if (!isReachable()) {
    patch({ library: localLibraryShelves(), libraryLocal: true });
    return;
  }
  try {
    const { shelves } = await api.discover<DiscoverShelf>();
    if (gen === generation) patch({ library: shelves, libraryLocal: false });
  } catch (err) {
    if (gen !== generation) return;
    // whatever went wrong, the device's own copy still makes a page
    patch({ library: localLibraryShelves(), libraryLocal: true });
    if (!isNetworkError(err)) toast(`Discover: ${(err as Error).message}`, "error");
  }
}

async function loadYoutube(gen: number): Promise<void> {
  if (!isReachable()) {
    patch({ youtubeLoading: false });
    return;
  }
  patch({ youtubeLoading: true });
  try {
    const { shelves, error } = await api.discoverYoutube<DiscoverShelf>();
    if (gen === generation) patch({ youtube: shelves, youtubeError: error, youtubeLoading: false });
  } catch (err) {
    if (gen !== generation) return;
    // keep what was shown before; only say why there is nothing when there is nothing
    patch({ youtubeLoading: false, youtubeError: isNetworkError(err) ? null : (err as Error).message });
  }
}

/** Load both halves (at most one load at a time; `force` ignores the freshness window). */
export function loadDiscover(force = false): Promise<void> {
  if (loading) return loading;
  if (!force && current().library !== null && Date.now() - loadedAt < STALE_AFTER_MS) return Promise.resolve();
  const gen = generation;
  loading = Promise.all([loadLibrary(gen), loadYoutube(gen), loadPopular(gen)]).then(() => {
    loadedAt = Date.now();
    loading = null;
  });
  return loading;
}

/** The Discover tab was chosen: back to its top page, fresh if it has gone stale. */
export function enterDiscover(): Promise<void> {
  if (current().stack.length > 0 || current().origin) patch({ stack: [], origin: null });
  return loadDiscover();
}

/** `dsc-*` actions that open a page of their own (only Discover draws those). */
const OPENS_PAGE = new Set(["dsc-show-all", "dsc-open-list", "dsc-open-mood", "dsc-pl-open"]);

/**
 * Home shows Discover's shelves too. A card there that opens a page (an album, a playlist, a
 * whole shelf) opens it in Discover, remembering that back goes to Home.
 */
export function openFromHome(action: string): void {
  if (getState().view !== "home" || !OPENS_PAGE.has(action)) return;
  patch({ stack: [], origin: "home" });
  setState({ view: "discover" });
}

// ---------------------------------------------------------------- downloads

/** Video ids to play as soon as their download lands. */
const playWhenReady = new Map<string, string>();

function blockedReason(): string | null {
  const health = getState().health;
  if (!health || health.ytdlpAvailable) return null;
  return `Downloading is unavailable: ${health.ytdlpError || "yt-dlp is not installed on the server"}`;
}

function downloadPayload(item: YtItem) {
  return { videoId: item.videoId as string, title: item.title, artist: item.artist || undefined, thumbnailUrl: item.thumbnailUrl ?? undefined };
}

/** Mark items as library tracks once their download is done, wherever they are shown. */
function markDownloaded(done: Map<string, number>): void {
  if (done.size === 0) return;
  let touched = false;
  const mark = (items: YtItem[]): YtItem[] =>
    items.map((item) => {
      const trackId = item.videoId ? done.get(item.videoId) : undefined;
      if (trackId === undefined || item.trackId === trackId) return item;
      touched = true;
      return { ...item, downloaded: true, trackId };
    });
  const markShelf = (shelf: DiscoverShelf): DiscoverShelf => (shelf.layout === "youtube" ? { ...shelf, items: mark(shelf.items) } : shelf);
  const state = current();
  const youtube = state.youtube?.map(markShelf) ?? null;
  const stack = state.stack.map((detail): DiscoverDetail => {
    if (detail.kind === "shelf") return { ...detail, shelf: markShelf(detail.shelf) };
    if (detail.kind === "mood") return { ...detail, shelves: detail.shelves?.map(markShelf) ?? null };
    if (detail.kind === "popular") return { ...detail, tracks: detail.tracks ? (mark(detail.tracks) as PopularTrack[]) : null };
    return { ...detail, items: detail.items ? mark(detail.items) : null };
  });
  if (touched) patch({ youtube, stack });
}

subscribe((state, changed) => {
  if (!changed.has("downloads")) return;
  const done = new Map<string, number>();
  for (const job of state.downloads) {
    if (job.status === "done" && job.trackId !== null) done.set(job.videoId, job.trackId);
    if (!playWhenReady.has(job.videoId)) continue;
    if (job.status === "done" && job.trackId !== null) {
      playWhenReady.delete(job.videoId);
      const trackId = job.trackId;
      void deps?.playTrack(trackId).catch((err: Error) => toast(`Play: ${err.message}`, "error"));
    } else if (job.status === "error" || job.status === "canceled") {
      const title = playWhenReady.get(job.videoId);
      playWhenReady.delete(job.videoId);
      if (job.status === "error") toast(`“${title}” could not be downloaded${job.error ? `: ${job.error}` : ""}`, "error");
    }
  }
  if (getState().view === "discover" || getState().view === "home") markDownloaded(done);
});

async function download(items: YtItem[], options: { playlistId?: number } = {}): Promise<{ queued: number; ready: Map<string, number> }> {
  const wanted = items.filter((item) => item.videoId && (options.playlistId !== undefined || !item.downloaded));
  const ready = new Map<string, number>();
  if (wanted.length === 0) return { queued: 0, ready };
  const { jobs, inLibrary = [] } = await api.download({ videoIds: wanted.map(downloadPayload), playlistId: options.playlistId });
  for (const job of jobs) if (job.status === "done" && job.trackId !== null) ready.set(job.videoId, job.trackId);
  // on the server already (another account downloaded it): in this library now
  for (const entry of inLibrary) ready.set(entry.videoId, entry.trackId);
  void refreshDownloads().catch(() => undefined);
  return { queued: jobs.length - ready.size, ready };
}

/** Download a YouTube song and play it as soon as it is in the library (at once if it already is). */
async function downloadAndPlay(item: YtItem): Promise<void> {
  if (item.trackId !== null) {
    await deps?.playTrack(item.trackId);
    return;
  }
  const blocked = blockedReason();
  if (blocked) {
    toast(blocked, "error");
    return;
  }
  const { ready } = await download([item]);
  const trackId = ready.get(item.videoId as string);
  if (trackId !== undefined) {
    markDownloaded(ready);
    await deps?.playTrack(trackId);
    return;
  }
  playWhenReady.set(item.videoId as string, item.title);
  toast(`Downloading “${item.title}” — it plays as soon as it is ready`, "info");
}

async function downloadOnly(item: YtItem): Promise<void> {
  const blocked = blockedReason();
  if (blocked) {
    toast(blocked, "error");
    return;
  }
  const { ready } = await download([item]);
  markDownloaded(ready);
  toast(ready.size > 0 ? "Already in your library" : `Downloading “${item.title}”`, "ok");
}

// ---------------------------------------------------------------- detail pages

async function openList(detail: Extract<DiscoverDetail, { kind: "list" }>): Promise<void> {
  patch({ stack: [...current().stack, detail] });
  const same = (d: DiscoverDetail) => d.kind === "list" && d.playlistId === detail.playlistId;
  try {
    const { items } = await api.discoverList<YtItem>(detail.playlistId, detail.videoId);
    patchTop(same, { items, error: null });
  } catch (err) {
    patchTop(same, { items: [], error: isNetworkError(err) ? "The server is out of reach." : (err as Error).message });
  }
}

async function openMood(title: string, params: string, color: string | null): Promise<void> {
  patch({ stack: [...current().stack, { kind: "mood", title, params, color, shelves: null, error: null }] });
  const same = (d: DiscoverDetail) => d.kind === "mood" && d.params === params;
  try {
    const page = await api.discoverMood<DiscoverShelf>(params);
    // shelf ids repeat from one mood page to the next: make them this page's own
    const shelves = page.shelves.map((s) => ({ ...s, id: `${s.id}-${params}` }));
    patchTop(same, { title: page.title ?? title, shelves, error: null });
  } catch (err) {
    patchTop(same, { shelves: [], error: isNetworkError(err) ? "The server is out of reach." : (err as Error).message });
  }
}

function topList(): Extract<DiscoverDetail, { kind: "list" }> | null {
  const top = current().stack.at(-1);
  return top?.kind === "list" ? top : null;
}

/** Download every track of the open list (into a new playlist named after it, with `asPlaylist`). */
async function downloadList(asPlaylist: boolean): Promise<void> {
  const list = topList();
  if (!list?.items) return;
  const blocked = blockedReason();
  const missing = list.items.filter((i) => !i.downloaded);
  if (blocked && missing.length > 0) {
    toast(blocked, "error");
    return;
  }
  let playlistId: number | undefined;
  if (asPlaylist) {
    const playlist = await api.createPlaylist(list.title);
    playlistId = playlist.id;
  }
  const { queued, ready } = await download(list.items, { playlistId });
  markDownloaded(ready);
  if (asPlaylist) void refreshPlaylists().catch(() => undefined);
  if (queued === 0) toast(asPlaylist ? `Saved “${list.title}” — every song was already in your library` : "Every song is already in your library", "ok");
  else toast(`Downloading ${queued} song${queued === 1 ? "" : "s"}${asPlaylist ? ` into “${list.title}”` : ""}`, "ok");
}

// ---------------------------------------------------------------- actions

function scrollRow(target: HTMLElement): void {
  const row = target.closest(".dsc-shelf")?.querySelector<HTMLElement>(".dsc-row");
  if (!row) return;
  const dir = Number(target.dataset.dir) || 1;
  row.scrollBy({ left: dir * Math.max(200, row.clientWidth * 0.85), behavior: "smooth" });
}

/** Handle a `dsc-*` click. main.ts routes every one of them here. */
export async function handleDiscoverAction(action: string, target: HTMLElement): Promise<void> {
  const data = target.dataset;
  // ---- discover playlists: the popular Spotify / YouTube playlists (discover-playlists.ts)
  if (action.startsWith("dsc-pl-")) return handlePopularAction(action, target);
  switch (action) {
    case "dsc-refresh":
      await loadDiscover(true);
      break;
    case "dsc-filter":
      patch({ filter: (data.filter as DiscoverFilter) ?? "all" });
      break;
    case "dsc-scroll":
      scrollRow(target);
      break;
    case "dsc-back": {
      // a popular playlist's preview ends with its page
      if (current().stack.at(-1)?.kind === "popular") stopPreview();
      const stack = current().stack.slice(0, -1);
      // the last page opened from Home goes back to Home, not to Discover's own top page
      if (stack.length === 0 && current().origin === "home") {
        patch({ stack, origin: null });
        setState({ view: "home" });
        break;
      }
      patch({ stack });
      break;
    }
    case "dsc-show-all": {
      const shelf = findShelf(data.shelf ?? "");
      if (!shelf) return;
      // a radio lists all of itself (50 songs), not just the shelf's 20
      if (shelf.layout === "youtube" && shelf.playlistId) {
        await openList({
          kind: "list",
          listType: "radio",
          title: shelf.title,
          subtitle: shelf.subtitle ?? "",
          thumbnailUrl: shelf.items[0]?.thumbnailUrl ?? null,
          playlistId: shelf.playlistId,
          videoId: shelf.seedVideoId ?? null,
          items: null,
          error: null,
        });
        return;
      }
      patch({ stack: [...current().stack, { kind: "shelf", shelf }] });
      break;
    }
    case "dsc-play": {
      // a library track card: play its shelf from there, like a playlist row
      const shelf = findShelf(data.shelf ?? "");
      const id = Number(data.id);
      if (!shelf || shelf.layout !== "tracks") {
        if (Number.isFinite(id)) await deps?.playTrack(id);
        return;
      }
      const tracks = shelf.tracks.filter((t) => !t.missing);
      await deps?.playTracks(tracks, Number.isFinite(id) ? id : null, `discover:${shelf.id}`);
      break;
    }
    case "dsc-get": {
      const item = discoverItem(data.video ?? "");
      if (item) await downloadAndPlay(item);
      break;
    }
    case "dsc-download": {
      const item = discoverItem(data.video ?? "");
      if (item) await downloadOnly(item);
      break;
    }
    case "dsc-open-list": {
      const item = allItems().find((i) => i.playlistId === data.playlist);
      if (!item?.playlistId) return;
      await openList({
        kind: "list",
        listType: item.type === "album" ? "album" : "playlist",
        title: item.title,
        subtitle: item.subtitle,
        thumbnailUrl: item.thumbnailUrl,
        playlistId: item.playlistId,
        videoId: null,
        items: null,
        error: null,
      });
      break;
    }
    case "dsc-open-mood":
      await openMood(data.title ?? "Mood", data.params ?? "", data.color || null);
      break;
    case "dsc-search":
      if (data.q) await deps?.search(data.q);
      break;
    case "dsc-save-list":
      await downloadList(true);
      break;
    case "dsc-download-list":
      await downloadList(false);
      break;
    case "dsc-play-list": {
      // the songs of the open list that are already here
      const list = topList();
      const ids = (list?.items ?? []).filter((i) => i.trackId !== null).map((i) => i.trackId as number);
      if (ids.length === 0) return;
      await deps?.playIds(ids, `discover:${list?.playlistId}`);
      break;
    }
  }
}

export function initDiscover(lent: DiscoverDeps): void {
  deps = lent;
  // the server is back: the device-built shelves give way to the real ones, YouTube included
  onReachabilityChange((reachable) => {
    const shown = getState().view === "discover" || getState().view === "home";
    if (reachable && shown && (current().libraryLocal || current().youtube === null)) void loadDiscover(true);
  });
  // another account: nothing of the last one's history may stay on the page
  onAccountChange(() => {
    generation++;
    loadedAt = 0;
    playWhenReady.clear();
    setState({ discover: { ...EMPTY_DISCOVER } });
    if (getState().view === "discover" || getState().view === "home") void loadDiscover(true);
  });
}
