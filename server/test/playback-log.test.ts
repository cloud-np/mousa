/**
 * The playback log: what the audio engine decided on a device, and why (web/src/playback-log.ts),
 * printed in the server's log once the device can send it (POST /api/client-log). It is how a
 * stop on a phone nobody was looking at gets explained (docs/PLAYBACK.md).
 *
 *   bun test server/test/playback-log.test.ts
 */
import { afterAll, describe, expect, test } from "bun:test";

/** localStorage for the web modules (the device's id, the log itself). */
const globals = globalThis as { localStorage?: Storage };
const realLocalStorage = globals.localStorage;
const stored = new Map<string, string>();
globals.localStorage = {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => void stored.set(key, String(value)),
  removeItem: (key: string) => void stored.delete(key),
  clear: () => stored.clear(),
  key: () => null,
  length: 0,
} as Storage;

const { formatEntry, logPlayback, playbackLogText } = await import("../../web/src/playback-log.ts");
const { clientLogLines, CLIENT_LOG_MAX_ENTRIES, handleApi } = await import("../src/api.ts");
// the route resolves who is calling, which needs the account tables
await (await import("../src/auth.ts")).ensureAuthTables();

afterAll(() => {
  globals.localStorage = realLocalStorage;
});

describe("on the device", () => {
  test("a line is the event, its details as key=value, and the circumstances", () => {
    expect(formatEntry("advance", { from: 1, to: 2, source: "prefetch" }, { hidden: false, offlineWhy: null })).toBe(
      "advance from=1 to=2 source=prefetch",
    );
    // screen off, and the server taken for out of reach: both said, with why
    expect(formatEntry("stop", { from: 1, why: "the next song (2) has no source here" }, { hidden: true, offlineWhy: "the health probe timed out (4000 ms)" })).toBe(
      'stop from=1 why="the next song (2) has no source here" [hidden] [offline: the health probe timed out (4000 ms)]',
    );
    expect(formatEntry("playing", { track: null, afterMs: 12.3456 }, { hidden: false, offlineWhy: null })).toBe("playing track=- afterMs=12.35");
  });

  test("entries are kept on the device, oldest first", () => {
    logPlayback("ended", { track: 7 });
    logPlayback("advance", { from: 7, to: 8, source: "stream" });
    const lines = playbackLogText().split("\n");
    expect(lines.at(-2)).toMatch(/^\d{4}-\d\d-\d\dT\S+ ended track=7/);
    expect(lines.at(-1)).toMatch(/advance from=7 to=8 source=stream$/);
  });

  test("…and saved a moment later, not in the task that logged (the one starting the next song)", async () => {
    stored.clear();
    logPlayback("ended", { track: 9 });
    expect(stored.get("mousa.playbackLog")).toBeUndefined();
    await Bun.sleep(1100);
    expect(stored.get("mousa.playbackLog")).toContain("ended track=9");
  });
});

describe("on the server", () => {
  const phone = { id: "phone-0123456789", name: "iPhone (app)" };

  test("one line per entry: the device, when on the device, what", () => {
    const at = Date.UTC(2026, 10, 12, 9, 30);
    expect(clientLogLines([{ at, msg: "ended track=7" }], phone)).toEqual(["iPhone (app) (phone-01) 2026-11-12T09:30:00.000Z ended track=7"]);
    expect(clientLogLines([{ at: "soon", msg: "x" }], null)).toEqual(["unknown device ? x"]);
  });

  test("an entry cannot forge lines of its own; malformed ones are skipped; a request carries a bounded number", () => {
    const [line] = clientLogLines([{ at: 0, msg: "stop\n[2026-01-01] [auth] fake\u001b[31m" }], phone);
    expect(line).not.toContain("\n");
    expect(line).not.toContain("\u001b");
    expect(clientLogLines([null, 3, { msg: 4 }, { at: 0 }, { at: 0, msg: "   " }], phone)).toEqual([]);
    expect(clientLogLines("nope", phone)).toEqual([]);
    const many = Array.from({ length: CLIENT_LOG_MAX_ENTRIES + 50 }, (_, i) => ({ at: 0, msg: `e${i}` }));
    expect(clientLogLines(many, phone)).toHaveLength(CLIENT_LOG_MAX_ENTRIES);
    expect(clientLogLines([{ at: 0, msg: "x".repeat(5000) }], phone)[0]!.length).toBeLessThan(500);
  });

  test("POST /api/client-log prints them and says how many it took", async () => {
    const post = async (body: unknown) => {
      const url = new URL("http://localhost/api/client-log");
      const res = await handleApi(
        new Request(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Mousa-Device": phone.id, "X-Mousa-Device-Name": encodeURIComponent(phone.name) },
          body: JSON.stringify(body),
        }),
        url,
      );
      return { status: res.status, data: (await res.json()) as any };
    };
    const printed: string[] = [];
    const realLog = console.log;
    console.log = (...args: unknown[]) => void printed.push(args.join(" "));
    try {
      const sent = await post({ entries: [{ at: 0, msg: "ended track=7" }, { at: 0, msg: "stop from=7" }] });
      expect(sent).toEqual({ status: 200, data: { received: 2 } });
    } finally {
      console.log = realLog;
    }
    expect(printed.filter((line) => line.includes("[playback] iPhone (app) (phone-01)"))).toHaveLength(2);
    expect((await post({ nope: true })).status).toBe(400);
  });
});
