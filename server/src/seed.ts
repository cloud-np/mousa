/**
 * Seeded accounts: the people a small server is for. Sign-up is closed (@cloud-np/auth), so
 * this is how password accounts come to exist.
 *
 * - At boot, `MOUSA_SEED_USERS="email:password[,email2:password2]"` creates each account that
 *   does not exist yet (index.ts). An account that already exists is left exactly as it is —
 *   in particular its password is never reset, so a person who changed theirs keeps it.
 * - `bun run seed:user <email> <password> [name]` (server/scripts/seed-user.ts) does the same
 *   for one account, for adding members later.
 *
 * Both are the operator's own tools, so the email needs no MOUSA_ALLOWED_EMAILS entry: the
 * account is created server-side through Better Auth's admin createUser (its own password
 * hasher, the rows it writes itself), verified and real (never anonymous). Once it exists the
 * email counts as allowed (auth.ts authorizeEmail). Passwords are never logged.
 */
import { parseSeedUsers, SEED_USERS, type SeedAccount } from "./config.ts";
import { createPasswordAccount, ensureAuthTables, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "./auth.ts";
import { db } from "./db.ts";
import { log } from "./util.ts";

export { parseSeedUsers, type SeedAccount };

/** Password length limits for seeded accounts: the same as sign-in's (auth.ts). */
export { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH };

export class SeedError extends Error {}

function findUser(email: string): { id: string; email: string } | null {
  return db.query("SELECT id, email FROM user WHERE email = ? COLLATE NOCASE").get(email) as
    | { id: string; email: string }
    | null;
}

/** The part before the @, for an account created without a name. */
export function defaultName(email: string): string {
  return email.split("@")[0]?.trim() || email;
}

/**
 * Create the account if it does not exist. Returns "exists" — without touching it — when
 * it does. Throws SeedError for an unusable email or a password outside 4..128 characters.
 */
export async function ensureAccount(account: SeedAccount): Promise<"created" | "exists"> {
  const email = account.email.trim();
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new SeedError(`"${email}" is not an email address`);
  await ensureAuthTables();
  if (findUser(email)) return "exists";
  if (account.password.length < MIN_PASSWORD_LENGTH) {
    throw new SeedError(`the password for ${email} is shorter than ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (account.password.length > MAX_PASSWORD_LENGTH) {
    throw new SeedError(`the password for ${email} is longer than ${MAX_PASSWORD_LENGTH} characters`);
  }

  // the operator's own tool: no allowlist entry needed (see the header)
  await createPasswordAccount(
    { email, password: account.password, name: account.name?.trim() || defaultName(email) },
    { operator: true },
  );
  if (!findUser(email)) throw new SeedError(`could not create ${email}`);
  return "created";
}

/** Create every missing MOUSA_SEED_USERS account. Logs counts and emails, never passwords. */
export async function seedUsersFromEnv(raw: string = SEED_USERS): Promise<{ created: string[]; existing: string[]; failed: number }> {
  const result = { created: [] as string[], existing: [] as string[], failed: 0 };
  if (!raw.trim()) return result;
  const { accounts, errors } = parseSeedUsers(raw);
  for (const problem of errors) log("auth", `MOUSA_SEED_USERS: skipped ${problem}`);
  result.failed += errors.length;
  for (const account of accounts) {
    try {
      const outcome = await ensureAccount(account);
      (outcome === "created" ? result.created : result.existing).push(account.email);
    } catch (err) {
      result.failed++;
      // better-auth's messages are generic ("Password too long"), never the input itself
      const message = err instanceof SeedError ? err.message : `could not create ${account.email}: ${(err as Error).message}`;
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
