#!/usr/bin/env bash
# End-to-end test of the Spotify import path (CSV paste -> match -> download -> playlist).
# Slower than smoke.sh because it really downloads audio.
set -uo pipefail
BASE="${BASE:-http://localhost:8787}"
pass=0; fail=0
ok(){ printf '  \033[32mPASS\033[0m %s\n' "$1"; pass=$((pass+1)); }
bad(){ printf '  \033[31mFAIL\033[0m %s\n' "$1"; fail=$((fail+1)); }

echo "== import: pasted CSV =="
BODY=$(python3 - <<'PY'
import json
csv = "Track Name,Artist Name(s),Album Name,Duration (ms)\n"
csv += "Instant Crush,Daft Punk,Random Access Memories,338000\n"
csv += "Blinding Lights,The Weeknd,After Hours,202000\n"
print(json.dumps({"text": csv, "name": "Import smoke test"}))
PY
)
RESP=$(curl -s --max-time 300 -X POST "$BASE/api/import/spotify" -H 'Content-Type: application/json' -d "$BODY")
echo "$RESP" | python3 -c "
import json,sys
d=json.load(sys.stdin)
print(f\"  playlist={d.get('playlist',{}).get('name')} id={d.get('playlist',{}).get('id')}\")
print(f\"  matched={d.get('matched')} enqueued={d.get('enqueued')} alreadyInLibrary={d.get('alreadyInLibrary')}\")
" 2>/dev/null || echo "  raw: ${RESP:0:200}"

PLID=$(echo "$RESP" | python3 -c "import json,sys; print(json.load(sys.stdin)['playlist']['id'])" 2>/dev/null || echo 0)
ENQ=$(echo "$RESP" | python3 -c "import json,sys; print(json.load(sys.stdin)['enqueued'])" 2>/dev/null || echo -1)
[ "$PLID" -gt 0 ] && ok "playlist created (id=$PLID)" || bad "playlist not created"
echo "$RESP" | grep -q '"matched":' && ok "import reported match counts" || bad "no match counts"

echo "== waiting for downloads to finish =="
for i in $(seq 1 60); do
  ACTIVE=$(curl -s "$BASE/api/downloads" | python3 -c "import json,sys; print(json.load(sys.stdin)['active'])" 2>/dev/null || echo 99)
  [ "$ACTIVE" = "0" ] && break
  printf '  … %s still downloading\n' "$ACTIVE"
  sleep 5
done
[ "$ACTIVE" = "0" ] && ok "all downloads settled" || bad "downloads still running after 5 min"

DONE=$(curl -s "$BASE/api/downloads" | python3 -c "
import json,sys
jobs=json.load(sys.stdin)['jobs']
print(sum(1 for j in jobs if j['status']=='done'))
")
ERRORS=$(curl -s "$BASE/api/downloads" | python3 -c "
import json,sys
jobs=json.load(sys.stdin)['jobs']
for j in jobs:
    if j['status']=='error': print(j['title'], '->', j['error'])
")
[ "$DONE" -ge 2 ] && ok "at least 2 tracks downloaded (done=$DONE)" || bad "too few downloads done=$DONE"
[ -z "$ERRORS" ] && ok "no download errors" || bad "download errors: $ERRORS"

echo "== the imported playlist is populated =="
DETAIL=$(curl -s "$BASE/api/playlists/$PLID")
COUNT=$(echo "$DETAIL" | python3 -c "import json,sys; print(len(json.load(sys.stdin)['tracks']))" 2>/dev/null || echo 0)
[ "$COUNT" -ge 2 ] && ok "playlist has $COUNT tracks" || bad "playlist only has $COUNT tracks"
echo "$DETAIL" | python3 -c "
import json,sys
d=json.load(sys.stdin)
for t in d['tracks']:
    print(f\"     {t['artist'][:22]:22} - {t['title'][:34]:34} {round(t['durationMs']/1000)}s\")
" 2>/dev/null

echo "== re-import does not duplicate the playlist =="
RESP2=$(curl -s --max-time 300 -X POST "$BASE/api/import/spotify" -H 'Content-Type: application/json' -d "$BODY")
PLID2=$(echo "$RESP2" | python3 -c "import json,sys; print(json.load(sys.stdin)['playlist']['id'])" 2>/dev/null || echo 0)
[ "$PLID2" = "$PLID" ] && ok "re-import reused the playlist" || bad "re-import created a second playlist (got $PLID2)"

# clean up
curl -s -X DELETE "$BASE/api/playlists/$PLID" > /dev/null
ok "test playlist cleaned up"

echo
echo "== import: $pass passed, $fail failed =="
[ "$fail" -eq 0 ]
