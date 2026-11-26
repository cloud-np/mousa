#!/usr/bin/env bash
# One command to get a mousa you can test everything against.
#
#   bun run start          seed the demo account, then boot the server
#
# Local dev only: this deletes and recreates the database on every start, so schema changes
# take effect without hand-written migrations. Production will use real migrations instead —
# do not copy this reset anywhere else.
#
# The seed is idempotent: it repairs the demo account and only adds its playlist the first
# time, so running this repeatedly always leaves a usable, non-duplicated state.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 1

PORT="${MOUSA_PORT:-8787}"
BASE="http://localhost:$PORT"
for arg in "$@"; do
  case "$arg" in
    -h|--help)
      sed -n '2,5p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) echo "unknown option: $arg (try --help)" >&2; exit 2 ;;
  esac
done

# Starting a second server just fails to bind and buries the reason under Bun's error, so
# say it plainly instead.
if curl -sf --max-time 2 "$BASE/api/health" > /dev/null 2>&1; then
  echo "mousa is ALREADY running on $BASE — nothing to start."
  echo "  stop it first, or use it as-is."
  exit 1
fi

# Fresh database every run. The server would happily reuse an existing one, but schema
# changes between commits are only safe to apply on a clean slate until real migrations land.
DATA_DIR="${MOUSA_DATA_DIR:-$HOME/.local/share/mousa}"
DB="$DATA_DIR/mousa.db"
if [ -e "$DB" ] || [ -e "$DB-wal" ] || [ -e "$DB-shm" ]; then
  echo "== resetting local dev database: $DB =="
  rm -f "$DB" "$DB-wal" "$DB-shm"
fi

echo "== seeding the demo account =="
if ! bun run "$ROOT/server/scripts/seed-test-user.ts"; then
  echo "seeding failed — not starting the server" >&2
  exit 1
fi

# Nothing but our own throwaway browser sessions owns nothing, so clearing them keeps the
# account list readable while testing.
bun run "$ROOT/server/scripts/seed-test-user.ts" --purge-guests > /dev/null 2>&1

cat <<EOF

────────────────────────────────────────────────────────────────────
  test account    test@mouza.local   /   1234      <-- note the Z
                  test@mousa.local   /   1234      <-- same password, also works
                  (the app is "mousa" but the account was requested as
                  "mouza"; both are seeded so either spelling logs in)

                  the app opens on its sign-in page (sign-in is
                  required): sign in there. Sign-up is closed, so
                  there is no "Create account": accounts come from
                  the owner (the lines below)

  guest mode      MOUSA_REQUIRE_LOGIN=0 bun run start
  more accounts   MOUSA_SEED_USERS in .env, or bun run seed:user

  web app         $BASE

  the server prints the rest of this machine's addresses on boot
  (a phone reaches it on the LAN address)

  stop the server Ctrl-C
────────────────────────────────────────────────────────────────────

EOF

exec bun run "$ROOT/server/src/index.ts"
