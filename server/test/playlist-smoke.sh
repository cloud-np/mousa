#!/usr/bin/env bash
# Playlist editing: rename, remove a track, and drag-to-reorder.
#
# These three endpoints back the web UI's rename / remove / drag-and-drop actions and
# had no coverage; a broken one is hit immediately by a user, so test them directly.
#
# Signs in first when the server requires it (the default) — see smoke-auth.sh.
set -uo pipefail
BASE="${BASE:-http://localhost:8787}"
. "$(dirname "${BASH_SOURCE[0]}")/smoke-auth.sh"
pass=0; fail=0
ok(){ printf '  \033[32mPASS\033[0m %s\n' "$1"; pass=$((pass+1)); }
bad(){ printf '  \033[31mFAIL\033[0m %s\n' "$1"; fail=$((fail+1)); }
j(){ curl -s --max-time 20 "$@"; }

# three real track ids from the library
IDS=$(j "$BASE/api/tracks" | python3 -c "
import json,sys
t=json.load(sys.stdin)['tracks']
print(','.join(str(x['id']) for x in t[:3]))")
COUNT=$(echo "$IDS" | tr ',' '\n' | grep -c . || true)
if [ "$COUNT" -lt 3 ]; then
  echo "need at least 3 tracks in the library for this test (found $COUNT)"; exit 1
fi
A=$(echo "$IDS" | cut -d, -f1); B=$(echo "$IDS" | cut -d, -f2); C=$(echo "$IDS" | cut -d, -f3)
echo "using tracks $A, $B, $C"
echo

echo "== setup =="
PL=$(j -X POST "$BASE/api/playlists" -H 'Content-Type: application/json' -d "{\"name\":\"Edit test\",\"trackIds\":[$A,$B,$C]}")
PLID=$(echo "$PL" | python3 -c "import json,sys; print(json.load(sys.stdin)['id'])" 2>/dev/null || echo 0)
[ "$PLID" -gt 0 ] && ok "created a 3-track playlist (id=$PLID)" || { bad "setup: $PL"; exit 1; }

order(){ j "$BASE/api/playlists/$PLID" | python3 -c "
import json,sys
d=json.load(sys.stdin)
print(','.join(str(t['id']) for t in d['tracks']))"; }

[ "$(order)" = "$A,$B,$C" ] && ok "initial order preserved ($(order))" || bad "initial order was $(order), expected $A,$B,$C"

echo
echo "== rename (PATCH /api/playlists/{id}) =="
RN=$(j -X PATCH "$BASE/api/playlists/$PLID" -H 'Content-Type: application/json' -d '{"name":"Renamed list"}')
echo "$RN" | grep -q '"name":"Renamed list"' && ok "rename returned the new name" || bad "rename: $RN"
GOT=$(j "$BASE/api/playlists/$PLID" | python3 -c "import json,sys; print(json.load(sys.stdin)['playlist']['name'])" 2>/dev/null || echo "?")
[ "$GOT" = "Renamed list" ] && ok "rename persisted" || bad "name is '$GOT' after rename"

echo
echo "== reorder (PUT /api/playlists/{id}/order) =="
RO=$(j -X PUT "$BASE/api/playlists/$PLID/order" -H 'Content-Type: application/json' -d "{\"trackIds\":[$C,$A,$B]}")
echo "$RO" | grep -q '"ok":true' && ok "reorder accepted" || bad "reorder: $RO"
[ "$(order)" = "$C,$A,$B" ] && ok "new order persisted ($(order))" || bad "order is $(order), expected $C,$A,$B"

# dragging one item to the end is the common case
j -X PUT "$BASE/api/playlists/$PLID/order" -H 'Content-Type: application/json' -d "{\"trackIds\":[$A,$B,$C]}" > /dev/null
[ "$(order)" = "$A,$B,$C" ] && ok "order can be set back ($(order))" || bad "second reorder gave $(order)"

echo
echo "== remove a track (DELETE /api/playlists/{id}/tracks/{trackId}) =="
RM=$(j -X DELETE "$BASE/api/playlists/$PLID/tracks/$B")
echo "$RM" | grep -q '"deleted":true' && ok "remove accepted" || bad "remove: $RM"
[ "$(order)" = "$A,$C" ] && ok "removed track is gone, order kept ($(order))" || bad "after remove: $(order)"

MISSING=$(curl -s -o /dev/null -w '%{http_code}' -X DELETE "$BASE/api/playlists/$PLID/tracks/$B")
[ "$MISSING" = "404" ] && ok "removing a track that is not in the playlist -> 404" || bad "expected 404, got $MISSING"

echo
echo "== re-adding the removed track appends it =="
j -X POST "$BASE/api/playlists/$PLID/tracks" -H 'Content-Type: application/json' -d "{\"trackIds\":[$B]}" > /dev/null
[ "$(order)" = "$A,$C,$B" ] && ok "re-added track appended ($(order))" || bad "after re-add: $(order)"

echo
echo "== position semantics =="
# an empty insert must be a no-op, not shift anything
j -X PUT "$BASE/api/playlists/$PLID/order" -H 'Content-Type: application/json' -d "{\"trackIds\":[$A,$B,$C]}" > /dev/null
j -X POST "$BASE/api/playlists/$PLID/tracks" -H 'Content-Type: application/json' -d '{"trackIds":[],"position":0}' > /dev/null
[ "$(order)" = "$A,$B,$C" ] && ok "empty insert did not disturb the order" || bad "order is $(order)"

# inserting at a position must shift the entries after it (a track can only appear once
# per playlist, so reuse one that was removed)
j -X DELETE "$BASE/api/playlists/$PLID/tracks/$B" > /dev/null      # A,C
j -X POST "$BASE/api/playlists/$PLID/tracks" -H 'Content-Type: application/json' -d "{\"trackIds\":[$B],\"position\":0}" > /dev/null
[ "$(order)" = "$B,$A,$C" ] && ok "positional insert prepended correctly ($(order))" || bad "after positional insert: $(order)"

j -X DELETE "$BASE/api/playlists/$PLID/tracks/$B" > /dev/null      # A,C
j -X POST "$BASE/api/playlists/$PLID/tracks" -H 'Content-Type: application/json' -d "{\"trackIds\":[$B],\"position\":1}" > /dev/null
[ "$(order)" = "$A,$B,$C" ] && ok "positional insert in the middle worked ($(order))" || bad "after middle insert: $(order)"

echo
echo "== cleanup =="
j -X DELETE "$BASE/api/playlists/$PLID" > /dev/null
GONE=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/playlists/$PLID")
[ "$GONE" = "404" ] && ok "playlist deleted" || bad "playlist still present (HTTP $GONE)"

echo
echo "== playlist editing: $pass passed, $fail failed =="
[ "$fail" -eq 0 ]
