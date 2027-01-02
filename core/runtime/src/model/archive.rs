//! Shared DTOs and pagination bounds for archived-thread queries and batch deletion.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::Thread;

/// Sort order supported when listing archived threads in Archive Management.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum ArchivedThreadSort {
    #[default]
    UpdatedAt,
    CreatedAt,
}

/// Default bounded page size when `ArchivedThreadsQuery::limit` is omitted.
pub const DEFAULT_ARCHIVED_THREADS_PAGE_SIZE: u32 = 50;

/// Maximum accepted page size for a single archived threads page request.
pub const MAX_ARCHIVED_THREADS_PAGE_SIZE: u32 = 200;

/// Maximum archived thread IDs returned by a single batch-ID query (`list_archived_thread_ids`).
pub const MAX_ARCHIVED_BATCH_IDS: usize = 10_000;

/// Filter, ordering, and pagination parameters for listing archived threads.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ArchivedThreadsQuery {
    pub workspace_id: Option<Uuid>,
    /// Filters strictly `workspace_id IS NULL` threads matching one exact `execution_root_path`.
    #[serde(default)]
    pub unassigned_execution_root: Option<String>,
    pub query: Option<String>,
    #[serde(default)]
    pub sort: ArchivedThreadSort,
    #[serde(default)]
    pub limit: Option<u32>,
    #[serde(default)]
    pub offset: Option<u32>,
}

/// Per-workspace (or per-unassigned execution root) archived thread count entry returned alongside a page.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ArchivedWorkspaceCount {
    pub workspace_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub execution_root_path: Option<String>,
    pub count: u64,
}

/// Paginated response for archived threads with total and per-workspace counts.
#[derive(Clone, Debug, Default, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ArchivedThreadsPage {
    pub items: Vec<Thread>,
    pub total_count: u64,
    pub has_more: bool,
    pub workspace_counts: Vec<ArchivedWorkspaceCount>,
}

/// Aggregated impact summary displayed before permanently deleting a batch of threads.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct BatchThreadDeletePreview {
    pub thread_count: usize,
    pub total_local_turn_count: u64,
    pub native_session_count: usize,
    pub active_turn_count: usize,
    pub pending_interaction_count: usize,
}

/// Outcome reported after batch-deleting threads and reclaiming freed SQLite pages.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct BatchDeleteThreadsResult {
    pub deleted_thread_ids: Vec<Uuid>,
    pub skipped_thread_ids: Vec<Uuid>,
    pub reclaimed_pages: u64,
}

/// Outcome reported after batch-archiving idle threads while skipping active or ineligible ones.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct BatchArchiveThreadsResult {
    pub archived_thread_ids: Vec<Uuid>,
    pub skipped_thread_ids: Vec<Uuid>,
}

/// Outcome reported after adding/removing custom tags across one or more threads.
#[derive(Clone, Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct BatchUpdateThreadTagsResult {
    pub updated_threads: Vec<Thread>,
    pub skipped_thread_ids: Vec<Uuid>,
}
