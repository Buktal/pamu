#!/usr/bin/env bash
# Runs the Ubuntu packaging smoke suite inside a digest-pinned `ghcr.io/buktal/pamu-smoke` container.
set -euo pipefail

smoke_image="${1:?Digest-pinned smoke image reference is required}"
package_dir="${2:?Package directory is required}"
fixtures_dir="${3:?Startup fixtures directory is required}"

if [[ "$smoke_image" != *"@sha256:"* ]]; then
  echo "Smoke image must be pinned by digest (@sha256:...): $smoke_image" >&2
  exit 1
fi

docker pull "$smoke_image"

docker run --rm \
  --mount "type=bind,src=${package_dir},dst=/package,readonly" \
  --mount "type=bind,src=${PWD}/scripts/packaging/smoke-ubuntu-package.sh,dst=/smoke.sh,readonly" \
  --mount "type=bind,src=${fixtures_dir},dst=/fixtures,readonly" \
  "$smoke_image" bash /smoke.sh
