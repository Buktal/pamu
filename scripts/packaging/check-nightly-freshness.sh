#!/usr/bin/env bash
# Determines whether the scheduled nightly Desktop packages run can be skipped for HEAD.
# Writes `should_run=false` to `$GITHUB_OUTPUT` only when all four platform artifacts exist with
# `expired == false` and all four latest packaging and smoke check runs pass. Propagates unexpected
# GitHub API, parsing, or configuration failures as non-zero exit codes.
set -euo pipefail

GITHUB_REPOSITORY="${GITHUB_REPOSITORY:-}"
COMMIT_SHA="${COMMIT_SHA:-}"
GITHUB_OUTPUT="${GITHUB_OUTPUT:-}"

if [[ -z "$GITHUB_REPOSITORY" || -z "$COMMIT_SHA" || -z "$GITHUB_OUTPUT" ]]; then
  echo "Missing required environment variables: GITHUB_REPOSITORY, COMMIT_SHA, GITHUB_OUTPUT." >&2
  exit 2
fi

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

required_artifacts=(
  "pamu-windows-x64-${COMMIT_SHA}"
  "pamu-macos-arm64-${COMMIT_SHA}"
  "pamu-macos-x64-${COMMIT_SHA}"
  "pamu-ubuntu-x64-${COMMIT_SHA}"
)

for artifact in "${required_artifacts[@]}"; do
  artifacts_json="$(gh api --paginate --slurp "repos/${GITHUB_REPOSITORY}/actions/artifacts?name=${artifact}&per_page=100")"
  active_count="$(jq -r --arg name "$artifact" '[.[].artifacts[]? | select(.name == $name and .expired == false)] | length' <<< "$artifacts_json")"
  if [[ "$active_count" -eq 0 ]]; then
    echo "HEAD (${COMMIT_SHA}) is missing an active artifact for ${artifact}; running nightly build."
    echo "should_run=true" >> "$GITHUB_OUTPUT"
    exit 0
  fi
done

checks_status=0
bash "${script_dir}/../release/verify-release-checks.sh" --packaging-only || checks_status=$?

if [[ "$checks_status" -eq 0 ]]; then
  echo "HEAD (${COMMIT_SHA}) already has all four active platform package artifacts and passing packaging checks; skipping nightly build."
  echo "should_run=false" >> "$GITHUB_OUTPUT"
  exit 0
fi

if [[ "$checks_status" -eq 1 ]]; then
  echo "HEAD (${COMMIT_SHA}) is missing passing packaging or smoke checks; running nightly build."
  echo "should_run=true" >> "$GITHUB_OUTPUT"
  exit 0
fi

echo "Packaging check verification failed unexpectedly (exit ${checks_status})." >&2
exit "$checks_status"
