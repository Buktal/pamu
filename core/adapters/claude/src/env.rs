//! Claude Code per-instance environment isolation and host session variable scrubbing.
//! Injects `CLAUDE_CONFIG_DIR` from `ClaudeInstanceConfig.home_path` without overwriting global
//! `HOME`/`USERPROFILE` and strips interfering host Claude/Electron session variables.

use std::{
    fs,
    path::{Path, PathBuf},
};

use pamu_platform::process;
use pamu_provider_api::{ProviderDriverConfig, ResolvedProviderLaunch};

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

/// Resolves the effective `CLAUDE_CONFIG_DIR` from typed `home_path`, instance env, or process env.
pub(crate) fn effective_config_dir(launch: &ResolvedProviderLaunch) -> Option<PathBuf> {
    configured_home_path(launch)
        .or_else(|| {
            launch
                .runtime
                .environment
                .iter()
                .rev()
                .find(|(key, _)| key.eq_ignore_ascii_case("CLAUDE_CONFIG_DIR"))
                .and_then(|(_, value)| process::sanitize_configured_path(Some(Path::new(value))))
        })
        .or_else(|| {
            std::env::var_os("CLAUDE_CONFIG_DIR")
                .map(PathBuf::from)
                .and_then(|path| process::sanitize_configured_path(Some(&path)))
        })
}

/// Returns a deterministic native session store identity key for a Claude instance based on its
/// effective `CLAUDE_CONFIG_DIR` (`home_path` or runtime env override or default `~/.claude`).
pub(crate) fn continuation_identity(launch: &ResolvedProviderLaunch) -> String {
    match effective_config_dir(launch) {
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
