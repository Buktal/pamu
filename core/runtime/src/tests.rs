//! Unit tests for crate-root runtime error code mappings and summary sanitization.

#![allow(clippy::too_many_lines)]

use std::io;

use crate::{
    AttachmentError, DiagnosticBundleError, GitError, RuntimeCoreError, RuntimeError, StorageError,
    TerminalError, WorkspaceFileError, host_contracts::CommandFailureCode,
};

/// Dynamic payload that must never appear in a controlled error summary.
const SECRET_PATH: &str = "/Users/alice/.ssh/id_ed25519_sk-secret-token-999999999";

/// Asserts every case maps to its expected `CommandFailureCode` and keeps a controlled, sanitized summary.
fn assert_mappings(cases: &[(RuntimeError, CommandFailureCode)]) {
    for (error, expected_code) in cases {
        assert_eq!(error.code(), *expected_code);
        let summary = error.summary();
        assert!(!summary.is_empty());
        assert!(
            !summary.contains("[PAMU_"),
            "summary must not contain legacy bracket markers: {summary}"
        );
        assert!(
            !summary.contains(SECRET_PATH),
            "summary must never leak dynamic payloads: {summary}"
        );
    }
}

/// Verifies workspace file errors map to their stable codes with sanitized summaries.
#[test]
fn workspace_file_errors_map_to_stable_codes_and_sanitized_summaries() {
    assert_mappings(&[
        (
            WorkspaceFileError::InvalidReference.into(),
            CommandFailureCode::InvalidWorkspaceReference,
        ),
        (
            WorkspaceFileError::InvalidPath.into(),
            CommandFailureCode::InvalidWorkspacePath,
        ),
        (
            WorkspaceFileError::EntryNotFound.into(),
            CommandFailureCode::WorkspaceEntryNotFound,
        ),
        (
            WorkspaceFileError::PathNotDirectory.into(),
            CommandFailureCode::WorkspacePathNotDirectory,
        ),
        (
            WorkspaceFileError::PathNotFile.into(),
            CommandFailureCode::WorkspacePathNotFile,
        ),
        (
            WorkspaceFileError::EntryUnreadable.into(),
            CommandFailureCode::WorkspaceEntryUnreadable,
        ),
    ]);
}

/// Verifies local Git errors map to their stable codes with sanitized summaries.
#[test]
fn git_errors_map_to_stable_codes_and_sanitized_summaries() {
    assert_mappings(&[
        (
            GitError::WriteLeaseBusy.into(),
            CommandFailureCode::GitWriteLeaseBusy,
        ),
        (
            GitError::Unavailable.into(),
            CommandFailureCode::GitUnavailable,
        ),
        (
            GitError::NotRepository.into(),
            CommandFailureCode::GitNotRepository,
        ),
        (
            GitError::InvalidPath(SECRET_PATH.into()).into(),
            CommandFailureCode::GitInvalidPath,
        ),
        (
            GitError::EmptyCommitMessage.into(),
            CommandFailureCode::GitEmptyCommitMessage,
        ),
        (
            GitError::IndexLocked.into(),
            CommandFailureCode::GitIndexLocked,
        ),
        (
            GitError::CommandFailed(SECRET_PATH.into()).into(),
            CommandFailureCode::GitCommandFailed,
        ),
    ]);
}

/// Verifies terminal errors map to their stable codes with sanitized summaries.
#[test]
fn terminal_errors_map_to_stable_codes_and_sanitized_summaries() {
    assert_mappings(&[
        (
            TerminalError::NotFound.into(),
            CommandFailureCode::TerminalNotFound,
        ),
        (
            TerminalError::NotRunning.into(),
            CommandFailureCode::TerminalNotRunning,
        ),
        (
            TerminalError::ExecutionRootLimitReached.into(),
            CommandFailureCode::TerminalExecutionRootLimitReached,
        ),
        (
            TerminalError::GlobalLimitReached.into(),
            CommandFailureCode::TerminalGlobalLimitReached,
        ),
        (
            TerminalError::WriteTooLarge.into(),
            CommandFailureCode::TerminalWriteTooLarge,
        ),
        (
            TerminalError::InvalidSize.into(),
            CommandFailureCode::TerminalInvalidSize,
        ),
        (
            TerminalError::InvalidShell(SECRET_PATH.into()).into(),
            CommandFailureCode::TerminalInvalidShell,
        ),
        (
            TerminalError::SpawnFailed(SECRET_PATH.into()).into(),
            CommandFailureCode::TerminalSpawnFailed,
        ),
    ]);
}

/// Verifies turn attachment errors map to their stable codes with sanitized summaries.
#[test]
fn attachment_errors_map_to_stable_codes_and_sanitized_summaries() {
    assert_mappings(&[
        (
            AttachmentError::CountLimitExceeded.into(),
            CommandFailureCode::AttachmentCountLimitExceeded,
        ),
        (
            AttachmentError::SizeLimitExceeded.into(),
            CommandFailureCode::AttachmentSizeLimitExceeded,
        ),
        (
            AttachmentError::NotFound.into(),
            CommandFailureCode::AttachmentNotFound,
        ),
        (
            AttachmentError::Cancelled.into(),
            CommandFailureCode::AttachmentCancelled,
        ),
        (
            AttachmentError::Invalid(SECRET_PATH.into()).into(),
            CommandFailureCode::AttachmentInvalid,
        ),
    ]);
}

/// Verifies history storage and low-level I/O or database errors map to their stable codes.
#[test]
fn storage_errors_map_to_stable_codes_and_sanitized_summaries() {
    assert_mappings(&[
        (
            StorageError::InvalidHistoryCursor.into(),
            CommandFailureCode::InvalidHistoryCursor,
        ),
        (
            StorageError::DatabaseInUse.into(),
            CommandFailureCode::DatabaseInUse,
        ),
        (
            StorageError::UnsupportedDatabaseVersion.into(),
            CommandFailureCode::UnsupportedDataVersion,
        ),
        (
            RuntimeError::from(io::Error::new(io::ErrorKind::PermissionDenied, SECRET_PATH)),
            CommandFailureCode::IoError,
        ),
        (
            RuntimeError::from(rusqlite::Error::InvalidQuery),
            CommandFailureCode::DatabaseError,
        ),
    ]);
}

/// Preserves the structured SQLite-full failure without claiming an application-wide pause.
#[test]
fn sqlite_full_errors_remain_structured_without_a_global_pause_claim() {
    let sqlite_error =
        rusqlite::Error::SqliteFailure(rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_FULL), None);
    let error = RuntimeError::from(sqlite_error);
    assert_eq!(error.code(), CommandFailureCode::DiskFull);
    assert_eq!(error.summary(), "磁盘可用空间不足，请释放磁盘空间后重试",);
}

/// Verifies runtime core provider, instance, thread, and turn errors map to their stable codes.
#[test]
fn runtime_core_provider_and_turn_errors_map_to_stable_codes_and_sanitized_summaries() {
    assert_mappings(&[
        (
            RuntimeCoreError::UnknownProvider(SECRET_PATH.into()).into(),
            CommandFailureCode::UnknownProvider,
        ),
        (
            RuntimeCoreError::ProviderInstanceNotFound(SECRET_PATH.into()).into(),
            CommandFailureCode::ProviderInstanceNotFound,
        ),
        (
            RuntimeCoreError::ProviderInstanceDeleted(SECRET_PATH.into()).into(),
            CommandFailureCode::ProviderInstanceDeleted,
        ),
        (
            RuntimeCoreError::ProviderInstanceDisabled(SECRET_PATH.into()).into(),
            CommandFailureCode::ProviderInstanceDisabled,
        ),
        (
            RuntimeCoreError::ThreadNotFound.into(),
            CommandFailureCode::ThreadNotFound,
        ),
        (
            RuntimeCoreError::TurnInProgress.into(),
            CommandFailureCode::TurnInProgress,
        ),
        (
            RuntimeCoreError::TurnNotActive.into(),
            CommandFailureCode::TurnNotActive,
        ),
        (
            RuntimeCoreError::SubagentNotActive.into(),
            CommandFailureCode::SubagentNotActive,
        ),
        (
            RuntimeCoreError::SubagentCancelUnsupported.into(),
            CommandFailureCode::SubagentCancelUnsupported,
        ),
        (
            RuntimeCoreError::TurnNotFound.into(),
            CommandFailureCode::TurnNotFound,
        ),
        (
            RuntimeCoreError::TurnItemNotFound.into(),
            CommandFailureCode::TurnItemNotFound,
        ),
        (
            RuntimeCoreError::RequestClosed.into(),
            CommandFailureCode::RequestClosed,
        ),
        (
            RuntimeCoreError::InvalidReply.into(),
            CommandFailureCode::InvalidReply,
        ),
        (
            RuntimeCoreError::EmptyMessage.into(),
            CommandFailureCode::EmptyMessage,
        ),
        (
            RuntimeCoreError::EmptyThreadTitle.into(),
            CommandFailureCode::EmptyThreadTitle,
        ),
        (
            RuntimeCoreError::ThreadTitleTooLong.into(),
            CommandFailureCode::ThreadTitleTooLong,
        ),
        (
            RuntimeCoreError::ArchivedThreadCannotPin.into(),
            CommandFailureCode::ArchivedThreadCannotPin,
        ),
        (
            RuntimeCoreError::ActiveTurnCannotArchive.into(),
            CommandFailureCode::ActiveTurnCannotArchive,
        ),
    ]);
}

/// Verifies runtime core workspace, session, and lifecycle errors map to their stable codes.
#[test]
fn runtime_core_workspace_and_lifecycle_errors_map_to_stable_codes_and_sanitized_summaries() {
    assert_mappings(&[
        (
            RuntimeCoreError::ArchivedThreadReadOnly.into(),
            CommandFailureCode::ArchivedThreadReadOnly,
        ),
        (
            RuntimeCoreError::CommandConflict.into(),
            CommandFailureCode::CommandConflict,
        ),
        (
            RuntimeCoreError::WorkspaceNotFound.into(),
            CommandFailureCode::WorkspaceNotFound,
        ),
        (
            RuntimeCoreError::WorkspaceHasThreads.into(),
            CommandFailureCode::WorkspaceHasThreads,
        ),
        (
            RuntimeCoreError::WorkspaceLimitReached.into(),
            CommandFailureCode::WorkspaceLimitReached,
        ),
        (
            RuntimeCoreError::InvalidServerUrl.into(),
            CommandFailureCode::InvalidServerUrl,
        ),
        (
            RuntimeCoreError::InvalidPath.into(),
            CommandFailureCode::InvalidPath,
        ),
        (
            RuntimeCoreError::UnexpectedSession.into(),
            CommandFailureCode::UnexpectedSession,
        ),
        (
            RuntimeCoreError::ConnectionUnavailable.into(),
            CommandFailureCode::ConnectionUnavailable,
        ),
        (
            RuntimeCoreError::ShuttingDown.into(),
            CommandFailureCode::ShuttingDown,
        ),
    ]);
}

/// Verifies diagnostic bundle errors map to their stable codes with sanitized summaries.
#[test]
fn diagnostic_bundle_errors_map_to_stable_codes_and_sanitized_summaries() {
    let diag_io = DiagnosticBundleError::Io(io::Error::other(SECRET_PATH));
    assert_eq!(diag_io.code(), CommandFailureCode::DiagnosticBundleFailed);
    assert!(!diag_io.summary().is_empty());
    assert!(!diag_io.summary().contains(SECRET_PATH));
    assert_eq!(
        DiagnosticBundleError::BudgetTooSmall.code(),
        CommandFailureCode::DiagnosticBundleBudgetTooSmall
    );
}

/// Verifies Windows reserved DOS device names fall back to the safe `pamu-thread-...` export stem.
#[test]
fn export_filename_rejects_windows_reserved_device_stems() {
    let thread_id = uuid::Uuid::nil();
    let short_id = &thread_id.to_string()[..8];
    for reserved in [
        "CON", "nul.txt", "COM1", "lpt9", "  aux  ", "CON:", "CON/", ".CON", "..nul..-", "LPT1:",
    ] {
        assert_eq!(
            crate::export::sanitize_export_file_name(
                Some(reserved),
                thread_id,
                crate::export::ThreadExportFormat::Markdown
            ),
            format!("pamu-thread-{short_id}.md"),
            "reserved DOS stem must fall back safely: {reserved}"
        );
    }
    assert_eq!(
        crate::export::sanitize_export_file_name(
            Some("CON-notes"),
            thread_id,
            crate::export::ThreadExportFormat::Json
        ),
        "CON-notes.json"
    );
}

/// Shared workspace-local Git template cache for unit tests across `core/runtime/src/**/tests.rs`.
/// Stores read-only templates under `<cargo-target>/tmp/pamu-git-templates-v1` (never OS global
/// temp dir) and wraps every staging directory in a RAII `tempfile::TempDir` so no `.tmp-*` leaks.
pub(crate) mod git_template {
    use std::{
        fs,
        path::{Path, PathBuf},
    };

    /// Resolves `<target>/tmp/pamu-git-templates-v1` from the running test binary path.
    fn resolve_template_cache_root() -> PathBuf {
        if let Ok(exe) = std::env::current_exe() {
            for ancestor in exe.ancestors().skip(1) {
                if ancestor.file_name().is_some_and(|name| name == "target") {
                    return ancestor.join("tmp").join("pamu-git-templates-v1");
                }
            }
            if let Some(deps_parent) = exe.parent().and_then(Path::parent).and_then(Path::parent) {
                return deps_parent.join("tmp").join("pamu-git-templates-v1");
            }
        }
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("target")
            .join("tmp")
            .join("pamu-git-templates-v1")
    }

    /// Recursively copies `src` into `dst` (creating `dst` if missing).
    pub(crate) fn copy_dir_recursive(src: &Path, dst: &Path) {
        fs::create_dir_all(dst).unwrap();
        for entry in fs::read_dir(src).unwrap() {
            let entry = entry.unwrap();
            let src_path = entry.path();
            let dst_path = dst.join(entry.file_name());
            if entry.file_type().unwrap().is_dir() {
                copy_dir_recursive(&src_path, &dst_path);
            } else {
                fs::copy(&src_path, &dst_path).unwrap();
            }
        }
    }

    /// Invokes `use_template` with a ready read-only template directory, publishing atomically once
    /// into `<target>/tmp/pamu-git-templates-v1/<name>` and cleaning up any RAII staging directory.
    pub(crate) fn with_shared_git_template<R>(
        name: &str,
        seed: impl FnOnce(&Path),
        use_template: impl FnOnce(&Path) -> R,
    ) -> R {
        let cache_root = resolve_template_cache_root();
        fs::create_dir_all(&cache_root).unwrap();
        let target = cache_root.join(name);
        let sentinel = target.join(".ready");
        if sentinel.is_file() {
            return use_template(&target);
        }

        let staging = tempfile::Builder::new()
            .prefix(&format!(".tmp-{name}-"))
            .tempdir_in(&cache_root)
            .unwrap();
        seed(staging.path());
        fs::write(staging.path().join(".ready"), b"ok").unwrap();

        if fs::rename(staging.path(), &target).is_ok() {
            let _ = staging.keep();
            return use_template(&target);
        }

        if sentinel.is_file() {
            drop(staging);
            return use_template(&target);
        }

        // Another process is still renaming or holding a handle on Windows; use our RAII staging
        // directory directly and let `TempDir::drop` remove it cleanly as soon as `use_template` ends.
        use_template(staging.path())
    }
}
