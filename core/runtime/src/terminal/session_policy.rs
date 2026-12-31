//! Terminal session policy helpers: exited-session retention caps, workspace-bounded `cwd`
//! validation, PTY dimension bounds, and deterministic per-root tab label allocation.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
};

use uuid::Uuid;

use crate::{RuntimeError, workspace_files::resolve_workspace_directory_path};

use super::{
    model::{TERMINAL_MAX_COLS, TERMINAL_MAX_ROWS, TERMINAL_MIN_COLS, TERMINAL_MIN_ROWS},
    pty_session::SessionHandle,
};

/// Maximum retained exited terminal tabs per execution root before evicting the oldest exited tab.
const MAX_EXITED_TERMINALS_PER_ROOT: usize = 16;
/// Maximum retained exited terminal tabs globally before evicting the oldest exited tab.
const MAX_GLOBAL_EXITED_TERMINALS: usize = 64;

/// Evicts the oldest non-active (`Exited`/`Error`) terminal sessions exceeding per-root or global caps
/// so retained scrollback buffers and exited OS process guards never grow without bound.
pub(super) fn evict_excess_exited_sessions(
    sessions: &mut HashMap<Uuid, Arc<SessionHandle>>,
    workspace_id: Uuid,
    execution_root_key: &str,
) -> Vec<Arc<SessionHandle>> {
    let mut evicted = Vec::new();
    let mut root_exited: Vec<(i64, Uuid)> = sessions
        .iter()
        .filter(|(_, s)| {
            !s.is_active_pty()
                && s.workspace_id() == workspace_id
                && s.execution_root_key() == execution_root_key
        })
        .map(|(&id, s)| (s.info().updated_at, id))
        .collect();
    if root_exited.len() > MAX_EXITED_TERMINALS_PER_ROOT {
        root_exited.sort_unstable();
        let excess = root_exited.len() - MAX_EXITED_TERMINALS_PER_ROOT;
        for (_, id) in root_exited.into_iter().take(excess) {
            if let Some(session) = sessions.remove(&id) {
                evicted.push(session);
            }
        }
    }

    let mut global_exited: Vec<(i64, Uuid)> = sessions
        .iter()
        .filter(|(_, s)| !s.is_active_pty())
        .map(|(&id, s)| (s.info().updated_at, id))
        .collect();
    if global_exited.len() > MAX_GLOBAL_EXITED_TERMINALS {
        global_exited.sort_unstable();
        let excess = global_exited.len() - MAX_GLOBAL_EXITED_TERMINALS;
        for (_, id) in global_exited.into_iter().take(excess) {
            if let Some(session) = sessions.remove(&id) {
                evicted.push(session);
            }
        }
    }
    evicted
}

/// Validates that `workspace_root` exists on disk as a directory and resolves an optional
/// workspace-relative `cwd` strictly through Pamu's unified workspace path boundary.
pub(crate) fn validate_terminal_cwd(
    workspace_root: &Path,
    relative_cwd: Option<&str>,
) -> Result<PathBuf, RuntimeError> {
    if workspace_root.as_os_str().is_empty() {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::WorkspaceNotFound,
        ));
    }
    let canonical_root = dunce::canonicalize(workspace_root).map_err(|_| {
        RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::EntryNotFound)
    })?;
    if !canonical_root.is_dir() {
        return Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::PathNotDirectory,
        ));
    }
    let resolved = resolve_workspace_directory_path(&canonical_root, relative_cwd)?;
    Ok(resolved.canonical_path)
}

/// Validates PTY column count bounds.
pub(super) fn validate_cols(cols: u16) -> Result<u16, RuntimeError> {
    if !(TERMINAL_MIN_COLS..=TERMINAL_MAX_COLS).contains(&cols) {
        return Err(RuntimeError::Terminal(
            crate::error::TerminalError::InvalidSize,
        ));
    }
    Ok(cols)
}

/// Validates PTY row count bounds.
pub(super) fn validate_rows(rows: u16) -> Result<u16, RuntimeError> {
    if !(TERMINAL_MIN_ROWS..=TERMINAL_MAX_ROWS).contains(&rows) {
        return Err(RuntimeError::Terminal(
            crate::error::TerminalError::InvalidSize,
        ));
    }
    Ok(rows)
}

/// Computes the smallest available stable tab label (`<dir>`, `<dir> 2`, ...) in one execution root.
pub(super) fn allocate_stable_label(
    sessions: &HashMap<Uuid, Arc<SessionHandle>>,
    workspace_id: Uuid,
    execution_root_key: &str,
    canonical_cwd: &Path,
) -> String {
    let base = canonical_cwd
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or("terminal");
    let used: HashSet<String> = sessions
        .values()
        .filter(|session| {
            session.workspace_id() == workspace_id
                && session.execution_root_key() == execution_root_key
        })
        .map(|session| session.info().label)
        .collect();
    if !used.contains(base) {
        return base.to_string();
    }
    let mut index = 2usize;
    loop {
        let candidate = format!("{base} {index}");
        if !used.contains(&candidate) {
            return candidate;
        }
        index += 1;
    }
}
