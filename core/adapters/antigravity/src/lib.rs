//! Dedicated Google Antigravity ACP Flavor (`agy acp`):
//! - Executable fingerprint `(canonical_path, size, mtime_nanos)` disk version cache (zero PyInstaller unpack storms)
//! - Cross-platform binary discovery (Windows LocalAppData, `~/.local/bin`, `PATH`)
//! - Per-instance isolated profile (`--gemini-dir`), shared user skills junction/symlink, strict env scrubbing,
//!   `AGY_ACP_FORCE_FILE_STORAGE=1` + `SSH_CONNECTION` isolation, and short per-run temp dir cleanup
//! - All 4 authentication methods + in-app OAuth login/cancel/logout controller
//! - Explicit per-model `thought_level` catalog refresh & remembered runtime modes with 4-tier client policy gate

pub mod auth;
pub mod catalog;
pub mod discovery;
pub mod env;
pub mod profile;
pub mod version_cache;

#[cfg(test)]
mod tests;
use std::{path::PathBuf, sync::Arc, time::Duration};

use pamu_adapter_support::process::{self, CliProbeError};
use pamu_provider_api::{
    PermissionMode, ProviderCapabilities, ProviderCatalog, ProviderFuture, ProviderSettings,
    ProviderStatus,
};

use pamu_adapter_acp::{
    AcpAdapter,
    flavor::{
        ACP_MAX_INLINE_IMAGE_BYTES, ACP_MAX_INLINE_TOTAL_BYTES, AcpFlavor, ResolvedAcpCommand,
    },
    policy::pick_read_only_mode_id,
};

pub use auth::{AntigravityAuthController, AntigravityAuthEvent, AntigravityLoginTimeouts};
pub use discovery::{candidate_search_dirs, locate_agy};
pub use profile::{
    invalidate_model_catalog_cache, load_model_catalog_cache, load_runtime_modes,
    resolve_profile_dir, sweep_stale_run_temp_dirs,
};
pub use version_cache::invalidate_version_cache;

/// Antigravity's one-file PyInstaller binary unpacks on cold start; allow bounded cold-miss budget.
const ANTIGRAVITY_VERSION_TIMEOUT: Duration = Duration::from_secs(12);

/// Baseline capabilities declared for the curated Google Antigravity built-in flavor.
const ANTIGRAVITY_CAPABILITIES: ProviderCapabilities = ProviderCapabilities {
    text_streaming: true,
    tool_progress: true,
    interrupt: true,
    approval: true,
    question: false,
    resume: true,
    image_inline: true,
    pdf_inline: false,
    max_inline_attachment_bytes: Some(ACP_MAX_INLINE_IMAGE_BYTES),
    max_inline_total_bytes: Some(ACP_MAX_INLINE_TOTAL_BYTES),
    model_catalog: true,
    slash_commands: true,
    hot_switch_model: true,
    hot_switch_permission: true,
    compact: false,
    compact_custom_instructions: false,
    fork_session: false,
    fork_at_turn: false,
    list_native_sessions: false,
    subagents: false,
    subagent_cancel: false,
    inject_history: false,
    context_usage: false,
    dynamic_capabilities: true,
};

/// Dedicated ACP flavor for Google Antigravity (`agy acp`).
pub struct AntigravityFlavor;

/// Creates the curated Google Antigravity ACP adapter backed by `AntigravityFlavor`.
pub fn adapter() -> AcpAdapter {
    AcpAdapter::new(Arc::new(AntigravityFlavor))
}

impl AcpFlavor for AntigravityFlavor {
    /// Returns the registered driver identifier for Google Antigravity.
    fn id(&self) -> &'static str {
        "antigravity"
    }

    /// Returns the display name for Google Antigravity.
    fn name(&self) -> &'static str {
        "Google Antigravity"
    }

    /// Returns the static capability baseline advertised before live ACP negotiation.
    fn baseline_capabilities(&self) -> ProviderCapabilities {
        ANTIGRAVITY_CAPABILITIES
    }

    /// Resolves the `agy` executable, isolated profile, temp guard, and scrubbed environment.
    fn resolve_command(
        &self,
        settings: &ProviderSettings,
    ) -> Result<ResolvedAcpCommand, CliProbeError> {
        let executable = locate_agy(settings)?;
        if let Some(data_dir) = settings.runtime.data_dir.as_deref() {
            sweep_stale_run_temp_dirs(data_dir);
        }
        let profile_dir = profile::prepare_profile_dir(settings)?;
        let temp_guard = profile::RunTempGuard::create(
            settings.runtime.data_dir.as_deref(),
            settings.effective_instance_id(),
        )?;
        let (env_remove, env_set) =
            env::build_antigravity_env(settings, &profile_dir, temp_guard.path());
        Ok(ResolvedAcpCommand {
            executable,
            args: vec![
                "acp".into(),
                "--gemini-dir".into(),
                profile_dir.to_string_lossy().into_owned(),
            ],
            env_set,
            env_remove,
            temp_guard: Some(Arc::new(temp_guard)),
        })
    }

    /// Probes Antigravity readiness using the fingerprint version cache and local auth inspection.
    fn probe(&self, settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        Box::pin(async move {
            let executable = match locate_agy(&settings) {
                Ok(path) => path,
                Err(error) => return ProviderStatus::unavailable_kind(error.kind, error.message),
            };
            let profile_dir = resolve_profile_dir(&settings);
            let data_dir = settings.runtime.data_dir.clone();

            // Zero-unpack fast path: hit executable fingerprint cache without spawning `agy`.
            let cached_version = data_dir
                .as_deref()
                .and_then(|dir| version_cache::lookup_cached_version(dir, &executable));

            let version = match cached_version {
                Some(v) => v,
                None => match probe_version_cold(&executable, &settings).await {
                    Ok(v) => {
                        if let Some(dir) = data_dir.as_deref() {
                            let _ = version_cache::store_cached_version(dir, &executable, &v);
                        }
                        v
                    }
                    Err(error) => {
                        return ProviderStatus::unavailable_kind(error.kind, error.message);
                    }
                },
            };

            let auth = auth::inspect_auth_status(&settings, &profile_dir);
            ProviderStatus::available(version, Some(executable), auth)
        })
    }

    /// Probes Antigravity's per-model thought-level catalog and disk cache for `workspace`.
    fn list_catalog(
        &self,
        workspace: PathBuf,
        settings: ProviderSettings,
    ) -> Option<ProviderFuture<Result<ProviderCatalog, String>>> {
        Some(Box::pin(async move {
            catalog::probe_antigravity_catalog(&AntigravityFlavor, workspace, settings).await
        }))
    }

    /// Persists advertised ACP session mode IDs into the instance's profile directory.
    fn on_session_modes_observed(&self, settings: &ProviderSettings, modes: &[String]) {
        let profile_dir = resolve_profile_dir(settings);
        let auth_method = profile::configured_auth_method(settings);
        let _ = profile::save_runtime_modes(&profile_dir, auth_method, modes);
    }

    /// Maps Pamu's permission mode to a safe `agy` ACP session mode while enforcing writes client-side.
    fn preferred_acp_session_mode(
        &self,
        settings: &ProviderSettings,
        permission_mode: PermissionMode,
        default_mode: Option<&str>,
        read_only_mode: Option<&str>,
    ) -> Option<String> {
        // `agy` CLI rejects `yolo` and `auto_edit` in `session/set_mode`: keep ACP in `"default"`
        // for all writable modes and enforce Pamu's 4-tier `PermissionMode` in `policy.rs`.
        if permission_mode == PermissionMode::ReadOnly {
            if let Some(ro) = read_only_mode {
                return Some(ro.to_string());
            }
            let remembered = load_runtime_modes(
                &resolve_profile_dir(settings),
                profile::configured_auth_method(settings),
            );
            return pick_read_only_mode_id(&remembered)
                .or_else(|| default_mode.map(str::to_string));
        }
        default_mode
            .map(str::to_string)
            .or_else(|| Some("default".to_string()))
    }
}

/// Spawns `agy --version` on a cold cache miss using a short per-run temp directory cleaned up on exit.
async fn probe_version_cold(
    executable: &std::path::Path,
    settings: &ProviderSettings,
) -> Result<String, CliProbeError> {
    let temp_guard = profile::RunTempGuard::create(
        settings.runtime.data_dir.as_deref(),
        &format!("probe-{}", settings.effective_instance_id()),
    )?;
    let profile_dir = resolve_profile_dir(settings);
    let (env_remove, env_set) =
        env::build_antigravity_env(settings, &profile_dir, temp_guard.path());
    let mut command = process::cli_command(executable)?;
    for key in &env_remove {
        command.env_remove(key);
    }
    for (key, value) in &env_set {
        command.env(key, value);
    }
    process::read_version_within(command, "Google Antigravity", ANTIGRAVITY_VERSION_TIMEOUT).await
}
