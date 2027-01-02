//! Generic local/registry ACP flavor command resolution, subprocess spawn command builder,
//! and ephemeral `initialize` handshake probing.

use std::path::{Path, PathBuf};

use pamu_adapter_support::failure::CliProbeError;
use pamu_platform::{paths as platform_paths, process};
use pamu_provider_api::{
    AcpAuthMethodInfo, AcpSourceKind, ProviderCapabilities, ProviderCatalog, ProviderConfig,
    ProviderFuture, ProviderStatus, ProviderUnavailableKind, ResolvedProviderLaunch,
};

use crate::ephemeral::{AcpEphemeralClient, AcpEphemeralError};

use super::{
    AcpFlavor, GENERIC_ACP_BASELINE_CAPABILITIES, ResolvedAcpCommand, build_initialize_request,
    derive_acp_auth_status, extract_acp_auth_methods, negotiate_initialize_capabilities,
};

/// Resolves a user-supplied executable path or bare command name on `PATH` / `~/.local/bin`.
pub fn resolve_acp_entry(path: &Path) -> Option<PathBuf> {
    process::native_entry(path)
        .or_else(|| process::node_script_entry(path))
        .or_else(|| process::cmd_shim_entry(path))
}

/// Resolves a custom command or bare CLI name using an optional custom `PATH` env override.
pub(crate) fn resolve_local_command_path_with_env(
    raw: &str,
    custom_path: Option<&std::ffi::OsStr>,
) -> Result<PathBuf, CliProbeError> {
    let cleaned = process::sanitize_configured_path(Some(Path::new(raw)))
        .ok_or_else(|| "Enter a valid local ACP executable path".to_string())?;
    let looks_like_path = cleaned.is_absolute()
        || cleaned.components().count() > 1
        || raw.contains('/')
        || raw.contains('\\');
    if looks_like_path {
        return resolve_acp_entry(&cleaned).ok_or_else(|| CliProbeError {
            kind: ProviderUnavailableKind::ExecutableNotFound,
            message: format!("ACP executable not found: {}", cleaned.display()),
        });
    }
    let name = cleaned
        .to_str()
        .ok_or_else(|| "ACP command name is not valid UTF-8".to_string())?;
    let mut path_parts: Vec<PathBuf> = custom_path
        .map(std::env::split_paths)
        .map(|it| it.collect())
        .or_else(|| {
            pamu_platform::login_shell_env::effective_path_env()
                .map(|p| std::env::split_paths(&p).collect())
        })
        .unwrap_or_default();
    if let Some(local_bin) = platform_paths::local_bin_dir()
        && !path_parts.contains(&local_bin)
    {
        path_parts.push(local_bin);
    }
    let joined_path = std::env::join_paths(&path_parts).ok();
    if let Some(resolved) = process::resolve_command_for_spawn(name, joined_path.as_deref()) {
        return Ok(resolved);
    }
    let fallbacks: Vec<PathBuf> = platform_paths::local_bin_dir().into_iter().collect();
    process::resolve_executable_with_fallbacks(name, None, &fallbacks, resolve_acp_entry)
        .map_err(CliProbeError::from)
}

/// Applies resolved literal args, env removals, and env additions onto a `tokio::process::Command`.
pub fn build_spawn_command(
    resolved: &ResolvedAcpCommand,
    workspace: Option<&Path>,
) -> Result<tokio::process::Command, String> {
    let instance_path = resolved
        .env_set
        .iter()
        .rev()
        .find(|(key, value)| key.eq_ignore_ascii_case("PATH") && !value.trim().is_empty())
        .map(|(_, value)| std::ffi::OsStr::new(value));
    let mut command = process::cli_command_with_path(&resolved.executable, instance_path)?;
    command.args(&resolved.args);
    if let Some(dir) = workspace {
        command.current_dir(dir);
    }
    for key in &resolved.env_remove {
        command.env_remove(key);
    }
    for (key, value) in &resolved.env_set {
        command.env(key, value);
    }
    Ok(command)
}

/// Generic ACP flavor executing arbitrary user-configured `local` commands with literal argument arrays.
/// Official registry entries (`AcpSourceKind::Registry`) resolve user-PATH CLIs from registry hints.
pub struct GenericLocalFlavor;

impl AcpFlavor for GenericLocalFlavor {
    /// Returns the registered provider identifier for generic local ACP instances.
    fn id(&self) -> &'static str {
        "acp"
    }

    /// Returns the display name for generic local ACP instances.
    fn name(&self) -> &'static str {
        "Generic ACP"
    }

    /// Returns the conservative pre-negotiation capability baseline for generic ACP peers.
    fn baseline_capabilities(&self) -> ProviderCapabilities {
        GENERIC_ACP_BASELINE_CAPABILITIES
    }

    /// Merges generic ACP `custom_models` onto live-session observed models so config updates never drop them.
    fn reconcile_observed_catalog(
        &self,
        launch: &ResolvedProviderLaunch,
        mut observed: ProviderCatalog,
        _active_model_id: Option<&str>,
    ) -> ProviderCatalog {
        pamu_adapter_support::models::merge_custom_models(
            &mut observed.models,
            crate::catalog::acp_custom_models(&launch.spec),
        );
        observed
    }

    /// Resolves the configured local command or ACP Registry user-PATH CLI, literal args, and env.
    fn resolve_command(
        &self,
        launch: &ResolvedProviderLaunch,
    ) -> Result<ResolvedAcpCommand, CliProbeError> {
        match &launch.spec.provider_config {
            Some(ProviderConfig::Acp(cfg)) if cfg.source == AcpSourceKind::Registry => {
                resolve_registry_acp_command(cfg, launch)
            }
            Some(ProviderConfig::Acp(cfg)) => {
                let cmd = cfg
                    .command_path
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .or_else(|| {
                        launch
                            .spec
                            .executable_path
                            .as_deref()
                            .and_then(|p| p.to_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                    })
                    .ok_or_else(|| {
                        "Configure a local executable command for this generic ACP instance"
                            .to_string()
                    })?;
                let custom_path = launch
                    .runtime
                    .env_value_non_empty("PATH")
                    .map(std::ffi::OsStr::new);
                let executable = resolve_local_command_path_with_env(&cmd, custom_path)?;
                Ok(ResolvedAcpCommand {
                    executable,
                    args: cfg.command_args.clone(),
                    env_set: launch.runtime.environment.clone(),
                    env_remove: Vec::new(),
                    temp_guard: None,
                })
            }
            _ => {
                let cmd = launch
                    .spec
                    .executable_path
                    .as_deref()
                    .and_then(|p| p.to_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .ok_or_else(|| {
                        "Configure a local executable command for this generic ACP instance"
                            .to_string()
                    })?;
                let custom_path = launch
                    .runtime
                    .env_value_non_empty("PATH")
                    .map(std::ffi::OsStr::new);
                let executable = resolve_local_command_path_with_env(&cmd, custom_path)?;
                Ok(ResolvedAcpCommand {
                    executable,
                    args: Vec::new(),
                    env_set: launch.runtime.environment.clone(),
                    env_remove: Vec::new(),
                    temp_guard: None,
                })
            }
        }
    }

    /// Probes generic ACP readiness via a short-lived `initialize` handshake and returns
    /// decoupled CLI availability, auth status, advertised `authMethods`, and negotiated capabilities.
    fn probe(&self, launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
        let baseline = self.baseline_capabilities();
        let resolved = self.resolve_command(&launch);
        let handshake_budget = self.handshake_timeout();
        Box::pin(async move {
            let resolved = match resolved {
                Ok(cmd) => cmd,
                Err(error) => return ProviderStatus::unavailable_kind(error.kind, error.message),
            };
            match probe_via_initialize(
                &resolved,
                baseline,
                handshake_budget,
                &launch.runtime.secret_values,
            )
            .await
            {
                Ok(handshake) => {
                    let auth = derive_acp_auth_status(&handshake.auth_methods, &resolved.env_set);
                    ProviderStatus::Available {
                        version: handshake.version,
                        executable_path: Some(resolved.executable),
                        auth,
                        diagnostics: None,
                        capabilities: Some(handshake.capabilities),
                        auth_methods: (!handshake.auth_methods.is_empty())
                            .then_some(handshake.auth_methods),
                    }
                }
                Err(error) => ProviderStatus::unavailable_kind(error.kind, error.message),
            }
        })
    }
}

/// Resolves an `AcpSourceKind::Registry` instance: prefers explicit `command_path`, otherwise
/// discovers the user's system CLI by registry candidate names or `agent_id` on `PATH` / `~/.local/bin`.
fn resolve_registry_acp_command(
    cfg: &pamu_provider_api::AcpInstanceConfig,
    launch: &ResolvedProviderLaunch,
) -> Result<ResolvedAcpCommand, CliProbeError> {
    let agent_id = cfg
        .agent_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| CliProbeError::other("ACP Registry instance is missing agentId"))?;

    let explicit_cmd = cfg
        .command_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            launch
                .spec
                .executable_path
                .as_deref()
                .and_then(|p| p.to_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        });

    let hint = launch.runtime.acp_registry_launch.as_ref();
    let custom_path = launch
        .runtime
        .env_value_non_empty("PATH")
        .map(std::ffi::OsStr::new);
    let executable = if let Some(cmd) = explicit_cmd {
        resolve_local_command_path_with_env(&cmd, custom_path)?
    } else {
        let mut candidates: Vec<String> = hint
            .map(|h| h.executable_candidates.clone())
            .unwrap_or_default();
        if !candidates.iter().any(|c| c.eq_ignore_ascii_case(agent_id)) {
            candidates.push(agent_id.to_string());
        }
        if let Some(stripped) = agent_id.strip_suffix("-acp")
            && !candidates.iter().any(|c| c.eq_ignore_ascii_case(stripped))
        {
            candidates.push(stripped.to_string());
        }
        candidates
            .iter()
            .find_map(|name| resolve_local_command_path_with_env(name, custom_path).ok())
            .ok_or_else(|| CliProbeError {
                kind: ProviderUnavailableKind::NotOnPath,
                message: format!(
                    "ACP agent {agent_id} CLI was not found on this machine; install it from Agent Marketplace or check PATH"
                ),
            })?
    };

    let args = if !cfg.command_args.is_empty() {
        cfg.command_args.clone()
    } else {
        hint.map(|h| h.default_args.clone()).unwrap_or_default()
    };

    let mut env_set = hint.map(|h| h.default_env.clone()).unwrap_or_default();
    for (key, value) in &launch.runtime.environment {
        if let Some(existing) = env_set.iter_mut().find(|(k, _)| k == key) {
            existing.1 = value.clone();
        } else {
            env_set.push((key.clone(), value.clone()));
        }
    }

    Ok(ResolvedAcpCommand {
        executable,
        args,
        env_set,
        env_remove: Vec::new(),
        temp_guard: None,
    })
}

/// Structured handshake result returned by `probe_via_initialize`.
#[derive(Clone, Debug)]
pub(crate) struct AcpProbeHandshake {
    pub version: String,
    pub capabilities: ProviderCapabilities,
    pub auth_methods: Vec<AcpAuthMethodInfo>,
}

/// Probes a local or registry ACP command via a short-lived ACP v1 `initialize` handshake to verify
/// protocol readiness, read `agentInfo.version`, extract `authMethods`, and negotiate capabilities.
pub(crate) async fn probe_via_initialize(
    resolved: &ResolvedAcpCommand,
    baseline: ProviderCapabilities,
    budget: std::time::Duration,
    secret_values: &[String],
) -> Result<AcpProbeHandshake, CliProbeError> {
    let client = AcpEphemeralClient::new(resolved, None, budget, secret_values);
    let response = client
        .run(
            "ACP initialize probe failed",
            "ACP initialize probe timed out",
            async |cx| {
                cx.send_request(build_initialize_request())
                    .block_task()
                    .await
            },
        )
        .await
        .map_err(|err| match err {
            AcpEphemeralError::Spawn(message) => CliProbeError {
                kind: ProviderUnavailableKind::LaunchFailed,
                message,
            },
            AcpEphemeralError::Protocol(message) | AcpEphemeralError::TimedOut(message) => {
                CliProbeError::other(message)
            }
        })?;

    let version = response
        .agent_info
        .as_ref()
        .map(|info| info.version.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "ACP v1".into());
    let capabilities = negotiate_initialize_capabilities(baseline, &response.agent_capabilities);
    let auth_methods = extract_acp_auth_methods(&response.auth_methods, &resolved.executable);
    Ok(AcpProbeHandshake {
        version,
        capabilities,
        auth_methods,
    })
}
