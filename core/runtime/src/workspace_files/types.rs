//! DTOs for workspace file search, `@` reference validation, lazy directory listing,
//! 8 MiB read-only file previews and directory change notifications.

use pamu_provider_api::WorkspaceReferenceKind;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

use crate::model::CONTRACTS_FILE;

/// One indexed file or directory inside a canonical local workspace returned by `@` reference search.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorkspaceFileEntry {
    pub relative_path: String,
    pub label: String,
    pub kind: WorkspaceReferenceKind,
}

/// Bounded response returned by `WorkspaceFilesService::search_files`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorkspaceFileSearchResponse {
    pub query: String,
    pub entries: Vec<WorkspaceFileEntry>,
    pub truncated: bool,
    pub rescanned: bool,
}

/// Structured reason categorizing why a workspace reference failed pre-submit validation.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum WorkspaceReferenceIssue {
    Missing,
    OutOfWorkspace,
    Unreadable,
}

/// Per-reference validation status returned before turn submission.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorkspaceReferenceValidation {
    pub relative_path: String,
    pub valid: bool,
    pub kind: Option<WorkspaceReferenceKind>,
    pub issue: Option<WorkspaceReferenceIssue>,
}

/// One direct child file or directory returned by single-level lazy workspace directory listing.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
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
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorkspaceDirectoryListing {
    pub relative_dir: String,
    pub entries: Vec<WorkspaceDirectoryEntry>,
    pub truncated: bool,
    pub max_entries: usize,
}

/// Bounded read-only file preview response enforcing the 8 MiB hard upper bound.
/// Text over 8 MiB returns a safe 256 KiB UTF-8 prefix; raster images <= 8 MiB return base64 data;
/// SVG <= 8 MiB is returned as UTF-8 text (`extension: Some("svg")`) so UI can toggle preview/source.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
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
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorkspaceDirectoriesChangedEvent {
    pub workspace_id: Uuid,
    pub worktree_path: Option<String>,
    pub execution_root_key: String,
    pub relative_dirs: Vec<String>,
}

/// Request payload for bounded cross-file full-text search inside a workspace execution root.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorkspaceGrepRequest {
    pub query: String,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub regex: bool,
    #[serde(default)]
    pub max_results: Option<usize>,
}

/// One bounded matching line returned by cross-file workspace full-text search.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[specta(skip_attr = "ts")]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorkspaceGrepMatch {
    pub relative_path: String,
    #[ts(type = "number")]
    pub line_number: u64,
    pub line_text: String,
}

/// Bounded response returned by `WorkspaceFilesService::grep_files`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS, specta::Type)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorkspaceGrepResponse {
    pub query: String,
    pub matches: Vec<WorkspaceGrepMatch>,
    pub truncated: bool,
    pub files_scanned: usize,
}
