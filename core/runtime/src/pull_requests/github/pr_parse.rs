//! Typed JSON parsers converting GitHub CLI (`gh pr view` / `gh pr list`) payloads into
//! normalized `PullRequestSnapshot` records with deduplicated CI checks and latest reviewer verdicts.

use std::collections::HashMap;

use serde::Deserialize;

use crate::{PullRequestError, RuntimeError};

use crate::git_delivery::PullRequestForgeKind;
use crate::pull_requests::{
    checks::{
        RawPullRequestCheck, check_group_for_status, compare_iso_timestamps,
        dedupe_and_sort_checks, rollup_check_statuses,
    },
    provider::infer_forge_kind,
    types::{
        PullRequestCheck, PullRequestCheckStatus, PullRequestMergeability,
        PullRequestReviewDecision, PullRequestReviewer, PullRequestReviewerState,
        PullRequestSnapshot, PullRequestState,
    },
};

/// Raw JSON schema for `gh pr view --json ...` and elements of `gh pr list --json ...`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GhPullRequestJson {
    number: u64,
    url: String,
    title: String,
    state: String,
    #[serde(default)]
    is_draft: bool,
    base_ref_name: String,
    head_ref_name: String,
    #[serde(default)]
    head_repository_owner: Option<GhActorJson>,
    #[serde(default)]
    is_cross_repository: Option<bool>,
    #[serde(default)]
    author: Option<GhActorJson>,
    #[serde(default)]
    review_decision: Option<String>,
    #[serde(default)]
    reviews: Vec<GhReviewJson>,
    #[serde(default)]
    latest_reviews: Vec<GhReviewJson>,
    #[serde(default)]
    status_check_rollup: Vec<GhCheckJson>,
    #[serde(default)]
    mergeable: Option<String>,
    #[serde(default)]
    merge_state_status: Option<String>,
    #[serde(default)]
    additions: u32,
    #[serde(default)]
    deletions: u32,
    #[serde(default)]
    changed_files: u32,
    #[serde(default)]
    updated_at: String,
}

#[derive(Deserialize)]
struct GhActorJson {
    #[serde(default)]
    login: Option<String>,
    #[serde(default)]
    name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GhReviewJson {
    #[serde(default)]
    author: Option<GhActorJson>,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    submitted_at: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GhCheckJson {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    context: Option<String>,
    #[serde(default)]
    workflow_name: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    conclusion: Option<String>,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    details_url: Option<String>,
    #[serde(default)]
    target_url: Option<String>,
    #[serde(default)]
    started_at: Option<String>,
    #[serde(default)]
    completed_at: Option<String>,
    #[serde(default)]
    is_required: Option<bool>,
}

/// Parses a single `gh pr view --json ...` JSON document into a normalized `PullRequestSnapshot`.
pub fn parse_gh_pr_view_json(
    host: &str,
    repository_key: &str,
    json: &str,
    fetched_at: i64,
) -> Result<PullRequestSnapshot, RuntimeError> {
    let raw: GhPullRequestJson = serde_json::from_str(json.trim()).map_err(|error| {
        RuntimeError::PullRequest(PullRequestError::CommandFailed(format!(
            "Failed to parse gh pr view JSON: {error}"
        )))
    })?;
    Ok(convert_gh_pr_json(host, repository_key, raw, fetched_at))
}

/// Parses a `gh pr list --json ...` JSON array into normalized `PullRequestSnapshot` records.
pub fn parse_gh_pr_list_json(
    host: &str,
    repository_key: &str,
    json: &str,
    fetched_at: i64,
) -> Result<Vec<PullRequestSnapshot>, RuntimeError> {
    let items: Vec<GhPullRequestJson> = serde_json::from_str(json.trim()).map_err(|error| {
        RuntimeError::PullRequest(PullRequestError::CommandFailed(format!(
            "Failed to parse gh pr list JSON: {error}"
        )))
    })?;
    Ok(items
        .into_iter()
        .map(|raw| convert_gh_pr_json(host, repository_key, raw, fetched_at))
        .collect())
}

/// Converts one deserialized `gh` pull request object into Pamu's `PullRequestSnapshot` DTO.
fn convert_gh_pr_json(
    host: &str,
    repository_key: &str,
    raw: GhPullRequestJson,
    fetched_at: i64,
) -> PullRequestSnapshot {
    let state = parse_gh_pr_state(&raw.state, raw.is_draft);
    let review_decision = parse_gh_review_decision(raw.review_decision.as_deref());
    let mergeability = parse_gh_mergeability(raw.mergeable.as_deref());
    let reviewers = collect_latest_reviewers(&raw.latest_reviews, &raw.reviews);
    let raw_checks: Vec<RawPullRequestCheck> = raw
        .status_check_rollup
        .into_iter()
        .enumerate()
        .filter_map(|(sequence, check)| convert_gh_check(check, sequence))
        .collect();
    let checks = dedupe_and_sort_checks(raw_checks);
    let check_statuses: Vec<PullRequestCheckStatus> =
        checks.iter().map(|check| check.status).collect();
    let checks_state = rollup_check_statuses(&check_statuses);

    let normalized_host = host.trim().to_ascii_lowercase();
    let forge_kind = match infer_forge_kind(&normalized_host) {
        PullRequestForgeKind::GitHub => PullRequestForgeKind::GitHub,
        _ => PullRequestForgeKind::GitHubEnterprise,
    };

    PullRequestSnapshot {
        forge_kind,
        host: normalized_host,
        repository_key: repository_key.trim().to_string(),
        number: raw.number,
        url: raw.url,
        title: raw.title,
        state,
        is_draft: raw.is_draft || state == PullRequestState::Draft,
        head_branch: raw.head_ref_name,
        head_owner: raw
            .head_repository_owner
            .and_then(|owner| owner.login)
            .map(|login| login.trim().to_string())
            .filter(|login| !login.is_empty()),
        is_cross_repository: raw.is_cross_repository,
        base_branch: raw.base_ref_name,
        author_login: raw.author.and_then(|actor| actor.login),
        review_decision,
        reviewers,
        checks_state,
        checks,
        mergeability,
        merge_state_status: raw.merge_state_status.filter(|s| !s.trim().is_empty()),
        additions: raw.additions,
        deletions: raw.deletions,
        changed_files: raw.changed_files,
        updated_at: raw.updated_at,
        fetched_at,
    }
}

/// Maps GitHub PR `state` + `isDraft` fields to `PullRequestState`.
fn parse_gh_pr_state(state: &str, is_draft: bool) -> PullRequestState {
    match state.trim().to_ascii_uppercase().as_str() {
        "MERGED" => PullRequestState::Merged,
        "CLOSED" => PullRequestState::Closed,
        _ if is_draft => PullRequestState::Draft,
        _ => PullRequestState::Open,
    }
}

/// Maps GitHub GraphQL `reviewDecision` values to `PullRequestReviewDecision`.
fn parse_gh_review_decision(raw: Option<&str>) -> PullRequestReviewDecision {
    match raw
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_uppercase()
        .as_str()
    {
        "APPROVED" => PullRequestReviewDecision::Approved,
        "CHANGES_REQUESTED" => PullRequestReviewDecision::ChangesRequested,
        "REVIEW_REQUIRED" => PullRequestReviewDecision::ReviewRequired,
        _ => PullRequestReviewDecision::None,
    }
}

/// Maps GitHub GraphQL `mergeable` values to `PullRequestMergeability`.
fn parse_gh_mergeability(raw: Option<&str>) -> PullRequestMergeability {
    match raw
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_uppercase()
        .as_str()
    {
        "MERGEABLE" => PullRequestMergeability::Mergeable,
        "CONFLICTING" => PullRequestMergeability::Conflicting,
        _ => PullRequestMergeability::Unknown,
    }
}

/// Deduplicates reviewers by login, preferring `latestReviews` when populated and keeping latest verdict.
fn collect_latest_reviewers(
    latest_reviews: &[GhReviewJson],
    all_reviews: &[GhReviewJson],
) -> Vec<PullRequestReviewer> {
    let source = if !latest_reviews.is_empty() {
        latest_reviews
    } else {
        all_reviews
    };
    let mut by_login: HashMap<String, PullRequestReviewer> = HashMap::new();
    for review in source {
        let Some(actor) = review.author.as_ref() else {
            continue;
        };
        let Some(login) = actor
            .login
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let state = parse_gh_reviewer_state(review.state.as_deref());
        let reviewer = PullRequestReviewer {
            login: login.to_string(),
            name: actor.name.clone().filter(|s| !s.trim().is_empty()),
            state,
            submitted_at: review.submitted_at.clone().filter(|s| !s.trim().is_empty()),
        };
        let key = login.to_ascii_lowercase();
        let replace = match by_login.get(&key) {
            None => true,
            Some(existing) => match (
                reviewer.submitted_at.as_deref(),
                existing.submitted_at.as_deref(),
            ) {
                (Some(new_ts), Some(old_ts)) => compare_iso_timestamps(new_ts, old_ts).is_ge(),
                (Some(_), None) => true,
                (None, Some(_)) => false,
                (None, None) => true,
            },
        };
        if replace {
            by_login.insert(key, reviewer);
        }
    }
    let mut out: Vec<PullRequestReviewer> = by_login.into_values().collect();
    out.sort_by(|left, right| {
        left.login
            .to_ascii_lowercase()
            .cmp(&right.login.to_ascii_lowercase())
    });
    out
}

/// Maps GitHub review state strings to `PullRequestReviewerState`.
fn parse_gh_reviewer_state(raw: Option<&str>) -> PullRequestReviewerState {
    match raw
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_uppercase()
        .as_str()
    {
        "APPROVED" => PullRequestReviewerState::Approved,
        "CHANGES_REQUESTED" => PullRequestReviewerState::ChangesRequested,
        "DISMISSED" => PullRequestReviewerState::Dismissed,
        "PENDING" => PullRequestReviewerState::Pending,
        _ => PullRequestReviewerState::Commented,
    }
}

/// Converts one `CheckRun` or `StatusContext` entry from `statusCheckRollup` into `RawPullRequestCheck`.
fn convert_gh_check(raw: GhCheckJson, sequence: usize) -> Option<RawPullRequestCheck> {
    let name = raw
        .name
        .or(raw.context)
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())?;
    let status = resolve_gh_check_status(
        raw.status.as_deref(),
        raw.conclusion.as_deref(),
        raw.state.as_deref(),
    );
    let workflow_name = raw
        .workflow_name
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let details_url = raw
        .details_url
        .or(raw.target_url)
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let timestamp = raw
        .completed_at
        .clone()
        .or_else(|| raw.started_at.clone())
        .filter(|value| !value.trim().is_empty());

    Some(RawPullRequestCheck {
        check: PullRequestCheck {
            name,
            workflow_name: workflow_name.clone(),
            status,
            group: check_group_for_status(status),
            description: raw
                .description
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
            details_url,
            is_required: raw.is_required.unwrap_or(false),
            started_at: raw.started_at.filter(|value| !value.trim().is_empty()),
            completed_at: raw.completed_at.filter(|value| !value.trim().is_empty()),
        },
        workflow_name,
        timestamp,
        sequence,
    })
}

/// Resolves a `CheckRun` `(status, conclusion)` or `StatusContext` `state` into `PullRequestCheckStatus`.
fn resolve_gh_check_status(
    status: Option<&str>,
    conclusion: Option<&str>,
    context_state: Option<&str>,
) -> PullRequestCheckStatus {
    if let Some(concl) = conclusion.map(str::trim).filter(|s| !s.is_empty()) {
        return match concl.to_ascii_uppercase().as_str() {
            "SUCCESS" => PullRequestCheckStatus::Success,
            "FAILURE" | "STARTUP_FAILURE" => PullRequestCheckStatus::Failure,
            "CANCELLED" | "STALE" => PullRequestCheckStatus::Cancelled,
            "TIMED_OUT" => PullRequestCheckStatus::TimedOut,
            "ACTION_REQUIRED" => PullRequestCheckStatus::ActionRequired,
            "NEUTRAL" => PullRequestCheckStatus::Neutral,
            "SKIPPED" => PullRequestCheckStatus::Skipped,
            _ => PullRequestCheckStatus::Pending,
        };
    }
    if let Some(run_status) = status.map(str::trim).filter(|s| !s.is_empty()) {
        return match run_status.to_ascii_uppercase().as_str() {
            "IN_PROGRESS" => PullRequestCheckStatus::InProgress,
            "QUEUED" | "WAITING" | "REQUESTED" => PullRequestCheckStatus::Queued,
            "COMPLETED" => PullRequestCheckStatus::Success,
            _ => PullRequestCheckStatus::Pending,
        };
    }
    match context_state
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_uppercase()
        .as_str()
    {
        "SUCCESS" => PullRequestCheckStatus::Success,
        "FAILURE" | "ERROR" => PullRequestCheckStatus::Failure,
        "EXPECTED" | "PENDING" => PullRequestCheckStatus::Pending,
        _ => PullRequestCheckStatus::Pending,
    }
}
