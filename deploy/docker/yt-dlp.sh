#!/bin/sh
# Installed as /usr/local/bin/yt-dlp in the image (the real zipapp lives in /opt/yt-dlp).
#
# YouTube needs a JavaScript runtime to solve its player challenges, and yt-dlp only looks
# for deno by default. Bun is already in the image, so enable it for every invocation —
# the server passes --ignore-config, so a yt-dlp config file would not be read.
exec /opt/yt-dlp/yt-dlp --js-runtimes bun "$@"
