/**
 * Seeded accounts: the people a small server is for. Sign-up is closed (@cloud-np/auth), so
 * this is how password accounts come to exist.
 *
 * - At boot, `MOUSA_SEED_USERS="user:password[,user2:password2]"` creates each account that
 *   does not exist yet (index.ts). `user` is an email address or a username. An account that
 *   already exists is left exactly as it is — in particular its password is never reset, so a
 *   person who changed theirs keeps it.
 * - `bun run seed:user <email|username> <password> [name]` (server/scripts/seed-user.ts) does
 *   the same for one account, for adding members later.
 *
 * Both are the operator's own tools, so an email needs no MOUSA_ALLOWED_EMAILS entry: the
 * account is created server-side through Better Auth's admin createUser (its own password
 * hasher, the rows it writes itself), verified and real (never anonymous). Once it exists the
 * email counts as allowed (auth.ts authorizeEmail). A username account is stored under a
 * stand-in address and signs in with the username. Passwords are never logged.
 */
import { accountLabel, normalizeUsername, parseSeedUsers, SEED_USERS, type SeedAccount } from "./config.ts";
import { createPasswordAccount, ensureAuthTables, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "./auth.ts";
import { db } from "./db.ts";
import { log } from "./util.ts";

export { accountLabel, parseSeedUsers, type SeedAccount };

/** Password length limits for seeded accounts: the same as sign-in's (auth.ts). */
export { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH };

export class SeedError extends Error {}

/** Find an account by email or username, whichever the account was given. */
function findUser(account: Pick<SeedAccount, "email" | "username">): { id: string; email: string } | null {
  if (account.email) {
    return db.query("SELECT id, email FROM user WHERE email = ? COLLATE NOCASE").get(account.email) as
      | { id: string; email: string }
      | null;
  }
  return db.query("SELECT id, email FROM user WHERE username = ? COLLATE NOCASE").get(normalizeUsername(account.username ?? "")) as
    | { id: string; email: string }
    | null;
}

/** The part before the @ (or the username itself), for an account created without a name. */
export function defaultName(account: Pick<SeedAccount, "email" | "username">): string {
  if (account.username) return account.username;
  const email = account.email ?? "";
  return email.split("@")[0]?.trim() || email;
}

/**
 * Create the account if it does not exist. Returns "exists" — without touching it — when
 * it does. Throws SeedError for an unusable email/username or a password outside 4..128
 * characters.
 */
export async function ensureAccount(account: SeedAccount): Promise<"created" | "exists"> {
  const label = accountLabel(account);
  if (account.email) {
    const email = account.email.trim();
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new SeedError(`"${email}" is not an email address`);
    account = { ...account, email };
  } else if (account.username) {
    account = { ...account, username: normalizeUsername(account.username) };
  } else {
    throw new SeedError(`"${label}" is neither an email address nor a username`);
  }
  await ensureAuthTables();
  if (findUser(account)) return "exists";
  if (account.password.length < MIN_PASSWORD_LENGTH) {
    throw new SeedError(`the password for ${label} is shorter than ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (account.password.length > MAX_PASSWORD_LENGTH) {
    throw new SeedError(`the password for ${label} is longer than ${MAX_PASSWORD_LENGTH} characters`);
  }

  // the operator's own tool: no allowlist entry needed (see the header)
  await createPasswordAccount(
    { ...account, password: account.password, name: account.name?.trim() || defaultName(account) },
    { operator: true },
  );
  if (!findUser(account)) throw new SeedError(`could not create ${label}`);
  return "created";
}

/** Create every missing MOUSA_SEED_USERS account. Logs counts and names, never passwords. */
export async function seedUsersFromEnv(raw: string = SEED_USERS): Promise<{ created: string[]; existing: string[]; failed: number }> {
  const result = { created: [] as string[], existing: [] as string[], failed: 0 };
  if (!raw.trim()) return result;
  const { accounts, errors } = parseSeedUsers(raw);
  for (const problem of errors) log("auth", `MOUSA_SEED_USERS: skipped ${problem}`);
  result.failed += errors.length;
  for (const account of accounts) {
    const label = accountLabel(account);
    try {
      const outcome = await ensureAccount(account);
      (outcome === "created" ? result.created : result.existing).push(label);
    } catch (err) {
      result.failed++;
      // better-auth's messages are generic ("Password too long"), never the input itself
      const message = err instanceof SeedError ? err.message : `could not create ${label}: ${(err as Error).message}`;
      log("auth", `MOUSA_SEED_USERS: ${message}`);
    }
  }
  log(
    "auth",
    `seeded ${result.created.length} account(s)${result.created.length ? ` (${result.created.join(", ")})` : ""}` +
      (result.existing.length ? `; ${result.existing.length} already existed (left unchanged)` : ""),
  );
  return result;
}
