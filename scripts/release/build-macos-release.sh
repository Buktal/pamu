#!/usr/bin/env bash
# Builds, optionally signs/notarizes, verifies architecture (`lipo` + `file`) and signatures,
# and stages macOS DMG + signed updater tarball release artifacts using prebuilt frontend assets.
set -euo pipefail
shopt -s nullglob

target="${1:?Rust target triple is required}"
updater_platform="${2:?Updater platform identifier is required}"
arch_label="${3:?Release arch label is required}"
expected_arch="${4:?Expected Mach-O architecture (arm64|x86_64) is required}"
version="${RELEASE_VERSION:?RELEASE_VERSION is required}"

test -s apps/desktop/dist/index.html
test -s apps/desktop/.stage/providers/claude-bridge.mjs

raw_mac_sign="${PAMU_ENABLE_MAC_SIGN:-}"
trimmed_mac_sign="${raw_mac_sign#"${raw_mac_sign%%[![:space:]]*}"}"
trimmed_mac_sign="${trimmed_mac_sign%"${trimmed_mac_sign##*[![:space:]]}"}"
case "$trimmed_mac_sign" in
  ""|"0") mac_sign_enabled="0" ;;
  "1") mac_sign_enabled="1" ;;
  *)
    echo "Invalid PAMU_ENABLE_MAC_SIGN value \"$raw_mac_sign\"; expected unset, empty, 0, or 1." >&2
    exit 1
    ;;
esac

api_key_dir=""
cleanup_mac_secrets() {
  if [[ -n "$api_key_dir" ]]; then
    rm -rf -- "$api_key_dir"
  fi
}
trap cleanup_mac_secrets EXIT

if [[ "$mac_sign_enabled" != "1" ]]; then
  unset APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_SIGNING_IDENTITY
  unset APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER APPLE_API_KEY_PATH
  unset APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID
else
  # Strip empty secret env vars so tauri-bundler only sees the configured notarization provider.
  for var_name in \
    APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_SIGNING_IDENTITY \
    APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER \
    APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID; do
    if [[ -z "${!var_name:-}" ]]; then
      unset "$var_name"
    fi
  done
  # Map App Store Connect API secrets (PEM in APPLE_API_KEY + key ID in APPLE_API_KEY_ID)
  # to Tauri v2 bundler's expected APPLE_API_KEY_PATH + APPLE_API_KEY (key ID).
  # Use a private mktemp -d directory so trailing X characters randomize cleanly on BSD macOS.
  if [[ -n "${APPLE_API_KEY:-}" && -n "${APPLE_API_KEY_ID:-}" && -n "${APPLE_API_ISSUER:-}" ]]; then
    temp_root="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
    api_key_dir="$(mktemp -d "${temp_root%/}/pamu-asc-key.XXXXXX")"
    chmod 700 "$api_key_dir"
    api_key_file="${api_key_dir}/AuthKey.p8"
    (umask 077 && printf '%s\n' "$APPLE_API_KEY" > "$api_key_file")
    export APPLE_API_KEY_PATH="$api_key_file"
    export APPLE_API_KEY="$APPLE_API_KEY_ID"
    unset APPLE_API_KEY_ID APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID
  fi
fi

(
  cd apps/desktop
  cargo tauri build \
    --config src-tauri/tauri.prebuilt.conf.json \
    --target "$target" \
    -- --locked
)

bundle_root="target/${target}/release/bundle"
apps=("$bundle_root"/macos/*.app)
dmgs=("$bundle_root"/dmg/*.dmg)
tarballs=("$bundle_root"/macos/*.app.tar.gz)
test "${#apps[@]}" -eq 1
test "${#dmgs[@]}" -eq 1
test "${#tarballs[@]}" -eq 1
test -f "${tarballs[0]}.sig"

bash scripts/packaging/doctor-macos-release.sh \
  --expected-arch "$expected_arch" \
  --tarball "${tarballs[0]}" \
  "${apps[0]}" \
  "${dmgs[0]}"

stage_dir="release-bundle/${updater_platform}"
rm -rf -- "$stage_dir"
mkdir -p "$stage_dir"
tarball_name="Pamu_${version}_${arch_label}.app.tar.gz"
dmg_name="$(basename "${dmgs[0]}")"

cp "${dmgs[0]}" "$stage_dir/$dmg_name"
cp "${tarballs[0]}" "$stage_dir/$tarball_name"
cp "${tarballs[0]}.sig" "$stage_dir/${tarball_name}.sig"
(cd "$stage_dir" && shasum -a 256 "$dmg_name" "$tarball_name" > SHA256SUMS)
