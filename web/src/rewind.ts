/**
 * The Rewind page's data and actions (rewind-view.ts draws it): this account's listening over
 * a period — GET /api/rewind — Spotify Wrapped style. Only the account's own plays; nothing is
 * shared with friends (yet).
 *
 * Each period is loaded once and kept while the page is open; switching back to one already
 * seen is instant, and a period older than a few minutes is read again.
 */
import { onAccountChange } from "./account.ts";
import { api, isNetworkError, type RewindRange, type Track } from "./api.ts";
import { isReachable } from "./connectivity.ts";
import { getState, setState, toast } from "./store.ts";

interface RewindDeps {
  /** Play `tracks` as a queue, from `startId` (null: the first). */
  playTracks: (tracks: Track[], startId: number | null, context: string) => Promise<void>;
}

let deps: RewindDeps | null = null;
const loadedAt = new Map<RewindRange, number>();
const FRESH_MS = 5 * 60_000;
/** Bumped by an account switch: a late answer for the account being left is dropped. */
let generation = 0;

function patch(change: Partial<ReturnType<typeof getState>["rewind"]>): void {
  setState({ rewind: { ...getState().rewind, ...change } });
}

/** Load a period (the one shown, unless another is given); quiet when it is fresh. */
export async function loadRewind(range: RewindRange = getState().rewind.range, force = false): Promise<void> {
  const held = getState().rewind.data[range];
  if (!force && held && Date.now() - (loadedAt.get(range) ?? 0) < FRESH_MS) return;
  if (!isReachable()) {
    if (!held) patch({ error: "Rewind is worked out on the server — it will be here when you're back online." });
    return;
  }
  const gen = generation;
  patch({ loading: true, error: null });
  try {
    const data = await api.rewind(range);
    if (gen !== generation) return;
    loadedAt.set(range, Date.now());
    patch({ data: { ...getState().rewind.data, [range]: data }, loading: false });
  } catch (err) {
    if (gen !== generation) return;
    patch({ loading: false, error: isNetworkError(err) ? "The server is out of reach." : (err as Error).message });
  }
}

/** Handle an `rw-*` click. main.ts routes every one of them here. */
export async function handleRewindAction(action: string, target: HTMLElement): Promise<void> {
  const state = getState().rewind;
  switch (action) {
    case "rw-range": {
      const range = (target.dataset.range ?? "4w") as RewindRange;
      patch({ range });
      await loadRewind(range);
      break;
    }
    case "rw-play": {
      // the period's top songs as a queue, from the one tapped (or the top)
      const top = state.data[state.range]?.topTracks.map((t) => t.track).filter((t) => !t.missing) ?? [];
      if (top.length === 0) return;
      const id = Number(target.dataset.id);
      await deps?.playTracks(top, Number.isFinite(id) && id > 0 ? id : null, `rewind:${state.range}`);
      break;
    }
    case "rw-refresh":
      await loadRewind(state.range, true);
      break;
    default:
      toast(`Unknown action ${action}`, "error");
  }
}

export function initRewind(lent: RewindDeps): void {
  deps = lent;
  // another account: none of the last one's listening may stay
  onAccountChange(() => {
    generation++;
    loadedAt.clear();
    setState({ rewind: { range: getState().rewind.range, data: {}, loading: false, error: null } });
    // (on the way in — nobody signed in yet — main.ts asks once the app itself starts)
    if (document.body.dataset.auth !== "app") return;
    if (getState().view === "rewind") void loadRewind();
    // Discover's Rewind card is the last four weeks
    else if (getState().view === "discover") void loadRewind("4w");
  });
}
