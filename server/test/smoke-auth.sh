# Sourced (not run) by the smoke scripts that test a server already running at $BASE:
# smoke.sh, playlist-smoke.sh, import-smoke.sh.
#
# Sign-in is required by default, so this signs in once and makes every later `curl` in the
# script carry the credential:
#
#   DEVICE_TOKEN=mousa_…           use a device token (Authorization: Bearer …), no sign-in
#   SMOKE_EMAIL / SMOKE_PASSWORD   the account to sign in as; default test@mousa.local / 1234,
#                                  which `bun run seed:test` creates
#
# Against a server started with MOUSA_REQUIRE_LOGIN=0 (guests allowed) it does nothing.
# Needs BASE set, and python3 (the scripts use it already).

SMOKE_EMAIL="${SMOKE_EMAIL:-${E2E_EMAIL:-test@mousa.local}}"
SMOKE_PASSWORD="${SMOKE_PASSWORD:-${E2E_PASSWORD:-1234}}"
SMOKE_AUTH=()

if [ -n "${DEVICE_TOKEN:-}" ]; then
  SMOKE_AUTH=(-H "Authorization: Bearer $DEVICE_TOKEN")
  echo "(authenticating with DEVICE_TOKEN)"
elif command curl -s --max-time 5 "$BASE/api/me" | grep -q '"requireLogin":true'; then
  SMOKE_JAR="$(mktemp -t mousa-smoke-XXXXXX)"
  trap 'rm -f "$SMOKE_JAR"' EXIT
  SMOKE_BODY=$(SMOKE_EMAIL="$SMOKE_EMAIL" SMOKE_PASSWORD="$SMOKE_PASSWORD" python3 -c '
import json, os
print(json.dumps({"email": os.environ["SMOKE_EMAIL"], "password": os.environ["SMOKE_PASSWORD"]}))')
  SMOKE_CODE=$(command curl -s -o /dev/null -w '%{http_code}' --max-time 10 -c "$SMOKE_JAR" \
    -H "Origin: $BASE" -H 'Content-Type: application/json' -d "$SMOKE_BODY" "$BASE/api/auth/sign-in/email")
  unset SMOKE_BODY
  if [ "$SMOKE_CODE" != "200" ]; then
    echo "this server requires sign-in, and $SMOKE_EMAIL could not sign in (HTTP $SMOKE_CODE)."
    echo "  create the test account:  bun run seed:test   (same MOUSA_DATA_DIR as the server)"
    echo "  or set SMOKE_EMAIL / SMOKE_PASSWORD, or DEVICE_TOKEN"
    exit 2
  fi
  SMOKE_AUTH=(-b "$SMOKE_JAR")
  echo "(signed in as $SMOKE_EMAIL)"
fi

# every curl from here on carries the credential (a function also reaches $(…) and pipes,
# but not `timeout curl …`, which runs the binary: pass "${SMOKE_AUTH[@]}" there yourself)
curl() { command curl ${SMOKE_AUTH[@]+"${SMOKE_AUTH[@]}"} "$@"; }
