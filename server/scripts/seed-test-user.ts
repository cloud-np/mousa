/**
 * Create (or reset) a dummy account for exercising sign-in and per-account flows.
 *
 *   bun run seed:test                       # create/repair the test account
 *   bun run seed:test --list                # show every account
 *   bun run seed:test --remove <email>      # delete an account and everything it owns
 *
 * It operates on the database the server is configured to use (MOUSA_DATA_DIR), so run it
 * with the same environment as the server.
 *
 * Why not just sign up through the UI: sign-up enforces an 8-character minimum, and this
 * account's password is deliberately short. That rule is only applied when a password is
 * *set* (sign-up, change-password) — signing in just verifies — so writing the hash directly
 * gives a working login without lowering the policy for real accounts.
 */
import { hashPassword } from "better-auth/crypto";
import { db, tx } from "../src/db.ts";
import { auth, ensureAuthTables } from "../src/auth.ts";
import { scanLibrary } from "../src/library.ts";
import { createPlaylist, listPlaylists } from "../src/playlists.ts";

/**
 * Both spellings are seeded deliberately.
 *
 * The app is "mousa" but this account was requested as "mouza", and typing the app's own
 * spelling by reflex fails with a bare "Invalid email or password" — a silent dead end that
 * reads as a broken login. Seeding both means either spelling works.
 */
const TEST_EMAILS = ["test@mouza.local", "test@mousa.local"];
/** The primary spelling, used in the help text. */
const TEST_EMAIL = TEST_EMAILS[0] as string;
const TEST_PASSWORD = "1234";
const TEST_NAME = "Test User";
/** Only ever used to create the row; replaced immediately by the real test password. */
const THROWAWAY = "throwaway-password-please-replace";

function findUser(email: string): { id: string; email: string; name: string } | null {
  return db
    .query("SELECT id, email, name FROM user WHERE email = ? COLLATE NOCASE")
    .get(email) as { id: string; email: string; name: string } | null;
}

/** Delete an account and every row that belongs to it, in both planes. */
function removeUser(email: string): boolean {
  const user = findUser(email);
  if (!user) return false;
  tx(() => {
    // app data
    db.query(
      "DELETE FROM playlist_tracks WHERE playlist_id IN (SELECT id FROM playlists WHERE user_id = ?)",
    ).run(user.id);
    db.query("DELETE FROM playlists WHERE user_id = ?").run(user.id);
    db.query("DELETE FROM play_history WHERE user_id = ?").run(user.id);
    db.query("DELETE FROM user_track_plays WHERE user_id = ?").run(user.id);
    db.query("DELETE FROM player_states WHERE user_id = ?").run(user.id);
    db.query("DELETE FROM device_tokens WHERE user_id = ?").run(user.id);
    // better-auth's own rows
    db.query("DELETE FROM session WHERE userId = ?").run(user.id);
    db.query("DELETE FROM account WHERE userId = ?").run(user.id);
    db.query("DELETE FROM user WHERE id = ?").run(user.id);
  });
  return true;
}

function listUsers(): void {
  const rows = db
    .query(
      `SELECT u.email, u.name, u.isAnonymous,
              (SELECT COUNT(*) FROM playlists p WHERE p.user_id = u.id) AS playlists,
              (SELECT COUNT(*) FROM account a WHERE a.userId = u.id AND a.providerId = 'credential') AS hasPassword,
              (SELECT COUNT(*) FROM device_tokens d WHERE d.user_id = u.id) AS tokens
         FROM user u ORDER BY u.createdAt ASC`,
    )
    .all() as {
    email: string;
    name: string;
    isAnonymous: number;
    playlists: number;
    hasPassword: number;
    tokens: number;
  }[];
  if (rows.length === 0) {
    console.log("no accounts yet");
    return;
  }
  console.log(`${rows.length} account(s):`);
  for (const row of rows) {
    const kind = row.isAnonymous ? "guest" : row.hasPassword ? "password" : "social";
    console.log(
      `  ${row.email}  [${kind}]${row.playlists ? ` ${row.playlists} playlist(s)` : ""}${
        row.tokens ? ` ${row.tokens} token(s)` : ""
      }`,
    );
  }
}

/**
 * Delete anonymous accounts that own nothing.
 *
 * Every browser that opens the app mints one of these, so they accumulate during testing.
 * Accounts that own a playlist, play counts or a device token are kept — deleting one of
 * those would lose real data.
 */
function purgeGuests(): void {
  const guests = db.query("SELECT id, email FROM user WHERE isAnonymous = 1").all() as {
    id: string;
    email: string;
  }[];
  let removed = 0;
  let kept = 0;
  for (const guest of guests) {
    const owned = db
      .query(
        `SELECT (SELECT COUNT(*) FROM playlists WHERE user_id = ?) +
                (SELECT COUNT(*) FROM user_track_plays WHERE user_id = ?) +
                (SELECT COUNT(*) FROM device_tokens WHERE user_id = ?) AS n`,
      )
      .get(guest.id, guest.id, guest.id) as { n: number };
    if (owned.n > 0) {
      kept++;
      continue;
    }
    removeUser(guest.email);
    removed++;
  }
  console.log(`purged ${removed} empty guest account(s); kept ${kept} that own data`);
}

/** Seed one account: create it if needed, set the test password, make it usable. */
async function seedOne(email: string): Promise<{ playlists: number; seeded: number }> {
  let user = findUser(email);
  if (!user) {
    // Let better-auth create user + account rows itself, rather than hand-writing its schema.
    await auth.api
      .signUpEmail({ body: { email, password: THROWAWAY, name: TEST_NAME } })
      .catch((err: unknown) => {
        // an existing row is fine: the password is replaced below either way
        const message = err instanceof Error ? err.message : String(err);
        if (!/exist/i.test(message)) throw err;
      });
    user = findUser(email);
  }
  if (!user) throw new Error(`could not create ${email}`);

  const hash = await hashPassword(TEST_PASSWORD);
  const now = Date.now();
  const updated = db
    .query("UPDATE account SET password = ?, updatedAt = ? WHERE userId = ? AND providerId = 'credential'")
    .run(hash, now, user.id);
  if (updated.changes === 0) {
    throw new Error(
      `${email} has no password account row (is it a Google-only account?). Delete it first: bun run seed:test --remove ${email}`,
    );
  }
  // keep the account usable even if a flow ever checks verification
  db.query("UPDATE user SET name = ?, emailVerified = 1, isAnonymous = 0, updatedAt = ? WHERE id = ?").run(
    TEST_NAME,
    now,
    user.id,
  );
  // a fresh login must not be rejected for lacking a verified email
  db.query("DELETE FROM session WHERE userId = ?").run(user.id);

  // Give the account something to play with, so playlist/queue/shuffle flows are testable
  // straight away. Only on first seed, so re-running never duplicates it.
  const existing = listPlaylists(user.id);
  let seeded = 0;
  if (existing.length === 0) {
    const tracks = db.query("SELECT id FROM tracks ORDER BY id ASC LIMIT 5").all() as { id: number }[];
    if (tracks.length > 0) {
      createPlaylist(user.id, {
        name: "Seeded test playlist",
        description: "Created by seed:test — safe to delete",
        trackIds: tracks.map((t) => t.id),
      });
      seeded = tracks.length;
    }
  }
  return { playlists: existing.length || (seeded ? 1 : 0), seeded };
}

async function seed(): Promise<void> {
  await ensureAuthTables();

  // start.sh wipes the database, which also empties the (shared) tracks table. Scan the
  // music folder first so the demo playlist below has something to point at; the server's
  // own startup scan then just finds it already indexed.
  const indexed = (db.query("SELECT COUNT(*) AS n FROM tracks").get() as { n: number }).n;
  if (indexed === 0) {
    console.log("library is empty — scanning the music folder before seeding");
    await scanLibrary();
  }

  for (const email of TEST_EMAILS) {
    const result = await seedOne(email);
    console.log(`seeded ${email}`);
    console.log(`  password: ${TEST_PASSWORD}`);
    console.log(`  playlists: ${result.playlists}${result.seeded ? ` (with ${result.seeded} tracks)` : ""}`);
  }

  console.log('  sign in at http://localhost:8787 with "Sign in with email"');
  console.log("  remove with: bun run seed:test --remove <email>");
}

const args = process.argv.slice(2);

if (args.includes("--help") || args.includes("-h")) {
  console.log(`usage:
  bun run seed:test                     create/repair the test accounts (password ${TEST_PASSWORD})
                                        ${TEST_EMAILS.join("\n                                        ")}
  bun run seed:test --list              list accounts
  bun run seed:test --remove <email>    delete an account and its data
  bun run seed:test --purge-guests      delete anonymous guests that own nothing`);
  process.exit(0);
} else if (args.includes("--purge-guests")) {
  await ensureAuthTables();
  purgeGuests();
  process.exit(0);
} else if (args.includes("--list")) {
  await ensureAuthTables();
  listUsers();
  process.exit(0);
} else if (args.includes("--remove")) {
  const email = args[args.indexOf("--remove") + 1];
  if (!email) {
    console.error("--remove needs an email address");
    process.exit(1);
  }
  await ensureAuthTables();
  if (removeUser(email)) console.log(`removed ${email} and its data`);
  else {
    console.error(`no account with email ${email}`);
    process.exit(1);
  }
  process.exit(0);
} else {
  await seed();
  process.exit(0);
}
