#!/bin/sh
# Container entrypoint: optionally refresh yt-dlp, then hand over to the server.
#
# MOUSA_YTDLP_AUTOUPDATE=1 runs `yt-dlp -U` before every start. A failed update (GitHub
# unreachable, rate-limited) is logged and the server starts with the yt-dlp it has.
set -e

if [ "${MOUSA_YTDLP_AUTOUPDATE:-0}" = "1" ]; then
  echo "[entrypoint] MOUSA_YTDLP_AUTOUPDATE=1: updating yt-dlp"
  if ! timeout 120 yt-dlp -U; then
    echo "[entrypoint] yt-dlp update failed; continuing with $(yt-dlp --version 2>/dev/null || echo 'the bundled version')"
  fi
fi

exec "$@"
