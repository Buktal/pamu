#!/usr/bin/env bash
# Validates a packaged macOS Pamu release bundle:
# - Checks Mach-O architecture (`lipo -archs` + `file -b`) across `.app`, `.dmg`, and optional tarball.
# - When PAMU_ENABLE_MAC_SIGN=1, fails closed on codesign, Gatekeeper (spctl), and stapler checks.
set -euo pipefail
shopt -s nullglob

EXPECTED_ARCH="${1:-}"
APP_PATH="${2:-}"
DMG_PATH="${3:-}"
TARBALL_PATH="${4:-}"

if [[ "$EXPECTED_ARCH" != "arm64" && "$EXPECTED_ARCH" != "x86_64" ]] || [[ -z "$APP_PATH" || -z "$DMG_PATH" ]]; then
  echo "Usage: PAMU_ENABLE_MAC_SIGN=0|1 $0 <arm64|x86_64> <app-path> <dmg-path> [tarball-path]" >&2
  exit 1
fi

REQUIRE_SIGNED=0
case "${PAMU_ENABLE_MAC_SIGN:-0}" in
  ""|"0") ;;
  "1") REQUIRE_SIGNED=1 ;;
  *)
    echo "[pamu-macos-doctor] invalid PAMU_ENABLE_MAC_SIGN value: expected 0 or 1" >&2
    exit 1
    ;;
esac

DOCTOR_TMP=""
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/pamu-macos-arch.XXXXXX")"
MOUNT_DIR=""

cleanup() {
  if [[ -n "$MOUNT_DIR" ]]; then
    hdiutil detach "$MOUNT_DIR" -quiet || hdiutil detach -force "$MOUNT_DIR" -quiet || true
  fi
  if [[ -n "$DOCTOR_TMP" ]]; then
    rm -f -- "$DOCTOR_TMP"
  fi
  rm -rf -- "$WORK_DIR"
}
trap cleanup EXIT

verify_app_arch() {
  local bundle_path="$1"
  local label="$2"
  local plist="$bundle_path/Contents/Info.plist"
  test -f "$plist" || { echo "[pamu-macos-doctor] missing Info.plist in ${label}" >&2; exit 1; }
  local executable
  executable="$(plutil -extract CFBundleExecutable raw "$plist")"
  local binary="$bundle_path/Contents/MacOS/$executable"
  test -f "$binary" || { echo "[pamu-macos-doctor] missing executable in ${label}" >&2; exit 1; }
  local lipo_arch
  lipo_arch="$(lipo -archs "$binary")"
  test "$lipo_arch" = "$EXPECTED_ARCH" || {
    echo "[pamu-macos-doctor] architecture mismatch in ${label} (lipo): expected ${EXPECTED_ARCH}, got ${lipo_arch}" >&2
    exit 1
  }
  local file_desc
  file_desc="$(file -b "$binary")"
  [[ "$file_desc" == *"${EXPECTED_ARCH}"* ]] || {
    echo "[pamu-macos-doctor] architecture mismatch in ${label} (file): expected ${EXPECTED_ARCH}, got ${file_desc}" >&2
    exit 1
  }
  echo "[pamu-macos-doctor] verified ${label} architecture: ${lipo_arch}"
}

test -d "$APP_PATH" || { echo "[pamu-macos-doctor] app bundle not found: $APP_PATH" >&2; exit 1; }
test -f "$DMG_PATH" || { echo "[pamu-macos-doctor] DMG not found: $DMG_PATH" >&2; exit 1; }

verify_app_arch "$APP_PATH" ".app bundle"

MOUNT_DIR="$WORK_DIR/mount"
mkdir -p "$MOUNT_DIR"
hdiutil attach -nobrowse -readonly -mountpoint "$MOUNT_DIR" "$DMG_PATH" -quiet
dmg_apps=("$MOUNT_DIR"/*.app)
test "${#dmg_apps[@]}" -eq 1 || { echo "[pamu-macos-doctor] expected 1 .app inside DMG" >&2; exit 1; }
verify_app_arch "${dmg_apps[0]}" ".dmg bundle"
hdiutil detach "$MOUNT_DIR" -quiet || hdiutil detach -force "$MOUNT_DIR" -quiet
MOUNT_DIR=""

if [[ -n "$TARBALL_PATH" ]]; then
  test -f "$TARBALL_PATH" || { echo "[pamu-macos-doctor] tarball not found: $TARBALL_PATH" >&2; exit 1; }
  tar_dir="$WORK_DIR/tarball"
  mkdir -p "$tar_dir"
  tar -xzf "$TARBALL_PATH" -C "$tar_dir"
  tar_apps=("$tar_dir"/*.app)
  test "${#tar_apps[@]}" -eq 1 || { echo "[pamu-macos-doctor] expected 1 .app inside tarball" >&2; exit 1; }
  verify_app_arch "${tar_apps[0]}" "updater .app.tar.gz bundle"
fi

if [[ "$REQUIRE_SIGNED" -ne 1 ]]; then
  echo "[pamu-macos-doctor] skipping signed macOS verification (unsigned preview mode)."
  exit 0
fi

run_quiet() {
  local label="$1"
  shift
  DOCTOR_TMP="$(mktemp "${TMPDIR:-/tmp}/pamu-macos-doctor.XXXXXX")"
  if "$@" >"$DOCTOR_TMP" 2>&1; then
    rm -f -- "$DOCTOR_TMP"
    DOCTOR_TMP=""
    return 0
  fi
  echo "[pamu-macos-doctor] ${label} failed:" >&2
  cat "$DOCTOR_TMP" >&2
  rm -f -- "$DOCTOR_TMP"
  DOCTOR_TMP=""
  return 1
}

run_quiet "codesign verify" codesign --verify --deep --strict "$APP_PATH"
run_quiet "Gatekeeper exec assessment" spctl -a -vv -t exec "$APP_PATH"
run_quiet "notarization staple" xcrun stapler validate "$APP_PATH"
echo "[pamu-macos-doctor] macOS release verification passed."
