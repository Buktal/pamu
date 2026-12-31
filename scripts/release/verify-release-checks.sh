#!/usr/bin/env bash
# Verifies release tag uniqueness, passing CI Gate, and passing four-platform Desktop packages
# check runs for the target release commit. Allows bypassing only the Desktop packages gate when
# explicitly requested via `workflow_dispatch` with `draft=true`.
set -euo pipefail

GITHUB_REPOSITORY="${GITHUB_REPOSITORY:-}"
EVENT_NAME="${EVENT_NAME:-}"
RELEASE_TAG="${RELEASE_TAG:-}"
RELEASE_DRAFT="${RELEASE_DRAFT:-}"
COMMIT_SHA="${COMMIT_SHA:-}"
SKIP_PACKAGING_GATE="${SKIP_PACKAGING_GATE:-false}"

if [[ -z "$GITHUB_REPOSITORY" || -z "$EVENT_NAME" || -z "$RELEASE_TAG" || -z "$COMMIT_SHA" ]]; then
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

passed_checks="$(gh api --paginate --slurp "repos/${GITHUB_REPOSITORY}/commits/${COMMIT_SHA}/check-runs?per_page=100" \
  | jq -r '[.[].check_runs[] | select(.app.slug == "github-actions")] | group_by(.name | sub("^Desktop packages / "; ""))[] | max_by(.id) | select(.status == "completed" and .conclusion == "success") | (.name | sub("^Desktop packages / "; ""))')"

has_passing_check() {
  local target="$1"
  grep -Fxq -- "$target" <<< "$passed_checks"
}

if ! has_passing_check "CI Gate"; then
  echo "Release commit ${COMMIT_SHA} does not have a passing 'CI Gate' check run." >&2
  exit 1
fi

if [[ "$skip_packaging" == "true" ]]; then
  echo "::warning::Bypassing Desktop packages check-run gate for draft workflow_dispatch release (${RELEASE_TAG} @ ${COMMIT_SHA})." >&2
  echo "Verified tag ${RELEASE_TAG} is unused and CI Gate passed; Desktop packages gate bypassed for draft workflow_dispatch."
  exit 0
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
  echo "Release commit ${COMMIT_SHA} is missing passing Desktop packages check runs:" >&2
  for missing in "${missing_packaging_checks[@]}"; do
    echo "  - ${missing} (expected '${missing}' or '${reusable_prefix}${missing}')" >&2
  done
  exit 1
fi

echo "Verified tag ${RELEASE_TAG} is unused, CI Gate passed, and all four Desktop packages check runs passed."
