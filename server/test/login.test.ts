/**
 * Sign-in required (the default): the gate on every /api route, the public routes, guest
 * sign-in refused, the shared server token vs device tokens, MOUSA_SEED_USERS and the
 * seed:user CLI, and what /api/me tells the UI (Google button, token prompt).
 *
 * Server modules read their env once, at import, and the bunfig preload (setup.ts) runs the
 * rest of the suite with MOUSA_REQUIRE_LOGIN=0 — so each scenario below runs in a child
 * `bun test` of this file with its own env and throwaway folders:
 *   - "default": MOUSA_REQUIRE_LOGIN unset (the real default), no MOUSA_TOKEN, no Google;
 *   - "token":   MOUSA_REQUIRE_LOGIN=1, MOUSA_TOKEN set, dummy Google credentials.
 *
 *   bun test server/test/login.test.ts
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCENARIO = process.env.MOUSA_LOGIN_TEST_SCENARIO as "default" | "token" | undefined;
/** Only used to build the trusted origin for better-auth; nothing listens on it. */
const PORT = 18824;
const ORIGIN = `http://localhost:${PORT}`;
const SERVER_TOKEN = "login-test-server-token";
const CONFIG_TS = resolve(import.meta.dir, "../src/config.ts");
const SEED_CLI = resolve(import.meta.dir, "../scripts/seed-user.ts");

// ---------------------------------------------------------------- parent: spawn the scenarios

if (!SCENARIO) {
  const base = process.env.MOUSA_DATA_DIR ?? tmpdir();
  mkdirSync(base, { recursive: true });

  /** A child env with no auth settings leaking in from the parent or from other test files. */
  function cleanEnv(extra: Record<string, string>): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue;
      if (/^(MOUSA_REQUIRE_LOGIN|MOUSA_TOKEN|MOUSA_SEED_USERS|GOOGLE_CLIENT_ID|GOOGLE_CLIENT_SECRET|MOUSA_PUBLIC_URL)$/.test(key)) continue;
      env[key] = value;
    }
    return { ...env, ...extra };
  }

  describe("MOUSA_REQUIRE_LOGIN", () => {
    const root = mkdtempSync(join(base, "login-config-"));
    const requireLoginWith = (value: string | undefined): string => {
      const env = cleanEnv({ MOUSA_DATA_DIR: join(root, "data"), MOUSA_MUSIC_DIR: join(root, "music") });
      if (value !== undefined) env.MOUSA_REQUIRE_LOGIN = value;
      const proc = Bun.spawnSync(
        [process.execPath, "-e", `const c = await import(${JSON.stringify(CONFIG_TS)}); console.log(String(c.REQUIRE_LOGIN));`],
        { env, stdout: "pipe", stderr: "pipe" },
      );
      return proc.stdout.toString().trim();
    };

    test("is on by default and only an explicit 0/false/no/off turns it off", () => {
      expect(requireLoginWith(undefined)).toBe("true");
      expect(requireLoginWith("")).toBe("true");
      expect(requireLoginWith("1")).toBe("true");
      expect(requireLoginWith("yes")).toBe("true");
      expect(requireLoginWith("0")).toBe("false");
      expect(requireLoginWith("false")).toBe("false");
      expect(requireLoginWith(" OFF ")).toBe("false");
      expect(requireLoginWith("no")).toBe("false");
      rmSync(root, { recursive: true, force: true });
    });
  });

  const scenarios: [string, "default" | "token", Record<string, string>][] = [
    ["sign-in required by default (isolated process)", "default", {}],
    [
      "sign-in required behind MOUSA_TOKEN, Google configured (isolated process)",
      "token",
      {
        MOUSA_REQUIRE_LOGIN: "1",
        MOUSA_TOKEN: SERVER_TOKEN,
        GOOGLE_CLIENT_ID: "dummy-client-id.apps.googleusercontent.com",
        GOOGLE_CLIENT_SECRET: "dummy-secret",
      },
    ],
  ];
  for (const [name, scenario, extra] of scenarios) {
    test(name, async () => {
      const root = mkdtempSync(join(base, `login-${scenario}-`));
      try {
        const proc = Bun.spawn([process.execPath, "test", import.meta.path], {
          env: cleanEnv({
            ...extra,
            MOUSA_LOGIN_TEST_SCENARIO: scenario,
            MOUSA_DATA_DIR: join(root, "data"),
            MOUSA_MUSIC_DIR: join(root, "music"),
            MOUSA_PORT: String(PORT),
          }),
          stdout: "pipe",
          stderr: "pipe",
        });
        const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
        if (code !== 0) console.error(out + err);
        expect(code).toBe(0);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }, 120_000);
  }
} else {
  await scenario(SCENARIO);
}

// ---------------------------------------------------------------- child: one scenario

async function scenario(which: "default" | "token"): Promise<void> {
  // The preload (setup.ts) set MOUSA_REQUIRE_LOGIN=0 for the rest of the suite. The default
  // scenario is about the variable being *unset*, so take it away again before any server
  // module reads it; the parent passed everything else.
  if (which === "default") delete process.env.MOUSA_REQUIRE_LOGIN;
  const root = resolve(process.env.MOUSA_DATA_DIR as string, "..");
  mkdirSync(process.env.MOUSA_DATA_DIR as string, { recursive: true });
  mkdirSync(process.env.MOUSA_MUSIC_DIR as string, { recursive: true });

  const config = await import("../src/config.ts");
  const { db } = await import("../src/db.ts");
  const authModule = await import("../src/auth.ts");
  await authModule.ensureAuthTables();
  const { handleApi, PUBLIC_API_PATHS } = await import("../src/api.ts");
  const seed = await import("../src/seed.ts");
  const library = await import("../src/library.ts");

  const withToken = which === "token";

  // a real file to stream, so the stream assertions see bytes and Range, not just a status
  // (real audio when ffmpeg is around, so a library scan keeps it as the same track)
  const audioPath = join(process.env.MOUSA_MUSIC_DIR as string, "login-test.m4a");
  const haveFfmpeg = !!Bun.which("ffmpeg") && !!Bun.which("ffprobe");
  if (haveFfmpeg) {
    Bun.spawnSync(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "aac", "-b:a", "64k", audioPath]);
  } else {
    writeFileSync(audioPath, Buffer.alloc(4096, 7));
  }
  const trackId = library.upsertTrack({
    videoId: "logintest01",
    title: "Login Test",
    rawTitle: "Login Test",
    artist: "Tester",
    album: null,
    durationMs: 1000,
    filePath: audioPath,
    fileName: "login-test.m4a",
    fileSize: Bun.file(audioPath).size,
    mime: "audio/mp4",
    thumbnailUrl: null,
    coverPath: null,
    channel: null,
    source: "local",
  }).id;

  interface Call {
    status: number;
    body: any;
    headers: Headers;
  }

  /** One request through the same routing index.ts does: better-auth for /api/auth, else handleApi. */
  async function call(
    method: string,
    path: string,
    options: { cookie?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<Call> {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (options.cookie) headers.Cookie = options.cookie;
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    const req = new Request(`${ORIGIN}${path}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const url = new URL(req.url);
    const res = url.pathname.startsWith("/api/auth/") ? await authModule.auth.handler(req) : await handleApi(req, url);
    const type = res.headers.get("content-type") ?? "";
    // never drain a stream (SSE stays open): read JSON bodies only
    let body: any = null;
    if (type.includes("application/json")) body = await res.json().catch(() => null);
    else await res.body?.cancel().catch(() => undefined);
    return { status: res.status, body, headers: res.headers };
  }

  /** The session cookie better-auth set, ready to send back. */
  function sessionCookie(res: Call): string {
    const cookies = res.headers.getSetCookie().map((c) => c.split(";")[0] as string);
    return cookies.filter((c) => c.startsWith("better-auth.session_token=")).join("; ");
  }

  async function signIn(email: string, password: string): Promise<{ status: number; cookie: string }> {
    const res = await call("POST", "/api/auth/sign-in/email", { body: { email, password }, headers: { Origin: ORIGIN } });
    return { status: res.status, cookie: sessionCookie(res) };
  }

  /** Sign-up is closed: an account made the operator's way (as seed:user does), then signed in. */
  async function memberSignedIn(email: string, password: string): Promise<{ cookie: string; id: string }> {
    expect(await seed.ensureAccount({ email, password, name: "Login Tester" })).toBe("created");
    const res = await signIn(email, password);
    expect(res.status).toBe(200);
    const id = (db.query("SELECT id FROM user WHERE email = ?").get(email) as { id: string }).id;
    return { cookie: res.cookie, id };
  }

  const anonymousUsers = () => (db.query("SELECT COUNT(*) AS n FROM user WHERE isAnonymous = 1").get() as { n: number }).n;
  const userCount = () => (db.query("SELECT COUNT(*) AS n FROM user").get() as { n: number }).n;

  /** One route of every family the gate has to cover. */
  const GATED: [string, string][] = [
    ["GET", "/api/tracks"],
    ["GET", `/api/tracks/${trackId}`],
    ["GET", `/api/tracks/${trackId}/stream`],
    ["HEAD", `/api/tracks/${trackId}/stream`],
    ["GET", `/api/tracks/${trackId}/cover`],
    ["DELETE", `/api/tracks/${trackId}`],
    ["GET", "/api/artists"],
    ["GET", "/api/recent"],
    ["GET", "/api/stats"],
    ["GET", "/api/search?q=anything"],
    ["GET", "/api/suggest?q=anything"],
    ["GET", "/api/downloads"],
    ["POST", "/api/downloads"],
    ["POST", "/api/downloads/clear"],
    ["GET", "/api/playlists"],
    ["POST", "/api/playlists"],
    ["GET", "/api/playlists/1"],
    ["GET", "/api/player"],
    ["GET", "/api/player/events"],
    ["PUT", "/api/player/play"],
    ["PUT", "/api/player/pause"],
    ["PUT", "/api/player/volume"],
    ["POST", "/api/player/queue"],
    ["POST", "/api/library/scan"],
    ["POST", "/api/library/scan?async=1"],
    ["GET", "/api/import/spotify/preview?url=x"],
    ["POST", "/api/import/spotify"],
    ["GET", "/api/device-tokens"],
    ["POST", "/api/account/password"],
    ["GET", "/api/spotify/status"],
    // an unknown route is refused before routing, so the API cannot be enumerated
    ["GET", "/api/does-not-exist"],
  ];

  test(`REQUIRE_LOGIN is on (${which === "default" ? "MOUSA_REQUIRE_LOGIN unset" : "MOUSA_REQUIRE_LOGIN=1"})`, () => {
    expect(config.REQUIRE_LOGIN).toBe(true);
    expect(process.env.MOUSA_REQUIRE_LOGIN).toBe(which === "default" ? undefined : "1");
  });

  test("the public routes are exactly health, me and the Spotify callback", () => {
    expect([...PUBLIC_API_PATHS].sort()).toEqual(["/api/health", "/api/me", "/api/spotify/callback"]);
  });

  describe("guest (anonymous) sign-in", () => {
    test("is refused and creates no account", async () => {
      const before = userCount();
      const res = await call("POST", "/api/auth/sign-in/anonymous", { headers: { Origin: ORIGIN } });
      expect([401, 403]).toContain(res.status);
      expect(res.body?.code).toBe("ANONYMOUS_SIGN_IN_DISABLED");
      expect(sessionCookie(res)).toBe("");
      expect(userCount()).toBe(before);
      expect(anonymousUsers()).toBe(0);
    });

    test("is refused through the server-side API too", async () => {
      await expect(authModule.auth.api.signInAnonymous({ headers: new Headers() })).rejects.toThrow();
      expect(anonymousUsers()).toBe(0);
    });
  });

  describe("public routes", () => {
    test("/api/health answers with no credential at all", async () => {
      const res = await call("GET", "/api/health");
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.authRequired).toBe(withToken);
    });

    test("/api/me says nobody is signed in, that sign-in is required, sign-up closed, and whether Google is set up", async () => {
      const res = await call("GET", "/api/me");
      expect(res.status).toBe(200);
      expect(res.body.user).toBeNull();
      expect(res.body.signedIn).toBe(false);
      expect(res.body.requireLogin).toBe(true);
      // the UI hides "Create account": accounts come from the owner
      expect(res.body.signUpEnabled).toBe(false);
      // the UI renders "Continue with Google" only when this is true
      expect(res.body.googleEnabled).toBe(withToken);
      // without MOUSA_TOKEN there is no token to ask for; with it, none was sent
      expect(res.body.tokenAccepted).toBe(!withToken);
    });

    test("the Spotify OAuth callback is reachable without a session or token", async () => {
      const res = await call("GET", "/api/spotify/callback?state=bogus&code=bogus");
      expect(res.status).not.toBe(401);
      expect(res.body?.error?.code).not.toBe("sign_in_required");
    });

    test("Connect Spotify, a page navigation, is refused with a redirect back into the app, not JSON", async () => {
      const res = await call("GET", "/api/spotify/connect", { token: withToken ? SERVER_TOKEN : undefined });
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/?spotify_error=sign_in_required");
    });

    test("email sign-in needs no session (and no MOUSA_TOKEN)", async () => {
      const email = `public-${which}@example.com`;
      const { cookie } = await memberSignedIn(email, "password-12345");
      expect(cookie).toContain("better-auth.session_token=");
      const session = await call("GET", "/api/auth/get-session", { cookie });
      expect(session.status).toBe(200);
      expect(session.body.user.email).toBe(email);
    });

    test("sign-up is closed: refused, and no account or session is created", async () => {
      const before = userCount();
      const res = await call("POST", "/api/auth/sign-up/email", {
        body: { email: `signup-${which}@example.com`, password: "password-12345", name: "Nobody" },
        headers: { Origin: ORIGIN },
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("EMAIL_PASSWORD_SIGN_UP_DISABLED");
      expect(sessionCookie(res)).toBe("");
      expect(userCount()).toBe(before);
      // not through the server-side API either
      await expect(
        authModule.auth.api.signUpEmail({ body: { email: `signup2-${which}@example.com`, password: "password-12345", name: "Nobody" } }),
      ).rejects.toThrow();
      expect(userCount()).toBe(before);
    });
  });

  describe("every other route family is gated", () => {
    test("no credential: 401 (sign_in_required, or the token gate's unauthorized)", async () => {
      for (const [method, path] of GATED) {
        const res = await call(method, path);
        expect({ route: `${method} ${path}`, status: res.status }).toEqual({ route: `${method} ${path}`, status: 401 });
        if (method !== "HEAD") {
          expect({ route: `${method} ${path}`, code: res.body?.error?.code }).toEqual({
            route: `${method} ${path}`,
            code: withToken ? "unauthorized" : "sign_in_required",
          });
        }
      }
    });

    test("a signed-in account gets through on all of them", async () => {
      const { cookie } = await memberSignedIn(`member-${which}@example.com`, "password-12345");
      const token = withToken ? SERVER_TOKEN : undefined;
      for (const [method, path] of GATED) {
        // these would reach YouTube or delete the fixture (or, without ffmpeg, rescan it
        // away); the gate is what is under test
        if (/search|suggest|preview|POST \/api\/downloads$|DELETE/.test(`${method} ${path}`)) continue;
        if (!haveFfmpeg && path.startsWith("/api/library/scan")) continue;
        const res = await call(method, path, { cookie, token });
        expect({ route: `${method} ${path}`, refused: res.status === 401 }).toEqual({ route: `${method} ${path}`, refused: false });
      }
      // and the payloads are real
      expect((await call("GET", "/api/tracks", { cookie, token })).body.total).toBeGreaterThanOrEqual(1);
      const range = await call("GET", `/api/tracks/${trackId}/stream`, { cookie, token, headers: { Range: "bytes=0-99" } });
      expect(range.status).toBe(206);
      const events = await call("GET", "/api/player/events", { cookie, token });
      expect(events.status).toBe(200);
      expect(events.headers.get("content-type")).toContain("text/event-stream");
      if (haveFfmpeg) expect((await call("POST", "/api/library/scan?async=1", { cookie, token })).status).toBe(202);
    });

    test("signing out closes the gate again", async () => {
      const email = `signout-${which}@example.com`;
      const { cookie } = await memberSignedIn(email, "password-12345");
      const token = withToken ? SERVER_TOKEN : undefined;
      expect((await call("GET", "/api/playlists", { cookie, token })).status).toBe(200);
      const out = await call("POST", "/api/auth/sign-out", { cookie, headers: { Origin: ORIGIN } });
      expect(out.status).toBe(200);
      const after = await call("GET", "/api/playlists", { cookie, token });
      expect(after.status).toBe(401);
      expect(after.body.error.code).toBe("sign_in_required");
    });
  });

  describe("tokens", () => {
    test("a device token passes on its own, header and ?token=, as its account", async () => {
      const { id } = await memberSignedIn(`car-${which}@example.com`, "password-12345");
      const device = authModule.createDeviceToken(id, "lidarr");
      const header = await call("GET", "/api/playlists", { token: device });
      expect(header.status).toBe(200);
      const stream = await call("GET", `/api/tracks/${trackId}/stream?token=${encodeURIComponent(device)}`, { headers: { Range: "bytes=0-9" } });
      expect(stream.status).toBe(206);
      // the Lidarr webhook
      if (haveFfmpeg) expect((await call("POST", "/api/library/scan?async=1", { token: device })).status).toBe(202);
      const me = await call("GET", "/api/me", { token: device });
      expect(me.body.user.id).toBe(id);
      expect(me.body.signedIn).toBe(true);

      // revoked: refused, and it says so (not a generic "sign in")
      const handle = authModule.listDeviceTokens(id)[0]?.id as string;
      expect(authModule.revokeDeviceToken(id, handle)).toBe(true);
      const revoked = await call("GET", "/api/playlists", { token: device });
      expect(revoked.status).toBe(401);
      expect(revoked.body.error.code).toBe(withToken ? "unauthorized" : "invalid_token");
    });

    test("a made-up bearer token is refused", async () => {
      const res = await call("GET", "/api/playlists", { token: "mousa_not-a-real-token" });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe(withToken ? "unauthorized" : "invalid_token");
    });

    if (withToken) {
      test("the shared server token alone (the 'local' bucket) is refused: sign_in_required", async () => {
        for (const path of ["/api/tracks", "/api/player", "/api/playlists", `/api/tracks/${trackId}/stream`, "/api/player/events"]) {
          const header = await call("GET", path, { token: SERVER_TOKEN });
          expect({ path, status: header.status, code: header.body?.error?.code }).toEqual({ path, status: 401, code: "sign_in_required" });
          const query = await call("GET", `${path}${path.includes("?") ? "&" : "?"}token=${SERVER_TOKEN}`);
          expect({ path, status: query.status }).toEqual({ path, status: 401 });
        }
        const me = await call("GET", "/api/me", { token: SERVER_TOKEN });
        expect(me.body).toMatchObject({ user: null, tokenAccess: true, tokenAccepted: true, signedIn: false });
      });

      test("a session still has to pass the MOUSA_TOKEN gate", async () => {
        const { cookie } = await memberSignedIn("gate@example.com", "password-12345");
        expect((await call("GET", "/api/playlists", { cookie })).body.error.code).toBe("unauthorized");
        expect((await call("GET", "/api/playlists", { cookie, token: SERVER_TOKEN })).status).toBe(200);
        expect((await call("GET", "/api/me", { cookie })).body).toMatchObject({ signedIn: true, tokenAccepted: false });
      });
    }
  });

  describe("seeded accounts", () => {
    test("parsing splits each entry on its first ':' only", () => {
      expect(seed.parseSeedUsers("a@x.test:pa:ss:word, b@x.test:second-pass ,,")).toEqual({
        accounts: [
          { email: "a@x.test", password: "pa:ss:word" },
          { email: "b@x.test", password: "second-pass" },
        ],
        errors: [],
      });
      // an entry without an @ is a username, not an email
      expect(seed.parseSeedUsers("mike48:pass-1,Ann.Marie:pass-2")).toEqual({
        accounts: [
          { username: "mike48", password: "pass-1" },
          { username: "Ann.Marie", password: "pass-2" },
        ],
        errors: [],
      });
      const bad = seed.parseSeedUsers("no-colon-here,:nopass-email,c@x.test:");
      expect(bad.accounts).toEqual([]);
      // problems name the entry, never its content (it might be a password)
      expect(bad.errors).toEqual(["entry 1 is not user:password", "entry 2 is not user:password", "entry 3 is not user:password"]);
    });

    test("an account made with a username signs in with it, and its stand-in address stays hidden", async () => {
      const username = `mike48-${which}`;
      expect(await seed.ensureAccount({ username, password: "username-pass-1", name: "Mike" })).toBe("created");

      const row = db.query("SELECT email, username, name, emailVerified FROM user WHERE username = ?").get(username) as {
        email: string;
        username: string;
        name: string;
        emailVerified: number;
      };
      expect(row).toMatchObject({ username, name: "Mike", emailVerified: 1 });
      expect(row.email).toBe(`${username}@users.mousa.invalid`);

      // the browser posts what the person typed to the email endpoint, as better-auth expects
      for (const identifier of [username, username.toUpperCase()]) {
        const res = await call("POST", "/api/auth/sign-in/email", { body: { email: identifier, password: "username-pass-1" }, headers: { Origin: ORIGIN } });
        expect({ identifier, status: res.status }).toEqual({ identifier, status: 200 });
        // /api/me reports the username, never the stand-in address
        const me = await call("GET", "/api/me", { cookie: sessionCookie(res) });
        expect(me.body.user).toMatchObject({ email: null, username });
      }

      // the plugin's own endpoint works too
      const native = await call("POST", "/api/auth/sign-in/username", { body: { username, password: "username-pass-1" }, headers: { Origin: ORIGIN } });
      expect(native.status).toBe(200);
      // a wrong password and an unknown username fail the same way
      const wrong = await call("POST", "/api/auth/sign-in/email", { body: { email: username, password: "nope" }, headers: { Origin: ORIGIN } });
      expect(wrong.status).toBe(401);
      expect(wrong.body.code).toBe("INVALID_EMAIL_OR_PASSWORD");
      const unknown = await call("POST", "/api/auth/sign-in/email", { body: { email: "no-such-person", password: "nope" }, headers: { Origin: ORIGIN } });
      expect(unknown.status).toBe(401);
      expect(unknown.body.code).toBe("INVALID_EMAIL_OR_PASSWORD");

      // seeding again leaves it alone; a taken username is not created twice
      expect(await seed.ensureAccount({ username, password: "another-pass-2" })).toBe("exists");
    });

    test("boot seeding creates missing accounts once, verified and real, and never logs a password", async () => {
      const passwordA = "colon:inside:pass-1";
      const passwordB = "plain-password-2";
      const raw = `seed-a-${which}@example.com:${passwordA},seed-b-${which}@example.com:${passwordB},short-${which}@example.com:abc,garbage`;
      const lines: string[] = [];
      const original = console.log;
      console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
      let first: Awaited<ReturnType<typeof seed.seedUsersFromEnv>>;
      try {
        first = await seed.seedUsersFromEnv(raw);
      } finally {
        console.log = original;
      }
      expect(first.created).toEqual([`seed-a-${which}@example.com`, `seed-b-${which}@example.com`]);
      expect(first.failed).toBe(2); // the short password and the entry with no ':'
      const logged = lines.join("\n");
      expect(logged).toContain("seeded 2 account(s)");
      for (const secret of [passwordA, passwordB, "example.com:abc", "garbage"]) {
        expect({ secret, logged: logged.includes(secret) }).toEqual({ secret, logged: false });
      }
      expect(db.query("SELECT COUNT(*) AS n FROM user WHERE email = ?").get(`short-${which}@example.com`)).toEqual({ n: 0 });

      const row = db.query("SELECT name, emailVerified, isAnonymous FROM user WHERE email = ?").get(`seed-a-${which}@example.com`) as {
        name: string;
        emailVerified: number;
        isAnonymous: number;
      };
      expect(row).toEqual({ name: `seed-a-${which}`, emailVerified: 1, isAnonymous: 0 });

      // a password with ':' in it signs in through the real endpoint
      expect((await signIn(`seed-a-${which}@example.com`, passwordA)).status).toBe(200);
      expect((await signIn(`seed-b-${which}@example.com`, passwordB)).status).toBe(200);
    });

    test("a second boot neither duplicates nor resets the accounts", async () => {
      const emailA = `seed-a-${which}@example.com`;
      const hashOf = () =>
        (db.query("SELECT a.password AS p FROM account a JOIN user u ON u.id = a.userId WHERE u.email = ? AND a.providerId = 'credential'").get(emailA) as { p: string }).p;
      const usersBefore = userCount();
      const hashBefore = hashOf();

      // same env again, then a *different* password for the same account (as if it changed)
      const again = await seed.seedUsersFromEnv(`${emailA}:colon:inside:pass-1`);
      expect(again).toEqual({ created: [], existing: [emailA], failed: 0 });
      const changed = await seed.seedUsersFromEnv(`${emailA.toUpperCase()}:a-new-password-9`);
      expect(changed.existing).toEqual([emailA.toUpperCase()]);

      expect(userCount()).toBe(usersBefore);
      expect(hashOf()).toBe(hashBefore);
      expect((await signIn(emailA, "colon:inside:pass-1")).status).toBe(200);
      expect((await signIn(emailA, "a-new-password-9")).status).toBe(401);
    });

    test("bun run seed:user creates one account, refuses short passwords, and leaves an existing one alone", () => {
      const run = (...args: string[]) => {
        const proc = Bun.spawnSync([process.execPath, SEED_CLI, ...args], { env: process.env, stdout: "pipe", stderr: "pipe" });
        return { code: proc.exitCode, out: proc.stdout.toString() + proc.stderr.toString() };
      };
      const email = `cli-${which}@example.com`;

      const short = run(email, "123");
      expect(short.code).toBe(1);
      expect(short.out).toContain("at least 4 characters");
      expect(db.query("SELECT COUNT(*) AS n FROM user WHERE email = ?").get(email)).toEqual({ n: 0 });

      const created = run(email, "cli-pass:word-1", "Cli", "Person");
      expect(created.code).toBe(0);
      expect(created.out).toContain(`created ${email}`);
      expect(created.out).not.toContain("cli-pass:word-1");
      expect(db.query("SELECT name, emailVerified FROM user WHERE email = ?").get(email)).toEqual({ name: "Cli Person", emailVerified: 1 });

      const repeat = run(email, "another-password-1");
      expect(repeat.code).toBe(0);
      expect(repeat.out).toContain("already exists");
      expect(userCount()).toBeGreaterThan(0);
    });

    test("the CLI-created account signs in with its password", async () => {
      expect((await signIn(`cli-${which}@example.com`, "cli-pass:word-1")).status).toBe(200);
      expect((await signIn(`cli-${which}@example.com`, "another-password-1")).status).toBe(401);
    });

    test("a signed-in account sets a new password with no email and no current password", async () => {
      const email = `newpass-${which}@example.com`;
      const { cookie } = await memberSignedIn(email, "password-12345");
      const token = withToken ? SERVER_TOKEN : undefined;

      const changed = await call("POST", "/api/account/password", { cookie, token, body: { newPassword: "new-pass-1" } });
      expect(changed.status).toBe(200);
      expect(changed.body).toEqual({ changed: true });

      // the old password no longer opens the account; the new one does
      expect((await signIn(email, "password-12345")).status).toBe(401);
      expect((await signIn(email, "new-pass-1")).status).toBe(200);

      // too short is refused, and the password stays as it was
      const short = await call("POST", "/api/account/password", { cookie, token, body: { newPassword: "abc" } });
      expect(short.status).toBe(400);
      expect(short.body.error.code).toBe("password_too_short");
      expect((await signIn(email, "new-pass-1")).status).toBe(200);
    });

    test("a username account sets a new password the same way", async () => {
      const username = `newpass-user-${which}`;
      expect(await seed.ensureAccount({ username, password: "username-pass-1", name: "Mike" })).toBe("created");
      const { cookie } = await signIn(username, "username-pass-1");
      expect(cookie).toContain("better-auth.session_token=");
      const token = withToken ? SERVER_TOKEN : undefined;

      const changed = await call("POST", "/api/account/password", { cookie, token, body: { newPassword: "username-pass-2" } });
      expect(changed.status).toBe(200);
      expect((await signIn(username, "username-pass-1")).status).toBe(401);
      expect((await signIn(username, "username-pass-2")).status).toBe(200);
    });

    test("a device token can set a new password too (the car)", async () => {
      const email = `newpass-car-${which}@example.com`;
      const { id } = await memberSignedIn(email, "password-12345");
      const device = authModule.createDeviceToken(id, "test");
      const changed = await call("POST", "/api/account/password", { token: device, body: { newPassword: "car-pass-1" } });
      expect(changed.status).toBe(200);
      expect((await signIn(email, "car-pass-1")).status).toBe(200);
    });
  });

  test("no guest account was created anywhere in this scenario", () => {
    expect(anonymousUsers()).toBe(0);
    void root;
  });
}
