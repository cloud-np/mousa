/**
 * Accounts, via better-auth.
 *
 * - better-auth owns the `user`/`session`/`account`/`verification` tables in the same
 *   SQLite file as the library.
 * - The anonymous plugin gives every visitor a real session immediately, so per-user
 *   playlists and player state work before anyone signs in.
 * - Signing in *links* the anonymous account: its playlists, queue and play history are
 *   transferred to the real account (that is the "sync on connecting" behaviour).
 * - Google sign-in activates automatically once GOOGLE_CLIENT_ID/SECRET are set; until
 *   then email + password works, so the app is usable and testable out of the box.
 */
import { betterAuth } from "better-auth";
import { anonymous } from "better-auth/plugins/anonymous";
import { hostname, networkInterfaces } from "node:os";
import {
  BETTER_AUTH_SECRET,
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  GOOGLE_ENABLED,
  PORT,
  PUBLIC_URL,
  TOKEN,
} from "./config.ts";
import { db, getSetting, setSetting, tx } from "./db.ts";
import { log } from "./util.ts";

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
    // this server speaks plain HTTP unless it is put behind TLS, in which case
    // MOUSA_PUBLIC_URL should be set to the https origin anyway
    protocol: "http",
  };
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
    db.query("UPDATE play_history SET user_id = ? WHERE user_id = ?").run(toUserId, fromUserId);
    db.query("UPDATE device_tokens SET user_id = ? WHERE user_id = ?").run(toUserId, fromUserId);
    // play counts are a composite key: merge, then drop the source rows
    db.query(
      `INSERT INTO user_track_plays (user_id, track_id, play_count, last_played_at)
       SELECT ?, track_id, play_count, last_played_at FROM user_track_plays WHERE user_id = ?
       ON CONFLICT(user_id, track_id) DO UPDATE SET
         play_count = play_count + excluded.play_count,
         last_played_at = MAX(COALESCE(last_played_at, 0), COALESCE(excluded.last_played_at, 0))`,
    ).run(toUserId, fromUserId);
    db.query("DELETE FROM user_track_plays WHERE user_id = ?").run(fromUserId);

    // keep the anonymous queue only if the target has nothing queued
    const target = db.query("SELECT 1 AS x FROM player_states WHERE user_id = ?").get(toUserId);
    if (target) {
      db.query("DELETE FROM player_states WHERE user_id = ?").run(fromUserId);
    } else {
      db.query("UPDATE player_states SET user_id = ? WHERE user_id = ?").run(toUserId, fromUserId);
    }
  });
}

// ---------------------------------------------------------------- better-auth

export const auth = betterAuth({
  database: db,
  secret: authSecret(),
  baseURL: baseURLConfig(),
  trustedOrigins: allowedOrigins(),
  emailAndPassword: {
    enabled: true,
    requireEmailVerification: false,
    minPasswordLength: 8,
  },
  ...(GOOGLE_ENABLED
    ? { socialProviders: { google: { clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET } } }
    : {}),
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
  ],
});

let migrated = false;

/** Create the better-auth tables if they do not exist yet. Idempotent. */
export async function ensureAuthTables(): Promise<void> {
  if (migrated) return;
  const context = await auth.$context;
  await context.runMigrations();
  migrated = true;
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

/** Legacy single-token mode (MOUSA_TOKEN): attribute it to the primary real account. */
function legacyTokenUser(): string | null {
  const row = db
    .query("SELECT id FROM user WHERE isAnonymous = 0 ORDER BY createdAt ASC LIMIT 1")
    .get() as { id: string } | null;
  if (row) return row.id;
  const any = db.query("SELECT id FROM user ORDER BY createdAt ASC LIMIT 1").get() as { id: string } | null;
  return any?.id ?? null;
}

// ---------------------------------------------------------------- request user

export interface AuthUser {
  id: string;
  name: string;
  email: string | null;
  image: string | null;
  isAnonymous: boolean;
  /** how the request authenticated */
  via: "session" | "device" | "legacy";
}

function toAuthUser(
  user: { id: string; name?: string | null; email?: string | null; image?: string | null; isAnonymous?: boolean | null },
  via: AuthUser["via"],
): AuthUser {
  return {
    id: user.id,
    name: user.name ?? "",
    email: user.email ?? null,
    image: user.image ?? null,
    isAnonymous: !!user.isAnonymous,
    via,
  };
}

function userById(id: string): AuthUser | null {
  const row = db.query("SELECT id, name, email, image, isAnonymous FROM user WHERE id = ?").get(id) as
    | { id: string; name: string; email: string | null; image: string | null; isAnonymous: number | boolean }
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
    const session = await auth.api.getSession({ headers: req.headers });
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
    if (TOKEN && token === TOKEN) {
      // The server-wide token is a machine credential, not an account: it has to keep
      // working on a fresh install where no account exists yet, so it falls back to the
      // shared local bucket instead of failing.
      const legacyId = legacyTokenUser() ?? LOCAL_USER_ID;
      const user = userById(legacyId);
      return (
        user
          ? { ...user, via: "legacy" }
          : { id: legacyId, name: "Token access", email: null, image: null, isAnonymous: false, via: "legacy" }
      ) as AuthUser;
    }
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
