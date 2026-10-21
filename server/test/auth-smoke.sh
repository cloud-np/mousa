#!/usr/bin/env bash
# Verifies the optional MOUSA_TOKEN access control.
#
# Spins up its own token-protected server (separate port + data dir) so it never
# disturbs a running instance, then asserts what must be protected and what must stay
# reachable. An untested auth check is worse than no auth check.
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PORT="${AUTH_TEST_PORT:-8799}"
TOKEN="test-token-$(date +%s)"
DATA_DIR="$(mktemp -d -t mousa-authtest-XXXXXX)"
BASE="http://localhost:$PORT"
LOG="$DATA_DIR/server.log"
SERVER_PID=""

pass=0; fail=0
ok(){ printf '  \033[32mPASS\033[0m %s\n' "$1"; pass=$((pass+1)); }
bad(){ printf '  \033[31mFAIL\033[0m %s\n' "$1"; fail=$((fail+1)); }

cleanup() {
  [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null
  wait "$SERVER_PID" 2>/dev/null
  rm -rf "$DATA_DIR"
}
trap cleanup EXIT

echo "== starting a token-protected server on :$PORT =="
# MOUSA_REQUIRE_LOGIN=0: this suite is about the token gate on its own, where the token
# alone reaches the shared guest bucket. With sign-in required (the default) the token alone
# is refused as well — server/test/login.test.ts covers that.
MOUSA_REQUIRE_LOGIN=0 MOUSA_TOKEN="$TOKEN" MOUSA_PORT="$PORT" MOUSA_DATA_DIR="$DATA_DIR" \
  bun run "$REPO/server/src/index.ts" > "$LOG" 2>&1 &
SERVER_PID=$!

# Generous: these suites may run while the server, the AAOS emulator and other tests are all
# up, and a starved Bun start can take far longer than a quiet machine's ~1s.
for _ in $(seq 1 120); do
  curl -s -o /dev/null --max-time 2 "$BASE/api/health" && break
  sleep 0.5
done
if ! curl -s --max-time 3 "$BASE/api/health" | grep -q '"authRequired":true'; then
  echo "server did not come up with auth enabled after 60s; log ($LOG):"; cat "$LOG"; exit 1
fi
echo "  up, authRequired=true"
echo

status(){ curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$@"; }

echo "== what must stay open =="
[ "$(status "$BASE/api/health")" = "200" ] && ok "GET /api/health is open (clients probe config before auth)" \
  || bad "health should be reachable without a token"
[ "$(status "$BASE/")" = "200" ] && ok "GET / serves the app shell" || bad "/ should load"
[ "$(status "$BASE/app.js")" = "200" ] && ok "GET /app.js serves the client bundle" || bad "/app.js should load"
[ "$(status "$BASE/styles.css")" = "200" ] && ok "GET /styles.css serves the stylesheet" || bad "/styles.css should load"

echo
echo "== what must be protected =="
[ "$(status "$BASE/api/tracks")" = "401" ] && ok "GET /api/tracks without a token -> 401" || bad "library reachable without a token!"
[ "$(status "$BASE/api/player")" = "401" ] && ok "GET /api/player without a token -> 401" || bad "player state reachable without a token!"
[ "$(status -X PUT "$BASE/api/player/pause")" = "401" ] && ok "PUT /api/player/pause without a token -> 401" || bad "transport controllable without a token!"
[ "$(status -X POST "$BASE/api/downloads" -H 'Content-Type: application/json' -d '{"query":"x"}')" = "401" ] \
  && ok "POST /api/downloads without a token -> 401" || bad "downloads triggerable without a token!"
[ "$(status "$BASE/api/tracks/1/stream")" = "401" ] && ok "GET audio stream without a token -> 401" || bad "audio served without a token!"
[ "$(status "$BASE/api/player/events")" = "401" ] && ok "GET /api/player/events without a token -> 401" || bad "SSE stream open without a token!"

echo
echo "== the token must actually be checked, not just present =="
[ "$(status -H "Authorization: Bearer wrong-token" "$BASE/api/tracks")" = "401" ] \
  && ok "a wrong bearer token -> 401" || bad "wrong token accepted!"
[ "$(status "$BASE/api/tracks?token=wrong-token")" = "401" ] \
  && ok "a wrong ?token= -> 401" || bad "wrong query token accepted!"
[ "$(status -H "Authorization: Bearer $TOKEN" "$BASE/api/tracks")" = "200" ] \
  && ok "the correct bearer token -> 200" || bad "correct bearer token rejected!"
[ "$(status -H "Authorization: Basic $TOKEN" "$BASE/api/tracks")" = "401" ] \
  && ok "a non-Bearer Authorization scheme -> 401" || bad "Basic scheme accepted!"

echo
echo "== the correct token must work everywhere a client needs it =="
BODY=$(curl -s --max-time 5 -H "Authorization: Bearer $TOKEN" "$BASE/api/tracks")
echo "$BODY" | grep -q '"tracks"' && ok "authenticated library read returns tracks" || bad "no tracks: ${BODY:0:120}"
N=$(echo "$BODY" | python3 -c "import json,sys; print(len(json.load(sys.stdin)['tracks']))" 2>/dev/null || echo 0)
ok "authenticated library returned $N track(s) from ~/Music/mousa"

QRY=$(curl -s --max-time 5 "$BASE/api/tracks?token=$TOKEN")
echo "$QRY" | grep -q '"tracks"' && ok "?token= query form works (needed by the media element)" || bad "query token rejected"

RANGE=$(curl -s -D - -o /dev/null --max-time 5 -r 0-99 "$BASE/api/tracks/1/stream?token=$TOKEN" | head -1)
echo "$RANGE" | grep -qi '206' && ok "audio range request with ?token= -> 206" || bad "range request failed: $RANGE"

SSE=$(timeout 4 curl -sN --max-time 4 "$BASE/api/player/events?token=$TOKEN" 2>/dev/null | head -c 400)
echo "$SSE" | grep -q 'event: state' && ok "SSE player stream works with ?token=" || bad "SSE blocked with a valid token"

echo
echo "== auth-smoke: $pass passed, $fail failed =="
[ "$fail" -eq 0 ]
