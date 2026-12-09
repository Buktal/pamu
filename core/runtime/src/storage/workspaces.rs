//! Workspace table persistence: listing, lookup, canonical upsert with bounded empty-workspace
//! eviction, directory relocation with thread merge, and safe removal.

use std::path::PathBuf;

use rusqlite::{OptionalExtension, Row, Transaction, params};
use uuid::Uuid;

use crate::{RuntimeError, workspace::CanonicalWorkspace};

use super::Store;

/// Maximum number of local workspaces persisted in `agent.sqlite3`.
/// Exceeding the cap evicts the oldest workspace with zero threads, or rejects when all workspaces hold threads.
pub(crate) const MAX_WORKSPACES: usize = 200;

/// Persisted workspace row before live filesystem and Git status probing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct StoredWorkspace {
    pub id: Uuid,
    pub path: PathBuf,
    pub name: String,
    pub last_opened_at: i64,
}

impl Store {
    /// Lists all registered local workspaces ordered by most recently opened first.
    pub fn list_workspaces(&self) -> Result<Vec<StoredWorkspace>, RuntimeError> {
        let mut statement = self.connection.prepare(
            "SELECT id, path, name, last_opened_at FROM workspaces ORDER BY last_opened_at DESC, rowid DESC",
        )?;
        Ok(statement
            .query_map([], read_workspace)?
            .collect::<Result<_, _>>()?)
    }

    /// Loads one registered local workspace by identifier, returning `WorkspaceNotFound` when absent.
    pub fn workspace(&self, workspace_id: Uuid) -> Result<StoredWorkspace, RuntimeError> {
        self.connection
            .query_row(
                "SELECT id, path, name, last_opened_at FROM workspaces WHERE id = ?",
                [workspace_id],
                read_workspace,
            )
            .optional()?
            .ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::WorkspaceNotFound,
            ))
    }

    /// Registers a canonical local workspace or refreshes its recency timestamp if already registered.
    pub fn upsert_workspace(
        &mut self,
        canonical: &CanonicalWorkspace,
        now_ms: i64,
    ) -> Result<StoredWorkspace, RuntimeError> {
        let tx = self.connection.transaction()?;
        let stored = upsert_workspace_in_tx(&tx, canonical, now_ms)?;
        tx.commit()?;
        self.record_write_tx();
        Ok(stored)
    }

    /// Relocates a workspace (and its bound threads) to a new canonical directory, merging if the target already exists.
    pub fn relocate_workspace(
        &mut self,
        workspace_id: Uuid,
        target: &CanonicalWorkspace,
        now_ms: i64,
    ) -> Result<StoredWorkspace, RuntimeError> {
        let tx = self.connection.transaction()?;
        let exists: Option<Uuid> = tx
            .query_row(
                "SELECT id FROM workspaces WHERE id = ?",
                [workspace_id],
                |row| row.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::WorkspaceNotFound,
            ));
        }

        let conflicting: Option<Uuid> = tx
            .query_row(
                "SELECT id FROM workspaces WHERE identity_key = ?",
                [&target.identity_key],
                |row| row.get(0),
            )
            .optional()?;

        let surviving_id = if let Some(existing_id) = conflicting.filter(|id| *id != workspace_id) {
            // Merge threads into the already-registered physical directory; update `workspace` ONLY for
            // main-directory threads (`worktree_path IS NULL`) so worktree-bound threads keep their own paths.
            tx.execute(
                "UPDATE threads SET workspace_id = ?, workspace = ? WHERE workspace_id = ? AND worktree_path IS NULL",
                params![existing_id, &target.path_str, workspace_id],
            )?;
            tx.execute(
                "UPDATE threads SET workspace_id = ? WHERE workspace_id = ? AND worktree_path IS NOT NULL",
                params![existing_id, workspace_id],
            )?;
            tx.execute("DELETE FROM workspaces WHERE id = ?", [workspace_id])?;
            tx.execute(
                "UPDATE workspaces SET path = ?, name = ?, last_opened_at = ? WHERE id = ?",
                params![&target.path_str, &target.name, now_ms, existing_id],
            )?;
            existing_id
        } else {
            tx.execute(
                "UPDATE workspaces SET path = ?, identity_key = ?, name = ?, last_opened_at = ? WHERE id = ?",
                params![
                    &target.path_str,
                    &target.identity_key,
                    &target.name,
                    now_ms,
                    workspace_id,
                ],
            )?;
            tx.execute(
                "UPDATE threads SET workspace = ? WHERE workspace_id = ? AND worktree_path IS NULL",
                params![&target.path_str, workspace_id],
            )?;
            workspace_id
        };

        tx.commit()?;
        self.record_write_tx();
        Ok(StoredWorkspace {
            id: surviving_id,
            path: target.path.clone(),
            name: target.name.clone(),
            last_opened_at: now_ms,
        })
    }

    /// Removes a registered workspace when it has no associated threads.
    pub fn remove_workspace(&mut self, workspace_id: Uuid) -> Result<(), RuntimeError> {
        let tx = self.connection.transaction()?;
        let thread_count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM threads WHERE workspace_id = ?",
            [workspace_id],
            |row| row.get(0),
        )?;
        if thread_count > 0 {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::WorkspaceHasThreads,
            ));
        }
        let removed = tx.execute("DELETE FROM workspaces WHERE id = ?", [workspace_id])?;
        if removed == 0 {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::WorkspaceNotFound,
            ));
        }
        tx.commit()?;
        self.record_write_tx();
        Ok(())
    }
}

/// Upserts a canonical workspace inside an open transaction while enforcing `MAX_WORKSPACES`.
pub(super) fn upsert_workspace_in_tx(
    tx: &Transaction<'_>,
    canonical: &CanonicalWorkspace,
    now_ms: i64,
) -> Result<StoredWorkspace, RuntimeError> {
    let existing: Option<Uuid> = tx
        .query_row(
            "SELECT id FROM workspaces WHERE identity_key = ?",
            [&canonical.identity_key],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(id) = existing {
        tx.execute(
            "UPDATE workspaces SET path = ?, name = ?, last_opened_at = ? WHERE id = ?",
            params![&canonical.path_str, &canonical.name, now_ms, id],
        )?;
        return Ok(StoredWorkspace {
            id,
            path: canonical.path.clone(),
            name: canonical.name.clone(),
            last_opened_at: now_ms,
        });
    }

    let count: i64 = tx.query_row("SELECT COUNT(*) FROM workspaces", [], |row| row.get(0))?;
    if count as usize >= MAX_WORKSPACES {
        // Evict the oldest empty workspace to keep storage bounded without discarding user thread history.
        let evict_id: Option<Uuid> = tx
            .query_row(
                "SELECT w.id FROM workspaces w
                 WHERE NOT EXISTS (SELECT 1 FROM threads t WHERE t.workspace_id = w.id)
                 ORDER BY w.last_opened_at ASC, w.rowid ASC
                 LIMIT 1",
                [],
                |row| row.get(0),
            )
            .optional()?;
        let Some(id_to_evict) = evict_id else {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::WorkspaceLimitReached,
            ));
        };
        tx.execute("DELETE FROM workspaces WHERE id = ?", [id_to_evict])?;
    }

    let id = Uuid::new_v4();
    tx.execute(
        "INSERT INTO workspaces (id, path, identity_key, name, last_opened_at) VALUES (?, ?, ?, ?, ?)",
        params![
            id,
            &canonical.path_str,
            &canonical.identity_key,
            &canonical.name,
            now_ms,
        ],
    )?;
    Ok(StoredWorkspace {
        id,
        path: canonical.path.clone(),
        name: canonical.name.clone(),
        last_opened_at: now_ms,
    })
}

/// Maps a `workspaces` table row into an internal `StoredWorkspace`.
fn read_workspace(row: &Row<'_>) -> rusqlite::Result<StoredWorkspace> {
    Ok(StoredWorkspace {
        id: row.get("id")?,
        path: row.get::<_, String>("path")?.into(),
        name: row.get("name")?,
        last_opened_at: row.get("last_opened_at")?,
    })
}
