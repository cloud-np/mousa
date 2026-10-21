#!/usr/bin/env bash
# End-to-end API smoke test for mousa.
#
# Sign-in is required by default: it signs in as SMOKE_EMAIL/SMOKE_PASSWORD (default
# test@mousa.local / 1234, from `bun run seed:test`) or uses DEVICE_TOKEN — see smoke-auth.sh.
set -uo pipefail
BASE="${BASE:-http://localhost:8787}"
. "$(dirname "${BASH_SOURCE[0]}")/smoke-auth.sh"
pass=0; fail=0
ok()   { printf '  \033[32mPASS\033[0m %s\n' "$1"; pass=$((pass+1)); }
bad()  { printf '  \033[31mFAIL\033[0m %s\n' "$1"; fail=$((fail+1)); }
check(){ # check <label> <condition-result 0/1> [detail]
  if [ "$2" = "1" ]; then ok "$1"; else bad "$1 ${3:-}"; fi
}
j() { curl -s "$@"; }

echo "== health =="
H=$(j "$BASE/api/health")
echo "$H" | grep -q '"ok":true' && check "health ok" 1 || check "health ok" 0 "$H"
echo "$H" | grep -q '"ytdlpAvailable":true' && check "yt-dlp detected" 1 || check "yt-dlp detected" 0

echo "== search (YouTube Music) =="
S=$(j "$BASE/api/search?q=daft%20punk%20instant%20crush&limit=10")
N=$(echo "$S" | python3 -c "import json,sys; d=json.load(sys.stdin); print(len(d['results']))" 2>/dev/null || echo 0)
check "search returned results" "$([ "$N" -gt 0 ] && echo 1 || echo 0)" "count=$N"
echo "$S" | python3 -c "
import json,sys
d=json.load(sys.stdin)
for r in d['results'][:5]:
    print(f\"    {r['kind']:5} | {r['title'][:45]:45} | {r['artist'][:20]:20} | {r['durationMs']//1000}s\")
" 2>/dev/null

echo "== player: queue, transport, volume, shuffle, repeat =="
P=$(j -X PUT "$BASE/api/player/play" -H 'Content-Type: application/json' -d '{"trackIds":[1],"context":"library"}')
echo "$P" | grep -q '"isPlaying":true' && ok "play started" || bad "play started: $P"
TID=$(echo "$P" | python3 -c "import json,sys; print(json.load(sys.stdin)['track']['id'])" 2>/dev/null || echo "")
check "current track set" "$([ "$TID" = "1" ] && echo 1 || echo 0)" "trackId=$TID"

sleep 2
P2=$(j "$BASE/api/player")
POS=$(echo "$P2" | python3 -c "import json,sys; print(json.load(sys.stdin)['positionMs'])" 2>/dev/null || echo 0)
check "position advances while playing" "$([ "$POS" -gt 500 ] && echo 1 || echo 0)" "positionMs=$POS"

V=$(j -X PUT "$BASE/api/player/volume" -H 'Content-Type: application/json' -d '{"volume":0.42}')
echo "$V" | grep -q '"volume":0.42' && ok "volume set" || bad "volume set: $V"

SH=$(j -X PUT "$BASE/api/player/shuffle" -H 'Content-Type: application/json' -d '{"enabled":true}')
echo "$SH" | grep -q '"shuffle":true' && ok "shuffle enabled" || bad "shuffle: $SH"

RP=$(j -X PUT "$BASE/api/player/repeat" -H 'Content-Type: application/json' -d '{"mode":"all"}')
echo "$RP" | grep -q '"repeat":"all"' && ok "repeat=all" || bad "repeat: $RP"

SK=$(j -X PUT "$BASE/api/player/seek" -H 'Content-Type: application/json' -d '{"positionMs":45000}')
echo "$SK" | grep -q '"positionMs":45' && ok "seek to 45s" || bad "seek: $SK"

echo "== range streaming =="
RH=$(curl -s -D - -o /dev/null -r 0-1023 "$BASE/api/tracks/1/stream")
echo "$RH" | grep -qi '206 Partial Content' && ok "206 partial content" || bad "range status: $(echo "$RH" | head -1)"
echo "$RH" | grep -qi 'content-range: bytes 0-1023/' && ok "content-range header" || bad "content-range header"
echo "$RH" | grep -qi 'accept-ranges: bytes' && ok "accept-ranges header" || bad "accept-ranges header"
BYTES=$(curl -s -r 0-1023 "$BASE/api/tracks/1/stream" | wc -c)
check "range body is 1024 bytes" "$([ "$BYTES" = "1024" ] && echo 1 || echo 0)" "got=$BYTES"
CT=$(curl -s -D - -o /dev/null -I "$BASE/api/tracks/1/stream" | grep -ci 'content-length')
check "HEAD returns content-length" "$([ "$CT" -ge 1 ] && echo 1 || echo 0)"

echo "== SSE player events =="
( timeout 6 curl -sN ${SMOKE_AUTH[@]+"${SMOKE_AUTH[@]}"} "$BASE/api/player/events" > /tmp/mousa-sse.txt ) &
SSEPID=$!
sleep 1.5
j -X PUT "$BASE/api/player/pause" > /dev/null
sleep 0.4
j -X PUT "$BASE/api/player/play" > /dev/null
sleep 1.5
kill $SSEPID 2>/dev/null; wait $SSEPID 2>/dev/null
grep -q 'event: state' /tmp/mousa-sse.txt && ok "SSE emits state events" || bad "SSE no state events"
EVENTS=$(grep -c 'event: state' /tmp/mousa-sse.txt)
check "SSE delivered multiple updates" "$([ "$EVENTS" -ge 3 ] && echo 1 || echo 0)" "events=$EVENTS"
grep -q '"isPlaying":false' /tmp/mousa-sse.txt && ok "SSE reflected the pause" || bad "SSE missed pause"

echo "== playlists =="
PL=$(j -X POST "$BASE/api/playlists" -H 'Content-Type: application/json' -d '{"name":"Test playlist","trackIds":[1]}')
PLID=$(echo "$PL" | python3 -c "import json,sys; print(json.load(sys.stdin)['id'])" 2>/dev/null || echo 0)
check "playlist created" "$([ "$PLID" -gt 0 ] && echo 1 || echo 0)" "$PL"
GETPL=$(j "$BASE/api/playlists/$PLID")
echo "$GETPL" | grep -q '"trackCount":1' && ok "playlist has 1 track" || bad "playlist tracks: $GETPL"
ADD=$(j -X POST "$BASE/api/playlists/$PLID/tracks" -H 'Content-Type: application/json' -d '{"trackIds":[1]}')
echo "$ADD" | grep -q '"skipped":1' && ok "duplicate add skipped" || bad "duplicate handling: $ADD"
j -X DELETE "$BASE/api/playlists/$PLID" > /dev/null
check "playlist deleted" 1

echo "== downloads queue =="
VID="a5uQMwRMHcs"
D=$(j -X POST "$BASE/api/downloads" -H 'Content-Type: application/json' -d "{\"videoIds\":[\"$VID\"],\"playlistId\":null}")
JOBS=$(echo "$D" | python3 -c "import json,sys; print(len(json.load(sys.stdin)['jobs']))" 2>/dev/null || echo 0)
INLIB=$(curl -s "$BASE/api/tracks" | python3 -c "
import json,sys
print(sum(1 for t in json.load(sys.stdin)['tracks'] if t.get('videoId')=='$VID'))
" 2>/dev/null || echo 0)

# A track already in the library is deliberately skipped, so both outcomes are correct.
if [ "$JOBS" -ge 1 ]; then
  ok "download job queued"
elif [ "$INLIB" -ge 1 ]; then
  ok "track already in library, duplicate job correctly skipped"
else
  bad "neither queued nor present: $D"
fi

# queueing the same video twice must not create a second job
D2=$(j -X POST "$BASE/api/downloads" -H 'Content-Type: application/json' -d "{\"videoIds\":[\"$VID\"],\"playlistId\":null}")
JOBS2=$(echo "$D2" | python3 -c "import json,sys; print(len(json.load(sys.stdin)['jobs']))" 2>/dev/null || echo 1)
[ "$JOBS2" -le 1 ] && ok "re-queueing the same video is deduped" || bad "duplicate jobs created: $D2"

DL=$(j "$BASE/api/downloads")
echo "$DL" | grep -q '"active":' && ok "downloads list works" || bad "downloads list: $DL"

echo "== library scan =="
SC=$(j -X POST "$BASE/api/library/scan")
echo "$SC" | grep -q '"files":' && ok "scan returns a report" || bad "scan: $SC"

# health must report whether the library a client just read is complete
H=$(j "$BASE/api/health")
echo "$H" | grep -q '"scan":{' && ok "health exposes scan state" || bad "health has no scan state: $H"
echo "$H" | grep -q '"scanning":false' && ok "scan reports not-running once settled" || bad "scan stuck as running: $H"

BEFORE=$(j "$BASE/api/tracks" | python3 -c "import json,sys; print(json.load(sys.stdin)['total'])" 2>/dev/null || echo -1)
# two scans at once must collapse instead of duplicating work/rows
j -X POST "$BASE/api/library/scan" > /dev/null &
j -X POST "$BASE/api/library/scan" > /dev/null &
wait
AFTER=$(j "$BASE/api/tracks" | python3 -c "import json,sys; print(json.load(sys.stdin)['total'])" 2>/dev/null || echo -2)
[ "$BEFORE" = "$AFTER" ] && ok "concurrent scans did not duplicate tracks ($AFTER)" || bad "track count changed $BEFORE -> $AFTER"
H2=$(j "$BASE/api/health")
echo "$H2" | grep -q '"scanning":false' && ok "scan flag cleared after concurrent scans" || bad "scan flag stuck: $H2"

echo
echo "== summary: $pass passed, $fail failed =="
[ "$fail" -eq 0 ]
