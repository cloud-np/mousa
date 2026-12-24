#!/usr/bin/env bun
/**
 * Browser smoke test for the mousa web client.
 *
 * Drives a real Chromium over the Chrome DevTools Protocol (raw CDP on Bun's built-in
 * WebSocket, so no npm dependencies) and checks what only a browser can: the client wired to
 * the server. Signing in, every view drawing, a song playing and being heard, the player bar,
 * the queue drawer (dragging, adding, clearing), a right-click menu, the search inside a
 * playlist, the Theme page, the keyboard, what must not stop the music (the system pausing and
 * resuming the audio, the server out of reach at the end of a song), a second device as a
 * remote control, and the phone (Now Playing, back, swipes).
 *
 * It is a smoke test on purpose: one pass per flow, waiting on state instead of sleeping. The
 * rules behind those flows (the player and shuffle, accounts and sign-up, imports, downloads,
 * the client's playback policy) are covered by `bun test server/test` and are not re-checked
 * here.
 *
 * Usage:
 *   bun run e2e                            # against a server already listening on :8787
 *   BASE=http://localhost:8811 bun run e2e
 *   E2E_ONLY=player,mobile bun run e2e     # some of: signin boot library player queue theme keyboard interruptions devices tabs extras tips mobile signout
 *   HEADED=1 bun run e2e                   # watch it happen instead of headless
 *   CHROME=/path/to/chrome bun run e2e
 *
 * Requirements: a running mousa server with at least 3 tracks in the library, and
 * Chromium/Chrome/Brave on PATH (or in $CHROME). Sign-in is required by default, so the suite
 * signs in as E2E_EMAIL / E2E_PASSWORD (default test@mousa.local / 1234, which
 * `bun run seed:test` creates). Against a server started with MOUSA_REQUIRE_LOGIN=0 it runs
 * as a guest.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = (process.env.BASE ?? "http://localhost:8787").replace(/\/$/, "");
const HEADED = process.env.HEADED === "1";
/** E2E_ONLY=devices,player,…: run only these sections (see SECTIONS). */
const ONLY = new Set((process.env.E2E_ONLY ?? "").split(",").map((s) => s.trim()).filter(Boolean));
const MIN_TRACKS = 3;
/** The account the suite signs in with (`bun run seed:test` creates it). */
const E2E_EMAIL = process.env.E2E_EMAIL ?? process.env.MOUSA_TEST_EMAIL ?? "test@mousa.local";
const E2E_PASSWORD = process.env.E2E_PASSWORD ?? process.env.MOUSA_TEST_PASSWORD ?? "1234";
/** From /api/me: the server requires sign-in (the default), so there are no guests. */
let LOGIN_REQUIRED = false;
/** Errors the sign-in page provoked on purpose (a wrong password's 401), before the app ran. */
let errorsBeforeApp = 0;

// ---------------------------------------------------------------- reporting

let pass = 0;
let fail = 0;
const failures: string[] = [];
let group = "";

function section(name: string): void {
  group = name;
  console.log(`\n== ${name} ==`);
}

function ok(what: string, detail = ""): void {
  pass++;
  console.log(`  \x1b[32mPASS\x1b[0m ${what}${detail ? `  \x1b[2m${detail}\x1b[0m` : ""}`);
}

function bad(what: string, detail = ""): void {
  fail++;
  failures.push(`${group}: ${what}${detail ? ` — ${detail}` : ""}`);
  console.log(`  \x1b[31mFAIL\x1b[0m ${what}${detail ? `  ${detail}` : ""}`);
}

function check(what: string, condition: boolean, detail = ""): boolean {
  if (condition) ok(what, detail);
  else bad(what, detail);
  return condition;
}

/** Something worth printing that is not an assertion (skipped coverage, context). */
function note(text: string): void {
  console.log(`  \x1b[2m• ${text}\x1b[0m`);
}

function eq<T>(what: string, actual: T, expected: T): boolean {
  return check(what, actual === expected, `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
}

/** For arrays and objects, where identity comparison would always be false. */
function eqJson(what: string, actual: unknown, expected: unknown): boolean {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  return check(what, a === b, `got ${a}, expected ${b}`);
}

// ---------------------------------------------------------------- CDP client

type Pending = { resolve: (value: unknown) => void; reject: (err: Error) => void };

interface Session {
  id: string;
  send(method: string, params?: Record<string, unknown>): Promise<any>;
  on(event: string, fn: (params: any) => void): void;
}

interface PageOptions {
  /** A browser context from newContext(): another device, with its own cookies and storage. */
  context?: string;
  /** Runs before the app's own code on every load. */
  init?: string;
  /** Emulate a phone or tablet screen. */
  width?: number;
  height?: number;
  mobile?: boolean;
  userAgent?: string;
  /** Leave the first-run tour to show as it would. */
  tips?: boolean;
}

export class Browser {
  private ws!: WebSocket;
  private seq = 0;
  private pending = new Map<number, Pending>();
  private listeners = new Map<string, ((params: any, sessionId: string) => void)[]>();
  private proc!: Bun.Subprocess;

  readonly dialogs: string[] = [];
  /** Uncaught exceptions and explicit console.error calls — always a bug. */
  readonly errors: string[] = [];
  /** HTTP failures the browser logged (the wrong password's 401 is one, on purpose). */
  readonly networkErrors: string[] = [];
  private dialogAnswer: { accept: boolean; promptText?: string } | null = null;

  async launch(profileDir: string, executable: string, extra: string[] = []): Promise<void> {
    const args = [
      ...(HEADED ? [] : ["--headless"]),
      "--remote-debugging-port=0",
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-features=Translate,InterestFeedContentSuggestions",
      "--disable-dev-shm-usage",
      // playback has to actually start without a user gesture, or the transport
      // assertions test nothing
      "--autoplay-policy=no-user-gesture-required",
      "--mute-audio",
      "--window-size=1440,900",
      ...extra,
      "about:blank",
    ];
    this.proc = Bun.spawn([executable, ...args], { stdout: "ignore", stderr: "pipe" });

    const wsUrl = await this.readDebuggerUrl();
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(wsUrl);
      socket.addEventListener("open", () => {
        this.ws = socket;
        resolve();
      });
      socket.addEventListener("error", () => reject(new Error(`could not connect to ${wsUrl}`)));
    });

    this.ws.addEventListener("message", (event) => this.dispatch(String(event.data)));
  }

  /** Chrome prints the DevTools endpoint on stderr once it is listening. */
  private async readDebuggerUrl(): Promise<string> {
    const reader = (this.proc.stderr as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      const match = text.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match?.[1]) return match[1];
    }
    throw new Error("chromium never reported a DevTools endpoint");
  }

  private dispatch(raw: string): void {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.id !== undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(`${msg.error.message} (${msg.error.code ?? ""})`));
      else entry.resolve(msg.result);
      return;
    }
    if (msg.method) {
      for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params ?? {}, msg.sessionId ?? "");
    }
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const payload: Record<string, unknown> = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      this.ws.send(JSON.stringify(payload));
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP timeout: ${method}`));
      }, 30_000);
    });
  }

  on(event: string, fn: (params: any, sessionId: string) => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(fn);
    this.listeners.set(event, list);
  }

  /** A fresh profile inside the same browser (cookies, storage, device id): another device. */
  async newContext(): Promise<string> {
    const { browserContextId } = await this.send("Target.createBrowserContext");
    return browserContextId;
  }

  async closeContext(id: string): Promise<void> {
    await this.send("Target.disposeBrowserContext", { browserContextId: id }).catch(() => undefined);
  }

  /** Open a page and return a session bound to it. */
  async newPage(url: string, options: PageOptions = {}): Promise<Session> {
    const { targetId } = await this.send("Target.createTarget", {
      url: "about:blank",
      ...(options.context ? { browserContextId: options.context } : {}),
    });
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
    const session: Session = {
      id: sessionId,
      send: (method, params = {}) => this.send(method, params, sessionId),
      on: (event, fn) =>
        this.on(event, (params, sid) => {
          if (sid === sessionId) fn(params);
        }),
    };

    await session.send("Page.enable");
    await session.send("Runtime.enable");
    await session.send("Log.enable");

    session.on("Runtime.exceptionThrown", (p) => {
      const text = p?.exceptionDetails?.exception?.description ?? p?.exceptionDetails?.text ?? "exception";
      this.errors.push(String(text).split("\n")[0] as string);
    });
    session.on("Runtime.consoleAPICalled", (p) => {
      if (p?.type !== "error") return;
      this.errors.push((p.args ?? []).map((a: any) => a.value ?? a.description ?? "").join(" "));
    });
    session.on("Log.entryAdded", (p) => {
      if (p?.entry?.level === "error") this.networkErrors.push(p.entry.text);
    });
    session.on("Page.javascriptDialogOpening", (p) => {
      this.dialogs.push(p.message);
      const answer = this.dialogAnswer ?? { accept: false };
      this.dialogAnswer = null;
      void session.send("Page.handleJavaScriptDialog", {
        accept: answer.accept,
        ...(answer.promptText !== undefined ? { promptText: answer.promptText } : {}),
      });
    });

    // the first-run tour dims the page: only the section about it sees it
    if (!options.tips) {
      await session.send("Page.addScriptToEvaluateOnNewDocument", { source: "try { localStorage.setItem('tour:mousa-welcome', 'done'); } catch {}" });
    }
    if (options.init) await session.send("Page.addScriptToEvaluateOnNewDocument", { source: options.init });
    if (options.userAgent) await session.send("Emulation.setUserAgentOverride", { userAgent: options.userAgent });
    if (options.width) {
      await session.send("Emulation.setDeviceMetricsOverride", {
        width: options.width,
        height: options.height ?? 844,
        deviceScaleFactor: options.mobile ? 3 : 1,
        mobile: options.mobile === true,
      });
      if (options.mobile) await session.send("Emulation.setTouchEmulationEnabled", { enabled: true });
    }

    await this.navigate(session, url);
    return session;
  }

  /** How the next window.confirm/prompt should be answered. */
  answerDialog(accept: boolean, promptText?: string): void {
    this.dialogAnswer = { accept, ...(promptText !== undefined ? { promptText } : {}) };
  }

  async navigate(session: Session, url: string): Promise<void> {
    // a load event names no frame: the one that counts is the first after the navigation
    // started (about:blank's own can still arrive before it)
    let started = false;
    let done = () => {};
    const loaded = new Promise<void>((resolve) => {
      done = resolve;
      setTimeout(resolve, 15_000);
    });
    session.on("Page.loadEventFired", () => {
      if (started) done();
    });
    await session.send("Page.navigate", { url });
    started = true;
    await loaded;
  }

  async close(): Promise<void> {
    try {
      this.ws?.close();
    } catch {
      /* already gone */
    }
    this.proc?.kill();
    await this.proc?.exited;
  }
}

interface EvalOptions {
  timeoutMs?: number;
}

export class Page {
  constructor(
    private readonly browser: Browser,
    readonly session: Session,
  ) {}

  /** Evaluate an expression in the page and return its value. */
  async eval<T = any>(expression: string, { timeoutMs = 15_000 }: EvalOptions = {}): Promise<T> {
    const result: any = await this.session.send("Runtime.evaluate", {
      expression: `(async () => { ${expression} })()`,
      awaitPromise: true,
      returnByValue: true,
      timeout: timeoutMs,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result.value as T;
  }

  /** window.confirm/prompt are answered by the driver; these are that queue. */
  answerDialog(accept: boolean, promptText?: string): void {
    this.browser.answerDialog(accept, promptText);
  }

  get dialogs(): string[] {
    return this.browser.dialogs;
  }

  async waitFor(expression: string, timeoutMs = 15_000, label = expression): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        // awaited, so a predicate may be a promise (e.g. a fetch) as well as a DOM read
        if (await this.eval<boolean>(`return Boolean(await (${expression}));`, { timeoutMs: 5_000 })) return true;
      } catch {
        /* page mid-navigation */
      }
      await Bun.sleep(100);
    }
    throw new Error(`timed out waiting for ${label}`);
  }

  /** Does `expression` come true within the time? (waitFor, as a yes or no) */
  is(expression: string, timeoutMs = 8_000): Promise<boolean> {
    return this.waitFor(expression, timeoutMs).catch(() => false);
  }

  /** Does the server's player state come to satisfy `test`, an expression over `s`? */
  playerIs(test: string, timeoutMs = 8_000): Promise<boolean> {
    return this.is(`fetch('/api/player').then((r) => r.json()).then((s) => ${test})`, timeoutMs);
  }

  /** Does this page's audio element come to satisfy `test`, an expression over `a`? */
  audioIs(test: string, timeoutMs = 10_000): Promise<boolean> {
    return this.is(`(() => { const a = document.querySelector('audio'); return !!a && (${test}); })()`, timeoutMs);
  }

  /**
   * Wait for the SPA to have booted (nav rendered, a view painted, account resolved): signed
   * in when the server requires it, a guest otherwise.
   */
  async ready(): Promise<void> {
    // (textContent: on a phone the chip is just the avatar, its name hidden)
    const account = LOGIN_REQUIRED
      ? "document.body.dataset.auth === 'app' && !!document.querySelector('#account .account-chip') && !document.querySelector('#account').textContent.includes('Guest')"
      : "document.querySelector('#account')?.textContent.includes('Guest')";
    await this.waitFor(
      `document.querySelectorAll('#nav .nav-item').length >= 6 && document.querySelector('#view')?.innerText.trim().length > 0 && ${account}`,
      20_000,
      "the app to boot",
    );
  }

  async reload(): Promise<void> {
    await this.session.send("Page.reload", { ignoreCache: false });
    await Bun.sleep(300);
  }

  async close(): Promise<void> {
    await this.session.send("Page.close").catch(() => undefined);
  }

  click(selector: string): Promise<void> {
    return this.eval<void>(
      `const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('no element: ' + ${JSON.stringify(selector)}); el.click();`,
    );
  }

  /** Click by index, e.g. the 2nd row's "Play next" button. */
  clickNth(selector: string, index: number): Promise<void> {
    return this.eval<void>(
      `const list = [...document.querySelectorAll(${JSON.stringify(selector)})]; const el = list[${index}]; if (!el) throw new Error('missing index ${index} of ' + ${JSON.stringify(selector)} + ' (' + list.length + ' found)'); el.click();`,
    );
  }

  clickWhen(selector: string, test: string): Promise<void> {
    return this.eval<void>(
      `const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => ${test}); if (!el) throw new Error('no match for ' + ${JSON.stringify(test)}); el.click();`,
    );
  }

  /** Real key event through the input pipeline, so the app's keydown handler runs. */
  async key(name: string): Promise<void> {
    const map: Record<string, { code: string; vk: number; text?: string }> = {
      " ": { code: "Space", vk: 32, text: " " },
      ArrowRight: { code: "ArrowRight", vk: 39 },
      Escape: { code: "Escape", vk: 27 },
      Enter: { code: "Enter", vk: 13, text: "\r" },
      Tab: { code: "Tab", vk: 9 },
      "/": { code: "Slash", vk: 191, text: "/" },
    };
    const entry = map[name] ?? { code: `Key${name.toUpperCase()}`, vk: name.toUpperCase().charCodeAt(0), text: name };
    for (const type of ["keyDown", "keyUp"]) {
      await this.session.send("Input.dispatchKeyEvent", {
        type,
        key: name,
        code: entry.code,
        windowsVirtualKeyCode: entry.vk,
        nativeVirtualKeyCode: entry.vk,
        ...(type === "keyDown" && entry.text ? { text: entry.text } : {}),
      });
    }
  }

  /** The middle of the `index`-th match, in the page's coordinates (scrolled into view first). */
  private center(selector: string, index = 0, dy = 0.5): Promise<{ x: number; y: number }> {
    return this.eval<{ x: number; y: number }>(
      `const el = document.querySelectorAll(${JSON.stringify(selector)})[${index}]; if (!el) throw new Error('no element: ' + ${JSON.stringify(selector)});
       el.scrollIntoView({ block: 'nearest' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height * ${dy} };`,
    );
  }

  /** A real right-click (the mouse's own events, so the page's contextmenu handler runs). */
  async rightClick(selector: string, index = 0): Promise<void> {
    const { x, y } = await this.center(selector, index);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await this.session.send("Input.dispatchMouseEvent", { type, x, y, button: "right", buttons: type === "mousePressed" ? 2 : 0, clickCount: 1 });
    }
  }

  /** Press the mouse on one element and let go over the top part of another, moving in steps. */
  async drag(from: string, fromIndex: number, to: string, toIndex: number): Promise<void> {
    const start = await this.center(from, fromIndex);
    const end = await this.center(to, toIndex, 0.25);
    await this.session.send("Input.dispatchMouseEvent", { type: "mousePressed", ...start, button: "left", buttons: 1, clickCount: 1 });
    for (let k = 1; k <= 8; k++) {
      const x = start.x + ((end.x - start.x) * k) / 8;
      const y = start.y + ((end.y - start.y) * k) / 8;
      await this.session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 });
    }
    await this.session.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...end, button: "left", buttons: 0, clickCount: 1 });
  }

  /** A finger down on one element's middle, moved onto the top part of another, and lifted. */
  async touchDrag(from: string, fromIndex: number, to: string, toIndex: number): Promise<void> {
    // (finding one scrolls to it: both have to be on screen before either is measured)
    await this.center(to, toIndex);
    const start = await this.center(from, fromIndex);
    const end = await this.center(to, toIndex, 0.2);
    const at = (f: number) => [{ x: start.x, y: start.y + (end.y - start.y) * f, id: 1 }];
    await this.session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(0) });
    for (let k = 1; k <= 10; k++) {
      await this.session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(k / 10) });
      await Bun.sleep(20);
    }
    await this.session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }

  /** A finger across `selector`, from `from` to `to` (fractions of its width), in a quarter second. */
  async swipe(selector: string, from: number, to: number): Promise<void> {
    const box = await this.eval<{ x: number; y: number; w: number }>(
      `const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left, y: r.top + r.height / 2, w: r.width };`,
    );
    const at = (f: number) => [{ x: box.x + box.w * f, y: box.y, id: 1 }];
    await this.session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(from) });
    for (let k = 1; k <= 10; k++) {
      await this.session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(from + ((to - from) * k) / 10) });
      await Bun.sleep(25);
    }
    await this.session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }

  /** A finger down `selector` by `px`, from just under its top edge, in a quarter second. */
  async swipeDown(selector: string, px: number): Promise<void> {
    const box = await this.eval<{ x: number; y: number }>(
      `const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + 12 };`,
    );
    const at = (dy: number) => [{ x: box.x, y: box.y + dy, id: 1 }];
    await this.session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(0) });
    for (let k = 1; k <= 10; k++) {
      await this.session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at((px * k) / 10) });
      await Bun.sleep(25);
    }
    await this.session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }

  /** Type into an input the way a person would (value + input event, keeping focus). */
  type(selector: string, text: string): Promise<void> {
    return this.eval<void>(
      `const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('no input: ' + ${JSON.stringify(selector)}); el.focus(); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new Event('input', { bubbles: true }));`,
    );
  }

  text(selector: string): Promise<string> {
    return this.eval<string>(`const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.innerText : '';`);
  }

  count(selector: string): Promise<number> {
    return this.eval<number>(`return document.querySelectorAll(${JSON.stringify(selector)}).length;`);
  }

  /**
   * Wait for a toast whose text matches. Waiting for "a toast exists" passes on a stale
   * one from the previous scenario, which is how a test ends up asserting the wrong thing.
   */
  waitForToast(pattern: string, timeoutMs = 20_000): Promise<boolean> {
    return this.is(`new RegExp(${JSON.stringify(pattern)}).test(document.querySelector('#toasts').innerText)`, timeoutMs);
  }

  /** Ask the server directly — used to set up state and to verify the UI changed it. */
  async api<T = any>(path: string, init: RequestInit = {}): Promise<T> {
    return this.eval<T>(`return (async () => {
      const res = await fetch(${JSON.stringify(path)}, ${JSON.stringify(init)});
      const text = await res.text();
      return text ? JSON.parse(text) : null;
    })();`) as Promise<T>;
  }

  async status(path: string, init: RequestInit = {}): Promise<number> {
    return this.eval<number>(`return (async () => (await fetch(${JSON.stringify(path)}, ${JSON.stringify(init)})).status)();`);
  }
}

// ---------------------------------------------------------------- fixtures

interface FixtureTrack {
  id: number;
  title: string;
  artist: string;
}

interface Ctx {
  browser: Browser;
  app: Page;
  health: any;
  tracks: FixtureTrack[];
}

const PUT = (body?: unknown): RequestInit =>
  body === undefined ? { method: "PUT" } : { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };

/** Every playlist the suite creates, so the run can clean up after itself. */
const createdPlaylists = new Set<number>();

async function cleanup(api: Page): Promise<void> {
  for (const id of createdPlaylists) {
    await api.status(`/api/playlists/${id}`, { method: "DELETE" }).catch(() => undefined);
  }
}

function uniqueName(prefix: string): string {
  return `${prefix} ${Date.now().toString(36).slice(-5)}`;
}

/** The account's player as each section expects to find it: nothing queued, list order, no repeat, audible. */
async function resetPlayer(page: Page): Promise<void> {
  // songs queued by an earlier run would stay queued into the lists started here
  await page.api("/api/player/queue/clear", { method: "POST" });
  await page.api("/api/player/shuffle", PUT({ enabled: false }));
  await page.api("/api/player/repeat", PUT({ mode: "off" }));
  // the queues here end where the test says (autoplay itself is covered by bun test)
  await page.api("/api/player/autoplay", PUT({ enabled: false }));
  await page.api("/api/player/mute", PUT({ muted: false }));
  await page.api("/api/player/volume", PUT({ volume: 0.6 }));
  // and the page has heard it: its own idea of shuffle decides where a tap starts
  await page.is(`!document.querySelector('#playerbar [data-action="toggle-shuffle"]')?.classList.contains('on')`, 4_000);
}

async function openLibrary(page: Page): Promise<void> {
  await page.click('[data-action="set-view"][data-view="library"]');
  // (wait for the Library's own rows, titles drawn)
  await page.waitFor(
    "document.getElementById('library-filter') && document.querySelector('#view .track-row .t-title')?.innerText.trim().length > 0",
    8_000,
    "the library's rows",
  );
}

async function libraryTotal(page: Page): Promise<number> {
  return (await page.api<any>("/api/tracks")).total;
}

// ---------------------------------------------------------------- scenarios

/** In run order. Signing in comes first and signing out last; E2E_ONLY picks among these. */
const SECTIONS: [string, (ctx: Ctx) => Promise<void>][] = [
  ["boot", boot],
  ["library", library],
  ["player", player],
  ["queue", queue],
  ["theme", theme],
  ["keyboard", keyboard],
  ["interruptions", interruptions],
  ["devices", devices],
  ["tabs", tabs],
  ["extras", extras],
  ["tips", tips],
  ["mobile", mobile],
];
const KNOWN = ["signin", ...SECTIONS.map(([name]) => name), "signout"];
const wanted = (name: string) => ONLY.size === 0 || ONLY.has(name);

async function main(): Promise<void> {
  const unknown = [...ONLY].filter((name) => !KNOWN.includes(name));
  if (unknown.length > 0) {
    console.error(`unknown E2E_ONLY section(s): ${unknown.join(", ")} — pick from: ${KNOWN.join(" ")}`);
    process.exit(2);
  }
  const health = await fetch(`${BASE}/api/health`).then((r) => r.json()).catch(() => null);
  if (!health?.ok) {
    console.error(`no mousa server at ${BASE}`);
    process.exit(2);
  }
  const me = await fetch(`${BASE}/api/me`).then((r) => r.json()).catch(() => null);
  LOGIN_REQUIRED = me?.requireLogin === true;
  // the fixture list is behind sign-in too: read it with a session of its own, then end it
  const session = LOGIN_REQUIRED ? await apiSignIn() : "";
  const { tracks } = (await fetch(`${BASE}/api/tracks`, { headers: session ? { Cookie: session } : {} }).then((r) => r.json())) as {
    tracks: FixtureTrack[];
  };
  if (session) await fetch(`${BASE}/api/auth/sign-out`, { method: "POST", headers: { Cookie: session, Origin: BASE } }).catch(() => undefined);
  if (tracks.length < MIN_TRACKS) {
    console.error(`need at least ${MIN_TRACKS} tracks in the library for this suite (found ${tracks.length})`);
    process.exit(2);
  }

  const executable = findBrowser();
  const profile = await mkdtemp(join(tmpdir(), "mousa-e2e-"));
  const browser = new Browser();
  const started = performance.now();
  const timings: string[] = [];
  const timed = async (name: string, run: () => Promise<void>) => {
    const from = performance.now();
    await run();
    timings.push(`${name} ${((performance.now() - from) / 1000).toFixed(1)}s`);
  };

  console.log(`mousa e2e — ${BASE}`);
  console.log(`browser: ${executable} ${HEADED ? "(headed)" : "(headless)"}`);
  console.log(`library: ${tracks.length} tracks`);

  try {
    await browser.launch(profile, executable);
    const app = new Page(browser, await browser.newPage(`${BASE}/`));
    if (LOGIN_REQUIRED) {
      if (wanted("signin")) await timed("signin", () => signInPage(browser, app));
      else if (!(await signInThroughPage(app, E2E_EMAIL, E2E_PASSWORD))) {
        throw new Error(`could not sign in as ${E2E_EMAIL} — run: bun run seed:test (or set E2E_EMAIL / E2E_PASSWORD)`);
      }
    }
    await app.ready();

    const ctx: Ctx = { browser, app, health, tracks };
    for (const [name, run] of SECTIONS) if (wanted(name)) await timed(name, () => run(ctx));
    await cleanup(app);
    if (wanted("signout")) await timed("signout", () => signOut(ctx));
    consoleHealth(browser);
  } finally {
    await browser.close();
    await rm(profile, { recursive: true, force: true });
  }

  console.log(`\ntime: ${timings.join(" · ")} — ${((performance.now() - started) / 1000).toFixed(1)}s in all`);
  console.log(`== e2e: ${pass} passed, ${fail} failed ==`);
  if (fail > 0) {
    console.log("\nfailures:");
    for (const line of failures) console.log(`  - ${line}`);
  }
  process.exit(fail === 0 ? 0 : 1);
}

function findBrowser(): string {
  const candidates = [process.env.CHROME, "chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "brave", "brave-browser"];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const found = Bun.which(candidate);
    if (found) return found;
  }
  console.error("no Chromium/Chrome/Brave found — set CHROME=/path/to/chrome");
  process.exit(2);
}

// ---------------------------------------------------------------- sign-in page

/** Sign in over the API (no browser) and return the session cookie, for the fixture reads. */
async function apiSignIn(): Promise<string> {
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: BASE },
    body: JSON.stringify({ email: E2E_EMAIL, password: E2E_PASSWORD }),
  }).catch(() => null);
  const cookie = (res?.headers.getSetCookie() ?? [])
    .map((c) => c.split(";")[0] as string)
    .filter((c) => c.startsWith("better-auth.session_token="))
    .join("; ");
  if (!res?.ok || !cookie) {
    console.error(
      `this server requires sign-in and ${E2E_EMAIL} could not sign in (HTTP ${res?.status ?? "—"}).\n` +
        "  create the test account with:  bun run seed:test   (same MOUSA_DATA_DIR as the server)\n" +
        "  or set E2E_EMAIL / E2E_PASSWORD to an account that exists",
    );
    process.exit(2);
  }
  return cookie;
}

const GATE = "document.body.dataset.auth === 'gate' && document.getElementById('account-email')";

/** What of the sign-in page, and of the app, is on screen right now. */
function screenState(page: Page): Promise<any> {
  return page.eval<any>(`const shown = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const audio = document.querySelector('audio');
    return {
      auth: document.body.dataset.auth,
      form: shown('#gate #account-email') && shown('#gate #account-password') && shown('#gate [data-action="sign-in-email"]'),
      app: ['.shell', '.sidebar', '#playerbar', '#queue', '#view'].filter((sel) => shown(sel)),
      drawn: document.querySelectorAll('#nav .nav-item').length + document.querySelectorAll('#playlist-list li').length + document.querySelector('#playerbar').innerHTML.trim().length,
      audioIdle: !audio || (audio.paused && !audio.currentSrc),
    };`);
}

/** Sign in through the sign-in page's own form, and wait for the app to come up. */
async function signInThroughPage(page: Page, email: string, password: string): Promise<boolean> {
  await page.waitFor(GATE, 20_000, "the sign-in page");
  await page.type("#gate #account-email", email);
  await page.type("#gate #account-password", password);
  await page.click('#gate [data-action="sign-in-email"]');
  return page.is("document.body.dataset.auth === 'app' && document.querySelectorAll('#nav .nav-item').length >= 6", 20_000);
}

/** Signed out, the page is the sign-in form and nothing else, until an account signs in. */
async function signInPage(browser: Browser, app: Page): Promise<void> {
  section("sign-in page");
  if (!check("a first visit shows the sign-in page", await app.is(GATE, 20_000))) throw new Error("no sign-in page — the rest of the suite cannot run");
  const first = await screenState(app);
  check("…email-or-username and password, and none of the app on screen, drawn behind it, or playing", first.form && first.app.length === 0 && first.drawn === 0 && first.audioIdle, JSON.stringify(first));
  const requested = await app.eval<string[]>(
    "return performance.getEntriesByType('resource').map((e) => new URL(e.name).pathname).filter((p) => p.startsWith('/api/'));",
  );
  check("…asking the server for nothing but /api/me and /api/health", requested.every((p) => p === "/api/me" || p === "/api/health"), requested.join(" ") || "(nothing)");

  await app.type("#gate #account-email", "nobody@example.com");
  await app.type("#gate #account-password", "clearly-not-the-password");
  await app.key("Enter");
  check("a wrong password (submitted with Enter) is reported in plain language", await app.waitForToast("Wrong email, username or password"), (await app.text("#toasts")).trim());
  eq("…and the page stays on sign-in", (await screenState(app)).auth, "gate");

  errorsBeforeApp = browser.errors.length + browser.networkErrors.length;
  if (!check(`signing in as ${E2E_EMAIL} opens the app`, await signInThroughPage(app, E2E_EMAIL, E2E_PASSWORD))) {
    bad("…the page said", (await app.text("#toasts")).trim().slice(0, 120) || "(nothing)");
    throw new Error("could not sign in — run: bun run seed:test (or set E2E_EMAIL / E2E_PASSWORD)");
  }
}

// ---------------------------------------------------------------- boot

async function boot({ browser, app, health }: Ctx): Promise<void> {
  section("boot");
  const shell = await app.eval<any>(`return {
    title: document.title,
    nav: document.querySelectorAll('#nav .nav-group .nav-item').length,
    account: document.querySelector('#account').innerText,
    stats: document.querySelector('#sidebar-stats')?.innerText ?? '',
    view: document.querySelector('#view').innerText,
  };`);
  check("the app shell draws: the title, all eight views in the nav", shell.title.includes("mousa") && shell.nav === 8, `${shell.title}, ${shell.nav} nav items`);
  check(
    LOGIN_REQUIRED ? "the sidebar shows the signed-in account" : "the sidebar shows the guest account",
    LOGIN_REQUIRED ? shell.account.toLowerCase().includes(E2E_EMAIL.toLowerCase()) : shell.account.includes("Guest"),
    shell.account.replace(/\s+/g, " "),
  );
  eq("the sidebar's track count is the server's", Number(/(\d+) tracks/.exec(shell.stats)?.[1]), await libraryTotal(app));
  eq("nothing failed to load on the first render", browser.errors.length + browser.networkErrors.length - errorsBeforeApp, 0);

  const views: [string, string][] = [
    ["discover", "Discover"],
    ["library", "Library"],
    ["playlists", "Playlists"],
    ["import", "Copy a Spotify playlist"],
    ["downloads", "Downloads"],
  ];
  const blank: string[] = [];
  for (const [view, heading] of views) {
    await app.click(`[data-action="set-view"][data-view="${view}"]`);
    if (!(await app.is(`document.querySelector('#view .view-head h1')?.innerText === ${JSON.stringify(heading)}`, 5_000))) blank.push(view);
  }
  check("every view draws", blank.length === 0, blank.length > 0 ? `not drawn: ${blank.join(", ")}` : views.map(([view]) => view).join(", "));

  const scope = await app
    .eval<string>("const reg = await Promise.race([navigator.serviceWorker.ready, new Promise((r) => setTimeout(() => r(null), 8000))]); return reg ? reg.scope : '';", { timeoutMs: 12_000 })
    .catch(() => "");
  eq("a service worker is installed for the whole app (the PWA)", scope, `${BASE}/`);
  const userId = (await app.api<any>("/api/me")).user?.id;
  await app.reload();
  await app.ready();
  const after = (await app.api<any>("/api/me")).user?.id;
  const controlled = await app.eval<boolean>("return !!navigator.serviceWorker.controller");
  check("a reload keeps the same account, and the service worker serves the page", after === userId && controlled, `account ${after === userId ? "kept" : "changed"}, controlled ${controlled}`);
}

// ---------------------------------------------------------------- library and playlists

async function library({ app }: Ctx): Promise<void> {
  section("library and playlists");
  const total = await libraryTotal(app);
  await openLibrary(app);
  eq("the library lists every track", await app.count("#view .track-row"), total);

  const needle = await app.text("#view .track-row .t-title");
  await app.type("#library-filter", needle);
  await app.is(`document.querySelectorAll('#view .track-row').length < ${total}`, 5_000);
  const filtered = await app.count("#view .track-row");
  check("the filter narrows the list", filtered >= 1 && filtered < total, `${filtered} of ${total} rows for “${needle}”`);
  await app.type("#library-filter", "");
  await app.waitFor(`document.querySelectorAll('#view .track-row').length === ${total}`, 8_000, "the filter to clear");

  // a tap on a row: the song is in the player bar and actually heard
  await resetPlayer(app);
  // (textContent: a row the list has just redrawn may not be laid out yet, and innerText is empty then)
  const title = await app.eval<string>("return document.querySelectorAll('#view .track-row')[1].querySelector('.t-title').textContent.trim()");
  await app.clickNth("#view .track-row", 1);
  const inBar = await app.is(`document.querySelector('#playerbar .pb-title')?.textContent.trim() === ${JSON.stringify(title)}`);
  check("clicking a row puts that song in the player bar", inBar, inBar ? title : `${title}, the bar shows “${await app.text("#playerbar .pb-title")}”`);
  check("…and plays it: the audio element runs", await app.audioIs("!a.paused && a.currentTime > 0.3"));

  // a playlist: create it, add a song from a row, open it, delete it
  const name = uniqueName("E2E");
  await app.click("#new-playlist");
  await app.waitFor("document.getElementById('new-playlist-name')", 5_000, "the new-playlist dialog");
  await app.type("#new-playlist-name", name);
  await app.click('[data-action="create-playlist"]');
  await app.is(`document.body.innerText.includes(${JSON.stringify(name)})`);
  const created = (await app.api<any>("/api/playlists")).playlists.find((p: any) => p.name === name);
  if (!check("the sidebar's + creates a playlist", Boolean(created))) return;
  createdPlaylists.add(created.id);

  await openLibrary(app);
  const added = await app.eval<number>("return Number(document.querySelector('#view .track-row').dataset.id)");
  await app.clickNth('#view [data-action="add-to-playlist"]', 0);
  await app.waitFor("document.querySelector('#modal').classList.contains('open')", 5_000, "the playlist picker");
  await app.clickWhen('[data-action="pick-playlist"]', `e.innerText.includes(${JSON.stringify(name)})`);
  check(
    "a row's add-to-playlist puts the song in it",
    await app.is(`fetch('/api/playlists/${created.id}').then((r) => r.json()).then((d) => d.tracks.length === 1 && d.tracks[0].id === ${added})`),
  );

  await app.waitFor("!document.querySelector('#modal').classList.contains('open')", 5_000, "the picker to close");
  await app.clickWhen(".playlist-link", `e.innerText.includes(${JSON.stringify(name)})`);
  check(
    "the playlist opens with that song",
    await app.is(`document.querySelector('#view .playlist-hero h1')?.innerText === ${JSON.stringify(name)} && document.querySelectorAll('#view .track-row').length === 1`),
  );
  const song = await app.eval<string>("return document.querySelector('#view .track-row .t-title').textContent.trim()");
  await app.type("#playlist-filter", "zzz no such song");
  const hidden = await app.is("document.querySelector('#view .track-row').hidden && !document.querySelector('#view .playlist-nomatch').hidden", 3_000);
  await app.type("#playlist-filter", song.slice(0, 3).toUpperCase());
  check(
    "the search in a playlist hides the songs it does not match",
    hidden && (await app.is("!document.querySelector('#view .track-row').hidden && document.querySelector('#view .playlist-nomatch').hidden", 3_000)),
  );

  // downloads to this device: Download all stores the song (IndexedDB), and its menu takes it off again
  await app.type("#playlist-filter", "");
  await app.click('#view .dl-button[data-action="download-playlist"]');
  check(
    "Download all puts the playlist's songs on this device: the row and the button say so",
    await app.is("document.querySelector('#view .track-row')?.classList.contains('cached') && document.querySelector('#view .dl-button')?.classList.contains('on')", 10_000),
  );
  await app.rightClick("#view .track-row", 0);
  const removable = await app.is(`!document.getElementById('ctxmenu').hidden && !!document.querySelector('#ctxmenu [data-action="remove-download"]')`, 3_000);
  if (removable) await app.click('#ctxmenu [data-action="remove-download"]');
  check(
    "…and Remove download in the song's menu takes it off the device",
    removable &&
      (await app.is("!document.querySelector('#view .track-row').classList.contains('cached') && document.querySelector('#view .dl-button')?.dataset.action === 'download-playlist'", 5_000)),
  );

  app.answerDialog(true);
  await app.click('[data-action="delete-playlist"]');
  const gone = await app.is(`fetch('/api/playlists/${created.id}').then((r) => r.status === 404)`);
  check("deleting it asks first, then removes it", gone && app.dialogs.some((d) => d.includes("Delete this playlist")));
  if (gone) createdPlaylists.delete(created.id);
}

// ---------------------------------------------------------------- player bar

async function player({ app }: Ctx): Promise<void> {
  section("player bar");
  await resetPlayer(app);
  await openLibrary(app);
  await app.clickNth("#view .track-row", 0);
  if (!check("a row starts the library from that song", await app.playerIs("s.isPlaying && s.queueIndex === 0"))) return;

  await app.click('#playerbar [data-action="toggle"]');
  check("the play button pauses, here and on the server", (await app.playerIs("!s.isPlaying")) && (await app.audioIs("a.paused")));
  await app.click('#playerbar [data-action="toggle"]');
  check("…and resumes", (await app.playerIs("s.isPlaying")) && (await app.audioIs("!a.paused")));

  await app.click('#playerbar [data-action="next"]');
  check("next moves one song down the queue", await app.playerIs("s.queueIndex === 1"));
  await app.click('#playerbar [data-action="previous"]');
  check("previous moves back", await app.playerIs("s.queueIndex === 0"));

  await app.eval(`const s = document.getElementById('seek'); s.value = '500'; s.dispatchEvent(new Event('input', { bubbles: true })); s.dispatchEvent(new Event('change', { bubbles: true }));`);
  check("the seek bar jumps to the middle of the song", await app.playerIs("Math.abs(s.positionMs - s.durationMs / 2) < 4000"));

  await app.eval(`const v = document.getElementById('volume'); v.value = '35'; v.dispatchEvent(new Event('input', { bubbles: true })); v.dispatchEvent(new Event('change', { bubbles: true }));`);
  check(
    "the volume slider sets the level, on the server and the audio element",
    (await app.playerIs("Math.abs(s.volume - 0.35) < 0.05")) && (await app.audioIs("Math.abs(a.volume - 0.35) < 0.05")),
  );
  await app.click('#playerbar [data-action="toggle-mute"]');
  check("mute silences it", (await app.playerIs("s.muted")) && (await app.audioIs("a.muted || a.volume === 0")));
  await app.click('#playerbar [data-action="toggle-mute"]');
  check("…and unmute brings the same level back", await app.playerIs("!s.muted && Math.abs(s.volume - 0.35) < 0.05"));

  await app.click('#playerbar [data-action="toggle-shuffle"]');
  check(
    "shuffle turns on, and its button says so",
    (await app.playerIs("s.shuffle")) && (await app.is(`document.querySelector('#playerbar [data-action="toggle-shuffle"]').classList.contains('on')`, 4_000)),
  );
  await app.click('#playerbar [data-action="toggle-shuffle"]');
  check("…and off again", await app.playerIs("!s.shuffle"));

  const modes: string[] = [];
  for (const mode of ["all", "one", "off"]) {
    await app.click('#playerbar [data-action="cycle-repeat"]');
    if (await app.playerIs(`s.repeat === '${mode}'`, 4_000)) modes.push(mode);
  }
  eqJson("the repeat button cycles all, one, off", modes, ["all", "one", "off"]);

  const playing = (await app.api<any>("/api/player")).track?.title;
  check(
    "the lock screen (Media Session) names the playing song",
    await app.is(`navigator.mediaSession?.metadata?.title === ${JSON.stringify(playing)}`, 4_000),
    playing,
  );
}

// ---------------------------------------------------------------- queue

async function queue({ app, tracks }: Ctx): Promise<void> {
  section("queue drawer");
  await resetPlayer(app);
  const total = await libraryTotal(app);
  await openLibrary(app);
  await app.click('[data-action="play-all"][data-source="library"]');
  check("Play all queues the whole library", await app.playerIs(`s.isPlaying && s.queue.length === ${total}`));

  await app.click('#playerbar [data-action="toggle-queue"]');
  check(
    "the queue button opens the drawer, listing the queue",
    await app.is("document.querySelector('#queue').classList.contains('open') && document.querySelectorAll('#queue .queue-row').length >= 3", 5_000),
  );

  // the last song coming up, dragged in front of the first (unshuffled: the list is the order)
  const upcoming = await app.eval<number[]>("return [...document.querySelectorAll('#queue .queue-row.upcoming')].map((r) => Number(r.dataset.track))");
  // the drawer slides in: its rows are where the mouse goes once it has stopped
  await app.waitFor("document.querySelector('#queue').getAnimations().length === 0", 3_000, "the drawer to slide in");
  await app.drag("#queue .queue-row.upcoming", upcoming.length - 1, "#queue .queue-row.upcoming", 0);
  const moved = JSON.stringify([upcoming.at(-1), ...upcoming.slice(0, -1)]);
  check(
    "dragging a song in the queue moves it there",
    upcoming.length >= 2 && (await app.playerIs(`JSON.stringify(s.queue.slice(s.queueIndex + 1).map((q) => q.track.id)) === ${JSON.stringify(moved)}`)),
  );

  // "Add songs": the library's matches, one click each — added to the queue, it plays next,
  // ahead of the rest of the library (Spotify's "Next in queue")
  await app.type("#queue-add-input", tracks[0]!.title);
  await app.waitFor("document.querySelector('#queue .queue-add-results .add-row')", 5_000, "songs to add");
  await app.click("#queue .queue-add-results .add-row");
  const nextIs = (id: number) => `s.queue.find((q) => q.index === s.playOrder[s.playOrderIndex + 1])?.track.id === ${id}`;
  check(
    "a song added to the queue is listed under Next in queue, next after the one playing",
    (await app.playerIs(`s.queue.length === ${total + 1} && ${nextIs(tracks[0]!.id)}`)) &&
      (await app.is(
        `[...document.querySelectorAll('#queue h3')].find((h) => /next in queue/i.test(h.textContent))?.nextElementSibling?.querySelector('.queue-row')?.dataset.track === '${tracks[0]!.id}'`,
        4_000,
      )),
  );
  await app.type("#queue-add-input", "");
  await app.click('#playerbar [data-action="next"]');
  check("…and next plays it", (await app.playerIs(`s.track?.id === ${tracks[0]!.id} && s.queued.length === 0`)) && (await app.audioIs("!a.paused")));

  const target = await app.eval<number>(`return Number(document.querySelectorAll('#queue [data-action="jump-queue"]')[2]?.dataset.track)`);
  await app.clickNth('#queue [data-action="jump-queue"]', 2);
  check("clicking a song in it plays from there", await app.playerIs(`s.track?.id === ${target}`));
  const length = (await app.api<any>("/api/player")).queue.length;
  await app.clickNth('#queue [data-action="remove-queue"]', 1);
  check("× takes a song out of the queue", await app.playerIs(`s.queue.length === ${length - 1}`));
  await app.click('[data-action="clear-queue"]');
  check(
    "Clear queue leaves only the song that plays, playing on",
    (await app.playerIs(`s.queue.length === 1 && s.isPlaying && s.track?.id === ${target}`)) &&
      (await app.is("document.querySelector('#queue').innerText.includes('Nothing after this song')", 4_000)),
  );
  await app.click('#playerbar [data-action="toggle-queue"]');
  check("the queue button closes the drawer", await app.is("!document.querySelector('#queue').classList.contains('open')", 3_000));

  // a row's Play next and Add to queue, into an empty queue
  await app.api("/api/player/queue/clear", { method: "POST" });
  await openLibrary(app);
  const ids = await app.eval<number[]>("return [...document.querySelectorAll('#view .track-row')].slice(0, 3).map((r) => Number(r.dataset.id))");
  await app.clickNth('#view [data-action="queue-next"]', 1);
  check("Play next on a row fills an empty queue with it", await app.playerIs(`s.queue.length === 1 && s.queue[0].track.id === ${ids[1]}`));
  await app.clickNth('#view [data-action="queue-add"]', 0);
  check("Add to queue lines it up after the song loaded", await app.playerIs(`s.queue.length === 2 && s.queue[1].track.id === ${ids[0]}`));
  await app.clickNth('#view [data-action="queue-next"]', 2);
  check(
    "Play next goes right after the current song",
    await app.playerIs(`s.queue.length === 3 && s.queue[0].track.id === ${ids[1]} && s.queue[1].track.id === ${ids[2]}`),
  );

  // a right-click on a row: the song's menu, at the pointer, instead of the browser's
  await app.rightClick("#view .track-row", 2);
  const menu = await app.is("!document.getElementById('ctxmenu').hidden && !!document.querySelector('#ctxmenu .ctx-menu [data-action=\"queue-add\"]')", 3_000);
  if (menu) await app.click('#ctxmenu [data-action="queue-add"]');
  check(
    "a right-click on a song opens its menu, and Add to queue there queues it after the others",
    menu && (await app.playerIs(`s.queue.length === 4 && s.queue[3].track.id === ${ids[2]}`)) && (await app.is("document.getElementById('ctxmenu').hidden", 2_000)),
  );
}

// ---------------------------------------------------------------- theme

async function theme({ app }: Ctx): Promise<void> {
  section("theme page");
  await app.click('[data-action="set-view"][data-view="theme"]');
  await app.waitFor("document.querySelector('.theme-presets')", 5_000, "the Theme page");
  await app.click('[data-action="theme-preset"][data-preset="daylight"]');
  check(
    "a preset recolours the app at once, and is saved to the account",
    (await app.is("getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() === '#f6f6f4'", 3_000)) &&
      (await app.is("fetch('/api/theme').then((r) => r.json()).then((a) => a.theme?.preset === 'daylight')", 5_000)),
  );
  await app.reload();
  await app.ready();
  check("…and a reload keeps it", await app.is("getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() === '#f6f6f4'", 5_000));
  await app.click('[data-action="set-view"][data-view="theme"]');
  await app.waitFor("document.querySelector('[data-action=\"theme-reset\"]')", 5_000, "the Theme page");
  await app.click('[data-action="theme-reset"]');
  check(
    "Reset brings mousa's own look back",
    (await app.is("getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() === '#0b0b0d'", 3_000)) &&
      (await app.is("fetch('/api/theme').then((r) => r.json()).then((a) => a.theme?.preset === 'mousa')", 5_000)),
  );
}

// ---------------------------------------------------------------- keyboard

async function keyboard({ app }: Ctx): Promise<void> {
  section("keyboard");
  await resetPlayer(app);
  await openLibrary(app);
  await app.clickNth("#view .track-row", 0);
  await app.playerIs("s.isPlaying && s.queueIndex === 0");
  await app.eval("document.activeElement?.blur?.()");

  await app.key(" ");
  check("space pauses", await app.playerIs("!s.isPlaying"));
  await app.key(" ");
  check("…and plays", await app.playerIs("s.isPlaying"));
  await app.key("ArrowRight");
  check("→ skips to the next song", await app.playerIs("s.queueIndex === 1"));
  await app.key("q");
  const opened = await app.is("document.querySelector('#queue').classList.contains('open')", 3_000);
  await app.key("Escape");
  check("q opens the queue and Escape closes it", opened && (await app.is("!document.querySelector('#queue').classList.contains('open')", 3_000)));
  await app.key("/");
  check("/ jumps to search, in the search box", await app.is("document.querySelector('#view .view-head h1')?.innerText === 'Discover' && document.activeElement?.id === 'search-input'", 3_000));
  await app.eval("document.activeElement?.blur?.()");
  await app.api("/api/player/pause", PUT());
}

// ---------------------------------------------------------------- devices

/** The second device is an Android phone in Chrome: it names itself "Android phone · Chrome". */
const ANDROID_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36";

/**
 * Two devices on one account (two browser contexts, so two device ids). Exactly one plays: the
 * other's buttons drive it, "Listen here" moves the music, and the device list moves it back.
 */
/** The playback log's lines (web/src/playback-log.ts): what the engine did, and why. */
const playbackLog = "(window.mousaPlaybackLog ? window.mousaPlaybackLog() : '')";

/**
 * What used to stop the music for good (docs/PLAYBACK.md). The system pausing the audio and
 * starting it again by itself — a call, an earbud out and back in: the element is paused and
 * played here directly, as the system does it, past the app. And the server out of reach when a
 * song ends: the songs fetched ahead play from memory, and the one after them is waited for.
 */
async function interruptions({ app }: Ctx): Promise<void> {
  section("interruptions (what must not stop the music)");
  await resetPlayer(app);
  await openLibrary(app);
  await app.clickNth("#view .track-row", 0);
  if (!check("a song plays", (await app.playerIs("s.isPlaying && s.queueIndex === 0")) && (await app.audioIs("!a.paused && a.currentTime > 0.3")))) return;

  // ---- the system pauses, and resumes
  await app.eval(`document.querySelector('audio').pause();`);
  check("a pause the system made is a pause on the server too", await app.playerIs("!s.isPlaying"));
  await app.eval(`void document.querySelector('audio').play();`);
  check("the system starting it again is a resume, on the server too", await app.playerIs("s.isPlaying"));
  // (what it used to do: the next frame from the server, still saying "paused", stopped it again)
  await Bun.sleep(1500);
  check("…and the music stays on", (await app.audioIs("!a.paused", 2_000)) && (await app.playerIs("s.isPlaying", 2_000)));

  // ---- a short call: over before the server has heard of it
  await app.eval(`const a = document.querySelector('audio'); a.pause(); setTimeout(() => void a.play(), 1);`);
  await Bun.sleep(1500);
  check("a call over in a moment does not leave the music stopped", (await app.audioIs("!a.paused", 2_000)) && (await app.playerIs("s.isPlaying", 2_000)));

  // ---- a call that takes the network with it
  await app.session.send("Network.enable");
  const network = (offline: boolean) =>
    app.session.send("Network.emulateNetworkConditions", { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await network(true);
  try {
    await app.eval(`document.querySelector('audio').pause();`);
    await Bun.sleep(1000);
  } finally {
    await network(false);
  }
  check("paused by a call with the network gone, the music does not start by itself when that is back", await app.playerIs("!s.isPlaying", 12_000));
  await Bun.sleep(1500);
  check("…and stays paused", await app.audioIs("a.paused", 500));
  await app.click('#playerbar [data-action="toggle"]');
  check("…until play is pressed", (await app.audioIs("!a.paused", 8_000)) && (await app.playerIs("s.isPlaying", 8_000)));

  // ---- the server out of reach at the end of a song
  const queue = (await app.api<any>("/api/player")).queue as { index: number; track: FixtureTrack }[];
  if (queue.length < 4) {
    note("fewer than 4 songs in the library: the outage at the end of a song is not checked");
    return;
  }
  const [, second, third, fourth] = queue.map((item) => item.track.id) as [number, number, number, number];
  const fetched = (id: number) => `${playbackLog}.includes('prefetch-ready track=${id} ')`;
  if (!check("while a song plays, the two after it are fetched into memory", (await app.is(fetched(second), 30_000)) && (await app.is(fetched(third), 30_000)))) return;
  await app.click('#playerbar [data-action="next"]');
  await app.audioIs("a.src.startsWith('blob:') && !a.paused && Number.isFinite(a.duration)");
  // …and now the network goes, before the song after those is fetched too
  await app.session.send("Network.enable");
  const offline = (off: boolean) =>
    app.session.send("Network.emulateNetworkConditions", { offline: off, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await offline(true);
  try {
    const toTheEnd = `const a = document.querySelector('audio'); a.currentTime = Math.max(0, a.duration - 1);`;
    const title = (id: number) => queue.find((item) => item.track.id === id)?.track.title ?? "";
    await app.eval(toTheEnd);
    check(
      "offline, a song ends and the next one plays from memory",
      await app.is(`navigator.mediaSession?.metadata?.title === ${JSON.stringify(title(third))} && !document.querySelector('audio').paused`, 10_000),
    );
    await app.audioIs("a.src.startsWith('blob:') && a.currentTime > 0.3 && Number.isFinite(a.duration)");
    await app.eval(toTheEnd);
    check(
      "the song after it is not on the device: the player waits on it instead of stopping, and says so",
      (await app.is(`${playbackLog}.includes('wait track=${fourth} ')`, 10_000)) &&
        (await app.is(`/goes on by itself/.test(document.getElementById('netbar')?.innerText ?? '')`, 4_000)) &&
        (await app.is(`navigator.mediaSession?.playbackState === 'playing'`, 2_000)),
    );
  } finally {
    await offline(false);
  }
  check(
    "the server back, the music goes on by itself — and the server hears where it is",
    (await app.audioIs("!a.paused && a.currentTime > 0.3", 20_000)) && (await app.playerIs(`s.isPlaying && s.track?.id === ${fourth}`, 15_000)),
  );
  check("…and the strip is gone", await app.is(`document.getElementById('netbar')?.classList.contains('hidden')`, 8_000));
}

async function devices({ browser, app, tracks }: Ctx): Promise<void> {
  section("devices (one plays, the others are remote controls)");
  if (!LOGIN_REQUIRED) {
    note("a guest server: a second browser would be another guest, not this account's other device — skipped");
    return;
  }
  const context = await browser.newContext();
  try {
    const phone = new Page(browser, await browser.newPage(`${BASE}/`, { context, width: 390, height: 844, mobile: true, userAgent: ANDROID_UA }));
    if (!check("a second device signs in to the same account", await signInThroughPage(phone, E2E_EMAIL, E2E_PASSWORD))) return;
    await phone.ready();
    const deviceId = (page: Page) => page.eval<string>("return localStorage.getItem('mousa.deviceId')");
    const appId = await deviceId(app);
    const phoneId = await deviceId(phone);
    check("each browser is a device of its own", !!appId && !!phoneId && appId !== phoneId, `${appId} / ${phoneId}`);

    // the laptop plays, claiming it the way its own play button does
    const listedName = (await app.api<any>("/api/player")).devices?.find((d: any) => d.id === appId)?.name ?? "Laptop";
    const as = `{ 'Content-Type': 'application/json', 'X-Mousa-Device': ${JSON.stringify(appId)}, 'X-Mousa-Device-Name': ${JSON.stringify(encodeURIComponent(listedName))} }`;
    await app.eval(`await fetch('/api/player/play', { method: 'PUT', headers: ${as}, body: JSON.stringify({ trackIds: ${JSON.stringify(tracks.slice(0, 5).map((t) => t.id))} }) });
      await fetch('/api/player/transfer', { method: 'PUT', headers: ${as}, body: '{"play":true}' });`);
    const SILENT = "a.paused && !a.getAttribute('src')";
    check("the device that plays is heard", await app.audioIs("!a.paused", 12_000));
    const laptopName = (await app.api<any>("/api/player")).activeDevice?.name ?? "";
    const bar = await phone.is(
      `(() => { const b = document.querySelector('#playerbar .connect-bar'); return !!b && !b.classList.contains('hidden') && b.querySelector('.connect-name')?.textContent === ${JSON.stringify(laptopName)}; })()`,
      12_000,
    );
    check(`…the other stays silent and says "Playing on ${laptopName}"`, bar && (await phone.audioIs(SILENT, 5_000)), await phone.text("#playerbar .connect-bar"));

    // the phone as a remote control: its play button drives the laptop, never its own audio
    await phone.eval("window.__heard = 0; document.querySelector('audio').addEventListener('playing', () => window.__heard++);");
    await phone.click('#playerbar [data-action="toggle"]');
    const paused = await app.audioIs("a.paused", 12_000);
    await phone.click('#playerbar [data-action="toggle"]');
    const resumed = await app.audioIs("!a.paused", 12_000);
    check("the phone's play button pauses and resumes the laptop", paused && resumed);
    await Bun.sleep(500); // for anything the presses set off to land
    check("…without a sound from the phone itself", await phone.eval<boolean>(`const a = document.querySelector('audio'); return ${SILENT} && window.__heard === 0;`));

    await phone.click("#playerbar .connect-here");
    const phonePlays = await phone.audioIs("!a.paused", 12_000);
    check("Listen here moves the music to the phone, and the laptop stops", phonePlays && (await app.audioIs("a.paused", 12_000)));
    eq("…the server names the phone as the device that plays", (await app.api<any>("/api/player")).activeDevice?.id, phoneId);
    check("…and the laptop says where it plays now", await app.is("!document.querySelector('#playerbar .connect-bar').classList.contains('hidden')", 8_000));

    await phone.click('#playerbar [data-action="devices"]');
    const row = `#modal .device-row[data-device-id=${JSON.stringify(appId)}]`;
    const listed = await phone.is(`!!document.querySelector(${JSON.stringify(row)})`, 8_000);
    if (listed) await phone.click(row);
    check(
      "picking the laptop in the phone's device list moves the music back",
      listed && (await app.audioIs("!a.paused", 12_000)) && (await phone.audioIs(SILENT, 12_000)),
    );
  } finally {
    await browser.closeContext(context);
  }
  await app.api("/api/player/pause", PUT());
}

// ---------------------------------------------------------------- phones and tablets

const SHEET = "document.querySelector('#playerbar').classList.contains('np-expanded')";
const QUEUE = "document.querySelector('.drawer').classList.contains('open')";

/** What of the player bar and the bottom tabs is on screen, inside the viewport. */
function measure(page: Page): Promise<any> {
  return page.eval<any>(`const visible = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1 && r.left >= -1;
    };
    return {
      queue: visible('#playerbar [data-action="toggle-queue"]'),
      mute: visible('#playerbar [data-action="toggle-mute"]'),
      devices: visible('#playerbar [data-action="devices"]'),
      volume: visible('#playerbar #volume'),
      title: visible('#playerbar .pb-title'),
      play: visible('#playerbar [data-action="toggle"]'),
      seek: visible('#playerbar #seek'),
      tabs: [...document.querySelectorAll('#tabbar .tab')].filter((t) => { const r = t.getBoundingClientRect(); return r.width > 0 && r.bottom <= innerHeight + 1; }).map((t) => t.dataset.view),
      overflow: document.documentElement.scrollWidth > innerWidth + 1,
      overlap: document.querySelector('.shell').getBoundingClientRect().bottom > document.querySelector('#playerbar').getBoundingClientRect().top + 1,
    };`);
}

/**
 * A phone: bottom tabs and a mini player that opens Now Playing. The sheet is in the URL, so
 * back folds it (and the queue on top of it) away instead of leaving the app; a swipe across
 * the song changes track, in the mini player and on the sheet's cover.
 */
async function mobile({ browser, tracks }: Ctx): Promise<void> {
  section("phone and tablet layouts");
  const phone = new Page(browser, await browser.newPage(`${BASE}/`, { width: 390, height: 844, mobile: true, userAgent: ANDROID_UA }));
  await phone.ready();
  const layout = await measure(phone);
  eqJson("phone: the bottom tabs are on screen", layout.tabs, ["discover", "playlists", "friends", "messages"]);
  check(
    "phone: a mini player with the song, play and devices; nothing scrolls sideways or hides under it",
    layout.title && layout.play && layout.devices && !layout.overflow && !layout.overlap,
    JSON.stringify(layout),
  );

  // a playlist's page: up and down only, and a song's sheet goes away with a swipe down
  await phone.click('#tabbar [data-view="playlists"]');
  await phone.is("document.querySelector('#view [data-action=\"open-playlist\"]')", 5_000);
  await phone.click('#view [data-action="open-playlist"]');
  const listed = await phone.is("document.querySelector('#view .track-row [data-action=\"track-menu\"]')", 5_000);
  check(
    "phone: a playlist's page does not scroll sideways",
    listed && (await phone.eval<boolean>("const v = document.getElementById('view'); return v.scrollWidth <= v.clientWidth")),
  );
  await phone.click('#view .track-row [data-action="track-menu"]');
  await phone.is("document.querySelector('#modal.open .action-sheet')", 3_000);
  await Bun.sleep(300); // it slides up
  await phone.swipeDown("#modal .action-sheet", 220);
  check("phone: a swipe down closes a song's sheet", await phone.is("!document.querySelector('#modal').classList.contains('open')", 3_000));
  await phone.click('#tabbar [data-view="discover"]');

  await phone.click("#playerbar .pb-left");
  const sheet = await phone.is(SHEET, 5_000);
  await Bun.sleep(450); // it slides up
  const opened = await measure(phone);
  check("phone: tapping it opens Now Playing, with queue, mute, play and seek", sheet && opened.queue && opened.mute && opened.play && opened.seek, JSON.stringify(opened));
  eq("phone: …and puts it in the URL", await phone.eval<string>("return location.hash"), "#now-playing");
  await phone.click('#playerbar [data-action="toggle-queue"]');
  await phone.is(QUEUE, 3_000);
  await phone.eval("history.back()");
  check("phone: back closes the queue first, the sheet stays", (await phone.is(`!(${QUEUE})`, 3_000)) && (await phone.eval<boolean>(`return ${SHEET}`)));
  await phone.eval("history.back()");
  check("phone: back again closes the sheet, staying in the app", await phone.is(`!(${SHEET}) && location.hash === '' && !!document.querySelector('#playerbar')`, 3_000));
  await phone.click("#playerbar .pb-left");
  await phone.is(SHEET, 5_000);
  await phone.click('#playerbar [data-action="np-close"]');
  check("phone: the chevron closes it too, and clears the URL", await phone.is(`!(${SHEET}) && location.hash === ''`, 3_000));

  // swipes: three songs in list order, the middle one playing
  const songs = tracks.slice(0, 3);
  const ids = songs.map((t) => t.id);
  await phone.api("/api/player/repeat", PUT({ mode: "off" }));
  await phone.api("/api/player/autoplay", PUT({ enabled: false }));
  await phone.api("/api/player/play", PUT({ trackIds: ids, startIndex: 1, shuffle: false }));
  await phone.is(`document.querySelector('#playerbar > .pb-left .pb-title')?.innerText === ${JSON.stringify(songs[1]!.title)}`, 6_000);
  const settled = () => phone.is("!document.querySelector('.pb-stage') && !document.querySelector('#playerbar').classList.contains('swiping')", 5_000);

  await phone.swipe("#playerbar > .pb-left", 0.85, 0.1);
  check("phone: a swipe left across the mini player plays the next song", await phone.playerIs(`s.track?.id === ${ids[2]}`));
  check(
    "phone: …the slide gives way to the real bar, showing that song, without opening Now Playing",
    (await settled()) && !(await phone.eval<boolean>(`return ${SHEET}`)) && (await phone.text("#playerbar > .pb-left .pb-title")) === songs[2]!.title,
  );
  // past the previous button's restart window: a swipe back is still the previous song
  await phone.api("/api/player/seek", PUT({ positionMs: 5_000 }));
  await phone.playerIs("s.positionMs >= 4000", 3_000);
  await phone.swipe("#playerbar > .pb-left", 0.15, 0.9);
  check("phone: a swipe right goes back to the previous song, even 5 s into this one", await phone.playerIs(`s.track?.id === ${ids[1]}`));
  await settled();
  await phone.swipe("#playerbar > .pb-left", 0.6, 0.5);
  check("phone: a short drag springs back and changes nothing", (await settled()) && (await phone.playerIs(`s.track?.id === ${ids[1]}`, 1_000)));

  await Bun.sleep(400); // a tap right after a swipe is ignored
  await phone.click("#playerbar .pb-left");
  await phone.is(SHEET, 5_000);
  await Bun.sleep(450); // it slides up
  await phone.swipe("#playerbar .pb-left > .art", 0.9, 0.05);
  check(
    "phone: a swipe across Now Playing's cover plays the next song, the sheet staying open",
    (await phone.playerIs(`s.track?.id === ${ids[2]}`)) && (await phone.eval<boolean>(`return ${SHEET}`)),
  );
  // the last song, repeat off: nothing that way
  await settled();
  await phone.swipe("#playerbar .pb-left > .art", 0.9, 0.05);
  check("phone: at the end of the queue a swipe springs back", (await settled()) && (await phone.playerIs(`s.track?.id === ${ids[2]}`, 1_000)));

  // back at the root while it plays here: an installed app would close (and the music stop),
  // so the guard entry catches it — Friends steps out to Discover, and Discover stays put. The page
  // opened on about:blank: a back that got through would leave this document (and its mark).
  // (The list above was started by a script, on no device: "Tap to listen here" brings it here,
  // under the open sheet — the back that closes the sheet leaves the guard in its place.)
  await phone.click("#playerbar .listen-here");
  await phone.audioIs("!a.paused", 5_000);
  await phone.eval("history.back(); window.__stayed = true;");
  await phone.is(`!(${SHEET})`, 3_000);
  await phone.click('#tabbar [data-view="friends"]');
  const playing = "!document.querySelector('audio').paused && window.__stayed === true";
  await phone.eval("history.back()");
  check("phone: while it plays, back at the root goes to Discover instead of leaving, the music playing on", await phone.is(`document.body.dataset.view === 'discover' && ${playing}`, 3_000));
  await phone.eval("history.back()");
  check(
    "phone: …and on Discover it stays in the app, saying how to leave",
    (await phone.waitForToast("go to your home screen", 3_000)) && (await phone.is(`history.state?.mousaGuard === true && ${playing}`, 3_000)),
  );
  await phone.api("/api/player/pause", PUT());
  await phone.close();

  // a tablet: the desktop player bar, no bottom tabs
  const tablet = new Page(browser, await browser.newPage(`${BASE}/`, { width: 768, height: 1024, mobile: true }));
  await tablet.ready();
  const wide = await measure(tablet);
  check(
    "tablet: the full player bar (queue, mute, play, seek, volume), no bottom tabs, nothing scrolls sideways",
    wide.queue && wide.mute && wide.play && wide.seek && wide.volume && wide.tabs.length === 0 && !wide.overflow && !wide.overlap,
    JSON.stringify(wide),
  );
  await tablet.close();
}

// ---------------------------------------------------------------- two tabs

/** Two tabs of one browser are one device: only one of them may make the sound. */
async function tabs({ browser, app }: Ctx): Promise<void> {
  section("two tabs");
  await resetPlayer(app);
  await openLibrary(app);
  await app.clickNth("#view .track-row", 0);
  await app.audioIs("!a.paused && a.currentTime > 0");
  const second = new Page(browser, await browser.newPage(`${BASE}/`));
  await second.ready();
  check("a second tab shows what plays, and says where", await second.is("document.querySelector('.connect-bar:not(.hidden) .connect-name')?.textContent === 'another tab'", 5_000));
  await Bun.sleep(1200);
  check("…without playing it too", (await second.audioIs("a.paused", 1_000)) && (await app.audioIs("!a.paused", 1_000)));

  await second.key("ArrowRight");
  check("next pressed there: the music moves to that tab", await second.audioIs("!a.paused && a.currentTime > 0"));
  check("…and the first one falls silent", await app.audioIs("a.paused", 3_000));
  check("…showing the same song, playing", await app.is("document.querySelector('.connect-bar:not(.hidden) .connect-name')?.textContent === 'another tab'", 3_000));

  await app.click('#playerbar [data-action="listen-here"]');
  check("Listen here brings it back", (await app.audioIs("!a.paused && a.currentTime > 0")) && (await second.audioIs("a.paused", 3_000)));

  await app.api("/api/player/pause", PUT());
  await app.playerIs("!s.isPlaying");
  await second.click('#playerbar [data-action="toggle"]');
  check("play pressed in the other tab plays there", (await second.audioIs("!a.paused")) && (await app.audioIs("a.paused", 3_000)));

  // (a page's first seconds are taken for a reload, which goes on playing)
  await Bun.sleep(1000);
  await second.close();
  check("closing the tab that plays pauses the music, instead of starting it in the other", (await app.playerIs("!s.isPlaying", 6_000)) && (await app.audioIs("a.paused", 1_000)));
  await app.click('#playerbar [data-action="toggle"]');
  check("…and play goes on here", await app.audioIs("!a.paused"));

  await app.reload();
  await app.ready();
  await Bun.sleep(1500);
  check("a reload of the only tab does not count as closing it", await app.playerIs("s.isPlaying", 1_000));
  await app.api("/api/player/pause", PUT());
}

// ---------------------------------------------------------------- search, undo, moving songs, the keyboard, the sleep timer

async function extras({ browser, app, tracks }: Ctx): Promise<void> {
  section("search, undo, moving songs, keyboard, sleep timer");
  await resetPlayer(app);
  const wantedTrack = tracks[1] as FixtureTrack;

  await app.key("/");
  await app.waitFor("document.activeElement?.id === 'search-input'", 5_000);
  await app.type("#search-input", wantedTrack.title.toUpperCase());
  check(
    "search lists the library's own songs first",
    await app.is(`document.querySelector('#view .track-row')?.dataset.id === '${wantedTrack.id}' && document.querySelector('#view h2')?.innerText === 'In your library'`, 5_000),
  );
  await app.eval("document.activeElement?.blur?.()");
  await app.type("#search-input", "");

  // a playlist of four songs, in the library's order
  const ids = tracks.slice(0, 4).map((track) => track.id);
  const playlist = await app.api<any>("/api/playlists", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: uniqueName("E2E move") }) });
  createdPlaylists.add(playlist.id);
  await app.api(`/api/playlists/${playlist.id}/tracks`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trackIds: ids }) });
  const orderIs = (page: Page, order: number[]) =>
    page.is(
      `fetch('/api/playlists/${playlist.id}').then((r) => r.json()).then((p) => JSON.stringify(p.tracks.map((t) => t.id)) === '${JSON.stringify(order)}') && JSON.stringify([...document.querySelectorAll('#view .track-row')].map((r) => Number(r.dataset.id))) === '${JSON.stringify(order)}'`,
      5_000,
    );
  const openIt = async (page: Page) => {
    await page.reload();
    await page.ready();
    if (await page.eval<boolean>("return matchMedia('(max-width: 767px)').matches")) await page.click('#tabbar [data-view="playlists"]');
    await page.waitFor(`document.querySelector('[data-action="open-playlist"][data-id="${playlist.id}"]')`, 5_000);
    await page.click(`[data-action="open-playlist"][data-id="${playlist.id}"]`);
    await page.waitFor("document.querySelectorAll('#view .track-row.draggable').length === 4", 5_000, "the playlist's rows");
  };
  await openIt(app);
  const [a, b, c, d] = ids as [number, number, number, number];
  await app.drag("#view .track-row .col-main", 3, "#view .track-row", 0);
  check("a playlist's song dragged with the mouse moves", await orderIs(app, [d, a, b, c]));
  check("…without playing it", await app.playerIs("!s.isPlaying", 500));

  await app.clickNth('#view [data-action="remove-from-playlist"]', 1);
  const removed = await orderIs(app, [d, b, c]);
  check("a song taken off a playlist says so, with Undo", removed && (await app.waitForToast("Removed", 3_000)));
  await app.click('[data-action="toast-action"]');
  check("Undo puts it back where it was", await orderIs(app, [d, a, b, c]));

  const context = await browser.newContext();
  const phone = new Page(browser, await browser.newPage(`${BASE}/`, { context, width: 390, height: 844, mobile: true, userAgent: ANDROID_UA }));
  if (LOGIN_REQUIRED) await signInThroughPage(phone, E2E_EMAIL, E2E_PASSWORD);
  await phone.ready();
  await openIt(phone);
  // (scrolled to the end, and not onto the last row: near an edge the list scrolls by itself)
  await phone.eval("document.getElementById('view').scrollTop = 9999");
  await phone.touchDrag("#view .track-row .queue-grip", 0, "#view .track-row", 2);
  check("on a phone it moves by its grip", await orderIs(phone, [a, d, b, c]));
  await phone.close();
  await browser.closeContext(context);

  // the queue: taken out, put back
  await app.api("/api/player/play", PUT({ trackIds: ids }));
  await app.key("q");
  await app.waitFor("document.querySelectorAll('#queue .queue-row.upcoming').length === 3", 5_000, "three songs coming up");
  await app.clickNth('#queue [data-action="remove-queue"]', 1);
  const gone = await app.playerIs("s.queue.length === 3");
  await app.is("document.querySelector('[data-action=\"toast-action\"]')", 3_000);
  await app.click('[data-action="toast-action"]');
  check("Undo works in the queue too", gone && (await app.playerIs(`JSON.stringify(s.playOrder.map((i) => s.queue.find((q) => q.index === i).track.id)) === '${JSON.stringify(ids)}'`)));
  await app.key("Escape");

  // the keyboard
  await openIt(app);
  await app.eval("document.querySelectorAll('#view .track-row .row-play')[0].focus()");
  await app.key("Tab");
  check("Tab goes on from a row's play button", await app.is("document.activeElement !== document.body && !!document.activeElement.closest('#view .track-row')", 2_000));
  await app.eval("document.querySelectorAll('#view .track-row')[1].querySelector('.row-more').focus()");
  for (let i = 0; i < 12 && !(await app.eval<boolean>("return document.activeElement === document.querySelectorAll('#view .track-row')[2].querySelector('.row-play')")); i++) await app.key("Tab");
  await app.key(" ");
  check("space on a row's play button plays that song, not the player's button", await app.playerIs(`s.isPlaying && s.track.id === ${b}`));
  check("shuffle says whether it is on", (await app.eval<string>("return document.querySelector('[data-action=\"toggle-shuffle\"]').getAttribute('aria-pressed')")) === "false");

  // a dialog holds the focus, and gives it back
  await app.eval("document.querySelector('#playerbar [data-action=\"devices\"]').focus()");
  await app.key("Enter");
  const inside = await app.is("document.querySelector('#modal.open')?.contains(document.activeElement)", 3_000);
  for (let i = 0; i < 8; i++) await app.key("Tab");
  check("a dialog takes the focus and Tab stays in it", inside && (await app.is("document.querySelector('#modal.open')?.contains(document.activeElement)", 1_000)));
  await app.key("Escape");
  check("closing it gives the focus back", await app.is("document.activeElement?.dataset.action === 'devices'", 2_000));

  // the sleep timer, from the menu of the song that plays
  await app.rightClick("#playerbar .pb-title");
  await app.waitFor("document.querySelector('#ctxmenu [data-action=\"sleep-timer\"]')", 3_000, "the sleep timer in the menu");
  await app.click('#ctxmenu [data-action="sleep-timer"]');
  await app.waitFor("document.querySelector('#modal.open [data-action=\"set-sleep\"]')", 3_000);
  const choice = await app.eval<number>("return document.querySelector('#modal [data-action=\"set-sleep\"]').getBoundingClientRect().height");
  check("the sleep timer's choices are a list of normal rows", choice >= 36 && choice <= 60, `${choice}px high`);
  await app.click('#modal [data-minutes="track"]');
  await app.playerIs("s.sleepAfterTrack");
  await app.waitForToast("when this song ends", 3_000);
  await app.api("/api/player/seek", PUT({ positionMs: 37_000 }));
  check("\"End of this song\" stops there", (await app.playerIs(`!s.isPlaying && !s.sleepAfterTrack && s.track.id === ${b}`, 10_000)) && (await app.audioIs("a.paused", 2_000)));
  await app.click('#playerbar [data-action="toggle"]');
  check("…and play goes on with the next one", await app.playerIs(`s.isPlaying && s.track.id === ${c}`));
  await app.api("/api/player/pause", PUT());
}

// ---------------------------------------------------------------- the first-run tour

async function tips({ browser, app }: Ctx): Promise<void> {
  section("tips");
  const context = await browser.newContext();
  const page = new Page(browser, await browser.newPage(`${BASE}/`, { context, tips: true }));
  if (LOGIN_REQUIRED) await signInThroughPage(page, E2E_EMAIL, E2E_PASSWORD);
  await page.ready();
  const card = "document.querySelector('.tour-card.is-on')";
  // the account has listened to songs by now: nobody new
  await Bun.sleep(2500);
  check("an account that has been used is not shown the tips", !(await page.eval<boolean>(`return !!${card}`)));
  const before = await app.api<any>("/api/player");
  await page.click("#account .account-chip");
  await page.waitFor("document.querySelector('[data-action=\"show-tips\"]')", 5_000, "Show tips again");
  await page.click('[data-action="show-tips"]');
  check("the account dialog shows them again", await page.is(`${card}?.textContent.includes('Find anything')`, 5_000));
  await page.key("ArrowRight");
  check("→ turns the page", await page.is(`${card}?.textContent.includes('Bring your playlists')`, 5_000));
  check("…and leaves the song alone", (await page.api<any>("/api/player")).queueIndex === before.queueIndex);
  await page.key("Escape");
  check("Escape closes them", await page.is(`!${card}`, 3_000));
  await page.close();
  await browser.closeContext(context);
}

// ---------------------------------------------------------------- sign out

async function signOut({ app }: Ctx): Promise<void> {
  section("sign out");
  if (!LOGIN_REQUIRED) {
    note("a guest server: there is no account to sign out of");
    return;
  }
  await app.click('#account [data-action="sign-out"]');
  if (!check("signing out returns to the sign-in page", await app.is(GATE, 15_000))) return;
  const out = await screenState(app);
  check("…with nothing of the account left on screen, and the music stopped", out.app.length === 0 && out.drawn === 0 && out.audioIdle, JSON.stringify(out));
  eq("…and the server no longer serves this browser", await app.status("/api/player"), 401);
}

// ---------------------------------------------------------------- console

function consoleHealth(browser: Browser): void {
  section("console");
  // The app logs nothing of its own on the happy paths; the only console noise it can make
  // is a playback complaint (no audio device under --mute-audio), which is expected here.
  const unexpected = browser.errors.filter((line) => !/playback error|NotAllowedError|\[mousa\]/.test(line));
  eq("the client never threw or logged an error", unexpected.length, 0);
  if (unexpected.length > 0) console.log(unexpected.slice(0, 5).map((l) => `      ${l}`).join("\n"));
  const statuses = [...new Set(browser.networkErrors.map((l) => /status of (\d+)/.exec(l)?.[1]).filter(Boolean))];
  // (by design: the wrong password, the deleted playlist checked for, and signing out)
  if (statuses.length > 0) note(`HTTP failures logged: ${statuses.sort().join(", ")}`);
}

// ---------------------------------------------------------------- entry

// (slow-link.test.ts drives the browser with the same classes)
if (import.meta.main) {
  try {
    await main();
  } catch (err) {
    console.error(`\ne2e aborted: ${(err as Error).message}\n${(err as Error).stack ?? ""}`);
    process.exit(1);
  }
}
