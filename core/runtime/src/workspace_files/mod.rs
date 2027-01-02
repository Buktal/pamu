//! Workspace path validation, bounded file browsing, reference search, and directory notifications.

mod directory;
mod grep;
mod mutate;
mod preview;
mod search;
mod search_cache;
mod service;
mod types;
pub(crate) mod validate;
mod watcher;
mod write;

#[cfg(test)]
mod tests;

use self::search_cache::CachedWorkspaceIndex;
pub use self::validate::{parse_safe_relative_path, resolve_contained_workspace_file};
pub use self::{
    directory::WORKSPACE_DIR_MAX_ENTRIES,
    grep::{
        WORKSPACE_GREP_DEFAULT_MAX_RESULTS, WORKSPACE_GREP_MAX_FILES_SCANNED,
        WORKSPACE_GREP_MAX_LINE_BYTES, WORKSPACE_GREP_MAX_RESULTS,
    },
    preview::{
        WORKSPACE_DOCUMENT_PREVIEW_MAX_BYTES, WORKSPACE_PREVIEW_MAX_BYTES,
        WORKSPACE_PREVIEW_TRUNCATED_TEXT_BYTES,
    },
    search_cache::{
        WORKSPACE_INDEX_MAX_CACHED_WORKSPACES, WORKSPACE_INDEX_MAX_ENTRIES, WORKSPACE_INDEX_TTL,
        WORKSPACE_SEARCH_DEFAULT_LIMIT, WORKSPACE_SEARCH_MAX_LIMIT,
    },
    service::WorkspaceFilesService,
    types::{
        WorkspaceDirectoriesChangedEvent, WorkspaceDirectoryEntry, WorkspaceDirectoryListing,
        WorkspaceDocumentPreviewKind, WorkspaceEntryMutationResult, WorkspaceFileEntry,
        WorkspaceFilePreview, WorkspaceFileSearchResponse, WorkspaceFileWriteRequest,
        WorkspaceGrepMatch, WorkspaceGrepRequest, WorkspaceGrepResponse, WorkspaceReferenceIssue,
        WorkspaceReferenceValidation,
    },
    watcher::MAX_WATCHED_DIRS,
};
pub(crate) use self::{
    directory::list_workspace_directory,
    grep::grep_workspace_files,
    mutate::{
        create_workspace_directory, create_workspace_file, delete_workspace_entry_permanently,
        rename_workspace_entry, trash_workspace_entry,
    },
    preview::read_workspace_file_preview,
    search_cache::WorkspaceFileIndexCache,
    validate::{
        canonicalize_workspace_root, resolve_workspace_directory_path, resolve_workspace_entry,
        validate_workspace_references,
    },
    watcher::{WORKSPACE_DIR_EVENT_CAPACITY, WorkspaceDirectoryWatcher},
    write::write_workspace_file,
};
