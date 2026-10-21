#!/usr/bin/env bash
# Regenerate the home-screen / PWA icons from the SVG sources in web/public/icons.
#
#   ./web/scripts/make-icons.sh
#
# Needs rsvg-convert (librsvg). The PNGs are committed, so this only runs when the
# artwork changes.
set -euo pipefail
cd "$(dirname "$0")/../public/icons"
rsvg-convert -w 192 -h 192 icon.svg -o icon-192.png
rsvg-convert -w 512 -h 512 icon.svg -o icon-512.png
rsvg-convert -w 512 -h 512 icon-maskable.svg -o icon-maskable-512.png
# iOS rounds the corners itself and paints transparency black, so it gets the full-bleed art
rsvg-convert -w 180 -h 180 icon-maskable.svg -o apple-touch-icon.png
ls -l ./*.png
