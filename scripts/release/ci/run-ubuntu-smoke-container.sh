#!/usr/bin/env bash
# Runs the Ubuntu packaging smoke suite inside a prebuilt `ghcr.io/buktal/pamu-smoke` container.
# Falls back to building `docker/smoke.Dockerfile` locally only when the remote image has not yet
# been published to GHCR (for example on a bootstrap pull request).
set -euo pipefail

ubuntu_release="${1:?Ubuntu release (e.g. 24.04 or 26.04) is required}"
smoke_image="${2:?Prebuilt smoke image reference is required}"
package_dir="${3:?Package directory is required}"
fixtures_dir="${4:?Startup fixtures directory is required}"

resolved_image="$smoke_image"
if ! docker pull "$smoke_image"; then
  if [[ "$smoke_image" == *"@sha256:"* ]]; then
    echo "Pinned smoke image failed to pull: $smoke_image" >&2
    exit 1
  fi
  echo "Prebuilt image $smoke_image is not published yet; building docker/smoke.Dockerfile locally for Ubuntu $ubuntu_release."
  resolved_image="pamu-smoke-local:ubuntu-${ubuntu_release}"
  docker build \
    --file docker/smoke.Dockerfile \
    --build-arg "UBUNTU_RELEASE=${ubuntu_release}" \
    --tag "$resolved_image" \
    .
fi

docker run --rm \
  --mount "type=bind,src=${package_dir},dst=/package,readonly" \
  --mount "type=bind,src=${PWD}/scripts/release/smoke-ubuntu-package.sh,dst=/smoke.sh,readonly" \
  --mount "type=bind,src=${fixtures_dir},dst=/fixtures,readonly" \
  "$resolved_image" bash /smoke.sh
