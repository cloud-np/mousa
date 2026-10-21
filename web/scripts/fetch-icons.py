#!/usr/bin/env python3
"""Fetch the real Material Design icon paths used by the web client.

Hand-written SVG paths are how the shuffle/mute icons ended up as unreadable
squiggles (and one invisible placeholder). This pulls the authoritative paths from
Google's material-design-icons repository and prints the TypeScript map that
web/src/ui.ts expects, so refreshing icons is a command rather than a drawing exercise.

    python3 web/scripts/fetch-icons.py            # print the TS map
    python3 web/scripts/fetch-icons.py --write    # rewrite the ICON_PATHS block in ui.ts
"""
import argparse
import re
import sys
import urllib.request
from pathlib import Path

REPO = "https://raw.githubusercontent.com/google/material-design-icons/master/src"
UA = {"User-Agent": "mousa-icon-fetch/1.0"}

# local name -> (material icon name, candidate categories in the icons repo)
ICONS: dict[str, tuple[str, list[str]]] = {
    "play": ("play_arrow", ["av"]),
    "pause": ("pause", ["av"]),
    "next": ("skip_next", ["av"]),
    "prev": ("skip_previous", ["av"]),
    "shuffle": ("shuffle", ["av"]),
    "repeat": ("repeat", ["av"]),
    "repeatOne": ("repeat_one", ["av"]),
    "volume": ("volume_up", ["av"]),
    "muted": ("volume_off", ["av"]),
    "queue": ("queue_music", ["av"]),
    "download": ("file_download", ["file", "action"]),
    "trash": ("delete", ["action"]),
    "search": ("search", ["action"]),
    "plus": ("add", ["content", "action"]),
    "close": ("close", ["navigation", "content"]),
    "refresh": ("refresh", ["action", "navigation"]),
    "check": ("check", ["action", "navigation"]),
    "home": ("home", ["action", "navigation"]),
    "library": ("library_music", ["av"]),
    "settings": ("settings", ["action"]),
    "back": ("arrow_back", ["navigation", "action"]),
    "note": ("music_note", ["av"]),
    "person": ("account_circle", ["action"]),
    "cloudOff": ("cloud_off", ["file"]),
    "offlinePin": ("offline_pin", ["action"]),
}


def fetch(name: str, categories: list[str]) -> str | None:
    for category in categories:
        url = f"{REPO}/{category}/{name}/materialicons/24px.svg"
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=20) as response:
                return response.read().decode("utf-8", "replace")
        except Exception:
            continue
    return None


def extract_paths(svg: str) -> str:
    """Return every drawable <path .../> element, normalised onto one line.

    Material's 24px SVGs start with a transparent bounding-box path
    (`<path d="M0 0h24v24H0z" fill="none"/>`). Keeping its `d` while dropping
    `fill="none"` turns it into an opaque filled square that covers the real glyph, so
    the frame is discarded outright.
    """
    paths = re.findall(r"<path\b[^>]*/>", svg, re.S)
    if not paths:
        raise ValueError("no <path> in svg")
    cleaned = []
    for path in paths:
        d = re.search(r'd="([^"]+)"', path, re.S)
        if not d:
            continue
        clean_d = re.sub(r"\s+", " ", d.group(1)).strip()
        # the transparent 24x24 bounding frame carries no glyph information. Material
        # emits several spellings of it ("M0 0h24v24H0z", "M0,0h24v24H0V0z"), so compare
        # against a normalised form rather than one literal string.
        normalised = re.sub(r"[,\s]+", " ", clean_d).strip().lower()
        if re.fullmatch(r"m0 0h24v24h0(v0)?z", normalised):
            continue
        attrs = [f'd="{clean_d}"']
        fill = re.search(r'fill="([^"]+)"', path)
        if fill and fill.group(1).strip() != "none":
            attrs.append(f'fill="{fill.group(1).strip()}"')
        if 'fill-rule="evenodd"' in path:
            attrs.append('fill-rule="evenodd"')
        if 'clip-rule="evenodd"' in path:
            attrs.append('clip-rule="evenodd"')
        cleaned.append("<path " + " ".join(attrs) + "/>")
    if not cleaned:
        raise ValueError("no usable path data")
    return "".join(cleaned)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--write", action="store_true", help="patch web/src/ui.ts in place")
    args = parser.parse_args()

    entries: dict[str, str] = {}
    failures: list[str] = []
    for local, (name, categories) in ICONS.items():
        svg = fetch(name, categories)
        if svg is None:
            failures.append(f"{local} ({name})")
            continue
        try:
            entries[local] = extract_paths(svg)
        except ValueError as err:
            failures.append(f"{local} ({name}): {err}")

    if failures:
        print("could not fetch: " + ", ".join(failures), file=sys.stderr)

    block = "const ICON_PATHS: Record<string, string> = {\n"
    for local, paths in entries.items():
        escaped = paths.replace("\\", "\\\\").replace("'", "\\'")
        block += f"  {local}: '{escaped}',\n"
    block += "};\n"

    print(f"fetched {len(entries)} icon(s), {len(failures)} failure(s)")

    if args.write:
        ui = Path("web/src/ui.ts")
        source = ui.read_text()
        pattern = re.compile(r"const ICON_PATHS: Record<string, string> = \{.*?\n\};\n", re.S)
        if not pattern.search(source):
            print("could not find ICON_PATHS block in web/src/ui.ts", file=sys.stderr)
            return 1
        ui.write_text(pattern.sub(block, source, count=1))
        print("rewrote ICON_PATHS in web/src/ui.ts")
    else:
        print(block)

    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
