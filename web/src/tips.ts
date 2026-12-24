/**
 * The first-run tour (@cloud-np/tour): four cards on finding music, bringing playlists along,
 * the player and downloads. It starts by itself once, for an account with nothing in it yet;
 * "Show tips again" in the account dialog starts it any time. The library remembers in
 * localStorage that it was finished or skipped.
 */
import { createTour, defaultTourLabels } from "@cloud-np/tour/tour";
import { closeModal } from "./ui.ts";
import { getState, setState } from "./store.ts";

/** The first of these that is on screen: the sidebar's on wide screens, the tab bar's on a phone. */
function visible(...selectors: string[]): Element | null {
  for (const selector of selectors) {
    const el = document.querySelector(selector);
    if (el && el.getClientRects().length > 0) return el;
  }
  return null;
}

/** A phone opens a song's menu with a long press; everything else with a right-click. */
const touch = window.matchMedia("(hover: none)").matches;

const tour = createTour({
  id: "mousa-welcome",
  labels: { ...defaultTourLabels, skip: "Skip" },
  steps: [
    {
      id: "search",
      title: "Find anything",
      body: "Search your library and YouTube Music in one place. Listen to a song first, then download it to keep it.",
      target: "#search-input",
      placement: "bottom",
      before: () => {
        closeModal();
        setState({ view: "discover", searchQuery: "", searchResults: [], searchLibrary: [], searchSuggestions: [] });
      },
    },
    {
      id: "library",
      title: "Bring your playlists",
      body: touch
        ? "Your songs and playlists live here. Import takes whole playlists from Spotify, a link, or a list you paste."
        : "Import takes whole playlists from Spotify, a link, or a list you paste. Your songs are in the Library.",
      target: () => visible('#nav [data-view="import"]', '#tabbar [data-view="playlists"]', '#nav [data-view="library"]'),
    },
    {
      id: "player",
      title: "One player, every device",
      body: "Start on one device and move the music to another from the devices button. The ⋯ of the playing song has a sleep timer.",
      target: "#playerbar",
      placement: "top",
    },
    {
      id: "offline",
      title: "Take it offline",
      body: touch
        ? "Press and hold a song, or open a playlist, and pick Download. It then plays without a connection."
        : "Right-click a song, or open a playlist, and pick Download. It then plays without a connection.",
    },
  ],
});

/** The tour is up: the player's keyboard shortcuts are off meanwhile (arrows turn its pages). */
export function tipsOpen(): boolean {
  return tour.active;
}

export function closeTips(): void {
  // like Escape and "Skip": it does not come back by itself
  document.querySelector<HTMLButtonElement>(".tour-skip:not([hidden])")?.click();
  tour.stop();
}

export function showTips(): void {
  closeModal();
  void tour.start();
}

/** Once, for someone new: nothing played yet and no playlists. */
export function offerTips(): void {
  const state = getState();
  if (tour.completed() || tour.active || !state.reachable) return;
  if (state.recent.length > 0 || state.playlists.length > 0 || state.view !== "discover") return;
  if (document.querySelector("#modal.open")) return;
  void tour.start();
}
