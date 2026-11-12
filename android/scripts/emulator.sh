#!/usr/bin/env bash
# Boot an Android Automotive OS emulator (headless) and run the mousa car app in it.
#
#   ./emulator.sh create    provision the AVD (downloads the system image if needed)
#   ./emulator.sh start     boot it headless in the background
#   ./emulator.sh install   install the debug APK and point it at the local server
#   ./emulator.sh launch    start the app and dump the verification report
#   ./emulator.sh stop      shut it down
#   ./emulator.sh status    what is running
#
# Requires /dev/kvm. The emulator reaches the host machine as 10.0.2.2.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ANDROID_DIR="$(cd "$HERE/.." && pwd)"
ROOT="${MOUSA_ANDROID_HOME:-$HOME/.local/share/mousa-android}"

AVD_NAME="${AVD_NAME:-mousa-aaos}"
SYSTEM_IMAGE="${SYSTEM_IMAGE:-system-images;android-34-ext9;android-automotive;x86_64}"
# Which build to install: VARIANT=release ./scripts/emulator.sh install
VARIANT="${VARIANT:-debug}"
case "$VARIANT" in
  release)
    PACKAGE="dev.mousa.automotive"
    APK="$ANDROID_DIR/app/build/outputs/apk/release/app-release.apk"
    ;;
  *)
    PACKAGE="dev.mousa.automotive.debug"
    APK="$ANDROID_DIR/app/build/outputs/apk/debug/app-debug.apk"
    ;;
esac
ACTIVITY="dev.mousa.automotive.MainActivity"
# 10.0.2.2 is the emulator's alias for the host loopback
SERVER_URL="${SERVER_URL:-http://10.0.2.2:8787}"
TOKEN="${MOUSA_TOKEN:-}"
AVD_HOME="${AVD_HOME:-$(
  # the SDK tools honour XDG_CONFIG_HOME for AVDs on some setups
  if [ -d "$HOME/.config/.android/avd" ]; then echo "$HOME/.config/.android/avd"
  else echo "$HOME/.android/avd"; fi
)}"

if [ ! -f "$ROOT/env.sh" ]; then
  echo "[emu] toolchain not provisioned; run scripts/provision-toolchain.sh first" >&2
  exit 1
fi
# shellcheck disable=SC1090
source "$ROOT/env.sh"

ADB="${ANDROID_SDK_ROOT}/platform-tools/adb"
EMULATOR="${ANDROID_SDK_ROOT}/emulator/emulator"
AVDMANAGER="${ANDROID_SDK_ROOT}/cmdline-tools/latest/bin/avdmanager"
SDKMANAGER="${ANDROID_SDK_ROOT}/cmdline-tools/latest/bin/sdkmanager"

log() { printf '\033[36m[emu]\033[0m %s\n' "$*"; }

case "${1:-status}" in
  create)
    if [ ! -d "$ANDROID_SDK_ROOT/system-images/android-34-ext9/android-automotive/x86_64" ]; then
      log "installing $SYSTEM_IMAGE (~1.5GB)"
      yes | "$SDKMANAGER" --sdk_root="$ANDROID_SDK_ROOT" --licenses > /dev/null 2>&1 || true
      "$SDKMANAGER" --sdk_root="$ANDROID_SDK_ROOT" --install "emulator" "$SYSTEM_IMAGE"
    fi
    if [ -d "$AVD_HOME/$AVD_NAME.avd" ]; then
      log "AVD $AVD_NAME already exists"
    else
      log "creating AVD $AVD_NAME"
      # prefer an automotive device profile so the screen is dash-shaped
      DEVICE="$( "$AVDMANAGER" list device 2>/dev/null | awk '/automotive.*landscape/{print $2; exit}' )"
      if [ -n "${DEVICE:-}" ]; then
        echo no | "$AVDMANAGER" create avd -n "$AVD_NAME" -k "$SYSTEM_IMAGE" -d "$DEVICE" --force
      else
        echo no | "$AVDMANAGER" create avd -n "$AVD_NAME" -k "$SYSTEM_IMAGE" --force
      fi
      # a bit more RAM than the default; the car image is happy with 2GB
      CONF="$AVD_HOME/$AVD_NAME.avd/config.ini"
      [ -f "$CONF" ] && {
        sed -i 's/^hw.ramSize=.*/hw.ramSize=3072/' "$CONF" 2>/dev/null || true
        grep -q '^hw.ramSize=' "$CONF" || echo 'hw.ramSize=3072' >> "$CONF"
      }
    fi
    log "created. next: ./emulator.sh start"
    ;;

  start)
    if "$ADB" devices | grep -q "emulator-.*device"; then
      log "an emulator is already running"
      exit 0
    fi
    log "booting $AVD_NAME headless (this takes a few minutes on first boot)"
    # avdmanager writes AVDs under XDG paths while the emulator only searches
    # $ANDROID_AVD_HOME / $ANDROID_SDK_HOME/avd / $HOME/.android/avd — point it at the
    # directory that actually holds the AVD.
    export ANDROID_AVD_HOME="$AVD_HOME"
    # shellcheck disable=SC2086
    nohup "$EMULATOR" -avd "$AVD_NAME" \
      -no-window -no-audio -no-boot-anim -no-snapshot \
      -gpu swiftshader_indirect -memory 3072 -port 5554 \
      > /tmp/mousa-emulator.log 2>&1 &
    log "waiting for the device to appear"
    "$ADB" wait-for-device
    log "waiting for Android to finish booting"
    for _ in $(seq 1 180); do
      BOOTED="$("$ADB" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r' || true)"
      [ "$BOOTED" = "1" ] && break
      sleep 5
    done
    if [ "$BOOTED" != "1" ]; then
      log "device did not finish booting; see /tmp/mousa-emulator.log"
      tail -20 /tmp/mousa-emulator.log || true
      exit 1
    fi
    "$ADB" shell settings put global window_animation_scale 0 || true
    "$ADB" shell settings put global transition_animation_scale 0 || true
    "$ADB" shell settings put global animator_duration_scale 0 || true
    log "booted: $("$ADB" shell getprop ro.build.characteristics | tr -d '\r') / $("$ADB" shell getprop ro.build.version.release | tr -d '\r')"
    ;;

  install)
    [ -f "$APK" ] || { echo "[emu] no APK at $APK — run scripts/build.sh $VARIANT" >&2; exit 1; }
    log "installing $(basename "$APK")"
    "$ADB" install -r -g "$APK"
    "$ADB" shell am force-stop "$PACKAGE" || true

    # Seeding SharedPreferences needs a debuggable package (run-as). Release builds are
    # not debuggable, so say so plainly instead of failing with a bare run-as error.
    # Android Automotive runs apps as a secondary user (10), not user 0: seed that user's
    # copy, or the app starts with no server and no token (and every call answers 401).
    USER_ID="$("$ADB" shell am get-current-user 2>/dev/null | tr -d '\r' || echo 0)"
    RUN_AS="run-as $PACKAGE --user ${USER_ID:-0}"
    if "$ADB" shell "$RUN_AS true" > /dev/null 2>&1; then
      log "pointing the app at $SERVER_URL"
      PREFS="<?xml version='1.0' encoding='utf-8' standalone='yes' ?>
<map>
    <string name=\"server_url\">$SERVER_URL</string>
    <string name=\"token\">$TOKEN</string>
</map>"
      printf '%s' "$PREFS" > /tmp/mousa-prefs.xml
      "$ADB" push /tmp/mousa-prefs.xml /data/local/tmp/mousa-prefs.xml > /dev/null
      "$ADB" shell "$RUN_AS mkdir -p shared_prefs"
      "$ADB" shell "$RUN_AS cp /data/local/tmp/mousa-prefs.xml shared_prefs/mousa.xml"
      "$ADB" shell "rm -f /data/local/tmp/mousa-prefs.xml"
      log "installed and configured"
    else
      log "installed. NOTE: $VARIANT builds are not debuggable, so the server address"
      log "      cannot be seeded — the app will use its built-in default, or whatever"
      log "      you set on its Settings screen."
    fi
    ;;

  launch)
    log "starting $PACKAGE/$ACTIVITY"
    "$ADB" logcat -c || true
    "$ADB" shell am start -W -n "$PACKAGE/$ACTIVITY" | tr -d '\r'
    sleep 12

    echo
    echo "===== crashes / errors ====="
    "$ADB" logcat -d -t 400 2>/dev/null | grep -iE "FATAL EXCEPTION|AndroidRuntime.*$PACKAGE|E $PACKAGE|NetworkOnMainThread" | head -20 || echo "  (none)"

    echo
    echo "===== screenshot ====="
    "$ADB" shell screencap -p /sdcard/mousa-screen.png > /dev/null 2>&1 || true
    if "$ADB" pull /sdcard/mousa-screen.png /tmp/mousa-aaos-screen.png > /dev/null 2>&1; then
      echo "  saved /tmp/mousa-aaos-screen.png ($(file -b /tmp/mousa-aaos-screen.png 2>/dev/null || echo '?'))"
    else
      echo "  (screenshot failed)"
    fi

    echo
    echo "===== visible UI (uiautomator) ====="
    # uiautomator refuses to dump a UI that never goes idle, so pause playback first.
    # (A paused mousa UI does not animate, since the position ticker only runs while playing.)
    curl -s -X PUT "http://localhost:8787/api/player/pause" > /dev/null 2>&1 || true
    sleep 2
    # always delete first: a failed dump otherwise silently leaves the previous run's
    # XML on the device and you end up debugging a screenshot of the past
    "$ADB" shell rm -f /sdcard/window_dump.xml > /dev/null 2>&1 || true
    DUMPED=1
    "$ADB" shell uiautomator dump /sdcard/window_dump.xml > /dev/null 2>&1 || DUMPED=0
    "$ADB" shell test -f /sdcard/window_dump.xml > /dev/null 2>&1 || DUMPED=0
    rm -f /tmp/mousa-window.xml
    "$ADB" shell cat /sdcard/window_dump.xml 2>/dev/null > /tmp/mousa-window.xml || true
    if [ "$DUMPED" = "1" ] && [ -s /tmp/mousa-window.xml ]; then
      python3 - <<'PY'
import re
xml = open('/tmp/mousa-window.xml', encoding='utf-8', errors='replace').read()
texts = [t for t in re.findall(r'text="([^"]*)"', xml) if t.strip()]
seen, out = set(), []
for t in texts:
    if t not in seen:
        seen.add(t)
        out.append(t)
print("  " + " | ".join(out[:40]) if out else "  (no text nodes found)")
PY
    else
      echo "  (uiautomator produced nothing this run — is the UI still animating?)"
    fi

    echo
    echo "===== media session (what the car media panel sees) ====="
    "$ADB" shell dumpsys media_session 2>/dev/null | grep -A 12 -iE "MediaSessionService|$PACKAGE" | head -40 || echo "  (no media session)"

    echo
    echo "===== audiomixer / player state ====="
    "$ADB" shell dumpsys audio 2>/dev/null | grep -iE "mousa|player piid|state:" | head -10 || true

    echo
    echo "===== app-side network activity ====="
    "$ADB" logcat -d 2>/dev/null | grep -iE "okhttp|Unable to resolve host|Connection refused|ECONNREFUSED" | tail -5 || echo "  (nothing conclusive)"
    ;;

  stop)
    log "stopping"
    "$ADB" emu kill 2>/dev/null || pkill -f "qemu-system.*$AVD_NAME" || true
    ;;

  status)
    "$ADB" devices
    ;;

  *)
    echo "usage: $0 {create|start|install|launch|stop|status}" >&2
    exit 1
    ;;
esac
