/**
 * Accounts, via the fleet's shared Better Auth setup (@cloud-np/auth).
 *
 * - Better Auth owns the `user`/`session`/`account`/`verification` (and the fleet plugins'
 *   `twoFactor`) tables in the same SQLite file as the library.
 * - Sign-up is CLOSED and accounts are limited to an email allowlist: MOUSA_ALLOWED_EMAILS
 *   plus the MOUSA_SEED_USERS emails (see authorizeEmail). Accounts are made by the operator —
 *   MOUSA_SEED_USERS at boot, `bun run seed:user` — or by an allowlisted person's first
 *   "Continue with Google".
 * - By default (REQUIRE_LOGIN) every visitor signs in with a real account first and
 *   anonymous sign-in is refused, so no guest accounts are ever created.
 * - With MOUSA_REQUIRE_LOGIN=0 the anonymous plugin gives every visitor a real session
 *   immediately, so per-user playlists and player state work before anyone signs in, and
 *   signing in *links* the anonymous account: its playlists, queue and play history are
 *   transferred to the real account (that is the "sync on connecting" behaviour).
 * - Google sign-in activates automatically once GOOGLE_CLIENT_ID/SECRET are set; until
 *   then email + password works, so the app is usable and testable out of the box.
 * - No email sender is configured: password reset and one-time codes by email are not
 *   available yet (sendEmail below only logs that a mail was not sent).
 */
import { createCloudAuth, type AuthEmail } from "@cloud-np/auth";
import type { BetterAuthOptions, BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { createCookieGetter, getCookies } from "better-auth/cookies";
import { anonymous } from "better-auth/plugins/anonymous";
import { username } from "better-auth/plugins/username";
import { isIP } from "node:net";
import { hostname, networkInterfaces } from "node:os";
import {
  ADMIN_EMAILS_RAW,
  ALLOWED_EMAILS,
  AUTH_RATE_LIMIT,
  BETTER_AUTH_SECRET,
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  GOOGLE_ENABLED,
  isPlaceholderEmail,
  isValidUsername,
  normalizeUsername,
  parseEmailList,
  parseSeedUsers,
  placeholderEmailForUsername,
  PORT,
  PRODUCTION,
  PUBLIC_URL,
  REQUIRE_LOGIN,
  SEED_USERS,
  TOKEN,
  TRUSTED_PROXIES,
  USERNAME_MAX_LENGTH,
  USERNAME_MIN_LENGTH,
  USERNAME_PATTERN,
} from "./config.ts";
import { db, getSetting, setSetting, tx } from "./db.ts";
import { log } from "./util.ts";
import { purgeUserSocial } from "./social.ts";
import { purgeUserGifts } from "./gifts.ts";

/**
 * Identity used when a request carries no usable account: anonymous callers, plain curl,
 * and the legacy server-wide token before any account exists. Keeps per-account rows valid
 * instead of writing NULL owners.
 */
export const LOCAL_USER_ID = "local";

// ---------------------------------------------------------------- secret

let cachedSecret: string | null = null;

/**
 * Signing secret for sessions. Generated once and stored in the settings table so
 * sessions survive a restart without the user having to configure anything.
 */
function authSecret(): string {
  if (cachedSecret) return cachedSecret;
  if (BETTER_AUTH_SECRET.length >= 32) {
    cachedSecret = BETTER_AUTH_SECRET;
    return cachedSecret;
  }
  const stored = getSetting("auth_secret");
  if (stored) {
    cachedSecret = stored;
    return cachedSecret;
  }
  const generated = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  setSetting("auth_secret", generated);
  log("auth", "generated a session signing secret (stored in the database)");
  if (BETTER_AUTH_SECRET) log("auth", "WARNING: BETTER_AUTH_SECRET is shorter than 32 chars; using a generated one");
  cachedSecret = generated;
  return cachedSecret;
}

// ---------------------------------------------------------------- origins

/** Every address this server is plausibly reached on, so CSRF checks pass on the LAN. */
export function allowedOrigins(): string[] {
  const origins = new Set<string>();
  const add = (value: string | undefined) => {
    if (value && value.trim()) origins.add(value.trim().replace(/\/$/, ""));
  };
  add(PUBLIC_URL);
  add(`http://localhost:${PORT}`);
  add(`http://127.0.0.1:${PORT}`);
  for (const list of Object.values(networkInterfaces())) {
    for (const info of list ?? []) {
      if (info.family === "IPv4" && !info.internal) add(`http://${info.address}:${PORT}`);
    }
  }
  // comma-separated extras
  for (const extra of (process.env.MOUSA_EXTRA_ORIGINS ?? "").split(",")) add(extra);
  return [...origins];
}

/**
 * Hosts (with and without the port) that this server is actually reachable on, for
 * better-auth's baseURL allowlist.
 */
export function allowedHostNames(): string[] {
  const names = new Set<string>();
  const add = (host: string | undefined) => {
    if (!host || !host.trim()) return;
    const clean = host.trim();
    names.add(clean);
    names.add(`${clean}:${PORT}`);
  };
  add("localhost");
  add("127.0.0.1");
  add(hostname());
  for (const list of Object.values(networkInterfaces())) {
    for (const info of list ?? []) {
      if (info.family === "IPv4" && !info.internal) add(info.address);
    }
  }
  for (const extra of (process.env.MOUSA_EXTRA_ORIGINS ?? "").split(",")) {
    const trimmed = extra.trim();
    if (!trimmed) continue;
    try {
      add(new URL(trimmed).hostname);
    } catch {
      add(trimmed);
    }
  }
  return [...names];
}

/**
 * Base URL for the URLs better-auth hands to third parties — most importantly the OAuth
 * redirect_uri.
 *
 * Pinning this to `http://localhost:<port>` (the old behaviour) breaks Google sign-in from
 * any other device: the browser would be sent back to *its own* localhost, and the page
 * would never load. So a static URL is used only when the operator explicitly sets
 * MOUSA_PUBLIC_URL; otherwise the base URL follows the request host, restricted to hosts
 * this server is genuinely reachable on.
 */
function baseURLConfig():
  | string
  | { allowedHosts: string[]; fallback: string; protocol: "http" | "https" | "auto" } {
  if (PUBLIC_URL) return PUBLIC_URL.replace(/\/$/, "");
  return {
    allowedHosts: allowedHostNames(),
    fallback: `http://localhost:${PORT}`,
    // plain HTTP, unless a TLS proxy in front (tailscale serve, Caddy) says otherwise via
    // X-Forwarded-Proto — see advanced.trustedProxyHeaders below
    protocol: "auto",
  };
}

/** Is this a name nobody outside the LAN/tailnet can point at this machine? */
function isLocalHostName(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return false;
  // IP literals cannot be rebound; a page on one was served by whoever owns that address
  if (isIP(host.replace(/^\[|\]$/g, ""))) return true;
  // single-label names (MagicDNS "cloudserver", "localhost", a LAN box) and the
  // private suffixes resolve inside the network, never through public DNS
  if (!host.includes(".")) return true;
  if (/\.(ts\.net|local|lan|home\.arpa)$/.test(host)) return true;
  // anything the operator vouched for
  return KNOWN_HOSTS.has(host);
}

const KNOWN_HOSTS = new Set(
  [...allowedHostNames(), PUBLIC_URL]
    .map((value) => {
      try {
        return new URL(value.includes("://") ? value : `http://${value}`).hostname.toLowerCase();
      } catch {
        return "";
      }
    })
    .filter(Boolean),
);

/** First value of a possibly comma-separated forwarding header. */
function firstHeader(headers: Headers, name: string): string | null {
  const value = headers.get(name)?.split(",")[0]?.trim();
  return value || null;
}

/** Was this request made over https (directly, or to a TLS proxy in front of us)? */
function requestIsHttps(request: Request): boolean {
  const forwarded = firstHeader(request.headers, "x-forwarded-proto");
  if (forwarded) return forwarded.toLowerCase() === "https";
  return request.url.startsWith("https:");
}

/**
 * The origin the browser was on when it made this request, as far as this server can
 * tell: the Host it asked for, or what a reverse proxy says it asked for.
 *
 * X-Forwarded-Host is honoured because `tailscale serve`, Caddy and nginx may rewrite Host
 * to the upstream address. It cannot be abused to fake a same-origin match: a cross-origin
 * page cannot attach it without a CORS preflight, which this server never grants, and the
 * Origin it is compared with is set by the browser.
 */
function requestOrigin(request: Request): string | null {
  let url: URL | null = null;
  try {
    url = new URL(request.url);
  } catch {
    /* fall back to headers only */
  }
  const host = firstHeader(request.headers, "x-forwarded-host") ?? request.headers.get("host") ?? url?.host;
  if (!host) return null;
  try {
    return new URL(`${requestIsHttps(request) ? "https" : "http"}://${host}`).origin;
  } catch {
    return null;
  }
}

/**
 * The request's own origin, when the page making it was served by this server under a
 * local name — `http://cloudserver:8787`, `https://cloudserver.<tailnet>.ts.net` behind
 * tailscale serve, a LAN IP. Same-origin is what the CSRF check exists to establish, so
 * these are trusted without listing every name the box answers to. Public domain names
 * are left out on purpose: a site that points its DNS at this machine (DNS rebinding)
 * would look same-origin too, so those still have to be listed in MOUSA_EXTRA_ORIGINS.
 */
function sameLocalOrigin(request: Request): string | null {
  const claimed = request.headers.get("origin") || request.headers.get("referer");
  if (!claimed || claimed === "null") return null;
  let origin: URL;
  try {
    origin = new URL(claimed);
  } catch {
    return null;
  }
  if (origin.protocol !== "http:" && origin.protocol !== "https:") return null;
  if (origin.origin !== requestOrigin(request)) return null;
  return isLocalHostName(origin.hostname) ? origin.origin : null;
}

const STATIC_ORIGINS = allowedOrigins();

/** better-auth's trustedOrigins: the fixed list plus the request's own local origin. */
function trustedOrigins(request?: Request): string[] {
  const same = request ? sameLocalOrigin(request) : null;
  return same ? [...STATIC_ORIGINS, same] : STATIC_ORIGINS;
}

/**
 * Post-process every /api/auth response:
 *  - mark cookies Secure when the browser is on https (tailscale serve), and only then —
 *    a Secure cookie is silently dropped over plain http, which is how the LAN and
 *    `http://cloudserver:8787` reach the server;
 *  - turn better-auth's bare "Invalid origin" into a message that says how to fix it.
 */
async function finishAuthResponse(request: Request, response: Response): Promise<Response> {
  const secure = requestIsHttps(request);
  const cookies = secure ? response.headers.getSetCookie() : [];
  const needsSecure = cookies.some((c) => !/;\s*secure\s*(;|$)/i.test(c));
  let body: string | null = null;

  if (response.status === 403) {
    const text = await response.clone().text();
    let parsed: { code?: string; message?: string } | null = null;
    try {
      parsed = JSON.parse(text) as { code?: string; message?: string };
    } catch {
      parsed = null;
    }
    if (parsed?.code === "INVALID_ORIGIN") {
      const claimed = request.headers.get("origin") || request.headers.get("referer") || "(none)";
      let origin = claimed;
      try {
        origin = new URL(claimed).origin;
      } catch {
        /* keep what was sent */
      }
      parsed.message =
        `Invalid origin: ${origin} is not an address this server trusts. ` +
        `Add it to MOUSA_EXTRA_ORIGINS (comma-separated, e.g. MOUSA_EXTRA_ORIGINS=${origin}) and restart mousa.`;
      log("auth", `refused sign-in from untrusted origin ${origin} — add it to MOUSA_EXTRA_ORIGINS if it is yours`);
      body = JSON.stringify(parsed);
    }
  }

  if (!needsSecure && body === null) return response;
  const headers = new Headers(response.headers);
  if (needsSecure) {
    headers.delete("set-cookie");
    for (const cookie of cookies) headers.append("set-cookie", /;\s*secure\s*(;|$)/i.test(cookie) ? cookie : `${cookie}; Secure`);
  }
  if (body !== null) headers.delete("content-length");
  return new Response(body ?? response.body, { status: response.status, statusText: response.statusText, headers });
}

// ---------------------------------------------------------------- data ownership

/**
 * Move everything a user owns from one account to another. Used when an anonymous
 * session is linked to a real sign-in, and when a device token is re-pointed.
 */
export function transferOwnership(fromUserId: string, toUserId: string): void {
  if (!fromUserId || !toUserId || fromUserId === toUserId) return;
  tx(() => {
    db.query("UPDATE playlists SET user_id = ? WHERE user_id = ?").run(toUserId, fromUserId);
    // ---- friends & sharing ----
    purgeUserSocial(fromUserId, { hidePlaylists: false });
    // ---- song gifts ---- (a guest has no friends, so normally none; gone with the friendships)
    purgeUserGifts(fromUserId);
    db.query("UPDATE play_history SET user_id = ? WHERE user_id = ?").run(toUserId, fromUserId);
    db.query("UPDATE device_tokens SET user_id = ? WHERE user_id = ?").run(toUserId, fromUserId);
    // in-flight imports: the finished track must land in the playlist the new owner now has
    db.query("UPDATE downloads SET user_id = ? WHERE user_id = ?").run(toUserId, fromUserId);
    db.query("UPDATE download_targets SET user_id = ? WHERE user_id = ?").run(toUserId, fromUserId);
    // whole-playlist imports follow their playlists (which moved above)
    db.query("UPDATE import_jobs SET user_id = ? WHERE user_id = ?").run(toUserId, fromUserId);
    // the look: the guest's theme only when the target has none; its background images always
    db.query("UPDATE OR IGNORE user_themes SET user_id = ? WHERE user_id = ?").run(toUserId, fromUserId);
    db.query("DELETE FROM user_themes WHERE user_id = ?").run(fromUserId);
    db.query("UPDATE theme_backgrounds SET user_id = ? WHERE user_id = ?").run(toUserId, fromUserId);
    // a Spotify link only moves when the target has none (one link per account)
    db.query("UPDATE OR IGNORE spotify_links SET user_id = ? WHERE user_id = ?").run(toUserId, fromUserId);
    db.query("DELETE FROM spotify_links WHERE user_id = ?").run(fromUserId);
    // play counts are a composite key: merge, then drop the source rows
    db.query(
      `INSERT INTO user_track_plays (user_id, track_id, play_count, last_played_at)
       SELECT ?, track_id, play_count, last_played_at FROM user_track_plays WHERE user_id = ?
       ON CONFLICT(user_id, track_id) DO UPDATE SET
         play_count = play_count + excluded.play_count,
         last_played_at = MAX(COALESCE(last_played_at, 0), COALESCE(excluded.last_played_at, 0))`,
    ).run(toUserId, fromUserId);
    db.query("DELETE FROM user_track_plays WHERE user_id = ?").run(fromUserId);
    // the guest's library and the downloads it asked for join the account's
    db.query("UPDATE OR IGNORE library_tracks SET user_id = ? WHERE user_id = ?").run(toUserId, fromUserId);
    db.query("DELETE FROM library_tracks WHERE user_id = ?").run(fromUserId);
    db.query("UPDATE OR IGNORE download_requesters SET user_id = ? WHERE user_id = ?").run(toUserId, fromUserId);
    db.query("DELETE FROM download_requesters WHERE user_id = ?").run(fromUserId);

    // Keep the guest's queue only if the target has nothing queued. A row alone means
    // nothing: GET /api/player creates one with an empty queue, so any account that has
    // ever opened the app has a row.
    const source = db.query("SELECT queue_json FROM player_states WHERE user_id = ?").get(fromUserId) as
      | { queue_json: string }
      | null;
    const target = db.query("SELECT queue_json FROM player_states WHERE user_id = ?").get(toUserId) as
      | { queue_json: string }
      | null;
    if (source && !queueIsEmpty(source.queue_json) && (!target || queueIsEmpty(target.queue_json))) {
      db.query("DELETE FROM player_states WHERE user_id = ?").run(toUserId);
      db.query("UPDATE player_states SET user_id = ? WHERE user_id = ?").run(toUserId, fromUserId);
    } else {
      db.query("DELETE FROM player_states WHERE user_id = ?").run(fromUserId);
    }
  });
}

function queueIsEmpty(queueJson: string | null): boolean {
  try {
    const parsed = JSON.parse(queueJson || "[]") as unknown;
    return !Array.isArray(parsed) || parsed.length === 0;
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------- who may have an account

/** Sign-up is closed: accounts come from the operator (seeding, seed:user) or the allowlist. */
export const SIGN_UP_ENABLED = false;

/** The dev test accounts `bun run seed:test` creates; never allowed in production. */
export const TEST_ACCOUNT_EMAILS: readonly string[] = ["test@mouza.local", "test@mousa.local"];

/** The anonymous plugin's guest emails: `<id>@anonymous.placeholder.invalid`. */
const GUEST_EMAIL_SUFFIX = "@anonymous.placeholder.invalid";

/** The MOUSA_SEED_USERS emails, lower-cased, in order. Username entries have none. */
const SEED_EMAILS = parseEmailList(
  parseSeedUsers(SEED_USERS)
    .accounts.map((account) => account.email ?? "")
    .join(","),
);

/** MOUSA_ALLOWED_EMAILS ∪ the MOUSA_SEED_USERS emails: who may ever hold an account by email. */
export const ALLOWED_EMAIL_LIST: readonly string[] = [...new Set([...ALLOWED_EMAILS, ...SEED_EMAILS])];

/**
 * Emails the operator's own tools (MOUSA_SEED_USERS at boot, `bun run seed:user`) are
 * creating right now, in this process: the command itself is the authorization, so such an
 * email needs no allowlist entry. Only createPasswordAccount({ operator: true }) adds to it.
 */
const operatorApproved = new Set<string>();

function accountExists(email: string): boolean {
  return !!db.query("SELECT 1 AS x FROM user WHERE email = ? COLLATE NOCASE").get(email);
}

/** Is this username taken by an account (case-insensitively)? */
export function usernameTaken(raw: string): boolean {
  const username = normalizeUsername(raw);
  return !!db.query("SELECT 1 AS x FROM user WHERE username = ? COLLATE NOCASE").get(username);
}

/**
 * May this email have an account (be created, receive a one-time code)? On top of the
 * static ALLOWED_EMAIL_LIST, which @cloud-np/auth checks first:
 *  - an email being created by the operator's tools (above);
 *  - a guest's placeholder email — only in guest mode (MOUSA_REQUIRE_LOGIN=0);
 *  - the dev test accounts — only outside production;
 *  - an email that already has an account (a member added with seed:user keeps working with
 *    the email flows once a sender is configured).
 * Case-insensitive throughout.
 */
export async function authorizeEmail(raw: string): Promise<boolean> {
  const email = raw.trim().toLowerCase();
  if (!email) return false;
  if (ALLOWED_EMAIL_LIST.includes(email) || operatorApproved.has(email)) return true;
  if (email.endsWith(GUEST_EMAIL_SUFFIX)) return !REQUIRE_LOGIN;
  if (TEST_ACCOUNT_EMAILS.includes(email)) return !PRODUCTION;
  return accountExists(email);
}

/**
 * Find the account a sign-in identifier names: an email address, or a username when it has
 * no `@`. Returns nothing when either has no account.
 */
export function findAccountUser(identifier: string): { id: string; email: string; username: string | null } | null {
  const value = identifier.trim();
  if (!value) return null;
  const row = value.includes("@")
    ? (db.query("SELECT id, email, username FROM user WHERE email = ? COLLATE NOCASE").get(value) as
        | { id: string; email: string; username: string | null }
        | null)
    : (db.query("SELECT id, email, username FROM user WHERE username = ? COLLATE NOCASE").get(normalizeUsername(value)) as
        | { id: string; email: string; username: string | null }
        | null);
  return row ?? null;
}

/**
 * authorizeEmail as @cloud-np/auth calls it: a refusal is thrown here, with an error code,
 * rather than returned as `false`. The package's own refusal has no code, and Better Auth's
 * OAuth callback only redirects back into the app (errorCallbackURL, `?error=EMAIL_NOT_ALLOWED`)
 * for coded errors — without one, a Google sign-in by someone not on the list would end on a
 * bare JSON 401 page. The message leaves the email out: it ends up in that URL.
 */
async function authorizeEmailOrThrow(email: string): Promise<boolean> {
  if (await authorizeEmail(email)) return true;
  throw new APIError("UNAUTHORIZED", {
    code: "EMAIL_NOT_ALLOWED",
    message: "this email has no account on this server: ask its owner for one",
  });
}

/**
 * No email sender is configured yet (one such as @cloud-np/send-emails-zoho or -resend can be
 * wired in here later). Say so in the log and carry on: never a 500 for the person asking.
 * Only the subject and recipient are logged — the body may hold a code or a link.
 */
async function sendEmail(email: AuthEmail): Promise<void> {
  log("auth", `no email sender configured: "${email.subject}" for ${email.email} was not sent`);
}

// ---------------------------------------------------------------- client address

/**
 * Header mousa fills in with the client address it worked out (clientAddress below) before a
 * request reaches Better Auth, whose rate limiter keys on it. Any value a client sent is
 * dropped first.
 */
const CLIENT_IP_HEADER = "x-mousa-client-ip";

function normalizeAddress(value: string | null | undefined): string | null {
  const trimmed = value?.trim().replace(/^\[|\]$/g, "");
  if (!trimmed || !isIP(trimmed)) return null;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(trimmed);
  return mapped ? (mapped[1] as string) : trimmed.toLowerCase();
}

function ipv4Number(address: string): number | null {
  const parts = address.split(".");
  if (parts.length !== 4 || isIP(address) !== 4) return null;
  return parts.reduce((n, part) => n * 256 + Number(part), 0);
}

/** `address` is `entry` (an IP), or inside it (an IPv4 CIDR such as 172.16.0.0/12). */
function addressMatches(address: string, entry: string): boolean {
  const [base = "", bits] = entry.split("/");
  if (bits === undefined) return normalizeAddress(base) === address;
  const ip = ipv4Number(address);
  const net = ipv4Number(base);
  const prefix = Number(bits);
  if (ip === null || net === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  const size = 2 ** (32 - prefix);
  return Math.floor(ip / size) === Math.floor(net / size);
}

/** A proxy whose X-Forwarded-For is believed: this machine (`tailscale serve`), or MOUSA_TRUSTED_PROXIES. */
function isTrustedProxy(address: string): boolean {
  return address === "::1" || address.startsWith("127.") || TRUSTED_PROXIES.some((entry) => addressMatches(address, entry));
}

/**
 * Who is on the other end, for rate limiting. A trusted proxy — one on this machine
 * (`tailscale serve` connects from 127.0.0.1), or listed in MOUSA_TRUSTED_PROXIES
 * (nginx-proxy-manager in Docker) — names the browser in X-Forwarded-For: entries are read
 * from the right, past further trusted proxies, so ones a client put in front are ignored.
 * Anyone else connecting directly (the LAN, the tailnet on :8787) is its socket address,
 * whatever X-Forwarded-For it sends. In-process calls (tests) have no socket and go by the
 * header's last entry.
 */
export function clientAddress(headers: Headers, peer?: string | null): string | null {
  const forwarded = (headers.get("x-forwarded-for") ?? "").split(",");
  const direct = normalizeAddress(peer);
  if (!direct) return normalizeAddress(forwarded[forwarded.length - 1]);
  if (!isTrustedProxy(direct)) return direct;
  for (let i = forwarded.length - 1; i >= 0; i--) {
    const hop = normalizeAddress(forwarded[i]);
    if (!hop) break;
    if (!isTrustedProxy(hop)) return hop;
  }
  return direct;
}

// ---------------------------------------------------------------- better-auth

/** The anonymous plugin's endpoint (POST /api/auth/sign-in/anonymous), as hooks see it. */
const ANONYMOUS_SIGN_IN_PATH = "/sign-in/anonymous";

/**
 * Password length limits. @cloud-np/auth sets 8..128; the group wants short passwords too
 * (trusted friends over the tailnet), so mousaAuthPlugin lowers the minimum.
 */
export const MIN_PASSWORD_LENGTH = 4;
export const MAX_PASSWORD_LENGTH = 128;

/** Better Auth settings mousa needs that createCloudAuth() has no option for. */
const MOUSA_ADVANCED = {
  // X-Forwarded-Host/Proto from a proxy in front (tailscale serve) decide the base URL,
  // still restricted to allowedHosts
  trustedProxyHeaders: true,
  // never the __Secure- prefix / Secure flag by default: most clients reach this over
  // plain http. finishAuthResponse() adds Secure per request when the browser is on https.
  useSecureCookies: false,
  // better-auth skips the origin check under NODE_ENV=test; keep it on everywhere so
  // the tests exercise the same check a browser hits
  disableOriginCheck: false,
  // the rate limiter keys on the address mousa worked out (handleAuthRequest)
  ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
} satisfies NonNullable<BetterAuthOptions["advanced"]>;

/**
 * mousa's own Better Auth plugin: the parts of the old betterAuth({...}) call that
 * createCloudAuth() does not take as options, through the plugin API instead.
 *  - init(): the `advanced` settings above. Better Auth merges plugin options into its own,
 *    but derives the cookie names/flags, the origin-check switch and the rate limiter before
 *    plugins run, so those are recomputed onto the context here too. MOUSA_AUTH_RATE_LIMIT=0
 *    (test suites only; ignored in production) switches the rate limiter off. It also sets
 *    the password length limits above, which Better Auth's routes read off the context.
 *  - before-hooks: refuse guest sign-in while sign-in is required; let an account with a
 *    username sign in through the email endpoint (clients post whatever the person typed).
 */
const mousaAuthPlugin = {
  id: "mousa",
  init(context) {
    const options: BetterAuthOptions = {
      ...context.options,
      advanced: { ...context.options.advanced, ...MOUSA_ADVANCED },
    };
    const lengths = { minPasswordLength: MIN_PASSWORD_LENGTH, maxPasswordLength: MAX_PASSWORD_LENGTH };
    return {
      options: { advanced: options.advanced, emailAndPassword: { ...context.options.emailAndPassword!, ...lengths } },
      context: {
        password: { ...context.password, config: { ...context.password.config, ...lengths } },
        authCookies: getCookies(options),
        createAuthCookie: createCookieGetter(options),
        skipOriginCheck: false,
        rateLimit: { ...context.rateLimit, enabled: context.rateLimit.enabled && AUTH_RATE_LIMIT },
      },
    };
  },
  hooks: {
    before: [
      {
        // With login required there are no guests: refuse anonymous sign-in outright, so no
        // anonymous account (and no session that the API would only refuse) is ever created.
        // The plugin itself stays registered — it owns the `isAnonymous` column, and turning
        // MOUSA_REQUIRE_LOGIN off again must bring the guest flow straight back.
        matcher: (ctx) => REQUIRE_LOGIN && ctx.path === ANONYMOUS_SIGN_IN_PATH,
        handler: createAuthMiddleware(async () => {
          throw new APIError("FORBIDDEN", {
            code: "ANONYMOUS_SIGN_IN_DISABLED",
            message: "guest accounts are disabled on this server: sign in with your account",
          });
        }),
      },
      {
        // Sign-in takes an email *or a username*: every client posts what the person typed to
        // /sign-in/email, and a value without an `@` is an account's username. Swapping in the
        // address that account is stored under leaves Better Auth's own email sign-in (password
        // check, verification, rate limit, session cookie) to do the rest, so there is one
        // sign-in path and the error for a wrong password never reveals which half was wrong.
        matcher: (ctx) => ctx.path === "/sign-in/email",
        handler: createAuthMiddleware(async (ctx) => {
          const body = ctx.body as { email?: unknown; password?: unknown } | undefined;
          const identifier = typeof body?.email === "string" ? body.email.trim() : "";
          if (!body || !identifier || identifier.includes("@")) return;
          const account = findAccountUser(identifier);
          if (!account) {
            throw new APIError("UNAUTHORIZED", {
              code: "INVALID_EMAIL_OR_PASSWORD",
              message: "Invalid email or password",
            });
          }
          // Hand the endpoint this account's stand-in address instead of the username. The
          // parsed body is the object the endpoint reads, and the returned context says the
          // same through the hook pipeline, so either path carries the swap.
          body.email = account.email;
          return { context: { body: { ...body, email: account.email } } };
        }),
      },
    ],
  },
} satisfies BetterAuthPlugin;

/**
 * Usernames for accounts that have no email address, through Better Auth's own username
 * plugin (its `user.username` column, uniqueness and normalization). mousa's sign-in hook
 * above resolves a username to its account; the plugin's `/sign-in/username` endpoint works
 * for clients that prefer it.
 */
const mousaUsernamePlugin = username({
  minUsernameLength: USERNAME_MIN_LENGTH,
  maxUsernameLength: USERNAME_MAX_LENGTH,
  usernameValidator: (value) => USERNAME_PATTERN.test(value) && isValidUsername(value),
  // stored as typed for display, matched lower-cased
  displayUsername: true,
});

export const auth = createCloudAuth({
  database: db,
  secret: authSecret(),
  baseURL: baseURLConfig(),
  trustedOrigins,
  allowedEmails: ALLOWED_EMAIL_LIST,
  authorizeEmail: authorizeEmailOrThrow,
  disableSignUp: !SIGN_UP_ENABLED,
  production: PRODUCTION,
  sendEmail,
  socialProviders: GOOGLE_ENABLED
    ? { google: { clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET } }
    : undefined,
  session: {
    // a month: this is a personal music server, not a bank
    expiresIn: 60 * 60 * 24 * 30,
    updateAge: 60 * 60 * 24,
  },
  plugins: [
    anonymous({
      // "sync on connecting": hand the anonymous account's data to the real one
      onLinkAccount: async ({ anonymousUser, newUser }) => {
        transferOwnership(anonymousUser.user.id, newUser.user.id);
        log("auth", `linked anonymous account to ${newUser.user.email ?? newUser.user.id}`);
      },
    }),
    mousaUsernamePlugin,
    mousaAuthPlugin,
  ],
});

// ---------------------------------------------------------------- mousa's tokens vs bearer

/** Device tokens are minted as `mousa_<random>` (createDeviceToken). */
const DEVICE_TOKEN_PREFIX = "mousa_";

/**
 * Is this one of mousa's own credentials — the server token or a device token — rather than
 * a Better Auth session token?
 */
function isMousaToken(value: string): boolean {
  return (!!TOKEN && value === TOKEN) || value.startsWith(DEVICE_TOKEN_PREFIX) || isDeviceToken(value);
}

/** Does the request carry Better Auth's session cookie (with or without the __Secure- prefix)? */
function hasSessionCookie(headers: Headers): boolean {
  return /(?:^|;)\s*(?:__Secure-)?better-auth\.session_token=/.test(headers.get("cookie") ?? "");
}

/**
 * The fleet's `bearer` plugin turns any `Authorization: Bearer <x>` into Better Auth's session
 * cookie — replacing the real cookie — so a browser that sends MOUSA_TOKEN alongside its
 * session, a car's device token, or a stale token a browser kept from when the server had a
 * MOUSA_TOKEN would all look signed out to Better Auth. So the header is taken off the request
 * before Better Auth sees it when it holds one of mousa's own tokens (resolveUser() and the
 * MOUSA_TOKEN gate deal with those), and whenever there is a session cookie, which wins as it
 * always did. A Better Auth session token as bearer, from a client with no cookie, still works.
 */
function withoutMousaToken(headers: Headers): Headers {
  const header = headers.get("authorization");
  if (!header?.toLowerCase().startsWith("bearer ")) return headers;
  const value = header.slice(7).trim();
  if (value && !hasSessionCookie(headers) && !isMousaToken(value)) return headers;
  const copy = new Headers(headers);
  copy.delete("authorization");
  return copy;
}

// index.ts sends /api/auth/* to handleAuthRequest; auth.handler (tests, scripts) takes the
// same route, minus the socket address
const betterAuthHandler = auth.handler;

/**
 * Everything under /api/auth: mousa's own tokens removed, the client address set for the
 * rate limiter, then the cookie/error post-processing. `peer` is the socket address
 * (Bun's server.requestIP).
 */
export async function handleAuthRequest(request: Request, peer?: string | null): Promise<Response> {
  const headers = new Headers(withoutMousaToken(request.headers));
  headers.delete(CLIENT_IP_HEADER);
  const address = clientAddress(request.headers, peer);
  if (address) headers.set(CLIENT_IP_HEADER, address);
  return finishAuthResponse(request, await betterAuthHandler(new Request(request, { headers })));
}

auth.handler = (request: Request) => handleAuthRequest(request, null);

let migration: Promise<void> | null = null;

/**
 * Create or update the Better Auth tables (Better Auth's own and the fleet plugins' columns:
 * admin, two-factor) and run mousa's one-time account fix-ups. Idempotent.
 */
export function ensureAuthTables(): Promise<void> {
  migration ??= (async () => {
    const context = await auth.$context;
    await context.runMigrations();
    markExistingUsersVerified();
  })().catch((err: unknown) => {
    migration = null;
    throw err;
  });
  return migration;
}

/**
 * @cloud-np/auth requires a verified email to sign in with a password. Accounts made before
 * the switch to it came from an open sign-up that never verified anyone, and they were valid
 * then: mark every existing real (non-guest) account verified, once per database.
 */
function markExistingUsersVerified(): void {
  if (getSetting("auth_existing_users_verified")) return;
  const result = db
    .query("UPDATE user SET emailVerified = 1, updatedAt = ? WHERE emailVerified = 0 AND COALESCE(isAnonymous, 0) = 0")
    .run(new Date().toISOString());
  setSetting("auth_existing_users_verified", new Date().toISOString());
  if (result.changes > 0) log("auth", `marked ${result.changes} existing account(s) verified (closed sign-up needs it)`);
}

// ---------------------------------------------------------------- creating accounts

export interface NewPasswordAccount {
  /** The person's email address, or (instead) a username. */
  email?: string;
  username?: string;
  password: string;
  name: string;
}

/**
 * Create a verified email + password account on the server — the only way besides Google,
 * with sign-up closed. Better Auth's admin createUser makes the rows and hashes the password
 * with its own hasher; the email still has to pass authorizeEmail (the create hook) unless
 * `operator` is set, which is for the operator's own tools (MOUSA_SEED_USERS, seed:user).
 * It does not enforce a password length: callers do.
 *
 * An account given a `username` instead of an `email` is stored under its stand-in address
 * (`<username>@users.mousa.invalid`, config.ts placeholderEmailForUsername) and can sign in
 * with the username. The username goes through Better Auth's username plugin, so it is
 * validated and kept unique there.
 */
export async function createPasswordAccount(
  input: NewPasswordAccount,
  { operator = false }: { operator?: boolean } = {},
): Promise<{ id: string; email: string; username: string | null }> {
  await ensureAuthTables();
  const username = input.username !== undefined ? normalizeUsername(input.username) : null;
  if (!input.email && !username) throw new Error("an account needs an email address or a username");
  if (input.email && username) throw new Error("an account takes an email address or a username, not both");
  if (username && !isValidUsername(username)) {
    throw new Error(
      `"${username}" is not a username: ${USERNAME_MIN_LENGTH}-${USERNAME_MAX_LENGTH} characters, letters, digits, "_", "." or "-"`,
    );
  }
  const email = (input.email ?? placeholderEmailForUsername(username as string)).trim().toLowerCase();
  if (username && usernameTaken(username)) throw new Error(`the username "${username}" is already taken`);
  if (operator) operatorApproved.add(email);
  try {
    const { user } = await auth.api.createUser({
      body: {
        email,
        password: input.password,
        name: input.name,
        data: {
          emailVerified: true,
          isAnonymous: false,
          ...(username ? { username, displayUsername: input.username?.trim() || username } : {}),
        },
      },
    });
    return { id: user.id, email: user.email, username: (user as { username?: string | null }).username ?? username };
  } finally {
    if (operator) operatorApproved.delete(email);
  }
}

/**
 * Identifiers (emails or usernames) given the admin role: MOUSA_ADMIN_EMAILS, or by default
 * the first MOUSA_SEED_USERS account that has an email address.
 */
export function adminEmails(): string[] {
  if (ADMIN_EMAILS_RAW !== undefined) return parseEmailList(ADMIN_EMAILS_RAW);
  return SEED_EMAILS.slice(0, 1);
}

/**
 * Give the admin role (Better Auth's admin plugin) to these accounts if they exist and lack
 * it. Each may be an email address or a username. Never takes it away. Returns the
 * identifiers that were changed.
 */
export function applyAdminRoles(identifiers: readonly string[] = adminEmails()): string[] {
  const granted: string[] = [];
  for (const identifier of identifiers) {
    const account = findAccountUser(identifier);
    if (!account) continue;
    const result = db
      .query(
        "UPDATE user SET role = 'admin', updatedAt = ? WHERE id = ? AND COALESCE(isAnonymous, 0) = 0 AND (role IS NULL OR role <> 'admin')",
      )
      .run(new Date().toISOString(), account.id);
    if (result.changes > 0) granted.push(identifier);
  }
  if (granted.length) log("auth", `admin role given to ${granted.join(", ")}`);
  return granted;
}

/** An account with no password at all: it signs in through Google. */
export class NoPasswordAccountError extends Error {}

/**
 * Set a new password for the account already signed in — the only kind of reset mousa has.
 *
 * Deliberately not Better Auth's own change-password endpoint: that one needs a session
 * cookie and the *current* password, and the car signs in with a device token. Here being
 * signed in is the whole verification; the client asks for the new password twice and
 * checks the two match. Length is the same rule sign-in and seeding use (above).
 *
 * Only an account with a credential row has a password to change. A Google-only account
 * signs in through Google and has none, so it gets a message saying so rather than a new
 * credential quietly appearing.
 */
export async function setPassword(userId: string, newPassword: string): Promise<void> {
  if (newPassword.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`a password needs at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (newPassword.length > MAX_PASSWORD_LENGTH) {
    throw new Error(`a password can be at most ${MAX_PASSWORD_LENGTH} characters`);
  }
  const context = await auth.$context;
  const account = await context.internalAdapter.findCredentialAccount(userId);
  if (!account || !account.password) {
    throw new NoPasswordAccountError("this account signs in with Google, so it has no password");
  }
  const hash = await context.password.hash(newPassword);
  await context.internalAdapter.updateAccount(account.id, { password: hash });
}

// ---------------------------------------------------------------- device tokens

export interface DeviceTokenRow {
  token: string;
  user_id: string;
  label: string | null;
  created_at: number;
  last_used_at: number | null;
}

function hashToken(token: string): string {
  return new Bun.CryptoHasher("sha256").update(token).digest("hex");
}

/** Create a long-lived bearer token for a client that cannot do a browser sign-in. */
export function createDeviceToken(userId: string, label: string): string {
  const token = `mousa_${Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url")}`;
  db.query("INSERT INTO device_tokens (token, user_id, label, created_at) VALUES (?, ?, ?, ?)").run(
    hashToken(token),
    userId,
    label.slice(0, 60) || "device",
    Date.now(),
  );
  return token;
}

export function listDeviceTokens(userId: string): { id: string; label: string | null; createdAt: number; lastUsedAt: number | null }[] {
  const rows = db
    .query("SELECT token, label, created_at, last_used_at FROM device_tokens WHERE user_id = ? ORDER BY created_at DESC")
    .all(userId) as DeviceTokenRow[];
  return rows.map((r) => ({
    // never expose the token itself; show a stable short handle instead
    id: r.token.slice(0, 12),
    label: r.label,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
  }));
}

export function revokeDeviceToken(userId: string, id: string): boolean {
  const res = db.query("DELETE FROM device_tokens WHERE user_id = ? AND substr(token, 1, 12) = ?").run(userId, id);
  return res.changes > 0;
}

function userForDeviceToken(token: string): string | null {
  const hashed = hashToken(token);
  const row = db.query("SELECT user_id FROM device_tokens WHERE token = ?").get(hashed) as { user_id: string } | null;
  if (!row) return null;
  db.query("UPDATE device_tokens SET last_used_at = ? WHERE token = ?").run(Date.now(), hashed);
  return row.user_id;
}

/** Is this an unrevoked device token? (No side effects — resolveUser records the use.) */
export function isDeviceToken(token: string): boolean {
  return !!db.query("SELECT 1 AS x FROM device_tokens WHERE token = ?").get(hashToken(token));
}

/**
 * Who the shared server token (MOUSA_TOKEN) is. It is a gate, not an account: anyone
 * holding it gets the shared anonymous "local" bucket — never somebody's real account,
 * whose playlists and device tokens would otherwise be open to every token holder.
 */
function serverTokenUser(): AuthUser {
  return { id: LOCAL_USER_ID, name: "Token access", email: null, image: null, username: null, isAnonymous: true, via: "legacy" };
}

// ---------------------------------------------------------------- request user

export interface AuthUser {
  id: string;
  name: string;
  /** null for an account that signs in with a username (it has only a stand-in address) */
  email: string | null;
  /** the username, when the account has one (usernames are optional for email accounts) */
  username: string | null;
  image: string | null;
  isAnonymous: boolean;
  /** how the request authenticated; "legacy" is the shared server token (MOUSA_TOKEN) */
  via: "session" | "device" | "legacy";
}

function toAuthUser(
  user: {
    id: string;
    name?: string | null;
    email?: string | null;
    username?: string | null;
    image?: string | null;
    isAnonymous?: boolean | null;
  },
  via: AuthUser["via"],
): AuthUser {
  const email = user.email ?? null;
  return {
    id: user.id,
    name: user.name ?? "",
    // a stand-in address is not the person's email: report no address, so clients show the username
    email: email && isPlaceholderEmail(email) ? null : email,
    username: user.username ?? null,
    image: user.image ?? null,
    isAnonymous: !!user.isAnonymous,
    via,
  };
}

function userById(id: string): AuthUser | null {
  const row = db.query("SELECT id, name, email, username, image, isAnonymous FROM user WHERE id = ?").get(id) as
    | {
        id: string;
        name: string;
        email: string | null;
        username: string | null;
        image: string | null;
        isAnonymous: number | boolean;
      }
    | null;
  if (!row) return null;
  // SQLite stores the flag as 0/1
  return toAuthUser({ ...row, isAnonymous: row.isAnonymous === 1 || row.isAnonymous === true }, "session");
}

/**
 * Who is making this request? A better-auth session cookie first, then a token — which may
 * arrive as `Authorization: Bearer …` or as `?token=…`.
 *
 * The query form is not redundant: media elements and ExoPlayer cannot attach headers to an
 * audio request, and EventSource cannot either, so the stream and `/api/player/events` are
 * authenticated that way. Both forms must resolve to the same account or the car would be
 * able to browse but not play.
 */
export async function resolveUser(req: Request): Promise<AuthUser | null> {
  try {
    // mousa's own tokens are not Better Auth's to interpret (withoutMousaToken)
    const session = await auth.api.getSession({ headers: withoutMousaToken(req.headers) });
    if (session?.user) return toAuthUser(session.user, "session");
  } catch (err) {
    log("auth", "session lookup failed:", (err as Error).message);
  }

  const token = bearerToken(req);
  if (token) {
    const userId = userForDeviceToken(token);
    if (userId) {
      const user = userById(userId);
      if (user) return { ...user, via: "device" };
    }
    // the server-wide token is a machine credential, not an account
    if (TOKEN && token === TOKEN) return serverTokenUser();
  }
  return null;
}

/** The caller's token, from the Authorization header or the ?token= query parameter. */
export function bearerToken(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (header?.toLowerCase().startsWith("bearer ")) {
    const value = header.slice(7).trim();
    if (value) return value;
  }
  try {
    const query = new URL(req.url).searchParams.get("token");
    if (query && query.trim()) return query.trim();
  } catch {
    /* malformed URL: no token then */
  }
  return null;
}

/** Is Google sign-in configured? Drives whether the UI shows the Google button. */
export function googleConfigured(): boolean {
  return GOOGLE_ENABLED;
}
