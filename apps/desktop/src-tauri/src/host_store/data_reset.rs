//! Resets owned local history after the host releases its runtime and storage handles,
//! and safely resets the local encrypted credential vault (`secrets.enc`) alongside dangling
//! `sec_*` references in `settings.json`.

use std::{fs, io, path::Path};

use pamu_agent_runtime::{BACKUP_TEMP_PREFIX, CommandFailureCode, CredentialsVaultResetResult};

use super::{
    secrets::{InstanceSecretStore, SecretStoreError},
    settings::{SettingsError, SettingsStore},
    transaction::HostConfigEffects,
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

/// Result of resetting the local credential vault alongside unified post-commit invalidation effects.
#[derive(Debug, PartialEq, Eq)]
pub struct CredentialsVaultResetOutcome {
    pub result: CredentialsVaultResetResult,
    pub effects: HostConfigEffects,
}

/// Teardown hook invoked synchronously while holding the host mutation lock immediately after
/// clearing persisted secret references and removing `secrets.enc`, allowing the desktop host to
/// stop optional external local MCP HTTP listeners and sever active external/OAuth streams.
pub trait VaultResetTeardownHook: Send + Sync {
    /// Stops live external local MCP listeners and severs active external sessions and OAuth streams.
    fn on_vault_reset(&self);
}

/// Clears all `sec_*` references across persisted host settings, disables optional external local
/// MCP HTTP exposure, wipes `secrets.enc`, and invokes `teardown_hook` synchronously under the
/// host mutation lock so live sessions are severed with zero residual auth window.
pub fn reset_credentials_vault_with_hook(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    teardown_hook: &dyn VaultResetTeardownHook,
) -> Result<CredentialsVaultResetOutcome, CredentialsVaultResetError> {
    // Hold the mutation lock across both steps; clear settings refs first so a settings I/O failure
    // never destroys the encrypted vault while leaving dangling `sec_*` references behind.
    super::transaction::execute_locked_settings_mutation(settings, || {
        let (updated, (cleared_secret_refs, affected_external_mcp_ids)) = settings
            .try_update::<(usize, Vec<String>), SettingsError>(|cfg| {
                let mut cleared = cfg.outbound_proxy.clear_secret_refs();
                cleared += cfg.local_mcp.clear_secret_refs();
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
        let removed_vault_file = secrets
            .reset_vault()
            .map_err(CredentialsVaultResetError::SecretStore)?;
        // Drop any cached plaintext proxy credentials from the shared HTTP pool immediately.
        let cache_dir = settings.data_directory().join("cache");
        let _ = pamu_platform::http::configure_outbound_proxy_with_credentials_and_cache_dir(
            updated.outbound_proxy.into(),
            None,
            Some(&cache_dir),
        );
        teardown_hook.on_vault_reset();
        let mut effects = HostConfigEffects::default()
            .with_codex_watcher()
            .invalidate_all_catalogs()
            .disconnect_local_mcp_and_oauth();
        for server_id in affected_external_mcp_ids {
            effects = effects.notify_external_mcp(server_id);
        }
        Ok(CredentialsVaultResetOutcome {
            result: CredentialsVaultResetResult {
                removed_vault_file,
                cleared_secret_refs,
            },
            effects,
        })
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

/// Removes one owned entry without ever traversing symlinks or Windows NTFS reparse junctions.
fn remove_owned_entry(path: &Path) -> io::Result<()> {
    let meta = fs::symlink_metadata(path)?;
    if pamu_platform::paths::is_symlink_or_name_surrogate(path, &meta).unwrap_or(true) {
        #[cfg(windows)]
        {
            use std::os::windows::fs::FileTypeExt;
            let ft = meta.file_type();
            if ft.is_symlink_dir() || ft.is_dir() {
                return fs::remove_dir(path);
            }
        }
        return fs::remove_file(path);
    }
    if meta.file_type().is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    }
}
