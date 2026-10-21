/**
 * Add an account for a member of the group:
 *
 *   bun run seed:user <email> <password> [name]
 *   docker exec mousa bun server/scripts/seed-user.ts <email> <password> [name]
 *
 * Sign-up is closed, so this (or MOUSA_SEED_USERS) is how a member gets a password account.
 * Same code path as MOUSA_SEED_USERS at boot (server/src/seed.ts): the account is created
 * verified, server-side, with Better Auth's own password hashing; the email needs no
 * MOUSA_ALLOWED_EMAILS entry (running this command is the authorization) and counts as allowed
 * from then on. An account that already exists is left unchanged (its password is not reset).
 * The password must be 8 to 128 characters. The name defaults to the part of the email
 * before the @.
 *
 * It works on the database the server is configured to use (MOUSA_DATA_DIR), so run it with
 * the same environment as the server. Note that a password given on the command line ends up
 * in your shell history; clear it there, or have the person change it after signing in.
 */
import { defaultName, ensureAccount, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH, SeedError } from "../src/seed.ts";

const [email, password, ...nameParts] = process.argv.slice(2);

if (!email || email === "-h" || email === "--help" || password === undefined) {
  console.log(`usage: bun run seed:user <email> <password> [name]
  creates the account if it does not exist yet (verified, ready to sign in);
  an existing account is left unchanged. Password: ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters.`);
  process.exit(email && email !== "-h" && email !== "--help" ? 1 : 0);
}

if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
  console.error(
    password.length < MIN_PASSWORD_LENGTH
      ? `error: the password must be at least ${MIN_PASSWORD_LENGTH} characters; got ${password.length}`
      : `error: the password must be at most ${MAX_PASSWORD_LENGTH} characters; got ${password.length}`,
  );
  process.exit(1);
}

const name = nameParts.join(" ").trim() || defaultName(email);

try {
  const outcome = await ensureAccount({ email, password, name });
  if (outcome === "created") console.log(`created ${email} (name "${name}") — they can sign in now`);
  else console.log(`${email} already exists — left unchanged (password not reset)`);
  process.exit(0);
} catch (err) {
  console.error(`error: ${err instanceof SeedError ? err.message : (err as Error).message}`);
  process.exit(1);
}
