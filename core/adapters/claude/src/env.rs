//! Claude Code per-instance environment isolation and host session variable scrubbing.
//! Injects `CLAUDE_CONFIG_DIR` from `ClaudeInstanceConfig.home_path` without overwriting global
//! `HOME`/`USERPROFILE` and strips interfering host Claude/Electron session variables.

use std::{
    fs,
    path::{Path, PathBuf},
};

use pamu_platform::process;
use pamu_provider_api::{ModelInfo, ProviderDriverConfig, ResolvedProviderLaunch};

/// Host Claude Code and Electron session variables stripped before spawning any Claude child process.
pub(crate) const SCRUBBED_CLAUDE_ENV_VARS: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_HOST_SESSION_ID",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_CODE_DESKTOP_APP_VERSION",
    "CLAUDE_EFFORT",
    "CLAUDE_PID",
    "CLAUDE_AGENT_SDK_VERSION",
    "ELECTRON_RUN_AS_NODE",
];

/// Returns the configured Claude CLI binary path override from typed config or fallback `executable_path`.
pub(crate) fn configured_binary_path(launch: &ResolvedProviderLaunch) -> Option<PathBuf> {
    match &launch.spec.driver_config {
        Some(ProviderDriverConfig::Claude(cfg)) => cfg
            .binary_path
            .as_deref()
            .and_then(|raw| process::sanitize_configured_path(Some(Path::new(raw)))),
        _ => None,
    }
    .or_else(|| process::sanitize_configured_path(launch.spec.executable_path.as_deref()))
}

/// Returns the configured per-instance `home_path` mapped to `CLAUDE_CONFIG_DIR`, if any.
pub(crate) fn configured_home_path(launch: &ResolvedProviderLaunch) -> Option<PathBuf> {
    match &launch.spec.driver_config {
        Some(ProviderDriverConfig::Claude(cfg)) => cfg
            .home_path
            .as_deref()
            .and_then(|raw| process::sanitize_configured_path(Some(Path::new(raw)))),
        _ => None,
    }
}

/// Returns a deterministic native session store identity key for a Claude instance based on its
/// effective `CLAUDE_CONFIG_DIR` (`home_path` or runtime env override or default `~/.claude`).
pub(crate) fn continuation_identity(launch: &ResolvedProviderLaunch) -> String {
    let dir = configured_home_path(launch).or_else(|| {
        launch
            .runtime
            .environment
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case("CLAUDE_CONFIG_DIR"))
            .map(|(_, value)| PathBuf::from(value))
            .filter(|path| !path.as_os_str().is_empty())
    });
    match dir {
        Some(path) => {
            let normalized = dunce::canonicalize(&path).unwrap_or(path);
            format!("claude:dir:{}", normalized.to_string_lossy())
        }
        None => "claude:default".to_string(),
    }
}

/// Returns custom model IDs configured on this Claude instance, if any.
pub(crate) fn custom_models(launch: &ResolvedProviderLaunch) -> &[String] {
    match &launch.spec.driver_config {
        Some(ProviderDriverConfig::Claude(cfg)) => &cfg.custom_models,
        _ => &[],
    }
}

/// Applies host-session env scrubbing, instance custom environment variables, and per-instance
/// `CLAUDE_CONFIG_DIR` isolation onto a `tokio::process::Command` without modifying `HOME`/`USERPROFILE`.
pub(crate) fn apply_claude_env(
    command: &mut tokio::process::Command,
    launch: &ResolvedProviderLaunch,
) {
    for key in SCRUBBED_CLAUDE_ENV_VARS {
        command.env_remove(key);
    }
    command.env("DISABLE_AUTOUPDATER", "1");

    for (key, value) in &launch.runtime.environment {
        command.env(key, value);
    }

    if let Some(home_dir) = configured_home_path(launch) {
        let _ = fs::create_dir_all(&home_dir);
        command.env("CLAUDE_CONFIG_DIR", home_dir);
    }
}

/// Appends user-configured `custom_models` onto discovered catalog models without duplicates.
pub(crate) fn merge_custom_models(models: &mut Vec<ModelInfo>, custom: &[String]) {
    for raw in custom {
        let id = raw.trim();
        if id.is_empty()
            || models
                .iter()
                .any(|existing| existing.id.eq_ignore_ascii_case(id))
        {
            continue;
        }
        models.push(ModelInfo {
            id: id.to_string(),
            display_name: id.to_string(),
            description: None,
            supports_vision: true,
            effort_levels: Vec::new(),
            default_effort: None,
            context_window: None,
        });
    }
}
