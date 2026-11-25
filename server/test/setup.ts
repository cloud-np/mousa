/**
 * Preloaded before every test file (bunfig.toml [test] preload).
 *
 * Server modules open the database and create their folders at import time, from
 * MOUSA_DATA_DIR / MOUSA_MUSIC_DIR. Unset, those are ~/.local/share/mousa and
 * ~/Music/mousa — the real library — so point both at a fresh throwaway directory
 * before any test file gets to import anything, and remove it afterwards.
 */
import { afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "mousa-test-"));
process.env.MOUSA_DATA_DIR = join(root, "data");
process.env.MOUSA_MUSIC_DIR = join(root, "music");
// Sign-in is required by default, but the unit tests call the API without sessions: they
// run in the opt-out (guest) mode unless the caller chose otherwise. login.test.ts re-runs
// itself in a child process with the default to cover the sign-in gate.
process.env.MOUSA_REQUIRE_LOGIN ??= "0";
// Better Auth allows 3 sign-in attempts per 10s per client, and the suites sign in far more
// often than that from the one address. Off unless a test wants it: cloudauth.test.ts runs a
// child process with the limiter on to cover it.
process.env.MOUSA_AUTH_RATE_LIMIT ??= "0";
// the tests never ask MusicBrainz for artists' genres: they seed artist_genres themselves
process.env.MOUSA_GENRE_LOOKUP ??= "0";
// test files make their own scratch dirs inside MOUSA_DATA_DIR, so it has to exist up front
mkdirSync(process.env.MOUSA_DATA_DIR, { recursive: true });
mkdirSync(process.env.MOUSA_MUSIC_DIR, { recursive: true });

// a hook registered in a preload runs once, after every test file
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
