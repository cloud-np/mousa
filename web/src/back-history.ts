/**
 * The history entries a phone's back button walks (mobile.ts, "the back button"), as plain
 * decisions: no DOM, no history object, so they can be tested away from a browser.
 *
 * Above the app's own entry (the floor) sit, bottom up:
 *
 * - the guard, while music plays on this device. Back on the floor's entry would close an
 *   installed app (Chrome finishes a WebAPK's window when its page has nothing to go back to),
 *   and the music with it; with the guard above it, that back is the page's to catch.
 * - one entry per open layer (a dialog, the queue, the Now Playing sheet).
 *
 * Each entry records how many layers it holds and whether the guard is below them, which is
 * how a popstate knows where it landed. Chrome skips, on the back button, a page that added
 * entries with no tap since the last back or forward (its "history manipulation
 * intervention", which then closes the app all the same). So the guard is never pushed again
 * after a back: a back it catches goes forward onto it again — a traversal, never a new entry.
 * And it never moves in under layers that are open: it waits until they close, then the
 * lowest layer's entry becomes the guard.
 */

/** One of our history entries, as its state records it. */
export interface BackEntry {
  /** Layers open on this entry. */
  layers: number;
  /** The guard is in the stack: this entry is it, or it is below this entry's layers. */
  guard: boolean;
}

/** The guard itself: no layers on it. */
export const GUARD: BackEntry = { layers: 0, guard: true };

export type HistoryMove =
  | { kind: "stay" }
  /** pushState these, in order */
  | { kind: "push"; entries: BackEntry[] }
  /** history.go(delta): back (negative) to an entry of ours */
  | { kind: "go"; delta: number }
  /** replaceState the current entry */
  | { kind: "relabel"; entry: BackEntry };

/** What history.state says (anything not ours reads as the floor). */
export function readEntry(state: unknown): BackEntry {
  const record = state && typeof state === "object" ? (state as { mousaLayers?: unknown; mousaGuard?: unknown }) : {};
  const depth = record.mousaLayers;
  return {
    layers: typeof depth === "number" && depth > 0 ? Math.floor(depth) : 0,
    guard: record.mousaGuard === true,
  };
}

/** `count` layer entries above `from` layers, all on the same side of the guard. */
function layerEntries(from: number, count: number, guard: boolean): BackEntry[] {
  return Array.from({ length: count }, (_, i) => ({ layers: from + i + 1, guard }));
}

/**
 * Bring history in line with what is open (`layers`) and whether the guard is wanted, from
 * the entry `have` that the page is on. Only for changes made in the page: a popstate first
 * goes through planPop.
 */
export function planSync(have: BackEntry, layers: number, guard: boolean): HistoryMove {
  if (layers > 0) {
    // on the floor's entry the guard goes in first, the layers on top of it (one tap: the
    // play and the sheet together)
    if (have.layers === 0 && !have.guard && guard) {
      return { kind: "push", entries: [GUARD, ...layerEntries(0, layers, true)] };
    }
    // under open layers the guard stays as it is: it can only go in or come out by taking
    // their entries off and pushing them again, with no tap behind the pushes
    if (layers > have.layers) return { kind: "push", entries: layerEntries(have.layers, layers - have.layers, have.guard) };
    if (layers < have.layers) return { kind: "go", delta: layers - have.layers };
    return { kind: "stay" };
  }
  if (guard) {
    if (have.guard) return have.layers > 0 ? { kind: "go", delta: -have.layers } : { kind: "stay" };
    if (have.layers === 0) return { kind: "push", entries: [GUARD] };
    // the music started under a layer: the lowest layer's entry becomes the guard
    return have.layers === 1 ? { kind: "relabel", entry: GUARD } : { kind: "go", delta: 1 - have.layers };
  }
  const depth = have.layers + (have.guard ? 1 : 0);
  return depth > 0 ? { kind: "go", delta: -depth } : { kind: "stay" };
}

/**
 * A back (or forward) press landed on `landed`, with `openBefore` layers open before it.
 * - "follow": close (or open) layers to match the entry — what back always did;
 * - "regain": the back closed the last layers, and the music had started under them (no
 *   guard yet): forward onto the entry just left, which becomes the guard;
 * - "catch": back at the root while the music plays: forward onto the guard again, and the
 *   page decides what the press means (rootBackStep).
 */
export function planPop(landed: BackEntry, openBefore: number, playing: boolean): "follow" | "regain" | "catch" {
  if (landed.layers > 0 || landed.guard || !playing) return "follow";
  return openBefore > 0 ? "regain" : "catch";
}

export type RootBackStep =
  | { kind: "close-dialog" }
  | { kind: "close-queue" }
  | { kind: "view"; view: string }
  | { kind: "hint" };

/**
 * What a caught back at the root does, Spotify's way: close what is open (wider screens keep
 * no entries for dialogs or the queue), else step out — a playlist or a Library page to the
 * Library tab (`parent`, the top bar's back arrow), any other tab to Discover — and on Discover, where
 * Spotify would leave the app, stay and say why (the page cannot send itself to the
 * background, and closing it would stop the music).
 */
export function rootBackStep(open: { dialog: boolean; queue: boolean; view: string; parent: string | null }): RootBackStep {
  if (open.dialog) return { kind: "close-dialog" };
  if (open.queue) return { kind: "close-queue" };
  if (open.parent) return { kind: "view", view: open.parent };
  if (open.view !== "discover") return { kind: "view", view: "discover" };
  return { kind: "hint" };
}
