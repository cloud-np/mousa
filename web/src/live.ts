/**
 * The live connection to /api/player/events.
 *
 * Exactly one EventSource and at most one pending reconnect at any time. The old code let
 * the retry timer and the "tab became visible" handler both call connect(), so a single
 * server restart could leave several streams open, each applying every update twice.
 *
 * The server sends `hello` (the current web client's build, on open), `state` (a full player
 * state, on open and on every change), `clock` (the position heartbeat without the queue),
 * `devices` (who has the player open) and `ping` (every 15 s, so silence means trouble). A
 * stream can die without an error event — a phone waking up, a proxy dropping an idle
 * connection, a NAT forgetting it — so a watchdog replaces one that has gone quiet. While
 * connectivity.ts says the server is out of reach no stream is held or retried; it opens again
 * when the server answers — and any frame that arrives is proof that it does.
 *
 * A phone or tablet that goes to the background while it is not playing lets its stream go
 * (handlers.idle): iOS suspends the page moments later anyway, and a stream the server still
 * believed open kept the device "in use" — play pressed on the laptop then went to a phone in
 * a pocket. It opens again when the app comes back (or starts playing in the background).
 */
import { playerEventsUrl, type ClockFrame, type DeviceInfo, type GiftEvent, type PlayerState } from "./api.ts";
import { isReachable, onReachabilityChange, probeNow, reportServerOk } from "./connectivity.ts";

export interface LiveHandlers {
  /** A full player state. */
  state(state: PlayerState): void;
  /** The position heartbeat: only valid against the state already held (see ClockFrame). */
  clock(frame: ClockFrame): void;
  /** The account's connected devices changed (one opened or closed the player). */
  devices?(devices: DeviceInfo[]): void;
  /** A stream opened after an earlier one was lost: frames may have been missed meanwhile. */
  reopened?(): void;
  /** Whether the stream may go while the page is hidden (a handheld that is not playing). */
  idle?(): boolean;
  /** The web client the server hands out now (its build), said on every open. */
  hello?(build: string): void;
  /** The account's friends or friend requests changed (a request came in, was accepted…). */
  friends?(): void;
  /** Something happened to a song gift involving me (one came in, mine was opened…). */
  gifts?(event: GiftEvent): void;
}

/** How often the watchdog looks, and how long a stream may stay silent (pings come every 15 s). */
const WATCHDOG_EVERY_MS = 10_000;
const SILENT_LIMIT_MS = 45_000;
/** Coming back to the foreground is a good moment to be stricter: timers were throttled meanwhile. */
const SILENT_LIMIT_VISIBLE_MS = 20_000;

let source: EventSource | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryDelay = 1000;
let handlers: LiveHandlers = { state: () => undefined, clock: () => undefined };
let started = false;
/** When the current stream last showed a sign of life (opened, or any event); 0 with none. */
let lastEventAt = 0;
/** A stream was lost since the last one opened, so the next open has to catch up. */
let lost = false;

export function startLive(next: LiveHandlers): void {
  handlers = next;
  if (started) return;
  started = true;
  connect();
  // resume the stream promptly when the tab wakes up or the network comes back
  const resume = () => {
    if (!source) connect();
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") {
      sleepIfIdle();
      return;
    }
    if (source && Date.now() - lastEventAt > SILENT_LIMIT_VISIBLE_MS) replace();
    else resume();
  });
  window.addEventListener("online", resume);
  window.addEventListener("pageshow", (event) => {
    if (!(event as PageTransitionEvent).persisted) return;
    // back from the bfcache: the old stream is dead and everything since was missed
    lost = true;
    reconnectLive();
  });
  onReachabilityChange((reachable) => {
    if (reachable) {
      retryDelay = 1000;
      resume();
    } else {
      lost = true;
      close();
    }
  });
  setInterval(() => {
    if (sleepIfIdle()) return;
    if (source && Date.now() - lastEventAt > SILENT_LIMIT_MS) replace();
  }, WATCHDOG_EVERY_MS);
}

/** Hidden and idle (handlers.idle): let the stream go. True when there is none now. */
function sleepIfIdle(): boolean {
  if (document.visibilityState === "visible" || !handlers.idle?.()) return false;
  if (source || retryTimer) {
    lost = true;
    close();
  }
  return true;
}

/** Open the stream if there is none (playback started while the page was hidden). */
export function wakeLive(): void {
  if (!started || source || !isReachable()) return;
  if (document.visibilityState !== "visible" && handlers.idle?.()) return;
  retryDelay = 1000;
  connect();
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

/** The stream went silent: treat it as lost (so the next open catches up) and open another. */
function replace(): void {
  console.info("[mousa] live stream went silent — reconnecting");
  lost = true;
  retryDelay = 1000;
  connect();
}

/** Close the stream and cancel any pending retry. */
function close(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  source?.close();
  source = null;
}

function connect(): void {
  close();
  // offline: nothing to connect to — the reachability listener opens the stream on regain;
  // hidden and idle: coming back to the foreground does
  if (!isReachable() || (document.visibilityState !== "visible" && handlers.idle?.())) {
    lost = true;
    return;
  }

  const stream = new EventSource(playerEventsUrl());
  source = stream;
  lastEventAt = Date.now(); // the attempt itself: a stream that never opens is replaced too
  const alive = () => {
    if (source !== stream) return;
    lastEventAt = Date.now();
    reportServerOk();
  };
  stream.addEventListener("state", (event) => {
    if (source !== stream) return; // a replaced stream's last frames
    alive();
    let state: PlayerState;
    try {
      state = JSON.parse((event as MessageEvent).data) as PlayerState;
    } catch {
      return; // ignore malformed frame
    }
    handlers.state(state);
  });
  stream.addEventListener("clock", (event) => {
    if (source !== stream) return;
    alive();
    let frame: ClockFrame;
    try {
      frame = JSON.parse((event as MessageEvent).data) as ClockFrame;
    } catch {
      return;
    }
    handlers.clock(frame);
  });
  stream.addEventListener("devices", (event) => {
    if (source !== stream) return;
    alive();
    try {
      const devices = JSON.parse((event as MessageEvent).data) as DeviceInfo[];
      if (Array.isArray(devices)) handlers.devices?.(devices);
    } catch {
      /* ignore malformed frame */
    }
  });
  stream.addEventListener("hello", (event) => {
    if (source !== stream) return;
    alive();
    try {
      const build = (JSON.parse((event as MessageEvent).data) as { build?: unknown }).build;
      if (typeof build === "string") handlers.hello?.(build);
    } catch {
      /* ignore malformed frame */
    }
  });
  stream.addEventListener("friends", () => {
    if (source !== stream) return;
    alive();
    handlers.friends?.();
  });
  stream.addEventListener("gifts", (event) => {
    if (source !== stream) return;
    alive();
    try {
      const gift = JSON.parse((event as MessageEvent).data) as GiftEvent;
      if (gift && typeof gift.type === "string" && typeof gift.giftId === "number") handlers.gifts?.(gift);
    } catch {
      /* ignore malformed frame */
    }
  });
  stream.addEventListener("ping", alive);
  stream.addEventListener("open", () => {
    if (source !== stream) return;
    alive();
    retryDelay = 1000;
    if (lost) {
      lost = false;
      handlers.reopened?.();
    }
  });
  stream.addEventListener("error", () => {
    if (source !== stream) return;
    // EventSource would reconnect on its own, but not with a new token or after a 401,
    // and not with backoff — so it is closed and this one scheduler takes over
    stream.close();
    source = null;
    lost = true;
    // Is it the stream or the server? If the server is gone, connectivity.ts flips to
    // offline and the reachability listener reopens the stream once it answers again.
    void probeNow().then((reachable) => {
      if (reachable && !source) scheduleReconnect();
    });
  });
}

function scheduleReconnect(): void {
  if (retryTimer) return;
  const delay = retryDelay;
  retryDelay = Math.min(retryDelay * 2, 15_000);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (isReachable()) connect();
  }, delay);
}
