#!/usr/bin/env bash
# Release workflow preflight helper (`resolve` and `verify-ci-gate` subcommands).
# Resolves release tag/version/commit metadata and verifies a passing `CI Gate` check run.
set -euo pipefail

mode="${1:-}"

case "$mode" in
  resolve)
    if [[ "${EVENT_NAME:?EVENT_NAME is required}" == "workflow_dispatch" ]]; then
      tag="${INPUT_TAG:?INPUT_TAG is required for workflow_dispatch}"
      draft="${INPUT_DRAFT:-true}"
    else
      tag="${REF_NAME:?REF_NAME is required for tag push}"
      draft="false"
    fi

    if [[ ! "$tag" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$ ]]; then
      echo "Release tag must match v<semver>, received: $tag" >&2
      exit 1
    fi

    head_sha="$(git rev-parse HEAD)"
    if [[ "$EVENT_NAME" == "workflow_dispatch" ]] && git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
      tag_sha="$(git rev-list -n 1 "refs/tags/$tag")"
      if [[ "$tag_sha" != "$head_sha" ]]; then
        echo "Tag $tag already exists at $tag_sha, which differs from checked-out commit $head_sha" >&2
        exit 1
      fi
    fi

    version="${tag#v}"
    pub_date="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"

    {
      echo "tag=$tag"
      echo "version=$version"
      echo "draft=$draft"
      echo "pub_date=$pub_date"
      echo "commit_sha=$head_sha"
    } >> "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
    ;;

  verify-ci-gate)
    repo="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
    commit_sha="${COMMIT_SHA:?COMMIT_SHA is required}"
    passed_count="$(gh api --paginate "repos/${repo}/commits/${commit_sha}/check-runs?check_name=CI%20Gate&per_page=100" \
      --jq '[.check_runs[] | select(.name == "CI Gate" and .status == "completed" and .conclusion == "success")] | length' \
      | awk '{s += $1} END {print s + 0}')"
    if [[ "$passed_count" -lt 1 ]]; then
      echo "Release commit ${commit_sha} does not have a passing 'CI Gate' check run." >&2
      exit 1
    fi
    echo "Verified passing CI Gate check run for ${commit_sha} (count: ${passed_count})."
    ;;

  *)
    echo "Usage: $0 <resolve|verify-ci-gate>" >&2
    exit 1
    ;;
esac
