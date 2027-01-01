//! Stateless auxiliary AI text generation service for Git commit messages and PR drafts.
//! Collects bounded Git diff/log/template context, dispatches zero-tool generation through
//! `ProviderAdapter::generate_text`, validates structured JSON output, and supports cancellation.

mod git_context;
mod prompts;
mod service;

#[cfg(test)]
mod tests;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub use self::service::TextGenerationService;

/// Maximum concurrent stateless text generation calls allowed across the runtime.
pub const MAX_CONCURRENT_TEXT_GENERATIONS: usize = 4;

/// Maximum UTF-8 bytes of `git diff --stat` included in an auxiliary generation prompt (6 KiB).
pub const GIT_AI_STAT_MAX_BYTES: usize = 6 * 1024;

/// Maximum UTF-8 bytes of unified diff patch included in an auxiliary generation prompt (36 KiB).
pub const GIT_AI_DIFF_MAX_BYTES: usize = 36 * 1024;

/// Maximum UTF-8 bytes of commit log entries included in a PR draft generation prompt (12 KiB).
pub const GIT_AI_COMMIT_LOG_MAX_BYTES: usize = 12 * 1024;

/// Maximum UTF-8 bytes read from a repository PR template file (8 KiB).
pub const GIT_AI_PR_TEMPLATE_MAX_BYTES: usize = 8 * 1024;

/// Maximum recent commit subjects inspected to align generated commit style.
pub const GIT_AI_RECENT_SUBJECTS_LIMIT: usize = 10;

/// Maximum UTF-8 bytes retained for a generated commit message (4 KiB).
pub const MAX_GENERATED_COMMIT_MESSAGE_BYTES: usize = 4 * 1024;

/// Maximum Unicode character length retained for a generated pull request title.
pub const MAX_GENERATED_PR_TITLE_CHARS: usize = 200;

/// Maximum UTF-8 bytes retained for a generated pull request body (16 KiB).
pub const MAX_GENERATED_PR_BODY_BYTES: usize = 16 * 1024;

/// Request to generate a Git commit message for the active working tree or amend scope.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GenerateCommitMessageRequest {
    pub request_id: Uuid,
    pub workspace_id: Uuid,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub include_unstaged: bool,
    #[serde(default)]
    pub amend: bool,
    #[serde(default)]
    pub instance_id: Option<String>,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
}

/// Generated Git commit message returned to the local commit dialog.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedCommitMessage {
    pub message: String,
}

/// Request to generate a pull request title and body from the branch's commits and diff against `base_branch`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GeneratePullRequestDraftRequest {
    pub request_id: Uuid,
    pub workspace_id: Uuid,
    #[serde(default)]
    pub worktree_path: Option<String>,
    pub base_branch: String,
    #[serde(default)]
    pub target_remote: Option<String>,
    #[serde(default)]
    pub instance_id: Option<String>,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub locale: Option<String>,
}

/// Generated pull request title and Markdown body returned to the Create PR dialog.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedPullRequestDraft {
    pub title: String,
    pub body: String,
}
