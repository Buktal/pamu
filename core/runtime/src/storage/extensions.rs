//! SQLite persistence for workspace extension trust (`workspace_extension_trust`)
//! and workspace-level enable/disable overrides (`workspace_extension_overrides`).
//!
//! Enforces strict parent-workspace ownership (`ON DELETE CASCADE`), exact 256-record trust cap
//! per workspace (rejecting 257th without silent eviction), and Fail-Closed validation on read.

use pamu_provider_api::MAX_WORKSPACE_EXTENSION_TRUST_RECORDS;
use rusqlite::{OptionalExtension, Row, Transaction, params};
use uuid::Uuid;

use crate::{
    ExtensionsError, RuntimeError,
    extensions::{
        TrustWorkspaceExtensionItem, WorkspaceExtensionKind, WorkspaceExtensionOverride,
        WorkspaceExtensionTrustRecord, is_valid_declaration_digest,
    },
};

use super::Store;

/// Upgrades a v7 database to v8: adds `workspace_extension_trust` and `workspace_extension_overrides`
/// tables bound via `ON DELETE CASCADE` to `workspaces(id)`.
pub(super) fn migrate_to_v8(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    tx.execute_batch(
        "CREATE TABLE workspace_extension_trust (
             workspace_id BLOB NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
             extension_kind TEXT NOT NULL,
             item_key TEXT NOT NULL,
             declaration_digest TEXT NOT NULL,
             granted_at INTEGER NOT NULL,
             updated_at INTEGER NOT NULL,
             PRIMARY KEY (workspace_id, extension_kind, item_key)
         );
         CREATE INDEX idx_workspace_extension_trust_workspace
             ON workspace_extension_trust(workspace_id, updated_at DESC);
         CREATE TABLE workspace_extension_overrides (
             workspace_id BLOB NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
             extension_kind TEXT NOT NULL,
             item_key TEXT NOT NULL,
             enabled INTEGER NOT NULL,
             updated_at INTEGER NOT NULL,
             PRIMARY KEY (workspace_id, extension_kind, item_key)
         );
         CREATE INDEX idx_workspace_extension_overrides_workspace
             ON workspace_extension_overrides(workspace_id, updated_at DESC);",
    )
}

impl Store {
    /// Lists all persisted trust grants for `workspace_id`, failing closed (`TrustStoreCorrupt`)
    /// if any stored row contains an unrecognized kind, empty key, or malformed SHA-256 digest.
    pub fn list_workspace_extension_trusts(
        &self,
        workspace_id: Uuid,
    ) -> Result<Vec<WorkspaceExtensionTrustRecord>, RuntimeError> {
        let mut stmt = self.connection.prepare(
            "SELECT workspace_id, extension_kind, item_key, declaration_digest, granted_at, updated_at
             FROM workspace_extension_trust
             WHERE workspace_id = ?
             ORDER BY extension_kind ASC, item_key ASC",
        )?;
        let rows = stmt
            .query_map([workspace_id], read_trust_record)
            .map_err(|_| RuntimeError::Extensions(ExtensionsError::TrustStoreCorrupt))?;
        let mut records = Vec::new();
        for row in rows {
            let record = row
                .map_err(|_| RuntimeError::Extensions(ExtensionsError::TrustStoreCorrupt))?
                .ok_or(RuntimeError::Extensions(ExtensionsError::TrustStoreCorrupt))?;
            records.push(record);
        }
        Ok(records)
    }

    /// Evaluates whether `(workspace_id, extension_kind, item_key)` holds a valid trust grant
    /// matching `expected_digest`. Strictly Fail-Closed: returns `false` on any storage or format error.
    #[allow(dead_code)]
    pub fn is_workspace_extension_trusted(
        &self,
        workspace_id: Uuid,
        extension_kind: WorkspaceExtensionKind,
        item_key: &str,
        expected_digest: &str,
    ) -> bool {
        if item_key.trim().is_empty() || !is_valid_declaration_digest(expected_digest) {
            return false;
        }
        let result: Result<Option<String>, rusqlite::Error> = self
            .connection
            .query_row(
                "SELECT declaration_digest FROM workspace_extension_trust
                 WHERE workspace_id = ? AND extension_kind = ? AND item_key = ?",
                params![workspace_id, extension_kind.as_str(), item_key],
                |row| row.get(0),
            )
            .optional();
        match result {
            Ok(Some(stored_digest)) => {
                is_valid_declaration_digest(&stored_digest) && stored_digest == expected_digest
            }
            Ok(None) | Err(_) => false,
        }
    }

    /// Atomically grants or refreshes one or more digest-anchored trust records for `workspace_id`.
    /// Rejects with `ExtensionsError::TrustLimitReached` if new rows would exceed 256 per workspace.
    pub fn grant_workspace_extension_trusts(
        &mut self,
        workspace_id: Uuid,
        items: &[TrustWorkspaceExtensionItem],
        now_ms: i64,
    ) -> Result<Vec<WorkspaceExtensionTrustRecord>, RuntimeError> {
        if items.is_empty() {
            return self.list_workspace_extension_trusts(workspace_id);
        }
        for item in items {
            let trimmed_key = item.item_key.trim();
            if trimmed_key.is_empty() || trimmed_key.len() > 256 || trimmed_key.contains('\0') {
                return Err(RuntimeError::Extensions(ExtensionsError::InvalidConfig(
                    "Invalid workspace extension item key".into(),
                )));
            }
            if !is_valid_declaration_digest(&item.declaration_digest) {
                return Err(RuntimeError::Extensions(ExtensionsError::InvalidConfig(
                    "Invalid SHA-256 declaration digest".into(),
                )));
            }
        }

        let tx = self.connection.transaction()?;
        ensure_workspace_exists(&tx, workspace_id)?;

        let current_count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM workspace_extension_trust WHERE workspace_id = ?",
            [workspace_id],
            |row| row.get(0),
        )?;
        let mut projected_count = current_count.max(0) as usize;

        for item in items {
            let key = item.item_key.trim();
            let kind = item.extension_kind.as_str();
            let exists: Option<i64> = tx
                .query_row(
                    "SELECT granted_at FROM workspace_extension_trust
                     WHERE workspace_id = ? AND extension_kind = ? AND item_key = ?",
                    params![workspace_id, kind, key],
                    |row| row.get(0),
                )
                .optional()?;
            if exists.is_some() {
                tx.execute(
                    "UPDATE workspace_extension_trust
                     SET declaration_digest = ?, updated_at = ?
                     WHERE workspace_id = ? AND extension_kind = ? AND item_key = ?",
                    params![&item.declaration_digest, now_ms, workspace_id, kind, key],
                )?;
            } else {
                if projected_count >= MAX_WORKSPACE_EXTENSION_TRUST_RECORDS {
                    return Err(RuntimeError::Extensions(ExtensionsError::TrustLimitReached));
                }
                tx.execute(
                    "INSERT INTO workspace_extension_trust
                     (workspace_id, extension_kind, item_key, declaration_digest, granted_at, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?)",
                    params![
                        workspace_id,
                        kind,
                        key,
                        &item.declaration_digest,
                        now_ms,
                        now_ms
                    ],
                )?;
                projected_count += 1;
            }
        }

        tx.commit()?;
        self.record_write_tx();
        self.list_workspace_extension_trusts(workspace_id)
    }

    /// Revokes either a single trust grant or all trust grants for `workspace_id` when `item_key` is `None`.
    pub fn revoke_workspace_extension_trust(
        &mut self,
        workspace_id: Uuid,
        extension_kind: Option<WorkspaceExtensionKind>,
        item_key: Option<&str>,
    ) -> Result<usize, RuntimeError> {
        let tx = self.connection.transaction()?;
        ensure_workspace_exists(&tx, workspace_id)?;
        let deleted = match (
            extension_kind,
            item_key.map(str::trim).filter(|k| !k.is_empty()),
        ) {
            (Some(kind), Some(key)) => tx.execute(
                "DELETE FROM workspace_extension_trust
                 WHERE workspace_id = ? AND extension_kind = ? AND item_key = ?",
                params![workspace_id, kind.as_str(), key],
            )?,
            (Some(kind), None) => tx.execute(
                "DELETE FROM workspace_extension_trust
                 WHERE workspace_id = ? AND extension_kind = ?",
                params![workspace_id, kind.as_str()],
            )?,
            (None, Some(key)) => tx.execute(
                "DELETE FROM workspace_extension_trust
                 WHERE workspace_id = ? AND item_key = ?",
                params![workspace_id, key],
            )?,
            (None, None) => tx.execute(
                "DELETE FROM workspace_extension_trust WHERE workspace_id = ?",
                [workspace_id],
            )?,
        };
        tx.commit()?;
        self.record_write_tx();
        Ok(deleted)
    }

    /// Lists all workspace-level extension enable/disable overrides persisted for `workspace_id`.
    pub fn list_workspace_extension_overrides(
        &self,
        workspace_id: Uuid,
    ) -> Result<Vec<WorkspaceExtensionOverride>, RuntimeError> {
        let mut stmt = self.connection.prepare(
            "SELECT workspace_id, extension_kind, item_key, enabled, updated_at
             FROM workspace_extension_overrides
             WHERE workspace_id = ?
             ORDER BY extension_kind ASC, item_key ASC",
        )?;
        let rows = stmt
            .query_map([workspace_id], read_override_record)
            .map_err(|_| RuntimeError::Extensions(ExtensionsError::TrustStoreCorrupt))?;
        let mut records = Vec::new();
        for row in rows {
            let record = row
                .map_err(|_| RuntimeError::Extensions(ExtensionsError::TrustStoreCorrupt))?
                .ok_or(RuntimeError::Extensions(ExtensionsError::TrustStoreCorrupt))?;
            records.push(record);
        }
        Ok(records)
    }

    /// Persists a workspace-level enable/disable override for `(workspace_id, extension_kind, item_key)`.
    pub fn set_workspace_extension_override(
        &mut self,
        workspace_id: Uuid,
        extension_kind: WorkspaceExtensionKind,
        item_key: &str,
        enabled: bool,
        now_ms: i64,
    ) -> Result<WorkspaceExtensionOverride, RuntimeError> {
        let key = item_key.trim();
        if key.is_empty() || key.len() > 256 || key.contains('\0') {
            return Err(RuntimeError::Extensions(ExtensionsError::InvalidConfig(
                "Invalid workspace extension item key".into(),
            )));
        }
        let tx = self.connection.transaction()?;
        ensure_workspace_exists(&tx, workspace_id)?;
        tx.execute(
            "INSERT INTO workspace_extension_overrides (workspace_id, extension_kind, item_key, enabled, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(workspace_id, extension_kind, item_key)
             DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at",
            params![workspace_id, extension_kind.as_str(), key, i64::from(enabled), now_ms],
        )?;
        tx.commit()?;
        self.record_write_tx();
        Ok(WorkspaceExtensionOverride {
            workspace_id,
            extension_kind,
            item_key: key.to_string(),
            enabled,
            updated_at: now_ms,
        })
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

/// Decodes and validates one `workspace_extension_trust` row; returns `Ok(None)` on corrupt fields.
fn read_trust_record(row: &Row<'_>) -> rusqlite::Result<Option<WorkspaceExtensionTrustRecord>> {
    let workspace_id: Uuid = row.get(0)?;
    let kind_raw: String = row.get(1)?;
    let item_key: String = row.get(2)?;
    let declaration_digest: String = row.get(3)?;
    let granted_at: i64 = row.get(4)?;
    let updated_at: i64 = row.get(5)?;

    let Some(extension_kind) = WorkspaceExtensionKind::parse(&kind_raw) else {
        return Ok(None);
    };
    if item_key.trim().is_empty() || !is_valid_declaration_digest(&declaration_digest) {
        return Ok(None);
    }
    Ok(Some(WorkspaceExtensionTrustRecord {
        workspace_id,
        extension_kind,
        item_key,
        declaration_digest,
        granted_at,
        updated_at,
    }))
}

/// Decodes and validates one `workspace_extension_overrides` row; returns `Ok(None)` on corrupt fields.
fn read_override_record(row: &Row<'_>) -> rusqlite::Result<Option<WorkspaceExtensionOverride>> {
    let workspace_id: Uuid = row.get(0)?;
    let kind_raw: String = row.get(1)?;
    let item_key: String = row.get(2)?;
    let enabled_raw: i64 = row.get(3)?;
    let updated_at: i64 = row.get(4)?;

    let Some(extension_kind) = WorkspaceExtensionKind::parse(&kind_raw) else {
        return Ok(None);
    };
    if item_key.trim().is_empty() || (enabled_raw != 0 && enabled_raw != 1) {
        return Ok(None);
    }
    Ok(Some(WorkspaceExtensionOverride {
        workspace_id,
        extension_kind,
        item_key,
        enabled: enabled_raw == 1,
        updated_at,
    }))
}
