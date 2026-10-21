#!/usr/bin/env bash
# One command to get a mousa you can test everything against.
#
#   bun run start          seed the demo account, then boot the server
#   bun run start --car    also boot the Android Automotive emulator and the car app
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
WITH_CAR=0
for arg in "$@"; do
  case "$arg" in
    --car|car) WITH_CAR=1 ;;
    -h|--help)
      sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'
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
  (a phone or the car reaches it on the LAN address)

  car app         bun run start --car   (emulator + car app as well)
  stop the server Ctrl-C
────────────────────────────────────────────────────────────────────

EOF

if [ "$WITH_CAR" = "1" ]; then
  # The car needs the server to exist before its app can load anything, so run the server
  # in the background and hand the terminal back once the emulator is up.
  LOG="${TMPDIR:-/tmp}/mousa-server.log"
  echo "== starting the server in the background (log: $LOG) =="
  nohup bun run "$ROOT/server/src/index.ts" > "$LOG" 2>&1 &
  SERVER_PID=$!

  for _ in $(seq 1 40); do
    curl -sf --max-time 2 "$BASE/api/health" > /dev/null 2>&1 && break
    sleep 0.5
  done
  if ! curl -sf --max-time 3 "$BASE/api/health" > /dev/null 2>&1; then
    echo "server did not come up; see $LOG" >&2
    exit 1
  fi
  echo "  server up (pid $SERVER_PID)"

  echo "== starting the Android Automotive emulator =="
  if ! "$ROOT/android/scripts/emulator.sh" start; then
    echo "emulator failed to start (see the output above)" >&2
    exit 1
  fi

  echo "== installing and launching the car app =="
  "$ROOT/android/scripts/emulator.sh" install || exit 1
  "$ROOT/android/scripts/emulator.sh" launch || exit 1

  cat <<EOF

────────────────────────────────────────────────────────────────────
  everything is up: server (pid $SERVER_PID), emulator, car app.

  the car app talks to http://10.0.2.2:$PORT (the emulator's view of
  this machine). For the car to see YOUR account rather than the
  shared bucket, paste a device token into its Settings screen —
  create one in the web UI under "Car access".

  stop the server:  kill $SERVER_PID
  stop the emulator: android/scripts/emulator.sh stop
────────────────────────────────────────────────────────────────────

EOF
  exit 0
fi

exec bun run "$ROOT/server/src/index.ts"
