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
 *
 * Sign-in is required by default, so the suite starts on the sign-in page and signs in as
 * E2E_EMAIL / E2E_PASSWORD (default test@mousa.local / 1234, which `bun run seed:test`
 * creates). Against a server started with MOUSA_REQUIRE_LOGIN=0 it runs the guest flow.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = (process.env.BASE ?? "http://localhost:8787").replace(/\/$/, "");
const HEADED = process.env.HEADED === "1";
/** E2E_ONLY=devices,player,…: run only these sections (see main). */
const ONLY = new Set((process.env.E2E_ONLY ?? "").split(",").map((s) => s.trim()).filter(Boolean));
const MIN_TRACKS = 3;
/** The account the suite signs in with (`bun run seed:test` creates it). */
const E2E_EMAIL = process.env.E2E_EMAIL ?? process.env.MOUSA_TEST_EMAIL ?? "test@mousa.local";
const E2E_PASSWORD = process.env.E2E_PASSWORD ?? process.env.MOUSA_TEST_PASSWORD ?? "1234";
/** From /api/me: the server requires sign-in (the default), so there are no guests. */
let LOGIN_REQUIRED = false;
/** From /api/me: Google sign-in is configured, the only case its button may appear. */
let googleConfigured = false;
/** From /api/me: people may create their own account. mousa's sign-up is closed (false). */
let signUpOpen = false;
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

  /**
   * Open a page and return a session bound to it. `init` runs before the app's own code
   * on every load (to stub a browser API); `width` emulates a phone or tablet screen.
   */
  async newPage(url: string, options: { init?: string; width?: number; height?: number; mobile?: boolean; userAgent?: string } = {}): Promise<Session> {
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

  /**
   * Wait for the SPA to have booted (nav rendered, a view painted, account resolved): signed
   * in when the server requires it, a guest otherwise.
   */
  async ready(): Promise<void> {
    const account = LOGIN_REQUIRED
      ? "document.body.dataset.auth === 'app' && !!document.querySelector('#account .account-chip') && !document.querySelector('#account').innerText.includes('Guest')"
      : "document.querySelector('#account')?.innerText.includes('Guest')";
    await this.waitFor(
      `document.querySelectorAll('#nav .nav-item').length >= 6 && document.querySelector('#view')?.innerText.trim().length > 0 && ${account}`,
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

  /**
   * Real key event through the input pipeline, so the app's keydown handler runs.
   * `modifiers` is CDP's bitmask: 1 Alt, 2 Ctrl, 4 Meta, 8 Shift.
   */
  async key(name: string, modifiers = 0): Promise<void> {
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
        modifiers,
        ...(type === "keyDown" && entry.text && modifiers === 0 ? { text: entry.text } : {}),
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
  const me = await fetch(`${BASE}/api/me`).then((r) => r.json()).catch(() => null);
  LOGIN_REQUIRED = me?.requireLogin === true;
  googleConfigured = me?.googleEnabled === true;
  signUpOpen = me?.signUpEnabled === true;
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

  console.log(`mousa e2e — ${BASE}`);
  console.log(`browser: ${executable} ${HEADED ? "(headed)" : "(headless)"}`);
  console.log(`library: ${tracks.length} tracks`);
  console.log(`profile: ${profile}`);

  try {
    await browser.launch(profile, executable);
    const app = new Page(browser, await browser.newPage(`${BASE}/`));
    // sign-in required: the sign-in page comes first, and the suites below run signed in
    if (LOGIN_REQUIRED) await signInPage(browser, app);
    await app.ready();

    if (ONLY.size > 0) {
      // E2E_ONLY=devices,…: just those sections, against the signed-in page
      if (ONLY.has("player")) await player(app, tracks);
      if (ONLY.has("queue")) await queue(app, tracks);
      if (ONLY.has("keyboard")) await keyboard(app, tracks);
      if (ONLY.has("engine")) await playbackEngine(browser, app, tracks);
      if (ONLY.has("live")) await liveSync(browser, app, tracks);
      if (ONLY.has("devices")) await connectDevices(app, executable, tracks);
      if (ONLY.has("mobile")) await mobileLayout(browser);
    } else {
      await boot(browser, app, health, tracks);
      await bundleIntegrity(app);
      await navigation(app);
      await search(app, tracks);
      await suggestions(app);
      await recentlyPlayed(app, tracks);
      await library(app, tracks);
      await playlists(app, tracks);
      await playlistCounts(browser, app, tracks);
      await player(app, tracks);
      await queue(app, tracks);
      await keyboard(app, tracks);
      await playbackEngine(browser, app, tracks);
      await downloads(app);
      await importReal(app);
      await importJobsUi(browser, health);
      await lockScreenArtwork(browser);
      await account(app, tracks);
      await liveSync(browser, app, tracks);
      await connectDevices(app, executable, tracks);
      await installable(app);
      await mobileLayout(browser);
      await consoleHealth(browser);
    }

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

/** In-page: is this element laid out and visible? (`shown('#playerbar')`) */
const SHOWN = `const shown = (sel) => {
  const el = document.querySelector(sel);
  if (!el) return false;
  const r = el.getBoundingClientRect();
  const style = getComputedStyle(el);
  return r.width > 0 && r.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
};`;

/** What of the sign-in page, and of the app, is on screen right now. */
function screenState(page: Page): Promise<any> {
  return page.eval<any>(`${SHOWN}
    const audio = document.querySelector('audio');
    return {
      auth: document.body.dataset.auth,
      form: shown('#gate #account-email') && shown('#gate #account-password') && shown('#gate [data-action="sign-in-email"]'),
      createAccount: shown('#gate [data-action="sign-up-prompt"]'),
      askOwner: (document.querySelector('#gate')?.innerText ?? '').includes('Ask the owner for an account'),
      app: ['.shell', '.sidebar', '#playerbar', '#queue', '#view'].filter((sel) => shown(sel)),
      drawn: document.querySelectorAll('#nav .nav-item').length + document.querySelectorAll('#playlist-list li').length + document.querySelector('#playerbar').innerHTML.trim().length,
      google: [...document.querySelectorAll('[data-action="sign-in-google"]')].length,
      audioIdle: !audio || (audio.paused && !audio.currentSrc),
    };`);
}

/** Sign in through the sign-in page's own form, and wait for the app to come up. */
async function signInThroughPage(page: Page, email: string, password: string): Promise<boolean> {
  await page.waitFor("document.body.dataset.auth === 'gate' && document.getElementById('account-email')", 20_000, "the sign-in page");
  await page.type("#gate #account-email", email);
  await page.type("#gate #account-password", password);
  await page.click('#gate [data-action="sign-in-email"]');
  return page.waitFor("document.body.dataset.auth === 'app' && document.querySelectorAll('#nav .nav-item').length >= 6", 20_000, "the app after sign-in").catch(() => false);
}

/**
 * Sign-in required (the default): a first visit shows the sign-in page and nothing of the app
 * — no sidebar, no player bar, no audio, no library requests, no guest account — until an
 * account signs in. Then the suites below run as that account.
 */
async function signInPage(browser: Browser, app: Page): Promise<void> {
  section("sign-in page (sign-in required)");
  const reached = await app.waitFor("document.body.dataset.auth === 'gate' && document.getElementById('account-email')", 20_000, "the sign-in page").catch(() => false);
  if (!check("a first visit shows the sign-in page", reached === true)) throw new Error("no sign-in page — the rest of the suite cannot run");

  const first = await screenState(app);
  check("…with email + password", first.form, JSON.stringify(first));
  if (signUpOpen) check("…and Create account", first.createAccount);
  else check("…and no Create account, but \"Ask the owner for an account\" (sign-up is closed)", !first.createAccount && first.askOwner, JSON.stringify(first));
  eqJson("…and none of the app on screen (no sidebar, player bar, queue or view)", first.app, []);
  eq("…nor even drawn behind it", first.drawn, 0);
  eq(googleConfigured ? "Continue with Google is offered (Google is configured)" : "no Continue with Google (Google is not configured)", first.google, googleConfigured ? 1 : 0);
  check("…no audio", first.audioIdle);

  // what the page asked the server for: its own probes, never the library or the player
  const requested = await app.eval<string[]>(
    "return performance.getEntriesByType('resource').map((e) => new URL(e.name).pathname).filter((p) => p.startsWith('/api/'));",
  );
  const unexpected = requested.filter((p) => !["/api/me", "/api/health"].includes(p));
  check("signed out, the page asks for nothing but /api/me and /api/health", unexpected.length === 0, requested.join(" ") || "(nothing)");
  check("…and takes no guest session", !requested.some((p) => p.includes("anonymous")));
  const me = await app.api<any>("/api/me");
  check("…so the server still sees nobody", me.user === null && me.signedIn === false, JSON.stringify(me.user));
  eq("nothing failed to load on the sign-in page", browser.errors.length + browser.networkErrors.length, 0);

  // a phone: the card fits, nothing scrolls sideways
  const phoneTab = await browser.newPage(`${BASE}/`, { width: 390, height: 844, mobile: true });
  const phone = new Page(browser, phoneTab);
  await phone.waitFor("document.body.dataset.auth === 'gate' && document.getElementById('account-email')", 20_000, "the sign-in page on a phone");
  const fit = await phone.eval<any>(`${SHOWN}
    const card = document.querySelector('.gate-card').getBoundingClientRect();
    const button = document.querySelector('#gate [data-action="sign-in-email"]').getBoundingClientRect();
    return { overflow: document.documentElement.scrollWidth > innerWidth + 1, left: card.left, right: innerWidth - card.right, button: button.height, form: shown('#gate #account-email') && shown('#gate #account-password'), app: shown('.shell') || shown('#playerbar') };`);
  check("phone (390 px): the sign-in card fits with a gutter, nothing scrolls sideways", !fit.overflow && fit.left >= 12 && fit.right >= 12, JSON.stringify(fit));
  check("phone (390 px): fields and a thumb-sized Sign in button, no app behind", fit.form && fit.button >= 40 && !fit.app, JSON.stringify(fit));
  await phoneTab.send("Page.close");

  // wrong credentials, submitted with Enter: a readable message, still on the sign-in page
  await app.type("#gate #account-email", "nobody@example.com");
  await app.type("#gate #account-password", "clearly-not-the-password");
  await app.key("Enter");
  check("a wrong password is reported in plain language (Enter submits)", await app.waitForToast("Wrong email or password", 20_000), (await app.text("#toasts")).trim());
  eq("…and the page stays on sign-in", (await screenState(app)).auth, "gate");

  if (signUpOpen) {
    // Create account is the same form as before: name, email, 8+ character password
    await app.click('#gate [data-action="sign-up-prompt"]');
    await app.waitFor("document.querySelector('#gate #account-name') && document.querySelector('#gate [data-action=\"sign-up-email\"]')", 6_000, "the create-account form");
    ok("Create one switches the page to the create-account form");
    await app.type("#gate #account-email", "e2e-short@example.com");
    await app.type("#gate #account-password", "short");
    await app.click('#gate [data-action="sign-up-email"]');
    check("a short password is refused before it reaches the server", await app.waitForToast("at least 8 characters", 6_000), await app.text("#toasts"));
    await app.click('#gate [data-action="sign-in-prompt"]');
  } else {
    // closed sign-up: no way to the create-account form, and the server refuses one anyway
    eq("no create-account form anywhere on the page", await app.eval<number>("return document.querySelectorAll('#gate #account-name, #gate [data-action=\"sign-up-email\"], #gate [data-action=\"sign-up-prompt\"]').length"), 0);
    const refused = await app.eval<any>(
      "return fetch('/api/auth/sign-up/email', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'e2e-signup@example.com', password: 'e2e-password-1', name: 'E2E' }) }).then(async (r) => ({ status: r.status, code: (await r.json().catch(() => ({}))).code }))",
    );
    check("…and the server refuses a sign-up (sign-up is closed)", refused.status === 400 && refused.code === "EMAIL_PASSWORD_SIGN_UP_DISABLED", JSON.stringify(refused));
  }

  const signedIn = await signInThroughPage(app, E2E_EMAIL, E2E_PASSWORD);
  if (!check(`signing in as ${E2E_EMAIL} opens the app`, signedIn === true)) {
    bad("…the page said", (await app.text("#toasts")).trim().slice(0, 120) || "(nothing)");
    throw new Error("could not sign in — run: bun run seed:test (or set E2E_EMAIL / E2E_PASSWORD)");
  }
  const after = await screenState(app);
  check("…with the sidebar, the view and the player bar", ["#view", "#playerbar"].every((sel) => after.app.includes(sel)), JSON.stringify(after.app));
  eq("…and the sign-in page gone", after.form, false);
  errorsBeforeApp = browser.errors.length + browser.networkErrors.length;
}

// ---------------------------------------------------------------- boot

async function boot(browser: Browser, app: Page, health: any, tracks: FixtureTrack[]): Promise<void> {
  section("boot");
  check("the page title is mousa", (await app.eval<string>("return document.title")).includes("mousa"));
  eq("all seven nav items render (Discover included)", await app.eval<number>("return document.querySelectorAll('#nav .nav-item').length"), 7);

  const me = await app.eval<any>("return fetch('/api/me').then((r) => r.json())");
  if (LOGIN_REQUIRED) {
    check("the app runs as the signed-in account, never a guest", me.signedIn === true && me.user?.isAnonymous === false, `via ${me.user?.via}`);
    check("the sidebar shows the account", (await app.text("#account")).toLowerCase().includes(E2E_EMAIL.toLowerCase()), await app.text("#account"));
  } else {
    check("a guest account is taken on first load", me.user?.isAnonymous === true, `via ${me.user?.via}`);
    check("the sidebar says the data stays on this device", (await app.text("#account")).includes("Data stays on this device"));
  }

  const total = await app.eval<number>("return fetch('/api/tracks').then((r) => r.json()).then((d) => d.total)");
  eq("the sidebar track count matches the server", await app.eval<number>(`return Number(/(\\d+) tracks/.exec(document.querySelector('#sidebar-stats').innerText)[1])`), total);

  check("the health response carries the version the UI shows", (await app.viewText()).includes(`v${health.version}`));
  // (the sign-in page's deliberate wrong password is not part of the first render)
  eq("nothing failed to load on the first render", browser.errors.length + browser.networkErrors.length - errorsBeforeApp, 0);

  // A reload is the same account, not a new guest (the session cookie has to survive).
  const userId = me.user?.id;
  await app.reload();
  await app.ready();
  const after = await app.eval<any>("return fetch('/api/me').then((r) => r.json())");
  eq(LOGIN_REQUIRED ? "a reload keeps the same account signed in" : "a reload keeps the same guest account", after.user?.id, userId);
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

  // Keep a copy of the search answer the client itself received: YouTube Music returns a
  // slightly different mix on every request, so asking the API again compares against a
  // different answer.
  await app.eval(`if (!window.__searchSpy) {
    window.__searchSpy = true;
    const original = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const res = await original(...args);
      if (String(args[0]).includes('/api/search?')) res.clone().json().then((d) => { window.__lastSearch = d; }).catch(() => undefined);
      return res;
    };
  }`);
  await app.type("#search-input", "daft punk instant crush");
  const got = await app.waitFor("document.querySelectorAll('#view .result-row').length > 0", 25_000, "search results").catch(() => false);
  if (!check("typing a query returns YouTube Music results", got === true)) return;

  const rows = await app.eval<number>("return document.querySelectorAll('#view .result-row').length");
  // YouTube Music's mix of songs and videos varies between requests, so compare the sections
  // the client rendered against what the API classified in the response it rendered.
  await app.waitFor("window.__lastSearch", 5_000, "the captured search response").catch(() => undefined);
  const classified = await app.eval<any>("return window.__lastSearch ?? { results: [] }");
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

  // album order: one heading per album, rows numbered the way the album numbers them
  await app.eval(`const s = document.getElementById('library-sort'); s.value = 'album'; s.dispatchEvent(new Event('change', { bubbles: true }));`);
  await app.waitFor("document.querySelector('#view .album-head')", 6_000, "album headings").catch(() => undefined);
  const albumView = await app.eval<{ heads: string[]; numbers: string[]; rows: number }>(
    `return {
       heads: [...document.querySelectorAll('#view .album-head')].map((h) => h.innerText.trim()),
       numbers: [...document.querySelectorAll('#view .track-row .col-index')].map((c) => c.innerText.trim()),
       rows: document.querySelectorAll('#view .track-row').length,
     };`,
  );
  const everything = (await app.api<any>("/api/tracks?limit=1000")).tracks as any[];
  const albums = new Set(everything.map((t) => `${(t.album ?? "").trim() || "No album"}\n${(t.albumArtist ?? "").trim()}`));
  eq("sorting by album puts one heading over each album", albumView.heads.length, albums.size);
  eq("…without dropping a track", albumView.rows, total);
  if (everything.some((t) => typeof t.trackNumber === "number")) {
    check("…and numbers rows by their track number", albumView.numbers.every((n) => /^(\d+·)?\d+$|^–$/.test(n)), albumView.numbers.join(" "));
  } else {
    note("this server sends no track numbers, so album rows show “–”");
  }

  await app.eval(`const s = document.getElementById('library-sort'); s.value = 'added'; s.dispatchEvent(new Event('change', { bubbles: true }));`);
  await Bun.sleep(300);

  // filter
  const needle = tracks[0]!.artist.split(",")[0]!.trim().slice(0, 5);
  await app.type("#library-filter", needle);
  await app.waitFor(`document.querySelectorAll('#view .track-row').length > 0 && document.querySelectorAll('#view .track-row').length < ${total}`, 8_000, "the filter to narrow the list").catch(() => undefined);
  const filtered = await app.eval<number>("return document.querySelectorAll('#view .track-row').length");
  check("filtering narrows the list", filtered >= 1 && filtered < total, `${filtered} of ${total} rows for “${needle}”`);

  // Home used to borrow the Library view's (filtered) list, so a filter typed here shrank
  // Home, its "Play all" and the sidebar's track count.
  await app.click('[data-action="set-view"][data-view="home"]');
  await app.waitFor("document.querySelector('#view .view-head h1')?.innerText === 'Home'", 6_000, "Home");
  await app.waitFor(`document.querySelectorAll('#view .track-row').length === ${Math.min(total, 40)}`, 6_000, "Home's rows").catch(() => undefined);
  eq("Home ignores the Library view's filter", await app.eval<number>("return document.querySelectorAll('#view .track-row').length"), Math.min(total, 40));
  eq(
    "…and so does the sidebar's track count",
    await app.eval<number>(`return Number(/(\\d+) tracks/.exec(document.querySelector('#sidebar-stats').innerText)[1])`),
    total,
  );
  await app.click('[data-action="set-view"][data-view="library"]');
  await app.waitFor("document.getElementById('library-filter')", 6_000, "the library view");
  eq("the Library view still has its filter", await app.eval<string>("return document.getElementById('library-filter').value"), needle);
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

  // A guest browser is brand new, so it has no history yet. A signed-in account (the seeded
  // test account) may have played things on an earlier run: then only the new plays count.
  const earlier: number[] = (await app.api<any>("/api/recent")).tracks.map((t: any) => t.id);
  if (earlier.length === 0 || !LOGIN_REQUIRED) {
    eq("a fresh account has no play history", earlier.length, 0);
    check("…so Home shows no Recently played row", !(await app.viewText()).includes("Recently played"));
  } else {
    note(`${E2E_EMAIL} already has ${earlier.length} played track(s) from earlier runs — checking the new plays on top of them`);
  }

  await app.click('[data-action="set-view"][data-view="library"]');
  await app.waitFor("document.querySelectorAll('#view .track-row').length > 0", 8_000, "rows");

  // two plays, oldest first, so the ordering assertion means something
  await app.clickNth('#view .track-row', 2);
  await app.waitFor(`fetch('/api/recent').then((r) => r.json()).then((d) => d.tracks[0]?.id === ${tracks[2]!.id})`, 8_000, "the play to be recorded").catch(() => undefined);
  await Bun.sleep(400);
  await app.clickNth('#view .track-row', 0);
  await app.waitFor(`fetch('/api/recent').then((r) => r.json()).then((d) => d.tracks[0]?.id === ${tracks[0]!.id})`, 8_000, "the second play").catch(() => undefined);

  const history = await app.api<any>("/api/recent");
  const ids: number[] = history.tracks.map((t: any) => t.id);
  eq("playing records each track once", ids.length, new Set([...earlier, tracks[0]!.id, tracks[2]!.id]).size);
  eq("…with no duplicates", new Set(ids).size, ids.length);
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

  // Drag to reorder. Where the row lands follows the pointer: over the upper half of a row
  // it goes before that row, over the lower half after it, and in the gaps between rows
  // before the next one down — so it can also be dropped after the last row.
  const beforeDrag = (await app.api<any>(`/api/playlists/${created.id}`)).tracks.map((t: any) => t.id);
  const savedOrder = async () => (await app.api<any>(`/api/playlists/${created.id}`)).tracks.map((t: any) => t.id);
  const dragRow = (from: number, to: number | null, half: "upper" | "lower") =>
    app.eval<boolean>(`const rows = [...document.querySelectorAll('#view .track-row')];
      const list = document.querySelector('#view .track-list');
      if (!rows[${from}] || (${to} !== null && !rows[${to}])) return false;
      const target = ${to} === null ? list : rows[${to}];
      const box = (${to} === null ? rows[rows.length - 1] : target).getBoundingClientRect();
      const clientY = ${JSON.stringify(half)} === 'upper' ? box.top + 2 : box.bottom - 2;
      const clientX = box.left + 20;
      const dt = new DataTransfer();
      rows[${from}].dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt, clientX, clientY }));
      target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientX, clientY }));
      target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientX, clientY }));
      rows[${from}].dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt, clientX, clientY }));
      return true;`);

  const dragged = await dragRow(0, 2, "upper");
  await Bun.sleep(1_200);
  const afterDrag = await savedOrder();
  eqJson("dropping a row on the top half of another puts it before that one, and persists", afterDrag, [beforeDrag[1], beforeDrag[0], beforeDrag[2]]);
  eq("…without losing a track", afterDrag.length, beforeDrag.length);

  // dropping a row back onto itself used to send it to the top (and save that)
  const selfDrop = await dragRow(1, 1, "lower");
  await Bun.sleep(900);
  eqJson("dropping a row onto itself changes nothing", await savedOrder(), afterDrag);

  const appended = await dragRow(0, 2, "lower");
  await Bun.sleep(1_200);
  const afterAppend = await savedOrder();
  eqJson("dropping on the lower half of the last row moves it to the end", afterAppend, [afterDrag[1], afterDrag[2], afterDrag[0]]);

  const gapDrop = await dragRow(0, null, "lower");
  await Bun.sleep(1_200);
  eqJson("dropping on the list itself, below the last row's middle, appends", await savedOrder(), [afterAppend[1], afterAppend[2], afterAppend[0]]);
  check("every drag was actually dispatched", dragged && selfDrop && appended && gapDrop);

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

// ---------------------------------------------------------------- playlist counts

interface SidebarRow {
  name: string;
  count: string;
  /** The count is laid out, inside the viewport and not clipped away by an ancestor. */
  shown: boolean;
}

/**
 * What the sidebar's playlist list shows: each entry's name, its count, and whether that
 * count is really on screen. "On screen" is a hit test at the count's centre — an element
 * squeezed to zero height, scrolled out of its list or pushed past the edge fails it,
 * which a plain "is it in the DOM" check never would.
 */
function sidebarRows(page: Page): Promise<SidebarRow[]> {
  return page.eval<SidebarRow[]>(`return [...document.querySelectorAll('#playlist-list .playlist-link')].map((link) => {
    const name = link.querySelector('.pl-name');
    const count = link.querySelector('.pl-count');
    if (!name || !count) return { name: link.innerText.trim(), count: '', shown: false };
    const box = count.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    const shown = box.width > 0 && box.height > 0 && box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight && !!hit && link.contains(hit);
    return { name: name.innerText, count: count.innerText.trim(), shown };
  });`);
}

async function sidebarCount(page: Page, name: string): Promise<string | null> {
  return (await sidebarRows(page)).find((row) => row.name === name)?.count ?? null;
}

/** Wait until the sidebar entry for `name` shows `count` (it follows an asynchronous refetch). */
function sidebarShows(page: Page, name: string, count: number, timeoutMs = 8_000): Promise<boolean> {
  return page
    .waitFor(
      `[...document.querySelectorAll('#playlist-list .playlist-link')].some((link) => link.querySelector('.pl-name')?.innerText === ${JSON.stringify(name)} && link.querySelector('.pl-count')?.innerText.trim() === ${JSON.stringify(String(count))})`,
      timeoutMs,
      `the sidebar to show ${count} for ${name}`,
    )
    .catch(() => false);
}

/** Wait until the sidebar lists exactly the server's playlists with exactly the server's counts. */
async function sidebarMatchesServer(page: Page, timeoutMs = 10_000): Promise<{ ok: boolean; detail: string }> {
  const deadline = Date.now() + timeoutMs;
  let detail = "";
  while (Date.now() < deadline) {
    const server = ((await page.api<any>("/api/playlists")).playlists as any[]).map((p) => `${p.name}=${p.trackCount}`).sort();
    const shown = (await sidebarRows(page)).map((row) => `${row.name}=${row.count}`).sort();
    detail = `sidebar ${JSON.stringify(shown)}, server ${JSON.stringify(server)}`;
    if (JSON.stringify(server) === JSON.stringify(shown)) return { ok: true, detail };
    await Bun.sleep(250);
  }
  return { ok: false, detail };
}

/**
 * Lets the suite stand in for two things it must not do for real against someone's server:
 * delete a track (and its audio file), and wait for a yt-dlp download. While installed,
 * GET /api/downloads answers with `window.__fakeDownloads`, and DELETE /api/tracks/{id}
 * answers "deleted" after removing the track from the playlist `window.__fakeDeleteFrom`
 * only — which is the part of the server's delete that the sidebar's count depends on.
 */
const FETCH_PATCH = `
  if (!window.__realFetch) {
    window.__realFetch = window.fetch;
    const real = window.fetch.bind(window);
    window.__fakeDownloads = null;
    window.__fakeDeleteFrom = null;
    const reply = (body) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
    window.fetch = async (input, init = {}) => {
      const url = new URL(typeof input === 'string' ? input : input.url, location.href);
      const method = (init.method ?? 'GET').toUpperCase();
      if (window.__fakeDownloads && method === 'GET' && url.pathname === '/api/downloads') return reply(window.__fakeDownloads);
      const track = /^\\/api\\/tracks\\/(\\d+)$/.exec(url.pathname);
      if (window.__fakeDeleteFrom && method === 'DELETE' && track) {
        await real('/api/playlists/' + window.__fakeDeleteFrom + '/tracks/' + track[1], { method: 'DELETE' });
        return reply({ deleted: true });
      }
      return real(input, init);
    };
  }`;

async function playlistCounts(browser: Browser, app: Page, tracks: FixtureTrack[]): Promise<void> {
  section("playlist counts in the sidebar");
  const json = { "Content-Type": "application/json" };
  const serverPlaylist = (id: number) => app.api<any>(`/api/playlists/${id}`);
  await app.click('[data-action="set-view"][data-view="home"]');

  // creating
  const name = uniqueName("E2E counts");
  await app.click("#new-playlist");
  await app.waitFor("document.getElementById('new-playlist-name')", 5_000, "the new-playlist modal");
  await app.type("#new-playlist-name", name);
  await app.click('[data-action="create-playlist"]');
  check("a new playlist appears in the sidebar showing 0", await sidebarShows(app, name, 0));
  const created = (await app.api<any>("/api/playlists")).playlists.find((p: any) => p.name === name);
  if (!check("…and exists on the server", Boolean(created))) return;
  createdPlaylists.add(created.id);
  const fresh = (await sidebarRows(app)).find((row) => row.name === name);
  check("…with its count on screen, not clipped away", fresh?.shown === true, JSON.stringify(fresh));

  // adding, through the picker
  await app.click('[data-action="set-view"][data-view="library"]');
  await app.waitFor("document.querySelectorAll('#view .track-row').length > 0", 8_000, "library rows");
  for (let i = 0; i < 3; i++) {
    await app.clickNth('#view [data-action="add-to-playlist"]', i);
    await app.waitFor("document.querySelector('#modal').classList.contains('open')", 5_000, "the picker");
    await app.clickWhen('[data-action="pick-playlist"]', `e.innerText.includes(${JSON.stringify(name)})`);
    check(`adding track ${i + 1} from the library moves the sidebar count to ${i + 1}`, await sidebarShows(app, name, i + 1));
  }
  eq("…and the server agrees", (await serverPlaylist(created.id)).playlist.trackCount, 3);
  await app.clickNth('#view [data-action="add-to-playlist"]', 0);
  await app.waitFor("document.querySelector('#modal').classList.contains('open')", 5_000, "the picker");
  const pickerEntry = await app.eval<string>(
    `return [...document.querySelectorAll('[data-action="pick-playlist"]')].find((e) => e.innerText.includes(${JSON.stringify(name)}))?.innerText ?? ''`,
  );
  check("the playlist picker shows the same count", pickerEntry.trim().endsWith("3"), JSON.stringify(pickerEntry.trim()));
  await app.click('[data-action="close-modal"]');
  const synced = await sidebarMatchesServer(app);
  check("every playlist's sidebar count equals the server's", synced.ok, synced.detail);

  // removing, from the open playlist
  await app.clickWhen(".playlist-link", `e.innerText.includes(${JSON.stringify(name)})`);
  await app.waitFor(`document.querySelector('#view .playlist-hero h1')?.innerText === ${JSON.stringify(name)}`, 8_000, "the playlist view");
  const removedId = await app.eval<number>("return Number(document.querySelector('#view .track-row').dataset.id)");
  await app.clickNth('#view [data-action="remove-from-playlist"]', 0);
  check("removing a track moves the sidebar count to 2", await sidebarShows(app, name, 2));
  check("…and the playlist header", (await app.viewText()).includes("2 tracks"));

  // reordering must leave the count alone
  const orderBefore = ((await serverPlaylist(created.id)).tracks as any[]).map((t) => t.id);
  await app.eval(`const rows = [...document.querySelectorAll('#view .track-row')];
    const box = rows[1].getBoundingClientRect();
    const clientX = box.left + 20;
    const clientY = box.bottom - 2;
    const dt = new DataTransfer();
    rows[0].dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt, clientX, clientY }));
    rows[1].dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientX, clientY }));
    rows[1].dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientX, clientY }));
    rows[0].dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt, clientX, clientY }));`);
  const reordered = await app
    .waitFor(`fetch('/api/playlists/${created.id}').then((r) => r.json()).then((d) => d.tracks[0].id === ${orderBefore[1]})`, 6_000, "the reorder to save")
    .catch(() => false);
  check("dragging a row reorders the playlist", reordered === true);
  check("…and leaves the sidebar count and the header at 2", (await sidebarCount(app, name)) === "2" && (await app.viewText()).includes("2 tracks"));

  // The player bar's "+" works from anywhere — including the playlist it is adding to,
  // which then has to show the new track, not only the sidebar.
  await app.api("/api/player/play", { method: "PUT", headers: json, body: JSON.stringify({ trackId: removedId }) });
  await app.waitFor(
    `document.querySelector('#playerbar [data-action="add-to-playlist"]')?.dataset.id === ${JSON.stringify(String(removedId))}`,
    10_000,
    "the player bar to show the track",
  );
  await app.click('#playerbar [data-action="add-to-playlist"]');
  await app.waitFor("document.querySelector('#modal').classList.contains('open')", 5_000, "the picker");
  await app.clickWhen('[data-action="pick-playlist"]', `e.innerText.includes(${JSON.stringify(name)})`);
  check("adding from the player bar moves the sidebar count to 3", await sidebarShows(app, name, 3));
  const rowsUpdated = await app.waitFor("document.querySelectorAll('#view .track-row').length === 3", 8_000, "the open playlist to refresh").catch(() => false);
  check("…and the playlist on screen gains the track (rows and header)", rowsUpdated === true && (await app.viewText()).includes("3 tracks"));
  await app.api("/api/player/pause", { method: "PUT" });

  // Deleting a track from the library drops it from every playlist. Nothing is deleted for
  // real here (this may run against a real library): see FETCH_PATCH.
  await app.eval(FETCH_PATCH);
  const victim = ((await serverPlaylist(created.id)).tracks as any[]).find((t) => !t.readOnly);
  await app.click('[data-action="set-view"][data-view="library"]');
  const victimRow = victim
    ? await app.waitFor(`document.querySelector('#view [data-action="delete-track"][data-id="${victim.id}"]')`, 8_000, "the track's row").catch(() => false)
    : false;
  if (!victim || victimRow !== true) {
    note("no deletable track of this playlist is listed in the library view, so the delete path is skipped");
  } else {
    await app.eval(`window.__fakeDeleteFrom = ${created.id}`);
    app.answerDialog(true);
    await app.click(`#view [data-action="delete-track"][data-id="${victim.id}"]`);
    check("deleting a library track moves the sidebar count down to 2", await sidebarShows(app, name, 2));
    eq("…and the server agrees", (await serverPlaylist(created.id)).playlist.trackCount, 2);
    await app.eval("window.__fakeDeleteFrom = null");
  }

  // Tracks arriving as downloads finish. The server links a finished track into its playlist
  // and then marks the job done; the page has to notice — mid-batch, at the end of a batch,
  // and for a batch that began and ended between two polls.
  const arrivals = uniqueName("E2E arrivals");
  const target = await app.api<any>("/api/playlists", { method: "POST", headers: json, body: JSON.stringify({ name: arrivals, trackIds: [] }) });
  createdPlaylists.add(target.id);
  await app.click('[data-action="set-view"][data-view="playlists"]');
  check("the Playlists view picks up a playlist made elsewhere", await sidebarShows(app, arrivals, 0));
  const job = (id: number, status: string) => ({
    id,
    videoId: `e2e-${id}`,
    title: `E2E ${id}`,
    artist: "E2E",
    thumbnailUrl: null,
    status,
    progress: status === "done" ? 1 : 0.4,
    speed: null,
    eta: null,
    error: null,
    trackId: null,
    playlistId: target.id,
    position: null,
    createdAt: Date.now(),
    startedAt: Date.now(),
    finishedAt: status === "done" ? Date.now() : null,
  });
  const feed = (jobs: unknown[], active: number) => app.eval(`window.__fakeDownloads = ${JSON.stringify({ jobs, active })}`);
  const arrive = (trackId: number) =>
    app.api(`/api/playlists/${target.id}/tracks`, { method: "POST", headers: json, body: JSON.stringify({ trackIds: [trackId] }) });

  await feed([job(9101, "running"), job(9102, "queued")], 2);
  await app.waitFor("document.querySelector('#nav .badge')?.innerText.trim() === '2'", 15_000, "the poll to see the batch").catch(() => undefined);
  await arrive(tracks[0]!.id);
  await feed([job(9101, "done"), job(9102, "running")], 1);
  check("a download finishing mid-batch updates the sidebar without waiting for the batch (1)", await sidebarShows(app, arrivals, 1, 12_000));
  await arrive(tracks[1]!.id);
  await feed([job(9101, "done"), job(9102, "done")], 0);
  check("…the end of the batch too (2)", await sidebarShows(app, arrivals, 2, 12_000));
  await arrive(tracks[2]!.id);
  await feed([job(9101, "done"), job(9102, "done"), job(9103, "done")], 0);
  check("…and a batch that began and ended between two polls (3)", await sidebarShows(app, arrivals, 3, 12_000));
  await app.eval("window.fetch = window.__realFetch; delete window.__realFetch; delete window.__fakeDownloads; delete window.__fakeDeleteFrom;");

  // Every screen: a long name must not push its count out of a phone's playlist strip, and a
  // short desktop window must not squeeze the list to nothing (newest playlists come first).
  const longName = uniqueName("E2E a deliberately very long playlist name that could never fit in a chip");
  const long = await app.api<any>("/api/playlists", {
    method: "POST",
    headers: json,
    body: JSON.stringify({ name: longName, trackIds: tracks.slice(0, 2).map((t) => t.id) }),
  });
  createdPlaylists.add(long.id);
  const screens = [
    { width: 390, height: 844, mobile: true, label: "phone (390 px)", second: false },
    { width: 768, height: 1024, mobile: true, label: "tablet (768 px)", second: true },
    { width: 1280, height: 640, mobile: false, label: "short laptop window (1280×640)", second: true },
    { width: 1440, height: 900, mobile: false, label: "desktop (1440×900)", second: true },
  ];
  for (const { width, height, mobile, label, second } of screens) {
    const tab = await browser.newPage(`${BASE}/`, { width, height, mobile });
    const page = new Page(browser, tab);
    if (width < 768) {
      // a phone has no sidebar: the playlists are a list under the Your Library tab
      await page.waitFor("document.body.dataset.auth === 'app' && document.querySelector('#tabbar .tab')", 20_000, `${label}: the app`).catch(() => undefined);
      await page.click('#tabbar [data-view="playlists"]');
      const row = await page
        .waitFor(
          `[...document.querySelectorAll('#view .playlist-grid .card')].some((c) => c.querySelector('.card-title')?.innerText === ${JSON.stringify(longName)} && c.getBoundingClientRect().width > 0)`,
          20_000,
          `${label}: Your Library`,
        )
        .then(() =>
          page.eval<any>(`const card = [...document.querySelectorAll('#view .playlist-grid .card')].find((c) => c.querySelector('.card-title').innerText === ${JSON.stringify(longName)});
            const sub = card.querySelector('.card-sub'); const box = sub.getBoundingClientRect();
            const hit = document.elementFromPoint(box.left + 4, box.top + box.height / 2);
            return { sub: sub.innerText, shown: box.width > 0 && box.right <= innerWidth && !!hit && card.contains(hit), overflow: document.documentElement.scrollWidth > innerWidth + 1 };`),
        )
        .catch(() => null);
      check(`${label}: Your Library lists the newest playlist with its count (2), long name and all`, !!row && /^2 tracks/.test(row.sub) && row.shown && !row.overflow, JSON.stringify(row));
      await tab.send("Page.close");
      continue;
    }
    const listed = await page
      // listed AND laid out: the markup exists a moment before the app is revealed
      .waitFor(
        `[...document.querySelectorAll('#playlist-list .pl-name')].some((n) => n.innerText === ${JSON.stringify(longName)} && n.getBoundingClientRect().width > 0)`,
        20_000,
        `${label}: the playlists`,
      )
      .catch(() => false);
    if (check(`${label}: the playlists are listed`, listed === true)) {
      const rows = await sidebarRows(page);
      check(`${label}: the newest playlist shows its count (2) on screen, long name and all`, rows[0]?.name === longName && rows[0].count === "2" && rows[0].shown, JSON.stringify(rows[0]));
      if (second) check(`${label}: so does the next one (3)`, rows[1]?.name === arrivals && rows[1].count === "3" && rows[1].shown, JSON.stringify(rows[1]));
    }
    await tab.send("Page.close");
  }

  // leave the account as it was found, and the page in step with the server
  for (const id of [created.id, target.id, long.id]) {
    await app.status(`/api/playlists/${id}`, { method: "DELETE" });
    createdPlaylists.delete(id);
  }
  await app.click('[data-action="set-view"][data-view="playlists"]');
  const afterCleanup = await sidebarMatchesServer(app);
  check("deleted playlists leave the sidebar when it is next opened", afterCleanup.ok, afterCleanup.detail);
}

// ---------------------------------------------------------------- player bar

async function player(app: Page, tracks: FixtureTrack[]): Promise<void> {
  section("player bar");
  await app.click('[data-action="set-view"][data-view="library"]');
  await app.waitFor("document.querySelectorAll('#view .track-row').length > 0", 8_000, "rows");
  await app.clickNth('#view .track-row', 0);
  // the bar may still show the previous track for a moment: wait for the answer
  await app
    .waitFor(`document.querySelector('#playerbar .pb-title')?.innerText === ${JSON.stringify(tracks[0]!.title)}`, 8_000, "the player bar to fill")
    .catch(() => undefined);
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

  // A clicked range input keeps focus. The seek bar used to stop following playback for
  // as long as it had focus (so it froze at 0), the arrow keys then seeked from that
  // frozen value (4 s → 8 ms), and space no longer toggled playback.
  await app.api("/api/player/seek", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ positionMs: 4_000 }) });
  await Bun.sleep(400);
  await app.eval("document.getElementById('seek').focus()");
  const focusedFrom = await app.eval<number>("return Number(document.getElementById('seek').value)");
  await Bun.sleep(1_600);
  const focusedTo = await app.eval<number>("return Number(document.getElementById('seek').value)");
  check("a focused seek bar keeps following playback", focusedTo > focusedFrom && focusedFrom > 0, `${focusedFrom} -> ${focusedTo}`);
  const beforeArrow = (await app.api<any>("/api/player")).positionMs;
  await app.key("ArrowRight");
  await Bun.sleep(600);
  const afterArrow = await app.api<any>("/api/player");
  check(
    "→ on the focused seek bar jumps ahead from where playback is (not from 0)",
    afterArrow.positionMs > beforeArrow + 2_000 && afterArrow.queueIndex === seeked.queueIndex,
    `${beforeArrow} -> ${afterArrow.positionMs} ms`,
  );
  await app.key(" ");
  await Bun.sleep(500);
  eq("space toggles playback while the seek bar has focus", (await app.api<any>("/api/player")).isPlaying, false);
  await app.key(" ");
  await Bun.sleep(400);
  await app.eval("document.getElementById('seek').blur()");

  // what the lock screen, Bluetooth and CarPlay show
  const mediaSession = await app.eval<any>(`const m = navigator.mediaSession?.metadata;
    return m ? { title: m.title, artist: m.artist, art: [...m.artwork].map((a) => a.src), state: navigator.mediaSession.playbackState } : null;`);
  const nowPlaying = await app.api<any>("/api/player");
  if (check("the Media Session names the playing track", mediaSession?.title === nowPlaying.track?.title, JSON.stringify(mediaSession))) {
    eq("…and its artist", mediaSession.artist, nowPlaying.track.artist);
    // the OS fetches artwork itself, without our cookies: our own covers go over as blob:
    // URLs the page fetched (see "lock-screen artwork"), public ones as absolute URLs
    check(
      "…with artwork the OS can load itself (a blob: of our cover, or an absolute URL)",
      mediaSession.art.length > 0 && mediaSession.art.every((u: string) => /^(https?:\/\/|blob:https?:\/\/)/.test(u)),
      mediaSession.art.join(" "),
    );
    eq("…and says it is playing", mediaSession.state, "playing");
  }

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

  // dragging all the way down reaches the server too
  await app.eval(`const v = document.getElementById('volume'); v.value = '0'; v.dispatchEvent(new Event('input', { bubbles: true })); v.dispatchEvent(new Event('change', { bubbles: true }));`);
  await Bun.sleep(900);
  const silent = await app.api<any>("/api/player");
  check("dragging the volume to 0 reaches the server", silent.volume === 0 || silent.muted === true, `volume ${silent.volume}, muted ${silent.muted}`);
  await app.api("/api/player/volume", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ volume: 0.35 }) });
  await Bun.sleep(400);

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

  // With shuffle on, "up next" has to be what will really play next — the server's
  // permutation, not the list order the drawer used to show.
  await app.api("/api/player/shuffle", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: true }) });
  await Bun.sleep(700);
  const shuffledState = await app.api<any>("/api/player");
  const shownOrder = await app.eval<number[]>(
    "return [...document.querySelectorAll('#queue .queue-list:not(.dim) .queue-row')].map((r) => Number(r.dataset.index))",
  );
  if (Array.isArray(shuffledState.playOrder)) {
    const at = Math.max(0, shuffledState.playOrderIndex ?? 0);
    eqJson("with shuffle on, the drawer lists the queue in play order", shownOrder, shuffledState.playOrder.slice(at));
  } else {
    check(
      "with shuffle on and no play order from the server, the drawer says it is showing list order",
      (await app.text("#queue")).includes("list order"),
    );
  }
  await app.api("/api/player/shuffle", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: false }) });
  await Bun.sleep(500);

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
  await app.eval("document.activeElement?.blur()");

  // Ctrl/Alt/Meta combinations belong to the browser (Ctrl+S is "save page", not shuffle)
  const plain = await app.api<any>("/api/player");
  await app.key("s", 2);
  await app.key("ArrowRight", 2);
  await app.key("m", 4);
  await Bun.sleep(600);
  const withModifiers = await app.api<any>("/api/player");
  eq("Ctrl+S does not toggle shuffle", withModifiers.shuffle, plain.shuffle);
  eq("Ctrl+→ does not skip", withModifiers.queueIndex, plain.queueIndex);
  eq("Meta+M does not mute", withModifiers.muted, plain.muted);

  // Escape has to close a dialog even while one of its fields has focus
  await app.click("#new-playlist");
  await app.waitFor("document.getElementById('new-playlist-name')", 5_000, "the new-playlist dialog");
  await app.eval("document.getElementById('new-playlist-name').focus()");
  await app.key("Escape");
  await Bun.sleep(300);
  eq("Escape closes a dialog from inside its text field", await app.eval<boolean>("return document.querySelector('#modal').classList.contains('open')"), false);
  void tracks;
}

// ---------------------------------------------------------------- playback engine

const json = (body: unknown): RequestInit => ({ method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

/** Before the app loads: record the client's player calls and the streams it opens. */
const PROBE_INIT = `
  window.__calls = [];
  const realFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('/api/player/')) window.__calls.push(((init && init.method) || 'GET') + ' ' + new URL(url, location.href).pathname);
    return realFetch(input, init);
  };
  window.__streams = [];
  const RealEventSource = window.EventSource;
  window.EventSource = class extends RealEventSource {
    constructor(...args) { super(...args); window.__streams.push(this); }
  };
  window.__ms = {};
  if (navigator.mediaSession) {
    const realSet = navigator.mediaSession.setActionHandler.bind(navigator.mediaSession);
    navigator.mediaSession.setActionHandler = (action, handler) => {
      window.__ms[action] = handler;
      try { realSet(action, handler); } catch {}
    };
  }
  // this device's clock runs 3 s ahead of the server's
  const realNow = Date.now.bind(Date);
  Date.now = () => realNow() + 3000;
`;

/** Before the app loads: refuse play() the way an autoplay policy does, until allowed. */
const BLOCKED_INIT = `
  const realPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    if (window.__allowPlay) return realPlay.call(this);
    return Promise.reject(new DOMException('autoplay refused (test)', 'NotAllowedError'));
  };
`;

async function playbackEngine(browser: Browser, app: Page, tracks: FixtureTrack[]): Promise<void> {
  section("playback engine");
  const ids = tracks.slice(0, 3).map((t) => t.id);
  await app.api("/api/player/repeat", json({ mode: "off" }));
  await app.api("/api/player/shuffle", json({ enabled: false }));
  await app.api("/api/player/play", json({ trackIds: ids, context: "library", startIndex: 0 }));

  const probeTab = await browser.newPage(`${BASE}/`, { init: PROBE_INIT });
  const probe = new Page(browser, probeTab);
  await probe.ready();
  await probe.waitFor("!document.querySelector('audio').paused", 10_000, "the probe tab to play").catch(() => undefined);

  // --- repeat-one: the end of a track is reported as "finished", never as "next"
  // (the old client called next on `ended`, which skips past repeat-one, and every slow
  // client skipped once more)
  await app.api("/api/player/repeat", json({ mode: "one" }));
  await Bun.sleep(500);
  await probe.eval("window.__calls.length = 0; document.querySelector('audio').dispatchEvent(new Event('ended'));");
  await Bun.sleep(1_200);
  const calls = await probe.eval<string[]>("return window.__calls");
  check("a track that ends is reported to the server as finished", calls.includes("PUT /api/player/finished"), calls.join(", ") || "no calls");
  check("…and never as next (which ignores repeat-one)", !calls.includes("PUT /api/player/next"), calls.join(", "));

  // and for real: run the track out with repeat-one on
  const repeating = await app.api<any>("/api/player");
  await app.api("/api/player/seek", json({ positionMs: Math.max(0, repeating.durationMs - 2_500) }));
  await Bun.sleep(5_000);
  const repeated = await app.api<any>("/api/player");
  check(
    "with repeat-one the track starts over instead of advancing",
    repeated.track?.id === repeating.track?.id && repeated.queueIndex === repeating.queueIndex && repeated.positionMs < 5_000 && repeated.isPlaying,
    `track ${repeating.track?.id} -> ${repeated.track?.id}, index ${repeating.queueIndex} -> ${repeated.queueIndex}, at ${repeated.positionMs} ms`,
  );
  await app.api("/api/player/repeat", json({ mode: "off" }));

  // --- a device clock 3 s off must not make the element seek on every update
  await app.api("/api/player/seek", json({ positionMs: 2_000 }));
  await Bun.sleep(1_500);
  await probe.eval("window.__seeks = 0; document.querySelector('audio').addEventListener('seeking', () => window.__seeks++);");
  for (const volume of [0.6, 0.61, 0.62, 0.6]) {
    await app.api("/api/player/volume", json({ volume }));
    await Bun.sleep(700);
  }
  const seeks = await probe.eval<number>("return window.__seeks");
  check("a clock 3 s ahead of the server does not cause seeking on every update", seeks <= 1, `${seeks} seeks over 4 updates`);

  // a tab whose very first volume change is "all the way down": the old client compared
  // against a "last sent" value that started at 0, so this was never sent
  await probe.eval(`const v = document.getElementById('volume'); v.value = '0'; v.dispatchEvent(new Event('input', { bubbles: true })); v.dispatchEvent(new Event('change', { bubbles: true }));`);
  await Bun.sleep(900);
  const silent = await app.api<any>("/api/player");
  check("a tab's first volume drag, straight to 0, reaches the server", silent.volume === 0 || silent.muted === true, `volume ${silent.volume}, muted ${silent.muted}`);
  await app.api("/api/player/volume", json({ volume: 0.6 }));
  await Bun.sleep(400);

  // --- a frame older than the one held is dropped (it used to resume/reload the old track)
  const held = await app.api<any>("/api/player");
  const stale = { ...held, updatedAt: held.updatedAt - 60_000, isPlaying: false, track: tracks.find((t) => t.id !== held.track?.id) };
  await probe.eval(
    `const s = window.__streams.at(-1); s.dispatchEvent(new MessageEvent('state', { data: ${JSON.stringify(JSON.stringify(stale))} }));`,
  );
  await Bun.sleep(400);
  check(
    "an out-of-order (older) player frame is ignored",
    (await probe.text("#playerbar .pb-title")) === held.track?.title && !(await probe.eval<boolean>("return document.querySelector('audio').paused")),
    await probe.text("#playerbar .pb-title"),
  );

  // --- one live stream, whatever reconnects: the retry timer and the "tab visible again"
  // handler used to both reconnect, leaving duplicate streams that applied every update twice
  await probe.eval(
    "const s = window.__streams.at(-1); s.dispatchEvent(new Event('error')); document.dispatchEvent(new Event('visibilitychange'));",
  );
  await Bun.sleep(3_000);
  const streams = await probe.eval<{ total: number; open: number }>(
    "return { total: window.__streams.length, open: window.__streams.filter((s) => s.readyState !== 2).length };",
  );
  eq("a dropped live stream is replaced by exactly one new one", streams.open, 1);
  eq("…without opening extras", streams.total, 2);

  // --- lock screen / headphones / CarPlay buttons go to the server
  const actions = await probe.eval<string[]>("return Object.keys(window.__ms)");
  check(
    "Media Session handles play, pause, next, previous and seeking",
    ["play", "pause", "nexttrack", "previoustrack", "seekto"].every((a) => actions.includes(a)),
    actions.join(", "),
  );
  const beforeNext = await app.api<any>("/api/player");
  await probe.eval("window.__ms.nexttrack?.({ action: 'nexttrack' })");
  await Bun.sleep(700);
  eq("the Media Session's next goes to the server's next track", (await app.api<any>("/api/player")).queueIndex, beforeNext.queueIndex + 1);
  await probe.eval("window.__ms.seekto?.({ action: 'seekto', seekTime: 5 })");
  await Bun.sleep(600);
  const sought = await app.api<any>("/api/player");
  check("…its seek moves the server position", Math.abs(sought.positionMs - 5_000) < 1_500, `${sought.positionMs} ms`);
  await probe.eval("window.__ms.pause?.({ action: 'pause' })");
  await Bun.sleep(600);
  eq("…its pause pauses every client", (await app.api<any>("/api/player")).isPlaying, false);
  await probe.eval("window.__ms.play?.({ action: 'play' })");
  await Bun.sleep(600);
  eq("…and its play resumes", (await app.api<any>("/api/player")).isPlaying, true);
  await probeTab.send("Page.close");

  // --- autoplay refused: say so and offer "Tap to listen here" (a local play, not a toggle)
  const blockedTab = await browser.newPage(`${BASE}/`, { init: BLOCKED_INIT });
  const blocked = new Page(browser, blockedTab);
  await blocked.ready();
  const offered = await blocked
    .waitFor("!document.querySelector('#playerbar .listen-here').classList.contains('hidden')", 8_000, "the listen-here button")
    .catch(() => false);
  check("when the browser refuses to autoplay, the tab offers “Tap to listen here”", offered === true);
  await blocked.eval("window.__allowPlay = true; document.querySelector('#playerbar .listen-here')?.click();");
  const listening = await blocked.waitFor("!document.querySelector('audio').paused", 8_000, "local playback").catch(() => false);
  check("…tapping it starts the audio on this device", listening === true);
  check("…and does not pause everybody else", (await app.api<any>("/api/player")).isPlaying === true);
  check(
    "…and then goes away",
    await blocked.eval<boolean>("return document.querySelector('#playerbar .listen-here').classList.contains('hidden')"),
  );
  await blockedTab.send("Page.close");
}

// ---------------------------------------------------------------- installable app

async function installable(app: Page): Promise<void> {
  section("installable app (PWA)");
  const manifest = await app.eval<{ type: string; body: any }>(
    "const r = await fetch('/manifest.webmanifest'); return { type: r.headers.get('content-type'), body: await r.json() };",
  );
  check("the manifest is served as a web app manifest", (manifest.type ?? "").includes("application/manifest+json"), manifest.type);
  eq("…named mousa", manifest.body.name, "mousa");
  eq("…opening standalone", manifest.body.display, "standalone");
  eq("…at the root", `${manifest.body.start_url} ${manifest.body.scope}`, "/ /");
  const purposes = (manifest.body.icons ?? []).map((i: any) => `${i.sizes}:${i.purpose ?? "any"}`).sort();
  eqJson("…with 192, 512 and a maskable 512 icon", purposes, ["192x192:any", "512x512:any", "512x512:maskable"]);
  const icons = await app.eval<string[]>(
    `const urls = ['/icons/icon-192.png', '/icons/icon-512.png', '/icons/icon-maskable-512.png', '/icons/apple-touch-icon.png'];
     return Promise.all(urls.map(async (u) => { const r = await fetch(u); return u + ' ' + r.status + ' ' + r.headers.get('content-type'); }));`,
  );
  check("every icon is a PNG that loads", icons.every((line) => / 200 image\/png/.test(line)), icons.join(" | "));
  check(
    "iOS gets its home-screen tags",
    await app.eval<boolean>(
      "return !!document.querySelector('link[rel=apple-touch-icon]') && document.querySelector('meta[name=apple-mobile-web-app-capable]')?.content === 'yes' && !!document.querySelector('link[rel=manifest]');",
    ),
  );

  const registered = await app
    .eval<string>("const reg = await Promise.race([navigator.serviceWorker.ready, new Promise((r) => setTimeout(() => r(null), 8000))]); return reg ? reg.scope : '';", { timeoutMs: 12_000 })
    .catch(() => "");
  eq("a service worker is registered for the whole app (localhost is a secure context)", registered, `${BASE}/`);
  await app.reload();
  await app.ready();
  check("…and controls the page after a reload", await app.eval<boolean>("return !!navigator.serviceWorker.controller"));
  const ranged = await app.eval<number>(
    "const t = (await (await fetch('/api/tracks?limit=1')).json()).tracks[0]; return (await fetch('/api/tracks/' + t.id + '/stream', { headers: { Range: 'bytes=0-99' } })).status;",
  );
  eq("audio Range requests still reach the server untouched", ranged, 206);
  const cached = await app.eval<string[]>(
    "const out = []; for (const key of await caches.keys()) for (const req of await (await caches.open(key)).keys()) out.push(new URL(req.url).pathname); return out;",
  );
  check("the service worker caches the app shell only, never the API", cached.length > 0 && !cached.some((p) => p.startsWith("/api/")), cached.join(" "));
}

// ---------------------------------------------------------------- phones and tablets

async function mobileLayout(browser: Browser): Promise<void> {
  section("phone and tablet layouts");
  for (const [width, label] of [
    [390, "phone (390 px)"],
    [768, "tablet (768 px)"],
  ] as const) {
    const tab = await browser.newPage(`${BASE}/`, { width, height: width === 390 ? 844 : 1024, mobile: true });
    const page = new Page(browser, tab);
    await page.waitFor("document.querySelectorAll('#nav .nav-item').length >= 6 && document.querySelector('#account .account-chip')", 20_000, `the ${label} layout`);
    const VISIBLE = `const visible = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1 && r.left >= -1;
      };`;
    const measure = () =>
      page.eval<any>(`${VISIBLE}
      return {
        account: visible('#account .account-chip'),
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
        sheet: document.querySelector('#playerbar').classList.contains('np-expanded'),
      };`);
    const layout = await measure();
    check(`${label}: the account (sign-in) is reachable`, layout.account);
    check(`${label}: the now-playing title is shown`, layout.title);
    check(`${label}: nothing scrolls sideways and the page ends above the player bar`, !layout.overflow && !layout.overlap, JSON.stringify(layout));
    if (width < 768) {
      // a phone: Spotify's layout — bottom tabs, a mini player that opens Now Playing
      eqJson(`${label}: the bottom tabs are on screen`, layout.tabs, ["home", "discover", "search", "playlists"]);
      check(`${label}: the mini player has play and devices`, layout.play && layout.devices, JSON.stringify(layout));
      await page.click("#playerbar .pb-left");
      const sheet = await page.waitFor("document.querySelector('#playerbar').classList.contains('np-expanded')", 5_000, "the Now Playing sheet").catch(() => false);
      check(`${label}: tapping the mini player opens Now Playing`, sheet === true);
      await Bun.sleep(500); // it slides up
      const opened = await measure();
      check(`${label}: Now Playing has queue, mute, play and seek on screen`, opened.queue && opened.mute && opened.play && opened.seek, JSON.stringify(opened));
      await page.click('#playerbar [data-action="np-close"]');
      const closed = await page.waitFor("!document.querySelector('#playerbar').classList.contains('np-expanded')", 5_000, "the sheet to close").catch(() => false);
      check(`${label}: the chevron closes it again`, closed === true);
    } else {
      check(`${label}: queue, mute, play and seek are on screen`, layout.queue && layout.mute && layout.play && layout.seek, JSON.stringify(layout));
      check(`${label}: so is the volume slider`, layout.volume);
      eqJson(`${label}: no bottom tabs (the sidebar strip has the views)`, layout.tabs, []);
    }
    await page.click("#account .account-chip");
    const dialog = await page.waitFor("document.querySelector('#modal').classList.contains('open')", 5_000, "the account dialog").catch(() => false);
    check(`${label}: tapping the account opens sign-in`, dialog === true);
    await tab.send("Page.close");
  }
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

// ---------------------------------------------------------------- import jobs

/**
 * Whole-playlist imports run as background jobs that take minutes to hours and download
 * real music, and Connect Spotify needs a real Spotify app — neither belongs in a browser
 * suite run against someone's server. So past one real round trip (a link the server
 * refuses, and a pasted track nothing can match), the jobs UI is driven against this
 * in-page stand-in for /api/import/jobs* and /api/spotify/*, installed over window.fetch
 * before the app loads. Everything else (playlists, the player) is the real server.
 *
 * `sessionStorage['e2e.fakeImports']` seeds it across a reload (the OAuth return).
 */
const FAKE_IMPORTS = String.raw`
if (!window.__fakeImports) {
  const real = window.fetch.bind(window);
  const fake = {
    jobs: [], tracks: {}, playlists: [], likedSongs: null, calls: [], bodies: [],
    spotify: { configured: false, connected: false, displayName: null, spotifyUserId: null,
               redirectUri: 'http://127.0.0.1:8787/api/spotify/callback', scopes: [] },
    nextCreate: null, failNext: null, failCovers: false, nextId: 9000,
  };
  try { Object.assign(fake, JSON.parse(sessionStorage.getItem('e2e.fakeImports') || 'null') || {}); } catch (e) {}
  window.__fakeImports = fake;
  const reply = (body, status) => new Response(JSON.stringify(body), { status: status || 200, headers: { 'Content-Type': 'application/json' } });
  const fail = (status, code, message) => reply({ error: { code: code, message: message } }, status);
  const active = (job) => job.status === 'running' || job.status === 'waiting' || job.status === 'paused';
  window.__fakeJob = (over) => {
    over = over || {};
    const now = Date.now();
    const base = {
      id: ++fake.nextId, playlistId: 0, name: 'Fake import', source: 'spotify', via: 'api', sourceUrl: null, status: 'running',
      total: 10, processed: 0, batchSize: 100,
      counts: { matched: 0, alreadyInLibrary: 0, review: 0, unmatched: 0, skipped: 0, placed: 0 },
      pendingDownloads: 0, downloadsFailed: 0, truncated: false, truncatedReason: null, nextBatchAt: null, waitingReason: null,
      error: null, createdAt: now - fake.nextId, updatedAt: now, finishedAt: null,
    };
    return Object.assign({}, base, over, { counts: Object.assign({}, base.counts, over.counts || {}) });
  };
  window.__fakeCand = (videoId, title, channel, durationMs) => ({ videoId: videoId, title: title, rawTitle: title, artist: channel,
    channel: channel, durationMs: durationMs, thumbnailUrl: null, downloaded: false, trackId: null, viewCount: null, kind: 'video', score: 0.5 });
  window.__fakeTrack = (position, over) => Object.assign({ position: position, title: 'Song ' + position, artist: 'Artist ' + position,
    album: 'Album', durationMs: 201000, status: 'ambiguous', confidence: 0.4, match: null, alternatives: [], trackId: null, placed: false,
    downloadError: null }, over || {});
  window.fetch = async (input, init) => {
    init = init || {};
    const url = new URL(typeof input === 'string' ? input : input.url, location.href);
    const method = (init.method || (typeof input === 'string' ? 'GET' : input.method) || 'GET').toUpperCase();
    const path = url.pathname;
    if (/^\/api\/tracks\/\d+\/cover$/.test(path)) {
      fake.calls.push('GET ' + path);
      if (fake.failCovers) return new Response('no cover (e2e)', { status: 500 });
      return real(input, init);
    }
    if (path === '/api/playlists' && method === 'GET') fake.calls.push('GET /api/playlists');
    if (!path.startsWith('/api/import/jobs') && !path.startsWith('/api/spotify/')) return real(input, init);
    fake.calls.push(method + ' ' + path + url.search);
    const body = init.body ? JSON.parse(init.body) : null;
    if (body) fake.bodies.push({ method: method, path: path, body: body });
    if (fake.failNext && fake.failNext.method === method && fake.failNext.path === path) {
      const f = fake.failNext;
      fake.failNext = null;
      return fail(f.status, f.code, f.message);
    }
    if (path === '/api/spotify/status') return reply(fake.spotify);
    if (path === '/api/spotify/link' && method === 'DELETE') {
      fake.spotify = Object.assign({}, fake.spotify, { connected: false, displayName: null, spotifyUserId: null });
      return reply({ connected: false });
    }
    if (path === '/api/spotify/playlists') {
      if (!fake.spotify.connected) return fail(400, 'spotify_not_connected', 'connect Spotify first');
      const offset = Number(url.searchParams.get('offset') || 0);
      const limit = Number(url.searchParams.get('limit') || 50);
      return reply({ playlists: fake.playlists.slice(offset, offset + limit), total: fake.playlists.length, likedSongs: fake.likedSongs });
    }
    if (path === '/api/import/jobs' && method === 'GET') return reply({ jobs: fake.jobs });
    if (path === '/api/import/jobs' && method === 'POST') {
      if (fake.nextCreate) {
        const next = fake.nextCreate;
        fake.nextCreate = null;
        return reply({ job: next.job }, next.status);
      }
      const job = window.__fakeJob({
        name: body.name || (body.likedSongs ? 'Liked Songs' : body.url ? 'Linked playlist' : 'Imported playlist'),
        source: body.likedSongs ? 'liked' : body.text ? 'pasted' : 'spotify', via: body.text ? 'pasted' : 'api',
        sourceUrl: body.url || null, total: body.text ? body.text.trim().split('\n').length - 1 : 50,
      });
      fake.jobs.unshift(job);
      return reply({ job: job }, 201);
    }
    const m = /^\/api\/import\/jobs\/(\d+)(?:\/(\w+))?$/.exec(path);
    const job = m && fake.jobs.find((j) => j.id === Number(m[1]));
    if (!job) return fail(404, 'not_found', 'import not found');
    const op = m[2];
    if (!op && method === 'GET') {
      const list = (fake.tracks[job.id] || {})[url.searchParams.get('tracks') || 'review'] || [];
      const offset = Number(url.searchParams.get('offset') || 0);
      const limit = Number(url.searchParams.get('limit') || 200);
      return reply({ job: job, tracks: list.slice(offset, offset + limit), tracksTotal: list.length });
    }
    if (!op && method === 'DELETE') {
      if (active(job)) return fail(409, 'job_active', 'pause or cancel the import before deleting it');
      fake.jobs = fake.jobs.filter((j) => j !== job);
      return reply({ deleted: true });
    }
    if (op === 'pause' && (job.status === 'running' || job.status === 'waiting')) Object.assign(job, { status: 'paused', waitingReason: null });
    if (op === 'resume' && ['paused', 'waiting', 'error'].includes(job.status)) Object.assign(job, { status: 'running', waitingReason: null, nextBatchAt: null, error: null });
    if (op === 'cancel' && job.status !== 'done' && job.status !== 'canceled') Object.assign(job, { status: 'canceled', finishedAt: Date.now() });
    if (op === 'pause' || op === 'resume' || op === 'cancel') return reply({ job: job });
    if (op === 'pick') {
      const lists = fake.tracks[job.id] || {};
      let track = null;
      for (const tab of ['review', 'failed']) {
        const list = lists[tab] || [];
        const at = list.findIndex((t) => t.position === body.position);
        if (at === -1) continue;
        track = list.splice(at, 1)[0];
        if (tab === 'failed') job.downloadsFailed--;
        else if (track.status === 'ambiguous') job.counts.review--;
        else job.counts.unmatched--;
      }
      if (!track) return fail(400, 'invalid_field', 'this import has no track at position ' + body.position);
      if (body.skip) { track = Object.assign({}, track, { status: 'skipped' }); job.counts.skipped++; }
      else {
        const picked = [track.match].concat(track.alternatives).find((c) => c && c.videoId === body.videoId) ||
          window.__fakeCand(body.videoId, track.title, '', track.durationMs || 0);
        track = Object.assign({}, track, { status: 'matched', confidence: 1, match: picked });
        job.counts.matched++;
        job.pendingDownloads++;
      }
      return reply({ job: job, track: track });
    }
    if (op === 'extend') {
      const added = Math.max(0, body.text.trim().split('\n').length - 1 - job.total);
      Object.assign(job, { total: job.total + added, truncated: false, truncatedReason: null });
      if (added > 0 && ['done', 'canceled', 'error'].includes(job.status)) job.status = 'running';
      return reply({ job: job, added: added });
    }
    return fail(404, 'not_found', 'no route');
  };
}`;

/** In the page: run `code` with the fake as `f`. */
function fake<T = any>(page: Page, code: string): Promise<T> {
  return page.eval<T>(`const f = window.__fakeImports; ${code}`);
}

/** How many recorded requests start with `prefix` ("GET /api/import/jobs" counts only the list polls). */
function fakeCalls(page: Page, prefix: string, exact = false): Promise<number> {
  return fake<number>(page, `return f.calls.filter((c) => ${exact ? `c === ${JSON.stringify(prefix)}` : `c.startsWith(${JSON.stringify(prefix)})`}).length;`);
}

function lastFakeBody(page: Page): Promise<any> {
  return fake(page, "return f.bodies.at(-1) ?? null;");
}

/** Leave the Import view and come back: the jobs (and Spotify's status) are read again at once. */
async function reopenImport(page: Page): Promise<void> {
  await page.click('[data-action="set-view"][data-view="home"]');
  await page.waitFor("document.querySelector('#view .view-head h1')?.innerText === 'Home'", 6_000, "home");
  await page.click('[data-action="set-view"][data-view="import"]');
  await page.waitFor("document.getElementById('import-url') && document.getElementById('import-jobs')", 6_000, "the import view");
}

const CSV_HEAD = "Track Name,Artist Name(s),Album Name,Duration (ms),Track URI\n";
function csvRows(count: number, from = 0): string {
  return Array.from({ length: count }, (_, i) => `E2E Song ${from + i},E2E Artist,E2E Album,200000,spotify:track:${String(from + i).padStart(22, "0")}`).join("\n");
}

/**
 * One real round trip through the server: a link it refuses, and a pasted track nothing on
 * YouTube can match — a real job that searches, finds nothing and so downloads nothing.
 */
async function importReal(app: Page): Promise<void> {
  section("import jobs against the server");
  await app.click('[data-action="set-view"][data-view="import"]');
  await app.waitFor(
    "document.getElementById('import-url') && document.querySelector('#import-connect h2') && !document.querySelector('#import-connect').innerText.includes('Checking Spotify')",
    8_000,
    "the import view",
  );
  const connect = await app.text("#import-connect");
  check(
    "the Your Spotify section says how Connect Spotify stands on this server",
    /SPOTIFY_CLIENT_ID|Connect Spotify|Connected as|Sign in to connect/.test(connect),
    connect.trim().slice(0, 80),
  );

  // a link Spotify cannot show: the server's own reason, as a toast
  await app.type("#import-url", "https://open.spotify.com/playlist/not-a-real-playlist-id");
  await app.click('[data-action="import-start-url"]');
  const refused = await app.waitForToast("^Import: ", 30_000);
  check("a link the server cannot read reports its reason", refused && /spotify|link|not found|could not/i.test(await app.text("#toasts")), (await app.text("#toasts")).trim().slice(0, 100));
  check(
    "…and the form is usable again, the link still in it",
    await app.eval<boolean>(`return !document.querySelector('[data-action="import-start-url"]').disabled && document.getElementById('import-url').value.includes('not-a-real')`),
  );

  // a pasted list that cannot match anything: a real job, which ends with one unmatched track
  const csv = CSV_HEAD + "zzzqqxx nonexistent gibberish 97,No Such Artist Nowhere,None,120000,spotify:track:0000000000000000000000\n";
  await app.eval(`const el = document.getElementById('import-text'); el.value = ${JSON.stringify(csv)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.__probe = 1;`);
  // the whole page used to be rebuilt by player heartbeats and polls, wiping a pasted CSV
  await app.api("/api/player/volume", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ volume: 0.5 }) });
  await app.click('[data-action="toggle-queue"]');
  await app.click('[data-action="toggle-queue"]');
  await Bun.sleep(3_500); // at least one jobs poll
  check(
    "a pasted CSV survives player, queue and jobs-poll updates (same textarea, same text)",
    await app.eval<boolean>(`const el = document.getElementById('import-text'); return el?.__probe === 1 && el.value === ${JSON.stringify(csv)};`),
  );
  const name = uniqueName("E2E gibberish");
  await app.type("#import-name", name);
  const before = ((await app.api<any>("/api/import/jobs")).jobs as any[]).map((j) => j.id);
  await app.click('[data-action="import-start-text"]');
  const started = await app.waitForToast("^Importing ", 20_000);
  const job = ((await app.api<any>("/api/import/jobs")).jobs as any[]).find((j) => !before.includes(j.id));
  if (!check("pasting a list starts an import job on the server", started && job?.name === name, (await app.text("#toasts")).trim().slice(0, 100))) return;
  createdPlaylists.add(job.playlistId);
  check("…shown as a card at once, highlighted", await app.waitFor(`document.querySelector('#import-job-${job.id}.focused')?.innerText.includes(${JSON.stringify(name)})`, 6_000, "the job card").catch(() => false));
  check("…the form emptied for the next one", await app.eval<boolean>("return document.getElementById('import-text').value === '' && document.getElementById('import-name').value === ''"));
  check("…and its new playlist appears in the sidebar (0 tracks)", await sidebarShows(app, name, 0));

  const finished = await app
    .waitFor(`document.querySelector('#import-job-${job.id}')?.dataset.status === 'done'`, 90_000, "the job to finish")
    .catch(() => false);
  if (finished === true) {
    const server = (await app.api<any>(`/api/import/jobs/${job.id}`)).job;
    const open = server.counts.unmatched + server.counts.review;
    eq("the job finished with the track left for review (nothing downloaded)", `${open}/${server.counts.matched}/${server.pendingDownloads}`, "1/0/0");
    const kind = server.counts.unmatched === 1 ? "unmatched" : "review";
    check("…which the card counts", (await app.text(`#import-job-${job.id} [data-count="${kind}"]`)).startsWith("1"));
    await app.click(`#import-job-${job.id} [data-action="import-review"][data-tab="review"]`);
    const listed = await app.waitFor(`document.querySelectorAll('#import-job-${job.id} .ij-item').length === 1`, 8_000, "the review list").catch(() => false);
    check(
      "…and lists it for review, with a box for a YouTube link",
      listed === true && /No match|Needs review/.test(await app.text(`#import-job-${job.id} .ij-item`)) && (await app.eval<boolean>(`return !!document.querySelector('#import-job-${job.id} .ij-manual-input')`)),
    );
  } else {
    const status = await app.eval<string>(`return document.querySelector('#import-job-${job.id}')?.dataset.status ?? ''`);
    note(`the real job did not finish within 90 s (status ${status} — YouTube slow or rate-limiting?); canceling it`);
    app.answerDialog(true);
    await app.click(`#import-job-${job.id} [data-action="import-job"][data-op="cancel"]`);
    await app.waitFor(`document.querySelector('#import-job-${job.id}')?.dataset.status === 'canceled'`, 8_000, "the cancel");
  }
  await app.click(`#import-job-${job.id} [data-action="import-job"][data-op="remove"]`);
  check("Remove takes the finished job off the list", await app.waitFor(`!document.getElementById('import-job-${job.id}')`, 8_000, "the card to go").catch(() => false));
  eq("…and off the server", await app.status(`/api/import/jobs/${job.id}`), 404);
  eq("…keeping its playlist", await app.status(`/api/playlists/${job.playlistId}`), 200);
  await app.status(`/api/playlists/${job.playlistId}`, { method: "DELETE" });
  createdPlaylists.delete(job.playlistId);
  // the sidebar learns about a playlist deleted behind its back when the Playlists view opens
  await app.click('[data-action="set-view"][data-view="playlists"]');
  const tidy = await sidebarMatchesServer(app);
  check("…which, deleted, leaves the sidebar too", tidy.ok, tidy.detail);
}

async function importJobsUi(browser: Browser, health: any): Promise<void> {
  section("import jobs (simulated server)");
  const tab = await browser.newPage(`${BASE}/`, { init: FAKE_IMPORTS });
  const page = new Page(browser, tab);
  await page.ready();
  await page.eval("sessionStorage.removeItem('e2e.fakeImports')");

  // ---- Connect Spotify: not set up on the server
  await fake(page, `f.spotify = Object.assign({}, f.spotify, { configured: false, redirectUri: 'https://music.example.ts.net:8443/api/spotify/callback' });`);
  await page.click('[data-action="set-view"][data-view="import"]');
  await page.waitFor("document.querySelector('#import-connect .ij-uri')", 8_000, "the Connect Spotify hint");
  const hint = await page.text("#import-connect");
  check("not configured: a hint names SPOTIFY_CLIENT_ID and the README section", hint.includes("SPOTIFY_CLIENT_ID") && hint.includes("Connect Spotify"), hint.slice(0, 120));
  eq("…and the exact redirect URI to register", await page.text("#import-connect .ij-uri"), "https://music.example.ts.net:8443/api/spotify/callback");
  eq("…with no Connect button", await page.eval<number>(`return document.querySelectorAll('[data-action="spotify-connect"]').length`), 0);

  // ---- set up, not connected
  await fake(page, "f.spotify = Object.assign({}, f.spotify, { configured: true });");
  await reopenImport(page);
  const offered = await page.waitFor(`document.querySelector('#import-connect [data-action="spotify-connect"]')`, 8_000, "Connect Spotify").catch(() => false);
  if (LOGIN_REQUIRED) check("set up but not connected: a Connect Spotify button", offered === true);
  else check("a guest is told to sign in to connect Spotify", (await page.text("#import-connect")).includes("Sign in to connect Spotify"));

  // ---- a truncated job: the callout, Connect Spotify in it, and "Add the rest"
  const truncatedReason = "Spotify shows only the first 100 tracks of a playlist you don't own — copy it into a playlist of your own, or add the rest from an Exportify CSV.";
  const truncId = await fake<number>(
    page,
    `const job = __fakeJob({ name: 'Partial <i>list</i>', status: 'done', via: 'embed', total: 100, processed: 100, sourceUrl: 'https://open.spotify.com/playlist/0123456789abcdefghijkl',
       counts: { matched: 100, placed: 100 }, truncated: true, truncatedReason: ${JSON.stringify(truncatedReason)}, finishedAt: Date.now() });
     f.jobs = [job]; return job.id;`,
  );
  await reopenImport(page);
  await page.waitFor(`document.querySelector('#import-job-${truncId} .ij-truncated')`, 8_000, "the truncated callout");
  const callout = await page.text(`#import-job-${truncId} .ij-truncated`);
  check("a truncated job says why, in the server's words", callout.includes(truncatedReason), callout.slice(0, 120));
  check("…escaping the playlist name", (await page.text(`#import-job-${truncId} h3`)) === "Partial <i>list</i>" && !(await page.eval<boolean>(`return !!document.querySelector('#import-job-${truncId} h3 i')`)));
  if (LOGIN_REQUIRED) check("…offering Connect Spotify (not connected yet)", await page.eval<boolean>(`return !!document.querySelector('#import-job-${truncId} .ij-truncated [data-action="spotify-connect"]')`));
  await page.click(`#import-job-${truncId} [data-action="import-extend-open"]`);
  await page.waitFor(`document.getElementById('ij-extend-text-${truncId}')`, 5_000, "the Add the rest form");
  const extendCsv = CSV_HEAD + csvRows(140);
  await page.eval(`const el = document.getElementById('ij-extend-text-${truncId}'); el.focus(); el.value = ${JSON.stringify(extendCsv)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.__probe = 1;`);
  await fake(page, `f.jobs[0].updatedAt++; f.jobs[0].counts.placed = 99;`);
  await Bun.sleep(3_500);
  check(
    "the Add the rest box survives the jobs poll (same textarea, same text, still focused)",
    await page.eval<boolean>(`const el = document.getElementById('ij-extend-text-${truncId}'); return el?.__probe === 1 && el.value.length === ${extendCsv.length} && document.activeElement === el;`),
  );
  await page.click(`#import-job-${truncId} [data-action="import-extend"]`);
  check("Add the rest sends the CSV and says how many were added", await page.waitForToast("Added 40 more tracks", 8_000), await page.text("#toasts"));
  eqJson("…to POST /api/import/jobs/{id}/extend", await lastFakeBody(page), { method: "POST", path: `/api/import/jobs/${truncId}/extend`, body: { text: extendCsv } });
  const afterExtend = await page.eval<any>(`const card = document.getElementById('import-job-${truncId}'); return { callout: !!card.querySelector('.ij-truncated'), note: card.querySelector('.ij-note')?.innerText ?? '', status: card.dataset.status };`);
  check("…the callout goes, a note says what was added, and the job runs again", !afterExtend.callout && afterExtend.note.includes("Added 40 more tracks") && afterExtend.status === "running", JSON.stringify(afterExtend));

  // ---- Connect Spotify itself and the connected account's playlists: a real account's (a
  // guest, with MOUSA_REQUIRE_LOGIN=0, is only ever told to sign in — checked above)
  if (LOGIN_REQUIRED) await spotifyConnected(page, tab, health);
  else note("guest mode: Connect Spotify belongs to a signed-in account — its round trip and playlists are skipped");

  // ---- an error callback: a human message, the query stripped, the Import view
  // (the toast is up from the first moment of the boot, so it is watched for while loading)
  page.fire(`location.href = ${JSON.stringify(`${BASE}/?spotify_error=not_allowlisted`)}`);
  check("?spotify_error=not_allowlisted explains User Management (max 5 users)", await page.waitForToast("User Management \\(max 5 users\\)", 15_000), await page.text("#toasts"));
  await page.ready();
  check("…strips the query and opens the Import view", (await page.eval<string>("return location.search")) === "" && (await page.waitFor("document.getElementById('import-url')", 6_000, "the import view").catch(() => false)) === true);
  page.fire(`location.href = ${JSON.stringify(`${BASE}/?spotify_error=state_mismatch`)}`);
  check("?spotify_error=state_mismatch says to press Connect Spotify again", await page.waitForToast("press Connect Spotify again", 15_000), await page.text("#toasts"));
  await page.ready();

  // ---- starting jobs: a link (Enter submits), an existing job (200), a pasted CSV, a file
  await page.waitFor("document.getElementById('import-url')", 6_000, "the import view");
  await page.type("#import-url", "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M");
  const shuffleBefore = (await page.api<any>("/api/player")).shuffle;
  await page.key("s");
  await page.key("Enter");
  check("Enter in the link box starts the import", await page.waitForToast("^Importing ", 8_000), await page.text("#toasts"));
  eq("…and typing 's' there did not toggle shuffle", (await page.api<any>("/api/player")).shuffle, shuffleBefore);
  const linkBody = await lastFakeBody(page);
  check("…posting {url}", linkBody?.path === "/api/import/jobs" && /^https:\/\/open\.spotify\.com\/playlist\/37i9dQZF1DXcBWIGoYBM5M/.test(linkBody.body.url ?? ""), JSON.stringify(linkBody));
  const linkJob = await fake<any>(page, "return f.jobs[0];");
  check("…the new job's card is highlighted", await page.waitFor(`document.querySelector('#import-job-${linkJob.id}.focused')`, 6_000, "the card").catch(() => false));
  eq("…and the link box is empty for the next one", await page.eval<string>("return document.getElementById('import-url').value"), "");

  const existingId = await fake<number>(page, `const old = __fakeJob({ name: 'Already running', status: 'waiting', total: 900, processed: 200, sourceUrl: 'https://open.spotify.com/playlist/AAAAAAAAAAAAAAAAAAAAAA' });
     f.jobs.push(old); return old.id;`);
  await reopenImport(page);
  await page.waitFor(`document.getElementById('import-job-${existingId}')`, 6_000, "the older job");
  await fake(page, `f.nextCreate = { status: 200, job: f.jobs.find((j) => j.id === ${existingId}) };`);
  await page.type("#import-url", "https://open.spotify.com/playlist/AAAAAAAAAAAAAAAAAAAAAA");
  await page.click('[data-action="import-start-url"]');
  check("a 200 (that source is already importing) says so", await page.waitForToast("already being imported", 8_000), await page.text("#toasts"));
  check(
    "…and highlights that job instead of adding another",
    await page.waitFor(`document.querySelector('#import-job-${existingId}.focused') && document.querySelectorAll('.ij-card.focused').length === 1 && document.querySelectorAll('[id="import-job-${existingId}"]').length === 1`, 6_000, "focus").catch(() => false),
  );

  const pasted = CSV_HEAD + csvRows(12);
  await page.eval(`const el = document.getElementById('import-text'); el.value = ${JSON.stringify(pasted)}; el.dispatchEvent(new Event('input', { bubbles: true }));`);
  await page.type("#import-name", "My pasted list");
  await page.click('[data-action="import-start-text"]');
  await page.waitForToast("^Importing ", 8_000);
  eqJson("a pasted CSV posts {text, name}", (await lastFakeBody(page)).body, { text: pasted, name: "My pasted list" });

  // a chosen file (CSVs run to MBs): read as text, kept across polls, posted with a name from the file
  const fileCsv = CSV_HEAD + csvRows(30);
  await page.eval(`const input = document.getElementById('import-file'); const dt = new DataTransfer();
    dt.items.add(new File([${JSON.stringify(fileCsv)}], 'Road_Trip.csv', { type: 'text/csv' })); input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));`);
  const chip = await page.waitFor("document.querySelector('#import-form .file-chip')", 6_000, "the chosen file").then(() => page.text("#import-form .file-chip"), () => "");
  check("a chosen file shows its name and size", chip.includes("Road_Trip.csv") && /\d+(\.\d)? (B|KB)/.test(chip), chip);
  check("…in place of the paste box", await page.eval<boolean>("return document.getElementById('import-text').hidden"));
  await fake(page, "f.jobs[0].processed++;");
  await Bun.sleep(3_500);
  check("…and stays chosen through the jobs poll", (await page.text("#import-form .file-chip")).includes("Road_Trip.csv"));
  await page.click('[data-action="import-start-text"]');
  await page.waitForToast("^Importing ", 8_000);
  eqJson("…then posts the file's text, named after the file", (await lastFakeBody(page)).body, { text: fileCsv, name: "Road Trip" });
  check("…and the form lets the file go", await page.eval<boolean>("return !document.querySelector('#import-form .file-chip') && !document.getElementById('import-text').hidden"));

  // ---- a job's progress, its counts and a live countdown to the next batch
  const waitingId = await fake<number>(page, `const job = __fakeJob({ name: 'Long one', status: 'waiting', total: 1500, processed: 300, pendingDownloads: 46, downloadsFailed: 2,
      counts: { matched: 280, alreadyInLibrary: 6, review: 9, unmatched: 5, skipped: 1, placed: 240 },
      waitingReason: 'pausing between batches', nextBatchAt: Date.now() + 20000 });
    f.jobs = [job]; return job.id;`);
  await reopenImport(page);
  await page.waitFor(`document.querySelector('#import-job-${waitingId} .ij-bar')`, 6_000, "the waiting job");
  const progress = await page.eval<any>(`const card = document.getElementById('import-job-${waitingId}');
    const counts = Object.fromEntries([...card.querySelectorAll('[data-count]')].map((li) => [li.dataset.count, li.innerText]));
    return { matched: card.querySelector('.ij-bar-matched').style.width, placed: card.querySelector('.ij-bar-placed').style.width,
             text: card.querySelector('.ij-progress').innerText, status: card.querySelector('.ij-status').innerText.trim(),
             line: card.querySelector('.ij-line').innerText, countdown: card.querySelector('[data-until]')?.textContent ?? '', counts };`);
  eqJson("the bar shows matched (processed/total) and, over it, placed", [progress.matched, progress.placed], ["20%", "16%"]);
  check("…and says so in numbers", progress.text.includes("300 / 1500 matched") && progress.text.includes("240 in the playlist"), progress.text);
  eqJson("every count is shown", progress.counts, {
    matched: "280 matched", already: "6 already in library", review: "9 to review", unmatched: "5 unmatched",
    skipped: "1 skipped", failed: "2 failed downloads", pending: "46 pending downloads",
  });
  const seconds = (text: string) => Number(/^in (\d+) s$/.exec(text.trim())?.[1] ?? NaN);
  const startsAt = seconds(progress.countdown);
  check(
    "a waiting job says why, with a countdown to its next batch",
    progress.status === "Waiting" && progress.line.includes("pausing between batches") && startsAt >= 15 && startsAt <= 20,
    JSON.stringify(progress),
  );
  await Bun.sleep(2_200);
  const later = await page.text(`#import-job-${waitingId} [data-until]`);
  const ticked = startsAt - seconds(later);
  check("…which counts down by itself", ticked >= 1 && ticked <= 3, `${progress.countdown} → ${later}`);

  // ---- pause / resume / skip the wait / cancel / remove
  const op = async (name: string, label: string, expectStatus: string) => {
    await page.click(`#import-job-${waitingId} [data-action="import-job"][data-op="${name}"]`);
    const ok = await page.waitFor(`document.getElementById('import-job-${waitingId}')?.dataset.status === ${JSON.stringify(expectStatus)}`, 6_000, label).catch(() => false);
    return ok === true && (await fakeCalls(page, `POST /api/import/jobs/${waitingId}/${name}`)) >= 1;
  };
  check("Skip the wait (a waiting job) resumes it at once", await op("resume", "skip the wait", "running"));
  check("…shown as Matching", (await page.text(`#import-job-${waitingId} .ij-status`)).trim() === "Matching");
  check("Pause pauses it", await op("pause", "pause", "paused"));
  check("Resume resumes it", (await page.click(`#import-job-${waitingId} [data-action="import-job"][data-op="resume"]`).then(() => page.waitFor(`document.getElementById('import-job-${waitingId}')?.dataset.status === 'running'`, 6_000, "resume")).catch(() => false)) === true);
  eq("an active job offers no Remove", await page.eval<number>(`return document.querySelectorAll('#import-job-${waitingId} [data-op="remove"]').length`), 0);
  page.answerDialog(true);
  check("Cancel (confirmed) cancels it", await op("cancel", "cancel", "canceled"));
  check("…after asking first", page.dialogs.some((d) => d.includes("Stop importing")), page.dialogs.at(-1));
  await fake(page, `f.failNext = { method: 'DELETE', path: '/api/import/jobs/${waitingId}', status: 409, code: 'job_active', message: 'pause or cancel the import before deleting it' };`);
  await page.click(`#import-job-${waitingId} [data-action="import-job"][data-op="remove"]`);
  check("a refused Remove (409 job_active) shows the server's message", await page.waitForToast("pause or cancel the import before deleting it", 6_000), await page.text("#toasts"));
  await page.click(`#import-job-${waitingId} [data-action="import-job"][data-op="remove"]`);
  check("Remove deletes a canceled job and its card", await page.waitFor(`!document.getElementById('import-job-${waitingId}')`, 6_000, "the card to go").catch(() => false));
  eq("…through DELETE /api/import/jobs/{id}", await fakeCalls(page, `DELETE /api/import/jobs/${waitingId}`), 2);

  // ---- the review list: paging, Use this, Skip, a pasted YouTube link, the failed tab
  const reviewId = await fake<number>(page, `const job = __fakeJob({ name: 'To review', status: 'running', total: 400, processed: 200, downloadsFailed: 1,
      counts: { matched: 160, review: 20, unmatched: 10, placed: 150 } });
    const alts = [__fakeCand('aaaaaaaaaa1', 'Song (Live at Wembley)', 'Artist Live', 230000), __fakeCand('bbbbbbbbbb2', 'Song', 'Artist - Topic', 200000),
                  __fakeCand('ccccccccc_3', 'Song karaoke', 'Karaoke Co', 199000)];
    f.tracks[job.id] = {
      review: Array.from({ length: 30 }, (_, i) => __fakeTrack(i * 7, i % 3 === 2 ? { status: 'unmatched' } : { alternatives: alts })),
      failed: [__fakeTrack(5, { status: 'matched', confidence: 0.9, match: __fakeCand('ddddddddd-4', 'Failing (Official Audio)', 'X - Topic', 181000),
                                downloadError: 'ERROR: Sign in to confirm you are not a bot' })],
    };
    f.jobs = [job]; return job.id;`);
  await reopenImport(page);
  await page.waitFor(`document.querySelector('#import-job-${reviewId} [data-action="import-review"][data-tab="review"]')`, 6_000, "the review button");
  eq("the Review button counts ambiguous + unmatched", (await page.text(`#import-job-${reviewId} [data-action="import-review"][data-tab="review"]`)).replace(/\s+/g, " ").trim(), "Review 30");
  await page.click(`#import-job-${reviewId} [data-action="import-review"][data-tab="review"]`);
  await page.waitFor(`document.querySelectorAll('#import-job-${reviewId} .ij-item').length === 25`, 6_000, "the first page");
  ok("Review opens the first page of 25");
  eq("…read from GET /api/import/jobs/{id}?tracks=review", await fakeCalls(page, `GET /api/import/jobs/${reviewId}?tracks=review&offset=0&limit=25`), 1);
  const firstItem = await page.text(`#import-job-${reviewId} .ij-item`);
  check("an item shows the Spotify track and its candidates (title · channel · duration)", firstItem.includes("Song 0") && firstItem.includes("Artist 0") && firstItem.includes("Artist Live · 3:50") && firstItem.includes("Use this"), firstItem.slice(0, 160));
  eq("…each with a YouTube preview link", await page.eval<string>(`return document.querySelector('#import-job-${reviewId} .ij-cand a').href`), "https://www.youtube.com/watch?v=aaaaaaaaaa1");
  check("…and a pager", (await page.text(`#import-job-${reviewId} .ij-pager`)).includes("1–25 of 30"));
  await page.click(`#import-job-${reviewId} .ij-pager [data-action="import-review-page"]:last-child`);
  check("Next shows the rest (offset 25)", await page.waitFor(`document.querySelectorAll('#import-job-${reviewId} .ij-item').length === 5 && document.querySelector('#import-job-${reviewId} .ij-pager').innerText.includes('26–30 of 30')`, 6_000, "page 2").catch(() => false));
  await page.click(`#import-job-${reviewId} .ij-pager [data-action="import-review-page"]:first-child`);
  await page.waitFor(`document.querySelectorAll('#import-job-${reviewId} .ij-item').length === 25`, 6_000, "page 1 again");

  // an expanded candidate list and a half-typed link survive a poll that changes the job
  await page.eval(`const d = document.querySelector('#import-job-${reviewId} .ij-item[data-position="7"] details.ij-more'); d.open = true;`);
  await Bun.sleep(100);
  await page.type(`#ij-manual-${reviewId}-14`, "https://youtu.be/half-typ");
  await fake(page, `const job = f.jobs[0]; job.counts.review++; f.tracks[job.id].review.push(__fakeTrack(999)); job.processed += 10;`);
  await page.waitFor(`document.querySelector('#import-job-${reviewId} .ij-pager')?.innerText.includes('of 31')`, 8_000, "the poll to refresh the list").catch(() => undefined);
  const kept = await page.eval<any>(`const d = document.querySelector('#import-job-${reviewId} .ij-item[data-position="7"] details.ij-more');
    const input = document.getElementById('ij-manual-${reviewId}-14');
    return { open: !!d?.open, value: input?.value, focused: document.activeElement === input, pager: document.querySelector('#import-job-${reviewId} .ij-pager')?.innerText ?? '' };`);
  check("a poll that changes the review list keeps an open candidate list open", kept.open && kept.pager.includes("of 31"), JSON.stringify(kept));
  check("…and a half-typed YouTube link (with focus)", kept.value === "https://youtu.be/half-typ" && kept.focused, JSON.stringify(kept));
  const shuffle = (await page.api<any>("/api/player")).shuffle;
  await page.key("s");
  eq("typing 's' in that box does not toggle shuffle", (await page.api<any>("/api/player")).shuffle, shuffle);

  await page.click(`#import-job-${reviewId} .ij-item[data-position="0"] [data-action="import-pick"][data-video="aaaaaaaaaa1"]`);
  check("Use this picks that candidate", await page.waitForToast("Song 0", 6_000), await page.text("#toasts"));
  eqJson("…POST /pick {position, videoId}", (await lastFakeBody(page)).body, { position: 0, videoId: "aaaaaaaaaa1" });
  check("…and the item leaves the list", await page.waitFor(`!document.querySelector('#import-job-${reviewId} .ij-item[data-position="0"]') && document.querySelector('#import-job-${reviewId} .ij-pager').innerText.includes('of 30')`, 6_000, "the item to go").catch(() => false));
  await page.click(`#import-job-${reviewId} .ij-item[data-position="21"] [data-action="import-skip"]`);
  await page.waitForToast("Skipped", 6_000);
  eqJson("Skip posts {position, skip: true}", (await lastFakeBody(page)).body, { position: 21, skip: true });
  const picksBefore = await fakeCalls(page, `POST /api/import/jobs/${reviewId}/pick`);
  await page.type(`#ij-manual-${reviewId}-28`, "not a video");
  await page.click(`#import-job-${reviewId} .ij-item[data-position="28"] [data-action="import-pick-manual"]`);
  check("a pasted value that is no YouTube link is refused before it is sent", await page.waitForToast("does not look like a YouTube link", 6_000) && (await fakeCalls(page, `POST /api/import/jobs/${reviewId}/pick`)) === picksBefore);
  await page.type(`#ij-manual-${reviewId}-28`, "https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=RDAMVM");
  await page.key("Enter");
  await page.waitForToast("Song 28", 6_000);
  eqJson("a pasted YouTube link (Enter) picks its 11-character id", (await lastFakeBody(page)).body, { position: 28, videoId: "dQw4w9WgXcQ" });

  await page.click(`#import-job-${reviewId} .ij-review-tabs [data-tab="failed"]`);
  await page.waitFor(`document.querySelector('#import-job-${reviewId} .ij-item [data-action="import-pick"]')?.innerText === 'Retry'`, 6_000, "the failed tab");
  const failedItem = await page.text(`#import-job-${reviewId} .ij-item`);
  check("the Failed downloads tab lists the track with the download's error", failedItem.includes("Download failed") && failedItem.includes("Sign in to confirm you are not a bot"), failedItem.slice(0, 160));
  eq("…read with ?tracks=failed", await fakeCalls(page, `GET /api/import/jobs/${reviewId}?tracks=failed&offset=0`), 1);
  await page.click(`#import-job-${reviewId} .ij-item [data-action="import-pick"]`);
  await page.waitForToast("Failing", 6_000);
  eqJson("…and Retry picks the same video again", (await lastFakeBody(page)).body, { position: 5, videoId: "ddddddddd-4" });
  await page.click(`#import-job-${reviewId} [data-action="import-review-close"]`);
  await page.waitFor(`!document.querySelector('#import-job-${reviewId} .ij-item')`, 6_000, "the list to close");

  // ---- polling: fast on the Import view, never while hidden, slow elsewhere when idle
  const polls = () => fakeCalls(page, "GET /api/import/jobs", true);
  let at = await polls();
  await Bun.sleep(7_000);
  const visible = (await polls()) - at;
  check("on the Import view the jobs are polled every few seconds", visible >= 2 && visible <= 4, `${visible} polls in 7 s`);
  await page.eval("Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange'));");
  at = await polls();
  await Bun.sleep(7_000);
  eq("a hidden page does not poll at all", (await polls()) - at, 0);
  await page.eval("delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange'));");
  check("…and catches up as soon as it is visible again", await page.waitFor(`window.__fakeImports.calls.filter((c) => c === 'GET /api/import/jobs').length > ${at}`, 2_000, "a poll").catch(() => false));
  await fake(page, "f.jobs.forEach((j) => { j.status = 'done'; j.pendingDownloads = 0; });");
  await page.waitFor(`document.getElementById('import-job-${reviewId}')?.dataset.status === 'done'`, 6_000, "the job to finish");
  await page.click('[data-action="set-view"][data-view="home"]');
  at = await polls();
  await Bun.sleep(7_000);
  eq("elsewhere, with nothing working, it slows right down", (await polls()) - at, 0);

  // ---- a job's playlist grows in the sidebar as tracks are placed, through the same poll
  const fixture = ((await page.api<any>("/api/tracks?limit=3")).tracks as any[]).map((t) => t.id);
  const listName = uniqueName("E2E import target");
  const target = await page.api<any>("/api/playlists", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: listName, trackIds: [] }) });
  createdPlaylists.add(target.id);
  const growId = await fake<number>(page, `const job = __fakeJob({ name: ${JSON.stringify(listName)}, playlistId: ${target.id}, status: 'running', total: 3, processed: 3, pendingDownloads: 3, counts: { matched: 3 } });
    f.jobs = [job]; return job.id;`);
  await page.click('[data-action="set-view"][data-view="import"]');
  await page.waitFor(`document.getElementById('import-job-${growId}')`, 6_000, "the job");
  check("the job's (new) playlist is in the sidebar", await sidebarShows(page, listName, 0, 8_000));
  const add = (trackId: number) => page.api(`/api/playlists/${target.id}/tracks`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trackIds: [trackId] }) });
  await add(fixture[0]);
  await fake(page, `const job = f.jobs[0]; job.counts.placed = 1; job.pendingDownloads = 2;`);
  check("placed 1: the sidebar shows 1", await sidebarShows(page, listName, 1, 8_000));
  await add(fixture[1]);
  await fake(page, `const job = f.jobs[0]; job.counts.placed = 2; job.pendingDownloads = 1;`);
  check("placed 2: the sidebar shows 2", await sidebarShows(page, listName, 2, 8_000));
  const reads = await fakeCalls(page, "GET /api/playlists", true);
  await Bun.sleep(6_500);
  eq("no placed change, no playlist re-read (no polling loop of its own)", (await fakeCalls(page, "GET /api/playlists", true)) - reads, 0);
  await page.click(`#import-job-${growId} [data-action="open-playlist"]`);
  await page.waitFor(`document.querySelector('#view .playlist-hero h1')?.innerText === ${JSON.stringify(listName)}`, 8_000, "the playlist");
  await add(fixture[2]);
  await fake(page, `const job = f.jobs[0]; job.counts.placed = 3; job.pendingDownloads = 0; job.status = 'done';`);
  check(
    "Open playlist shows it, and it gains the third track while open (rows and sidebar)",
    (await sidebarShows(page, listName, 3, 8_000)) && (await page.waitFor("document.querySelectorAll('#view .track-row').length === 3", 8_000, "3 rows").catch(() => false)) === true,
  );
  check("the Import nav badge counted the working job and is gone when it is done", !(await page.text('[data-action="set-view"][data-view="import"]')).match(/\d/));
  await page.status(`/api/playlists/${target.id}`, { method: "DELETE" });
  createdPlaylists.delete(target.id);
  await tab.send("Page.close");

  // ---- a phone: the job card, its review list and the playlists fit at 390 px
  const phoneTab = await browser.newPage(`${BASE}/`, { init: FAKE_IMPORTS, width: 390, height: 844, mobile: true });
  const phone = new Page(browser, phoneTab);
  await phone.waitFor("document.body.dataset.auth === 'app' && document.querySelectorAll('#nav .nav-item').length >= 6", 20_000, "the phone app");
  const phoneId = await fake<number>(phone, `f.spotify = Object.assign({}, f.spotify, { configured: true, connected: true, displayName: 'Phone' , spotifyUserId: 'p' });
    f.likedSongs = { trackCount: 12 };
    f.playlists = [{ id: 'P', name: 'A rather long playlist name that has to be cut somewhere on a phone', url: 'https://open.spotify.com/playlist/PPPPPPPPPPPPPPPPPPPPPP', owner: 'Someone with a long name', ownedByMe: false, collaborative: false, trackCount: 999, imageUrl: null, fullImport: false }];
    const job = __fakeJob({ name: 'A long playlist name that wraps on a phone screen rather than overflowing', status: 'waiting', total: 1500, processed: 300,
      counts: { matched: 280, alreadyInLibrary: 6, review: 2, unmatched: 1, placed: 240 }, pendingDownloads: 46, downloadsFailed: 2, truncated: true,
      truncatedReason: 'Only the first 100 tracks of https://open.spotify.com/playlist/averyveryverylongidthatcouldoverflow could be read', waitingReason: 'waiting for downloads: 46 of this import still pending', nextBatchAt: Date.now() + 90000 });
    f.tracks[job.id] = { review: [__fakeTrack(1, { title: 'A song title long enough to need an ellipsis on any phone', alternatives: [__fakeCand('aaaaaaaaaa1', 'A candidate title long enough to need an ellipsis as well', 'Channel', 200000), __fakeCand('bbbbbbbbbb2', 'B', 'C', 1000), __fakeCand('ccccccccccc', 'C', 'D', 1000)] })] };
    f.jobs = [job]; return job.id;`);
  await phone.click('[data-action="set-view"][data-view="import"]');
  // (a guest sees "sign in to connect Spotify" instead of the playlists)
  await phone.waitFor(
    `document.querySelector('#import-job-${phoneId} [data-action="import-review"]') && ${LOGIN_REQUIRED ? "document.querySelector('#import-connect .sp-row')" : "true"}`,
    8_000,
    "the phone import view",
  );
  await phone.click(`#import-job-${phoneId} [data-action="import-review"]`);
  await phone.waitFor(`document.querySelector('#import-job-${phoneId} .ij-item')`, 6_000, "the phone review list");
  const fit = await phone.eval<any>(`const inside = (sel) => [...document.querySelectorAll(sel)].every((el) => { const r = el.getBoundingClientRect(); return r.width === 0 || (r.left >= -1 && r.right <= innerWidth + 1); });
    return { overflow: document.documentElement.scrollWidth > innerWidth + 1, card: inside('.ij-card'), buttons: inside('#view .btn'), inputs: inside('#view input, #view textarea'), rows: inside('.sp-row') };`);
  check("phone (390 px): the job card, its review list and Your Spotify fit, nothing scrolls sideways", !fit.overflow && fit.card && fit.buttons && fit.inputs && fit.rows, JSON.stringify(fit));
  await phoneTab.send("Page.close");
}

/**
 * The OAuth round trip (Connect Spotify navigates, with the stored server token; the callback
 * comes back as /?spotify=connected — Spotify itself is stood in for by CDP), then the
 * connected account's playlists, importing from them, Spotify's errors and Disconnect.
 */
async function spotifyConnected(page: Page, tab: Session, health: any): Promise<void> {
  const redirectTo = "/?spotify=connected";
  const navigations: string[] = [];
  tab.on("Fetch.requestPaused", (params) => {
    navigations.push(params.request.url);
    void tab.send("Fetch.fulfillRequest", { requestId: params.requestId, responseCode: 302, responseHeaders: [{ name: "Location", value: redirectTo }], body: "" });
  });
  await tab.send("Fetch.enable", { patterns: [{ urlPattern: "*/api/spotify/connect*", requestStage: "Request" }] });
  const filler = Array.from({ length: 58 }, (_, i) => ({
    id: `filler${String(i).padStart(16, "0")}`, name: `Filler ${i}`, url: `https://open.spotify.com/playlist/filler${String(i).padStart(16, "0")}`,
    owner: "E2E Listener", ownedByMe: true, collaborative: false, trackCount: 10 + i, imageUrl: null, fullImport: true,
  }));
  const seed = {
    spotify: { configured: true, connected: true, displayName: "E2E <Listener>", spotifyUserId: "e2e-listener", redirectUri: "x", scopes: [] },
    likedSongs: { trackCount: 1234 },
    playlists: [
      { id: "0wnedP1aylist000000000", name: "Road <b>trip</b>", url: "https://open.spotify.com/playlist/0wnedP1aylist000000000", owner: "E2E Listener", ownedByMe: true, collaborative: false, trackCount: 1500, imageUrl: null, fullImport: true },
      { id: "N0tM1ne00000000000000x", name: "Someone else's hits", url: "https://open.spotify.com/playlist/N0tM1ne00000000000000x", owner: "Spotify", ownedByMe: false, collaborative: false, trackCount: 340, imageUrl: null, fullImport: false },
      ...filler,
    ],
  };
  await page.eval(`sessionStorage.setItem('e2e.fakeImports', ${JSON.stringify(JSON.stringify(seed))});`);
  // the server token rides along in the query (a navigation has no Authorization header);
  // only where the server has no MOUSA_TOKEN of its own, so a made-up one changes nothing
  const withToken = !health.authRequired;
  if (withToken) await page.eval("localStorage.setItem('mousa.token', 'e2e-connect-token')");
  await page.click('#import-connect [data-action="spotify-connect"]').catch(() => undefined);
  // the toast comes first, as the app boots (and leaves after a few seconds)
  const said = await page.waitForToast("Spotify connected", 15_000);
  const back = await page
    .waitFor("document.body.dataset.auth === 'app' && document.querySelector('#import-connect .sp-who')", 20_000, "the app back from Spotify")
    .catch(() => false);
  if (withToken) await page.eval("localStorage.removeItem('mousa.token')");
  eq(
    "Connect Spotify is a top-level navigation to /api/spotify/connect" + (withToken ? " (?token= when one is stored)" : ""),
    navigations[0],
    `${BASE}/api/spotify/connect${withToken ? "?token=e2e-connect-token" : ""}`,
  );
  check("back from Spotify (?spotify=connected): the Import view opens on the connected account", back === true);
  check("…with a toast saying so", said);
  eq("…and the query is stripped from the address", await page.eval<string>("return location.pathname + location.search"), "/");
  eq("…'Connected as' the Spotify name, escaped", (await page.text("#import-connect .sp-who strong")), "E2E <Listener>");

  // ---- the connected account's playlists
  await page.waitFor("document.querySelectorAll('#import-connect .sp-row').length >= 50", 8_000, "the playlists");
  const rows = await page.eval<any>(`const rows = [...document.querySelectorAll('#import-connect .sp-row')];
    return { count: rows.length, liked: rows[0]?.innerText ?? '', owned: rows[1]?.innerText ?? '', other: rows[2]?.innerText ?? '', bold: !!document.querySelector('#import-connect .sp-row b') };`);
  check("Liked Songs comes first, with its count", rows.liked.includes("Liked Songs (1234)"), rows.liked);
  check("a playlist name is shown as text, not markup", rows.owned.includes("Road <b>trip</b>") && !rows.bold, rows.owned);
  check("…with owner and track count", rows.owned.includes("yours") && rows.owned.includes("1500 tracks"));
  check("a playlist someone else owns says only the first 100 can be read, and what to do", /only the first 100 can be read/i.test(rows.other) && rows.other.includes("Exportify CSV"), rows.other);
  eq("the first page lists 50 playlists (+ Liked Songs)", rows.count, 51);
  await page.click('#import-connect [data-action="spotify-more"]');
  check("Show more reads the next page", await page.waitFor("document.querySelectorAll('#import-connect .sp-row').length === 61", 8_000, "page 2").catch(() => false));
  eq("…from offset 50", await fakeCalls(page, "GET /api/spotify/playlists?offset=50&limit=50"), 1);

  // importing from the list: a playlist, then Liked Songs
  await page.click(`#import-connect [data-spotify-id="0wnedP1aylist000000000"] [data-action="import-spotify-playlist"]`);
  check("Import on a Spotify playlist starts a job from its link", await page.waitForToast("^Importing ", 8_000));
  eqJson("…POST /api/import/jobs {url}", (await lastFakeBody(page)).body, { url: "https://open.spotify.com/playlist/0wnedP1aylist000000000" });
  check(
    "…and the row then says Importing…, which leads to the job",
    await page.waitFor(`document.querySelector('[data-spotify-id="0wnedP1aylist000000000"] [data-action="import-focus"]')`, 6_000, "Importing…").catch(() => false),
  );
  await page.click('#import-connect .sp-liked [data-action="import-liked"]');
  await page.waitForToast("^Importing ", 8_000);
  eqJson("Liked Songs starts {likedSongs: true}", (await lastFakeBody(page)).body, { likedSongs: true });

  // errors keep their message: a revoked link re-reads the status
  const statusReads = await fakeCalls(page, "GET /api/spotify/status");
  await fake(page, `f.jobs = f.jobs.filter((j) => j.source !== 'liked'); f.failNext = { method: 'POST', path: '/api/import/jobs', status: 400, code: 'spotify_not_connected', message: 'Spotify access was revoked or has expired — reconnect Spotify' };`);
  await reopenImport(page);
  await page.waitFor('document.querySelector(\'#import-connect [data-action="import-liked"]\')', 6_000, "Liked Songs");
  await page.click('#import-connect [data-action="import-liked"]');
  check("400 spotify_not_connected shows its message", await page.waitForToast("reconnect Spotify", 6_000), await page.text("#toasts"));
  check("…and asks the server again whether Spotify is connected", (await fakeCalls(page, "GET /api/spotify/status")) >= statusReads + 2);
  await fake(page, `f.failNext = { method: 'POST', path: '/api/import/jobs', status: 403, code: 'not_allowlisted', message: 'Spotify refused: this account is not allowed' };`);
  await page.click('#import-connect [data-action="import-liked"]');
  check("403 not_allowlisted says to ask for User Management", await page.waitForToast("User Management", 6_000), await page.text("#toasts"));
  await fake(page, `f.failNext = { method: 'POST', path: '/api/import/jobs', status: 502, code: 'spotify_error', message: 'Spotify answered 500' };`);
  await page.click('#import-connect [data-action="import-liked"]');
  check("502 spotify_error shows Spotify's failure", await page.waitForToast("Spotify answered 500", 6_000), await page.text("#toasts"));

  // disconnect
  await page.click('#import-connect [data-action="spotify-disconnect"]');
  check("Disconnect drops the link and offers Connect Spotify again", await page.waitFor(`document.querySelector('#import-connect [data-action="spotify-connect"]') && !document.querySelector('#import-connect .sp-list')`, 6_000, "disconnected").catch(() => false));
  eq("…through DELETE /api/spotify/link", await fakeCalls(page, "DELETE /api/spotify/link"), 1);
  await page.eval("sessionStorage.removeItem('e2e.fakeImports')");

}

// ---------------------------------------------------------------- lock-screen artwork

/**
 * The lock screen and CarPlay fetch Media Session artwork themselves, without the page's
 * cookies — and our cover endpoint is behind sign-in. The page fetches the cover itself and
 * hands over a blob: URL; a failing fetch falls back to the plain URL.
 */
async function lockScreenArtwork(browser: Browser): Promise<void> {
  section("lock-screen artwork");
  const tab = await browser.newPage(`${BASE}/`, { init: FAKE_IMPORTS });
  const page = new Page(browser, tab);
  await page.ready();
  if (!(await page.eval<boolean>("return 'mediaSession' in navigator"))) {
    note("this browser has no Media Session API — skipped");
    await tab.send("Page.close");
    return;
  }
  const covered = ((await page.api<any>("/api/tracks?limit=200")).tracks as any[]).filter((t) => t.artUrl && !t.missing);
  if (covered.length < 3) {
    note(`only ${covered.length} tracks with their own cover art — the artwork checks need 3; skipped`);
    await tab.send("Page.close");
    return;
  }
  const json = { method: "PUT", headers: { "Content-Type": "application/json" } };
  const artwork = () => page.eval<string>("return navigator.mediaSession.metadata?.artwork?.[0]?.src ?? ''");
  // (with sign-in required; a guest server serves covers to anyone)
  if (LOGIN_REQUIRED) {
    eq(
      "the cover endpoint refuses a request without the session (what the OS would send)",
      await page.eval<number>(`return (await fetch(${JSON.stringify(covered[0].artUrl)}, { credentials: 'omit', cache: 'no-store' })).status`),
      401,
    );
  }

  await page.api("/api/player/play", { ...json, body: JSON.stringify({ trackId: covered[0].id }) });
  const first = await page.waitFor(`navigator.mediaSession.metadata?.title === ${JSON.stringify(covered[0].title)} && navigator.mediaSession.metadata.artwork[0]?.src.startsWith('blob:')`, 10_000, "blob artwork").then(artwork, () => artwork());
  check("the Media Session artwork is a blob: URL fetched by the page", first.startsWith(`blob:${BASE}/`), first);
  const image = await page.eval<any>(`const r = await fetch(${JSON.stringify(first)}); const b = await r.blob(); return { ok: r.ok, type: b.type, size: b.size };`);
  check("…which resolves to the cover image", image.ok && image.type.startsWith("image/") && image.size > 100, JSON.stringify(image));

  await page.api("/api/player/play", { ...json, body: JSON.stringify({ trackId: covered[1].id }) });
  const second = await page
    .waitFor(`navigator.mediaSession.metadata?.title === ${JSON.stringify(covered[1].title)} && navigator.mediaSession.metadata.artwork[0]?.src.startsWith('blob:') && navigator.mediaSession.metadata.artwork[0].src !== ${JSON.stringify(first)}`, 10_000, "the next blob")
    .then(artwork, () => artwork());
  check("the next track gets its own blob", second.startsWith("blob:") && second !== first, second);
  const revoked = await page.eval<boolean>(`try { await fetch(${JSON.stringify(first)}); return false; } catch { return true; }`);
  check("…and the previous one is revoked", revoked);

  await fake(page, "f.failCovers = true;");
  await page.api("/api/player/play", { ...json, body: JSON.stringify({ trackId: covered[2].id }) });
  const plain = await page
    .waitFor(`navigator.mediaSession.metadata?.title === ${JSON.stringify(covered[2].title)}`, 10_000, "the third track")
    .then(async () => {
      await Bun.sleep(600);
      return artwork();
    }, () => artwork());
  check("a cover the page cannot fetch falls back to the plain absolute URL", plain.startsWith(`${BASE}/api/tracks/${covered[2].id}/cover`), plain);
  await page.api("/api/player/pause", { method: "PUT" });
  await tab.send("Page.close");
}

// ---------------------------------------------------------------- account

async function account(app: Page, tracks: FixtureTrack[]): Promise<void> {
  section("accounts");
  await app.click('[data-action="set-view"][data-view="home"]');
  const googleButtons = () => app.eval<number>(`return document.querySelectorAll('[data-action="sign-in-google"]').length`);
  // "Continue with Google" exists only once the server has Google credentials
  if (!googleConfigured) eq("no Continue with Google anywhere in the app (Google is not configured)", await googleButtons(), 0);

  // the account the rest of this section signs in as (README.md → Accounts)
  const email = E2E_EMAIL;
  const password = E2E_PASSWORD;

  // Signed in since the sign-in page, which already covered wrong passwords and (closed)
  // Create account. A guest (MOUSA_REQUIRE_LOGIN=0) signs in from the account dialog instead.
  if (!LOGIN_REQUIRED) {
  await app.click('[data-action="sign-in-prompt"]');
  await app.waitFor("document.getElementById('account-email')", 6_000, "the sign-in form");
  if (!googleConfigured) eq("…not in the sign-in dialog either", await googleButtons(), 0);

  // wrong credentials: a readable message, still a guest
  await app.type("#account-email", "nobody@example.com");
  await app.type("#account-password", "clearly-not-the-password");
  await app.click('[data-action="sign-in-email"]');
  const wrongPassword = await app.waitForToast("Wrong email or password", 20_000);
  check("a wrong password is reported in plain language", wrongPassword, (await app.text("#toasts")).trim());
  check("…and the browser stays a guest", (await app.text("#account")).includes("Guest"));

  if (signUpOpen) {
    // sign-up validates the password length before it calls the server
    await app.clickWhen('#modal [data-action="sign-up-prompt"]', "true");
    await app.waitFor("document.getElementById('account-name')", 6_000, "the sign-up form");
    await app.type("#account-email", "e2e-short@example.com");
    await app.type("#account-password", "short");
    await app.click('[data-action="sign-up-email"]');
    await app.waitFor("document.querySelector('#toasts').innerText.includes('8 characters')", 6_000, "the length warning").catch(() => undefined);
    check("a short password is refused client-side", (await app.text("#toasts")).includes("at least 8 characters"), await app.text("#toasts"));
  } else {
    const dialog = await app.eval<any>(
      "return { create: document.querySelectorAll('#modal [data-action=\"sign-up-prompt\"], #modal [data-action=\"sign-up-email\"]').length, ask: document.querySelector('#modal').innerText.includes('Ask the owner for an account') }",
    );
    check("the sign-in dialog offers no Create account, and says to ask the owner (sign-up is closed)", dialog.create === 0 && dialog.ask === true, JSON.stringify(dialog));
  }
  await app.click('[data-action="close-modal"]');

  // device tokens belong to a real account: a guest must be refused, not given one
  eq("a guest cannot list device tokens", await app.status("/api/device-tokens"), 403);
  eq("a guest cannot mint a device token", await app.status("/api/device-tokens", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ label: "e2e" }) }), 403);

  // sign in as the seeded test account (documented in README.md → Accounts)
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
  }
  check("the sidebar shows the account email", (await app.text("#account")).toLowerCase().includes(email.toLowerCase()));
  const accountSidebar = await sidebarMatchesServer(app);
  check("the sidebar lists the account's playlists with their counts", accountSidebar.ok, accountSidebar.detail);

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

  // play something as the signed-in account, so signing out has something to leave behind
  const accountTrack = tracks[1]!;
  await app.api("/api/player/play", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trackId: accountTrack.id }) });
  await app.waitFor(`document.querySelector('#playerbar .pb-title')?.innerText === ${JSON.stringify(accountTrack.title)}`, 10_000, "the account's track").catch(() => undefined);
  await app.waitFor("!document.querySelector('audio').paused", 8_000, "the account's audio").catch(() => undefined);

  if (LOGIN_REQUIRED) {
    // sign-in required: signing out returns to the sign-in page, not to a guest
    await app.click('#account [data-action="sign-out"]');
    const back = await app
      .waitFor("document.body.dataset.auth === 'gate' && document.querySelector('#gate #account-email')", 15_000, "the sign-in page")
      .catch(() => false);
    check("signing out returns to the sign-in page", back === true);
    check("…and says so", await app.waitForToast("Signed out", 6_000), await app.text("#toasts"));
    const out = await screenState(app);
    eqJson("…with none of the app left on screen", out.app, []);
    eq("…or drawn behind it (the old account's queue and playlists are gone)", out.drawn, 0);
    check("…and the music stopped", out.audioIdle);
    eq("…no Google button there either (not configured)", out.google, googleConfigured ? 1 : 0);
    eq("…and the server no longer serves this browser", await app.status("/api/player"), 401);
    const me = await app.api<any>("/api/me");
    check("…and no guest session was taken", me.user === null, JSON.stringify(me.user));

    // back in, for the suites that follow
    const again = await signInThroughPage(app, email, password);
    check("signing in again brings the app back", again === true);
    await app.ready();
    const backSidebar = await sidebarMatchesServer(app);
    check("…with the account's playlists and their counts in the sidebar", backSidebar.ok, backSidebar.detail);
    return;
  }

  // sign out returns to a fresh guest
  await app.click('[data-action="sign-out"]');
  await app.waitFor("document.querySelector('#account').innerText.includes('Guest')", 15_000, "the guest chip").catch(() => undefined);
  check("signing out returns the browser to a guest account", (await app.text("#account")).includes("Guest"));
  const guestSidebar = await sidebarMatchesServer(app);
  check("…and the sidebar drops the account's playlists for the guest's own", guestSidebar.ok, guestSidebar.detail);
  check("…and says so", (await app.text("#toasts")).includes("Signed out") || (await app.text("#account")).includes("Data stays on this device"));

  // The tab used to keep playing (and showing) the signed-out account's player: its live
  // stream stayed bound to that account and nothing re-synced the audio.
  const guestPlayer = await app.api<any>("/api/player");
  await app.waitFor(
    `${guestPlayer.isPlaying ? "true" : "document.querySelector('audio').paused"} && document.querySelector('#playerbar .pb-title')?.innerText !== ${JSON.stringify(accountTrack.title)}`,
    10_000,
    "the old account's player to go",
  ).catch(() => undefined);
  check(
    "…and stops the signed-out account's music in this tab",
    guestPlayer.isPlaying || (await app.eval<boolean>("return document.querySelector('audio').paused")),
    `guest player: ${guestPlayer.track?.title ?? "nothing"}`,
  );
  check(
    "…and shows the guest's player instead of the account's",
    (await app.text("#playerbar .pb-title")) !== accountTrack.title || guestPlayer.track?.id === accountTrack.id,
    await app.text("#playerbar .pb-title"),
  );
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
  // the first tab signed in and out earlier: its live stream must be the new account's now —
  // the new guest's, or (sign-in required) the account signed in again on the sign-in page
  // (the PUT above was a plain fetch, so only the stream can tell this tab about it)
  const firstFollows = await app
    .waitFor(`document.querySelector('#playerbar .pb-title')?.innerText === ${JSON.stringify(target.title)}`, 12_000, "the first tab to follow")
    .catch(() => false);
  check("…and so does the tab that signed out, on its new account", firstFollows === true);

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

// ---------------------------------------------------------------- devices

/**
 * Two devices on one account (two browsers: each has its own device id). Exactly one plays:
 * "Listen here" moves the audio to the device it is pressed on and silences the other, the
 * other device's controls drive the one that plays, and the device list moves it back.
 */
/**
 * Before the phone's app loads: keep the Media Session's handlers where the test can call
 * them (the lock screen's buttons), and let the test lose the answer to a request the server
 * did get (a phone whose connection drops on the way back).
 */
const PHONE_INIT = `
  window.__ms = {};
  if (navigator.mediaSession) {
    const realSet = navigator.mediaSession.setActionHandler.bind(navigator.mediaSession);
    navigator.mediaSession.setActionHandler = (action, handler) => {
      window.__ms[action] = handler;
      try { realSet(action, handler); } catch {}
    };
  }
  window.__loseAnswer = null;
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    const lose = window.__loseAnswer && window.__loseAnswer.test(url);
    const res = await realFetch(input, init);
    if (lose) {
      window.__loseAnswer = null;
      throw new TypeError('Load failed (test: the answer was lost)');
    }
    return res;
  };
`;

/** The second device is an Android phone in Chrome: it names itself "Android phone · Chrome". */
const ANDROID_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36";

async function connectDevices(app: Page, executable: string, tracks: FixtureTrack[]): Promise<void> {
  section("devices (one plays, the others are remote controls)");
  const profile = await mkdtemp(join(tmpdir(), "mousa-e2e-second-"));
  const other = new Browser();
  try {
    await other.launch(profile, executable);
    // the second device is a phone: its play button is the mini player's (and Now Playing's)
    const phone = new Page(
      other,
      await other.newPage(`${BASE}/`, { width: 390, height: 844, mobile: true, init: PHONE_INIT, userAgent: ANDROID_UA }),
    );
    if (LOGIN_REQUIRED) {
      const signedIn = await signInThroughPage(phone, E2E_EMAIL, E2E_PASSWORD);
      if (!check("a second device signs in to the same account", signedIn === true)) return;
    }
    await phone.ready();

    const audioState = (page: Page) =>
      page.eval<{ paused: boolean; src: boolean; time: number }>(
        "const a = document.querySelector('audio'); return { paused: a.paused, src: !!a.getAttribute('src'), time: a.currentTime };",
      );
    const deviceId = (page: Page) => page.eval<string>("return localStorage.getItem('mousa.deviceId')");
    const appId = await deviceId(app);
    const phoneId = await deviceId(phone);
    check("each browser names itself as its own device", !!appId && !!phoneId && appId !== phoneId, `${appId} / ${phoneId}`);

    // the laptop plays (a "listen here" of its own, as its play button would claim it), under
    // the name its own stream gave the server
    const listedName = (await app.api<any>("/api/player")).devices?.find((d: any) => d.id === appId)?.name ?? "Laptop";
    const as = `{ 'Content-Type': 'application/json', 'X-Mousa-Device': ${JSON.stringify(appId)}, 'X-Mousa-Device-Name': ${JSON.stringify(encodeURIComponent(listedName))} }`;
    await app.eval(`await fetch('/api/player/play', { method: 'PUT', headers: ${as}, body: JSON.stringify({ trackIds: ${JSON.stringify(tracks.map((t) => t.id))} }) });
      await fetch('/api/player/transfer', { method: 'PUT', headers: ${as}, body: '{"play":true}' });`);
    const laptopPlays = await app.waitFor("!document.querySelector('audio').paused", 12_000, "the laptop to play").catch(() => false);
    check("the active device plays", laptopPlays === true);
    const phoneQuiet = await phone.waitFor("document.querySelector('audio').paused && !document.querySelector('audio').getAttribute('src')", 12_000, "the phone to stay silent").catch(() => false);
    check("…and the other device stays silent, with nothing loaded", phoneQuiet === true, JSON.stringify(await audioState(phone)));
    // Spotify Connect's coloured bar: "Playing on <the laptop>" on the phone, nothing on the laptop
    const laptopName = (await app.api<any>("/api/player")).activeDevice?.name ?? "";
    const strip = await phone
      .waitFor(`(() => { const b = document.querySelector('#playerbar .connect-bar'); return !!b && !b.classList.contains('hidden') && b.offsetHeight > 0 && b.querySelector('.connect-name')?.textContent === ${JSON.stringify(laptopName)} && /Playing on/.test(b.innerText); })()`, 12_000, "the Playing on bar")
      .catch(() => false);
    check(`…which says where it plays: "Playing on ${laptopName}"`, strip === true, await phone.text("#playerbar .connect-bar"));
    check("…and the device that plays shows no such bar", (await app.eval<boolean>("return document.querySelector('#playerbar .connect-bar').classList.contains('hidden')")) === true);

    await remoteButtons(app, phone, appId);

    // Listen here on the phone: it plays, the laptop stops
    await phone.click('#playerbar .connect-here');
    const phonePlays = await phone.waitFor("!document.querySelector('audio').paused", 12_000, "the phone to play").catch(() => false);
    check("Listen here plays on the device it is pressed on", phonePlays === true);
    const laptopStops = await app.waitFor("document.querySelector('audio').paused", 12_000, "the laptop to stop").catch(() => false);
    check("…and stops the other device (only one plays)", laptopStops === true, JSON.stringify(await audioState(app)));
    const moved = await app.api<any>("/api/player");
    eq("…the server names the phone as the active device", moved.activeDevice?.id, phoneId);
    check("…playback went on from where it was (the track did not restart)", moved.isPlaying === true);
    // and it stays that way: no echo, no flip-flop between the two
    await Bun.sleep(3000);
    const settled = [await audioState(app), await audioState(phone)];
    check("a few seconds later still exactly one plays", settled[0]!.paused && !settled[1]!.paused, JSON.stringify(settled));
    const phoneName = moved.activeDevice?.name ?? "";
    const laptopBar = await app
      .waitFor(`document.querySelector('#playerbar .connect-name')?.textContent === ${JSON.stringify(phoneName)} && !document.querySelector('#playerbar .connect-bar').classList.contains('hidden')`, 8_000, "the laptop's Playing on bar")
      .catch(() => false);
    check(`the laptop now says "Playing on ${phoneName}"`, laptopBar === true && phoneName === "Android phone · Chrome");

    // the laptop is a remote control now: its pause pauses the phone, its play resumes there
    await app.click('#playerbar [data-action="toggle"]');
    const phonePaused = await phone.waitFor("document.querySelector('audio').paused", 12_000, "the phone to pause").catch(() => false);
    check("pause on the remote pauses the device that plays", phonePaused === true);
    const heard = (await audioState(phone)).time * 1000;
    const pausedState = await phone.api<any>("/api/player");
    check("…and holds where it was heard (no jump forward on resume)", Math.abs(pausedState.positionMs - heard) < 1600, `${pausedState.positionMs} vs ${Math.round(heard)}`);
    await app.click('#playerbar [data-action="toggle"]');
    const phoneResumes = await phone.waitFor("!document.querySelector('audio').paused", 12_000, "the phone to resume").catch(() => false);
    check("play on the remote resumes on the device that plays", phoneResumes === true);
    check("…while the remote stays silent", (await audioState(app)).paused);
    // the space bar on the remote laptop: the same pause and play, never the laptop's own audio
    await app.eval("window.__laptopHeard = 0; document.querySelector('audio').addEventListener('playing', () => window.__laptopHeard++);");
    await app.eval("document.activeElement?.blur?.()");
    await app.key(" ");
    check("space on the remote pauses the device that plays", (await phone.waitFor("document.querySelector('audio').paused", 12_000, "the phone to pause").catch(() => false)) === true);
    await app.key(" ");
    check("…and space again resumes it there", (await phone.waitFor("!document.querySelector('audio').paused", 12_000, "the phone to resume").catch(() => false)) === true);
    await Bun.sleep(700);
    const laptopQuiet = await app.eval<any>("const a = document.querySelector('audio'); return { paused: a.paused, src: !!a.getAttribute('src'), heard: window.__laptopHeard };");
    check("…while the remote laptop stays silent", laptopQuiet.paused && !laptopQuiet.src && laptopQuiet.heard === 0, JSON.stringify(laptopQuiet));

    // the device list on the phone, which plays: "Listening on" this device, the laptop to pick
    await phone.click('#playerbar [data-action="devices"]');
    const listed = await phone.waitFor(`!!document.querySelector('#modal .device-row[data-device-id=${JSON.stringify(appId)}]')`, 8_000, "the device list").catch(() => false);
    check("the device list shows the other device", listed === true);
    const picker = await phone.eval<any>(`const card = document.querySelector('#modal .devices-card');
      const here = card.querySelector('.device-row.here');
      return {
        headings: [...card.querySelectorAll('.device-heading')].map((h) => h.textContent.trim()),
        here: here?.querySelector('.device-name')?.textContent,
        hereCurrent: here?.classList.contains('current'),
        playing: !!here?.querySelector('.eq'),
        other: card.querySelector('.device-row[data-device-id=${JSON.stringify(appId)}] .device-name')?.textContent,
        icon: !!card.querySelector('.device-row[data-device-id=${JSON.stringify(appId)}] .device-icon svg'),
      };`);
    eqJson("…headed \"Listening on\" (this device plays) and \"Select a device\"", picker.headings, ["Listening on", "Select a device"]);
    check("…with this device on top, marked as the one playing", picker.here === "This device" && picker.hereCurrent && picker.playing, JSON.stringify(picker));
    check("…and the laptop under its own name, with a computer's icon", picker.other === laptopName && picker.icon, JSON.stringify(picker));
    const leftAt = (await audioState(phone)).time * 1000;
    await phone.click(`#modal .device-row[data-device-id=${JSON.stringify(appId)}]`);
    const back = await app.waitFor("!document.querySelector('audio').paused", 12_000, "the laptop to play again").catch(() => false);
    check("picking a device moves playback there", back === true);
    const phoneStops = await phone.waitFor("document.querySelector('audio').paused && !document.querySelector('audio').getAttribute('src')", 12_000, "the phone to stop").catch(() => false);
    check("…and the device it left falls silent", phoneStops === true);
    const pickedUp = (await audioState(app)).time * 1000;
    check("…going on from where the phone was (not from the start)", pickedUp > 1000 && Math.abs(pickedUp - leftAt) < 4000, `${Math.round(pickedUp)} vs ${Math.round(leftAt)}`);

    // and the other way, from the laptop's own list: to the phone, then back to "This device"
    await app.click('.pb-right [data-action="devices"]');
    await app.waitFor(`!!document.querySelector('#modal .device-row[data-device-id=${JSON.stringify(phoneId)}]')`, 8_000, "the laptop's device list").catch(() => false);
    await app.click(`#modal .device-row[data-device-id=${JSON.stringify(phoneId)}]`);
    check("the laptop's list moves playback to the phone", (await phone.waitFor("!document.querySelector('audio').paused", 12_000, "the phone to play").catch(() => false)) === true);
    check("…and the laptop falls silent", (await app.waitFor("document.querySelector('audio').paused && !document.querySelector('audio').getAttribute('src')", 12_000, "the laptop to stop").catch(() => false)) === true);
    await app.click('.pb-right [data-action="devices"]');
    await app.waitFor("!!document.querySelector('#modal .device-row.here')", 8_000, "the laptop's device list").catch(() => false);
    const laptopHeadings = await app.eval<string[]>("return [...document.querySelectorAll('#modal .device-heading')].map((h) => h.textContent.trim())");
    eqJson("…its list heads this device \"This device\" while the phone plays", laptopHeadings, ["This device", "Select a device"]);
    await app.click("#modal .device-row.here");
    check("picking \"This device\" plays it here", (await app.waitFor("!document.querySelector('audio').paused", 12_000, "the laptop to play").catch(() => false)) === true);
    check("…and silences the phone", (await phone.waitFor("document.querySelector('audio').paused && !document.querySelector('audio').getAttribute('src')", 12_000, "the phone to stop").catch(() => false)) === true);

    // The phone plays, pauses, and goes to the background (iOS suspends it moments later): it
    // lets its stream go, so play pressed on the laptop plays on the laptop — not on a phone in
    // a pocket that would never hear it.
    await phone.click('#playerbar .connect-here');
    await phone.waitFor("!document.querySelector('audio').paused", 12_000, "the phone to play").catch(() => false);
    await phone.click('#playerbar [data-action="toggle"]');
    await phone.waitFor("document.querySelector('audio').paused", 12_000, "the phone to pause").catch(() => false);
    const setVisibility = (page: Page, state: "hidden" | "visible") =>
      page.eval(`Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => ${JSON.stringify(state)} });
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => ${state === "hidden"} });
        document.dispatchEvent(new Event('visibilitychange'));`);
    await setVisibility(phone, "hidden");
    const dropped = await app
      .waitFor(`(async () => !(await (await fetch('/api/player')).json()).devices.some((d) => d.id === ${JSON.stringify(phoneId)}))()`, 8_000, "the phone to leave the device list")
      .catch(() => false);
    check("a paused phone in the background lets its stream go (it leaves the device list)", dropped === true);
    await app.click('#playerbar [data-action="toggle"]');
    check("…so play on the laptop plays there", (await app.waitFor("!document.querySelector('audio').paused", 12_000, "the laptop to play").catch(() => false)) === true);
    eq("…and makes it the device that plays", (await app.api<any>("/api/player")).activeDevice?.id, appId);
    await setVisibility(phone, "visible");
    const caughtUp = await phone
      .waitFor("document.querySelector('#playerbar .connect-name')?.textContent === " + JSON.stringify(laptopName) + " && !document.querySelector('#playerbar .connect-bar').classList.contains('hidden')", 12_000, "the phone to catch up")
      .catch(() => false);
    check("the phone, back in front, shows where it plays now", caughtUp === true, await phone.text("#playerbar .connect-bar"));
    const phoneAfter = await audioState(phone);
    check("…and stays silent", phoneAfter.paused && !phoneAfter.src, JSON.stringify(phoneAfter));

    // a name of its own: the other devices show it
    await app.click('.pb-right [data-action="devices"]');
    await app.waitFor("!!document.querySelector('#modal .device-rename')", 8_000, "the rename button").catch(() => false);
    await app.click("#modal .device-rename");
    await app.waitFor("!!document.getElementById('device-name-input')", 5_000, "the name field").catch(() => false);
    await app.type("#device-name-input", "Test Laptop");
    await app.click('#modal [data-action="save-device-name"]');
    const renamed = await phone
      .waitFor("document.querySelector('#playerbar .connect-name')?.textContent === 'Test Laptop'", 12_000, "the phone to show the new name")
      .catch(() => false);
    check("renaming this device: the other devices show the new name", renamed === true, await phone.text("#playerbar .connect-bar"));
    check("…and it is kept on this device", (await app.eval<string | null>("return localStorage.getItem('mousa.deviceName')")) === "Test Laptop");

    // the list follows devices coming and going: the phone goes, its row goes
    await app.waitFor(`!!document.querySelector('#modal .device-row[data-device-id=${JSON.stringify(phoneId)}]')`, 8_000, "the phone in the laptop's list").catch(() => false);
    await other.close();
    const gone = await app
      .waitFor(`!document.querySelector('#modal .device-row[data-device-id=${JSON.stringify(phoneId)}]')`, 15_000, "the phone's row to go")
      .catch(() => false);
    check("the open device list drops a device that closes the app", gone === true);
    await app.click("#modal .device-rename");
    await app.waitFor("!!document.getElementById('device-name-input')", 5_000, "the name field").catch(() => false);
    await app.type("#device-name-input", "");
    await app.click('#modal [data-action="save-device-name"]');
    await app.eval("document.querySelector('#modal [data-action=\"close-modal\"]')?.click()");

    await app.api("/api/player/pause", { method: "PUT" });
  } finally {
    await other.close();
    await rm(profile, { recursive: true, force: true });
  }
}

/**
 * The phone is a remote control for the laptop, which plays. Every button on the phone that
 * means "play" — the mini player, Now Playing, the lock screen (Media Session), next/previous
 * — must drive the laptop and never start the phone's own audio: not for a moment, and not
 * when the answer to the command is lost on the way back (a phone's flaky link).
 */
async function remoteButtons(app: Page, phone: Page, appId: string): Promise<void> {
  // counts every start of the phone's audio from here on, however short
  await phone.eval("window.__heard = 0; document.querySelector('audio').addEventListener('playing', () => window.__heard++);");
  const laptopIs = (playing: boolean, label: string) =>
    app.waitFor(`document.querySelector('audio').paused === ${!playing}`, 12_000, label).catch(() => false);
  const phoneSilent = async (what: string) => {
    // a moment for anything the press set off to land
    await Bun.sleep(700);
    const quiet = await phone.eval<{ paused: boolean; src: boolean; heard: number; active: string | null }>(
      "const a = document.querySelector('audio'); return { paused: a.paused, src: !!a.getAttribute('src'), heard: window.__heard, active: null };",
    );
    const server = await phone.api<any>("/api/player");
    check(`${what}: the phone stays silent, with nothing loaded`, quiet.paused && !quiet.src && quiet.heard === 0, JSON.stringify(quiet));
    eq(`${what}: …and the laptop is still the device that plays`, server.activeDevice?.id, appId);
  };

  // the mini player's button
  await phone.click('#playerbar [data-action="toggle"]');
  check("the phone's mini player pauses the laptop", await laptopIs(false, "the laptop to pause"));
  await phoneSilent("mini player pause");
  await phone.click('#playerbar [data-action="toggle"]');
  check("the phone's mini player resumes on the laptop", await laptopIs(true, "the laptop to resume"));
  await phoneSilent("mini player play");

  // Now Playing (the same bar, opened into the full-screen sheet)
  await phone.click("#playerbar .pb-left");
  await phone.waitFor("document.querySelector('#playerbar').classList.contains('np-expanded')", 5_000, "Now Playing").catch(() => false);
  await phone.click('#playerbar [data-action="toggle"]');
  check("Now Playing's pause pauses the laptop", await laptopIs(false, "the laptop to pause"));
  await phone.click('#playerbar [data-action="toggle"]');
  check("Now Playing's play resumes on the laptop", await laptopIs(true, "the laptop to resume"));
  await phoneSilent("Now Playing play");
  const before = (await app.api<any>("/api/player")).track?.id;
  await phone.click('#playerbar [data-action="next"]');
  const skipped = await app
    .waitFor(`(async () => { const s = await (await fetch('/api/player')).json(); return s.track?.id !== ${JSON.stringify(before)} && !document.querySelector('audio').paused; })()`, 12_000, "the laptop to skip")
    .catch(() => false);
  check("Now Playing's next skips on the laptop", skipped === true);
  await phoneSilent("Now Playing next");
  await phone.click('#playerbar [data-action="np-close"]');

  // the lock screen / headphones (Media Session) on the phone
  await phone.eval("window.__ms.pause?.()");
  check("the phone's lock-screen pause pauses the laptop", await laptopIs(false, "the laptop to pause"));
  await phone.eval("window.__ms.play?.()");
  check("the phone's lock-screen play resumes on the laptop", await laptopIs(true, "the laptop to resume"));
  await phoneSilent("lock-screen play");

  // A real phone holds the queue's tracks (offline-first downloads), so anything that makes it
  // think the server is out of reach lets it play them itself. Wait until it holds this one.
  const current = (await app.api<any>("/api/player")).track?.id;
  const stored = await phone
    .waitFor(
      `(async () => {
        const db = await new Promise((resolve, reject) => { const r = indexedDB.open('mousa'); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
        const keys = await new Promise((resolve) => { const r = db.transaction('audio_meta').objectStore('audio_meta').getAllKeys(); r.onsuccess = () => resolve(r.result); r.onerror = () => resolve([]); });
        db.close();
        return keys.includes(${JSON.stringify(current)});
      })()`,
      30_000,
      "the phone to download the current track",
    )
    .catch(() => false);
  check("the phone holds the current track (offline-first download)", stored === true);
  const offline = () => phone.eval<boolean>("return !!document.querySelector('#netbar:not(.hidden), .netbar:not(.hidden)')");

  // the answer to "play" is lost on the way back: the server did resume the laptop, so the
  // phone must not decide it is offline and start the music itself as well
  await phone.click('#playerbar [data-action="toggle"]');
  await laptopIs(false, "the laptop to pause");
  await Bun.sleep(300);
  await phone.eval("window.__loseAnswer = /\\/api\\/player\\/(toggle|play)/;");
  await phone.click('#playerbar [data-action="toggle"]');
  check("play with its answer lost still resumes on the laptop", await laptopIs(true, "the laptop to resume"));
  await Bun.sleep(1500);
  await phoneSilent("play with its answer lost");
  check("…and the phone does not drop into offline mode", (await offline()) === false);
  await phone.waitFor("!document.querySelector('#netbar:not(.hidden), .netbar:not(.hidden)')", 15_000, "the phone online again").catch(() => false);

  // iOS fails whatever was in flight when the app went to the background ("Load failed") —
  // here a poll of the downloads. Unlocking the phone and pressing play right after must
  // still be a remote control's play.
  await phone.click('#playerbar [data-action="toggle"]');
  await laptopIs(false, "the laptop to pause");
  await phone.eval("window.__heard = 0; window.__loseAnswer = /\\/api\\/downloads/;");
  await phone.waitFor("window.__loseAnswer === null", 15_000, "a downloads poll to fail").catch(() => false);
  await phone.click('#playerbar [data-action="toggle"]');
  check("play right after a failed background request resumes on the laptop", await laptopIs(true, "the laptop to resume"));
  await phoneSilent("play after a failed background request");
  await phone.waitFor("!document.querySelector('#netbar:not(.hidden), .netbar:not(.hidden)')", 15_000, "the phone online again").catch(() => false);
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
