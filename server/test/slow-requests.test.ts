/**
 * A request the server does not answer (web/src/api.ts fetchWithTimeout).
 *
 * With no connection, requests to the server's tailnet address hang instead of failing. The
 * client used to wait out the whole timeout (12 s) before even probing the server, so for
 * 16 s every press that needed the server did nothing — Play on a playlist that was not open
 * never played at all. A slow request now has the server probed after SLOW_REQUEST_MS, and
 * gives up as soon as the probe finds it out of reach; a probe that is answered leaves it be.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";

// ---------------------------------------------------------------- a browser, as far as api.ts needs one

const storage = new Map<string, string>();
const globals = globalThis as { localStorage?: Storage };
const realLocalStorage = globals.localStorage;
globals.localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, String(value)),
  removeItem: (key: string) => void storage.delete(key),
  clear: () => storage.clear(),
  key: (index: number) => [...storage.keys()][index] ?? null,
  get length() {
    return storage.size;
  },
} as Storage;

const realFetch = globalThis.fetch;
/** How /api/health answers: hang (no connection), the proxy's 502 page, or fine. */
let health: "hang" | "502" | "ok" = "ok";
/** How long the request under test takes to be answered (ms); null: never. */
let answerAfter: number | null = null;

function hang(signal: AbortSignal | null | undefined): Promise<never> {
  return new Promise((_, reject) => {
    signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
  });
}

async function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input), "http://mousa.test");
  if (url.pathname === "/api/health") {
    if (health === "hang") return hang(init.signal);
    if (health === "502") return new Response("<html>502 Bad Gateway</html>", { status: 502, headers: { "Content-Type": "text/html" } });
    return Response.json({ ok: true });
  }
  if (answerAfter === null) return hang(init.signal);
  await Bun.sleep(answerAfter);
  return Response.json({ answered: true });
}

globalThis.fetch = fakeFetch as typeof fetch;
const { fetchWithTimeout, isNetworkError, SLOW_REQUEST_MS } = await import("../../web/src/api.ts");
const connectivity = await import("../../web/src/connectivity.ts");

afterEach(() => {
  // the next test starts with the server reachable, as a running app usually is
  connectivity.reportServerOk();
});

afterAll(() => {
  globalThis.fetch = realFetch;
  globals.localStorage = realLocalStorage;
});

describe("a request the server does not answer", () => {
  test("gives up once the probe started for it finds the server out of reach, long before its timeout", async () => {
    health = "502";
    answerAfter = null;
    expect(connectivity.isReachable()).toBe(true);
    const started = Date.now();
    const error = await fetchWithTimeout("/api/playlists/1", {}, 12_000).then(
      () => null,
      (err: unknown) => err,
    );
    const took = Date.now() - started;
    expect(isNetworkError(error)).toBe(true);
    expect(connectivity.isReachable()).toBe(false);
    expect(took).toBeGreaterThanOrEqual(SLOW_REQUEST_MS - 50);
    expect(took).toBeLessThan(SLOW_REQUEST_MS + 1500);
  });

  test("a slow answer is still taken when the probe finds the server there", async () => {
    health = "ok";
    answerAfter = SLOW_REQUEST_MS + 400;
    const res = await fetchWithTimeout("/api/playlists/1", {}, 12_000);
    expect(await res.json()).toEqual({ answered: true });
    expect(connectivity.isReachable()).toBe(true);
  });

  test("an unreachable server found by another request releases a slow one waiting too", async () => {
    health = "hang";
    answerAfter = null;
    const waiting = fetchWithTimeout("/api/me", {}, 12_000).then(
      () => null,
      (err: unknown) => err,
    );
    await Bun.sleep(SLOW_REQUEST_MS + 200);
    // the proxy says the server is down (any request's 502), well before the probe would time out
    connectivity.reportServerDown();
    const error = await waiting;
    expect(isNetworkError(error)).toBe(true);
  });

  test("a request just sent is not dropped when the server goes out of reach: its answer may be on the way", async () => {
    health = "ok";
    answerAfter = 600;
    const answered = fetchWithTimeout("/api/player/next", { method: "POST" }, 12_000);
    await Bun.sleep(100);
    // the browser says offline (connectivity.ts believes it at once)
    connectivity.reportServerDown();
    const res = await answered;
    expect(await res.json()).toEqual({ answered: true });
  });

  test("a request without a timeout (a long download) is left alone", async () => {
    health = "502";
    answerAfter = SLOW_REQUEST_MS + 400;
    const res = await fetchWithTimeout("/api/tracks/1/stream", {}, 0);
    expect(await res.json()).toEqual({ answered: true });
  });
});
