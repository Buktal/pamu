//! DTOs for workspace file search, `@` reference validation, lazy directory listing,
//! 8 MiB text/image and 25 MiB document read-only file previews, and directory change notifications.

use pamu_provider_api::WorkspaceReferenceKind;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// One indexed file or directory inside a canonical local workspace returned by `@` reference search.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileEntry {
    pub relative_path: String,
    pub label: String,
    pub kind: WorkspaceReferenceKind,
}

/// Bounded response returned by `WorkspaceFilesService::search_files`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileSearchResponse {
    pub query: String,
    pub entries: Vec<WorkspaceFileEntry>,
    pub truncated: bool,
    pub rescanned: bool,
}

/// Structured reason categorizing why a workspace reference failed pre-submit validation.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceReferenceIssue {
    Missing,
    OutOfWorkspace,
    Unreadable,
}

/// Per-reference validation status returned before turn submission.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceReferenceValidation {
    pub relative_path: String,
    pub valid: bool,
    pub kind: Option<WorkspaceReferenceKind>,
    pub issue: Option<WorkspaceReferenceIssue>,
}

/// One direct child file or directory returned by single-level lazy workspace directory listing.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDirectoryEntry {
    pub relative_path: String,
    pub name: String,
    pub kind: WorkspaceReferenceKind,
    pub size_bytes: Option<u64>,
    pub hidden: bool,
    pub ignored: bool,
    pub is_symlink: bool,
}

/// Bounded single-level directory listing response for one canonical local workspace.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDirectoryListing {
    pub relative_dir: String,
    pub entries: Vec<WorkspaceDirectoryEntry>,
    pub truncated: bool,
    pub max_entries: usize,
}

/// Supported binary document formats rendered by built-in read-only preview engines.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceDocumentPreviewKind {
    Pdf,
    Docx,
    Xlsx,
    Pptx,
}

/// Bounded read-only file preview response enforcing 8 MiB text/image and 25 MiB document caps.
/// Text over 8 MiB returns a safe 256 KiB UTF-8 prefix; raster images <= 8 MiB return base64 data;
/// SVG <= 8 MiB is returned as UTF-8 text (`extension: Some("svg")`) so UI can toggle preview/source;
/// PDF/DOCX/XLSX/XLS/PPTX <= 25 MiB return base64 payloads for read-only document viewers.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum WorkspaceFilePreview {
    Text {
        relative_path: String,
        content: String,
        byte_length: u64,
        line_count: usize,
        truncated: bool,
        limit_bytes: u64,
        extension: Option<String>,
        content_sha256: Option<String>,
        modified_unix_ms: Option<u64>,
        editable: bool,
        /// Detected non-UTF-8 encoding label (e.g. `"GBK"`, `"windows-1252"`), or `None` for UTF-8.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        encoding: Option<String>,
    },
    Image {
        relative_path: String,
        mime_type: String,
        byte_length: u64,
        data_base64: String,
    },
    TooLargeImage {
        relative_path: String,
        mime_type: String,
        byte_length: u64,
        limit_bytes: u64,
    },
    Document {
        relative_path: String,
        document_kind: WorkspaceDocumentPreviewKind,
        mime_type: String,
        byte_length: u64,
        data_base64: String,
    },
    TooLargeDocument {
        relative_path: String,
        document_kind: WorkspaceDocumentPreviewKind,
        mime_type: String,
        byte_length: u64,
        limit_bytes: u64,
    },
    Binary {
        relative_path: String,
        byte_length: u64,
        extension: Option<String>,
        mime_type: Option<String>,
    },
}

/// Debounced filesystem change notification emitted for watched expanded workspace directories.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDirectoriesChangedEvent {
    pub workspace_id: Uuid,
    pub worktree_path: Option<String>,
    pub execution_root_key: String,
    pub relative_dirs: Vec<String>,
}

/// Request payload for bounded cross-file full-text search inside a workspace execution root.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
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
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceGrepMatch {
    pub relative_path: String,
    pub line_number: u64,
    pub line_text: String,
}

/// Bounded response returned by `WorkspaceFilesService::grep_files`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceGrepResponse {
    pub query: String,
    pub matches: Vec<WorkspaceGrepMatch>,
    pub truncated: bool,
    pub files_scanned: usize,
}

/// Request payload for atomic inline UTF-8 file writes with optimistic concurrency protection.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileWriteRequest {
    pub relative_path: String,
    pub content: String,
    pub expected_sha256: Option<String>,
    #[serde(default)]
    pub force_overwrite: bool,
}

/// Result returned after creating, renaming, or moving a contained workspace entry to OS trash.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceEntryMutationResult {
    pub relative_path: String,
    pub parent_dir: String,
    pub kind: WorkspaceReferenceKind,
}
