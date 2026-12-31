//! On-demand GitHub review-thread GraphQL parsing and GitHub Actions failure log extraction
//! with explicit byte/line tail truncation and clean degradation for external or expired logs.

use std::collections::VecDeque;

use serde::Deserialize;

use crate::{PullRequestError, RuntimeError};

use super::types::{
    PR_CHECK_LOG_MAX_BYTES, PR_CHECK_LOG_MAX_LINES, PR_REVIEW_THREADS_MAX_ITEMS,
    PullRequestCheckLogResult, PullRequestCheckLogUnavailableReason, PullRequestReviewComment,
    PullRequestReviewThread, PullRequestReviewThreadsResult,
};

/// GraphQL query fetching one page of up to 50 pull-request review threads and up to 20 comments per thread.
pub const GH_REVIEW_THREADS_GRAPHQL_QUERY: &str = "query($owner: String!, $name: String!, $number: Int!, $cursor: String) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: 50, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { id path line originalLine isResolved isOutdated comments(first: 20) { pageInfo { hasNextPage } nodes { id body createdAt url author { login ... on User { name } } } } } } } } }";

/// Upper bound on GraphQL cursor pages scanned when collecting unresolved review threads.
pub const MAX_REVIEW_THREAD_PAGES: usize = 5;

/// Parsed GitHub Actions run/job target extracted from a check's `details_url`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GitHubActionsTarget {
    pub run_id: u64,
    pub job_id: Option<u64>,
}

/// Splits a normalized `host` or `host:port` string into its hostname and optional port slice.
fn split_host_and_port(normalized: &str) -> (&str, Option<&str>) {
    match normalized.split_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (normalized, None),
    }
}

/// Validates a GitHub hostname (`github.com` or GHE host with optional `:port`), rejecting flag injection.
pub fn validate_github_host(host: &str) -> Result<String, RuntimeError> {
    let normalized = host.trim().to_ascii_lowercase();
    if normalized.is_empty() {
        return Ok(String::new());
    }
    if normalized.starts_with('-')
        || normalized
            .chars()
            .any(|c| !matches!(c, 'a'..='z' | '0'..='9' | '.' | '-' | ':'))
    {
        return Err(RuntimeError::PullRequest(PullRequestError::CommandFailed(
            format!("Invalid GitHub host '{host}'"),
        )));
    }
    let (hostname, port_opt) = split_host_and_port(&normalized);
    if hostname.is_empty()
        || hostname.starts_with('.')
        || hostname.ends_with('.')
        || hostname.contains("..")
        || hostname
            .split('.')
            .any(|label| label.is_empty() || label.starts_with('-') || label.ends_with('-'))
    {
        return Err(RuntimeError::PullRequest(PullRequestError::CommandFailed(
            format!("Invalid GitHub host '{host}'"),
        )));
    }
    if let Some(port) = port_opt
        && (port.is_empty() || matches!(port.parse::<u16>(), Ok(0) | Err(_)))
    {
        return Err(RuntimeError::PullRequest(PullRequestError::CommandFailed(
            format!("Invalid GitHub host port in '{host}'"),
        )));
    }
    Ok(normalized)
}

/// Resolves a validated GitHub host into the bare `--hostname` value accepted by `gh` CLI
/// (`None` for `github.com` or empty hosts, stripping `:443`, rejecting custom non-443 ports).
pub fn resolve_gh_cli_hostname(host: &str) -> Result<Option<String>, RuntimeError> {
    let normalized = validate_github_host(host)?;
    if normalized.is_empty() {
        return Ok(None);
    }
    let (hostname, port_opt) = split_host_and_port(&normalized);
    if let Some(port) = port_opt
        && port != "443"
    {
        return Err(RuntimeError::PullRequest(PullRequestError::CommandFailed(
            format!("gh CLI does not support custom port in GitHub host '{host}'"),
        )));
    }
    if hostname == "github.com" {
        Ok(None)
    } else {
        Ok(Some(hostname.to_string()))
    }
}

/// Returns whether a GitHub owner or repository slug contains only safe identifier characters.
fn is_valid_repo_slug(segment: &str) -> bool {
    !segment.is_empty()
        && segment != "."
        && segment != ".."
        && !segment.starts_with('-')
        && segment
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// Splits and validates a canonical `owner/repo` key, rejecting flag injection and path traversal.
pub fn split_repository_owner_and_name(repository_key: &str) -> Result<(&str, &str), RuntimeError> {
    let trimmed = repository_key.trim().trim_matches('/');
    let mut parts = trimmed.split('/');
    let owner = parts.next().map(str::trim).filter(|s| !s.is_empty());
    let name = parts.next().map(str::trim).filter(|s| !s.is_empty());
    match (owner, name, parts.next()) {
        (Some(owner), Some(name), None)
            if is_valid_repo_slug(owner) && is_valid_repo_slug(name) =>
        {
            Ok((owner, name))
        }
        _ => Err(RuntimeError::PullRequest(PullRequestError::CommandFailed(
            format!("Invalid repository key '{repository_key}'"),
        ))),
    }
}

/// Extracts GitHub Actions `(run_id, Option<job_id>)` from a check's `details_url` when hosted on
/// the validated non-empty `host` and matching `repository_key` (`<owner>/<repo>`).
pub fn parse_github_actions_target(
    host: &str,
    repository_key: &str,
    details_url: &str,
) -> Option<GitHubActionsTarget> {
    let expected = validate_github_host(host).ok()?;
    if expected.is_empty() {
        return None;
    }
    let (owner, repo) = split_repository_owner_and_name(repository_key).ok()?;
    let parsed = url::Url::parse(details_url.trim()).ok()?;
    if !matches!(parsed.scheme(), "https" | "http") {
        return None;
    }
    let url_host = parsed.host_str()?.to_ascii_lowercase();
    let (expected_hostname, expected_port_raw) = split_host_and_port(&expected);
    let expected_port = expected_port_raw.and_then(|p| p.parse::<u16>().ok());
    let url_effective_port = parsed.port_or_known_default();
    let port_matches = match expected_port {
        Some(port) => url_effective_port == Some(port),
        None => {
            parsed.port().is_none()
                || url_effective_port == Some(if parsed.scheme() == "https" { 443 } else { 80 })
        }
    };
    if url_host != expected_hostname || !port_matches {
        return None;
    }

    let segments: Vec<&str> = parsed.path_segments()?.collect();
    if segments.len() < 5
        || !segments[0].eq_ignore_ascii_case(owner)
        || !segments[1].eq_ignore_ascii_case(repo)
        || segments[2] != "actions"
        || segments[3] != "runs"
    {
        return None;
    }
    let run_id = segments.get(4)?.parse::<u64>().ok()?;
    if run_id == 0 {
        return None;
    }

    let job_id = match (segments.get(5), segments.get(6)) {
        (Some(&"job" | &"jobs"), Some(raw_job)) => raw_job.parse::<u64>().ok().filter(|id| *id > 0),
        _ => None,
    };

    Some(GitHubActionsTarget { run_id, job_id })
}

/// Truncates raw CI log text to its bounded tail (`<= max_lines` and `<= max_bytes`, UTF-8 safe)
/// using a bounded ring buffer so large newline-dense logs never allocate all line slices.
pub fn truncate_log_tail(raw: &str, max_bytes: usize, max_lines: usize) -> (String, bool, u32) {
    let mut ring: VecDeque<&str> = VecDeque::with_capacity(max_lines.min(1024));
    let mut total_count: usize = 0;
    for line in raw.lines() {
        total_count = total_count.saturating_add(1);
        if max_lines == 0 {
            continue;
        }
        if ring.len() == max_lines {
            ring.pop_front();
        }
        ring.push_back(line);
    }
    let total_lines = u32::try_from(total_count).unwrap_or(u32::MAX);
    if ring.is_empty() {
        return (String::new(), total_count > 0, total_lines);
    }

    let mut truncated = total_count > ring.len();
    let mut joined = String::new();
    for (idx, line) in ring.iter().enumerate() {
        if idx > 0 {
            joined.push('\n');
        }
        joined.push_str(line);
    }
    if joined.len() > max_bytes {
        truncated = true;
        let mut start = joined.len() - max_bytes;
        while start < joined.len() && !joined.is_char_boundary(start) {
            start += 1;
        }
        // Prefer starting on a clean line boundary when one exists near the cut point.
        if let Some(newline_rel) = joined[start..].find('\n')
            && newline_rel < 256
            && start + newline_rel + 1 < joined.len()
        {
            start += newline_rel + 1;
        }
        joined = joined[start..].to_string();
    }

    (joined, truncated, total_lines)
}

/// Builds a bounded `PullRequestCheckLogResult` from raw log stdout using default byte/line caps.
pub fn build_check_log_excerpt_result(
    target: &GitHubActionsTarget,
    raw_log: &str,
    stream_truncated: bool,
    fetched_at: i64,
) -> PullRequestCheckLogResult {
    let (excerpt, tail_truncated, counted_lines) =
        truncate_log_tail(raw_log, PR_CHECK_LOG_MAX_BYTES, PR_CHECK_LOG_MAX_LINES);
    if excerpt.trim().is_empty() {
        return unavailable_check_log(
            Some(target.run_id),
            target.job_id,
            PullRequestCheckLogUnavailableReason::LogsUnavailable,
            "No failure log output was returned for this check.",
            fetched_at,
        );
    }
    PullRequestCheckLogResult {
        available: true,
        unavailable_reason: None,
        message: None,
        run_id: Some(target.run_id),
        job_id: target.job_id,
        excerpt: Some(excerpt),
        truncated: tail_truncated || stream_truncated,
        total_lines: (!stream_truncated).then_some(counted_lines),
        fetched_at,
    }
}

/// Builds a graceful unavailable `PullRequestCheckLogResult` without failing the UI popover.
pub fn unavailable_check_log(
    run_id: Option<u64>,
    job_id: Option<u64>,
    reason: PullRequestCheckLogUnavailableReason,
    message: impl Into<String>,
    fetched_at: i64,
) -> PullRequestCheckLogResult {
    PullRequestCheckLogResult {
        available: false,
        unavailable_reason: Some(reason),
        message: Some(message.into()),
        run_id,
        job_id,
        excerpt: None,
        truncated: false,
        total_lines: Some(0),
        fetched_at,
    }
}

/// Classifies a non-fatal GitHub Actions log fetch stderr into an expired vs unavailable reason.
pub fn classify_unavailable_log_reason(stderr: &str) -> PullRequestCheckLogUnavailableReason {
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("410")
        || lower.contains("expired")
        || lower.contains("gone")
        || lower.contains("retention")
    {
        PullRequestCheckLogUnavailableReason::LogsExpired
    } else {
        PullRequestCheckLogUnavailableReason::LogsUnavailable
    }
}

#[derive(Deserialize)]
struct GraphQlResponse {
    #[serde(default)]
    data: Option<GraphQlData>,
    #[serde(default)]
    errors: Vec<GraphQlError>,
}

#[derive(Deserialize)]
struct GraphQlError {
    #[serde(default)]
    message: Option<String>,
}

#[derive(Deserialize)]
struct GraphQlData {
    #[serde(default)]
    repository: Option<GraphQlRepository>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GraphQlRepository {
    #[serde(default)]
    pull_request: Option<GraphQlPullRequest>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GraphQlPullRequest {
    #[serde(default)]
    review_threads: Option<GraphQlReviewThreadsConnection>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GraphQlReviewThreadsConnection {
    #[serde(default)]
    page_info: Option<GraphQlPageInfo>,
    #[serde(default)]
    nodes: Vec<Option<GraphQlReviewThreadNode>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GraphQlPageInfo {
    #[serde(default)]
    has_next_page: bool,
    #[serde(default)]
    end_cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GraphQlReviewThreadNode {
    id: String,
    #[serde(default)]
    path: String,
    #[serde(default)]
    line: Option<u32>,
    #[serde(default)]
    original_line: Option<u32>,
    #[serde(default)]
    is_resolved: bool,
    #[serde(default)]
    is_outdated: bool,
    #[serde(default)]
    comments: Option<GraphQlCommentsConnection>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GraphQlCommentsConnection {
    #[serde(default)]
    page_info: Option<GraphQlPageInfo>,
    #[serde(default)]
    nodes: Vec<Option<GraphQlCommentNode>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GraphQlCommentNode {
    id: String,
    #[serde(default)]
    body: String,
    #[serde(default)]
    created_at: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    author: Option<GraphQlAuthor>,
}

#[derive(Deserialize)]
struct GraphQlAuthor {
    #[serde(default)]
    login: Option<String>,
    #[serde(default)]
    name: Option<String>,
}

/// Parsed single page of GitHub review threads including pagination cursor metadata.
pub struct ParsedReviewThreadsPage {
    pub threads: Vec<PullRequestReviewThread>,
    pub has_next_page: bool,
    pub end_cursor: Option<String>,
    pub comments_truncated: bool,
}

/// Formats non-empty GitHub GraphQL error entries into a `PullRequestError::CommandFailed`.
fn format_graphql_errors(errors: Vec<GraphQlError>) -> RuntimeError {
    let message = errors
        .into_iter()
        .filter_map(|err| err.message)
        .collect::<Vec<_>>()
        .join("; ");
    RuntimeError::PullRequest(PullRequestError::CommandFailed(if message.is_empty() {
        "GitHub GraphQL query returned an error".to_string()
    } else {
        message
    }))
}

/// Parses one `gh api graphql` review-thread page with unresolved filtering and cursor metadata.
pub fn parse_gh_review_threads_page_json(
    json: &str,
) -> Result<ParsedReviewThreadsPage, RuntimeError> {
    let parsed: GraphQlResponse = serde_json::from_str(json.trim()).map_err(|error| {
        RuntimeError::PullRequest(PullRequestError::CommandFailed(format!(
            "Failed to parse gh review threads JSON: {error}"
        )))
    })?;

    if !parsed.errors.is_empty() {
        return Err(format_graphql_errors(parsed.errors));
    }

    let Some(connection) = parsed
        .data
        .and_then(|d| d.repository)
        .and_then(|r| r.pull_request)
        .and_then(|pr| pr.review_threads)
    else {
        return Ok(ParsedReviewThreadsPage {
            threads: Vec::new(),
            has_next_page: false,
            end_cursor: None,
            comments_truncated: false,
        });
    };

    let (has_next_page, end_cursor) = match connection.page_info {
        Some(info) => (info.has_next_page, info.end_cursor),
        None => (false, None),
    };
    let mut comments_truncated = false;
    let mut unresolved = Vec::new();
    for node in connection.nodes.into_iter().flatten() {
        if node.is_resolved {
            continue;
        }
        if node
            .comments
            .as_ref()
            .and_then(|c| c.page_info.as_ref())
            .is_some_and(|info| info.has_next_page)
        {
            comments_truncated = true;
        }
        if let Some(thread) = convert_review_thread_node(node) {
            unresolved.push(thread);
        }
    }

    Ok(ParsedReviewThreadsPage {
        threads: unresolved,
        has_next_page,
        end_cursor,
        comments_truncated,
    })
}

/// Parses `gh api graphql` review-thread output into unresolved `PullRequestReviewThreadsResult`.
pub fn parse_gh_review_threads_json(
    json: &str,
    fetched_at: i64,
) -> Result<PullRequestReviewThreadsResult, RuntimeError> {
    let page = parse_gh_review_threads_page_json(json)?;
    let mut unresolved = page.threads;
    let total_unresolved_count = u32::try_from(unresolved.len()).unwrap_or(u32::MAX);
    let mut truncated = page.has_next_page || page.comments_truncated;
    if unresolved.len() > PR_REVIEW_THREADS_MAX_ITEMS {
        unresolved.truncate(PR_REVIEW_THREADS_MAX_ITEMS);
        truncated = true;
    }
    Ok(PullRequestReviewThreadsResult {
        threads: unresolved,
        total_unresolved_count,
        truncated,
        fetched_at,
    })
}

/// Converts one GraphQL review thread node into a `PullRequestReviewThread`, skipping empty threads.
fn convert_review_thread_node(node: GraphQlReviewThreadNode) -> Option<PullRequestReviewThread> {
    let comments: Vec<PullRequestReviewComment> = node
        .comments
        .map(|c| c.nodes)
        .unwrap_or_default()
        .into_iter()
        .flatten()
        .filter_map(|comment| {
            let body = comment.body.trim().to_string();
            if body.is_empty() {
                return None;
            }
            let author_login = comment
                .author
                .as_ref()
                .and_then(|a| a.login.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("ghost")
                .to_string();
            let author_name = comment
                .author
                .and_then(|a| a.name)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            Some(PullRequestReviewComment {
                id: comment.id,
                author_login,
                author_name,
                body,
                created_at: comment.created_at,
                url: comment.url,
            })
        })
        .collect();

    if comments.is_empty() {
        return None;
    }

    Some(PullRequestReviewThread {
        id: node.id,
        path: node.path.trim().to_string(),
        line: node.line,
        original_line: node.original_line,
        is_resolved: node.is_resolved,
        is_outdated: node.is_outdated,
        comments,
    })
}
