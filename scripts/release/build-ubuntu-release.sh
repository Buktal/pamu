#!/usr/bin/env bash
# Builds and stages Ubuntu .deb and signed .AppImage release artifacts using prebuilt frontend assets.
set -euo pipefail
shopt -s nullglob

target="${1:?Rust target triple is required}"

test -s apps/desktop/dist/index.html
test -s apps/desktop/.stage/providers/claude-bridge.mjs

(
  cd apps/desktop
  cargo tauri build \
    --config src-tauri/tauri.prebuilt.conf.json \
    --target "$target" \
    -- --locked
)

bundle_root="target/${target}/release/bundle"
debs=("$bundle_root"/deb/*.deb)
appimages=("$bundle_root"/appimage/*.AppImage)
test "${#debs[@]}" -eq 1
test "${#appimages[@]}" -eq 1
test -x "${appimages[0]}"
test -f "${appimages[0]}.sig"

stage_dir="release-bundle/linux-x86_64"
rm -rf -- "$stage_dir"
mkdir -p "$stage_dir"
deb_name="$(basename "${debs[0]}")"
appimage_name="$(basename "${appimages[0]}")"

cp "${debs[0]}" "$stage_dir/$deb_name"
cp "${appimages[0]}" "$stage_dir/$appimage_name"
cp "${appimages[0]}.sig" "$stage_dir/${appimage_name}.sig"
(cd "$stage_dir" && sha256sum "$deb_name" "$appimage_name" > SHA256SUMS)
