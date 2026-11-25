/**
 * Add an account for a member of the group:
 *
 *   bun run seed:user <email|username> <password> [name]
 *   docker exec mousa bun server/scripts/seed-user.ts <email|username> <password> [name]
 *
 * Sign-up is closed, so this (or MOUSA_SEED_USERS) is how a member gets a password account.
 * The first argument is an email address (`ann@example.com`) or, for someone without one, a
 * username (`ann-marie`), which they then sign in with. Same code path as MOUSA_SEED_USERS at
 * boot (server/src/seed.ts): the account is created verified, server-side, with Better Auth's
 * own password hashing; the email needs no MOUSA_ALLOWED_EMAILS entry (running this command is
 * the authorization) and counts as allowed from then on. An account that already exists is
 * left unchanged (its password is not reset). The password must be 4 to 128 characters. The
 * name defaults to the part of the email before the @, or the username itself.
 *
 * It works on the database the server is configured to use (MOUSA_DATA_DIR), so run it with
 * the same environment as the server. Note that a password given on the command line ends up
 * in your shell history; clear it there, or have the person change it after signing in.
 */
import {
  accountLabel,
  defaultName,
  ensureAccount,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  SeedError,
  type SeedAccount,
} from "../src/seed.ts";

const [user, password, ...nameParts] = process.argv.slice(2);

if (!user || user === "-h" || user === "--help" || password === undefined) {
  console.log(`usage: bun run seed:user <email|username> <password> [name]
  creates the account if it does not exist yet (verified, ready to sign in);
  an existing account is left unchanged. Password: ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters.
  A username (no @) makes an account that signs in with it instead of an email address.`);
  process.exit(user && user !== "-h" && user !== "--help" ? 1 : 0);
}

if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
  console.error(
    password.length < MIN_PASSWORD_LENGTH
      ? `error: the password must be at least ${MIN_PASSWORD_LENGTH} characters; got ${password.length}`
      : `error: the password must be at most ${MAX_PASSWORD_LENGTH} characters; got ${password.length}`,
  );
  process.exit(1);
}

const account: SeedAccount = user.includes("@")
  ? { email: user, password, name: nameParts.join(" ").trim() || undefined }
  : { username: user, password, name: nameParts.join(" ").trim() || undefined };
const label = accountLabel(account);
const name = account.name || defaultName(account);

try {
  const outcome = await ensureAccount({ ...account, name });
  if (outcome === "created") {
    console.log(
      `created ${label} (name "${name}") — they can sign in now${account.username ? " with that username" : ""}`,
    );
  } else console.log(`${label} already exists — left unchanged (password not reset)`);
  process.exit(0);
} catch (err) {
  console.error(`error: ${err instanceof SeedError ? err.message : (err as Error).message}`);
  process.exit(1);
}
