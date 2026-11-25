/**
 * Home, the page the app opens on: what this account plays, then what is picked for its taste,
 * then what is popular with everyone.
 *
 * - **Yours**: *Jump back in* (quick tiles of the recent plays), the Rewind card, *Recently
 *   added*, top artists, playlists, shared playlists, forgotten favourites — all this account's
 *   own, never another account's songs.
 * - **Made for you**: genre shelves ("Metal for you"), radios from recent plays and the popular
 *   playlists that fit the account's genres (genres.ts on the server).
 * - **For everyone**: the charts and YouTube Music's own feed — the same for every account, and
 *   after the rest, so a metal listener does not open the app on the pop charts.
 *
 * The shelves are Discover's (discover.ts loads them once for both pages). Each part of the page
 * is written on its own and only when it changed: a new song changes *Jump back in*, not the
 * whole page, so the covers below do not reload and nothing jumps.
 */
import { currentAccount } from "./account.ts";
import { coverUrl, type Track } from "./api.ts";
import type { DiscoverShelf } from "./discover.ts";
import { shelfSection, skeletonShelf } from "./discover-view.ts";
import { popularRoot } from "./discover-playlists-view.ts";
import { rewindTeaser } from "./rewind-view.ts";
import type { AppState } from "./store.ts";
import { esc, icon, setHtml } from "./ui.ts";

export function greeting(): string {
  const hour = new Date().getHours();
  if (hour < 5) return "Good night";
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}

type Group = "yours" | "for-you" | "everyone";

/** Which part of Home a Discover shelf belongs to; null: Discover only. */
function groupOf(shelf: DiscoverShelf): Group | null {
  const id = shelf.id;
  // drawn as the quick tiles at the top instead
  if (id === "jump-back-in") return null;
  if (["recently-added", "top-artists", "your-playlists", "from-your-friends", "forgotten-favourites"].includes(id)) return "yours";
  if (id.startsWith("genre-") || id.startsWith("radio-") || id === "popular-for-your-taste") return "for-you";
  if (["popular-spotify-charts", "popular-yt-trending", "yt-home-0", "yt-home-1", "yt-new-releases"].includes(id)) return "everyone";
  return null;
}

const GROUP_TITLES: Record<Group, string> = {
  yours: "",
  "for-you": "Made for you",
  everyone: "For everyone",
};

const GROUP_SUBTITLES: Record<Group, string> = {
  yours: "",
  "for-you": "Picked from what you listen to",
  everyone: "Popular right now, the same for everybody",
};

function quickTile(track: Track): string {
  const url = coverUrl(track);
  const art = url
    ? `<img class="home-quick-art" src="${esc(url)}" alt="" loading="lazy" decoding="async" onerror="this.classList.add('art-broken');this.removeAttribute('src')">`
    : `<div class="home-quick-art art-fallback">${esc(track.title.slice(0, 1).toUpperCase())}</div>`;
  // the recent plays as a queue from this one (discover.ts finds the shelf; without it, the song alone)
  return `
    <button class="home-quick${track.missing ? " missing" : ""}" data-action="dsc-play" data-shelf="jump-back-in" data-id="${track.id}" title="Play ${esc(track.title)}">
      ${art}
      <span class="home-quick-text"><span class="home-quick-title">${esc(track.title)}</span><span class="small muted">${esc(track.artist || "Unknown artist")}</span></span>
    </button>`;
}

function head(state: AppState): string {
  const name = currentAccount()?.isAnonymous ? "" : (currentAccount()?.name ?? "").split(" ")[0];
  const taste = state.taste;
  const genres = taste?.genres.slice(0, 4) ?? [];
  const sound = genres.length
    ? `<div class="home-taste" aria-label="Your sound">
         <span class="small muted">Your sound</span>
         ${genres.map((g) => `<span class="pill">${esc(g.label)}</span>`).join("")}
       </div>`
    : state.recent.length > 0
      ? `<div class="home-taste"><span class="small muted">Learning your taste from what you play…</span></div>`
      : "";
  return `
    <header class="view-head home-head">
      <div>
        <h1>${esc(greeting())}${name ? `, ${esc(name)}` : ""}</h1>
        <p class="muted">${state.health?.version ? `mousa v${esc(state.health.version)} · ` : ""}${state.home.total} track${state.home.total === 1 ? "" : "s"} in your library</p>
        ${sound}
      </div>
      <div class="head-actions">
        <button class="btn" data-action="scan">${icon("refresh")}<span>Rescan folder</span></button>
        <button class="btn primary" data-action="play-all" data-source="library">${icon("play")}<span>Play all</span></button>
      </div>
    </header>`;
}

function quick(state: AppState): string {
  const recent = state.recent.filter((t) => !t.missing).slice(0, 8);
  if (recent.length === 0) return "";
  return `
    <section class="home-quick-grid" aria-label="Jump back in">
      ${recent.map(quickTile).join("")}
    </section>`;
}

function emptyLibrary(state: AppState): string {
  if (state.home.total > 0 || state.recent.length > 0) return "";
  return `
    <div class="empty home-empty">
      <h2>Your library is empty</h2>
      <p class="muted">Search YouTube Music and download something, import a Spotify playlist, or start from a popular one below.</p>
      <div class="row gap">
        <button class="btn primary" data-action="set-view" data-view="search">${icon("search")}<span>Search YouTube Music</span></button>
        <button class="btn" data-action="set-view" data-view="import">${icon("import")}<span>Import from Spotify</span></button>
      </div>
    </div>`;
}

interface Slot {
  key: string;
  html: string;
}

function groupHead(group: Group): string {
  return `<div class="home-group-head"><h2 class="home-group-title">${esc(GROUP_TITLES[group])}</h2><p class="small muted">${esc(GROUP_SUBTITLES[group])}</p></div>`;
}

/** Home's shelves in their order, each in a slot of its own. */
function slots(state: AppState): Slot[] {
  const d = state.discover;
  // offline, YouTube and the popular playlists could neither be opened nor downloaded
  const youtube = state.reachable ? (d.youtube ?? []) : [];
  const popular = popularRoot({ ...state, discover: { ...d, filter: "all" } }).shelves;
  const all = [...(d.library ?? []), ...youtube, ...popular];
  const byGroup: Record<Group, DiscoverShelf[]> = { yours: [], "for-you": [], everyone: [] };
  for (const shelf of all) {
    const group = groupOf(shelf);
    if (group) byGroup[group].push(shelf);
  }
  for (const list of Object.values(byGroup)) list.sort((a, b) => a.order - b.order);

  const out: Slot[] = [];
  const loadingLibrary = d.library === null;
  const loadingYoutube = state.reachable && (d.youtubeLoading || d.popularLoading) && youtube.length + popular.length === 0;
  if (loadingLibrary) out.push({ key: "skeleton-yours", html: skeletonShelf() });
  for (const shelf of byGroup.yours) out.push({ key: shelf.id, html: shelfSection(shelf, state) });
  for (const group of ["for-you", "everyone"] as const) {
    if (byGroup[group].length === 0) continue;
    out.push({ key: `head-${group}`, html: groupHead(group) });
    for (const shelf of byGroup[group]) out.push({ key: shelf.id, html: shelfSection(shelf, state) });
  }
  if (loadingYoutube) out.push({ key: "skeleton-more", html: skeletonShelf() + skeletonShelf() });
  return out;
}

const SKELETON = `
  <div class="home-page">
    <div data-part="head"></div>
    <div data-part="empty"></div>
    <div data-part="quick"></div>
    <div data-part="rewind"></div>
    <div data-part="shelves" class="home-shelves"></div>
  </div>`;

/**
 * Draw Home into the view, part by part. Returns whether anything was rewritten. The page
 * frame is written once; after that only a part whose markup changed is touched.
 */
export function renderHomeInto(container: HTMLElement, state: AppState): boolean {
  let changed = false;
  if (!container.querySelector(":scope > .home-page")) changed = setHtml(container, SKELETON) || changed;
  const part = (name: string) => container.querySelector<HTMLElement>(`[data-part="${name}"]`);
  changed = setHtml(part("head"), head(state)) || changed;
  changed = setHtml(part("empty"), emptyLibrary(state)) || changed;
  changed = setHtml(part("quick"), quick(state)) || changed;
  changed = setHtml(part("rewind"), rewindTeaser(state)) || changed;

  const list = part("shelves");
  if (!list) return changed;
  const wanted = slots(state);
  const keys = wanted.map((s) => s.key).join("\n");
  if (list.dataset.keys !== keys) {
    // the set of shelves changed (one arrived, one went): new slots, keeping the ones that stay
    const kept = new Map<string, HTMLElement>();
    list.querySelectorAll<HTMLElement>(":scope > [data-slot]").forEach((el) => kept.set(el.dataset.slot as string, el));
    const next = wanted.map((slot) => {
      const el = kept.get(slot.key) ?? document.createElement("div");
      el.dataset.slot = slot.key;
      return el;
    });
    list.replaceChildren(...next);
    list.dataset.keys = keys;
    changed = true;
  }
  wanted.forEach((slot, i) => {
    changed = setHtml(list.children[i] ?? null, slot.html) || changed;
  });
  return changed;
}
