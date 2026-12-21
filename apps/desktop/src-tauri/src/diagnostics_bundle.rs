//! Desktop host diagnostic bundle collection and streaming offline `.zip` export.
//! Strictly offline (zero network calls), streams directly to disk via `DiagnosticBundleBuilder::write_to_file`,
//! and drops transient secrets immediately after assembly.

use std::{
    path::PathBuf,
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use pamu_agent_runtime::{
    AgentRuntime, CommandFailureCode, DIAGNOSTIC_BUNDLE_MAX_BYTES, DiagnosticBundleBuilder,
    DiagnosticBundleInput, DiagnosticBundleWriteSummary, DiagnosticProviderEnvSnapshot,
    DiagnosticProviderSnapshot, DiagnosticSettingsSnapshot,
    diagnostics::stage,
    format_suggested_file_name,
    model::{ProviderDriverConfig, ProviderInstanceConfig},
    updater::DesktopUpdatePackagingKind,
};
use tauri::{AppHandle, Manager};

use crate::{
    commands::{HostCommandError, HostResult},
    host_store::{
        secrets::InstanceSecretStore,
        settings::{DesktopSettings, LanguagePreference, SettingsStore, ThemePreference},
    },
    lifecycle::local_logs::LocalLogs,
    updater::detect_packaging,
};

/// Returns the suggested timestamped `.zip` filename for a new offline diagnostic export.
pub(crate) fn suggested_bundle_file_name(app: &AppHandle) -> String {
    let generated_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    format_suggested_file_name(&app.package_info().version.to_string(), generated_at_ms)
}

/// Collects host state plus transient secrets and streams a bounded redacted `.zip` directly to `target_path`.
pub(crate) async fn export_host_diagnostic_bundle(
    app: &AppHandle,
    runtime: Option<&AgentRuntime>,
    target_path: PathBuf,
) -> HostResult<DiagnosticBundleWriteSummary> {
    // Flush active buffered diagnostic records to disk before streaming rotated logs.
    log::logger().flush();

    let local_logs = app.state::<LocalLogs>();
    let log_dir = local_logs.directory.clone();
    let run_id = local_logs.run_id.to_string();
    let log_failure_id = local_logs.log_failure_id.map(|id| id.to_string());
    let app_version = app.package_info().version.to_string();

    let settings_snapshot = app
        .try_state::<Arc<SettingsStore>>()
        .map(|store| store.current())
        .unwrap_or_default();
    let secret_store = app
        .try_state::<Arc<InstanceSecretStore>>()
        .map(|store| store.inner().clone());

    let providers: Vec<DiagnosticProviderSnapshot> = settings_snapshot
        .provider_instances
        .values()
        .map(build_provider_snapshot)
        .collect();

    let workspace_roots: Vec<PathBuf> = match runtime {
        Some(rt) => rt
            .workspaces()
            .await
            .unwrap_or_default()
            .into_iter()
            .map(|workspace| workspace.path)
            .collect(),
        None => Vec::new(),
    };

    let generated_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;

    let external_mcp_servers = match runtime {
        Some(rt) => rt.external_mcp_router().diagnostic_snapshots().await,
        None => Vec::new(),
    };

    let mut input = DiagnosticBundleInput {
        app_version,
        run_id,
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        packaging: packaging_kind_label(detect_packaging(false).kind).to_string(),
        generated_at_ms,
        home_dir: resolve_user_home_dir(),
        log_dir,
        log_failure_id,
        workspace_roots,
        known_secrets: Vec::new(),
        settings: build_settings_snapshot(&settings_snapshot),
        providers,
        external_mcp_servers,
        max_bytes: DIAGNOSTIC_BUNDLE_MAX_BYTES,
    };

    tokio::task::spawn_blocking(move || {
        // Collect keyring secrets on the blocking pool; `DiagnosticBundleInput` and
        // `BundleRedactor` zeroize `known_secrets` on drop after export.
        input.known_secrets = secret_store
            .map(|store| store.collect_all_secret_values())
            .unwrap_or_default();
        DiagnosticBundleBuilder::write_to_file(input, &target_path)
    })
    .await
    .map_err(|_| {
        HostCommandError::host_with_message(
            CommandFailureCode::DiagnosticBundleFailed,
            stage::DIAGNOSTICS,
            "诊断包导出任务异常中止",
            "无法导出诊断包",
        )
    })?
    .map_err(HostCommandError::from)
}

/// Maps the shared updater `DesktopUpdatePackagingKind` classifier into the `environment.json` string label.
fn packaging_kind_label(kind: DesktopUpdatePackagingKind) -> &'static str {
    match kind {
        DesktopUpdatePackagingKind::Nsis => "nsis",
        DesktopUpdatePackagingKind::Dmg => "dmg",
        DesktopUpdatePackagingKind::Appimage => "appimage",
        DesktopUpdatePackagingKind::Deb => "deb",
        DesktopUpdatePackagingKind::Dev => "dev",
        DesktopUpdatePackagingKind::Unknown => "unknown",
    }
}

/// Resolves the current OS user home directory for `~` path redaction.
fn resolve_user_home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE")
            .filter(|val| !val.is_empty())
            .map(PathBuf::from)
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME")
            .filter(|val| !val.is_empty())
            .map(PathBuf::from)
    }
}

/// Projects `DesktopSettings` (schema v5) into the whitelisted `DiagnosticSettingsSnapshot` structure.
pub(crate) fn build_settings_snapshot(settings: &DesktopSettings) -> DiagnosticSettingsSnapshot {
    DiagnosticSettingsSnapshot {
        version: settings.version,
        theme: match settings.theme {
            ThemePreference::System => "system",
            ThemePreference::Light => "light",
            ThemePreference::Dark => "dark",
        }
        .to_string(),
        language: match settings.language {
            LanguagePreference::System => "system",
            LanguagePreference::ZhCn => "zh-cn",
            LanguagePreference::EnUs => "en-us",
        }
        .to_string(),
        window_maximized: settings.window.map(|w| w.maximized),
        default_provider_instance_id: settings.default_provider_instance_id.clone(),
        onboarding_dismissed: settings.onboarding_dismissed,
        terminal_shell: settings.terminal_shell.clone(),
        auto_check_updates: settings.auto_check_updates,
        worktrees_directory: settings.worktrees_directory.clone(),
        previous_worktrees_directories: settings.previous_worktrees_directories.clone(),
        close_to_tray: settings.close_to_tray,
        ui_zoom_percent: settings.ui_zoom_percent,
        preferred_external_editor: settings.preferred_external_editor.clone(),
        outbound_proxy_mode: settings.outbound_proxy.mode,
        outbound_proxy_custom_url: settings.outbound_proxy.custom_url.clone(),
        outbound_proxy_no_proxy: settings.outbound_proxy.no_proxy.clone(),
        disabled_user_skills: settings.disabled_user_skills.clone(),
        provider_instance_count: settings.provider_instances.len(),
        external_mcp_server_count: settings.external_mcp_servers.len(),
    }
}

/// Masks values attached to common secret-bearing CLI flags (`--api-key`, `--token`, `--password`, `--secret`).
fn redact_launch_arg_tokens(tokens: impl IntoIterator<Item = String>) -> Vec<String> {
    const SECRET_FLAGS: &[&str] = &[
        "--api-key",
        "--api_key",
        "--token",
        "--access-token",
        "--auth-token",
        "--password",
        "--secret",
    ];
    let mut out = Vec::new();
    let mut redact_next = false;
    for token in tokens {
        if redact_next {
            out.push("[REDACTED]".to_string());
            redact_next = false;
            continue;
        }
        let lower = token.to_ascii_lowercase();
        if let Some((flag, _)) = lower.split_once('=')
            && SECRET_FLAGS.contains(&flag)
        {
            out.push(format!("{}=[REDACTED]", &token[..flag.len()]));
            continue;
        }
        if SECRET_FLAGS.contains(&lower.as_str()) {
            redact_next = true;
        }
        out.push(token);
    }
    out
}

/// Projects one `ProviderInstanceConfig` into a secret-free `DiagnosticProviderSnapshot`.
pub(crate) fn build_provider_snapshot(
    instance: &ProviderInstanceConfig,
) -> DiagnosticProviderSnapshot {
    let executable_path;
    let mut home_path = None;
    let mut shadow_home_path = None;
    let mut server_url = None;
    let mut auth_method = None;
    let mut has_api_key = false;
    let mut has_server_password = false;
    let mut launch_args = Vec::new();
    let custom_models;

    match &instance.config {
        ProviderDriverConfig::Claude(cfg) => {
            executable_path = cfg.binary_path.clone();
            home_path = cfg.home_path.clone();
            custom_models = cfg.custom_models.clone();
        }
        ProviderDriverConfig::Codex(cfg) => {
            executable_path = cfg.binary_path.clone();
            home_path = cfg.home_path.clone();
            shadow_home_path = cfg.shadow_home_path.clone();
            custom_models = cfg.custom_models.clone();
        }
        ProviderDriverConfig::Antigravity(cfg) => {
            executable_path = cfg.binary_path.clone();
            auth_method = Some(format!("{:?}", cfg.auth_method).to_ascii_lowercase());
            has_api_key = cfg.api_key_secret_ref.is_some();
            custom_models = cfg.custom_models.clone();
        }
        ProviderDriverConfig::OpenCode(cfg) => {
            executable_path = cfg.binary_path.clone();
            server_url = cfg.server_url.clone();
            has_server_password = cfg.server_password_secret_ref.is_some();
            custom_models = cfg.custom_models.clone();
        }
        ProviderDriverConfig::Pi(cfg) => {
            executable_path = cfg.binary_path.clone();
            if let Some(args) = &cfg.launch_args {
                launch_args = redact_launch_arg_tokens(args.split_whitespace().map(str::to_string));
            }
            custom_models = cfg.custom_models.clone();
        }
        ProviderDriverConfig::Acp(cfg) => {
            executable_path = cfg.command_path.clone();
            launch_args = redact_launch_arg_tokens(cfg.command_args.clone());
            auth_method = cfg.auth_method_id.clone();
            custom_models = cfg.custom_models.clone();
        }
    }

    let environment = instance
        .environment
        .iter()
        .map(|entry| DiagnosticProviderEnvSnapshot {
            name: entry.name.clone(),
            sensitive: entry.sensitive,
            configured: if entry.sensitive {
                entry.secret_ref.is_some()
            } else {
                entry.value.as_deref().is_some_and(|v| !v.is_empty())
            },
            // Never copy sensitive values or secret_ref tokens into the diagnostic snapshot.
            value: if entry.sensitive {
                None
            } else {
                entry.value.clone()
            },
        })
        .collect();

    DiagnosticProviderSnapshot {
        id: instance.id.clone(),
        driver: instance.driver.as_str().to_string(),
        display_name: instance.display_name.clone(),
        enabled: instance.enabled,
        builtin_default: instance.builtin_default,
        executable_path,
        home_path,
        shadow_home_path,
        server_url,
        auth_method,
        has_api_key,
        has_server_password,
        launch_args,
        custom_models,
        environment,
    }
}
