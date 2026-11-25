/**
 * Discover's popular playlists (discover-playlists-view.ts draws them): well-known Spotify and
 * YouTube Music playlists as shelves of cards, a preview page for one (its tracks, a listen
 * before anything is downloaded) and "Import to library".
 *
 * They load in a request of their own (GET /api/discover/playlists) after — and apart from —
 * the other shelves, so a slow Spotify or YouTube never holds the page up; the page fills in as
 * the answer arrives. Importing is the usual import job (imports.ts → POST /api/import/jobs):
 * the Import view shows its progress, and the playlist keeps the source's cover.
 */
import { api, isNetworkError } from "./api.ts";
import { current, discoverGeneration, patch, patchTop, type DiscoverDetail, type DiscoverShelf, type YtItem } from "./discover.ts";
import { isReachable } from "./connectivity.ts";
import { startImport } from "./imports.ts";
import { stopPreview } from "./preview.ts";
import { getState, setState, toast } from "./store.ts";

// ---------------------------------------------------------------- wire types (server/src/discover-playlists.ts)

export interface PopularCard {
  source: "spotify" | "youtube";
  id: string;
  title: string;
  description: string;
  coverUrl: string | null;
  trackCount: number | null;
  url: string;
}

/** A track of a previewed playlist: YouTube ones preview by `videoId`, Spotify ones by their own clip. */
export interface PopularTrack extends YtItem {
  previewUrl: string | null;
}

interface PopularDetailAnswer {
  playlist: PopularCard;
  tracks: PopularTrack[];
  truncated: boolean;
}

export type PopularDetail = Extract<DiscoverDetail, { kind: "popular" }>;

/**
 * Where the shelves go among the others (library 10…70, YouTube Music 20…90): the two headline
 * ones — Spotify's popular playlists and YouTube Music's trending — come early, the rest after.
 */
const HEADLINE_ORDER: Record<string, number> = { "spotify-charts": 15, "yt-trending": 25 };
const ORDER_BASE = 100;

// ---------------------------------------------------------------- loading

/** The popular shelves (own request). Whatever fails leaves the page as it was; it never toasts. */
export async function loadPopular(gen: number): Promise<void> {
  if (!isReachable()) {
    patch({ popularLoading: false });
    return;
  }
  patch({ popularLoading: true });
  try {
    const { shelves } = await api.discoverPlaylists<{ id: string; title: string; subtitle: string | null; cards: PopularCard[]; order?: number }>();
    if (gen !== discoverGeneration()) return;
    const popular: DiscoverShelf[] = shelves.map((s, i) => ({
      id: `popular-${s.id}`,
      title: s.title,
      subtitle: s.subtitle,
      source: "popular",
      // the server moves a shelf for the account's taste ("Picked for your taste" up, the charts down)
      order: s.order ?? HEADLINE_ORDER[s.id] ?? ORDER_BASE + i,
      layout: "popular",
      cards: s.cards,
    }));
    patch({ popular, popularLoading: false });
  } catch (err) {
    if (gen !== discoverGeneration()) return;
    // keep what was shown before
    patch({ popularLoading: false });
    if (!isNetworkError(err)) console.warn("discover playlists:", (err as Error).message);
  }
}

// ---------------------------------------------------------------- the preview page

/** Every popular card the page holds, shelf pages included. */
function findCard(source: string, id: string): PopularCard | undefined {
  const state = current();
  const shelves = [...(state.popular ?? [])];
  for (const detail of state.stack) if (detail.kind === "shelf") shelves.push(detail.shelf);
  for (const shelf of shelves) {
    if (shelf.layout !== "popular") continue;
    const card = shelf.cards.find((c) => c.source === source && c.id === id);
    if (card) return card;
  }
  return undefined;
}

async function openPopular(card: PopularCard): Promise<void> {
  patch({ stack: [...current().stack, { kind: "popular", card, tracks: null, truncated: false, error: null }] });
  const same = (d: DiscoverDetail) => d.kind === "popular" && d.card.source === card.source && d.card.id === card.id;
  try {
    const answer = await api.discoverPlaylist<PopularDetailAnswer>(card.source, card.id);
    // the page's own card is fuller than the shelf's (title, cover and count from the playlist itself)
    patchTop(same, { card: { ...card, ...answer.playlist, coverUrl: answer.playlist.coverUrl ?? card.coverUrl }, tracks: answer.tracks, truncated: answer.truncated, error: null });
  } catch (err) {
    patchTop(same, { tracks: [], error: isNetworkError(err) ? "The server is out of reach." : (err as Error).message });
  }
}

/** The YouTube items of an open preview page, for the download actions that look items up by video id. */
export function popularItems(): YtItem[] {
  const out: YtItem[] = [];
  for (const detail of current().stack) if (detail.kind === "popular") out.push(...(detail.tracks ?? []));
  return out;
}

/** What the import button of a card is busy with (the key the store's `importBusy` carries). */
export function importKey(card: Pick<PopularCard, "source" | "id">): string {
  return `popular:${card.source}:${card.id}`;
}

async function importPopular(card: PopularCard): Promise<void> {
  const key = importKey(card);
  const id =
    card.source === "spotify"
      ? await startImport({ kind: "playlist", url: card.url, key })
      : await startImport({ kind: "youtube-playlist", id: card.id, key });
  if (id === null) return;
  // the Import view shows the job's progress (and what needs a look)
  stopPreview();
  patch({ stack: [] });
  setState({ view: "import" });
}

// ---------------------------------------------------------------- actions

/** Handle a `dsc-pl-*` click (discover.ts routes them here). */
export async function handlePopularAction(action: string, target: HTMLElement): Promise<void> {
  const data = target.dataset;
  switch (action) {
    case "dsc-pl-open": {
      const card = findCard(data.source ?? "", data.id ?? "");
      if (card) await openPopular(card);
      break;
    }
    case "dsc-pl-import": {
      const top = current().stack.at(-1);
      if (top?.kind === "popular") await importPopular(top.card);
      else if (!getState().reachable) toast("Importing needs the server", "error");
      break;
    }
  }
}
