#!/usr/bin/env bash
# Release workflow publish helper (`prepare` and `publish` subcommands).
# Verifies per-platform checksums, builds release notes + latest.json, and publishes the GitHub Release.
set -euo pipefail
shopt -s nullglob

mode="${1:-}"

case "$mode" in
  prepare)
    tag="${RELEASE_TAG:?RELEASE_TAG is required}"
    version="${RELEASE_VERSION:?RELEASE_VERSION is required}"
    pub_date="${RELEASE_PUB_DATE:?RELEASE_PUB_DATE is required}"
    repo="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
    xtask_bin="${PAMU_XTASK_BIN:?PAMU_XTASK_BIN is required}"

    for platform in darwin-aarch64 darwin-x86_64 linux-x86_64 windows-x86_64; do
      (cd "release-artifacts/$platform" && sha256sum -c SHA256SUMS)
    done

    # Build structured Markdown release notes shared between `latest.json` and the GitHub Release body.
    "$xtask_bin" generate-release-notes \
      --tag "$tag" \
      --output release-notes.md

    rm -rf -- release-publish
    mkdir -p release-publish
    "$xtask_bin" build-update-manifest \
      --version "$version" \
      --pub-date "$pub_date" \
      --base-url "https://github.com/${repo}/releases/download/${tag}" \
      --artifacts-dir release-artifacts \
      --output release-publish/latest.json \
      --notes-file release-notes.md

    for platform in darwin-aarch64 darwin-x86_64 linux-x86_64 windows-x86_64; do
      for file in "release-artifacts/$platform"/*; do
        base="$(basename "$file")"
        if [[ "$base" == "SHA256SUMS" ]]; then
          continue
        fi
        if [[ -e "release-publish/$base" ]]; then
          echo "Duplicate release asset detected: $base" >&2
          exit 1
        fi
        cp "$file" "release-publish/$base"
      done
    done

    (cd release-publish && LC_ALL=C sha256sum -- * > ../SHA256SUMS.combined)
    mv SHA256SUMS.combined release-publish/SHA256SUMS
    ;;

  publish)
    tag="${RELEASE_TAG:?RELEASE_TAG is required}"
    version="${RELEASE_VERSION:?RELEASE_VERSION is required}"
    draft="${RELEASE_DRAFT:-true}"
    commit_sha="${RELEASE_COMMIT_SHA:?RELEASE_COMMIT_SHA is required}"

    args=(
      release create "$tag"
      release-publish/*
      --target "$commit_sha"
      --title "Pamu $tag"
      --notes-file release-notes.md
    )
    if [[ "$draft" == "true" ]]; then
      args+=(--draft)
    fi
    if [[ "${version%%+*}" == *-* ]]; then
      args+=(--prerelease)
    fi
    gh "${args[@]}"
    ;;

  *)
    echo "Usage: $0 <prepare|publish>" >&2
    exit 1
    ;;
esac
