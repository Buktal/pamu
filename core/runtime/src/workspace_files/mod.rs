//! Unified workspace file boundary, single-level lazy directory listing, 8 MiB read-only file
//! preview, bounded LRU index cache for `@` search, and `realpath`-bounded reference validation.

mod directory;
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
pub use self::{
    directory::WORKSPACE_DIR_MAX_ENTRIES,
    preview::{
        WORKSPACE_EDIT_MAX_BYTES, WORKSPACE_PREVIEW_MAX_BYTES,
        WORKSPACE_PREVIEW_TRUNCATED_TEXT_BYTES,
    },
    search_cache::{
        WORKSPACE_INDEX_MAX_CACHED_WORKSPACES, WORKSPACE_INDEX_MAX_ENTRIES, WORKSPACE_INDEX_TTL,
        WORKSPACE_SEARCH_DEFAULT_LIMIT, WORKSPACE_SEARCH_MAX_LIMIT,
    },
    service::WorkspaceFilesService,
    types::{
        WorkspaceDirectoriesChangedEvent, WorkspaceDirectoryEntry, WorkspaceDirectoryListing,
        WorkspaceFileConflictDiskContent, WorkspaceFileEntry, WorkspaceFilePathChangeReason,
        WorkspaceFilePreview, WorkspaceFileSearchResponse, WorkspaceFileWriteResult,
        WorkspaceLineEnding, WorkspaceReferenceIssue, WorkspaceReferenceValidation,
        WriteWorkspaceFileRequest,
    },
    watcher::MAX_WATCHED_DIRS,
};
pub(crate) use self::{
    directory::list_workspace_directory,
    preview::read_workspace_file_preview,
    search_cache::WorkspaceFileIndexCache,
    validate::{
        canonicalize_workspace_root, parse_safe_relative_path, resolve_workspace_directory_path,
        resolve_workspace_entry, validate_remote_workspace_references,
        validate_workspace_references,
    },
    watcher::{WORKSPACE_DIR_EVENT_CAPACITY, WorkspaceDirectoryWatcher},
    write::write_workspace_file,
};
