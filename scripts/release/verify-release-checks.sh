#!/usr/bin/env bash
# Verifies release tag uniqueness, passing CI Gate, and passing four-platform Desktop packages
# check runs for the target commit. Supports `--packaging-only` to verify only the four
# Desktop packages and Ubuntu smoke check runs (used by nightly preflight). Allows bypassing only
# the Desktop packages gate in release mode when explicitly requested via `workflow_dispatch` with
# `draft=true`. Exits 1 when a required gate check fails, and exits 2 on usage, configuration, or
# GitHub API / JSON parsing errors.
set -euo pipefail

packaging_only="false"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --packaging-only)
      packaging_only="true"
      shift
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

GITHUB_REPOSITORY="${GITHUB_REPOSITORY:-}"
EVENT_NAME="${EVENT_NAME:-}"
RELEASE_TAG="${RELEASE_TAG:-}"
RELEASE_DRAFT="${RELEASE_DRAFT:-}"
COMMIT_SHA="${COMMIT_SHA:-}"
SKIP_PACKAGING_GATE="${SKIP_PACKAGING_GATE:-false}"

if [[ -z "$GITHUB_REPOSITORY" || -z "$COMMIT_SHA" ]]; then
  echo "Missing required environment variables: GITHUB_REPOSITORY, COMMIT_SHA." >&2
  exit 2
fi

skip_packaging="false"
if [[ "$packaging_only" == "false" ]]; then
  if [[ -z "$EVENT_NAME" || -z "$RELEASE_TAG" ]]; then
    echo "Missing required environment variables: GITHUB_REPOSITORY, EVENT_NAME, RELEASE_TAG, COMMIT_SHA." >&2
    exit 1
  fi

  case "$RELEASE_DRAFT" in
    "true"|"false") ;;
    *)
      echo "Invalid RELEASE_DRAFT value \"${RELEASE_DRAFT}\"; expected \"true\" or \"false\"." >&2
      exit 1
      ;;
  esac

  case "$SKIP_PACKAGING_GATE" in
    ""|"false")
      skip_packaging="false"
      ;;
    "true")
      skip_packaging="true"
      ;;
    *)
      echo "Invalid SKIP_PACKAGING_GATE value \"${SKIP_PACKAGING_GATE}\"; expected \"true\" or \"false\"." >&2
      exit 1
      ;;
  esac

  if [[ "$skip_packaging" == "true" ]]; then
    if [[ "$EVENT_NAME" != "workflow_dispatch" || "$RELEASE_DRAFT" != "true" ]]; then
      echo "skip_packaging_gate=true is only permitted for workflow_dispatch runs with draft=true (event=${EVENT_NAME}, draft=${RELEASE_DRAFT})." >&2
      exit 1
    fi
  fi

  if gh release view "$RELEASE_TAG" --repo "$GITHUB_REPOSITORY" >/dev/null 2>&1; then
    echo "A GitHub Release with tag ${RELEASE_TAG} already exists." >&2
    exit 1
  fi
fi

if ! check_runs_json="$(gh api --paginate --slurp "repos/${GITHUB_REPOSITORY}/commits/${COMMIT_SHA}/check-runs?per_page=100")"; then
  echo "Failed to query GitHub Actions check runs for ${COMMIT_SHA}." >&2
  exit 2
fi

if ! passed_checks="$(jq -r '[.[].check_runs[] | select(.app.slug == "github-actions")] | group_by(.name | sub("^Desktop packages / "; ""))[] | max_by(.id) | select(.status == "completed" and .conclusion == "success") | (.name | sub("^Desktop packages / "; ""))' <<< "$check_runs_json")"; then
  echo "Failed to parse GitHub Actions check runs for ${COMMIT_SHA}." >&2
  exit 2
fi

has_passing_check() {
  local target="$1"
  grep -Fxq -- "$target" <<< "$passed_checks"
}

if [[ "$packaging_only" == "false" ]]; then
  if ! has_passing_check "CI Gate"; then
    echo "Release commit ${COMMIT_SHA} does not have a passing 'CI Gate' check run." >&2
    exit 1
  fi

  if [[ "$skip_packaging" == "true" ]]; then
    echo "::warning::Bypassing Desktop packages check-run gate for draft workflow_dispatch release (${RELEASE_TAG} @ ${COMMIT_SHA})." >&2
    echo "Verified tag ${RELEASE_TAG} is unused and CI Gate passed; Desktop packages gate bypassed for draft workflow_dispatch."
    exit 0
  fi
fi

reusable_prefix="Desktop packages / "
required_packaging_checks=(
  "Package windows-x64"
  "Package macos (arm64 + x64)"
  "Package ubuntu-x64"
  "Smoke Ubuntu (24.04 + 26.04)"
)

missing_packaging_checks=()
for check_name in "${required_packaging_checks[@]}"; do
  if ! has_passing_check "$check_name"; then
    missing_packaging_checks+=("$check_name")
  fi
done

if [[ "${#missing_packaging_checks[@]}" -gt 0 ]]; then
  if [[ "$packaging_only" == "true" ]]; then
    echo "Commit ${COMMIT_SHA} is missing passing Desktop packages check runs:" >&2
  else
    echo "Release commit ${COMMIT_SHA} is missing passing Desktop packages check runs:" >&2
  fi
  for missing in "${missing_packaging_checks[@]}"; do
    echo "  - ${missing} (expected '${missing}' or '${reusable_prefix}${missing}')" >&2
  done
  exit 1
fi

if [[ "$packaging_only" == "true" ]]; then
  echo "Verified all four Desktop packages check runs passed for ${COMMIT_SHA}."
else
  echo "Verified tag ${RELEASE_TAG} is unused, CI Gate passed, and all four Desktop packages check runs passed."
fi
