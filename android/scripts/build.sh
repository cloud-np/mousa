#!/usr/bin/env bash
# Build the Mousa Android Automotive OS APK.
#   ./build.sh                 -> debug APK
#   ./build.sh release         -> release APK (unsigned unless keystore.properties exists)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ANDROID_DIR="$(cd "$HERE/.." && pwd)"
ROOT="${MOUSA_ANDROID_HOME:-$HOME/.local/share/mousa-android}"

if [ ! -f "$ROOT/env.sh" ]; then
  echo "[build] toolchain not provisioned; running provision-toolchain.sh (this downloads ~1.5GB)"
  "$HERE/provision-toolchain.sh"
fi
# shellcheck disable=SC1090
source "$ROOT/env.sh"

# sdk.dir for Gradle
echo "sdk.dir=$ANDROID_SDK_ROOT" > "$ANDROID_DIR/local.properties"

VARIANT="${1:-debug}"
case "$VARIANT" in
  debug)   TASK=":app:assembleDebug" ;;
  release) TASK=":app:assembleRelease" ;;
  *)       TASK="$VARIANT" ;;
esac
# drop the variant argument: forwarding "$@" as-is made `build.sh release` ask Gradle for
# a task literally called "release"
shift || true

cd "$ANDROID_DIR"
echo "[build] JAVA_HOME=$JAVA_HOME"
echo "[build] gradle $(gradle --version 2>/dev/null | sed -n 's/^Gradle //p' || echo '?')"
exec gradle --no-daemon "$TASK" "$@"
