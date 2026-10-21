#!/usr/bin/env bash
# Verifies Google sign-in wiring and that it coexists with password login.
#
# Spins up its own server (separate port + temp data dir) with dummy Google credentials,
# so it never disturbs a running instance and needs no real OAuth client. What it proves:
# the authorize URL is built correctly, the redirect_uri follows the host the user actually
# reached (not a hardcoded localhost — that silently breaks sign-in from any other device),
# a forged Host header cannot redirect the callback elsewhere, and email + password keeps
# working with Google enabled alongside it (sign-up stays closed; the account is seeded).
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PORT="${GOOGLE_TEST_PORT:-8796}"
DATA_DIR="$(mktemp -d -t mousa-googletest-XXXXXX)"
BASE="http://localhost:$PORT"
LOG="$DATA_DIR/server.log"
SERVER_PID=""

pass=0; fail=0
ok(){ printf '  \033[32mPASS\033[0m %s\n' "$1"; pass=$((pass+1)); }
bad(){ printf '  \033[31mFAIL\033[0m %s\n' "$1"; fail=$((fail+1)); }
check(){ # label expected actual
  if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (expected '$2', got '$3')"; fi
}

cleanup() {
  [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null
  wait "$SERVER_PID" 2>/dev/null
  rm -rf "$DATA_DIR"
}
trap cleanup EXIT

# Pull the authorize URL better-auth returns. First arg is the URL to POST to, so a test
# can impersonate a different Host; the rest are extra curl args.
authorize_url() { # <target-url> [extra curl args...]
  local target="$1"; shift
  curl -s --max-time 8 -X POST -H "Content-Type: application/json" "$@" \
    -d '{"provider":"google"}' "$target" \
  | python3 -c "
import json,sys
try:
    print(json.load(sys.stdin).get('url') or '')
except Exception:
    print('')"
}

param() { # url key
  python3 -c "
import sys, urllib.parse as u
url = sys.argv[1]
if not url:
    print('(no url)'); raise SystemExit
print(u.parse_qs(u.urlparse(url).query).get(sys.argv[2], ['(none)'])[0])" "$1" "$2"
}

echo "== starting a Google-enabled server on :$PORT =="
# MOUSA_AUTH_RATE_LIMIT=0: the suite starts more sign-ins than the 3 per 10s Better Auth allows
# one client. Its own music folder: nothing here needs a library.
MUSIC="${MOUSA_MUSIC_DIR:-$DATA_DIR/music}"
MOUSA_PORT="$PORT" MOUSA_DATA_DIR="$DATA_DIR" MOUSA_MUSIC_DIR="$MUSIC" MOUSA_AUTH_RATE_LIMIT=0 \
  GOOGLE_CLIENT_ID="dummy-client-id.apps.googleusercontent.com" \
  GOOGLE_CLIENT_SECRET="dummy-secret" \
  bun run "$REPO/server/src/index.ts" > "$LOG" 2>&1 &
SERVER_PID=$!

# Generous: these suites may run while the server, the AAOS emulator and other tests are all
# up, and a starved Bun start can take far longer than a quiet machine's ~1s.
for _ in $(seq 1 120); do
  curl -s -o /dev/null --max-time 2 "$BASE/api/health" && break
  sleep 0.5
done
if ! curl -s --max-time 3 "$BASE/api/me" | grep -q '"googleEnabled":true'; then
  echo "server did not come up with Google enabled after 60s; log ($LOG):"; cat "$LOG"; exit 1
fi
echo "  up, googleEnabled=true"

echo "== the sign-in options reported to clients =="
check "googleEnabled true" "true" \
  "$(curl -s --max-time 6 "$BASE/api/me" | python3 -c "
import json,sys;print(str(json.load(sys.stdin)['googleEnabled']).lower())")"

echo "== authorize URL (reached via localhost) =="
URL_LOCAL=$(authorize_url "$BASE/api/auth/sign-in/social" -H "Origin: http://localhost:$PORT")
check "code flow" "code" "$(param "$URL_LOCAL" response_type)"
check "openid scope requested" "email profile openid" "$(param "$URL_LOCAL" scope)"
check "state issued" "yes" "$([ -n "$(param "$URL_LOCAL" state)" ] && [ "$(param "$URL_LOCAL" state)" != "(none)" ] && echo yes || echo no)"
check "client id is the configured one" "dummy-client-id.apps.googleusercontent.com" "$(param "$URL_LOCAL" client_id)"
check "redirect_uri follows the request host" \
  "http://localhost:$PORT/api/auth/callback/google" "$(param "$URL_LOCAL" redirect_uri)"

echo "== redirect_uri follows the host the user actually reached =="
# A hardcoded localhost here would send the callback to the *user's own* machine and break
# sign-in from a phone or car.
URL_ALT=$(authorize_url "http://127.0.0.1:$PORT/api/auth/sign-in/social" \
  -H "Origin: http://127.0.0.1:$PORT" -H "Host: 127.0.0.1:$PORT")
check "redirect_uri uses the reached host" \
  "http://127.0.0.1:$PORT/api/auth/callback/google" "$(param "$URL_ALT" redirect_uri)"

echo "== a forged Host header cannot steal the callback =="
URL_HOSTILE=$(authorize_url "$BASE/api/auth/sign-in/social" \
  -H "Origin: http://evil.example.com" -H "Host: evil.example.com")
HOSTILE_REDIRECT=$(param "$URL_HOSTILE" redirect_uri)
case "$HOSTILE_REDIRECT" in
  *evil.example.com*) bad "attacker host leaked into redirect_uri: $HOSTILE_REDIRECT" ;;
  "http://localhost:$PORT/api/auth/callback/google") ok "untrusted host falls back to the known origin" ;;
  *) ok "untrusted host did not reach redirect_uri (got: $HOSTILE_REDIRECT)" ;;
esac

echo "== password login still works alongside Google =="
EMAIL="both-$(date +%s)-$$@example.com"
check "sign-up is closed, Google or not" "400" \
  "$(curl -s -o /dev/null -w '%{http_code}' \
       -H "Origin: http://localhost:$PORT" -H "Content-Type: application/json" \
       -d "{\"email\":\"$EMAIL\",\"password\":\"password12345\",\"name\":\"Both Methods\"}" \
       -X POST "$BASE/api/auth/sign-up/email")"
check "the account comes from seed:user instead" "0" \
  "$(MOUSA_DATA_DIR="$DATA_DIR" MOUSA_MUSIC_DIR="$MUSIC" bun "$REPO/server/scripts/seed-user.ts" "$EMAIL" password12345 Both Methods >/dev/null 2>&1; echo $?)"
check "sign-in with email + password" "200" \
  "$(curl -s -o /dev/null -w '%{http_code}' -c "$DATA_DIR/cookies" \
       -H "Origin: http://localhost:$PORT" -H "Content-Type: application/json" \
       -d "{\"email\":\"$EMAIL\",\"password\":\"password12345\"}" \
       -X POST "$BASE/api/auth/sign-in/email")"
check "session is real after sign-in" "$EMAIL" \
  "$(curl -s -b "$DATA_DIR/cookies" "$BASE/api/me" | python3 -c "
import json,sys;d=json.load(sys.stdin);print((d.get('user') or {}).get('email') or '')")"
check "sign-out" "200" \
  "$(curl -s -o /dev/null -w '%{http_code}' -b "$DATA_DIR/cookies" -c "$DATA_DIR/cookies" \
       -H "Origin: http://localhost:$PORT" -X POST "$BASE/api/auth/sign-out")"
check "sign-in with the same password" "200" \
  "$(curl -s -o /dev/null -w '%{http_code}' -c "$DATA_DIR/cookies" \
       -H "Origin: http://localhost:$PORT" -H "Content-Type: application/json" \
       -d "{\"email\":\"$EMAIL\",\"password\":\"password12345\"}" \
       -X POST "$BASE/api/auth/sign-in/email")"
check "wrong password is rejected" "401" \
  "$(curl -s -o /dev/null -w '%{http_code}' -H "Origin: http://localhost:$PORT" \
       -H "Content-Type: application/json" \
       -d "{\"email\":\"$EMAIL\",\"password\":\"not-the-password\"}" \
       -X POST "$BASE/api/auth/sign-in/email")"
check "seed:user refuses a short password" "1" \
  "$(MOUSA_DATA_DIR="$DATA_DIR" MOUSA_MUSIC_DIR="$MUSIC" bun "$REPO/server/scripts/seed-user.ts" shorty@example.com short >/dev/null 2>&1; echo $?)"

echo "== the OAuth callback route is mounted =="
# With no state/code it must answer with a provider error, never "no route".
CB=$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 "$BASE/api/auth/callback/google")
if [ "$CB" = "404" ]; then bad "callback route missing (404)"; else ok "callback route present (http $CB)"; fi

# The return leg is the half that is easy to leave broken: the redirect goes out fine and
# nothing ever comes back signed in. Drive it with a real state cookie and a fake code.
state_from() { python3 -c "
import json,sys,urllib.parse as u
d=json.load(open(sys.argv[1])); url=d.get('url','')
print(u.parse_qs(u.urlparse(url).query).get('state',[''])[0])" "$1"; }

callback_error() { # <callback-url> <cookie-jar>
  curl -s -o /dev/null -w '%{redirect_url}' --max-time 10 -b "$2" "$1" \
  | sed -n 's/.*[?&]error=\([a-z_]*\).*/\1/p'
}

start_social() { # <jar> <json-out>  -> prints the state
  curl -s -c "$1" -X POST -H "Content-Type: application/json" -H "Origin: http://localhost:$PORT" \
    -d "{\"provider\":\"google\",\"callbackURL\":\"http://localhost:$PORT\",\"errorCallbackURL\":\"http://localhost:$PORT/\"}" \
    "$BASE/api/auth/sign-in/social" -o "$2" >/dev/null
  state_from "$2"
}

echo "== the return leg (state cookie -> callback) =="
STATE_A=$(start_social "$DATA_DIR/oauth1.jar" "$DATA_DIR/social1.json")
if [ -n "$STATE_A" ]; then ok "flow issued a state"; else bad "no state issued"; fi

check "a forged state is refused" "state_mismatch" \
  "$(callback_error "$BASE/api/auth/callback/google?state=forged-state&code=bogus" "$DATA_DIR/oauth1.jar")"
# Getting past the state check and on to exchanging the code is the proof the return leg is
# wired; Google then rejects the fake code, which is as far as a dummy client can go.
check "its own state is accepted, then the fake code is rejected" "invalid_code" \
  "$(callback_error "$BASE/api/auth/callback/google?state=$STATE_A&code=bogus-code" "$DATA_DIR/oauth1.jar")"

STATE_B=$(start_social "$DATA_DIR/oauth2.jar" "$DATA_DIR/social2.json")
check "a cancelled sign-in comes back to the app, not a JSON error page" "access_denied" \
  "$(callback_error "$BASE/api/auth/callback/google?state=$STATE_B&error=access_denied" "$DATA_DIR/oauth2.jar")"

echo
echo "RESULT: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
