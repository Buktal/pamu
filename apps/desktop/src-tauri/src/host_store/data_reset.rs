//! Resets owned local history after the host releases its runtime and storage handles,
//! and safely resets the local encrypted credential vault (`secrets.enc`) alongside dangling
//! `sec_*` references in `settings.json`.

use std::{fs, io, path::Path};

use pamu_agent_runtime::{BACKUP_TEMP_PREFIX, CommandFailureCode, CredentialsVaultResetResult};

use super::{
    secrets::{InstanceSecretStore, SecretStoreError},
    settings::{SettingsError, SettingsStore},
};
use crate::lifecycle::startup::DATABASE_FILE_NAME;

/// Controlled failure returned when resetting the local encrypted credential vault.
#[derive(Debug, PartialEq, Eq)]
pub enum CredentialsVaultResetError {
    SecretStore(SecretStoreError),
    Settings(SettingsError),
}

impl CredentialsVaultResetError {
    /// Maps this vault-reset error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::SecretStore(err) => err.code(),
            Self::Settings(err) => err.code(),
        }
    }

    /// Returns a controlled static summary safe for IPC errors and diagnostics logs.
    pub fn summary(&self) -> &'static str {
        match self {
            Self::SecretStore(err) => err.summary(),
            Self::Settings(err) => err.summary(),
        }
    }
}

/// Result of resetting the local credential vault alongside affected external MCP server IDs
/// whose live router sessions must be invalidated by the desktop host.
#[derive(Debug, PartialEq, Eq)]
pub struct CredentialsVaultResetOutcome {
    pub result: CredentialsVaultResetResult,
    pub affected_external_mcp_ids: Vec<String>,
}

/// Removes `secrets.enc`, clears any stale OS keyring entry, and strips all dangling `sec_*`
/// references across persisted provider instances and external MCP servers under `lock_mutation()`.
pub fn reset_credentials_vault(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
) -> Result<CredentialsVaultResetOutcome, CredentialsVaultResetError> {
    // Strictly preserve lock order: `SettingsStore::lock_mutation()` -> `InstanceSecretStore` -> `try_update()`.
    let _mutation = settings.lock_mutation();
    let removed_vault_file = secrets
        .reset_vault()
        .map_err(CredentialsVaultResetError::SecretStore)?;
    let (_, (cleared_secret_refs, affected_external_mcp_ids)) = settings
        .try_update::<(usize, Vec<String>), SettingsError>(|cfg| {
            let mut cleared = 0usize;
            for instance in cfg.provider_instances.values_mut() {
                cleared += instance.clear_secret_refs();
            }
            let mut affected_mcp_ids = Vec::new();
            for (server_id, server) in cfg.external_mcp_servers.iter_mut() {
                let server_cleared = server.clear_secret_refs();
                if server_cleared > 0 {
                    cleared += server_cleared;
                    affected_mcp_ids.push(server_id.clone());
                }
            }
            Ok((cleared, affected_mcp_ids))
        })
        .map_err(CredentialsVaultResetError::Settings)?;
    Ok(CredentialsVaultResetOutcome {
        result: CredentialsVaultResetResult {
            removed_vault_file,
            cleared_secret_refs,
        },
        affected_external_mcp_ids,
    })
}

/// Clears local history while preserving application settings, credentials, and worktrees.
pub fn reset_local_data(data_dir: &Path) -> io::Result<()> {
    for entry in fs::read_dir(data_dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name == DATABASE_FILE_NAME
            || matches!(
                name.as_ref(),
                "agent.sqlite3-wal" | "agent.sqlite3-shm" | "agent.sqlite3-journal" | "running"
            )
            || name.starts_with("agent.sqlite3.corrupt-")
            || name.starts_with(BACKUP_TEMP_PREFIX)
            || matches!(name.as_ref(), "attachments" | "backups")
        {
            remove_owned_entry(&entry.path())?;
        }
    }
    Ok(())
}

/// Removes one owned entry with standard-library recursive deletion that never follows links.
fn remove_owned_entry(path: &Path) -> io::Result<()> {
    let kind = fs::symlink_metadata(path)?.file_type();
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileTypeExt;
        if kind.is_symlink_dir() {
            return fs::remove_dir(path);
        }
    }
    if kind.is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    }
}
