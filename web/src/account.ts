/**
 * Account state for the web client, on top of better-auth (the fleet's client from
 * @cloud-np/auth, plus the anonymous plugin's).
 *
 * Sign-up is closed on mousa servers (`/api/me` → `signUpEnabled: false`): accounts come from
 * the owner, so the client offers sign-in only.
 *
 * Two flows, chosen by the server (`/api/me` → `requireLogin`):
 *  - sign-in required (the default): nothing but the sign-in page is shown until a real
 *    account is signed in, and no guest session is ever taken;
 *  - MOUSA_REQUIRE_LOGIN=0, "usable first, account second": the client signs in
 *    anonymously on boot, so playlists, queue and play history are per-account from the
 *    very first click. Signing in with Google or email then *links* that anonymous account,
 *    which hands its data to the real one — so nothing is lost by signing in later.
 */
import { createCloudAuthClient } from "@cloud-np/auth/client";
import { anonymousClient } from "better-auth/client/plugins";
import { api, isNetworkError } from "./api.ts";

export interface Account {
  id: string;
  name: string;
  email: string | null;
  /** the username, when the account has one (an account can sign in with either) */
  username: string | null;
  image: string | null;
  isAnonymous: boolean;
}

export interface AccountConfig {
  /** Google sign-in is configured: the only case in which its button is shown. */
  googleEnabled: boolean;
  /** Sign-in is required before the app shows anything (no guests). */
  requireLogin: boolean;
  /** The server's MOUSA_TOKEN gate accepts this browser (always true without one). */
  tokenAccepted: boolean;
  /** People may create their own account. Off on mousa (closed sign-up): no "Create account". */
  signUpEnabled: boolean;
}

// no base URL: the same origin as the page (auth routes live under /api/auth). The anonymous
// plugin's endpoints (sign-in/anonymous) only exist on the typed client when its client
// plugin is registered here, after the fleet's admin + email-OTP clients.
const client = createCloudAuthClient(undefined, { plugins: [anonymousClient()] });

let account: Account | null = null;
// until the server has said otherwise: sign-in required, no Google button, no sign-up
let config: AccountConfig = { googleEnabled: false, requireLogin: true, tokenAccepted: true, signUpEnabled: false };

function configFrom(me: { googleEnabled: boolean; requireLogin: boolean; tokenAccepted?: boolean; signUpEnabled?: boolean }): AccountConfig {
  return {
    googleEnabled: me.googleEnabled === true,
    requireLogin: me.requireLogin !== false,
    tokenAccepted: me.tokenAccepted !== false,
    signUpEnabled: me.signUpEnabled === true,
  };
}

/** A real (non-anonymous) account is signed in. */
export function isSignedIn(): boolean {
  return !!account && !account.isAnonymous;
}

type Listener = () => void;
const listeners = new Set<Listener>();

export function currentAccount(): Account | null {
  return account;
}

export function accountConfig(): AccountConfig {
  return config;
}

export function onAccountChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function publish(next: Account | null): void {
  account = next;
  for (const listener of listeners) listener();
}

function toAccount(user: Record<string, unknown> | undefined): Account | null {
  if (!user || typeof user.id !== "string") return null;
  return {
    id: user.id,
    name: typeof user.name === "string" ? user.name : "",
    email: typeof user.email === "string" ? user.email : null,
    username: typeof user.username === "string" ? user.username : null,
    image: typeof user.image === "string" ? user.image : null,
    isAnonymous: user.isAnonymous === true,
  };
}

/**
 * The last account the server confirmed, with its config, kept in localStorage. With the
 * server out of reach (Tailscale off, the container restarting) /api/me cannot answer, and
 * without this the app could only show the sign-in page — which cannot work offline either.
 * It is a convenience, not a credential: every request still carries the real session.
 */
const ME_KEY = "mousa.me";

interface CachedMe {
  user: Account;
  config: AccountConfig;
}

function cacheMe(user: Account | null, current: AccountConfig): void {
  try {
    if (user) localStorage.setItem(ME_KEY, JSON.stringify({ user, config: current } satisfies CachedMe));
    else localStorage.removeItem(ME_KEY);
  } catch {
    /* storage blocked: this device just cannot open offline */
  }
}

function cachedMe(): CachedMe | null {
  try {
    const raw = localStorage.getItem(ME_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedMe> | null;
    const user = toAccount(parsed?.user as Record<string, unknown> | undefined);
    if (!user || !parsed?.config) return null;
    return { user, config: configFrom(parsed.config) };
  } catch {
    return null;
  }
}

/** Forget the cached account (signing out): this device must not bring it back offline. */
export function forgetCachedAccount(): void {
  cacheMe(null, config);
}

/** Take the server's answer to /api/me as the truth, and remember it for offline starts. */
function adoptMe(me: Awaited<ReturnType<typeof api.me>>): void {
  config = configFrom(me);
  cacheMe(toAccount(me.user ?? undefined), config);
  publish(me.user);
}

/**
 * Read the server's view of who we are (works for both cookie sessions and tokens).
 *
 * With the server unreachable (NetworkError) the account it last confirmed is adopted from
 * the cache — listeners are told as usual — so the app opens on this device's snapshots. With
 * nothing cached the NetworkError is rethrown: the caller must not read it as "signed out".
 */
export async function refreshAccount(): Promise<Account | null> {
  let me: Awaited<ReturnType<typeof api.me>>;
  try {
    me = await api.me();
  } catch (err) {
    if (isNetworkError(err) && adoptCached()) return account;
    throw err;
  }
  adoptMe(me);
  return me.user;
}

/**
 * refreshAccount() for the app's start. A server out of reach often does not fail, it hangs
 * until the request times out; with an account cached on this device that wait is not worth
 * a blank screen. If the server has not answered within `graceMs`, the cached account is
 * adopted at once and the request carries on — its answer, if one comes, is adopted as usual
 * (listeners told), so a session that ended meanwhile still ends here.
 */
export async function refreshAccountOrCached(graceMs: number): Promise<Account | null> {
  const asking = refreshAccount();
  if (!cachedMe()) return asking;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const grace = new Promise<"grace">((resolve) => {
    timer = setTimeout(() => resolve("grace"), graceMs);
  });
  const first = await Promise.race([asking, grace]).finally(() => clearTimeout(timer));
  if (first !== "grace") return first;
  asking.catch(() => undefined); // a late failure is no news: the cached account stands
  adoptCached();
  return account;
}

/** Offline: become the cached account (listeners told as usual). False when nothing is cached. */
function adoptCached(): boolean {
  const cached = cachedMe();
  if (!cached) return false;
  config = cached.config;
  publish(cached.user);
  return true;
}

/**
 * Guest mode only (MOUSA_REQUIRE_LOGIN=0): make sure this browser has a session before the
 * app loads any per-account data. Returns true when a session had to be created.
 */
export async function ensureAnonymousSession(): Promise<boolean> {
  let unreachable = false;
  const me = await api.me().catch((err: unknown) => {
    unreachable = isNetworkError(err);
    return null;
  });
  if (me) {
    // with sign-in required there are no guests: the server would refuse one anyway
    if (configFrom(me).requireLogin || me.user) {
      adoptMe(me);
      return false;
    }
    config = configFrom(me);
  } else if (unreachable) {
    // a guest session cannot be made (or checked) offline: run as the cached account, if any
    adoptCached();
    return false;
  }
  try {
    const res = await client.signIn.anonymous();
    const user = (res as { data?: { user?: Record<string, unknown> } }).data?.user;
    if (user) {
      publish(toAccount(user));
      return true;
    }
  } catch {
    // accounts are optional: if this fails the app still works as the local user
  }
  await refreshAccount().catch(() => null);
  return false;
}

/** Turn better-auth's terse error codes into something a person can act on. */
function authErrorOf(res: { error?: { message?: string; code?: string } | null }, fallback: string): string {
  const code = res.error?.code ?? "";
  const message = res.error?.message ?? fallback;
  if (code === "PASSWORD_TOO_SHORT" || /password too short/i.test(message)) {
    return "Password must be at least 4 characters.";
  }
  if (/already exists/i.test(message)) {
    return "That email is already registered — sign in instead.";
  }
  if (/invalid email or password/i.test(message) || code === "INVALID_EMAIL_OR_PASSWORD" || code === "INVALID_USERNAME_OR_PASSWORD") {
    return "Wrong email, username or password.";
  }
  if (code === "EMAIL_PASSWORD_SIGN_UP_DISABLED" || code === "EMAIL_NOT_ALLOWED") {
    return "This server does not take sign-ups. Ask the owner for an account.";
  }
  if (code === "EMAIL_NOT_VERIFIED") {
    return "This account is not activated yet. Ask the owner to set it up again.";
  }
  if (/too many requests/i.test(message)) {
    return "Too many attempts. Wait a few seconds and try again.";
  }
  return message;
}

/**
 * The server accepted the credentials, but did the browser keep the session? With an https
 * MOUSA_PUBLIC_URL the session cookie is `Secure`, which a page loaded over plain http on
 * another host (http://100.x…) silently drops — the sign-in "works" and nothing changes.
 */
async function confirmSessionStuck(identifier: string): Promise<void> {
  const wanted = identifier.trim().toLowerCase();
  const user = await refreshAccount();
  if (
    user &&
    !user.isAnonymous &&
    ((user.email ?? "").toLowerCase() === wanted || (user.username ?? "").toLowerCase() === wanted)
  ) {
    return;
  }
  const { protocol, hostname } = window.location;
  const local = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
  if (protocol === "http:" && !local) {
    throw new Error(
      "the server accepted the sign-in, but this browser did not keep the session — it only does over https. Open the https address (e.g. https://…ts.net) and sign in there.",
    );
  }
  throw new Error("the server accepted the sign-in, but the session did not stick — please try again");
}

/**
 * Sign in with an email address or a username, plus the password.
 *
 * Either goes to better-auth's `/sign-in/email`: the server turns a username into the
 * account it belongs to, so the browser posts what the person typed and nothing else.
 */
export async function signInWithEmail(identifier: string, password: string): Promise<void> {
  const res = await client.signIn.email({ email: identifier.trim(), password });
  if (res.error) throw new Error(authErrorOf(res, "sign-in failed"));
  await confirmSessionStuck(identifier);
  void rememberPassword(identifier.trim(), password);
}

/**
 * Tell the browser's password manager the password that really works for this account.
 *
 * Chrome (desktop and Android) saves or "updates" a site's password on its own — from a
 * password-change field, or a strong password it generated there — whether or not the server
 * ever took it. That saved value is autofilled at the next sign-in and fails, which reads to
 * the person as "I changed my password and now it does not work". Storing the real one after
 * a confirmed sign-in or password change keeps the manager in step with the server (Chrome
 * shows its "update password?" bubble only when they differ). A no-op where the Credential
 * Management API is missing (Firefox, Safari) or the person declines.
 */
export async function rememberPassword(id: string, password: string): Promise<void> {
  type PasswordCredentialCtor = new (data: { id: string; password: string }) => Credential;
  const Ctor = (window as unknown as { PasswordCredential?: PasswordCredentialCtor }).PasswordCredential;
  if (!Ctor || !id || !navigator.credentials?.store) return;
  try {
    await navigator.credentials.store(new Ctor({ id, password }));
  } catch {
    // declined, or not allowed in this context: the password itself is already set
  }
}

/**
 * Create an email + password account, linking whatever the anonymous user owned. Only for a
 * server with sign-up open (`signUpEnabled`); mousa's own refuses it.
 */
export async function signUpWithEmail(name: string, email: string, password: string): Promise<void> {
  const res = await client.signUp.email({ name, email, password });
  if (res.error) throw new Error(authErrorOf(res, "could not create the account"));
  await confirmSessionStuck(email);
}

/** Google sign-in: a full-page redirect to Google, returning to the app afterwards. */
export async function signInWithGoogle(): Promise<void> {
  await client.signIn.social({
    provider: "google",
    callbackURL: window.location.origin,
    // Without this, a failure (wrong credentials, user cancels, expired link) dumps the
    // user on better-auth's raw /api/auth/error JSON body instead of back into the app.
    errorCallbackURL: window.location.origin,
  });
}

/** Turn a provider error code into something a person can act on. */
function authErrorMessage(code: string): string {
  switch (code) {
    case "access_denied":
      return "Google sign-in was cancelled.";
    case "state_mismatch":
    case "state_not_found":
      return "That sign-in attempt expired. Please try again.";
    case "invalid_code":
    case "invalid_client":
    case "invalid_client_id":
      return "Google rejected the sign-in — check GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET and that this exact address is a registered redirect URI in the Google console.";
    case "email_not_found":
      return "That account has no email address, so it cannot be used here.";
    case "account_not_linked":
      return "That email is already registered with a password. Sign in with the password instead.";
    case "EMAIL_NOT_ALLOWED":
      return "That Google account has no access to this server. Ask the owner to add your email.";
    default:
      return `Google sign-in failed (${code}).`;
  }
}

/**
 * Read and clear a `?error=` left by the OAuth callback, so a failed sign-in surfaces as a
 * message in the app and a refresh does not repeat it.
 */
export function consumeAuthError(): string | null {
  const url = new URL(window.location.href);
  const code = url.searchParams.get("error");
  if (!code) return null;
  url.searchParams.delete("error");
  url.searchParams.delete("error_description");
  window.history.replaceState({}, "", url.toString());
  return authErrorMessage(code);
}

export async function signOut(): Promise<void> {
  const res = (await client.signOut()) as { error?: unknown } | undefined;
  // the server ended the session: a later offline start must not bring it back from the cache
  if (!res?.error) forgetCachedAccount();
  // With sign-in required, signing out simply leaves us signed out (back to the sign-in
  // page). Otherwise take a fresh anonymous session, so the app keeps working with its own
  // empty account instead of falling back to "local".
  if (!config.requireLogin) await ensureAnonymousSession();
  await refreshAccount();
}

/** Avatar letter fallback for accounts with no profile picture (email/username sign-ins). */
export function initials(account: Account): string {
  const source = account.name.trim() || account.username || account.email || "?";
  const parts = source.split(/[\s@._-]+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return (parts[0] as string).slice(0, 1).toUpperCase();
  return ((parts[0] as string)[0] + (parts[1] as string)[0]).toUpperCase();
}

/** What to call this account in a chip or dialog: the username, else the email, else the name. */
export function accountHandle(account: Account): string {
  return account.username ?? account.email ?? account.name;
}
