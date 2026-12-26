//! Workspace table persistence: listing, lookup, canonical upsert with bounded empty-workspace
//! eviction, directory relocation with thread merge, and safe removal.

use std::path::PathBuf;

use pamu_provider_api::PermissionMode;
use rusqlite::{OptionalExtension, Row, Transaction, params};
use uuid::Uuid;

use crate::{RuntimeError, error::RuntimeCoreError, workspace::CanonicalWorkspace};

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
    pub default_instance_id: Option<String>,
    pub default_model_id: Option<String>,
    pub default_permission_mode: Option<PermissionMode>,
}

/// Shared column list selected from `workspaces`.
const WORKSPACE_COLUMNS: &str = "id, path, name, last_opened_at, default_instance_id, default_model_id, default_permission_mode";

/// Migrates extension trust grants and enable/disable overrides before a merged workspace row is
/// deleted, keeping the newest `updated_at` row on primary-key conflicts.
fn migrate_workspace_extensions_tx(
    tx: &Transaction<'_>,
    workspace_id: Uuid,
    existing_id: Uuid,
) -> Result<(), RuntimeError> {
    tx.execute(
        "INSERT INTO workspace_extension_trusts (
             workspace_id, extension_kind, extension_key, declaration_digest, granted_at, updated_at
         )
         SELECT ?1, extension_kind, extension_key, declaration_digest, granted_at, updated_at
         FROM workspace_extension_trusts
         WHERE workspace_id = ?2
         ON CONFLICT(workspace_id, extension_kind, extension_key) DO UPDATE SET
             declaration_digest = CASE
                 WHEN excluded.updated_at >= workspace_extension_trusts.updated_at
                     THEN excluded.declaration_digest
                 ELSE workspace_extension_trusts.declaration_digest
             END,
             granted_at = CASE
                 WHEN excluded.updated_at >= workspace_extension_trusts.updated_at
                     THEN excluded.granted_at
                 ELSE workspace_extension_trusts.granted_at
             END,
             updated_at = MAX(workspace_extension_trusts.updated_at, excluded.updated_at)",
        params![existing_id, workspace_id],
    )?;
    tx.execute(
        "INSERT INTO workspace_extension_overrides (
             workspace_id, extension_kind, extension_key, is_enabled, updated_at
         )
         SELECT ?1, extension_kind, extension_key, is_enabled, updated_at
         FROM workspace_extension_overrides
         WHERE workspace_id = ?2
         ON CONFLICT(workspace_id, extension_kind, extension_key) DO UPDATE SET
             is_enabled = CASE
                 WHEN excluded.updated_at >= workspace_extension_overrides.updated_at
                     THEN excluded.is_enabled
                 ELSE workspace_extension_overrides.is_enabled
             END,
             updated_at = MAX(workspace_extension_overrides.updated_at, excluded.updated_at)",
        params![existing_id, workspace_id],
    )?;
    Ok(())
}

/// Merges a relocated workspace into an already-registered conflicting `existing_id` transactionally.
fn merge_workspace_records_tx(
    tx: &Transaction<'_>,
    workspace_id: Uuid,
    existing_id: Uuid,
    target: &CanonicalWorkspace,
    now_ms: i64,
) -> Result<(), RuntimeError> {
    // Merge threads into the already-registered physical directory; update `execution_root_path` ONLY for
    // main-directory threads (`worktree_path IS NULL`) so worktree-bound threads keep their own paths.
    tx.execute(
        "UPDATE threads SET workspace_id = ?, execution_root_path = ? WHERE workspace_id = ? AND worktree_path IS NULL",
        params![existing_id, &target.path_str, workspace_id],
    )?;
    tx.execute(
        "UPDATE threads SET workspace_id = ? WHERE workspace_id = ? AND worktree_path IS NOT NULL",
        params![existing_id, workspace_id],
    )?;
    tx.execute(
        "UPDATE usage_records SET workspace_id = ? WHERE workspace_id = ?",
        params![existing_id, workspace_id],
    )?;
    tx.execute(
        "INSERT INTO usage_daily_rollups (
             local_date, workspace_id, provider_id, instance_id, model_id,
             turn_count, input_tokens, output_tokens, cache_read_tokens,
             cache_write_tokens, reasoning_tokens, known_cost_nanodollars,
             estimated_cost_nanodollars, cache_savings_nanodollars, known_cost_turn_count,
             estimated_cost_turn_count, unknown_cost_turn_count, total_duration_ms
         )
         SELECT local_date, ?1, provider_id, instance_id, model_id,
                turn_count, input_tokens, output_tokens, cache_read_tokens,
                cache_write_tokens, reasoning_tokens, known_cost_nanodollars,
                estimated_cost_nanodollars, cache_savings_nanodollars, known_cost_turn_count,
                estimated_cost_turn_count, unknown_cost_turn_count, total_duration_ms
         FROM usage_daily_rollups
         WHERE workspace_id = ?2
         ON CONFLICT(local_date, workspace_id, provider_id, instance_id, model_id) DO UPDATE SET
             turn_count = turn_count + excluded.turn_count,
             input_tokens = input_tokens + excluded.input_tokens,
             output_tokens = output_tokens + excluded.output_tokens,
             cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
             cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
             reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens,
             known_cost_nanodollars = known_cost_nanodollars + excluded.known_cost_nanodollars,
             estimated_cost_nanodollars = estimated_cost_nanodollars + excluded.estimated_cost_nanodollars,
             cache_savings_nanodollars = cache_savings_nanodollars + excluded.cache_savings_nanodollars,
             known_cost_turn_count = known_cost_turn_count + excluded.known_cost_turn_count,
             estimated_cost_turn_count = estimated_cost_turn_count + excluded.estimated_cost_turn_count,
             unknown_cost_turn_count = unknown_cost_turn_count + excluded.unknown_cost_turn_count,
             total_duration_ms = total_duration_ms + excluded.total_duration_ms",
        params![existing_id, workspace_id],
    )?;
    tx.execute(
        "DELETE FROM usage_daily_rollups WHERE workspace_id = ?",
        [workspace_id],
    )?;
    tx.execute(
        "UPDATE scheduled_tasks SET workspace_id = ? WHERE workspace_id = ?",
        params![existing_id, workspace_id],
    )?;
    migrate_workspace_extensions_tx(tx, workspace_id, existing_id)?;
    tx.execute("DELETE FROM workspaces WHERE id = ?", [workspace_id])?;
    tx.execute(
        "UPDATE workspaces
         SET path = ?1, name = ?2, last_opened_at = ?3, updated_at = MAX(updated_at, ?3)
         WHERE id = ?4",
        params![&target.path_str, &target.name, now_ms, existing_id],
    )?;
    Ok(())
}

impl Store {
    /// Lists all registered local workspaces ordered by most recently opened first.
    pub fn list_workspaces(&self) -> Result<Vec<StoredWorkspace>, RuntimeError> {
        let sql = format!(
            "SELECT {WORKSPACE_COLUMNS} FROM workspaces ORDER BY last_opened_at DESC, id DESC"
        );
        let mut statement = self.connection.prepare_cached(&sql)?;
        Ok(statement
            .query_map([], read_workspace)?
            .collect::<Result<_, _>>()?)
    }

    /// Loads one registered local workspace by identifier, returning `WorkspaceNotFound` when absent.
    pub fn workspace(&self, workspace_id: Uuid) -> Result<StoredWorkspace, RuntimeError> {
        let sql = format!("SELECT {WORKSPACE_COLUMNS} FROM workspaces WHERE id = ?");
        let mut statement = self.connection.prepare_cached(&sql)?;
        statement
            .query_row([workspace_id], read_workspace)
            .optional()?
            .ok_or(RuntimeError::Core(RuntimeCoreError::WorkspaceNotFound))
    }

    /// Updates persisted default instance/model/permission presets on `workspace_id`.
    pub fn update_workspace_defaults(
        &mut self,
        workspace_id: Uuid,
        default_instance_id: Option<&str>,
        default_model_id: Option<&str>,
        default_permission_mode: Option<PermissionMode>,
    ) -> Result<StoredWorkspace, RuntimeError> {
        let tx = self.write_tx()?;
        let now_ms = crate::support::now_epoch_millis();
        let updated = {
            let mut stmt = tx.prepare_cached(
                "UPDATE workspaces
                 SET default_instance_id = ?, default_model_id = ?, default_permission_mode = ?, updated_at = ?
                 WHERE id = ?",
            )?;
            stmt.execute(params![
                default_instance_id,
                default_model_id,
                default_permission_mode.map(PermissionMode::as_str),
                now_ms,
                workspace_id,
            ])?
        };
        if updated == 0 {
            return Err(RuntimeError::Core(RuntimeCoreError::WorkspaceNotFound));
        }
        let stored = {
            let sql = format!("SELECT {WORKSPACE_COLUMNS} FROM workspaces WHERE id = ?");
            let mut stmt = tx.prepare_cached(&sql)?;
            stmt.query_row([workspace_id], read_workspace)?
        };
        tx.commit()?;
        Ok(stored)
    }

    /// Registers a canonical local workspace or refreshes its recency timestamp if already registered.
    pub fn upsert_workspace(
        &mut self,
        canonical: &CanonicalWorkspace,
        now_ms: i64,
    ) -> Result<StoredWorkspace, RuntimeError> {
        let tx = self.write_tx()?;
        let stored = upsert_workspace_in_tx(&tx, canonical, now_ms)?;
        tx.commit()?;
        Ok(stored)
    }

    /// Relocates a workspace (and its bound threads) to a new canonical directory, merging if the target already exists.
    pub fn relocate_workspace(
        &mut self,
        workspace_id: Uuid,
        target: &CanonicalWorkspace,
        now_ms: i64,
    ) -> Result<StoredWorkspace, RuntimeError> {
        let tx = self.write_tx()?;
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
            merge_workspace_records_tx(&tx, workspace_id, existing_id, target, now_ms)?;
            existing_id
        } else {
            tx.execute(
                "UPDATE workspaces SET path = ?1, identity_key = ?2, name = ?3, last_opened_at = ?4, updated_at = ?4 WHERE id = ?5",
                params![
                    &target.path_str,
                    &target.identity_key,
                    &target.name,
                    now_ms,
                    workspace_id,
                ],
            )?;
            tx.execute(
                "UPDATE threads SET execution_root_path = ? WHERE workspace_id = ? AND worktree_path IS NULL",
                params![&target.path_str, workspace_id],
            )?;
            workspace_id
        };

        let stored = {
            let sql = format!("SELECT {WORKSPACE_COLUMNS} FROM workspaces WHERE id = ?");
            let mut stmt = tx.prepare_cached(&sql)?;
            stmt.query_row([surviving_id], read_workspace)?
        };
        tx.commit()?;
        Ok(stored)
    }

    /// Removes a registered workspace when it has no associated threads.
    pub fn remove_workspace(&mut self, workspace_id: Uuid) -> Result<(), RuntimeError> {
        let tx = self.write_tx()?;
        let thread_count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM threads WHERE workspace_id = ?",
            [workspace_id],
            |row| row.get(0),
        )?;
        let task_count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM scheduled_tasks WHERE workspace_id = ?",
            [workspace_id],
            |row| row.get(0),
        )?;
        if thread_count > 0 || task_count > 0 {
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
        tx.prepare_cached(
            "UPDATE workspaces SET path = ?1, name = ?2, last_opened_at = ?3, updated_at = MAX(updated_at, ?3) WHERE id = ?4",
        )?
        .execute(params![&canonical.path_str, &canonical.name, now_ms, id])?;
        let sql = format!("SELECT {WORKSPACE_COLUMNS} FROM workspaces WHERE id = ?");
        return Ok(tx.prepare_cached(&sql)?.query_row([id], read_workspace)?);
    }

    let count: i64 = tx.query_row("SELECT COUNT(*) FROM workspaces", [], |row| row.get(0))?;
    if count as usize >= MAX_WORKSPACES {
        // Evict the oldest empty workspace to keep storage bounded without discarding user thread history.
        let evict_id: Option<Uuid> = tx
            .query_row(
                "SELECT w.id FROM workspaces w
                 WHERE NOT EXISTS (SELECT 1 FROM threads t WHERE t.workspace_id = w.id)
                   AND NOT EXISTS (SELECT 1 FROM scheduled_tasks s WHERE s.workspace_id = w.id)
                 ORDER BY w.last_opened_at ASC, w.id ASC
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
        "INSERT INTO workspaces (id, path, identity_key, name, last_opened_at, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?5)",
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
        default_instance_id: None,
        default_model_id: None,
        default_permission_mode: None,
    })
}

/// Maps a `workspaces` table row into an internal `StoredWorkspace`.
fn read_workspace(row: &Row<'_>) -> rusqlite::Result<StoredWorkspace> {
    let default_permission_mode = row
        .get::<_, Option<String>>("default_permission_mode")?
        .as_deref()
        .map(|raw| PermissionMode::parse(raw).ok_or(rusqlite::types::FromSqlError::InvalidType))
        .transpose()?;
    Ok(StoredWorkspace {
        id: row.get("id")?,
        path: row.get::<_, String>("path")?.into(),
        name: row.get("name")?,
        last_opened_at: row.get("last_opened_at")?,
        default_instance_id: row.get("default_instance_id")?,
        default_model_id: row.get("default_model_id")?,
        default_permission_mode,
    })
}
