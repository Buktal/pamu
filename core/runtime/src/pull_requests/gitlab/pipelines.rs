//! Bounded GitLab pipeline job and child bridge pipeline expansion (`<= 20` child pipelines,
//! concurrency `<= 4`, cycle-safe visited tracking) converting CI jobs into deduplicated checks.

use std::{
    collections::{HashSet, VecDeque},
    sync::Arc,
};

use serde::Deserialize;
use tokio::task::JoinSet;

use crate::{
    PullRequestError, RuntimeError,
    pull_requests::{
        checks::{RawPullRequestCheck, check_group_for_status, dedupe_and_sort_checks},
        types::{
            GITLAB_MAX_CHILD_PIPELINES, GITLAB_PIPELINE_FETCH_CONCURRENCY, PullRequestCheck,
            PullRequestCheckStatus,
        },
    },
};

use super::{
    cli::{GitLabHostTarget, GlabCliRunner, classify_glab_cli_failure},
    mr_parse::GitLabPipelineRefJson,
};

/// Raw GitLab CI job JSON entry (`GET /projects/:id/pipelines/:pipeline_id/jobs`).
#[derive(Clone, Debug, Deserialize)]
pub struct GitLabJobJson {
    pub id: u64,
    pub name: String,
    #[serde(default)]
    pub stage: Option<String>,
    pub status: String,
    #[serde(default)]
    pub allow_failure: bool,
    #[serde(default)]
    pub web_url: Option<String>,
    #[serde(default)]
    pub started_at: Option<String>,
    #[serde(default)]
    pub finished_at: Option<String>,
    #[serde(default)]
    pub created_at: Option<String>,
}

/// Downstream pipeline reference embedded inside a GitLab bridge job payload.
#[derive(Clone, Debug, Deserialize)]
pub struct GitLabDownstreamPipelineJson {
    pub id: u64,
    #[serde(default)]
    pub project_id: Option<u64>,
}

/// Raw GitLab CI bridge job JSON entry (`GET /projects/:id/pipelines/:pipeline_id/bridges`).
#[derive(Clone, Debug, Deserialize)]
pub struct GitLabBridgeJson {
    pub id: u64,
    pub name: String,
    #[serde(default)]
    pub stage: Option<String>,
    pub status: String,
    #[serde(default)]
    pub allow_failure: bool,
    #[serde(default)]
    pub web_url: Option<String>,
    #[serde(default)]
    pub started_at: Option<String>,
    #[serde(default)]
    pub finished_at: Option<String>,
    #[serde(default)]
    pub downstream_pipeline: Option<GitLabDownstreamPipelineJson>,
}

/// One queued pipeline awaiting bounded job and bridge discovery.
struct PipelineWorkItem {
    project_ref: String,
    pipeline_id: u64,
    workflow_prefix: Option<String>,
    origin_bridge: Option<GitLabBridgeJson>,
    parent_workflow_prefix: Option<String>,
}

/// Output fetched for one pipeline (its regular jobs plus any downstream trigger bridges).
struct FetchedPipelineNode {
    project_ref: String,
    workflow_prefix: Option<String>,
    origin_bridge: Option<GitLabBridgeJson>,
    parent_workflow_prefix: Option<String>,
    jobs: Vec<GitLabJobJson>,
    bridges: Vec<GitLabBridgeJson>,
}

/// Mutable accumulator tracking bounded child pipeline expansion across BFS batches.
struct PipelineExpansionState {
    visited: HashSet<(String, u64)>,
    queue: VecDeque<PipelineWorkItem>,
    child_pipelines_expanded: usize,
    raw_checks: Vec<RawPullRequestCheck>,
    sequence: usize,
    any_node_had_items: bool,
}

impl PipelineExpansionState {
    /// Integrates one fetched pipeline node's jobs and bridges while enforcing the 20-child cap.
    /// Emits `origin_bridge` when a child pipeline yields neither jobs nor bridges so failing
    /// downstream pipelines never vanish from checks.
    fn absorb_node(&mut self, node: FetchedPipelineNode) {
        if !node.jobs.is_empty() || !node.bridges.is_empty() {
            self.any_node_had_items = true;
        }
        if node.jobs.is_empty()
            && node.bridges.is_empty()
            && let Some(origin_bridge) = node.origin_bridge
        {
            self.any_node_had_items = true;
            self.raw_checks.push(convert_gitlab_bridge(
                origin_bridge,
                node.parent_workflow_prefix.as_deref(),
                self.sequence,
            ));
            self.sequence += 1;
            return;
        }
        for job in node.jobs {
            self.raw_checks.push(convert_gitlab_job(
                job,
                node.workflow_prefix.as_deref(),
                self.sequence,
            ));
            self.sequence += 1;
        }
        for bridge in node.bridges {
            let child_prefix = match node.workflow_prefix.as_deref() {
                Some(prefix) => format!("{prefix} / {}", bridge.name),
                None => bridge.name.clone(),
            };
            if let Some(unexpanded) = self.try_enqueue_downstream(
                &node.project_ref,
                bridge,
                child_prefix,
                node.workflow_prefix.as_deref(),
            ) {
                self.raw_checks.push(convert_gitlab_bridge(
                    unexpanded,
                    node.workflow_prefix.as_deref(),
                    self.sequence,
                ));
                self.sequence += 1;
            }
        }
    }

    /// Enqueues a bridge's downstream pipeline if unseen and below `GITLAB_MAX_CHILD_PIPELINES`,
    /// returning `Some(bridge)` when not expanded so the caller emits the bridge check directly.
    fn try_enqueue_downstream(
        &mut self,
        parent_project: &str,
        bridge: GitLabBridgeJson,
        child_prefix: String,
        parent_workflow_prefix: Option<&str>,
    ) -> Option<GitLabBridgeJson> {
        let (down_project, down_id) = match bridge.downstream_pipeline.as_ref() {
            Some(down) => {
                let project = down
                    .project_id
                    .map(|id| id.to_string())
                    .unwrap_or_else(|| parent_project.to_string());
                (project, down.id)
            }
            None => return Some(bridge),
        };
        if self.child_pipelines_expanded >= GITLAB_MAX_CHILD_PIPELINES
            || !self.visited.insert((down_project.clone(), down_id))
        {
            return Some(bridge);
        }
        self.child_pipelines_expanded += 1;
        self.queue.push_back(PipelineWorkItem {
            project_ref: down_project,
            pipeline_id: down_id,
            workflow_prefix: Some(child_prefix),
            origin_bridge: Some(bridge),
            parent_workflow_prefix: parent_workflow_prefix.map(str::to_string),
        });
        None
    }
}

/// Expands a GitLab head pipeline and up to `GITLAB_MAX_CHILD_PIPELINES` (`20`) child bridge
/// pipelines with at most `GITLAB_PIPELINE_FETCH_CONCURRENCY` (`4`) concurrent fetches.
pub async fn fetch_gitlab_pipeline_checks(
    runner: &Arc<GlabCliRunner>,
    host_target: &GitLabHostTarget,
    encoded_repo: &str,
    head_pipeline: &GitLabPipelineRefJson,
) -> Result<Vec<PullRequestCheck>, RuntimeError> {
    let root_project = head_pipeline
        .project_id
        .map(|id| id.to_string())
        .unwrap_or_else(|| encoded_repo.to_string());
    let mut visited = HashSet::new();
    visited.insert((root_project.clone(), head_pipeline.id));
    let mut queue = VecDeque::new();
    queue.push_back(PipelineWorkItem {
        project_ref: root_project,
        pipeline_id: head_pipeline.id,
        workflow_prefix: None,
        origin_bridge: None,
        parent_workflow_prefix: None,
    });
    let mut state = PipelineExpansionState {
        visited,
        queue,
        child_pipelines_expanded: 0,
        raw_checks: Vec::new(),
        sequence: 0,
        any_node_had_items: false,
    };

    while !state.queue.is_empty() {
        let mut batch = JoinSet::new();
        while batch.len() < GITLAB_PIPELINE_FETCH_CONCURRENCY
            && let Some(item) = state.queue.pop_front()
        {
            let runner_clone = Arc::clone(runner);
            let target_clone = host_target.clone();
            batch.spawn(async move {
                fetch_single_pipeline_node(&runner_clone, &target_clone, item).await
            });
        }
        while let Some(joined) = batch.join_next().await {
            let node = joined.map_err(|error| {
                RuntimeError::PullRequest(PullRequestError::CommandFailed(format!(
                    "GitLab pipeline fetch task failed: {error}"
                )))
            })??;
            state.absorb_node(node);
        }
    }

    if !state.any_node_had_items
        && let Some(status_raw) = head_pipeline.status.as_deref()
    {
        let status = map_gitlab_job_status(status_raw, false);
        state.raw_checks.push(RawPullRequestCheck {
            check: PullRequestCheck {
                name: format!("pipeline #{}", head_pipeline.id),
                workflow_name: None,
                status,
                group: check_group_for_status(status),
                description: None,
                details_url: head_pipeline.web_url.clone(),
                is_required: true,
                started_at: None,
                completed_at: None,
            },
            workflow_name: None,
            timestamp: None,
            sequence: state.sequence,
        });
    }

    Ok(dedupe_and_sort_checks(state.raw_checks))
}

/// Fetches jobs and bridge triggers for one GitLab pipeline sequentially inside one concurrency slot.
async fn fetch_single_pipeline_node(
    runner: &GlabCliRunner,
    host_target: &GitLabHostTarget,
    item: PipelineWorkItem,
) -> Result<FetchedPipelineNode, RuntimeError> {
    let jobs_endpoint = format!(
        "projects/{}/pipelines/{}/jobs?per_page=100",
        item.project_ref, item.pipeline_id
    );
    let jobs_out = run_glab_get(runner, host_target, &jobs_endpoint).await?;
    let jobs: Vec<GitLabJobJson> = if jobs_out.succeeded() {
        parse_gitlab_jobs_json(&jobs_out.stdout)?
    } else {
        let classified = classify_glab_cli_failure(&jobs_out.stderr);
        if matches!(classified, PullRequestError::NotFound) && item.origin_bridge.is_some() {
            return Ok(FetchedPipelineNode {
                project_ref: item.project_ref,
                workflow_prefix: item.workflow_prefix,
                origin_bridge: item.origin_bridge,
                parent_workflow_prefix: item.parent_workflow_prefix,
                jobs: Vec::new(),
                bridges: Vec::new(),
            });
        }
        return Err(RuntimeError::PullRequest(classified));
    };

    let bridges_endpoint = format!(
        "projects/{}/pipelines/{}/bridges?per_page=100",
        item.project_ref, item.pipeline_id
    );
    let bridges_out = run_glab_get(runner, host_target, &bridges_endpoint).await?;
    let bridges: Vec<GitLabBridgeJson> = if bridges_out.succeeded() {
        parse_gitlab_bridges_json(&bridges_out.stdout)?
    } else {
        let classified = classify_glab_cli_failure(&bridges_out.stderr);
        if matches!(classified, PullRequestError::NotFound) {
            Vec::new()
        } else {
            return Err(RuntimeError::PullRequest(classified));
        }
    };

    Ok(FetchedPipelineNode {
        project_ref: item.project_ref,
        workflow_prefix: item.workflow_prefix,
        origin_bridge: item.origin_bridge,
        parent_workflow_prefix: item.parent_workflow_prefix,
        jobs,
        bridges,
    })
}

/// Runs a GET `glab api` request respecting `--hostname` vs `GITLAB_HOST` port forwarding.
async fn run_glab_get(
    runner: &GlabCliRunner,
    host_target: &GitLabHostTarget,
    endpoint: &str,
) -> Result<super::cli::GlabCommandOutput, RuntimeError> {
    let mut args = vec!["api"];
    if !host_target.uses_env_host() {
        args.push("--hostname");
        args.push(&host_target.hostname);
    }
    args.push(endpoint);
    runner.run_for_host(host_target.env_host(), &args).await
}

/// Parses a GitLab pipeline jobs JSON array.
pub fn parse_gitlab_jobs_json(json: &str) -> Result<Vec<GitLabJobJson>, RuntimeError> {
    serde_json::from_str(json.trim()).map_err(|error| {
        RuntimeError::PullRequest(PullRequestError::CommandFailed(format!(
            "Failed to parse GitLab pipeline jobs JSON: {error}"
        )))
    })
}

/// Parses a GitLab pipeline bridges JSON array.
pub fn parse_gitlab_bridges_json(json: &str) -> Result<Vec<GitLabBridgeJson>, RuntimeError> {
    serde_json::from_str(json.trim()).map_err(|error| {
        RuntimeError::PullRequest(PullRequestError::CommandFailed(format!(
            "Failed to parse GitLab pipeline bridges JSON: {error}"
        )))
    })
}

/// Converts one GitLab job JSON record into a `RawPullRequestCheck` with optional child workflow prefix.
fn convert_gitlab_job(
    job: GitLabJobJson,
    workflow_prefix: Option<&str>,
    sequence: usize,
) -> RawPullRequestCheck {
    let status = map_gitlab_job_status(&job.status, job.allow_failure);
    let workflow_name = format_gitlab_workflow_name(workflow_prefix, job.stage.as_deref());
    let timestamp = job
        .finished_at
        .clone()
        .or_else(|| job.started_at.clone())
        .or(job.created_at)
        .filter(|s| !s.trim().is_empty());

    RawPullRequestCheck {
        check: PullRequestCheck {
            name: job.name.trim().to_string(),
            workflow_name: workflow_name.clone(),
            status,
            group: check_group_for_status(status),
            description: job.allow_failure.then(|| "Allowed to fail".to_string()),
            details_url: job.web_url.filter(|s| !s.trim().is_empty()),
            is_required: !job.allow_failure,
            started_at: job.started_at.filter(|s| !s.trim().is_empty()),
            completed_at: job.finished_at.filter(|s| !s.trim().is_empty()),
        },
        workflow_name,
        timestamp,
        sequence,
    }
}

/// Converts an unexpanded GitLab bridge trigger job into a `RawPullRequestCheck`.
fn convert_gitlab_bridge(
    bridge: GitLabBridgeJson,
    workflow_prefix: Option<&str>,
    sequence: usize,
) -> RawPullRequestCheck {
    let status = map_gitlab_job_status(&bridge.status, bridge.allow_failure);
    let workflow_name = format_gitlab_workflow_name(workflow_prefix, bridge.stage.as_deref());
    let timestamp = bridge
        .finished_at
        .clone()
        .or_else(|| bridge.started_at.clone())
        .filter(|s| !s.trim().is_empty());

    RawPullRequestCheck {
        check: PullRequestCheck {
            name: bridge.name.trim().to_string(),
            workflow_name: workflow_name.clone(),
            status,
            group: check_group_for_status(status),
            description: None,
            details_url: bridge.web_url.filter(|s| !s.trim().is_empty()),
            is_required: !bridge.allow_failure,
            started_at: bridge.started_at.filter(|s| !s.trim().is_empty()),
            completed_at: bridge.finished_at.filter(|s| !s.trim().is_empty()),
        },
        workflow_name,
        timestamp,
        sequence,
    }
}

/// Combines child bridge prefix and stage name into a disambiguating workflow label.
fn format_gitlab_workflow_name(prefix: Option<&str>, stage: Option<&str>) -> Option<String> {
    let stage = stage.map(str::trim).filter(|s| !s.is_empty());
    match (prefix, stage) {
        (Some(p), Some(s)) => Some(format!("{p} / {s}")),
        (Some(p), None) => Some(p.to_string()),
        (None, Some(s)) => Some(s.to_string()),
        (None, None) => None,
    }
}

/// Maps a GitLab CI job/bridge status and `allow_failure` flag into `PullRequestCheckStatus`.
pub fn map_gitlab_job_status(status: &str, allow_failure: bool) -> PullRequestCheckStatus {
    match status.trim().to_ascii_lowercase().as_str() {
        "success" => PullRequestCheckStatus::Success,
        "failed" => {
            if allow_failure {
                PullRequestCheckStatus::Neutral
            } else {
                PullRequestCheckStatus::Failure
            }
        }
        "canceled" | "cancelled" => PullRequestCheckStatus::Cancelled,
        "running" => PullRequestCheckStatus::InProgress,
        "pending" | "waiting_for_resource" | "preparing" | "created" => {
            PullRequestCheckStatus::Queued
        }
        "manual" => {
            if allow_failure {
                PullRequestCheckStatus::Skipped
            } else {
                PullRequestCheckStatus::ActionRequired
            }
        }
        "skipped" => PullRequestCheckStatus::Skipped,
        _ => PullRequestCheckStatus::Pending,
    }
}
