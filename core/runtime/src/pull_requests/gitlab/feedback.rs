//! On-demand GitLab merge-request unresolved discussions extraction and failing CI job trace
//! URL validation + bounded tail truncation (`<= 16 KiB` / `200` lines).

use serde::Deserialize;

use crate::{
    PullRequestError, RuntimeError,
    pull_requests::{
        checks::{truncate_log_tail, unavailable_check_log},
        types::{
            PR_CHECK_LOG_MAX_BYTES, PR_CHECK_LOG_MAX_LINES, PR_REVIEW_COMMENTS_PER_THREAD_MAX,
            PullRequestCheckLogResult, PullRequestCheckLogUnavailableReason,
            PullRequestReviewComment, PullRequestReviewThread,
        },
    },
};

use super::{
    cli::{validate_gitlab_host, validate_gitlab_repository_key},
    mr_parse::GitLabUserJson,
};

/// Upper bound on REST pages scanned when collecting unresolved GitLab discussions.
pub const MAX_GITLAB_DISCUSSION_PAGES: usize = 5;

/// Validated GitLab CI job target extracted from a failing check's `details_url`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GitLabJobTarget {
    pub project_path: String,
    pub job_id: u64,
}

/// Parsed single page of unresolved GitLab merge-request discussion threads.
pub struct ParsedGitLabDiscussionsPage {
    pub raw_count: usize,
    pub threads: Vec<PullRequestReviewThread>,
    pub comments_truncated: bool,
}

#[derive(Deserialize)]
struct GitLabDiscussionJson {
    id: String,
    #[serde(default)]
    notes: Vec<GitLabNoteJson>,
}

#[derive(Deserialize)]
struct GitLabNoteJson {
    id: u64,
    #[serde(default)]
    body: String,
    #[serde(default)]
    author: Option<GitLabUserJson>,
    #[serde(default)]
    created_at: Option<String>,
    #[serde(default)]
    system: bool,
    #[serde(default)]
    resolvable: bool,
    #[serde(default)]
    resolved: bool,
    #[serde(default)]
    position: Option<GitLabNotePositionJson>,
}

#[derive(Deserialize)]
struct GitLabNotePositionJson {
    #[serde(default)]
    new_path: Option<String>,
    #[serde(default)]
    old_path: Option<String>,
    #[serde(default)]
    new_line: Option<u32>,
    #[serde(default)]
    old_line: Option<u32>,
}

/// Parses one `GET /projects/:id/merge_requests/:iid/discussions` page, keeping only unresolved
/// resolvable review threads and filtering system notes.
pub fn parse_gitlab_discussions_page_json(
    host: &str,
    repository_key: &str,
    mr_iid: u64,
    json: &str,
) -> Result<ParsedGitLabDiscussionsPage, RuntimeError> {
    let discussions: Vec<GitLabDiscussionJson> =
        serde_json::from_str(json.trim()).map_err(|error| {
            RuntimeError::PullRequest(PullRequestError::CommandFailed(format!(
                "Failed to parse GitLab discussions JSON: {error}"
            )))
        })?;
    let raw_count = discussions.len();
    let normalized_host = host.trim().to_ascii_lowercase();
    let normalized_repo = repository_key.trim();

    let mut comments_truncated = false;
    let mut threads = Vec::new();
    for discussion in discussions {
        let non_system: Vec<GitLabNoteJson> = discussion
            .notes
            .into_iter()
            .filter(|note| !note.system)
            .collect();
        let is_unresolved = non_system
            .iter()
            .any(|note| note.resolvable && !note.resolved);
        if !is_unresolved {
            continue;
        }
        let (converted, note_truncated) = convert_gitlab_discussion(
            discussion.id,
            non_system,
            &normalized_host,
            normalized_repo,
            mr_iid,
        );
        comments_truncated |= note_truncated;
        if let Some(thread) = converted {
            threads.push(thread);
        }
    }

    Ok(ParsedGitLabDiscussionsPage {
        raw_count,
        threads,
        comments_truncated,
    })
}

/// Converts one unresolved GitLab discussion into a `PullRequestReviewThread`, bounding comments to 20.
fn convert_gitlab_discussion(
    discussion_id: String,
    notes: Vec<GitLabNoteJson>,
    host: &str,
    repository_key: &str,
    mr_iid: u64,
) -> (Option<PullRequestReviewThread>, bool) {
    let position = notes.iter().find_map(|note| note.position.as_ref());
    let path = position
        .and_then(|pos| pos.new_path.as_deref().or(pos.old_path.as_deref()))
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let line = position.and_then(|pos| pos.new_line.or(pos.old_line));
    let original_line = position.and_then(|pos| pos.old_line.or(pos.new_line));

    let mut comments = Vec::new();
    let mut truncated = false;
    for note in notes {
        let body = note.body.trim().to_string();
        if body.is_empty() {
            continue;
        }
        if comments.len() >= PR_REVIEW_COMMENTS_PER_THREAD_MAX {
            truncated = true;
            break;
        }
        let author_login = note
            .author
            .as_ref()
            .and_then(|author| author.username.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("ghost")
            .to_string();
        let author_name = note
            .author
            .and_then(|author| author.name)
            .map(|name| name.trim().to_string())
            .filter(|name| !name.is_empty());
        let url = (!host.is_empty() && !repository_key.is_empty()).then(|| {
            format!(
                "https://{host}/{repository_key}/-/merge_requests/{mr_iid}#note_{}",
                note.id
            )
        });
        comments.push(PullRequestReviewComment {
            id: note.id.to_string(),
            author_login,
            author_name,
            body,
            created_at: note.created_at,
            url,
        });
    }

    if comments.is_empty() {
        return (None, truncated);
    }

    (
        Some(PullRequestReviewThread {
            id: discussion_id,
            path,
            line,
            original_line,
            is_resolved: false,
            is_outdated: false,
            comments,
        }),
        truncated,
    )
}

/// Extracts `(project_path, job_id)` from a GitLab job URL (`/<group>/<sub...>/<project>/-/jobs/<id>`)
/// after validating that `details_url` matches the expected GitLab `host[:port]`.
pub fn parse_gitlab_job_target(host: &str, details_url: &str) -> Option<GitLabJobTarget> {
    let expected = validate_gitlab_host(host).ok()?;
    let parsed = url::Url::parse(details_url.trim()).ok()?;
    if !matches!(parsed.scheme(), "https" | "http") {
        return None;
    }

    let url_host = parsed
        .host_str()?
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    let url_effective_port = parsed.port_or_known_default();
    let port_matches = match expected.port {
        Some(port) => url_effective_port == Some(port),
        None => {
            parsed.port().is_none()
                || url_effective_port == Some(if parsed.scheme() == "https" { 443 } else { 80 })
        }
    };
    if url_host != expected.hostname || !port_matches {
        return None;
    }

    let segments: Vec<&str> = parsed.path_segments()?.filter(|s| !s.is_empty()).collect();
    if segments.len() < 4 {
        return None;
    }
    let job_id = segments.last()?.parse::<u64>().ok().filter(|id| *id > 0)?;

    let project_segments = if segments.len() >= 5
        && segments[segments.len() - 3] == "-"
        && segments[segments.len() - 2] == "jobs"
    {
        &segments[..segments.len() - 3]
    } else if segments[segments.len() - 2] == "jobs" {
        &segments[..segments.len() - 2]
    } else {
        return None;
    };

    let joined = project_segments.join("/");
    let project_path = validate_gitlab_repository_key(&joined).ok()?;
    Some(GitLabJobTarget {
        project_path,
        job_id,
    })
}

/// Builds a bounded `PullRequestCheckLogResult` from raw GitLab job trace stdout (`<= 16 KiB` / `200` lines).
pub fn build_gitlab_check_log_excerpt_result(
    job_id: u64,
    raw_log: &str,
    stream_truncated: bool,
    fetched_at: i64,
) -> PullRequestCheckLogResult {
    let (excerpt, tail_truncated, counted_lines) =
        truncate_log_tail(raw_log, PR_CHECK_LOG_MAX_BYTES, PR_CHECK_LOG_MAX_LINES);
    if excerpt.trim().is_empty() {
        return unavailable_check_log(
            None,
            Some(job_id),
            PullRequestCheckLogUnavailableReason::LogsUnavailable,
            "No failure log output was returned for this GitLab job.",
            fetched_at,
        );
    }
    PullRequestCheckLogResult {
        available: true,
        unavailable_reason: None,
        message: None,
        run_id: None,
        job_id: Some(job_id),
        excerpt: Some(excerpt),
        truncated: tail_truncated || stream_truncated,
        total_lines: (!stream_truncated).then_some(counted_lines),
        fetched_at,
    }
}

/// Classifies a non-fatal GitLab job trace fetch stderr into an expired vs unavailable reason.
pub fn classify_gitlab_unavailable_log_reason(
    stderr: &str,
) -> PullRequestCheckLogUnavailableReason {
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("410")
        || lower.contains("expired")
        || lower.contains("erased")
        || lower.contains("gone")
        || lower.contains("retention")
    {
        PullRequestCheckLogUnavailableReason::LogsExpired
    } else {
        PullRequestCheckLogUnavailableReason::LogsUnavailable
    }
}
