#!/usr/bin/env bash
# Validates a packaged macOS Pamu release bundle:
# - When `--expected-arch` is given, verifies binary architecture via `lipo` and `file` across
#   the `.app` bundle, optional `.dmg` image, and optional updater `.app.tar.gz` tarball.
# - When macOS code signing is enabled, fails closed on codesign, Gatekeeper (spctl), and
#   Apple notarization staple verification.
set -euo pipefail
shopt -s nullglob

usage() {
  cat <<'USAGE'
Usage:
  PAMU_ENABLE_MAC_SIGN=1 bash scripts/packaging/doctor-macos-release.sh [--expected-arch arm64|x86_64] [--tarball <tarball-path>] <app-path> [dmg-path]
  bash scripts/packaging/doctor-macos-release.sh --require-signed [--expected-arch arm64|x86_64] [--tarball <tarball-path>] <app-path> [dmg-path]

Checks performed when --expected-arch is supplied (both signed and unsigned modes):
  1. `lipo -archs` and `file -b` on `<app-path>/Contents/MacOS/<executable>`
  2. Mounted `[dmg-path]` `.app` binary architecture match
  3. Extracted `[--tarball]` `.app` binary architecture match

Checks performed when signing verification is enabled:
  1. codesign --verify --deep --strict <app-path>
  2. spctl -a -vv -t exec <app-path>
  3. xcrun stapler validate <app-path>

When PAMU_ENABLE_MAC_SIGN is unset, empty, or "0" (and --require-signed is not passed),
signed verification is skipped after architecture checks and unsigned preview mode is reported.
USAGE
}

REQUIRE_SIGNED=0
EXPECTED_ARCH=""
TARBALL_PATH=""
POSITIONAL=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --require-signed)
      REQUIRE_SIGNED=1
      shift
      ;;
    --expected-arch)
      if [[ $# -lt 2 ]]; then
        echo "[pamu-macos-doctor] --expected-arch requires an argument" >&2
        exit 1
      fi
      EXPECTED_ARCH="$2"
      shift 2
      ;;
    --tarball)
      if [[ $# -lt 2 ]]; then
        echo "[pamu-macos-doctor] --tarball requires an argument" >&2
        exit 1
      fi
      TARBALL_PATH="$2"
      shift 2
      ;;
    --)
      shift
      while [[ $# -gt 0 ]]; do
        POSITIONAL+=("$1")
        shift
      done
      ;;
    -*)
      echo "[pamu-macos-doctor] unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
    *)
      POSITIONAL+=("$1")
      shift
      ;;
  esac
done

MAC_SIGN_FLAG="$(printf '%s' "${PAMU_ENABLE_MAC_SIGN:-}" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
case "$MAC_SIGN_FLAG" in
  ""|"0")
    ;;
  "1")
    REQUIRE_SIGNED=1
    ;;
  *)
    echo "[pamu-macos-doctor] invalid PAMU_ENABLE_MAC_SIGN value: '$MAC_SIGN_FLAG' (expected unset, '', '0', or '1')" >&2
    exit 1
    ;;
esac

if [[ -n "$EXPECTED_ARCH" && "$EXPECTED_ARCH" != "arm64" && "$EXPECTED_ARCH" != "x86_64" ]]; then
  echo "[pamu-macos-doctor] unsupported --expected-arch: '$EXPECTED_ARCH' (expected arm64 or x86_64)" >&2
  exit 1
fi

if [[ "${#POSITIONAL[@]}" -lt 1 || "${#POSITIONAL[@]}" -gt 2 ]]; then
  echo "[pamu-macos-doctor] expected <app-path> and optional [dmg-path]" >&2
  usage >&2
  exit 1
fi

APP_PATH="${POSITIONAL[0]}"
DMG_PATH="${POSITIONAL[1]:-}"

require_command() {
  local command_name="$1"
  if ! command -v "$command_name" >/dev/null 2>&1; then
    echo "[pamu-macos-doctor] missing required command: $command_name" >&2
    exit 1
  fi
}

DOCTOR_TMP=""
WORK_DIR=""
MOUNT_DIR=""

cleanup() {
  if [[ -n "$MOUNT_DIR" ]]; then
    hdiutil detach "$MOUNT_DIR" -quiet || hdiutil detach -force "$MOUNT_DIR" -quiet || true
  fi
  if [[ -n "$DOCTOR_TMP" ]]; then
    rm -f -- "$DOCTOR_TMP"
  fi
  if [[ -n "$WORK_DIR" ]]; then
    rm -rf -- "$WORK_DIR"
  fi
}
trap cleanup EXIT

verify_app_arch() {
  local bundle_path="$1"
  local label="$2"
  local plist="$bundle_path/Contents/Info.plist"
  if [[ ! -f "$plist" ]]; then
    echo "[pamu-macos-doctor] missing Info.plist in ${label}: $plist" >&2
    exit 1
  fi
  local executable
  executable="$(plutil -extract CFBundleExecutable raw "$plist")"
  local binary="$bundle_path/Contents/MacOS/$executable"
  if [[ ! -f "$binary" ]]; then
    echo "[pamu-macos-doctor] missing executable in ${label}: $binary" >&2
    exit 1
  fi
  local lipo_arch
  lipo_arch="$(lipo -archs "$binary")"
  if [[ "$lipo_arch" != "$EXPECTED_ARCH" ]]; then
    echo "[pamu-macos-doctor] architecture mismatch in ${label} (lipo -archs): expected '${EXPECTED_ARCH}', got '${lipo_arch}'" >&2
    exit 1
  fi
  local file_desc
  file_desc="$(file -b "$binary")"
  if [[ "$file_desc" != *"${EXPECTED_ARCH}"* ]]; then
    echo "[pamu-macos-doctor] architecture mismatch in ${label} (file -b): expected '${EXPECTED_ARCH}', got '${file_desc}'" >&2
    exit 1
  fi
  echo "[pamu-macos-doctor] verified ${label} architecture: ${lipo_arch} (${file_desc})"
}

if [[ -n "$EXPECTED_ARCH" ]]; then
  if [[ ! -d "$APP_PATH" ]]; then
    echo "[pamu-macos-doctor] app bundle directory not found: $APP_PATH" >&2
    exit 1
  fi
  require_command plutil
  require_command lipo
  require_command file

  verify_app_arch "$APP_PATH" ".app bundle"

  WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/pamu-macos-arch.XXXXXX")"

  if [[ -n "$DMG_PATH" ]]; then
    if [[ ! -f "$DMG_PATH" ]]; then
      echo "[pamu-macos-doctor] DMG file not found: $DMG_PATH" >&2
      exit 1
    fi
    require_command hdiutil
    MOUNT_DIR="$WORK_DIR/mount"
    mkdir -p "$MOUNT_DIR"
    hdiutil attach -nobrowse -readonly -mountpoint "$MOUNT_DIR" "$DMG_PATH" -quiet
    dmg_apps=("$MOUNT_DIR"/*.app)
    if [[ "${#dmg_apps[@]}" -ne 1 ]]; then
      echo "[pamu-macos-doctor] expected 1 .app inside DMG $DMG_PATH, found ${#dmg_apps[@]}" >&2
      exit 1
    fi
    verify_app_arch "${dmg_apps[0]}" ".dmg bundle"
    hdiutil detach "$MOUNT_DIR" -quiet || hdiutil detach -force "$MOUNT_DIR" -quiet
    MOUNT_DIR=""
  fi

  if [[ -n "$TARBALL_PATH" ]]; then
    if [[ ! -f "$TARBALL_PATH" ]]; then
      echo "[pamu-macos-doctor] updater tarball not found: $TARBALL_PATH" >&2
      exit 1
    fi
    tar_dir="$WORK_DIR/tarball"
    mkdir -p "$tar_dir"
    tar -xzf "$TARBALL_PATH" -C "$tar_dir"
    tar_apps=("$tar_dir"/*.app)
    if [[ "${#tar_apps[@]}" -ne 1 ]]; then
      echo "[pamu-macos-doctor] expected 1 .app inside tarball $TARBALL_PATH, found ${#tar_apps[@]}" >&2
      exit 1
    fi
    verify_app_arch "${tar_apps[0]}" "updater .app.tar.gz bundle"
  fi
fi

if [[ "$REQUIRE_SIGNED" -ne 1 ]]; then
  echo "[pamu-macos-doctor] PAMU_ENABLE_MAC_SIGN is not enabled; skipping signed macOS release verification (unsigned preview mode)."
  exit 0
fi

run_quiet_validation() {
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

if [[ ! -d "$APP_PATH" ]]; then
  echo "[pamu-macos-doctor] app bundle directory not found: $APP_PATH" >&2
  exit 1
fi

APP_MACOS_DIR="$APP_PATH/Contents/MacOS"
if [[ ! -d "$APP_MACOS_DIR" ]] || [[ -z "$(find "$APP_MACOS_DIR" -maxdepth 1 -type f -perm -100 2>/dev/null)" ]]; then
  echo "[pamu-macos-doctor] no executable found inside $APP_MACOS_DIR" >&2
  exit 1
fi

if [[ -n "$DMG_PATH" && ! -f "$DMG_PATH" ]]; then
  echo "[pamu-macos-doctor] DMG file not found: $DMG_PATH" >&2
  exit 1
fi

require_command codesign
require_command spctl
require_command xcrun

echo "[pamu-macos-doctor] validating app bundle: $APP_PATH"
run_quiet_validation "codesign verify" codesign --verify --deep --strict "$APP_PATH"
run_quiet_validation "Gatekeeper exec assessment" spctl -a -vv -t exec "$APP_PATH"

echo "[pamu-macos-doctor] validating notarization staple: $APP_PATH"
run_quiet_validation "notarization staple" xcrun stapler validate "$APP_PATH"

echo "[pamu-macos-doctor] macOS release verification passed."
