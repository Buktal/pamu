//! Ordered forward SQLite schema migrations (v1..v9), incremental auto-vacuum enablement,
//! and startup reconciliation of unfinished turns, checkpoints, and subagents from prior process exits.

use std::collections::HashMap;

use rusqlite::{Connection, Transaction, params};
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{ReconciledTurn, ToolCallStatus, TurnItem, TurnStatus},
    session_ops::CompactionStatus,
    support::now_epoch_millis,
    turn::legacy_text_item_id,
    workspace::identity_key_for_stored_path,
};

use super::{
    extensions::migrate_to_v8,
    search_index::{backfill_v4_index, create_search_index_schema},
    session_ops::{migrate_to_v7, reconcile_interrupted_subagents as reconcile_subagents_v7},
    threads::SQLITE_AUTO_VACUUM_INCREMENTAL,
    usage::migrate_to_v9,
};

/// Controlled interruption reason recorded when an executing turn is reconciled on startup.
pub const INTERRUPTED_BY_RESTART_REASON: &str = "Pamu 重启前的轮次未结束";

/// Controlled interruption reason recorded when a `starting` turn (never accepted by provider) is reconciled on startup.
pub const INTERRUPTED_UNSTARTED_BY_RESTART_REASON: &str = "Pamu 重启前尚未送达 Provider";

/// Controlled interruption reason recorded when an executing turn is stopped during explicit exit.
pub const INTERRUPTED_BY_EXIT_REASON: &str = "Pamu 退出时已停止本轮";

/// Controlled interruption reason recorded when a `starting` turn is stopped during explicit exit.
pub const INTERRUPTED_UNSTARTED_BY_EXIT_REASON: &str = "Pamu 退出时该消息尚未送达 Provider";

/// Current SQLite schema version supported by this runtime build.
pub const CURRENT_SCHEMA_VERSION: i64 = 9;

/// SQL `IN (...)` tuple matching every non-terminal `TurnStatus` reconciled on startup.
pub(super) const ACTIVE_TURN_STATUS_SQL_LIST: &str =
    "('queued', 'starting', 'running', 'stopping')";

/// Describes one forward schema migration step targeting `target_version`.
/// Migrations run sequentially inside the opening transaction and advance `user_version`.
pub(super) struct Migration {
    pub(super) target_version: i64,
    pub(super) apply: fn(&Transaction<'_>) -> Result<(), rusqlite::Error>,
}

pub(super) const MIGRATIONS: &[Migration] = &[
    Migration {
        target_version: 1,
        apply: migrate_to_v1,
    },
    Migration {
        target_version: 2,
        apply: migrate_to_v2,
    },
    Migration {
        target_version: 3,
        apply: migrate_to_v3,
    },
    Migration {
        target_version: 4,
        apply: migrate_to_v4,
    },
    Migration {
        target_version: 5,
        apply: migrate_to_v5,
    },
    Migration {
        target_version: 6,
        apply: migrate_to_v6,
    },
    Migration {
        target_version: 7,
        apply: migrate_to_v7,
    },
    Migration {
        target_version: 8,
        apply: migrate_to_v8,
    },
    Migration {
        target_version: 9,
        apply: migrate_to_v9,
    },
];

/// Reads SQLite's `PRAGMA user_version` without starting a write transaction.
pub(super) fn read_schema_version(connection: &Connection) -> Result<i64, rusqlite::Error> {
    connection.pragma_query_value(None, "user_version", |row| row.get(0))
}

/// Runs every pending migration in strict version order inside the caller's transaction.
pub(super) fn apply_migrations(
    tx: &Transaction<'_>,
    initial_version: i64,
) -> Result<(), RuntimeError> {
    let mut version = initial_version;
    for migration in MIGRATIONS {
        if migration.target_version <= version {
            continue;
        }
        // Enforce strict continuity even in release builds so a broken migration table cannot leave a half-migrated DB.
        if migration.target_version != version + 1 {
            return Err(RuntimeError::Storage(
                crate::error::StorageError::UnsupportedDatabaseVersion,
            ));
        }
        (migration.apply)(tx)?;
        tx.pragma_update(None, "user_version", migration.target_version)?;
        version = migration.target_version;
    }
    if version != CURRENT_SCHEMA_VERSION {
        return Err(RuntimeError::Storage(
            crate::error::StorageError::UnsupportedDatabaseVersion,
        ));
    }
    Ok(())
}

/// Enables `PRAGMA auto_vacuum = INCREMENTAL` on an existing database via a one-time `VACUUM` if needed.
/// Must be called outside any open transaction after schema migrations have committed.
pub(super) fn ensure_incremental_auto_vacuum(
    connection: &Connection,
) -> Result<(), rusqlite::Error> {
    let mode: i64 = connection.pragma_query_value(None, "auto_vacuum", |row| row.get(0))?;
    if mode != SQLITE_AUTO_VACUUM_INCREMENTAL {
        connection.execute_batch("PRAGMA auto_vacuum = INCREMENTAL; VACUUM;")?;
    }
    Ok(())
}

/// Creates the baseline schema for new databases and upgrades legacy v0 databases to v1.
fn migrate_to_v1(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS threads (
             id BLOB PRIMARY KEY NOT NULL,
             workspace TEXT NOT NULL,
             provider TEXT NOT NULL,
             executable_path TEXT,
             native_session TEXT,
             seq INTEGER NOT NULL DEFAULT 0
         );
         CREATE TABLE IF NOT EXISTS turns (
             thread_id BLOB NOT NULL REFERENCES threads(id),
             id BLOB NOT NULL,
             prompt TEXT NOT NULL,
             response TEXT NOT NULL DEFAULT '',
             status TEXT NOT NULL,
             error TEXT,
             PRIMARY KEY (thread_id, id)
         );
         ALTER TABLE threads ADD COLUMN server_url TEXT;",
    )
}

/// Adds the `workspaces` table, thread timestamps, and backfills existing local threads into deduplicated workspaces.
fn migrate_to_v2(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    tx.execute_batch(
        "CREATE TABLE workspaces (
             id BLOB PRIMARY KEY NOT NULL,
             path TEXT NOT NULL,
             identity_key TEXT NOT NULL UNIQUE,
             name TEXT NOT NULL,
             last_opened_at INTEGER NOT NULL
         );
         ALTER TABLE threads ADD COLUMN workspace_id BLOB REFERENCES workspaces(id);
         ALTER TABLE threads ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
         ALTER TABLE threads ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
         CREATE INDEX idx_threads_workspace_id ON threads(workspace_id);",
    )?;

    let mut statement = tx
        .prepare("SELECT id, workspace FROM threads WHERE server_url IS NULL ORDER BY rowid ASC")?;
    let rows: Vec<(Uuid, String)> = statement
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<_, _>>()?;
    drop(statement);

    let now_ms = now_epoch_millis();
    let mut registered_by_key: HashMap<String, (Uuid, String)> = HashMap::new();
    for (index, (thread_id, raw_workspace)) in rows.into_iter().enumerate() {
        let (canonical_path, identity_key, name) = identity_key_for_stored_path(&raw_workspace);
        let timestamp = now_ms.saturating_add(index as i64);
        let (workspace_id, stored_path) = match registered_by_key.get(&identity_key) {
            Some(existing) => existing.clone(),
            None => {
                let workspace_id = Uuid::new_v4();
                tx.execute(
                    "INSERT INTO workspaces (id, path, identity_key, name, last_opened_at) VALUES (?, ?, ?, ?, ?)",
                    params![workspace_id, &canonical_path, &identity_key, &name, timestamp],
                )?;
                registered_by_key.insert(identity_key, (workspace_id, canonical_path.clone()));
                (workspace_id, canonical_path)
            }
        };
        tx.execute(
            "UPDATE workspaces SET last_opened_at = ? WHERE id = ?",
            params![timestamp, workspace_id],
        )?;
        tx.execute(
            "UPDATE threads SET workspace_id = ?, workspace = ?, created_at = ?, updated_at = ? WHERE id = ?",
            params![workspace_id, &stored_path, timestamp, timestamp, thread_id],
        )?;
    }
    Ok(())
}

/// Adds `turn_items`, `thread_plans`, turn timing/failure columns, and backfills pre-v3 plain-text responses as items.
fn migrate_to_v3(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    tx.execute_batch(
        "ALTER TABLE turns ADD COLUMN started_at INTEGER NOT NULL DEFAULT 0;
         ALTER TABLE turns ADD COLUMN completed_at INTEGER;
         ALTER TABLE turns ADD COLUMN failure_json TEXT;
         CREATE TABLE turn_items (
             thread_id BLOB NOT NULL,
             turn_id BLOB NOT NULL,
             item_id TEXT NOT NULL,
             ordinal INTEGER NOT NULL,
             kind TEXT NOT NULL,
             status TEXT,
             payload_json TEXT NOT NULL,
             created_at INTEGER NOT NULL DEFAULT 0,
             completed_at INTEGER,
             PRIMARY KEY (thread_id, turn_id, item_id),
             FOREIGN KEY (thread_id, turn_id) REFERENCES turns(thread_id, id) ON DELETE CASCADE
         );
         CREATE INDEX idx_turn_items_turn_ordinal ON turn_items(thread_id, turn_id, ordinal);
         CREATE TABLE thread_plans (
             thread_id BLOB PRIMARY KEY NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
             explanation TEXT,
             steps_json TEXT NOT NULL,
             updated_at INTEGER NOT NULL
         );",
    )?;

    // Backfill legacy pre-v3 turns with non-empty text responses into `turn_items` without altering `turns.response`.
    let mut statement = tx.prepare(
        "SELECT thread_id, id, response FROM turns WHERE response != '' ORDER BY rowid ASC",
    )?;
    let rows: Vec<(Uuid, Uuid, String)> = statement
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
        .collect::<Result<_, _>>()?;
    drop(statement);

    if !rows.is_empty() {
        let mut insert_stmt = tx.prepare(
            "INSERT OR IGNORE INTO turn_items (thread_id, turn_id, item_id, ordinal, kind, status, payload_json, created_at, completed_at)
             VALUES (?, ?, ?, 0, 'assistant_text', NULL, ?, 0, NULL)",
        )?;
        for (thread_id, turn_id, response) in rows {
            let item_id = legacy_text_item_id(turn_id);
            let item = TurnItem::AssistantText {
                id: item_id.clone(),
                text: response,
                created_at: 0,
            };
            let payload_json = serde_json::to_string(&item)
                .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
            insert_stmt.execute(params![thread_id, turn_id, item_id, payload_json])?;
        }
    }
    Ok(())
}

/// Upgrades a v3 database to v4: adds thread organization columns, indexes, and the backfilled FTS5 index.
fn migrate_to_v4(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    tx.execute_batch(
        "ALTER TABLE threads ADD COLUMN title TEXT;
         ALTER TABLE threads ADD COLUMN title_locked INTEGER NOT NULL DEFAULT 0;
         ALTER TABLE threads ADD COLUMN pinned_at INTEGER;
         ALTER TABLE threads ADD COLUMN archived_at INTEGER;
         CREATE INDEX idx_threads_active_order
             ON threads(archived_at, workspace_id, pinned_at DESC, updated_at DESC);
         CREATE INDEX idx_threads_archived_order
             ON threads(archived_at DESC, workspace_id, updated_at DESC, created_at DESC);",
    )?;

    // Backfill persisted auto-titles from the earliest turn prompt while leaving `title_locked = 0`.
    tx.execute(
        "UPDATE threads
         SET title = (
             SELECT substr(prompt, 1, 80) FROM turns WHERE thread_id = threads.id ORDER BY rowid LIMIT 1
         )
         WHERE title IS NULL",
        [],
    )?;

    create_search_index_schema(tx)?;
    backfill_v4_index(tx)?;
    Ok(())
}

/// Upgrades a v4 database to v5: adds thread execution settings (`permission_mode`, `model_id`, `reasoning_effort`)
/// and lightweight turn metadata columns (`permission_mode`, `attachments_json`, `references_json`).
fn migrate_to_v5(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    tx.execute_batch(
        "ALTER TABLE threads ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'read_only';
         ALTER TABLE threads ADD COLUMN model_id TEXT;
         ALTER TABLE threads ADD COLUMN reasoning_effort TEXT;
         ALTER TABLE turns ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'read_only';
         ALTER TABLE turns ADD COLUMN attachments_json TEXT;
         ALTER TABLE turns ADD COLUMN references_json TEXT;",
    )?;
    Ok(())
}

/// Upgrades a v5 database to v6: adds per-thread `instance_id` binding, secret-free connection snapshot
/// columns, nullable `worktree_path` / `worktree_branch` columns with normalized worktree path index
/// (ADR 0011), workspace checkpoint + transactional restore tables/indexes (ADR 0012), and the
/// bidirectional `thread_pull_requests` association table/indexes (ADR 0013).
fn migrate_to_v6(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    tx.execute_batch(
        "ALTER TABLE threads ADD COLUMN instance_id TEXT;
         ALTER TABLE threads ADD COLUMN instance_display_name TEXT;
         ALTER TABLE threads ADD COLUMN instance_accent_color TEXT;
         ALTER TABLE threads ADD COLUMN instance_config_snapshot TEXT;
         ALTER TABLE threads ADD COLUMN worktree_path TEXT;
         ALTER TABLE threads ADD COLUMN worktree_branch TEXT;
         UPDATE threads SET instance_id = provider WHERE instance_id IS NULL;
         CREATE INDEX idx_threads_instance_id ON threads(instance_id);
         CREATE INDEX idx_threads_worktree_path_norm
             ON threads(
                 CASE WHEN worktree_path IS NOT NULL
                      THEN lower(rtrim(replace(trim(worktree_path), '\\', '/'), '/'))
                 END
             );
         CREATE TABLE turn_checkpoints (
             turn_id BLOB PRIMARY KEY NOT NULL,
             thread_id BLOB NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
             workspace_id BLOB,
             execution_root TEXT NOT NULL,
             repo_root TEXT,
             status TEXT NOT NULL,
             before_ref TEXT,
             before_commit TEXT,
             before_head TEXT,
             after_ref TEXT,
             after_commit TEXT,
             after_head TEXT,
             files_json TEXT NOT NULL DEFAULT '[]',
             total_files INTEGER NOT NULL DEFAULT 0,
             total_additions INTEGER NOT NULL DEFAULT 0,
             total_deletions INTEGER NOT NULL DEFAULT 0,
             error_code TEXT,
             error_message TEXT,
             restored_at INTEGER,
             created_at INTEGER NOT NULL,
             updated_at INTEGER NOT NULL,
             FOREIGN KEY (thread_id, turn_id) REFERENCES turns(thread_id, id) ON DELETE CASCADE
         );
         CREATE INDEX idx_turn_checkpoints_thread_created
             ON turn_checkpoints(thread_id, created_at DESC);
         CREATE INDEX idx_turn_checkpoints_repo_root
             ON turn_checkpoints(repo_root);
         CREATE TABLE checkpoint_restore_txs (
             id BLOB PRIMARY KEY NOT NULL,
             thread_id BLOB NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
             target_turn_id BLOB NOT NULL,
             scope TEXT NOT NULL,
             execution_root TEXT NOT NULL,
             repo_root TEXT NOT NULL,
             pre_restore_ref TEXT NOT NULL,
             pre_restore_commit TEXT NOT NULL,
             selected_paths_json TEXT NOT NULL,
             status TEXT NOT NULL,
             error_code TEXT,
             error_message TEXT,
             started_at INTEGER NOT NULL,
             finished_at INTEGER
         );
         CREATE INDEX idx_checkpoint_restore_txs_thread_status
             ON checkpoint_restore_txs(thread_id, status);
         CREATE TABLE thread_pull_requests (
             thread_id BLOB NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
             workspace_id BLOB,
             host TEXT NOT NULL,
             repository_key TEXT NOT NULL,
             pr_number INTEGER NOT NULL,
             url TEXT NOT NULL,
             title TEXT NOT NULL,
             state TEXT NOT NULL,
             is_draft INTEGER NOT NULL DEFAULT 0,
             head_branch TEXT NOT NULL,
             base_branch TEXT NOT NULL,
             review_decision TEXT NOT NULL,
             checks_state TEXT NOT NULL,
             mergeability TEXT NOT NULL,
             source TEXT NOT NULL,
             linked_at INTEGER NOT NULL,
             updated_at INTEGER NOT NULL,
             PRIMARY KEY (thread_id, host, repository_key, pr_number)
         );
         CREATE INDEX idx_thread_pull_requests_lookup
             ON thread_pull_requests(host, repository_key, pr_number, updated_at DESC);
         CREATE INDEX idx_thread_pull_requests_thread
             ON thread_pull_requests(thread_id, updated_at DESC);",
    )?;
    Ok(())
}

/// Settles any non-terminal native subagents left open across an unclean restart into `interrupted`.
pub(super) fn reconcile_interrupted_subagents(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    reconcile_subagents_v7(tx)
}

/// Settles unfinished checkpoint captures (`capturing -> error`) and in-flight restore transactions
/// (`applying -> interrupted`) left behind by a prior unclean process exit.
pub(super) fn reconcile_unfinished_checkpoints(
    tx: &Transaction<'_>,
) -> Result<(), rusqlite::Error> {
    let now_ms = now_epoch_millis();
    tx.execute(
        "UPDATE threads
         SET seq = seq + 1
         WHERE id IN (
             SELECT DISTINCT thread_id FROM turn_checkpoints WHERE status = 'capturing'
             UNION
             SELECT DISTINCT thread_id FROM checkpoint_restore_txs WHERE status = 'applying'
         )",
        [],
    )?;
    tx.execute(
        "UPDATE turn_checkpoints
         SET status = 'error',
             error_code = COALESCE(error_code, 'checkpoint_capture_interrupted'),
             error_message = COALESCE(error_message, 'Checkpoint capture did not complete before Pamu restarted.'),
             updated_at = ?
         WHERE status = 'capturing'",
        params![now_ms],
    )?;
    tx.execute(
        "UPDATE checkpoint_restore_txs
         SET status = 'interrupted',
             error_code = COALESCE(error_code, 'checkpoint_restore_interrupted'),
             error_message = COALESCE(error_message, 'Checkpoint restore was interrupted before Pamu restarted.'),
             finished_at = COALESCE(finished_at, ?)
         WHERE status = 'applying'",
        params![now_ms],
    )?;
    Ok(())
}

/// Marks unfinished turns and any in-flight tool/reasoning items from a prior process as interrupted,
/// advances affected thread sequences, and returns every reconciled turn for desktop confirmation.
pub(super) fn reconcile_interrupted_turns(
    tx: &Transaction<'_>,
) -> Result<Vec<ReconciledTurn>, rusqlite::Error> {
    let select_turns_sql = format!(
        "SELECT turns.thread_id, turns.id, turns.status, threads.native_session
         FROM turns
         JOIN threads ON threads.id = turns.thread_id
         WHERE turns.status IN {ACTIVE_TURN_STATUS_SQL_LIST}
         ORDER BY turns.rowid ASC"
    );
    let mut statement = tx.prepare(&select_turns_sql)?;
    let reconciled = statement
        .query_map([], |row| {
            let status_raw: String = row.get(2)?;
            let previous_status =
                TurnStatus::parse(&status_raw).ok_or(rusqlite::types::FromSqlError::InvalidType)?;
            let native_session: Option<String> = row.get(3)?;
            Ok(ReconciledTurn {
                thread_id: row.get(0)?,
                turn_id: row.get(1)?,
                previous_status,
                has_native_session: native_session
                    .as_deref()
                    .is_some_and(|session| !session.trim().is_empty()),
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(statement);

    if reconciled.is_empty() {
        return Ok(reconciled);
    }

    let now_ms = now_epoch_millis();
    settle_open_turn_items(tx, now_ms)?;

    let bump_seq_sql = format!(
        "UPDATE threads SET seq = seq + 1 WHERE id IN (
             SELECT DISTINCT thread_id FROM turns WHERE status IN {ACTIVE_TURN_STATUS_SQL_LIST}
         )"
    );
    tx.execute(&bump_seq_sql, [])?;
    let settle_turns_sql = format!(
        "UPDATE turns
         SET status = 'interrupted',
             error = CASE WHEN status IN ('queued', 'starting') THEN ? ELSE ? END,
             completed_at = COALESCE(completed_at, ?)
         WHERE status IN {ACTIVE_TURN_STATUS_SQL_LIST}"
    );
    tx.execute(
        &settle_turns_sql,
        params![
            INTERRUPTED_UNSTARTED_BY_RESTART_REASON,
            INTERRUPTED_BY_RESTART_REASON,
            now_ms,
        ],
    )?;
    Ok(reconciled)
}

/// Settles any running tool calls or open reasoning items belonging to active turns being reconciled.
fn settle_open_turn_items(tx: &Transaction<'_>, now_ms: i64) -> Result<(), rusqlite::Error> {
    let select_items_sql = format!(
        "SELECT ti.thread_id, ti.turn_id, ti.item_id, ti.payload_json
         FROM turn_items ti
         JOIN turns t ON t.thread_id = ti.thread_id AND t.id = ti.turn_id
         WHERE t.status IN {ACTIVE_TURN_STATUS_SQL_LIST}
           AND ((ti.kind = 'tool_call' AND ti.status = 'running')
                OR (ti.kind = 'compaction' AND ti.status IN ('queued', 'running'))
                OR (ti.kind = 'reasoning' AND ti.completed_at IS NULL))"
    );
    let mut item_stmt = tx.prepare(&select_items_sql)?;
    let open_items: Vec<(Uuid, Uuid, String, String)> = item_stmt
        .query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })?
        .collect::<Result<_, _>>()?;
    drop(item_stmt);

    if open_items.is_empty() {
        return Ok(());
    }

    let mut update_item = tx.prepare(
        "UPDATE turn_items SET status = ?, payload_json = ?, completed_at = ?
         WHERE thread_id = ? AND turn_id = ? AND item_id = ?",
    )?;
    for (thread_id, turn_id, item_id, payload_json) in open_items {
        let Ok(mut item) = serde_json::from_str::<TurnItem>(&payload_json) else {
            continue;
        };
        match &mut item {
            TurnItem::ToolCall {
                status,
                completed_at,
                ..
            } => {
                *status = ToolCallStatus::Interrupted;
                *completed_at = Some(now_ms);
            }
            TurnItem::Reasoning { completed_at, .. } => {
                *completed_at = Some(now_ms);
            }
            TurnItem::Compaction {
                status,
                completed_at,
                ..
            } => {
                *status = CompactionStatus::Cancelled;
                *completed_at = Some(now_ms);
            }
            _ => {}
        }
        let updated_json = serde_json::to_string(&item)
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        update_item.execute(params![
            item.status_str(),
            updated_json,
            item.completed_at(),
            thread_id,
            turn_id,
            item_id,
        ])?;
    }
    Ok(())
}
