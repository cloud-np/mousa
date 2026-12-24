/**
 * Which tab makes the sound. Two tabs of one browser are one device to the server (they share
 * the id in localStorage), so "this device plays" is true in both, and both used to play — the
 * same song twice, a moment apart. A Web Lock settles it: the tab that holds it plays, the
 * others are remote controls of it.
 *
 *  - The first tab open holds it.
 *  - Pressing play (next, a song, …) in another tab takes it over, inside the press. It is
 *    taken, not asked for: a tab in the background may be suspended and would never answer.
 *  - The tab that holds it closes: the longest waiting one gets it, and the music is paused
 *    there (audio.ts) — closing the tab that plays means silence, not a song from another tab.
 *
 * Without Web Locks (an old browser, or plain http, where they do not exist) every tab counts
 * as the one that plays, as before.
 */
const LOCK = "mousa-audio";
/** Handed the lock this soon after the page loaded, it was held by this very tab before a reload. */
const RELOAD_MS = 3_000;

/**
 * - `first`: this tab plays from here on, and nothing did before it (the page just opened).
 * - `inherited`: the tab that played is gone and this one takes its place.
 * - `lost`: another tab took over.
 */
export type TabAudioChange = "first" | "inherited" | "lost";

const locks = typeof navigator !== "undefined" && typeof window !== "undefined" && window.isSecureContext ? (navigator.locks ?? null) : null;
const loadedAt = Date.now();
const listeners = new Set<(change: TabAudioChange) => void>();
let mine = locks === null;
let waiting: AbortController | null = null;

export function isAudioTab(): boolean {
  return mine;
}

export function onTabAudio(listener: (change: TabAudioChange) => void): void {
  listeners.add(listener);
}

function tell(change: TabAudioChange): void {
  for (const listener of listeners) listener(change);
}

/** Runs for as long as the lock is this tab's: until the page goes, or another tab takes it. */
const hold = () => new Promise<never>(() => undefined);

function lost(): void {
  if (!mine) return;
  mine = false;
  tell("lost");
  waitInLine();
}

function waitInLine(): void {
  if (!locks || waiting || mine) return;
  const controller = new AbortController();
  waiting = controller;
  let granted = false;
  locks
    .request(LOCK, { signal: controller.signal }, () => {
      granted = true;
      waiting = null;
      mine = true;
      tell(Date.now() - loadedAt < RELOAD_MS ? "first" : "inherited");
      return hold();
    })
    // rejected: given up (takeAudio), or taken by another tab while it was ours
    .catch(() => {
      if (granted) lost();
    });
}

/** Make the sound here from now on. Call it inside the press that asks for music. */
export function takeAudio(): void {
  if (!locks || mine) return;
  mine = true;
  waiting?.abort();
  waiting = null;
  locks.request(LOCK, { steal: true }, hold).catch(lost);
}

if (locks) waitInLine();
