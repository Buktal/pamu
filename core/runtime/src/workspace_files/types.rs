//! DTOs for workspace file search, `@` reference validation, lazy directory listing,
//! 8 MiB read-only file preview, 2 MiB CAS atomic writes, and directory change notifications.

use pamu_provider_api::WorkspaceReferenceKind;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

use crate::model::CONTRACTS_FILE;

/// One indexed file or directory inside a canonical local workspace returned by `@` reference search.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorkspaceFileEntry {
    pub relative_path: String,
    pub label: String,
    pub kind: WorkspaceReferenceKind,
}

/// Bounded response returned by `WorkspaceFilesService::search_files`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorkspaceFileSearchResponse {
    pub query: String,
    pub entries: Vec<WorkspaceFileEntry>,
    pub truncated: bool,
    pub rescanned: bool,
}

/// Structured reason categorizing why a workspace reference failed pre-submit validation.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum WorkspaceReferenceIssue {
    Missing,
    OutOfWorkspace,
    Unreadable,
}

/// Per-reference validation status returned before turn submission.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorkspaceReferenceValidation {
    pub relative_path: String,
    pub valid: bool,
    pub kind: Option<WorkspaceReferenceKind>,
    pub issue: Option<WorkspaceReferenceIssue>,
}

/// One direct child file or directory returned by single-level lazy workspace directory listing.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorkspaceDirectoryEntry {
    pub relative_path: String,
    pub name: String,
    pub kind: WorkspaceReferenceKind,
    #[ts(type = "number | null")]
    pub size_bytes: Option<u64>,
    pub hidden: bool,
    pub ignored: bool,
    pub is_symlink: bool,
}

/// Bounded single-level directory listing response for one canonical local workspace.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorkspaceDirectoryListing {
    pub relative_dir: String,
    pub entries: Vec<WorkspaceDirectoryEntry>,
    pub truncated: bool,
    pub max_entries: usize,
}

/// Dominant line ending style detected in a workspace UTF-8 text file.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum WorkspaceLineEnding {
    #[default]
    Lf,
    Crlf,
}

/// Bounded read-only file preview response enforcing the 8 MiB hard upper bound.
/// Text over 8 MiB returns a safe 256 KiB UTF-8 prefix; raster images <= 8 MiB return base64 data;
/// SVG <= 8 MiB is returned as UTF-8 text (`extension: Some("svg")`) so UI can toggle preview/source.
/// Non-truncated UTF-8 text includes a SHA-256 content revision, modification timestamp, UTF-8 BOM
/// flag, and detected line ending convention to support optimistic-locked editing up to 2 MiB.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum WorkspaceFilePreview {
    Text {
        relative_path: String,
        content: String,
        #[ts(type = "number")]
        byte_length: u64,
        line_count: usize,
        truncated: bool,
        #[ts(type = "number")]
        limit_bytes: u64,
        extension: Option<String>,
        revision: Option<String>,
        #[ts(type = "number | null")]
        modified_unix_ms: Option<i64>,
        has_utf8_bom: bool,
        line_ending: WorkspaceLineEnding,
    },
    Image {
        relative_path: String,
        mime_type: String,
        #[ts(type = "number")]
        byte_length: u64,
        data_base64: String,
    },
    TooLargeImage {
        relative_path: String,
        mime_type: String,
        #[ts(type = "number")]
        byte_length: u64,
        #[ts(type = "number")]
        limit_bytes: u64,
    },
    Binary {
        relative_path: String,
        #[ts(type = "number")]
        byte_length: u64,
        extension: Option<String>,
        mime_type: Option<String>,
    },
}

/// Debounced filesystem change notification emitted for watched expanded workspace directories.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorkspaceDirectoriesChangedEvent {
    pub workspace_id: Uuid,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub execution_root_key: String,
    pub relative_dirs: Vec<String>,
}

/// Request payload for optimistic-locked atomic workspace file writes.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WriteWorkspaceFileRequest {
    pub workspace_id: Uuid,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub worktree_path: Option<String>,
    pub relative_path: String,
    pub content: String,
    pub expected_revision: Option<String>,
    #[serde(default)]
    pub has_utf8_bom: bool,
    #[serde(default)]
    pub line_ending: WorkspaceLineEnding,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub allow_create_if_missing: bool,
}

/// Bounded snapshot of the current on-disk file returned when an optimistic-locked write hits a revision conflict.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum WorkspaceFileConflictDiskContent {
    Text {
        content: String,
        has_utf8_bom: bool,
        line_ending: WorkspaceLineEnding,
    },
    TooLarge {
        #[ts(type = "number")]
        limit_bytes: u64,
    },
    Binary,
}

/// Reason a target workspace file path could not be updated because its filesystem identity changed.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum WorkspaceFilePathChangeReason {
    Deleted,
    ReplacedByDirectory,
    NotRegularFile,
}

/// Discriminated result returned by optimistic-locked atomic workspace file writes.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum WorkspaceFileWriteResult {
    Saved {
        relative_path: String,
        revision: String,
        #[ts(type = "number")]
        byte_length: u64,
        #[ts(type = "number | null")]
        modified_unix_ms: Option<i64>,
        has_utf8_bom: bool,
        line_ending: WorkspaceLineEnding,
    },
    Conflict {
        relative_path: String,
        current_revision: String,
        #[ts(type = "number")]
        current_byte_length: u64,
        #[ts(type = "number | null")]
        current_modified_unix_ms: Option<i64>,
        disk_content: WorkspaceFileConflictDiskContent,
    },
    PathChanged {
        relative_path: String,
        reason: WorkspaceFilePathChangeReason,
    },
}
