//! In-memory terminal session registry tracking open and optimistically closing PTY sessions,
//! global active PTY cap enforcement (counting both active open and active in-flight closing
//! sessions), exited-tab eviction, cwd boundary validation, and stable tab label allocation.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
};

use pamu_platform::paths::canonicalize_normalized;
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

/// Partitioned sessions matched by `SessionRegistry::begin_close_matching`:
/// newly transitioned open sessions plus already-closing sessions still awaiting OS reclamation.
pub(super) struct CloseMatchingTargets {
    pub(super) newly_closed: Vec<(Uuid, Arc<SessionHandle>)>,
    pub(super) already_closing: Vec<Arc<SessionHandle>>,
}

/// Atomic registry separating visible open sessions from sessions undergoing background reclamation.
#[derive(Default)]
pub(super) struct SessionRegistry {
    pub(super) sessions: HashMap<Uuid, Arc<SessionHandle>>,
    pub(super) closing: HashMap<Uuid, Arc<SessionHandle>>,
}

impl SessionRegistry {
    /// Counts all live OS PTYs across both open sessions and active sessions still being reclaimed.
    pub(super) fn active_pty_count(&self) -> usize {
        self.sessions
            .values()
            .chain(self.closing.values())
            .filter(|session| session.is_active_pty())
            .count()
    }

    /// Enforces `max_global_active` across open and in-flight closing active PTYs without evicting live sessions.
    pub(super) fn check_global_active_cap(
        &self,
        max_global_active: usize,
    ) -> Result<(), RuntimeError> {
        if self.active_pty_count() >= max_global_active {
            return Err(RuntimeError::Terminal(
                crate::error::TerminalError::GlobalLimitReached,
            ));
        }
        Ok(())
    }

    /// Moves one open session into `closing` atomically so `list` hides it immediately while keeping
    /// its active slot and shutdown tracking intact until process-tree reclamation finishes.
    pub(super) fn begin_close(
        &mut self,
        terminal_id: Uuid,
    ) -> Result<Arc<SessionHandle>, RuntimeError> {
        let session = self
            .sessions
            .remove(&terminal_id)
            .ok_or(RuntimeError::Terminal(
                crate::error::TerminalError::NotFound,
            ))?;
        self.closing.insert(terminal_id, Arc::clone(&session));
        Ok(session)
    }

    /// Moves every open session matching `predicate` into `closing` atomically and snapshots
    /// any already-closing sessions matching `predicate` so callers await full reclamation.
    pub(super) fn begin_close_matching(
        &mut self,
        predicate: impl Fn(&SessionHandle) -> bool,
    ) -> CloseMatchingTargets {
        let already_closing: Vec<Arc<SessionHandle>> = self
            .closing
            .values()
            .filter(|session| predicate(session))
            .cloned()
            .collect();
        let ids: Vec<Uuid> = self
            .sessions
            .iter()
            .filter(|(_, session)| predicate(session))
            .map(|(&id, _)| id)
            .collect();
        let mut newly_closed = Vec::with_capacity(ids.len());
        for id in ids {
            if let Some(session) = self.sessions.remove(&id) {
                self.closing.insert(id, Arc::clone(&session));
                newly_closed.push((id, session));
            }
        }
        CloseMatchingTargets {
            newly_closed,
            already_closing,
        }
    }

    /// Marks background reclamation finished for `terminal_id`, releasing any closing slot.
    pub(super) fn finish_close(&mut self, terminal_id: Uuid) {
        self.closing.remove(&terminal_id);
    }

    /// Drains all open sessions and snapshots all in-flight closing sessions for parallel shutdown reclamation.
    pub(super) fn take_all_for_shutdown(
        &mut self,
    ) -> (Vec<Arc<SessionHandle>>, Vec<Arc<SessionHandle>>) {
        let open = self.sessions.drain().map(|(_, session)| session).collect();
        let in_flight_closing = self.closing.values().cloned().collect();
        (open, in_flight_closing)
    }
}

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
pub(super) fn validate_terminal_cwd(
    workspace_root: &Path,
    relative_cwd: Option<&str>,
) -> Result<PathBuf, RuntimeError> {
    if workspace_root.as_os_str().is_empty() {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::WorkspaceNotFound,
        ));
    }
    let canonical_root = canonicalize_normalized(workspace_root).map_err(|_| {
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
