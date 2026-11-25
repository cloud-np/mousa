/**
 * Create (or reset) a dummy account for exercising sign-in and per-account flows.
 *
 *   bun run seed:test                       # create/repair the test account
 *   bun run seed:test --list                # show every account
 *   bun run seed:test --remove <email|username>  # delete an account and everything it owns
 *
 * It operates on the database the server is configured to use (MOUSA_DATA_DIR), so run it
 * with the same environment as the server.
 *
 * Sign-up is closed, so the accounts are created server-side (Better Auth's admin createUser,
 * auth.ts createPasswordAccount). They are dev accounts: the allowlist lets them exist only
 * outside production (MOUSA_PRODUCTION / NODE_ENV=production), where this script refuses.
 *
 * The password is deliberately short. Better Auth's 8-character rule applies only when a
 * password is *set* through its endpoints (sign-up, change-password) — signing in just
 * verifies — so writing the hash with its own hasher gives a working login without lowering
 * the policy for real accounts. Re-running resets the test accounts' password (only theirs).
 */
import { db, tx } from "../src/db.ts";
import { auth, createPasswordAccount, ensureAuthTables, TEST_ACCOUNT_EMAILS } from "../src/auth.ts";
import { PRODUCTION, isPlaceholderEmail } from "../src/config.ts";
import { scanLibrary } from "../src/library.ts";
import { createPlaylist, listPlaylists } from "../src/playlists.ts";
import { removeThemeData } from "../src/themes.ts";

/**
 * Both spellings are seeded deliberately.
 *
 * The app is "mousa" but this account was requested as "mouza", and typing the app's own
 * spelling by reflex fails with a bare "Invalid email or password" — a silent dead end that
 * reads as a broken login. Seeding both means either spelling works.
 */
const TEST_EMAILS = TEST_ACCOUNT_EMAILS;
/** The primary spelling, used in the help text. */
const TEST_EMAIL = TEST_EMAILS[0] as string;
const TEST_PASSWORD = "1234";
const TEST_NAME = "Test User";

function findUser(identifier: string): { id: string; email: string; name: string } | null {
  const row = identifier.includes("@")
    ? db.query("SELECT id, email, name FROM user WHERE email = ? COLLATE NOCASE").get(identifier)
    : db.query("SELECT id, email, name FROM user WHERE username = ? COLLATE NOCASE").get(identifier.trim().toLowerCase());
  return (row as { id: string; email: string; name: string } | null) ?? null;
}

/** Delete an account and every row that belongs to it, in both planes. */
function removeUser(identifier: string): boolean {
  const user = findUser(identifier);
  if (!user) return false;
  tx(() => {
    // app data
    db.query(
      "DELETE FROM playlist_tracks WHERE playlist_id IN (SELECT id FROM playlists WHERE user_id = ?)",
    ).run(user.id);
    db.query("DELETE FROM playlists WHERE user_id = ?").run(user.id);
    db.query("DELETE FROM play_history WHERE user_id = ?").run(user.id);
    db.query("DELETE FROM user_track_plays WHERE user_id = ?").run(user.id);
    // its library: a song only it had becomes everyone's again (library.ts inLibraryOf)
    db.query("DELETE FROM library_tracks WHERE user_id = ?").run(user.id);
    db.query("DELETE FROM download_requesters WHERE user_id = ?").run(user.id);
    db.query("DELETE FROM player_states WHERE user_id = ?").run(user.id);
    db.query("DELETE FROM device_tokens WHERE user_id = ?").run(user.id);
    // whole-playlist imports (their tracks cascade, but say so rather than rely on it)
    db.query("DELETE FROM import_job_tracks WHERE job_id IN (SELECT id FROM import_jobs WHERE user_id = ?)").run(user.id);
    db.query("DELETE FROM import_jobs WHERE user_id = ?").run(user.id);
    // Connect Spotify: the stored tokens and any sign-in still in flight
    db.query("DELETE FROM spotify_links WHERE user_id = ?").run(user.id);
    db.query("DELETE FROM spotify_auth_states WHERE user_id = ?").run(user.id);
    // the Theme page: the theme, and the background images with their files
    removeThemeData(user.id);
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
      `SELECT u.email, u.username, u.name, u.isAnonymous,
              (SELECT COUNT(*) FROM playlists p WHERE p.user_id = u.id) AS playlists,
              (SELECT COUNT(*) FROM account a WHERE a.userId = u.id AND a.providerId = 'credential') AS hasPassword,
              (SELECT COUNT(*) FROM device_tokens d WHERE d.user_id = u.id) AS tokens
         FROM user u ORDER BY u.createdAt ASC`,
    )
    .all() as {
    email: string;
    username: string | null;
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
    // a username account is stored under a stand-in address nobody would recognise
    const label = row.username ?? row.email;
    console.log(
      `  ${label}${row.username && !isPlaceholderEmail(row.email) ? ` <${row.email}>` : ""}  [${kind}]${
        row.playlists ? ` ${row.playlists} playlist(s)` : ""
      }${row.tokens ? ` ${row.tokens} token(s)` : ""}`,
    );
  }
}

/**
 * Delete anonymous accounts that own nothing.
 *
 * Every browser that opens the app mints one of these, so they accumulate during testing.
 * Accounts that own a playlist, play counts, a device token, an import job or a Spotify link
 * are kept — deleting one of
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
                (SELECT COUNT(*) FROM device_tokens WHERE user_id = ?) +
                (SELECT COUNT(*) FROM import_jobs WHERE user_id = ?) +
                (SELECT COUNT(*) FROM spotify_links WHERE user_id = ?) +
                (SELECT COUNT(*) FROM theme_backgrounds WHERE user_id = ?) AS n`,
      )
      .get(guest.id, guest.id, guest.id, guest.id, guest.id, guest.id) as { n: number };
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
    // Let Better Auth create the user + account rows itself, rather than hand-writing its
    // schema. Not as the operator: the allowlist's own rule (dev test accounts, outside
    // production) is what lets these exist.
    await createPasswordAccount({ email, password: TEST_PASSWORD, name: TEST_NAME });
    user = findUser(email);
  }
  if (!user) throw new Error(`could not create ${email}`);

  // reset (or repair) the password with Better Auth's own hasher
  const hash = await (await auth.$context).password.hash(TEST_PASSWORD);
  const now = new Date().toISOString();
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
  if (PRODUCTION) {
    console.error(
      "refusing: this is a production server (MOUSA_PRODUCTION=1 or NODE_ENV=production), where the dev test " +
        "accounts are not allowed. Add real members with: bun run seed:user <email|username> <password> [name]",
    );
    process.exit(1);
  }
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

  console.log('  sign in at http://localhost:8787 with the email or username');
  console.log("  remove with: bun run seed:test --remove <email|username>");
}

const args = process.argv.slice(2);

if (args.includes("--help") || args.includes("-h")) {
  console.log(`usage:
  bun run seed:test                     create/repair the test accounts (password ${TEST_PASSWORD})
                                        ${TEST_EMAILS.join("\n                                        ")}
  bun run seed:test --list              list accounts
  bun run seed:test --remove <email|username>  delete an account and its data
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
  const identifier = args[args.indexOf("--remove") + 1];
  if (!identifier) {
    console.error("--remove needs an email address or a username");
    process.exit(1);
  }
  await ensureAuthTables();
  if (removeUser(identifier)) console.log(`removed ${identifier} and its data`);
  else {
    console.error(`no account with email or username ${identifier}`);
    process.exit(1);
  }
  process.exit(0);
} else {
  await seed();
  process.exit(0);
}
