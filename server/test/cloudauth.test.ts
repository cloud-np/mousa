/**
 * Accounts on @cloud-np/auth: closed sign-up, the email allowlist (MOUSA_ALLOWED_EMAILS +
 * MOUSA_SEED_USERS, plus authorizeEmail's extra rules), accounts created server-side without
 * sign-up, the admin role, the one-time "existing users are verified" migration of a
 * database made before the switch, mousa's own tokens next to the fleet's bearer plugin,
 * one-time codes kept out of production logs, and rate limiting on the real client address.
 *
 * Server modules read their env once, at import, so each scenario runs in a child `bun test`
 * of this file with its own env and throwaway folders:
 *   - "dev":    not production, guests allowed (MOUSA_REQUIRE_LOGIN=0), MOUSA_TOKEN set,
 *               MOUSA_ALLOWED_EMAILS + MOUSA_SEED_USERS, the default admin;
 *   - "prod":   MOUSA_PRODUCTION=1, sign-in required, MOUSA_ADMIN_EMAILS, and rate limiting
 *               on (MOUSA_AUTH_RATE_LIMIT=0 is ignored in production);
 *   - "legacy": a database written before the switch (open sign-up, nobody verified).
 *
 *   bun test server/test/cloudauth.test.ts
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

type Scenario = "dev" | "prod" | "legacy";
const SCENARIO = process.env.MOUSA_CLOUDAUTH_TEST_SCENARIO as Scenario | undefined;
/** Only used to build URLs and the trusted origin; nothing listens on it. */
const PORT = 18831;
const ORIGIN = `http://localhost:${PORT}`;
const SERVER_TOKEN = "cloudauth-test-server-token";
const SRC = resolve(import.meta.dir, "../src");
const SEED_TEST_CLI = resolve(import.meta.dir, "../scripts/seed-test-user.ts");

// ---------------------------------------------------------------- parent: spawn the scenarios

if (!SCENARIO) {
  const base = process.env.MOUSA_DATA_DIR ?? tmpdir();
  mkdirSync(base, { recursive: true });

  /** A child env with no auth settings leaking in from the parent, the repo's .env or other files. */
  function cleanEnv(extra: Record<string, string>): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue;
      if (/^(MOUSA_|GOOGLE_CLIENT_|BETTER_AUTH_|SPOTIFY_)/.test(key) || key === "NODE_ENV") continue;
      env[key] = value;
    }
    return { ...env, ...extra };
  }

  const scenarios: [string, Scenario, Record<string, string>][] = [
    [
      "allowlist, seeding, admin, guests and tokens — development, guest mode (isolated process)",
      "dev",
      {
        MOUSA_REQUIRE_LOGIN: "0",
        MOUSA_TOKEN: SERVER_TOKEN,
        MOUSA_ALLOWED_EMAILS: " Friend@Example.com, other@example.com ,, ",
        MOUSA_SEED_USERS: "owner@example.com:owner-password-1,second@example.com:second-password-2",
        MOUSA_AUTH_RATE_LIMIT: "0",
      },
    ],
    [
      "production: no test accounts or guests, explicit admins, no codes in the log, rate limits (isolated process)",
      "prod",
      {
        MOUSA_PRODUCTION: "1",
        MOUSA_ADMIN_EMAILS: "Boss@Example.com",
        // the cloudserver deployment: a public name in front, nginx-proxy-manager in Docker
        MOUSA_PUBLIC_URL: "https://music.cloud-np.eu",
        MOUSA_TRUSTED_PROXIES: "172.18.0.0/16, 10.20.30.40",
        MOUSA_SEED_USERS: "boss@example.com:boss-password-1,crew@example.com:crew-password-2",
        // ignored in production: the limiter stays on
        MOUSA_AUTH_RATE_LIMIT: "0",
      },
    ],
    ["a database from before the switch keeps its users, sessions and data (isolated process)", "legacy", { MOUSA_AUTH_RATE_LIMIT: "0" }],
  ];
  for (const [name, scenario, extra] of scenarios) {
    test(name, async () => {
      const root = mkdtempSync(join(base, `cloudauth-${scenario}-`));
      try {
        // run from the scratch folder: Bun loads a `.env` from the working directory, and the
        // repository's must not leak in (the bunfig preload stays behind with it)
        const proc = Bun.spawn([process.execPath, "test", import.meta.path], {
          cwd: root,
          env: cleanEnv({
            ...extra,
            MOUSA_CLOUDAUTH_TEST_SCENARIO: scenario,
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

async function scenario(which: Scenario): Promise<void> {
  // this scenario's env is exactly the one the parent passed (no .env, no preload)
  mkdirSync(process.env.MOUSA_DATA_DIR as string, { recursive: true });
  mkdirSync(process.env.MOUSA_MUSIC_DIR as string, { recursive: true });

  const { db } = await import("../src/db.ts");
  if (which === "legacy") await writeLegacyDatabase(db);

  const config = await import("../src/config.ts");
  const authModule = await import("../src/auth.ts");
  await authModule.ensureAuthTables();
  const { handleApi } = await import("../src/api.ts");
  const seed = await import("../src/seed.ts");
  const playlists = await import("../src/playlists.ts");

  interface Call {
    status: number;
    body: any;
    headers: Headers;
  }

  /** One request through the routing index.ts does: Better Auth for /api/auth, else handleApi. */
  async function call(
    method: string,
    path: string,
    options: { cookie?: string; token?: string; body?: unknown; headers?: Record<string, string>; peer?: string } = {},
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
    const res = url.pathname.startsWith("/api/auth/")
      ? await authModule.handleAuthRequest(req, options.peer ?? null)
      : await handleApi(req, url);
    const type = res.headers.get("content-type") ?? "";
    let body: any = null;
    if (type.includes("application/json")) body = await res.json().catch(() => null);
    else await res.body?.cancel().catch(() => undefined);
    return { status: res.status, body, headers: res.headers };
  }

  function sessionCookie(res: Call): string {
    const cookies = res.headers.getSetCookie().map((c) => c.split(";")[0] as string);
    return cookies.filter((c) => c.startsWith("better-auth.session_token=")).join("; ");
  }

  async function signIn(email: string, password: string, extra: { cookie?: string; headers?: Record<string, string>; peer?: string } = {}): Promise<Call> {
    return call("POST", "/api/auth/sign-in/email", { ...extra, body: { email, password }, headers: { Origin: ORIGIN, ...(extra.headers ?? {}) } });
  }

  const userRow = (email: string) =>
    db.query("SELECT id, emailVerified, isAnonymous, role FROM user WHERE email = ? COLLATE NOCASE").get(email) as
      | { id: string; emailVerified: number; isAnonymous: number | null; role: string | null }
      | null;
  const userCount = () => (db.query("SELECT COUNT(*) AS n FROM user").get() as { n: number }).n;

  /** console output while `work` runs (Better Auth, the fleet package and mousa all log through console). */
  async function captureLogs(work: () => Promise<unknown>): Promise<string> {
    const lines: string[] = [];
    const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error };
    const grab = (...args: unknown[]) => lines.push(args.map((a) => (a instanceof Error ? `${a.message}` : String(a))).join(" "));
    Object.assign(console, { log: grab, info: grab, warn: grab, error: grab });
    try {
      await work();
    } finally {
      Object.assign(console, saved);
    }
    return lines.join("\n");
  }

  /** The sign-in code the email-OTP plugin stored for this address (kept in plain text). */
  const storedOtp = (email: string) =>
    ((db.query("SELECT value FROM verification WHERE identifier = ?").get(`sign-in-otp-${email}`) as { value: string } | null)?.value ?? "").split(
      ":",
    )[0] as string;

  const GUEST_EMAIL = "kx2qcapxb8yrmnukva78oluiz9ipampn@anonymous.placeholder.invalid";

  // ------------------------------------------------------------ dev

  if (which === "dev") {
    test("the allowlist is MOUSA_ALLOWED_EMAILS plus the seeded emails, trimmed and lower-cased", () => {
      expect(config.PRODUCTION).toBe(false);
      expect(authModule.ALLOWED_EMAIL_LIST).toEqual(["friend@example.com", "other@example.com", "owner@example.com", "second@example.com"]);
      expect(authModule.SIGN_UP_ENABLED).toBe(false);
    });

    test("authorizeEmail: the list (any case), guests in guest mode, the test accounts outside production; nobody else", async () => {
      expect(await authModule.authorizeEmail("FRIEND@example.COM")).toBe(true);
      expect(await authModule.authorizeEmail(" second@example.com ")).toBe(true);
      expect(await authModule.authorizeEmail(GUEST_EMAIL)).toBe(true);
      expect(await authModule.authorizeEmail("test@mousa.local")).toBe(true);
      expect(await authModule.authorizeEmail("TEST@MOUZA.local")).toBe(true);
      expect(await authModule.authorizeEmail("stranger@example.com")).toBe(false);
      expect(await authModule.authorizeEmail("")).toBe(false);
    });

    test("/api/me says sign-up is closed; the sign-up endpoint refuses, over HTTP and server-side", async () => {
      expect((await call("GET", "/api/me")).body.signUpEnabled).toBe(false);
      const before = userCount();
      const res = await call("POST", "/api/auth/sign-up/email", {
        body: { email: "friend@example.com", password: "friend-password-1", name: "Friend" },
        headers: { Origin: ORIGIN },
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("EMAIL_PASSWORD_SIGN_UP_DISABLED");
      await expect(
        authModule.auth.api.signUpEmail({ body: { email: "friend@example.com", password: "friend-password-1", name: "Friend" } }),
      ).rejects.toThrow();
      expect(userCount()).toBe(before);
    });

    test("boot seeding creates the accounts without sign-up: verified, real, and they sign in", async () => {
      const result = await seed.seedUsersFromEnv();
      expect(result).toEqual({ created: ["owner@example.com", "second@example.com"], existing: [], failed: 0 });
      for (const email of ["owner@example.com", "second@example.com"]) {
        expect(userRow(email)).toMatchObject({ emailVerified: 1, isAnonymous: 0, role: "user" });
      }
      // a credential account with Better Auth's own hash, not a hand-written row
      const hash = (db.query("SELECT a.password AS p FROM account a JOIN user u ON u.id = a.userId WHERE u.email = ?").get("owner@example.com") as { p: string }).p;
      expect(hash).toMatch(/^[0-9a-f]+:[0-9a-f]+$/);
      expect((await signIn("owner@example.com", "owner-password-1")).status).toBe(200);
      expect((await signIn("second@example.com", "second-password-2")).status).toBe(200);
      // again: nothing created, nothing reset
      expect(await seed.seedUsersFromEnv()).toEqual({ created: [], existing: ["owner@example.com", "second@example.com"], failed: 0 });
      expect((await signIn("owner@example.com", "owner-password-1")).status).toBe(200);
    });

    test("the admin role goes to the first seeded email by default, once", () => {
      expect(authModule.adminEmails()).toEqual(["owner@example.com"]);
      expect(authModule.applyAdminRoles()).toEqual(["owner@example.com"]);
      expect(userRow("owner@example.com")?.role).toBe("admin");
      expect(userRow("second@example.com")?.role).toBe("user");
      expect(authModule.applyAdminRoles()).toEqual([]);
      // an admin email without an account changes nothing
      expect(authModule.applyAdminRoles(["nobody@example.com"])).toEqual([]);
    });

    test("an email not on the list cannot get an account — with a password or Google-style — one on it can", async () => {
      const before = userCount();
      const refused = await authModule
        .createPasswordAccount({ email: "stranger@example.com", password: "stranger-password-1", name: "Stranger" })
        .then(() => null, (err: { body?: { code?: string } }) => err);
      expect(refused?.body?.code).toBe("EMAIL_NOT_ALLOWED");

      // what Better Auth's OAuth callback does for a first "Continue with Google"
      const context = await authModule.auth.$context;
      const oauth = { method: "oauth" as const, oauth: { providerId: "google", profile: {} } };
      const google = await context.internalAdapter
        .createUser({ email: "stranger@gmail.com", name: "Stranger", emailVerified: true }, oauth)
        .then(() => null, (err: { body?: { code?: string } }) => err);
      // a coded error, so the callback redirects back into the app (?error=EMAIL_NOT_ALLOWED)
      expect(google?.body?.code).toBe("EMAIL_NOT_ALLOWED");
      expect(userCount()).toBe(before);

      const listed = await context.internalAdapter.createUser({ email: "Other@Example.com", name: "Other", emailVerified: true }, oauth);
      expect(listed.email).toBe("other@example.com");
      const friend = await authModule.createPasswordAccount({ email: "friend@example.com", password: "friend-password-1", name: "Friend" });
      expect(userRow(friend.email)).toMatchObject({ emailVerified: 1, isAnonymous: 0 });
      expect((await signIn("Friend@Example.com", "friend-password-1")).status).toBe(200);
      expect(userCount()).toBe(before + 2);
    });

    test("an account the operator made (seed:user) is allowed from then on, though not on the list", async () => {
      expect(await authModule.authorizeEmail("member@example.com")).toBe(false);
      expect(await seed.ensureAccount({ email: "Member@Example.com", password: "member-password-1" })).toBe("created");
      expect(await authModule.authorizeEmail("member@example.com")).toBe(true);
      expect(userRow("member@example.com")).toMatchObject({ emailVerified: 1, isAnonymous: 0 });
      expect((await signIn("member@example.com", "member-password-1")).status).toBe(200);
    });

    test("guest mode: a guest gets an account, and signing in links its data into the real one", async () => {
      const guest = await call("POST", "/api/auth/sign-in/anonymous", { headers: { Origin: ORIGIN } });
      expect(guest.status).toBe(200);
      expect(guest.body.user.email).toEndWith("@anonymous.placeholder.invalid");
      const guestId = guest.body.user.id as string;
      const guestCookie = sessionCookie(guest);
      const created = await call("POST", "/api/playlists", { cookie: guestCookie, token: SERVER_TOKEN, body: { name: "Guest list" } });
      expect(created.status).toBe(201);

      const linked = await signIn("second@example.com", "second-password-2", { cookie: guestCookie });
      expect(linked.status).toBe(200);
      const second = userRow("second@example.com")?.id as string;
      expect(playlists.listPlaylists(second).map((p) => p.name)).toContain("Guest list");
      expect(playlists.listPlaylists(guestId)).toEqual([]);
    });

    test("the fleet's bearer plugin leaves mousa's tokens alone", async () => {
      const owner = userRow("owner@example.com")?.id as string;
      const second = userRow("second@example.com")?.id as string;
      const signedIn = await signIn("owner@example.com", "owner-password-1");
      const cookie = sessionCookie(signedIn);
      const ownerDevice = authModule.createDeviceToken(owner, "car");
      const otherDevice = authModule.createDeviceToken(second, "car");

      // a session with the server token (what the web app sends) or another account's device
      // token alongside is still that session: Better Auth must not swap its cookie
      for (const token of [SERVER_TOKEN, otherDevice]) {
        const me = await call("GET", "/api/me", { cookie, token });
        expect(me.body.user).toMatchObject({ id: owner, via: "session" });
        const session = await call("GET", "/api/auth/get-session", { cookie, token });
        expect(session.body?.user?.id).toBe(owner);
      }
      // device tokens on their own, header and ?token=
      expect((await call("GET", "/api/me", { token: ownerDevice })).body.user).toMatchObject({ id: owner, via: "device" });
      expect((await call("GET", `/api/playlists?token=${encodeURIComponent(ownerDevice)}`)).status).toBe(200);
      // a device token is nobody to Better Auth itself
      expect((await call("GET", "/api/auth/get-session", { token: ownerDevice })).body).toBeNull();

      // and Better Auth's own bearer sessions still work
      const bearer = signedIn.headers.get("set-auth-token") as string;
      expect(bearer).toBeTruthy();
      expect((await call("GET", "/api/auth/get-session", { token: bearer })).body?.user?.id).toBe(owner);
    });

    test("outside production a sign-in code goes to the console (the fleet's development behaviour)", async () => {
      let res: Call | null = null;
      const logged = await captureLogs(async () => {
        res = await call("POST", "/api/auth/email-otp/send-verification-otp", {
          body: { email: "owner@example.com", type: "sign-in" },
          headers: { Origin: ORIGIN },
        });
      });
      expect((res as Call | null)?.status).toBe(200);
      const code = storedOtp("owner@example.com");
      expect(code).toMatch(/^\d{6}$/);
      expect(logged).toContain(code);
    });
  }

  // ------------------------------------------------------------ prod

  if (which === "prod") {
    test("production: MOUSA_PRODUCTION=1, sign-in required, the rate limiter cannot be switched off", () => {
      expect(config.PRODUCTION).toBe(true);
      expect(config.REQUIRE_LOGIN).toBe(true);
      expect(process.env.MOUSA_AUTH_RATE_LIMIT).toBe("0");
      expect(config.AUTH_RATE_LIMIT).toBe(true);
    });

    test("no dev test accounts and no guests in production", async () => {
      expect(await authModule.authorizeEmail("test@mousa.local")).toBe(false);
      expect(await authModule.authorizeEmail("test@mouza.local")).toBe(false);
      expect(await authModule.authorizeEmail(GUEST_EMAIL)).toBe(false);
      expect(await authModule.authorizeEmail("boss@example.com")).toBe(true);
      await expect(authModule.createPasswordAccount({ email: "test@mousa.local", password: "1234", name: "Test" })).rejects.toThrow();
      const cli = Bun.spawnSync([process.execPath, SEED_TEST_CLI], { env: process.env, stdout: "pipe", stderr: "pipe" });
      expect(cli.exitCode).toBe(1);
      expect(cli.stdout.toString() + cli.stderr.toString()).toContain("production");
      expect(userRow("test@mousa.local")).toBeNull();
      const guest = await call("POST", "/api/auth/sign-in/anonymous", { headers: { Origin: ORIGIN } });
      expect(guest.body?.code).toBe("ANONYMOUS_SIGN_IN_DISABLED");
    });

    test("MOUSA_ADMIN_EMAILS names the admins (any case)", async () => {
      expect((await seed.seedUsersFromEnv()).created).toEqual(["boss@example.com", "crew@example.com"]);
      expect(authModule.adminEmails()).toEqual(["boss@example.com"]);
      expect(authModule.applyAdminRoles()).toEqual(["boss@example.com"]);
      expect(userRow("boss@example.com")?.role).toBe("admin");
      expect(userRow("crew@example.com")?.role).toBe("user");
    });

    test("no one-time code is logged in production, and with no sender the request still succeeds", async () => {
      let res: Call | null = null;
      const logged = await captureLogs(async () => {
        res = await call("POST", "/api/auth/email-otp/send-verification-otp", {
          body: { email: "crew@example.com", type: "sign-in" },
          headers: { Origin: ORIGIN },
          peer: "10.9.8.7",
        });
      });
      expect((res as Call | null)?.status).toBe(200);
      const code = storedOtp("crew@example.com");
      expect(code).toMatch(/^\d{6}$/);
      expect(logged).not.toContain(code);
      expect(logged).toContain("no email sender configured");

      // an address that may not have an account: nothing sent, nothing to tell it apart
      let stranger: Call | null = null;
      const strangerLog = await captureLogs(async () => {
        stranger = await call("POST", "/api/auth/email-otp/send-verification-otp", {
          body: { email: "stranger@example.com", type: "sign-in" },
          headers: { Origin: ORIGIN },
          peer: "10.9.8.7",
        });
      });
      expect((stranger as Call | null)?.status).toBe(200);
      expect(strangerLog).not.toContain("no email sender configured");
      expect(strangerLog).not.toContain(storedOtp("stranger@example.com") || "no-code-stored");
      expect(userRow("stranger@example.com")).toBeNull();
    });

    test("clientAddress: tailscale serve's X-Forwarded-For from loopback, otherwise the socket", () => {
      const h = (xff?: string) => new Headers(xff ? { "X-Forwarded-For": xff } : {});
      expect(authModule.clientAddress(h("100.64.0.5"), "127.0.0.1")).toBe("100.64.0.5");
      expect(authModule.clientAddress(h("6.6.6.6, 100.64.0.5"), "::1")).toBe("100.64.0.5");
      expect(authModule.clientAddress(h("6.6.6.6"), "192.168.1.20")).toBe("192.168.1.20");
      expect(authModule.clientAddress(h(), "::ffff:192.168.1.21")).toBe("192.168.1.21");
      expect(authModule.clientAddress(h(), "127.0.0.1")).toBe("127.0.0.1");
      expect(authModule.clientAddress(h("not-an-ip"), "127.0.0.1")).toBe("127.0.0.1");
      expect(authModule.clientAddress(h("100.64.0.9"), null)).toBe("100.64.0.9");
      // MOUSA_TRUSTED_PROXIES: a CIDR and a single address; others are not believed
      expect(authModule.clientAddress(h("100.64.0.7"), "172.18.0.5")).toBe("100.64.0.7");
      expect(authModule.clientAddress(h("100.64.0.7"), "10.20.30.40")).toBe("100.64.0.7");
      expect(authModule.clientAddress(h("100.64.0.7"), "172.19.0.5")).toBe("172.19.0.5");
      expect(authModule.clientAddress(h("100.64.0.7"), "10.20.30.41")).toBe("10.20.30.41");
      // read from the right, past each trusted hop
      expect(authModule.clientAddress(h("6.6.6.6, 100.64.0.7, 172.18.0.9"), "127.0.0.1")).toBe("100.64.0.7");
    });

    test("MOUSA_PUBLIC_URL, a public name behind nginx-proxy-manager: trusted, and cookies stay unprefixed", async () => {
      const proxied = (origin: string, client: string) =>
        signIn("crew@example.com", "crew-password-2", {
          peer: "172.18.0.5",
          headers: { Origin: origin, Host: "music.cloud-np.eu", "X-Forwarded-Proto": "https", "X-Forwarded-For": client },
        });
      const res = await proxied("https://music.cloud-np.eu", "100.64.1.1");
      expect(res.status).toBe(200);
      // the https proxy makes the cookie Secure; no __Secure- name, which plain-http LAN access could not keep
      const cookie = res.headers.getSetCookie().find((c) => c.startsWith("better-auth.session_token="));
      expect(cookie).toMatch(/;\s*Secure/i);
      expect(res.headers.getSetCookie().some((c) => c.startsWith("__Secure-"))).toBe(false);
      // another public name is still refused
      const other = await proxied("https://evil.example.com", "100.64.1.2");
      expect(other.status).toBe(403);
      expect(other.body.message).toContain("MOUSA_EXTRA_ORIGINS");
    });

    test("sign-in is rate limited per client: 3 attempts in 10s, keyed on the real address", async () => {
      const attempt = (peer: string, headers: Record<string, string> = {}) =>
        signIn("boss@example.com", "not-the-password", { peer, headers }).then((r) => r.status);

      // behind tailscale serve: the browser's address, from the proxy on 127.0.0.1
      const viaProxy = (ip: string) => attempt("127.0.0.1", { "X-Forwarded-For": ip });
      expect([await viaProxy("100.64.0.5"), await viaProxy("100.64.0.5"), await viaProxy("100.64.0.5")]).toEqual([401, 401, 401]);
      expect(await viaProxy("100.64.0.5")).toBe(429);
      // another browser behind the same proxy is not held up
      expect(await viaProxy("100.64.0.6")).toBe(401);
      // a forged entry in front of the proxy's own does not make a new client
      expect(await viaProxy("1.2.3.4, 100.64.0.5")).toBe(429);

      // a direct connection is its socket address, whatever it claims to be forwarding
      const direct = ["1.1.1.1", "1.1.1.2", "1.1.1.3", "1.1.1.4"];
      const statuses: number[] = [];
      for (const ip of direct) statuses.push(await attempt("192.168.1.20", { "X-Forwarded-For": ip, "x-mousa-client-ip": ip }));
      expect(statuses).toEqual([401, 401, 401, 429]);

      // the right password, from a fresh client, still signs in
      expect((await signIn("boss@example.com", "boss-password-1", { peer: "192.168.1.30" })).status).toBe(200);
    });
  }

  // ------------------------------------------------------------ legacy

  if (which === "legacy") {
    test("the fleet plugins' tables and columns are added to the existing auth tables", () => {
      const columns = (table: string) => (db.query(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((c) => c.name);
      expect(columns("user")).toEqual(expect.arrayContaining(["isAnonymous", "role", "banned", "banReason", "banExpires", "twoFactorEnabled"]));
      expect(columns("session")).toEqual(expect.arrayContaining(["impersonatedBy"]));
      expect(db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'twoFactor'").get()).toEqual({ name: "twoFactor" });
    });

    test("existing real accounts are marked verified, guests are not; users and data survive", () => {
      expect(userRow("alice@example.com")).toMatchObject({ emailVerified: 1, isAnonymous: 0 });
      // written before the anonymous plugin knew about it: NULL, still a real account
      expect(userRow("bob@example.com")).toMatchObject({ emailVerified: 1, isAnonymous: null });
      expect(userRow(GUEST_EMAIL)).toMatchObject({ emailVerified: 0, isAnonymous: 1 });
      expect(userCount()).toBe(3);
      expect(playlists.listPlaylists("legacy-alice").map((p) => p.name)).toEqual(["Alice's mix"]);
      expect(playlists.listPlaylists("legacy-guest").map((p) => p.name)).toEqual(["Guest mix"]);
    });

    test("an old session still works, and an old password signs in", async () => {
      const me = await call("GET", "/api/me", { token: "legacy-session-token-0001" });
      expect(me.body.user).toMatchObject({ id: "legacy-alice", via: "session" });
      expect((await signIn("alice@example.com", "alice-password-1")).status).toBe(200);
      expect((await signIn("alice@example.com", "wrong-password-1")).status).toBe(401);
    });

    test("no MOUSA_TOKEN here: a stale token the browser still sends does not hide its session", async () => {
      const cookie = sessionCookie(await signIn("alice@example.com", "alice-password-1"));
      const me = await call("GET", "/api/me", { cookie, token: "stale-server-token" });
      expect(me.body.user).toMatchObject({ id: "legacy-alice", via: "session" });
      expect((await call("GET", "/api/playlists", { cookie, token: "stale-server-token" })).status).toBe(200);
      expect((await call("GET", "/api/auth/get-session", { cookie, token: "stale-server-token" })).body?.user?.id).toBe("legacy-alice");
      // on its own it is still refused, as before
      expect((await call("GET", "/api/playlists", { token: "stale-server-token" })).body.error.code).toBe("invalid_token");
    });

    test("the migration runs once per database: a later boot verifies nobody (and migrating again is harmless)", () => {
      db.query("UPDATE user SET emailVerified = 0 WHERE email = 'bob@example.com'").run();
      const boot = Bun.spawnSync(
        [process.execPath, "-e", `const a = await import(${JSON.stringify(join(SRC, "auth.ts"))}); await a.ensureAuthTables(); process.exit(0);`],
        { env: process.env, stdout: "pipe", stderr: "pipe" },
      );
      expect(boot.exitCode).toBe(0);
      expect(userRow("bob@example.com")?.emailVerified).toBe(0);
      expect(userRow("alice@example.com")?.emailVerified).toBe(1);
    });
  }
}

/**
 * The auth tables as the betterAuth({...}) setup before @cloud-np/auth created them (anonymous
 * plugin only, open sign-up: nobody verified), with two members, a guest, a live session and
 * playlists — written before any auth module is loaded.
 */
async function writeLegacyDatabase(db: import("bun:sqlite").Database): Promise<void> {
  const { hashPassword } = await import("better-auth/crypto");
  db.exec(`
    CREATE TABLE "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null, "isAnonymous" integer);
    CREATE TABLE "session" ("id" text not null primary key, "expiresAt" date not null, "token" text not null unique, "createdAt" date not null, "updatedAt" date not null, "ipAddress" text, "userAgent" text, "userId" text not null references "user" ("id") on delete cascade);
    CREATE INDEX "session_userId_idx" on "session" ("userId");
    CREATE TABLE "account" ("id" text not null primary key, "accountId" text not null, "providerId" text not null, "userId" text not null references "user" ("id") on delete cascade, "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" date, "refreshTokenExpiresAt" date, "scope" text, "password" text, "createdAt" date not null, "updatedAt" date not null);
    CREATE INDEX "account_userId_idx" on "account" ("userId");
    CREATE TABLE "verification" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expiresAt" date not null, "createdAt" date not null, "updatedAt" date not null);
    CREATE INDEX "verification_identifier_idx" on "verification" ("identifier");
  `);
  const now = new Date().toISOString();
  const later = new Date(Date.now() + 7 * 24 * 3600_000).toISOString();
  const user = db.query(`INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, isAnonymous) VALUES (?, ?, ?, 0, ?, ?, ?)`);
  user.run("legacy-alice", "Alice", "alice@example.com", now, now, 0);
  user.run("legacy-bob", "Bob", "bob@example.com", now, now, null);
  user.run("legacy-guest", "Anonymous", "kx2qcapxb8yrmnukva78oluiz9ipampn@anonymous.placeholder.invalid", now, now, 1);
  const account = db.query(
    `INSERT INTO account (id, accountId, providerId, userId, password, createdAt, updatedAt) VALUES (?, ?, 'credential', ?, ?, ?, ?)`,
  );
  account.run("acc-alice", "legacy-alice", "legacy-alice", await hashPassword("alice-password-1"), now, now);
  account.run("acc-bob", "legacy-bob", "legacy-bob", await hashPassword("bob-password-1"), now, now);
  db.query(`INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES ('sess-alice', ?, 'legacy-session-token-0001', ?, ?, 'legacy-alice')`).run(
    later,
    now,
    now,
  );
  const playlist = db.query("INSERT INTO playlists (name, user_id, source, created_at, updated_at) VALUES (?, ?, 'user', ?, ?)");
  playlist.run("Alice's mix", "legacy-alice", Date.now(), Date.now());
  playlist.run("Guest mix", "legacy-guest", Date.now(), Date.now());
}
