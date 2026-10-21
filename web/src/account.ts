/**
 * Account state for the web client, on top of better-auth.
 *
 * The flow is deliberately "usable first, account second": the client signs in
 * anonymously on boot, so playlists, queue and play history are per-account from the
 * very first click. Signing in with Google or email then *links* that anonymous account,
 * which hands its data to the real one — so nothing is lost by signing in later.
 */
import { createAuthClient } from "better-auth/client";
import { anonymousClient } from "better-auth/client/plugins";
import { api } from "./api.ts";

export interface Account {
  id: string;
  name: string;
  email: string | null;
  image: string | null;
  isAnonymous: boolean;
}

export interface AccountConfig {
  googleEnabled: boolean;
  requireLogin: boolean;
}

const client = createAuthClient({
  // same origin as the page; auth routes live under /api/auth
  baseURL: window.location.origin,
  // the anonymous plugin's endpoints (sign-in/anonymous) only exist on the typed client
  // when its client plugin is registered here
  plugins: [anonymousClient()],
});

let account: Account | null = null;
let config: AccountConfig = { googleEnabled: false, requireLogin: false };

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
    image: typeof user.image === "string" ? user.image : null,
    isAnonymous: user.isAnonymous === true,
  };
}

/** Read the server's view of who we are (works for both cookie sessions and tokens). */
export async function refreshAccount(): Promise<Account | null> {
  const me = await api.me();
  config = { googleEnabled: me.googleEnabled, requireLogin: me.requireLogin };
  publish(me.user);
  return me.user;
}

/**
 * Make sure this browser has a session before the app loads any per-account data.
 * Returns true when a session had to be created.
 */
export async function ensureAnonymousSession(): Promise<boolean> {
  const me = await api.me().catch(() => null);
  if (me) {
    config = { googleEnabled: me.googleEnabled, requireLogin: me.requireLogin };
    if (me.user) {
      publish(me.user);
      return false;
    }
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
    return "Password must be at least 8 characters.";
  }
  if (/already exists/i.test(message)) {
    return "That email is already registered — sign in instead.";
  }
  if (/invalid email or password/i.test(message)) {
    return "Wrong email or password.";
  }
  return message;
}

/** Sign in with email + password. */
export async function signInWithEmail(email: string, password: string): Promise<void> {
  const res = await client.signIn.email({ email, password });
  if (res.error) throw new Error(authErrorOf(res, "sign-in failed"));
  await refreshAccount();
}

/** Create an email + password account, linking whatever the anonymous user owned. */
export async function signUpWithEmail(name: string, email: string, password: string): Promise<void> {
  const res = await client.signUp.email({ name, email, password });
  if (res.error) throw new Error(authErrorOf(res, "could not create the account"));
  await refreshAccount();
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
  await client.signOut();
  // signing out leaves us without a session: take a fresh anonymous one so the app
  // keeps working with its own empty account instead of falling back to "local"
  await ensureAnonymousSession();
  await refreshAccount();
}

/** Avatar letter fallback for accounts with no profile picture (email sign-ins). */
export function initials(account: Account): string {
  const source = account.name.trim() || account.email || "?";
  const parts = source.split(/[\s@._-]+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return (parts[0] as string).slice(0, 1).toUpperCase();
  return ((parts[0] as string)[0] + (parts[1] as string)[0]).toUpperCase();
}
