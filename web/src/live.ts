/**
 * The live connection to /api/player/events.
 *
 * Exactly one EventSource and at most one pending reconnect at any time. The old code let
 * the retry timer and the "tab became visible" handler both call connect(), so a single
 * server restart could leave several streams open, each applying every update twice.
 */
import { playerEventsUrl, type PlayerState } from "./api.ts";

let source: EventSource | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryDelay = 1000;
let onState: (state: PlayerState) => void = () => undefined;
let started = false;

export function startLive(handler: (state: PlayerState) => void): void {
  onState = handler;
  if (started) return;
  started = true;
  connect();
  // resume the stream promptly when the tab wakes up or the network comes back
  const resume = () => {
    if (!source) connect();
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") resume();
  });
  window.addEventListener("online", resume);
  window.addEventListener("pageshow", (event) => {
    if ((event as PageTransitionEvent).persisted) reconnectLive();
  });
}

/**
 * Drop the stream and open a fresh one now. The server binds a stream to the account it
 * was opened with, so after signing in or out the old one would keep delivering the
 * previous account's player.
 */
export function reconnectLive(): void {
  retryDelay = 1000;
  connect();
}

function connect(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  source?.close();

  const stream = new EventSource(playerEventsUrl());
  source = stream;
  stream.addEventListener("state", (event) => {
    if (source !== stream) return; // a replaced stream's last frames
    let state: PlayerState;
    try {
      state = JSON.parse((event as MessageEvent).data) as PlayerState;
    } catch {
      return; // ignore malformed frame
    }
    onState(state);
  });
  stream.addEventListener("open", () => {
    if (source === stream) retryDelay = 1000;
  });
  stream.addEventListener("error", () => {
    if (source !== stream) return;
    // EventSource would reconnect on its own, but not with a new token or after a 401,
    // and not with backoff — so it is closed and this one scheduler takes over
    stream.close();
    source = null;
    scheduleReconnect();
  });
}

function scheduleReconnect(): void {
  if (retryTimer) return;
  const delay = retryDelay;
  retryDelay = Math.min(retryDelay * 2, 15_000);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    connect();
  }, delay);
}
