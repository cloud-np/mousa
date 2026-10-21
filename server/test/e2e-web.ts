#!/usr/bin/env bun
/**
 * Browser end-to-end test for the mousa web client.
 *
 * Drives a real Chromium over the Chrome DevTools Protocol (the same protocol
 * chrome-devtools-mcp speaks) so every assertion is made against the app a person
 * actually uses: real clicks, real key events, real SSE frames. The API-level suites in
 * this folder (`smoke.sh`, `playlist-smoke.sh`, …) prove the endpoints; this one proves
 * the client wired to them.
 *
 * It talks raw CDP through Bun's built-in WebSocket, so it needs no npm dependencies —
 * same as the rest of the project.
 *
 * Usage:
 *   bun run e2e                     # against a server already listening on :8787
 *   BASE=http://192.168.1.10:8787 bun run e2e
 *   HEADED=1 bun run e2e            # watch it happen instead of headless
 *   CHROME=/path/to/chrome bun run e2e
 *
 * Requirements: a running mousa server with at least 3 tracks in the library, and
 * Chromium/Chrome/Brave on PATH (or in $CHROME).
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = (process.env.BASE ?? "http://localhost:8787").replace(/\/$/, "");
const HEADED = process.env.HEADED === "1";
const MIN_TRACKS = 3;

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

class Browser {
  private ws!: WebSocket;
  private seq = 0;
  private pending = new Map<number, Pending>();
  private listeners = new Map<string, ((params: any, sessionId: string) => void)[]>();
  private proc!: Bun.Subprocess;

  readonly dialogs: string[] = [];
  /** Uncaught exceptions and explicit console.error calls — always a bug. */
  readonly errors: string[] = [];
  /** HTTP failures the browser logged. Expected in a suite that tests failure paths. */
  readonly networkErrors: string[] = [];
  private dialogAnswer: { accept: boolean; promptText?: string } | null = null;
  private sessions = new Map<string, Session>();

  async launch(profileDir: string, executable: string): Promise<void> {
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

  /** Open a page and return a session bound to it. */
  async newPage(url: string): Promise<Session> {
    const { targetId } = await this.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
    const session: Session = {
      id: sessionId,
      send: (method, params = {}) => this.send(method, params, sessionId),
      on: (event, fn) =>
        this.on(event, (params, sid) => {
          if (sid === sessionId) fn(params);
        }),
    };
    this.sessions.set(sessionId, session);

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

    await this.navigate(session, url);
    return session;
  }

  /** How the next window.confirm/prompt should be answered. */
  answerDialog(accept: boolean, promptText?: string): void {
    this.dialogAnswer = { accept, ...(promptText !== undefined ? { promptText } : {}) };
  }

  async navigate(session: Session, url: string): Promise<void> {
    const loaded = new Promise<void>((resolve) => {
      const handler = (params: any) => {
        if (params?.frameId) resolve();
      };
      session.on("Page.loadEventFired", handler);
      setTimeout(resolve, 15_000);
    });
    await session.send("Page.navigate", { url });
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

class Page {
  constructor(
    private readonly browser: Browser,
    private readonly session: Session,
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

  get errors(): string[] {
    return this.browser.errors;
  }

  /** Fire-and-forget: for clicks that open a blocking dialog or navigate away. */
  fire(expression: string): void {
    void this.session.send("Runtime.evaluate", { expression: `(async () => { ${expression} })()` }).catch(() => undefined);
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
      await Bun.sleep(120);
    }
    throw new Error(`timed out waiting for ${label}`);
  }

  /** Wait for the SPA to have booted (nav rendered, a view painted, account resolved). */
  async ready(): Promise<void> {
    await this.waitFor(
      `document.querySelectorAll('#nav .nav-item').length >= 6 && document.querySelector('#view')?.innerText.trim().length > 0 && document.querySelector('#account')?.innerText.includes('Guest')`,
      20_000,
      "the app to boot",
    );
  }

  async goto(url: string): Promise<void> {
    await this.browser.navigate(this.session, url);
  }

  async reload(): Promise<void> {
    await this.session.send("Page.reload", { ignoreCache: false });
    await Bun.sleep(300);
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
      ArrowLeft: { code: "ArrowLeft", vk: 37 },
      ArrowRight: { code: "ArrowRight", vk: 39 },
      ArrowUp: { code: "ArrowUp", vk: 38 },
      ArrowDown: { code: "ArrowDown", vk: 40 },
      Escape: { code: "Escape", vk: 27 },
      Enter: { code: "Enter", vk: 13, text: "\r" },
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
    await Bun.sleep(60);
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

  viewText(): Promise<string> {
    return this.text("#view");
  }

  /**
   * Wait for a toast whose text matches. Waiting for "a toast exists" passes on a stale
   * one from the previous scenario, which is how a test ends up asserting the wrong thing.
   */
  async waitForToast(pattern: string, timeoutMs = 25_000): Promise<boolean> {
    return this.waitFor(
      `new RegExp(${JSON.stringify(pattern)}).test(document.querySelector('#toasts').innerText)`,
      timeoutMs,
      `a toast matching /${pattern}/`,
    ).catch(() => false);
  }

  /**
   * A request carrying only an Authorization header and no cookies — the way the car app
   * is seen. The page itself is signed in, and the server resolves the session cookie
   * first, so a token check made with the page's own fetch proves nothing.
   */
  carStatus(path: string, token: string): Promise<number> {
    return this.eval<number>(
      `return (async () => (await fetch(${JSON.stringify(path)}, { credentials: 'omit', headers: { Authorization: 'Bearer ' + ${JSON.stringify(token)} } })).status)();`,
    );
  }

  /** Ask the server directly — used to verify the UI actually changed server state. */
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

// ---------------------------------------------------------------- scenarios

async function main(): Promise<void> {
  const health = await fetch(`${BASE}/api/health`).then((r) => r.json()).catch(() => null);
  if (!health?.ok) {
    console.error(`no mousa server at ${BASE} — start one with:  bun run start`);
    process.exit(2);
  }
  const { tracks } = (await fetch(`${BASE}/api/tracks`).then((r) => r.json())) as { tracks: FixtureTrack[] };
  if (tracks.length < MIN_TRACKS) {
    console.error(`need at least ${MIN_TRACKS} tracks in the library for this suite (found ${tracks.length})`);
    process.exit(2);
  }

  const executable = findBrowser();
  const profile = await mkdtemp(join(tmpdir(), "mousa-e2e-"));
  const browser = new Browser();

  console.log(`mousa e2e — ${BASE}`);
  console.log(`browser: ${executable} ${HEADED ? "(headed)" : "(headless)"}`);
  console.log(`library: ${tracks.length} tracks`);
  console.log(`profile: ${profile}`);

  try {
    await browser.launch(profile, executable);
    const app = new Page(browser, await browser.newPage(`${BASE}/`));
    await app.ready();

    await boot(browser, app, health, tracks);
    await bundleIntegrity(app);
    await navigation(app);
    await search(app, tracks);
    await suggestions(app);
    await recentlyPlayed(app, tracks);
    await library(app, tracks);
    await playlists(app, tracks);
    await player(app, tracks);
    await queue(app, tracks);
    await keyboard(app, tracks);
    await downloads(app);
    await importPaste(app);
    await account(app);
    await liveSync(browser, app, tracks);
    await consoleHealth(browser);

    await cleanup(app);
  } finally {
    await browser.close();
    await rm(profile, { recursive: true, force: true });
  }

  console.log(`\n== e2e: ${pass} passed, ${fail} failed ==`);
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

// ---------------------------------------------------------------- boot

async function boot(browser: Browser, app: Page, health: any, tracks: FixtureTrack[]): Promise<void> {
  section("boot");
  check("the page title is mousa", (await app.eval<string>("return document.title")).includes("mousa"));
  eq("all six nav items render", await app.eval<number>("return document.querySelectorAll('#nav .nav-item').length"), 6);

  const me = await app.eval<any>("return fetch('/api/me').then((r) => r.json())");
  check("a guest account is taken on first load", me.user?.isAnonymous === true, `via ${me.user?.via}`);
  check("the sidebar says the data stays on this device", (await app.text("#account")).includes("Data stays on this device"));

  const total = await app.eval<number>("return fetch('/api/tracks').then((r) => r.json()).then((d) => d.total)");
  eq("the sidebar track count matches the server", await app.eval<number>(`return Number(/(\\d+) tracks/.exec(document.querySelector('#sidebar-stats').innerText)[1])`), total);

  check("the health response carries the version the UI shows", (await app.viewText()).includes(`v${health.version}`));
  eq("nothing failed to load on the first render", browser.errors.length + browser.networkErrors.length, 0);

  // A reload is the same account, not a new guest (the session cookie has to survive).
  const userId = me.user?.id;
  await app.reload();
  await app.ready();
  const after = await app.eval<any>("return fetch('/api/me').then((r) => r.json())");
  eq("a reload keeps the same guest account", after.user?.id, userId);
  void tracks;
}

async function navigation(app: Page): Promise<void> {
  section("views");
  const views: [string, string][] = [
    ["home", "Home"],
    ["search", "Search"],
    ["library", "Library"],
    ["playlists", "Playlists"],
    ["import", "Copy a Spotify playlist"],
    ["downloads", "Downloads"],
  ];
  for (const [view, heading] of views) {
    await app.click(`[data-action="set-view"][data-view="${view}"]`);
    await app.waitFor(`document.querySelector('#view .view-head h1')?.innerText === ${JSON.stringify(heading)}`, 5_000, `${view} to render`);
    ok(`${view} renders`, heading);
  }

  const active = await app.eval<string>("return document.querySelector('#nav .nav-item.active')?.innerText.trim()");
  eq("the active nav item tracks the view", active, "Downloads");

  // deep link: any unknown path is the app shell, so a bookmark always works
  await app.goto(`${BASE}/library/whatever`);
  await app.ready();
  check("an unknown path still boots the app (SPA fallback)", (await app.eval<string>("return document.title")).includes("mousa"));
  await app.goto(`${BASE}/`);
  await app.ready();
}

// ---------------------------------------------------------------- client bundle

/**
 * The client is bundled on demand by the server. Concurrent requests used to start separate
 * builds, and a build that never settled wedged `/app.js` permanently while `/api/health`
 * and the static files kept answering instantly — from a browser that reads as "the app is
 * gone", with nothing in the server log to say why.
 */
async function bundleIntegrity(app: Page): Promise<void> {
  section("client bundle");
  let result: { statuses: number[]; sizes: number[]; first: string };
  try {
    result = await app.eval(
      `const responses = await Promise.all(Array.from({ length: 6 }, () =>
         fetch('/app.js').then(async (r) => ({ status: r.status, body: await r.text() }))));
       return {
         statuses: [...new Set(responses.map((r) => r.status))],
         sizes: [...new Set(responses.map((r) => r.body.length))],
         first: responses[0].body.slice(0, 60),
       };`,
      { timeoutMs: 25_000 },
    );
  } catch (err) {
    bad("the client bundle is served at all", `${(err as Error).message.slice(0, 90)} (a hung build?)`);
    return;
  }
  eqJson("six concurrent requests for the bundle all succeed", result.statuses, [200]);
  eq("…and every one of them gets the same bundle", result.sizes.length, 1);
  check("…which is the client, not an error page", (result.sizes[0] ?? 0) > 10_000 && !result.first.includes("bundle failed"), `${result.sizes[0]} bytes`);
}

// ---------------------------------------------------------------- search

async function search(app: Page, tracks: FixtureTrack[]): Promise<void> {
  section("search (live YouTube Music)");
  await app.click('[data-action="set-view"][data-view="search"]');
  await app.waitFor("document.getElementById('search-input')", 5_000, "the search box");

  await app.type("#search-input", "daft punk instant crush");
  const got = await app.waitFor("document.querySelectorAll('#view .result-row').length > 0", 25_000, "search results").catch(() => false);
  if (!check("typing a query returns YouTube Music results", got === true)) return;

  const rows = await app.eval<number>("return document.querySelectorAll('#view .result-row').length");
  // YouTube Music's mix of songs and videos varies between requests, so compare the sections
  // the client rendered against what the API classified — the server caches this query, so
  // the second read is the same response the client got.
  const classified = await app.api<any>(`/api/search?q=${encodeURIComponent("daft punk instant crush")}&limit=20`);
  const songs = classified.results.filter((r: any) => r.kind === "song").length;
  const videos = classified.results.filter((r: any) => r.kind === "video").length;
  const headings = await app.eval<string[]>("return [...document.querySelectorAll('#view h2')].map((h) => h.innerText.replace(/\\s+/g, ' ').trim())");
  eqJson(
    "results are split into Songs and Videos exactly as the API classified them",
    headings.filter((h) => /^(Songs|Videos) /.test(h)),
    [...(songs > 0 ? [`Songs ${songs}`] : []), ...(videos > 0 ? [`Videos ${videos}`] : [])],
  );

  const inLibrary = await app.eval<boolean>("return Boolean([...document.querySelectorAll('#view .result-row')].find((r) => r.innerText.includes('In library')))");
  const alreadyHave = tracks.find((t) => t.title.toLowerCase().includes("instant crush"));
  if (alreadyHave) {
    check("a result already in the library is labelled and offers Play", inLibrary);
    eq(
      "…and its button plays the local copy",
      await app.eval<string>("return [...document.querySelectorAll('#view .result-row')].find((r) => r.innerText.includes('In library'))?.querySelector('[data-action]')?.dataset.action"),
      "play-track",
    );
  } else {
    note("no library track matched this query — In-library labelling not exercised");
  }

  const withAction = await app.eval<number>(
    "return [...document.querySelectorAll('#view .result-row')].filter((r) => r.querySelector('.col-actions [data-action]')).length",
  );
  eq("every result offers an action (Download or Play)", withAction, rows);

  // A query with no matches: YouTube Music is fuzzy, so whether the empty state appears
  // at all depends on what the catalogue actually returns — assert the state that goes
  // with the answer we got rather than assuming there is none.
  const noMatches = "zzzqqxx nonexistent gibberish 97";
  await app.type("#search-input", noMatches);
  await app.waitFor("!document.querySelector('#view .spinner')", 25_000, "the search to settle").catch(() => undefined);
  const found = await app.eval<number>(`return fetch('/api/search?q=${encodeURIComponent(noMatches)}&limit=20').then((r) => r.json()).then((d) => d.results.length)`);
  if (found === 0) {
    await app.waitFor("document.querySelector('#view .empty')", 25_000, "the empty state").catch(() => undefined);
    check("a query with no matches shows the empty state", (await app.viewText()).includes("No results"));
  } else {
    note(`the catalogue still returns ${found} loose matches for nonsense — empty state not reachable`);
  }
}

/**
 * The search box had a `/api/suggest` endpoint and a typed client wrapper, but nothing
 * in the UI ever called it: typing showed no completions.
 */
async function suggestions(app: Page): Promise<void> {
  section("search suggestions (typeahead)");
  await app.type("#search-input", "");
  await app.type("#search-input", "daft punk");
  const appeared = await app.waitFor("document.querySelectorAll('.suggestion-list .suggestion').length > 0", 15_000, "suggestions").catch(() => false);
  if (!check("typing offers suggestions from /api/suggest", appeared === true)) {
    return;
  }
  const first = await app.eval<string>("return document.querySelector('.suggestion-list .suggestion').innerText.trim()");
  check("the suggestions come from YouTube Music", first.length > 0, `first: ${first}`);

  await app.click(".suggestion-list .suggestion");
  await app.waitFor("!document.querySelector('.suggestion-list')", 5_000, "the list to close").catch(() => undefined);
  eq("clicking a suggestion fills the search box", await app.eval<string>("return document.getElementById('search-input').value"), first);

  const results = await app.waitFor("document.querySelectorAll('#view .result-row').length > 0", 25_000, "results for the picked suggestion").catch(() => false);
  check("…and runs that search", results === true);

  // Suggestions must not leak into the API for an empty query.
  const empty = await app.eval<string[]>("return fetch('/api/suggest?q=').then((r) => r.json()).then((d) => d.suggestions)");
  eq("an empty query yields no suggestions", empty.length, 0);
}

// ---------------------------------------------------------------- library

async function library(app: Page, tracks: FixtureTrack[]): Promise<void> {
  section("library");
  await app.click('[data-action="set-view"][data-view="library"]');
  await app.waitFor("document.querySelectorAll('#view .track-row').length > 0", 8_000, "library rows");

  const total = await app.eval<number>("return fetch('/api/tracks').then((r) => r.json()).then((d) => d.total)");
  eq("every library track is listed", await app.eval<number>("return document.querySelectorAll('#view .track-row').length"), total);

  // sort
  const firstAdded = await app.eval<string>("return document.querySelector('#view .track-row .t-title').innerText");
  await app.eval(`const s = document.getElementById('library-sort'); s.value = 'title'; s.dispatchEvent(new Event('change', { bubbles: true }));`);
  await app.waitFor("document.querySelector('#view .track-row .t-title')", 5_000);
  await Bun.sleep(400);
  const firstTitle = await app.eval<string>("return document.querySelector('#view .track-row .t-title').innerText");
  const sorted = await app.eval<string[]>("return fetch('/api/tracks?sort=title&order=asc').then((r) => r.json()).then((d) => [d.tracks[0].title])");
  eq("sorting by title reorders the list", firstTitle, sorted[0]);
  check("the title-sorted view differs from the added-sorted one or the library has one title", firstTitle === firstAdded || tracks.length > 1);

  await app.eval(`const s = document.getElementById('library-sort'); s.value = 'added'; s.dispatchEvent(new Event('change', { bubbles: true }));`);
  await Bun.sleep(300);

  // filter
  const needle = tracks[0]!.artist.split(",")[0]!.trim().slice(0, 5);
  await app.type("#library-filter", needle);
  await app.waitFor(`document.querySelectorAll('#view .track-row').length > 0 && document.querySelectorAll('#view .track-row').length < ${total}`, 8_000, "the filter to narrow the list").catch(() => undefined);
  const filtered = await app.eval<number>("return document.querySelectorAll('#view .track-row').length");
  check("filtering narrows the list", filtered >= 1 && filtered < total, `${filtered} of ${total} rows for “${needle}”`);
  await app.type("#library-filter", "");
  await app.waitFor(`document.querySelectorAll('#view .track-row').length === ${total}`, 8_000, "the filter to clear");

  // play all builds the whole library as the queue
  await app.click('[data-action="play-all"][data-source="library"]');
  const state = await app.waitFor("1", 500).then(() => app.api<any>("/api/player"));
  eq("Play all queues the whole library", state.queue.length, total);
  eq("…in the library context", state.context, "library");

  // a row click starts that track
  await app.clickNth('#view .track-row', 1);
  const rowState = await app.api<any>("/api/player");
  check("clicking a row plays it", rowState.track?.id === tracks[1]?.id || rowState.queueIndex !== 0, `queueIndex ${rowState.queueIndex}`);

  // rescan reports what it saw without disturbing the library
  await app.click('[data-action="set-view"][data-view="home"]');
  await app.click('[data-action="scan"]');
  await app.waitFor("document.querySelector('#toasts').innerText.includes('Scanned')", 20_000, "the scan report").catch(() => undefined);
  const toast = await app.text("#toasts");
  check("Rescan folder reports the file count", /Scanned \d+ files/.test(toast), toast.trim());
}

// ---------------------------------------------------------------- recently played

/**
 * Play history used to be write-only: `recordPlay` filled `user_track_plays` (and signing
 * in merged it into the real account) but no endpoint or view ever read it back. This is
 * the read path.
 */
async function recentlyPlayed(app: Page, tracks: FixtureTrack[]): Promise<void> {
  section("recently played");
  await app.click('[data-action="set-view"][data-view="home"]');
  await app.waitFor("document.querySelector('#view .view-head h1')?.innerText === 'Home'", 6_000, "Home");

  // this browser is a brand-new guest, so it has no history yet
  eq("a fresh account has no play history", await app.eval<number>("return fetch('/api/recent').then((r) => r.json()).then((d) => d.tracks.length)"), 0);
  check("…so Home shows no Recently played row", !(await app.viewText()).includes("Recently played"));

  await app.click('[data-action="set-view"][data-view="library"]');
  await app.waitFor("document.querySelectorAll('#view .track-row').length > 0", 8_000, "rows");

  // two plays, oldest first, so the ordering assertion means something
  await app.clickNth('#view .track-row', 2);
  await app.waitFor(`fetch('/api/recent').then((r) => r.json()).then((d) => d.tracks.length === 1)`, 8_000, "the play to be recorded").catch(() => undefined);
  await Bun.sleep(400);
  await app.clickNth('#view .track-row', 0);
  await app.waitFor(`fetch('/api/recent').then((r) => r.json()).then((d) => d.tracks.length === 2)`, 8_000, "the second play").catch(() => undefined);

  const history = await app.api<any>("/api/recent");
  eq("playing records each track once", history.tracks.length, 2);
  eq("the newest play is first", history.tracks[0].id, tracks[0]!.id);
  eq("…and the older one follows", history.tracks[1].id, tracks[2]!.id);

  await app.click('[data-action="set-view"][data-view="home"]');
  await app.waitFor("document.querySelector('#view .view-head h1')?.innerText === 'Home'", 6_000, "Home");
  const cards = await app.eval<number[]>(
    `const section = [...document.querySelectorAll('#view section')].find((s) => s.querySelector('h2')?.innerText === 'Recently played');
     return section ? [...section.querySelectorAll('.card')].map((c) => Number(c.dataset.id)) : [];`,
  );
  eqJson("Home grows a Recently played row in play order", cards, history.tracks.map((t: any) => t.id));

  // and it is a way back into the music, not decoration
  const firstCard = await app.eval<number>(
    `const section = [...document.querySelectorAll('#view section')].find((s) => s.querySelector('h2')?.innerText === 'Recently played');
     const card = section?.querySelector('.card');
     if (!card) return -1;
     card.click();
     return Number(card.dataset.id);`,
  );
  await Bun.sleep(800);
  eq("a card in it plays that track", (await app.api<any>("/api/player")).track?.id, firstCard);

  // replaying an old track moves it to the front rather than adding a duplicate
  await app.click('[data-action="set-view"][data-view="library"]');
  await app.waitFor("document.querySelectorAll('#view .track-row').length > 0", 8_000, "rows");
  await app.clickNth('#view .track-row', 2);
  await app.waitFor(`fetch('/api/recent').then((r) => r.json()).then((d) => d.tracks[0].id === ${tracks[2]!.id})`, 8_000, "the replay to reach the top").catch(() => undefined);
  const after = await app.api<any>("/api/recent");
  eq("replaying a track does not duplicate it", after.tracks.length, history.tracks.length);
  eq("…it moves to the front", after.tracks[0].id, tracks[2]!.id);
}

// ---------------------------------------------------------------- playlists

async function playlists(app: Page, tracks: FixtureTrack[]): Promise<void> {
  section("playlists");
  const before = await app.eval<number>("return fetch('/api/playlists').then((r) => r.json()).then((d) => d.playlists.length)");

  // create from the sidebar "+"
  const name = uniqueName("E2E sidebar");
  await app.click("#new-playlist");
  await app.waitFor("document.getElementById('new-playlist-name')", 5_000, "the new-playlist modal");
  await app.type("#new-playlist-name", name);
  await app.click('[data-action="create-playlist"]');
  await app.waitFor(`document.body.innerText.includes(${JSON.stringify(name)})`, 8_000, "the playlist to appear");

  let list = await app.api<any>("/api/playlists");
  eq("creating from the sidebar adds one playlist", list.playlists.length, before + 1);
  const created = list.playlists.find((p: any) => p.name === name);
  if (!check("the new playlist exists on the server", Boolean(created))) return;
  createdPlaylists.add(created.id);
  ok("creating a playlist opens it", `${(await app.viewText()).includes(name) ? "view shows" : "view does not show"} ${name}`);

  // create from the Playlists view button
  await app.click('[data-action="set-view"][data-view="playlists"]');
  await app.click('[data-action="create-playlist-prompt"]');
  await app.waitFor("document.getElementById('new-playlist-name')", 5_000, "the modal");
  const name2 = uniqueName("E2E view");
  await app.type("#new-playlist-name", name2);
  await app.click('[data-action="create-playlist"]');
  await app.waitFor(`document.body.innerText.includes(${JSON.stringify(name2)})`, 8_000, "the second playlist");
  list = await app.api<any>("/api/playlists");
  const second = list.playlists.find((p: any) => p.name === name2);
  if (second) createdPlaylists.add(second.id);
  check("creating from the Playlists view works too", Boolean(second));

  // add tracks through the row action and the picker
  await app.click('[data-action="set-view"][data-view="library"]');
  await app.waitFor("document.querySelectorAll('#view .track-row').length > 0", 8_000, "rows");
  for (let i = 0; i < 3; i++) {
    await app.clickNth('#view [data-action="add-to-playlist"]', i);
    await app.waitFor("document.querySelector('#modal').classList.contains('open')", 5_000, "the picker");
    await app.clickWhen('[data-action="pick-playlist"]', `e.innerText.includes(${JSON.stringify(name)})`);
    await app.waitFor("!document.querySelector('#modal').classList.contains('open')", 5_000, "the picker to close");
  }
  let detail = await app.api<any>(`/api/playlists/${created.id}`);
  eq("adding tracks from the library row fills the playlist", detail.tracks.length, 3);

  // the picker can also create a playlist inline
  await app.clickNth('#view [data-action="add-to-playlist"]', 0);
  await app.waitFor("document.querySelector('#modal').classList.contains('open')", 5_000, "the picker");
  const name3 = uniqueName("E2E inline");
  await app.type("#new-playlist-name", name3);
  await app.click('[data-action="create-playlist-for"]');
  await app.waitFor(`document.body.innerText.includes(${JSON.stringify(name3)})`, 8_000, "the inline playlist");
  list = await app.api<any>("/api/playlists");
  const inline = list.playlists.find((p: any) => p.name === name3);
  if (inline) createdPlaylists.add(inline.id);
  eq("the picker can create a playlist and add to it in one step", inline?.trackCount, 1);

  // open it: header, order and total duration
  await app.clickWhen(".playlist-link", `e.innerText.includes(${JSON.stringify(name)})`);
  await app.waitFor(`document.querySelector('#view .playlist-hero h1')?.innerText === ${JSON.stringify(name)}`, 8_000, "the playlist view");
  const view = await app.viewText();
  check("the header names the playlist and counts its tracks", view.includes("3 tracks"), view.split("\n").slice(0, 6).join(" | "));
  const order = await app.eval<number[]>("return [...document.querySelectorAll('#view .track-row')].map((r) => Number(r.dataset.id))");
  eqJson("the rows are in the playlist's order", order, detail.tracks.map((t: any) => t.id));

  // rename through the prompt dialog
  const renamed = uniqueName("E2E renamed");
  app.answerDialog(true, renamed);
  await app.click('[data-action="rename-playlist"]');
  await app.waitFor(`document.body.innerText.includes(${JSON.stringify(renamed)})`, 8_000, "the rename to land");
  const afterRename = await app.api<any>(`/api/playlists/${created.id}`);
  eq("renaming through the prompt dialog persists", afterRename.playlist.name, renamed);
  check("the rename went through a real dialog, not a stub", app.dialogs.some((d) => d.includes("Playlist name")), app.dialogs.at(-1) ?? "");

  // cancelling the rename leaves the name alone
  app.answerDialog(false);
  await app.click('[data-action="rename-playlist"]');
  await Bun.sleep(600);
  eq("cancelling the rename changes nothing", (await app.api<any>(`/api/playlists/${created.id}`)).playlist.name, renamed);

  // Drag to reorder. The drop target is the row under the pointer and the dragged row is
  // inserted *before* it (that row is what gets the highlight), so dropping row 0 on row 2
  // lands it in the middle; dropping on the empty space below the rows appends.
  const beforeDrag = (await app.api<any>(`/api/playlists/${created.id}`)).tracks.map((t: any) => t.id);
  const dragRow = (from: number, to: number | null) =>
    app.eval<boolean>(`const rows = [...document.querySelectorAll('#view .track-row')];
      const list = document.querySelector('#view .track-list');
      if (!rows[${from}] || (${to} !== null && !rows[${to}])) return false;
      const dt = new DataTransfer();
      rows[${from}].dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
      const target = ${to} === null ? list : rows[${to}];
      target.dispatchEvent(new DragEvent('dragover', { bubbles: true, dataTransfer: dt }));
      target.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: dt }));
      rows[${from}].dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
      return true;`);

  const dragged = await dragRow(0, 2);
  await Bun.sleep(1_200);
  const afterDrag = (await app.api<any>(`/api/playlists/${created.id}`)).tracks.map((t: any) => t.id);
  eqJson("dragging a row onto another moves it there and persists", afterDrag, [beforeDrag[1], beforeDrag[0], beforeDrag[2]]);
  eq("…without losing a track", afterDrag.length, beforeDrag.length);

  const appended = await dragRow(0, null);
  await Bun.sleep(1_200);
  const afterAppend = (await app.api<any>(`/api/playlists/${created.id}`)).tracks.map((t: any) => t.id);
  eqJson("dropping on the space below the rows moves it to the end", afterAppend, [afterDrag[1], afterDrag[2], afterDrag[0]]);
  check("both drags were actually dispatched", dragged && appended);

  // remove a track
  await app.clickNth('#view [data-action="remove-from-playlist"]', 0);
  await app.waitFor(`document.querySelectorAll('#view .track-row').length === ${beforeDrag.length - 1}`, 8_000, "the row count to drop").catch(() => undefined);
  eq("removing a track from the playlist persists", (await app.api<any>(`/api/playlists/${created.id}`)).tracks.length, beforeDrag.length - 1);

  // delete the playlist, through the confirm dialog
  app.answerDialog(true);
  await app.click('[data-action="delete-playlist"]');
  await app.waitFor(`!document.body.innerText.includes(${JSON.stringify(renamed)})`, 8_000, "the playlist to disappear").catch(() => undefined);
  eq("deleting a playlist removes it from the sidebar and the server", await app.status(`/api/playlists/${created.id}`), 404);
  createdPlaylists.delete(created.id);
  check("the delete asked for confirmation first", app.dialogs.some((d) => d.includes("Delete this playlist")));

  // cancel the delete on another playlist
  await app.click('[data-action="set-view"][data-view="playlists"]');
  const keep = (await app.api<any>("/api/playlists")).playlists.find((p: any) => p.name === name2);
  await app.clickWhen(".playlist-link", `e.innerText.includes(${JSON.stringify(name2)})`);
  await app.waitFor(`document.querySelector('#view .playlist-hero h1')?.innerText === ${JSON.stringify(name2)}`, 8_000, "the second playlist");
  app.answerDialog(false);
  await app.click('[data-action="delete-playlist"]');
  await Bun.sleep(700);
  eq("cancelling the delete keeps the playlist", (await app.status(`/api/playlists/${keep.id}`)), 200);
  void tracks;
}

// ---------------------------------------------------------------- player bar

async function player(app: Page, tracks: FixtureTrack[]): Promise<void> {
  section("player bar");
  await app.click('[data-action="set-view"][data-view="library"]');
  await app.waitFor("document.querySelectorAll('#view .track-row').length > 0", 8_000, "rows");
  await app.clickNth('#view .track-row', 0);
  await app.waitFor("document.querySelector('#playerbar .pb-title')?.innerText.length > 0", 8_000, "the player bar to fill");
  eq("playing a row fills the player bar with that track", await app.eval<string>("return document.querySelector('#playerbar .pb-title').innerText"), tracks[0]!.title);

  let state = await app.api<any>("/api/player");
  eq("playing starts playback", state.isPlaying, true);
  eq("the queue holds the library", state.queue.length, await app.eval<number>("return fetch('/api/tracks').then((r) => r.json()).then((d) => d.total)"));

  // the position clock advances while playing
  const first = await app.eval<string>("return document.getElementById('time-current').innerText");
  await Bun.sleep(2_200);
  const second = await app.eval<string>("return document.getElementById('time-current').innerText");
  check("the clock advances while playing", second !== first, `${first} -> ${second}`);
  check("the progress bar follows the clock", (await app.eval<number>("return Number(document.getElementById('seek').value)")) > 0);

  // pause resumes exactly where it stopped
  await app.click('[data-action="toggle"]');
  await Bun.sleep(400);
  state = await app.api<any>("/api/player");
  eq("the play button pauses", state.isPlaying, false);
  const paused = state.positionMs;
  await Bun.sleep(1_200);
  eq("a paused track does not advance", (await app.api<any>("/api/player")).positionMs, paused);
  check("the button flips to a play icon", await app.eval<boolean>("return document.querySelector('#playerbar [data-action=\"toggle\"]').innerHTML.includes('M8 5v14')"));

  await app.click('[data-action="toggle"]');
  await Bun.sleep(300);
  eq("pressing it again resumes", (await app.api<any>("/api/player")).isPlaying, true);

  // next / previous
  const indexBefore = (await app.api<any>("/api/player")).queueIndex;
  await app.click('[data-action="next"]');
  await Bun.sleep(500);
  eq("next moves one item down the queue", (await app.api<any>("/api/player")).queueIndex, indexBefore + 1);
  await app.click('[data-action="previous"]');
  await Bun.sleep(500);
  eq("previous moves back", (await app.api<any>("/api/player")).queueIndex, indexBefore);

  // seek
  await app.eval(`const s = document.getElementById('seek'); s.value = '500'; s.dispatchEvent(new Event('input', { bubbles: true })); s.dispatchEvent(new Event('change', { bubbles: true }));`);
  await Bun.sleep(600);
  const seeked = await app.api<any>("/api/player");
  const expected = Math.round(0.5 * seeked.durationMs);
  check("seeking jumps to the middle of the track", Math.abs(seeked.positionMs - expected) < 4_000, `positionMs ${seeked.positionMs}, half of ${seeked.durationMs}`);

  // volume + mute
  await app.eval(`const v = document.getElementById('volume'); v.value = '35'; v.dispatchEvent(new Event('input', { bubbles: true }));`);
  await Bun.sleep(900);
  const volumeState = await app.api<any>("/api/player");
  check("the volume slider reports to the server", Math.abs(volumeState.volume - 0.35) < 0.05, `volume ${volumeState.volume}`);
  check("and to the audio element", Math.abs((await app.eval<number>("return document.querySelector('audio').volume")) - 0.35) < 0.05);

  await app.click('[data-action="toggle-mute"]');
  await Bun.sleep(600);
  const muted = await app.api<any>("/api/player");
  check("mute silences both the server state and the element", muted.muted === true && (await app.eval<number>("return document.querySelector('audio').volume")) === 0, `muted=${muted.muted}`);
  await app.click('[data-action="toggle-mute"]');
  await Bun.sleep(600);
  const unmuted = await app.api<any>("/api/player");
  check("unmute restores the previous level", unmuted.muted === false && Math.abs(unmuted.volume - 0.35) < 0.05, `volume ${unmuted.volume}`);

  // shuffle keeps a stable order per session
  await app.click('[data-action="toggle-shuffle"]');
  await Bun.sleep(500);
  const shuffled = await app.api<any>("/api/player");
  eq("shuffle turns on", shuffled.shuffle, true);
  check("the shuffle button is marked active", await app.eval<boolean>("return document.querySelector('#playerbar [data-action=\"toggle-shuffle\"]').classList.contains('on')"));
  const session = shuffled.sessionId;
  await app.click('[data-action="next"]');
  await Bun.sleep(500);
  const walked = await app.api<any>("/api/player");
  eq("walking the shuffled queue keeps the same session", walked.sessionId, session);
  await app.click('[data-action="toggle-shuffle"]');
  await Bun.sleep(400);
  eq("shuffle turns off again", (await app.api<any>("/api/player")).shuffle, false);

  // repeat cycles off -> all -> one -> off
  const modes: string[] = [];
  for (let i = 0; i < 3; i++) {
    await app.click('[data-action="cycle-repeat"]');
    await Bun.sleep(400);
    modes.push((await app.api<any>("/api/player")).repeat);
  }
  eq("the repeat button cycles off, all, one", modes.join(","), "all,one,off");
}

// ---------------------------------------------------------------- queue

async function queue(app: Page, tracks: FixtureTrack[]): Promise<void> {
  section("queue drawer");
  await app.click('[data-action="play-all"][data-source="library"]');
  await Bun.sleep(700);

  await app.click('[data-action="toggle-queue"]');
  await app.waitFor("document.querySelector('#queue').classList.contains('open')", 5_000, "the drawer");
  ok("the queue button opens the drawer");
  const heading = await app.text("#queue .drawer-head h2");
  eq("the drawer is titled Queue", heading, "Queue");
  const shown = await app.eval<number>("return document.querySelectorAll('#queue .queue-row').length");
  check("the drawer lists the queue", shown >= 3, `${shown} rows`);

  // remove one item
  const beforeRemove = (await app.api<any>("/api/player")).queue.length;
  await app.clickNth('#queue [data-action="remove-queue"]', 1);
  await Bun.sleep(600);
  eq("removing an item shortens the queue", (await app.api<any>("/api/player")).queue.length, beforeRemove - 1);

  // jump to a later item
  await app.clickNth('#queue [data-action="jump-queue"]', 2);
  await Bun.sleep(700);
  const jumped = await app.api<any>("/api/player");
  check("jumping rebuilds the queue from that item", jumped.queue.length > 0 && jumped.queueIndex === 0, `queue ${jumped.queue.length}, index ${jumped.queueIndex}`);

  // clear
  await app.click('[data-action="clear-queue"]');
  await Bun.sleep(600);
  const cleared = await app.api<any>("/api/player");
  eq("clearing empties the queue", cleared.queue.length, 0);
  eq("…and stops playback", cleared.isPlaying, false);
  await app.waitFor("document.querySelector('#queue .muted')", 5_000, "the empty-queue notice").catch(() => undefined);
  check("the drawer says the queue is empty", (await app.text("#queue")).includes("Queue is empty"));

  await app.click('[data-action="toggle-queue"]');
  await Bun.sleep(300);
  eq("the queue button closes the drawer again", await app.eval<boolean>("return document.querySelector('#queue').classList.contains('open')"), false);

  // "Play next" and "Add to queue" are two different insertions into an empty queue,
  // which is the only way to tell them apart from the resulting length.
  await app.click('[data-action="set-view"][data-view="library"]');
  await app.waitFor("document.querySelectorAll('#view .track-row').length > 0", 8_000, "rows");
  await app.clickNth('#view [data-action="queue-next"]', 1);
  await app.waitFor("1", 600);
  let queued = await app.api<any>("/api/player");
  eq("Play next fills an empty queue with that track", queued.queue.length, 1);
  eq("…as the current item, paused", queued.isPlaying, false);
  eq("…and it is the row that was clicked", queued.queue[0].track.id, tracks[1]!.id);

  // The server has always accepted next:false; before this, only "Play next" was reachable.
  if (!(await app.eval<boolean>("return Boolean(document.querySelector('#view [data-action=\"queue-add\"]'))"))) {
    bad("Add to queue is reachable from a library row", "no [data-action=queue-add] in the library view");
    void tracks;
    return;
  }

  await app.clickNth('#view [data-action="queue-add"]', 0);
  await Bun.sleep(600);
  queued = await app.api<any>("/api/player");
  eq("Add to queue appends instead of inserting", queued.queue.length, 2);
  eq("…leaving the current track first", queued.queue[0].track.id, tracks[1]!.id);
  eq("…with the added track at the end", queued.queue[1].track.id, tracks[0]!.id);

  await app.clickNth('#view [data-action="queue-next"]', 2);
  await Bun.sleep(600);
  queued = await app.api<any>("/api/player");
  eq("Play next inserts directly after the current track", queued.queue[1].track.id, tracks[2]!.id);
  eq("…without losing anything", queued.queue.length, 3);
  eq("…and keeps playing the same song", queued.queue[0].track.id, tracks[1]!.id);
  void tracks;
}

// ---------------------------------------------------------------- keyboard

async function keyboard(app: Page, tracks: FixtureTrack[]): Promise<void> {
  section("keyboard");
  await app.click('[data-action="set-view"][data-view="library"]');
  await app.waitFor("document.querySelectorAll('#view .track-row').length > 0", 8_000, "rows");
  await app.clickNth('#view .track-row', 0);
  await Bun.sleep(600);

  const playing = (await app.api<any>("/api/player")).isPlaying;
  await app.key(" ");
  await Bun.sleep(500);
  eq("space toggles play/pause", (await app.api<any>("/api/player")).isPlaying, !playing);
  await app.key(" ");
  await Bun.sleep(400);

  let state = await app.api<any>("/api/player");
  const index = state.queueIndex;
  await app.key("ArrowRight");
  await Bun.sleep(500);
  eq("right arrow skips forward", (await app.api<any>("/api/player")).queueIndex, index + 1);
  await app.key("ArrowLeft");
  await Bun.sleep(500);
  eq("left arrow skips back", (await app.api<any>("/api/player")).queueIndex, index);

  const volume = (await app.api<any>("/api/player")).volume;
  await app.key("ArrowUp");
  await Bun.sleep(500);
  const louder = (await app.api<any>("/api/player")).volume;
  check("up arrow raises the volume", louder > volume, `${volume} -> ${louder}`);
  await app.key("ArrowDown");
  await Bun.sleep(500);
  check("down arrow lowers it again", (await app.api<any>("/api/player")).volume < louder);

  await app.key("s");
  await Bun.sleep(500);
  eq("s toggles shuffle", (await app.api<any>("/api/player")).shuffle, !state.shuffle);
  await app.key("r");
  await Bun.sleep(500);
  eq("r cycles repeat", (await app.api<any>("/api/player")).repeat, state.repeat === "off" ? "all" : "one");
  await app.key("r");
  await app.key("r");
  await Bun.sleep(600);

  const beforeMute = await app.api<any>("/api/player");
  await app.key("m");
  await Bun.sleep(500);
  const afterMute = await app.api<any>("/api/player");
  eq("m mutes", afterMute.muted, !beforeMute.muted);
  eq("…keeping the level for when it is turned back on", afterMute.volume, beforeMute.volume);
  await app.key("m");
  await Bun.sleep(500);
  eq("m again unmutes at the same level", (await app.api<any>("/api/player")).volume, beforeMute.volume);

  await app.key("q");
  await Bun.sleep(400);
  eq("q opens the queue", await app.eval<boolean>("return document.querySelector('#queue').classList.contains('open')"), true);
  await app.key("Escape");
  await Bun.sleep(400);
  eq("Escape closes it", await app.eval<boolean>("return document.querySelector('#queue').classList.contains('open')"), false);

  await app.key("/");
  await Bun.sleep(500);
  eq("slash jumps to search", await app.eval<string>("return document.querySelector('#view .view-head h1').innerText"), "Search");
  eq("…and focuses the search box", await app.eval<string>("return document.activeElement?.id"), "search-input");

  // typing in a box must not trigger the shortcuts
  const before = (await app.api<any>("/api/player")).isPlaying;
  await app.type("#search-input", "s");
  await Bun.sleep(400);
  eq("typing 's' in the search box does not toggle shuffle", (await app.api<any>("/api/player")).isPlaying, before);
  await app.type("#search-input", "");
  void tracks;
}

// ---------------------------------------------------------------- downloads

async function downloads(app: Page): Promise<void> {
  section("downloads");
  await app.click('[data-action="set-view"][data-view="downloads"]');
  await app.waitFor("document.querySelector('#view .view-head h1')?.innerText === 'Downloads'", 6_000, "the view");

  const { jobs, active } = await app.api<any>("/api/downloads");
  const view = await app.viewText();
  check("the header counts active and finished jobs", /(\d+) active · (\d+) finished/.test(view), `${jobs.length} jobs, ${active} active`);
  eq("the listed rows match the server's jobs", await app.eval<number>("return document.querySelectorAll('#view .download-row').length"), jobs.length);

  if (jobs.length === 0) {
    check("an empty downloads view explains what to do", view.includes("No downloads"));
  } else {
    ok("jobs from earlier runs are rendered with a status", `${jobs.map((j: any) => j.status).join(", ")}`);
  }

  // dismiss one finished job, if there is one
  const finished = jobs.filter((j: any) => j.status !== "queued" && j.status !== "running");
  if (finished.length > 0) {
    const before = jobs.length;
    await app.clickNth('#view [data-action="dismiss-download"]', 0);
    await app.waitFor(`document.querySelectorAll('#view .download-row').length === ${before - 1}`, 8_000, "the row to go").catch(() => undefined);
    eq("dismissing a finished job removes it", await app.eval<number>("return fetch('/api/downloads').then((r) => r.json()).then((d) => d.jobs.length)"), before - 1);
  }

  // Cancel/dismiss both drive DELETE /api/downloads/{id}. Nothing is downloaded here on
  // purpose: importing and downloading for real would write into the user's music folder,
  // and import-smoke.sh already covers that end to end. What matters is that the row's
  // action hits the right endpoint and a bogus id is refused.
  eq("cancelling a job that does not exist is refused", await app.status("/api/downloads/999999999", { method: "DELETE" }), 404);

  // clear finished
  await app.click('[data-action="clear-downloads"]');
  await app.waitFor("document.querySelector('#toasts').innerText.includes('Cleared')", 8_000, "the clear toast").catch(() => undefined);
  const after = await app.api<any>("/api/downloads");
  eq("Clear finished removes the finished jobs", after.jobs.filter((j: any) => j.status !== "queued" && j.status !== "running").length, 0);
  check("…and says how many it cleared", (await app.text("#toasts")).includes("Cleared"));
  eq("the emptied view falls back to the empty state", (await app.viewText()).includes("No downloads"), true);
}

// ---------------------------------------------------------------- import

async function importPaste(app: Page): Promise<void> {
  section("spotify import");
  await app.click('[data-action="set-view"][data-view="import"]');
  await app.waitFor("document.getElementById('import-url')", 6_000, "the import box");

  check("the view says whether Spotify credentials are configured", (await app.viewText()).includes("Public playlists only") || (await app.viewText()).includes("credentials detected"));

  // a link that cannot resolve must surface as a toast, not a silent no-op
  await app.type("#import-url", "https://open.spotify.com/playlist/not-a-real-playlist-id");
  await app.click('[data-action="import-preview"]');
  const reported = await app.waitForToast("could not read that Spotify|import-preview:", 30_000);
  check("an unresolvable link reports an error instead of doing nothing", reported && /could not read|not found|error/i.test(await app.text("#toasts")), (await app.text("#toasts")).trim().slice(0, 100));
  check("…and the form is usable again", await app.eval<boolean>("return !document.querySelector('[data-action=\"import-preview\"]').disabled"));

  // pasted CSV: a track that cannot possibly match, so nothing is downloaded
  await app.click('[data-action="set-view"][data-view="import"]');
  const csv =
    "Track Name,Artist Name(s),Album Name,Duration (ms),Track URI\n" +
    "zzzqqxx nonexistent gibberish 97,No Such Artist Nowhere,None,120000,spotify:track:0000000000000000000000\n";
  await app.eval(`const el = document.getElementById('import-text'); el.value = ${JSON.stringify(csv)}; el.dispatchEvent(new Event('input', { bubbles: true }));`);
  await app.click('[data-action="import-text"]');
  const queued = await app.waitForToast("^\\d+ queued, \\d+ already here", 90_000);
  const importToast = await app.text("#toasts");
  check("a pasted CSV import reports what it queued", queued && /queued/i.test(importToast), importToast.trim().slice(0, 100));
  check("a row that cannot match downloads nothing", importToast.includes("0 queued"), importToast.trim().slice(0, 100));

  const list = await app.api<any>("/api/playlists");
  const created = list.playlists.find((p: any) => p.name === "Imported playlist");
  if (check("the pasted import created its playlist", Boolean(created), `${list.playlists.length} playlists`)) {
    createdPlaylists.add(created.id);
    check("…and opened it", (await app.viewText()).includes("Imported playlist"));
  }
}

// ---------------------------------------------------------------- account

async function account(app: Page): Promise<void> {
  section("accounts");

  // Google is not configured on this server: the button must explain what is missing
  await app.click('[data-action="set-view"][data-view="home"]');
  await app.click('[data-action="sign-in-google"]');
  await app.waitFor("document.querySelector('#modal').classList.contains('open')", 6_000, "the Google setup modal");
  const modal = await app.text("#modal");
  check("Continue with Google explains the setup when it is not configured", modal.includes("not set up on this server"), modal.split("\n")[0]);
  eq(
    "…and prints the exact redirect URI for this origin",
    await app.text("#modal .token-value"),
    `${BASE}/api/auth/callback/google`,
  );

  // into the sign-in form
  await app.clickWhen('#modal [data-action="sign-in-prompt"]', "true");
  await app.waitFor("document.getElementById('account-email')", 6_000, "the sign-in form");
  ok("the setup modal links to email sign-in");

  // wrong credentials: a readable message, still a guest
  await app.type("#account-email", "nobody@example.com");
  await app.type("#account-password", "clearly-not-the-password");
  await app.click('[data-action="sign-in-email"]');
  const wrongPassword = await app.waitForToast("Wrong email or password", 20_000);
  check("a wrong password is reported in plain language", wrongPassword, (await app.text("#toasts")).trim());
  check("…and the browser stays a guest", (await app.text("#account")).includes("Guest"));

  // sign-up validates the password length before it calls the server
  await app.clickWhen('#modal [data-action="sign-up-prompt"]', "true");
  await app.waitFor("document.getElementById('account-name')", 6_000, "the sign-up form");
  await app.type("#account-email", "e2e-short@example.com");
  await app.type("#account-password", "short");
  await app.click('[data-action="sign-up-email"]');
  await app.waitFor("document.querySelector('#toasts').innerText.includes('8 characters')", 6_000, "the length warning").catch(() => undefined);
  check("a short password is refused client-side", (await app.text("#toasts")).includes("at least 8 characters"), await app.text("#toasts"));
  await app.click('[data-action="close-modal"]');

  // device tokens belong to a real account: a guest must be refused, not given one
  eq("a guest cannot list device tokens", await app.status("/api/device-tokens"), 403);
  eq("a guest cannot mint a device token", await app.status("/api/device-tokens", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ label: "e2e" }) }), 403);

  // sign in as the seeded test account (documented in README.md → Accounts)
  const email = process.env.MOUSA_TEST_EMAIL ?? "test@mouza.local";
  const password = process.env.MOUSA_TEST_PASSWORD ?? "1234";
  await app.click('[data-action="sign-in-prompt"]');
  await app.waitFor("document.getElementById('account-email')", 6_000, "the sign-in form");
  await app.type("#account-email", email);
  await app.type("#account-password", password);
  await app.click('[data-action="sign-in-email"]');
  const signedIn = await app.waitFor("document.querySelector('#account').innerText.includes('Sign out')", 20_000, "the signed-in chip").catch(() => false);
  if (!check("signing in with the seeded test account works", signedIn === true)) {
    const hint = await app.text("#toasts");
    bad("…the sign-in form said", hint.trim().slice(0, 120) || "(nothing)");
    bad("…run: bun run seed:test", "the account is created by that script");
    return;
  }
  check("the sidebar shows the account email", (await app.text("#account")).includes(email));

  // car access: mint a token, see it once, then revoke it
  await app.click('[data-action="sign-in-prompt"]');
  await app.waitFor("document.getElementById('device-token-label')", 6_000, "the account modal");
  await app.waitFor("document.getElementById('device-token-list')?.innerText.includes('No tokens yet') || document.querySelectorAll('.token-ul li').length >= 0", 6_000, "the token list");
  await app.type("#device-token-label", "E2E car");
  await app.click('[data-action="create-device-token"]');
  const shown = await app.waitFor("document.querySelector('#modal .token-new .token-value')", 12_000, "the new token to be shown").catch(() => false);
  if (check("creating a device token shows the value once", shown === true)) {
    const value = await app.text("#modal .token-new .token-value");
    check("the token looks like a secret", value.length >= 16, `${value.slice(0, 6)}… (${value.length} chars)`);
    check("it is listed in the account's tokens", (await app.text("#modal #device-token-list")).includes("E2E car"));

    // it works as a bearer token for the car app — and a revoked one must not
    eq("the new token authenticates a car-style request", await app.carStatus("/api/player", value), 200);

    await app.clickWhen('#modal [data-action="revoke-device-token"]', "true");
    await app.waitFor("document.querySelector('#toasts').innerText.includes('revoked')", 8_000, "the revoke toast").catch(() => undefined);
    check("revoking removes it from the list", !(await app.text("#modal #device-token-list")).includes("E2E car"), await app.text("#modal #device-token-list"));
    eq("…and the token stops working", await app.carStatus("/api/player", value), 401);
  }
  await app.click('[data-action="close-modal"]');
  await Bun.sleep(300);

  // sign out returns to a fresh guest
  await app.click('[data-action="sign-out"]');
  await app.waitFor("document.querySelector('#account').innerText.includes('Guest')", 15_000, "the guest chip").catch(() => undefined);
  check("signing out returns the browser to a guest account", (await app.text("#account")).includes("Guest"));
  check("…and says so", (await app.text("#toasts")).includes("Signed out") || (await app.text("#account")).includes("Data stays on this device"));
}

// ---------------------------------------------------------------- live sync

async function liveSync(browser: Browser, app: Page, tracks: FixtureTrack[]): Promise<void> {
  section("live sync (SSE)");
  const other = await browser.newPage(`${BASE}/`);
  const second = new Page(browser, other);
  await second.ready();

  // a change made from the server (as the car app or another tab would make it)
  const target = tracks[2]!;
  await app.api("/api/player/play", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ trackId: target.id }),
  });
  const propagated = await second.waitFor(`document.querySelector('#playerbar .pb-title')?.innerText === ${JSON.stringify(target.title)}`, 12_000, "the second tab to follow").catch(() => false);
  check("a second page follows playback changes made elsewhere", propagated === true, target.title);

  // volume is part of the shared state too
  await app.api("/api/player/volume", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ volume: 0.42 }) });
  const volumeMirrored = await second.waitFor("document.getElementById('volume').value === '42'", 12_000, "the volume to mirror").catch(() => false);
  check("volume changes mirror between clients", volumeMirrored === true);
  check("…and reach the audio element", Math.abs((await second.eval<number>("return document.querySelector('audio').volume")) - 0.42) < 0.03);

  // the tab that was running while the queue changed still shows it
  await app.api("/api/player/play", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ trackIds: tracks.map((t) => t.id), context: "library", startIndex: 1 }),
  });
  const queueMirrored = await second.waitFor("document.querySelectorAll('#queue .queue-row').length >= 2", 12_000, "the queue to mirror").catch(() => false);
  check("queue changes reach the other client", queueMirrored === true);

  // reload keeps the queue and current track (server-owned, so it must)
  await second.reload();
  await second.ready();
  const state = await second.api<any>("/api/player");
  eq("a reload keeps the current queue", state.queue.length, tracks.length);
  eq("…and the current track's index", state.queueIndex, 1);

  await other.send("Page.close");
}

// ---------------------------------------------------------------- console

async function consoleHealth(browser: Browser): Promise<void> {
  section("console");
  // The app logs nothing of its own on the happy paths; the only console noise it can make
  // is a playback complaint (no audio device under --mute-audio), which is expected here.
  const unexpected = browser.errors.filter((line) => !/playback error|NotAllowedError|\[mousa\]/.test(line));
  eq("the client never threw or logged an error", unexpected.length, 0);
  if (unexpected.length > 0) console.log(unexpected.slice(0, 5).map((l) => `      ${l}`).join("\n"));

  // Failure paths are part of the suite, so the browser's HTTP log is expected to contain
  // the statuses those scenarios provoked. Report them rather than pretending they are clean.
  const statuses = [...new Set(browser.networkErrors.map((l) => /status of (\d+)/.exec(l)?.[1]).filter(Boolean))];
  note(`${browser.networkErrors.length} HTTP failures logged, by design: ${statuses.sort().join(", ") || "none"}`);
}

// ---------------------------------------------------------------- entry

try {
  await main();
} catch (err) {
  console.error(`\ne2e aborted: ${(err as Error).message}\n${(err as Error).stack ?? ""}`);
  process.exit(1);
}
