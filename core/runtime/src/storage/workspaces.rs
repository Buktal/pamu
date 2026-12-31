//! Workspace table persistence: listing, lookup, canonical upsert with bounded empty-workspace
//! eviction, directory relocation with thread merge, and safe removal.

use std::collections::HashSet;
use std::path::PathBuf;

use pamu_provider_api::PermissionMode;
use rusqlite::{OptionalExtension, Row, Transaction, params};
use uuid::Uuid;

use crate::{
    RuntimeError, error::RuntimeCoreError, model::WorkspaceRemovePreview,
    workspace::CanonicalWorkspace, worktrees::WorkspaceScriptDefinition,
};

use super::{
    Store,
    checkpoints::{StoredCheckpointRef, collect_threads_checkpoint_refs_tx},
    threads::{
        DEFAULT_INCREMENTAL_VACUUM_PAGES, MAX_VACUUM_BATCHES_PER_BATCH_DELETE,
        reconcile_bound_scheduled_tasks_on_thread_inactive_tx,
    },
};

/// Records captured atomically inside `Store::remove_workspace` for post-commit off-lock cleanup.
#[derive(Clone, Debug)]
pub(crate) struct RemovedWorkspaceRecords {
    pub workspace_path: PathBuf,
    pub deleted_thread_ids: Vec<Uuid>,
    pub checkpoint_refs: Vec<StoredCheckpointRef>,
}

/// Maximum number of local workspaces persisted in `agent.sqlite3`.
/// Exceeding the cap evicts the oldest workspace with zero threads, or rejects when all workspaces hold threads.
pub(crate) const MAX_WORKSPACES: usize = 200;

/// Persisted workspace row before live filesystem and Git status probing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct StoredWorkspace {
    pub id: Uuid,
    pub path: PathBuf,
    pub name: String,
    pub sort_order: i64,
    pub last_opened_at: i64,
    pub default_instance_id: Option<String>,
    pub default_model_id: Option<String>,
    pub default_permission_mode: Option<PermissionMode>,
    pub auto_run_worktree_setup: bool,
    pub local_scripts: Vec<WorkspaceScriptDefinition>,
    pub trusted_repo_scripts: bool,
}

/// Shared column list selected from `workspaces`.
const WORKSPACE_COLUMNS: &str = "id, path, name, sort_order, last_opened_at, default_instance_id, default_model_id, default_permission_mode, auto_run_worktree_setup, local_scripts_json, trusted_repo_scripts";

/// Migrates extension enable/disable overrides before a merged workspace row is deleted,
/// keeping the newest `updated_at` row on primary-key conflicts.
fn migrate_workspace_extensions_tx(
    tx: &Transaction<'_>,
    workspace_id: Uuid,
    existing_id: Uuid,
) -> Result<(), RuntimeError> {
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
    let (source_auto_run, source_trusted, source_scripts_json): (i64, i64, String) = tx.query_row(
        "SELECT auto_run_worktree_setup, trusted_repo_scripts, local_scripts_json FROM workspaces WHERE id = ?",
        [workspace_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    let existing_scripts_json: String = tx.query_row(
        "SELECT local_scripts_json FROM workspaces WHERE id = ?",
        [existing_id],
        |row| row.get(0),
    )?;
    let merged_scripts_json =
        merge_local_scripts_json(&existing_scripts_json, &source_scripts_json);
    tx.execute("DELETE FROM workspaces WHERE id = ?", [workspace_id])?;
    tx.execute(
        "UPDATE workspaces
         SET path = ?1,
             name = ?2,
             auto_run_worktree_setup = MAX(auto_run_worktree_setup, ?5),
             trusted_repo_scripts = MAX(trusted_repo_scripts, ?6),
             local_scripts_json = ?7,
             last_opened_at = ?3,
             updated_at = MAX(updated_at, ?3)
         WHERE id = ?4",
        params![
            &target.path_str,
            &target.name,
            now_ms,
            existing_id,
            source_auto_run,
            source_trusted,
            merged_scripts_json,
        ],
    )?;
    recompact_workspace_sort_orders_tx(tx)?;
    Ok(())
}

/// Re-compacts `workspaces.sort_order` to contiguous `0..n` values while preserving current order.
fn recompact_workspace_sort_orders_tx(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    let ids: Vec<Uuid> = tx
        .prepare_cached("SELECT id FROM workspaces ORDER BY sort_order ASC, id ASC")?
        .query_map([], |row| row.get(0))?
        .collect::<Result<Vec<_>, _>>()?;
    let mut assign = tx.prepare_cached("UPDATE workspaces SET sort_order = ?1 WHERE id = ?2")?;
    for (idx, id) in ids.iter().enumerate() {
        assign.execute(params![idx as i64, id])?;
    }
    Ok(())
}

impl Store {
    /// Lists all registered local workspaces in their fixed user-configured `sort_order`.
    pub fn list_workspaces(&self) -> Result<Vec<StoredWorkspace>, RuntimeError> {
        let sql =
            format!("SELECT {WORKSPACE_COLUMNS} FROM workspaces ORDER BY sort_order ASC, id ASC");
        let mut statement = self.connection.prepare_cached(&sql)?;
        Ok(statement
            .query_map([], read_workspace)?
            .collect::<Result<_, _>>()?)
    }

    /// Persists an explicit workspace ordering atomically, preserving any unlisted workspaces at the tail.
    pub fn reorder_workspaces(
        &mut self,
        workspace_ids: &[Uuid],
    ) -> Result<Vec<StoredWorkspace>, RuntimeError> {
        let tx = self.write_tx()?;
        let existing_ids: Vec<Uuid> = tx
            .prepare_cached("SELECT id FROM workspaces ORDER BY sort_order ASC, id ASC")?
            .query_map([], |row| row.get(0))?
            .collect::<Result<Vec<_>, _>>()?;
        let existing_set: HashSet<Uuid> = existing_ids.iter().copied().collect();
        let mut seen = HashSet::with_capacity(existing_ids.len());
        let mut ordered = Vec::with_capacity(existing_ids.len());

        for &id in workspace_ids {
            if existing_set.contains(&id) && seen.insert(id) {
                ordered.push(id);
            }
        }
        for id in existing_ids {
            if seen.insert(id) {
                ordered.push(id);
            }
        }

        {
            let mut assign =
                tx.prepare_cached("UPDATE workspaces SET sort_order = ?1 WHERE id = ?2")?;
            for (idx, id) in ordered.iter().enumerate() {
                assign.execute(params![idx as i64, id])?;
            }
        }

        let listed = {
            let sql = format!(
                "SELECT {WORKSPACE_COLUMNS} FROM workspaces ORDER BY sort_order ASC, id ASC"
            );
            let mut statement = tx.prepare_cached(&sql)?;
            statement
                .query_map([], read_workspace)?
                .collect::<Result<Vec<_>, _>>()?
        };
        tx.commit()?;
        Ok(listed)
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

    /// Updates the workspace-level preference controlling automatic worktree setup script execution.
    pub fn update_workspace_auto_run_worktree_setup(
        &mut self,
        workspace_id: Uuid,
        auto_run_worktree_setup: bool,
    ) -> Result<StoredWorkspace, RuntimeError> {
        let tx = self.write_tx()?;
        let now_ms = crate::support::now_epoch_millis();
        let updated = {
            let mut stmt = tx.prepare_cached(
                "UPDATE workspaces
                 SET auto_run_worktree_setup = ?, updated_at = ?
                 WHERE id = ?",
            )?;
            stmt.execute(params![
                i64::from(auto_run_worktree_setup),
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

    /// Persists validated local workspace script overrides on `workspace_id`.
    pub fn update_workspace_local_scripts(
        &mut self,
        workspace_id: Uuid,
        scripts: &[WorkspaceScriptDefinition],
    ) -> Result<StoredWorkspace, RuntimeError> {
        let json = serde_json::to_string(scripts).map_err(|err| {
            RuntimeError::Worktree(crate::error::WorktreeError::SetupHookUnavailable(format!(
                "Failed to serialize workspace scripts: {err}"
            )))
        })?;
        let tx = self.write_tx()?;
        let now_ms = crate::support::now_epoch_millis();
        let updated = {
            let mut stmt = tx.prepare_cached(
                "UPDATE workspaces
                 SET local_scripts_json = ?, updated_at = ?
                 WHERE id = ?",
            )?;
            stmt.execute(params![json, now_ms, workspace_id])?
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

    /// Updates whether repository-defined workspace scripts are trusted for `workspace_id`.
    pub fn update_workspace_trusted_repo_scripts(
        &mut self,
        workspace_id: Uuid,
        trusted: bool,
    ) -> Result<StoredWorkspace, RuntimeError> {
        let tx = self.write_tx()?;
        let now_ms = crate::support::now_epoch_millis();
        let updated = {
            let mut stmt = tx.prepare_cached(
                "UPDATE workspaces
                 SET trusted_repo_scripts = ?, updated_at = ?
                 WHERE id = ?",
            )?;
            stmt.execute(params![i64::from(trusted), now_ms, workspace_id])?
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

    /// Collects workspace-owned thread IDs and any attached side-chat thread IDs.
    pub fn list_workspace_cascade_thread_ids(
        &self,
        workspace_id: Uuid,
    ) -> Result<Vec<Uuid>, RuntimeError> {
        collect_workspace_cascade_thread_ids(&self.connection, workspace_id)
    }

    /// Returns affected active thread, archived thread, and scheduled task counts before removal.
    pub fn preview_workspace_remove(
        &self,
        workspace_id: Uuid,
    ) -> Result<WorkspaceRemovePreview, RuntimeError> {
        let _ = self.workspace(workspace_id)?;
        let active_thread_count: i64 = self.connection.query_row(
            "SELECT COUNT(*) FROM threads
             WHERE workspace_id = ?1 AND archived_at IS NULL AND side_chat_parent_thread_id IS NULL",
            [workspace_id],
            |row| row.get(0),
        )?;
        let archived_thread_count: i64 = self.connection.query_row(
            "SELECT COUNT(*) FROM threads
             WHERE workspace_id = ?1 AND archived_at IS NOT NULL AND side_chat_parent_thread_id IS NULL",
            [workspace_id],
            |row| row.get(0),
        )?;
        let scheduled_task_count: i64 = self.connection.query_row(
            "SELECT COUNT(*) FROM scheduled_tasks WHERE workspace_id = ?1",
            [workspace_id],
            |row| row.get(0),
        )?;
        Ok(WorkspaceRemovePreview {
            workspace_id,
            active_thread_count: active_thread_count.max(0) as u64,
            archived_thread_count: archived_thread_count.max(0) as u64,
            scheduled_task_count: scheduled_task_count.max(0) as u64,
        })
    }

    /// Atomically removes a workspace and cascades its scheduled tasks, threads, side chats,
    /// turns, drafts, and overrides in one transaction while preserving `usage_records` (`SET NULL`)
    /// and `usage_daily_rollups`, then runs bounded incremental vacuum.
    pub(crate) fn remove_workspace(
        &mut self,
        workspace_id: Uuid,
    ) -> Result<RemovedWorkspaceRecords, RuntimeError> {
        let tx = self.write_tx()?;
        let workspace_path: PathBuf = tx
            .query_row(
                "SELECT path FROM workspaces WHERE id = ?1",
                [workspace_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .ok_or(RuntimeError::Core(RuntimeCoreError::WorkspaceNotFound))?
            .into();

        let deleted_thread_ids = collect_workspace_cascade_thread_ids(&tx, workspace_id)?;
        let checkpoint_refs = collect_threads_checkpoint_refs_tx(&tx, &deleted_thread_ids)?;
        let now_ms = crate::support::now_epoch_millis();

        tx.execute(
            "DELETE FROM scheduled_tasks WHERE workspace_id = ?1",
            [workspace_id],
        )?;
        for &thread_id in &deleted_thread_ids {
            reconcile_bound_scheduled_tasks_on_thread_inactive_tx(&tx, thread_id, now_ms)?;
        }
        // Deleting parent threads cascades attached side chats, turns, drafts, and FTS5 entries.
        tx.execute(
            "DELETE FROM threads WHERE workspace_id = ?1",
            [workspace_id],
        )?;
        tx.execute("DELETE FROM workspaces WHERE id = ?1", [workspace_id])?;
        recompact_workspace_sort_orders_tx(&tx)?;
        tx.commit()?;

        let _ = self.reclaim_freed_pages(
            DEFAULT_INCREMENTAL_VACUUM_PAGES,
            MAX_VACUUM_BATCHES_PER_BATCH_DELETE,
        );
        Ok(RemovedWorkspaceRecords {
            workspace_path,
            deleted_thread_ids,
            checkpoint_refs,
        })
    }
}

/// Collects all direct threads and attached side-chat threads owned by `workspace_id`.
fn collect_workspace_cascade_thread_ids(
    conn: &rusqlite::Connection,
    workspace_id: Uuid,
) -> Result<Vec<Uuid>, RuntimeError> {
    let mut seen = HashSet::new();
    let mut ids = Vec::new();
    let mut direct_stmt = conn.prepare_cached("SELECT id FROM threads WHERE workspace_id = ?1")?;
    for row in direct_stmt.query_map([workspace_id], |r| r.get::<_, Uuid>(0))? {
        let id = row?;
        if seen.insert(id) {
            ids.push(id);
        }
    }
    let mut side_stmt = conn.prepare_cached(
        "SELECT sc.id
         FROM threads sc
         JOIN threads parent ON parent.id = sc.side_chat_parent_thread_id
         WHERE parent.workspace_id = ?1",
    )?;
    for row in side_stmt.query_map([workspace_id], |r| r.get::<_, Uuid>(0))? {
        let id = row?;
        if seen.insert(id) {
            ids.push(id);
        }
    }
    Ok(ids)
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

    let next_sort_order: i64 = tx.query_row(
        "SELECT COALESCE(MAX(sort_order) + 1, 0) FROM workspaces",
        [],
        |row| row.get(0),
    )?;
    let id = Uuid::new_v4();
    tx.execute(
        "INSERT INTO workspaces (id, path, identity_key, name, sort_order, last_opened_at, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?6)",
        params![
            id,
            &canonical.path_str,
            &canonical.identity_key,
            &canonical.name,
            next_sort_order,
            now_ms,
        ],
    )?;
    Ok(StoredWorkspace {
        id,
        path: canonical.path.clone(),
        name: canonical.name.clone(),
        sort_order: next_sort_order,
        last_opened_at: now_ms,
        default_instance_id: None,
        default_model_id: None,
        default_permission_mode: None,
        auto_run_worktree_setup: false,
        local_scripts: Vec::new(),
        trusted_repo_scripts: false,
    })
}

/// Merges two serialized `local_scripts_json` arrays while preserving `existing` entries on duplicate IDs.
fn merge_local_scripts_json(existing_json: &str, incoming_json: &str) -> String {
    let mut merged: Vec<WorkspaceScriptDefinition> =
        serde_json::from_str(existing_json).unwrap_or_default();
    let incoming: Vec<WorkspaceScriptDefinition> =
        serde_json::from_str(incoming_json).unwrap_or_default();
    for script in incoming {
        if !merged.iter().any(|item| item.id == script.id)
            && merged.len() < crate::worktrees::MAX_WORKSPACE_SCRIPTS
        {
            merged.push(script);
        }
    }
    serde_json::to_string(&merged).unwrap_or_else(|_| "[]".to_string())
}

/// Maps a `workspaces` table row into an internal `StoredWorkspace`.
fn read_workspace(row: &Row<'_>) -> rusqlite::Result<StoredWorkspace> {
    let default_permission_mode = row
        .get::<_, Option<String>>("default_permission_mode")?
        .as_deref()
        .map(|raw| PermissionMode::parse(raw).ok_or(rusqlite::types::FromSqlError::InvalidType))
        .transpose()?;
    let auto_run_raw: i64 = row.get("auto_run_worktree_setup")?;
    let trusted_raw: i64 = row.get("trusted_repo_scripts")?;
    let local_scripts_json: String = row.get("local_scripts_json")?;
    let local_scripts: Vec<WorkspaceScriptDefinition> =
        serde_json::from_str(&local_scripts_json)
            .map_err(|err| rusqlite::types::FromSqlError::Other(Box::new(err)))?;
    Ok(StoredWorkspace {
        id: row.get("id")?,
        path: row.get::<_, String>("path")?.into(),
        name: row.get("name")?,
        sort_order: row.get("sort_order")?,
        last_opened_at: row.get("last_opened_at")?,
        default_instance_id: row.get("default_instance_id")?,
        default_model_id: row.get("default_model_id")?,
        default_permission_mode,
        auto_run_worktree_setup: auto_run_raw == 1,
        local_scripts,
        trusted_repo_scripts: trusted_raw == 1,
    })
}
