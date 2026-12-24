/**
 * The device's storage when it misbehaves (web/src/local-db.ts), and an answer whose body never
 * finishes (web/src/api.ts): both used to pass for something they were not — "nothing stored",
 * "still loading".
 *
 *   bun test server/test/local-db.test.ts
 */
import { afterAll, expect, test } from "bun:test";

/** IndexedDB with one stored song, as far as the reads go. */
let opened = 0;
/** The connection is dead: its transactions throw, as after Safari dropped it. */
let dead = 0;
let stillDead = false;
const later = (fn: () => void) => void setTimeout(fn, 0);
const answered = (value: unknown) => {
  const request = { result: value, error: null, onsuccess: null as (() => void) | null, onerror: null };
  later(() => request.onsuccess?.());
  return request;
};
const globals = globalThis as { indexedDB?: unknown; localStorage?: unknown };
const real = { indexedDB: globals.indexedDB, localStorage: globals.localStorage, fetch: globalThis.fetch };
globals.localStorage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
/** What the put requests of the next write fail with. */
let putError: DOMException | null = null;
globals.indexedDB = {
  open: () => {
    const mine = ++opened;
    return answered({
      close: () => undefined,
      transaction: () => {
        if (stillDead || mine <= dead) throw new DOMException("the database connection is closing", "InvalidStateError");
        const tx = {
          error: null,
          oncomplete: null as (() => void) | null,
          onerror: null as ((event: unknown) => void) | null,
          objectStore: () => ({
            getAll: () => answered([{ id: 1 }]),
            get: (id: number) => answered(id === 1 ? { id: 1, blob: new Blob(["x"]) } : undefined),
            put: () => undefined,
          }),
        };
        // (as browsers do: while 'error' bubbles, the transaction has no error of its own yet)
        later(() => (putError ? tx.onerror?.({ target: { error: putError } }) : tx.oncomplete?.()));
        return tx;
      },
    });
  },
};

const { localDb } = (await import(`../../web/src/local-db.ts?${"alone"}`)) as typeof import("../../web/src/local-db.ts");

afterAll(() => {
  Object.assign(globals, { indexedDB: real.indexedDB, localStorage: real.localStorage });
  globalThis.fetch = real.fetch;
});

test("a connection that died is replaced, and the read tried again", async () => {
  expect(await localDb.audioMeta()).toHaveLength(1);
  dead = opened;
  expect(await localDb.audioMeta()).toHaveLength(1);
  dead = opened;
  expect((await localDb.audioBlob(1))?.size).toBe(1);
  expect(await localDb.audioBlob(2)).toBeNull();
});

test("storage that cannot be read says so, instead of 'nothing there'", async () => {
  stillDead = true;
  expect(localDb.audioMeta()).rejects.toThrow();
  await expect(localDb.audioBlob(1)).rejects.toThrow();
  stillDead = false;
});

test("a full device is recognised as one", async () => {
  putError = new DOMException("full", "QuotaExceededError");
  const failure = await localDb.putAudio({ id: 3, size: 1, mime: "audio/flac", savedAt: 0 }, new Blob(["x"])).catch((err: unknown) => err);
  expect((failure as DOMException).name).toBe("QuotaExceededError");
  putError = null;
});

test("an answer whose body stops coming is a network failure, not a wait without end", async () => {
  const { DEFAULT_TIMEOUT_MS, isNetworkError, readText } = await import("../../web/src/api.ts");
  globalThis.fetch = (async () => Response.json({ ok: true })) as unknown as typeof fetch; // the health probe it sets off
  expect(DEFAULT_TIMEOUT_MS).toBeGreaterThan(1000);
  const stuck = new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"half":')) }));
  expect(isNetworkError(await readText(stuck, 50).catch((err: unknown) => err))).toBe(true);
  // slow but steady is fine, however long it takes in all
  let n = 0;
  const slow = new Response(
    new ReadableStream({
      async pull(c) {
        await Bun.sleep(30);
        if (n++ < 5) c.enqueue(new TextEncoder().encode("ά"));
        else c.close();
      },
    }),
  );
  expect(await readText(slow, 80)).toBe("άάάάά");
});
