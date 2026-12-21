#!/usr/bin/env bash
# Validates a packaged macOS Pamu release bundle when macOS code signing is enabled.
# Fails closed on codesign, Gatekeeper (spctl), or Apple notarization staple verification errors.
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage:
  PAMU_ENABLE_MAC_SIGN=1 bash scripts/release/doctor-macos-release.sh <app-path> [dmg-path]
  bash scripts/release/doctor-macos-release.sh --require-signed <app-path> [dmg-path]

Checks performed when signing verification is enabled:
  1. codesign --verify --deep --strict <app-path>
  2. spctl -a -vv -t exec <app-path>
  3. xcrun stapler validate <app-path>

When PAMU_ENABLE_MAC_SIGN is unset, empty, or "0" (and --require-signed is not passed),
the script exits 0 and reports unsigned preview mode. Any other PAMU_ENABLE_MAC_SIGN value
fails closed with a non-zero exit code.
USAGE
}

REQUIRE_SIGNED=0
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

if [[ "${#POSITIONAL[@]}" -lt 1 || "${#POSITIONAL[@]}" -gt 2 ]]; then
  echo "[pamu-macos-doctor] expected <app-path> and optional [dmg-path]" >&2
  usage >&2
  exit 1
fi

APP_PATH="${POSITIONAL[0]}"
DMG_PATH="${POSITIONAL[1]:-}"

if [[ "$REQUIRE_SIGNED" -ne 1 ]]; then
  echo "[pamu-macos-doctor] PAMU_ENABLE_MAC_SIGN is not enabled; skipping signed macOS release verification (unsigned preview mode)."
  exit 0
fi

require_command() {
  local command_name="$1"
  if ! command -v "$command_name" >/dev/null 2>&1; then
    echo "[pamu-macos-doctor] missing required command: $command_name" >&2
    exit 1
  fi
}

DOCTOR_TMP=""
trap 'if [[ -n "$DOCTOR_TMP" ]]; then rm -f -- "$DOCTOR_TMP"; fi' EXIT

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
