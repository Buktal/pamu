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

mac_sign_enabled="$(printf '%s' "${PAMU_ENABLE_MAC_SIGN:-}" | tr -d '[:space:]')"
api_key_file=""
cleanup_mac_secrets() {
  if [[ -n "$api_key_file" ]]; then
    rm -f -- "$api_key_file"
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
  if [[ -n "${APPLE_API_KEY:-}" && -n "${APPLE_API_KEY_ID:-}" && -n "${APPLE_API_ISSUER:-}" ]]; then
    api_key_file="$(mktemp "${RUNNER_TEMP}/pamu-asc-key.XXXXXX.p8")"
    chmod 600 "$api_key_file"
    printf '%s\n' "$APPLE_API_KEY" > "$api_key_file"
    export APPLE_API_KEY_PATH="$api_key_file"
    export APPLE_API_KEY="$APPLE_API_KEY_ID"
    unset APPLE_API_KEY_ID APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID
  fi
fi

(
  cd apps/desktop
  npm run tauri build -- \
    --config '{"build":{"beforeBuildCommand":""}}' \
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

bash scripts/release/doctor-macos-release.sh \
  --expected-arch "$expected_arch" \
  --tarball "${tarballs[0]}" \
  "${apps[0]}" \
  "${dmgs[0]}"

stage_dir="release-bundle/${updater_platform}"
mkdir -p "$stage_dir"
tarball_name="Pamu_${version}_${arch_label}.app.tar.gz"
dmg_name="$(basename "${dmgs[0]}")"

cp "${dmgs[0]}" "$stage_dir/$dmg_name"
cp "${tarballs[0]}" "$stage_dir/$tarball_name"
cp "${tarballs[0]}.sig" "$stage_dir/${tarball_name}.sig"
(cd "$stage_dir" && shasum -a 256 "$dmg_name" "$tarball_name" > SHA256SUMS)
