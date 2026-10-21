#!/usr/bin/env bash
# Verify the account layer (@cloud-np/auth on better-auth, sign-up closed) and per-account
# data isolation.
#
# Spawns its own server on a spare port with a temporary data dir, like auth-smoke.sh and
# google-smoke.sh. Running it against a live instance leaves guest accounts and playlist
# fixtures behind in the real database on every run.
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PORT="${ACCOUNTS_TEST_PORT:-8797}"
DATA_DIR="$(mktemp -d -t mousa-acctest-XXXXXX)"
BASE="http://localhost:$PORT"
ORIGIN="$BASE"
DB="$DATA_DIR/mousa.db"
LOG="$DATA_DIR/server.log"
MUSIC_DIR="$DATA_DIR/music"
JAR_A="$DATA_DIR/a.jar"
JAR_B="$DATA_DIR/b.jar"
JAR_CAR="$DATA_DIR/car.jar"
SERVER_PID=""

pass=0; fail=0
check() { # name expected actual
  if [ "$2" = "$3" ]; then echo "  PASS  $1"; pass=$((pass+1));
  else echo "  FAIL  $1 (expected '$2', got '$3')"; fail=$((fail+1)); fi
}

cleanup() {
  [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null
  wait "$SERVER_PID" 2>/dev/null
  rm -rf "$DATA_DIR"
}
trap cleanup EXIT

# One real audio file in the temp library, so the ?token= stream assertion has something
# to range over.
mkdir -p "$MUSIC_DIR"
SOURCE_AUDIO=$(find "$HOME/Music/mousa" -maxdepth 1 \( -name '*.m4a' -o -name '*.mp3' \) 2>/dev/null | head -1)
if [ -n "$SOURCE_AUDIO" ]; then
  cp "$SOURCE_AUDIO" "$MUSIC_DIR/"
  HAVE_AUDIO=1
else
  HAVE_AUDIO=0
fi

echo "== starting an isolated server on :$PORT =="
# MOUSA_REQUIRE_LOGIN=0: this suite covers the guest flow (anonymous sessions, linking a guest
# into a real account). Sign-in required, the default, is covered by login.test.ts.
MOUSA_REQUIRE_LOGIN=0 MOUSA_PORT="$PORT" MOUSA_DATA_DIR="$DATA_DIR" MOUSA_MUSIC_DIR="$MUSIC_DIR" \
  bun run "$REPO/server/src/index.ts" > "$LOG" 2>&1 &
SERVER_PID=$!

# Generous: these suites may run while the server, the AAOS emulator and other tests are all
# up, and a starved Bun start can take far longer than a quiet machine's ~1s.
for _ in $(seq 1 120); do
  curl -s -o /dev/null --max-time 2 "$BASE/api/health" && break
  sleep 0.5
done
if ! curl -s --max-time 3 "$BASE/api/health" | grep -q '"ok":true'; then
  echo "server did not come up after 60s; log ($LOG):"; cat "$LOG"; exit 1
fi
echo "  up (audio fixture: $([ "$HAVE_AUDIO" = 1 ] && echo yes || echo no))"

echo "=== schema ==="
echo "tables: $(sqlite3 "$DB" "SELECT group_concat(name,' ') FROM sqlite_master WHERE type='table' ORDER BY name;")"
echo "user_version: $(sqlite3 "$DB" 'PRAGMA user_version;')"
echo "playlists.user_id: $(sqlite3 "$DB" "SELECT COUNT(*) FROM pragma_table_info('playlists') WHERE name='user_id';")"
check "playlists.user_id exists" "1" "$(sqlite3 "$DB" "SELECT COUNT(*) FROM pragma_table_info('playlists') WHERE name='user_id';")"
check "downloads.user_id exists" "1" "$(sqlite3 "$DB" "SELECT COUNT(*) FROM pragma_table_info('downloads') WHERE name='user_id';")"
check "better-auth created its tables" "4" \
  "$(sqlite3 "$DB" "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('user','session','account','verification');")"

echo "=== anonymous session A ==="
curl -s -c $JAR_A -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
  -X POST "$BASE/api/auth/sign-in/anonymous" -o $DATA_DIR/a.json -w "  http=%{http_code}\n"
ANON_A=$(python3 -c "
import json,sys
try:
    d=json.load(open('$DATA_DIR/a.json'))
    u=d.get('user') or {}
    print(f\"{u.get('id','')}|{u.get('isAnonymous')}\")
except Exception as e: print('|')
")
A_ID=${ANON_A%%|*}
A_ISANON=${ANON_A##*|}
echo "  A id=${A_ID:0:10}… isAnonymous=$A_ISANON"
[ -n "$A_ID" ] && check "A got a user id" "yes" "yes" || check "A got a user id" "yes" "no"
check "A marked anonymous" "True" "$A_ISANON"

echo "=== /api/me ==="
ME_A=$(curl -s -b $JAR_A "$BASE/api/me")
echo "  A: $(echo "$ME_A" | head -c 160)"
check "A signedIn=false (anonymous)" "False" "$(python3 -c "
import json;d=json.loads('''$ME_A''');print(d.get('signedIn'))")"
check "google disabled without creds" "False" "$(python3 -c "
import json;d=json.loads('''$ME_A''');print(d.get('googleEnabled'))")"
check "sign-up reported closed" "False" "$(python3 -c "
import json;d=json.loads('''$ME_A''');print(d.get('signUpEnabled'))")"

echo "=== A creates a playlist ==="
NEW=$(curl -s -b $JAR_A -H "Content-Type: application/json" \
  -d '{"name":"A private list"}' "$BASE/api/playlists")
A_PL=$(python3 -c "
import json;d=json.loads('''$NEW''');print(d.get('id'))")
echo "  created id=$A_PL owner=$(python3 -c "
import json;d=json.loads('''$NEW''');print((d.get('userId') or d.get('user_id') or '?'))" 2>/dev/null)"
check "A sees 1 playlist" "1" "$(curl -s -b $JAR_A "$BASE/api/playlists" | python3 -c "
import json,sys;print(len(json.load(sys.stdin)['playlists']))")"

echo "=== anonymous session B ==="
curl -s -c $JAR_B -H "Origin: $ORIGIN" -X POST "$BASE/api/auth/sign-in/anonymous" -o $DATA_DIR/b.json -w "  http=%{http_code}\n"
B_ID=$(python3 -c "
import json;d=json.load(open('$DATA_DIR/b.json'));print((d.get('user') or {}).get('id',''))")
echo "  B id=${B_ID:0:10}…"
[ "$A_ID" != "$B_ID" ] && echo "  PASS  A and B are different accounts" && pass=$((pass+1)) || { echo "  FAIL  A and B share an id"; fail=$((fail+1)); }

check "B sees 0 playlists" "0" "$(curl -s -b $JAR_B "$BASE/api/playlists" | python3 -c "
import json,sys;print(len(json.load(sys.stdin)['playlists']))")"
check "B cannot open A's playlist" "404" "$(curl -s -o /dev/null -w '%{http_code}' -b $JAR_B "$BASE/api/playlists/$A_PL")"
check "B cannot delete A's playlist" "404" "$(curl -s -o /dev/null -w '%{http_code}' -X DELETE -b $JAR_B "$BASE/api/playlists/$A_PL")"
check "A still opens its playlist" "200" "$(curl -s -o /dev/null -w '%{http_code}' -b $JAR_A "$BASE/api/playlists/$A_PL")"

echo "=== per-account player state ==="
curl -s -b $JAR_A -X PUT -H "Content-Type: application/json" -d '{"volume":0.25}' \
  "$BASE/api/player/volume" -o /dev/null
A_VOL=$(curl -s -b $JAR_A "$BASE/api/player" | python3 -c "
import json,sys;print(json.load(sys.stdin)['volume'])")
B_VOL=$(curl -s -b $JAR_B "$BASE/api/player" | python3 -c "
import json,sys;print(json.load(sys.stdin)['volume'])")
check "A volume is 0.25" "0.25" "$A_VOL"
check "B volume unaffected (0.8)" "0.8" "$B_VOL"

echo "=== no session at all (local fallback) ==="
check "anonymous curl still served" "200" "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/playlists")"

# The car cannot attach headers to an audio request or to EventSource, so a device token
# must also work as ?token=. Without this the car could browse but never play.
echo "=== device tokens (the car's credential) ==="
check "anonymous account may not mint a token" "403" \
  "$(curl -s -o /dev/null -w '%{http_code}' -b $JAR_A -H 'Content-Type: application/json' \
       -d '{"label":"nope"}' "$BASE/api/device-tokens")"

CAR_EMAIL="car-test-$(date +%s)-$$@example.com"
# sign-up is closed: the account comes from the operator's CLI, on the same database
check "sign-up is closed" "400" \
  "$(curl -s -o /dev/null -w '%{http_code}' -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
       -d "{\"email\":\"$CAR_EMAIL\",\"password\":\"carpassword123\",\"name\":\"Car Tester\"}" \
       -X POST "$BASE/api/auth/sign-up/email")"
MOUSA_DATA_DIR="$DATA_DIR" MOUSA_MUSIC_DIR="$MUSIC_DIR" bun "$REPO/server/scripts/seed-user.ts" "$CAR_EMAIL" carpassword123 Car Tester \
  | sed 's/^/  /'
curl -s -c $JAR_CAR -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
  -d "{\"email\":\"$CAR_EMAIL\",\"password\":\"carpassword123\"}" \
  -X POST "$BASE/api/auth/sign-in/email" -o $DATA_DIR/car.json -w "  sign-in http=%{http_code}\n"
echo "  signed in: $(python3 -c "
import json;print((json.load(open('$DATA_DIR/car.json')).get('user') or {}).get('email','?'))")"
check "the seeded account is real and signed in" "True" "$(curl -s -b $JAR_CAR "$BASE/api/me" | python3 -c "
import json,sys;print(json.load(sys.stdin).get('signedIn'))")"

TOKEN_RESP=$(curl -s -b $JAR_CAR -H "Content-Type: application/json" -d '{"label":"car"}' \
  "$BASE/api/device-tokens")
CAR_TOKEN=$(python3 -c "
import json;print(json.loads('''$TOKEN_RESP''').get('token',''))")
CAR_ID=$(python3 -c "
import json;t=json.loads('''$TOKEN_RESP''').get('tokens') or [{}];print(t[0].get('id',''))")
echo "  token minted: ${CAR_TOKEN:0:12}… handle=$CAR_ID"
[ -n "$CAR_TOKEN" ] && check "real account minted a token" "yes" "yes" || check "real account minted a token" "yes" "no"

check "header form authenticates" "200" \
  "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $CAR_TOKEN" "$BASE/api/playlists")"
check "?token= authenticates a data route" "200" \
  "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/playlists?token=$CAR_TOKEN")"
if [ "$HAVE_AUDIO" = 1 ]; then
  check "?token= works on the audio stream (range → 206)" "206" \
    "$(curl -s -o /dev/null -w '%{http_code}' -r 0-100 "$BASE/api/tracks/1/stream?token=$CAR_TOKEN")"
fi
check "car sees its own account, not the guest's" "0" \
  "$(curl -s "$BASE/api/playlists?token=$CAR_TOKEN" | python3 -c "
import json,sys;print(len(json.load(sys.stdin)['playlists']))")"
check "guest A still sees only its own 1 playlist" "1" \
  "$(curl -s -b $JAR_A "$BASE/api/playlists" | python3 -c "
import json,sys;print(len(json.load(sys.stdin)['playlists']))")"

echo "=== revoking the token ==="
check "revoke succeeds" "200" \
  "$(curl -s -o /dev/null -w '%{http_code}' -X DELETE -b $JAR_CAR "$BASE/api/device-tokens/$CAR_ID")"
check "revoked token via header is refused" "401" \
  "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $CAR_TOKEN" "$BASE/api/playlists")"
check "revoked token via ?token= is refused" "401" \
  "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/playlists?token=$CAR_TOKEN")"

echo
echo "RESULT: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
