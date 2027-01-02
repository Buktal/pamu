//! Typed JSON parsers converting GitLab REST API merge-request, project, and approval payloads
//! into normalized `PullRequestSnapshot` records with `PullRequestForgeKind::GitLab`.

use std::collections::HashMap;

use serde::Deserialize;

use crate::{
    PullRequestError, RuntimeError,
    git_delivery::PullRequestForgeKind,
    pull_requests::{
        checks::{compare_iso_timestamps, rollup_check_statuses},
        types::{
            PullRequestCheck, PullRequestCheckStatus, PullRequestMergeability,
            PullRequestReviewDecision, PullRequestReviewer, PullRequestReviewerState,
            PullRequestSnapshot, PullRequestState,
        },
    },
};

/// Minimal GitLab project response used to resolve numeric `project_id` for cross-fork MRs.
#[derive(Clone, Debug, Deserialize)]
pub struct GitLabProjectJson {
    pub id: u64,
}

/// GitLab user object embedded in merge request author, reviewer, approval, and note records.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct GitLabUserJson {
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
}

/// Head pipeline reference embedded in a GitLab merge request detail payload.
#[derive(Clone, Debug, Deserialize)]
pub struct GitLabPipelineRefJson {
    pub id: u64,
    #[serde(default)]
    pub project_id: Option<u64>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub web_url: Option<String>,
}

/// Raw GitLab REST API merge-request object (`GET /projects/:id/merge_requests[/:iid]`).
#[derive(Clone, Debug, Deserialize)]
pub struct GitLabMergeRequestJson {
    pub iid: u64,
    pub web_url: String,
    pub title: String,
    pub state: String,
    #[serde(default)]
    pub draft: Option<bool>,
    #[serde(default)]
    pub work_in_progress: Option<bool>,
    pub source_branch: String,
    pub target_branch: String,
    #[serde(default)]
    pub source_project_id: Option<u64>,
    #[serde(default)]
    pub target_project_id: Option<u64>,
    #[serde(default)]
    pub author: Option<GitLabUserJson>,
    #[serde(default)]
    pub reviewers: Vec<GitLabUserJson>,
    #[serde(default)]
    pub has_conflicts: Option<bool>,
    #[serde(default)]
    pub merge_status: Option<String>,
    #[serde(default)]
    pub detailed_merge_status: Option<String>,
    #[serde(default)]
    pub changes_count: Option<serde_json::Value>,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub head_pipeline: Option<GitLabPipelineRefJson>,
    #[serde(default)]
    pub pipeline: Option<GitLabPipelineRefJson>,
}

impl GitLabMergeRequestJson {
    /// Returns the most relevant pipeline reference attached to this merge request.
    pub fn effective_pipeline(&self) -> Option<&GitLabPipelineRefJson> {
        self.head_pipeline.as_ref().or(self.pipeline.as_ref())
    }

    /// Returns whether this merge request is marked as a draft (`draft`, `work_in_progress`, or title prefix).
    pub fn is_draft(&self) -> bool {
        if self.draft.unwrap_or(false) || self.work_in_progress.unwrap_or(false) {
            return true;
        }
        let lower = self.title.trim_start().to_ascii_lowercase();
        lower.starts_with("draft:") || lower.starts_with("wip:") || lower.starts_with("[wip]")
    }

    /// Returns whether this merge request is positively confirmed to originate from the target
    /// repository itself (`source_project_id` and `target_project_id` are both present and equal).
    pub fn is_same_project(&self) -> bool {
        matches!(
            (self.source_project_id, self.target_project_id),
            (Some(source), Some(target)) if source == target
        )
    }
}

/// Raw GitLab merge-request approval entry inside `/approvals`.
#[derive(Clone, Debug, Deserialize)]
pub struct GitLabApprovalEntryJson {
    #[serde(default)]
    pub user: Option<GitLabUserJson>,
}

/// Raw GitLab REST API approval summary (`GET /projects/:id/merge_requests/:iid/approvals`).
#[derive(Clone, Debug, Default, Deserialize)]
pub struct GitLabApprovalsJson {
    #[serde(default)]
    pub approved: Option<bool>,
    #[serde(default)]
    pub approvals_required: Option<u32>,
    #[serde(default)]
    pub approvals_before_merge: Option<u32>,
    #[serde(default)]
    pub approvals_left: Option<u32>,
    #[serde(default)]
    pub approved_by: Vec<GitLabApprovalEntryJson>,
}

/// Parses a `GET /projects/:id` JSON response and returns its numeric project ID.
pub fn parse_gitlab_project_id_json(json: &str) -> Result<u64, RuntimeError> {
    let project: GitLabProjectJson = serde_json::from_str(json.trim()).map_err(|error| {
        RuntimeError::PullRequest(PullRequestError::CommandFailed(format!(
            "Failed to parse GitLab project JSON: {error}"
        )))
    })?;
    if project.id == 0 {
        return Err(RuntimeError::PullRequest(PullRequestError::CommandFailed(
            "GitLab project response returned invalid project ID 0".into(),
        )));
    }
    Ok(project.id)
}

/// Parses a `GET /projects/:id/merge_requests` JSON array.
pub fn parse_gitlab_mr_list_json(json: &str) -> Result<Vec<GitLabMergeRequestJson>, RuntimeError> {
    serde_json::from_str(json.trim()).map_err(|error| {
        RuntimeError::PullRequest(PullRequestError::CommandFailed(format!(
            "Failed to parse GitLab merge request list JSON: {error}"
        )))
    })
}

/// Parses a single GitLab merge request JSON payload (`GET` or `POST`).
pub fn parse_gitlab_mr_detail_json(json: &str) -> Result<GitLabMergeRequestJson, RuntimeError> {
    serde_json::from_str(json.trim()).map_err(|error| {
        RuntimeError::PullRequest(PullRequestError::CommandFailed(format!(
            "Failed to parse GitLab merge request JSON: {error}"
        )))
    })
}

/// Parses a `GET /projects/:id/merge_requests/:iid/approvals` JSON payload.
pub fn parse_gitlab_approvals_json(json: &str) -> Result<GitLabApprovalsJson, RuntimeError> {
    serde_json::from_str(json.trim()).map_err(|error| {
        RuntimeError::PullRequest(PullRequestError::CommandFailed(format!(
            "Failed to parse GitLab approvals JSON: {error}"
        )))
    })
}

/// Selects the highest-priority merge request matching `source_branch` and optional `source_project_id`.
pub fn select_best_gitlab_mr(
    mut candidates: Vec<GitLabMergeRequestJson>,
    source_branch: &str,
    expected_source_project_id: Option<u64>,
    open_only: bool,
) -> Option<GitLabMergeRequestJson> {
    candidates.retain(|mr| {
        if mr.source_branch != source_branch {
            return false;
        }
        let state = parse_gitlab_mr_state(&mr.state, mr.is_draft());
        if open_only && !state.is_open() {
            return false;
        }
        if let Some(expected_id) = expected_source_project_id
            && mr.source_project_id != Some(expected_id)
        {
            return false;
        }
        true
    });

    candidates.sort_by(|left, right| {
        mr_state_priority(parse_gitlab_mr_state(&left.state, left.is_draft()))
            .cmp(&mr_state_priority(parse_gitlab_mr_state(
                &right.state,
                right.is_draft(),
            )))
            .then_with(|| compare_iso_timestamps(&right.updated_at, &left.updated_at))
            .then_with(|| right.iid.cmp(&left.iid))
    });
    candidates.into_iter().next()
}

/// Converts hydrated GitLab MR, approvals, and deduplicated checks into a `PullRequestSnapshot`.
pub fn build_gitlab_snapshot(
    host: &str,
    repository_key: &str,
    mr: &GitLabMergeRequestJson,
    approvals: Option<&GitLabApprovalsJson>,
    checks: Vec<PullRequestCheck>,
    fetched_at: i64,
) -> PullRequestSnapshot {
    let is_draft = mr.is_draft();
    let state = parse_gitlab_mr_state(&mr.state, is_draft);
    let review_decision = derive_gitlab_review_decision(mr, approvals);
    let reviewers = collect_gitlab_reviewers(mr, approvals);
    let mergeability = parse_gitlab_mergeability(mr);
    let check_statuses: Vec<PullRequestCheckStatus> = checks.iter().map(|c| c.status).collect();
    let checks_state = rollup_check_statuses(&check_statuses);

    let normalized_repo_key = repository_key.trim();
    // Populate `head_owner` strictly when source and target project IDs match so PR checkout
    // refuses `refs/heads/<head_branch>` fallback for cross-repo forks and unknown-project MRs.
    let head_owner = mr
        .is_same_project()
        .then(|| {
            normalized_repo_key
                .split('/')
                .next()
                .unwrap_or("")
                .to_string()
        })
        .filter(|owner| !owner.is_empty());

    PullRequestSnapshot {
        forge_kind: PullRequestForgeKind::GitLab,
        host: host.trim().to_ascii_lowercase(),
        repository_key: normalized_repo_key.to_string(),
        number: mr.iid,
        url: mr.web_url.clone(),
        title: mr.title.clone(),
        state,
        is_draft: is_draft || state == PullRequestState::Draft,
        head_branch: mr.source_branch.clone(),
        head_owner,
        is_cross_repository: mr
            .source_project_id
            .zip(mr.target_project_id)
            .map(|(source, target)| source != target),
        base_branch: mr.target_branch.clone(),
        author_login: mr
            .author
            .as_ref()
            .and_then(|u| u.username.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        review_decision,
        reviewers,
        checks_state,
        checks,
        mergeability,
        merge_state_status: mr
            .detailed_merge_status
            .clone()
            .or_else(|| mr.merge_status.clone())
            .filter(|s| !s.trim().is_empty()),
        additions: 0,
        deletions: 0,
        changed_files: parse_changes_count(mr.changes_count.as_ref()),
        updated_at: mr.updated_at.clone(),
        fetched_at,
    }
}

/// Maps GitLab MR `state` (`opened`, `locked`, `merged`, `closed`) and draft flag to `PullRequestState`.
fn parse_gitlab_mr_state(state: &str, is_draft: bool) -> PullRequestState {
    match state.trim().to_ascii_lowercase().as_str() {
        "merged" => PullRequestState::Merged,
        "closed" => PullRequestState::Closed,
        _ if is_draft => PullRequestState::Draft,
        _ => PullRequestState::Open,
    }
}

/// Ranks open/draft merge requests ahead of merged and closed ones during branch lookup.
const fn mr_state_priority(state: PullRequestState) -> u8 {
    match state {
        PullRequestState::Open | PullRequestState::Draft => 0,
        PullRequestState::Merged => 1,
        PullRequestState::Closed => 2,
    }
}

/// Maps GitLab `has_conflicts`, `detailed_merge_status`, and `merge_status` to `PullRequestMergeability`.
fn parse_gitlab_mergeability(mr: &GitLabMergeRequestJson) -> PullRequestMergeability {
    if mr.has_conflicts.unwrap_or(false) {
        return PullRequestMergeability::Conflicting;
    }
    if let Some(detailed) = mr.detailed_merge_status.as_deref() {
        match detailed.trim().to_ascii_lowercase().as_str() {
            "conflict" => return PullRequestMergeability::Conflicting,
            "mergeable" => return PullRequestMergeability::Mergeable,
            _ => {}
        }
    }
    match mr
        .merge_status
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "can_be_merged" => PullRequestMergeability::Mergeable,
        "cannot_be_merged" => PullRequestMergeability::Conflicting,
        _ => PullRequestMergeability::Unknown,
    }
}

/// Derives aggregate `PullRequestReviewDecision` from GitLab `detailed_merge_status`, approvals, and reviewers.
fn derive_gitlab_review_decision(
    mr: &GitLabMergeRequestJson,
    approvals: Option<&GitLabApprovalsJson>,
) -> PullRequestReviewDecision {
    if let Some(detailed) = mr.detailed_merge_status.as_deref()
        && detailed.eq_ignore_ascii_case("requested_changes")
    {
        return PullRequestReviewDecision::ChangesRequested;
    }
    if let Some(app) = approvals {
        let required = app
            .approvals_required
            .or(app.approvals_before_merge)
            .unwrap_or(0);
        if app.approved.unwrap_or(false)
            || (app.approvals_left == Some(0) && (required > 0 || !app.approved_by.is_empty()))
            || (!app.approved_by.is_empty() && app.approvals_left.is_none())
        {
            return PullRequestReviewDecision::Approved;
        }
        if app.approvals_left.is_some_and(|left| left > 0) {
            return PullRequestReviewDecision::ReviewRequired;
        }
    }
    if let Some(detailed) = mr.detailed_merge_status.as_deref()
        && detailed.eq_ignore_ascii_case("not_approved")
    {
        return PullRequestReviewDecision::ReviewRequired;
    }
    if !mr.reviewers.is_empty() {
        return PullRequestReviewDecision::ReviewRequired;
    }
    PullRequestReviewDecision::None
}

/// Merges GitLab approvers and assigned reviewers into a deduplicated alphabetically sorted list.
fn collect_gitlab_reviewers(
    mr: &GitLabMergeRequestJson,
    approvals: Option<&GitLabApprovalsJson>,
) -> Vec<PullRequestReviewer> {
    let mut by_login: HashMap<String, PullRequestReviewer> = HashMap::new();

    for user in &mr.reviewers {
        if let Some(login) = user
            .username
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            by_login.insert(
                login.to_ascii_lowercase(),
                PullRequestReviewer {
                    login: login.to_string(),
                    name: user.name.clone().filter(|s| !s.trim().is_empty()),
                    state: PullRequestReviewerState::Pending,
                    submitted_at: None,
                },
            );
        }
    }

    if let Some(app) = approvals {
        for entry in &app.approved_by {
            let Some(user) = entry.user.as_ref() else {
                continue;
            };
            let Some(login) = user
                .username
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            by_login.insert(
                login.to_ascii_lowercase(),
                PullRequestReviewer {
                    login: login.to_string(),
                    name: user.name.clone().filter(|s| !s.trim().is_empty()),
                    state: PullRequestReviewerState::Approved,
                    submitted_at: None,
                },
            );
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

/// Parses GitLab's string or integer `changes_count` field (for example `"14"` or `"1000+"`).
fn parse_changes_count(raw: Option<&serde_json::Value>) -> u32 {
    match raw {
        Some(serde_json::Value::Number(num)) => num
            .as_u64()
            .and_then(|v| u32::try_from(v).ok())
            .unwrap_or(0),
        Some(serde_json::Value::String(text)) => {
            let digits: String = text
                .trim()
                .chars()
                .take_while(|ch| ch.is_ascii_digit())
                .collect();
            digits.parse::<u32>().unwrap_or(0)
        }
        _ => 0,
    }
}
