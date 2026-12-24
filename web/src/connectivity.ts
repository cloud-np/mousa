/**
 * Is the mousa server reachable right now?
 *
 * One flag for the whole client. `navigator.onLine` is not enough: with Tailscale off the
 * phone is "online" but music.cloud-np.eu (a tailnet address) cannot be reached, and with the
 * container restarting nginx answers 502. So the flag follows what actually happens to our
 * requests: api.ts reports every network failure, timeout and 502–504 here, and every other
 * HTTP answer as a success. While unreachable, /api/health is probed with backoff (and at
 * once when the browser says it is back online or the app comes to the foreground).
 *
 * One failed request is not proof, though: iOS fails whatever was in flight when the app went
 * to the background ("Load failed"), and a phone's link drops the odd answer. Taking that for
 * "offline" sent the device into local mode, where a remote control's play button started
 * the music on the phone as well as on the device that plays. So a failure is checked with a
 * probe first, and only a failed probe (or the browser saying it is offline, or the proxy
 * saying the server is down) makes the server unreachable.
 *
 * Slow is not offline either. A phone's link is one queue: with a song coming in, a tiny
 * question waits behind megabytes and its answer takes longer than any sensible timeout. So
 * whatever arrives from the server (noteHeard: a chunk of a song, of an answer) counts as the
 * probe's answer, and a link that was busy just now gets longer to answer than a silent one.
 */

type Listener = (reachable: boolean) => void;

const PROBE_TIMEOUT_MS = 4000;
/** …and when something came from the server this recently, its link is slow rather than gone: longer. */
const HEARD_LATELY_MS = 10_000;
const BUSY_PROBE_TIMEOUT_MS = 12_000;
const PROBE_MIN_MS = 5000;
const PROBE_MAX_MS = 60_000;

let reachable = typeof navigator === "undefined" ? true : navigator.onLine !== false;
let started = false;
let probeTimer: ReturnType<typeof setTimeout> | null = null;
let probeDelay = PROBE_MIN_MS;
let probing: Promise<boolean> | null = null;
/** What made the flag what it is (for the playback log: "probe timed out" reads very differently from "offline"). */
let reason = "start";
const listeners = new Set<Listener>();
/** When (performance.now()) anything last arrived from the server. */
let heardAt = Number.NEGATIVE_INFINITY;

/** Something arrived from the server: bytes of a song, of an answer. The probe under way needs no other proof. */
export function noteHeard(): void {
  heardAt = performance.now();
}

export function isReachable(): boolean {
  return reachable;
}

/** Why the server is taken for (un)reachable: what last changed the flag. */
export function reachabilityReason(): string {
  return reason;
}

/** Told on every flip (not on every request). Returns an unsubscribe function. */
export function onReachabilityChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function set(next: boolean, why: string): void {
  if (next === reachable) return;
  reachable = next;
  reason = why;
  console.info(`[mousa] server ${next ? "reachable again" : "unreachable — offline mode"}`);
  if (next) {
    probeDelay = PROBE_MIN_MS;
    if (probeTimer) clearTimeout(probeTimer);
    probeTimer = null;
  } else {
    scheduleProbe();
  }
  for (const listener of [...listeners]) {
    try {
      listener(next);
    } catch (err) {
      console.error("[mousa] connectivity listener failed:", err);
    }
  }
}

/**
 * A request could not reach the server (network error, timeout), or its answer was lost on the
 * way back — the two look the same. The browser saying it is offline is believed at once;
 * otherwise /api/health decides (probeNow).
 */
export function reportNetworkFailure(): void {
  if (!reachable) return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    set(false, "a request failed with the browser offline");
    return;
  }
  void probeNow();
}

/** The proxy answered 502–504: the server itself is down, no doubt about it. */
export function reportServerDown(): void {
  set(false, "the proxy answered 502-504");
}

/** The server answered (any status other than 502–504, including 4xx). */
export function reportServerOk(): void {
  noteHeard();
  set(true, "a request was answered");
}

function scheduleProbe(): void {
  if (!started || reachable || probeTimer) return;
  probeTimer = setTimeout(() => {
    probeTimer = null;
    void probeNow().then((ok) => {
      if (!ok) {
        probeDelay = Math.min(probeDelay * 2, PROBE_MAX_MS);
        scheduleProbe();
      }
    });
  }, probeDelay);
}

/**
 * Ask /api/health (public, tiny) whether the server answers. Concurrent calls share one
 * request. Resolves to the new reachability; never throws.
 */
export function probeNow(): Promise<boolean> {
  if (probing) return probing;
  probing = (async () => {
    const controller = new AbortController();
    const from = performance.now();
    const limit = from - heardAt <= HEARD_LATELY_MS ? BUSY_PROBE_TIMEOUT_MS : PROBE_TIMEOUT_MS;
    let timedOut = false;
    const giveUp = (): void => {
      timedOut = true;
      controller.abort();
    };
    let timer = setTimeout(() => {
      if (heardAt > from || limit <= PROBE_TIMEOUT_MS) giveUp();
      else timer = setTimeout(giveUp, limit - PROBE_TIMEOUT_MS);
    }, PROBE_TIMEOUT_MS);
    try {
      const res = await fetch("/api/health", { cache: "no-store", signal: controller.signal });
      // a proxy's 502–504 (HTML) means the container is down; mousa itself answers JSON
      const ok = !(res.status >= 502 && res.status <= 504 && !(res.headers.get("Content-Type") ?? "").includes("application/json"));
      set(ok, ok ? "the health probe was answered" : `the health probe got HTTP ${res.status} from the proxy`);
      return ok;
    } catch (err) {
      if (timedOut && heardAt > from) {
        set(true, "the server is slow to answer, but sending");
        return true;
      }
      set(false, timedOut ? `the health probe timed out (${limit} ms)` : `the health probe failed (${(err as Error).message || "network"})`);
      return false;
    } finally {
      clearTimeout(timer);
      probing = null;
    }
  })();
  return probing;
}

/** Wire the browser's own hints (online/offline, foregrounding). Idempotent. */
export function startConnectivity(): void {
  if (started) return;
  started = true;
  window.addEventListener("offline", () => set(false, "the browser said offline"));
  // The browser is online a moment before the tailnet is: if this probe comes too early, the next
  // one must not be the minute away that a long time offline has backed off to.
  const lookAgain = () => {
    probeDelay = PROBE_MIN_MS;
    if (probeTimer) clearTimeout(probeTimer);
    probeTimer = null;
    void probeNow().then(scheduleProbe);
  };
  window.addEventListener("online", lookAgain);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && !reachable) lookAgain();
  });
  if (!reachable) scheduleProbe();
}
