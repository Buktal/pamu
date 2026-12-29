//! SQLite persistence for workspace-level extension enable/disable overrides
//! (`workspace_extension_overrides`). Enforces strict parent-workspace ownership
//! (`ON DELETE CASCADE`) and Fail-Closed validation on read.

use rusqlite::{OptionalExtension, Row, Transaction, params};
use uuid::Uuid;

use crate::{
    ExtensionsError, RuntimeError,
    extensions::{WorkspaceExtensionKind, WorkspaceExtensionOverride},
};

use super::Store;

impl Store {
    /// Lists all workspace-level extension enable/disable overrides persisted for `workspace_id`.
    pub fn list_workspace_extension_overrides(
        &self,
        workspace_id: Uuid,
    ) -> Result<Vec<WorkspaceExtensionOverride>, RuntimeError> {
        let mut stmt = self.connection.prepare_cached(
            "SELECT workspace_id, extension_kind, extension_key, is_enabled, updated_at
             FROM workspace_extension_overrides
             WHERE workspace_id = ?
             ORDER BY extension_kind ASC, extension_key ASC",
        )?;
        let rows = stmt.query_map([workspace_id], read_override_record)?;
        let mut records = Vec::new();
        for row in rows {
            let record = row.map_err(map_override_row_error)?.ok_or_else(|| {
                RuntimeError::Extensions(ExtensionsError::InvalidConfig(
                    "Workspace extension override row is corrupt".into(),
                ))
            })?;
            records.push(record);
        }
        Ok(records)
    }

    /// Persists a workspace-level enable/disable override for `(workspace_id, extension_kind, extension_key)`.
    pub fn set_workspace_extension_override(
        &mut self,
        workspace_id: Uuid,
        extension_kind: WorkspaceExtensionKind,
        extension_key: &str,
        is_enabled: bool,
        now_ms: i64,
    ) -> Result<WorkspaceExtensionOverride, RuntimeError> {
        let key = extension_key.trim();
        if key.is_empty() || key.len() > 256 || key.contains('\0') {
            return Err(RuntimeError::Extensions(ExtensionsError::InvalidConfig(
                "Invalid workspace extension key".into(),
            )));
        }
        let tx = self.write_tx()?;
        ensure_workspace_exists(&tx, workspace_id)?;
        tx.execute(
            "INSERT INTO workspace_extension_overrides (workspace_id, extension_kind, extension_key, is_enabled, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(workspace_id, extension_kind, extension_key)
             DO UPDATE SET is_enabled = excluded.is_enabled, updated_at = excluded.updated_at",
            params![workspace_id, extension_kind.as_str(), key, i64::from(is_enabled), now_ms],
        )?;
        tx.commit()?;
        Ok(WorkspaceExtensionOverride {
            workspace_id,
            extension_kind,
            extension_key: key.to_string(),
            is_enabled,
            updated_at: now_ms,
        })
    }
}

/// Classifies row decoding mismatches as `InvalidConfig` while preserving transient SQLite errors.
fn map_override_row_error(err: rusqlite::Error) -> RuntimeError {
    match err {
        rusqlite::Error::FromSqlConversionFailure(..) | rusqlite::Error::InvalidColumnType(..) => {
            RuntimeError::Extensions(ExtensionsError::InvalidConfig(
                "Workspace extension override row is corrupt".into(),
            ))
        }
        other => RuntimeError::from(other),
    }
}

/// Ensures `workspace_id` exists in `workspaces`, returning `WorkspaceNotFound` if absent.
fn ensure_workspace_exists(tx: &Transaction<'_>, workspace_id: Uuid) -> Result<(), RuntimeError> {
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
    Ok(())
}

/// Decodes and validates one `workspace_extension_overrides` row; returns `Ok(None)` on corrupt fields.
fn read_override_record(row: &Row<'_>) -> rusqlite::Result<Option<WorkspaceExtensionOverride>> {
    let workspace_id: Uuid = row.get(0)?;
    let kind_raw: String = row.get(1)?;
    let extension_key: String = row.get(2)?;
    let enabled_raw: i64 = row.get(3)?;
    let updated_at: i64 = row.get(4)?;

    let Some(extension_kind) = WorkspaceExtensionKind::parse(&kind_raw) else {
        return Ok(None);
    };
    if extension_key.trim().is_empty() || (enabled_raw != 0 && enabled_raw != 1) {
        return Ok(None);
    }
    Ok(Some(WorkspaceExtensionOverride {
        workspace_id,
        extension_kind,
        extension_key,
        is_enabled: enabled_raw == 1,
        updated_at,
    }))
}
