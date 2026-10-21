#!/usr/bin/env bash
# End-to-end test of the Spotify import path (CSV paste -> match -> download -> playlist).
# Slower than smoke.sh because it really downloads audio.
#
# Only this run's download jobs are judged (ids newer than the last job before the
# import), so other activity on the server — an old failed download, a queue
# someone else started — cannot pass or fail it.
#
# Signs in first when the server requires it (the default) — see smoke-auth.sh.
set -uo pipefail
BASE="${BASE:-http://localhost:8787}"
. "$(dirname "${BASH_SOURCE[0]}")/smoke-auth.sh"
pass=0; fail=0
ok(){ printf '  \033[32mPASS\033[0m %s\n' "$1"; pass=$((pass+1)); }
bad(){ printf '  \033[31mFAIL\033[0m %s\n' "$1"; fail=$((fail+1)); }

# this run's jobs: newer than SINCE and (when set) aimed at our playlist
own_jobs(){
  curl -s "$BASE/api/downloads" | SINCE="$SINCE" PLID="$PLID" python3 -c "
import json,os,sys
since=int(os.environ['SINCE']); plid=int(os.environ['PLID'])
jobs=json.load(sys.stdin)['jobs']
mine=[j for j in jobs if j['id']>since and j.get('playlistId') in (None, plid)]
print(json.dumps(mine))
"
}

SINCE=$(curl -s "$BASE/api/downloads" | python3 -c "import json,sys; print(max([j['id'] for j in json.load(sys.stdin)['jobs']] or [0]))" 2>/dev/null || echo 0)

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
HAVE=$(echo "$RESP" | python3 -c "import json,sys; print(json.load(sys.stdin)['alreadyInLibrary'])" 2>/dev/null || echo 0)
[ "$PLID" -gt 0 ] && ok "playlist created (id=$PLID)" || bad "playlist not created"
echo "$RESP" | grep -q '"matched":2' && ok "both tracks matched" || bad "not every track matched"

echo "== waiting for this import's downloads to finish =="
for i in $(seq 1 60); do
  ACTIVE=$(own_jobs | python3 -c "import json,sys; print(sum(1 for j in json.load(sys.stdin) if j['status'] in ('queued','running')))" 2>/dev/null || echo 99)
  [ "$ACTIVE" = "0" ] && break
  printf '  … %s still downloading\n' "$ACTIVE"
  sleep 5
done
[ "$ACTIVE" = "0" ] && ok "all downloads settled" || bad "downloads still running after 5 min"

DONE=$(own_jobs | python3 -c "import json,sys; print(sum(1 for j in json.load(sys.stdin) if j['status']=='done'))")
ERRORS=$(own_jobs | python3 -c "
import json,sys
for j in json.load(sys.stdin):
    if j['status']=='error': print(j['title'], '->', j['error'])
")
[ $((DONE + HAVE)) -ge 2 ] && ok "both tracks in the library (downloaded=$DONE, already there=$HAVE)" || bad "too few tracks: downloaded=$DONE, already there=$HAVE"
[ -z "$ERRORS" ] && ok "no download errors" || bad "download errors: $ERRORS"

echo "== the imported playlist is populated =="
DETAIL=$(curl -s "$BASE/api/playlists/$PLID")
COUNT=$(echo "$DETAIL" | python3 -c "import json,sys; print(len(json.load(sys.stdin)['tracks']))" 2>/dev/null || echo 0)
[ "$COUNT" -ge 2 ] && ok "playlist has $COUNT tracks" || bad "playlist only has $COUNT tracks"
echo "$DETAIL" | python3 -c "
import json,sys
d=json.load(sys.stdin)
for t in d['tracks']:
    print(f\"     {t['artist'][:22]:22} - {t['title'][:34]:34} {str(t.get('album'))[:24]:24} {round(t['durationMs']/1000)}s\")
" 2>/dev/null
# what this run downloaded is named by the CSV, not the YouTube upload
# (tracks that were already in the library keep the metadata they had)
TAGGED=$(DOWNLOADED=$(own_jobs | python3 -c "import json,sys; print(','.join(str(j['trackId']) for j in json.load(sys.stdin) if j['status']=='done'))") \
  python3 -c "
import json,os,sys
ids={int(i) for i in os.environ['DOWNLOADED'].split(',') if i}
want={'Instant Crush':'Random Access Memories','Blinding Lights':'After Hours'}
mine=[t for t in json.load(sys.stdin)['tracks'] if t['id'] in ids]
print(f\"{sum(1 for t in mine if want.get(t['title'])==t.get('album'))}/{len(mine)}\")
" <<< "$DETAIL" 2>/dev/null || echo "0/?")
[ "${TAGGED%/*}" = "${TAGGED#*/}" ] && ok "downloaded tracks carry the CSV title and album ($TAGGED)" || bad "downloaded tracks with the CSV title and album: $TAGGED"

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
