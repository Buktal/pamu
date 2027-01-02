//! Desktop host diagnostic bundle collection and streaming offline `.zip` export.
//! Strictly offline (zero network calls), streams directly to disk via `DiagnosticBundleBuilder::write_to_file`,
//! and drops transient secrets immediately after assembly.

use std::{
    fs, io,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use pamu_agent_runtime::{
    AgentRuntime, CommandFailureCode, DIAGNOSTIC_BUNDLE_MAX_BYTES, DiagnosticBundleBuilder,
    DiagnosticBundleInput, DiagnosticBundleWriteSummary, DiagnosticProviderEnvSnapshot,
    DiagnosticProviderSnapshot, DiagnosticSettingsSnapshot, diagnostics::stage,
    format_suggested_file_name, updater::DesktopUpdatePackagingKind,
};
use pamu_provider_api::{ProviderConfig, ProviderInstanceConfig};
use tauri::{AppHandle, Manager};

use crate::{
    commands::{HostCommandError, HostResult},
    host::DesktopHost,
    host_store::{
        secrets::{InstanceSecretStore, SECRETS_FILE_NAME},
        settings::{DesktopSettings, LanguagePreference, ThemePreference},
    },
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

    let host = app.state::<DesktopHost>();
    let local_logs = host.require_local_logs()?;
    let log_dir = local_logs.directory.clone();
    let run_id = local_logs.run_id.to_string();
    let log_failure_id = local_logs.log_failure_id.map(|id| id.to_string());
    let app_version = app.package_info().version.to_string();

    let settings_snapshot = host
        .services()
        .map(|services| services.settings.current())
        .unwrap_or_default();
    let secret_store = host.services().map(|services| services.secrets.clone());
    let fallback_data_dir = app.path().app_data_dir().ok();
    let keyring_service = app.config().identifier.clone();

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
        Some(rt) => rt.external_mcp_prober().diagnostic_snapshots().await,
        None => Vec::new(),
    };

    let mut input = DiagnosticBundleInput {
        app_version,
        run_id,
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        packaging: packaging_kind_label(detect_packaging(false).kind).to_string(),
        generated_at_ms,
        home_dir: pamu_platform::paths::user_home_dir(),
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
        // Collect keyring secrets on the blocking pool; fail closed if `secrets.enc` exists but
        // cannot be decrypted so unredacted logs are never exported silently.
        input.known_secrets = collect_known_secrets_for_diagnostics(
            secret_store.as_deref(),
            fallback_data_dir.as_deref(),
            |dir| InstanceSecretStore::new(dir, &keyring_service),
        )?;
        DiagnosticBundleBuilder::write_to_file(input, &target_path).map_err(HostCommandError::from)
    })
    .await
    .map_err(|_| {
        HostCommandError::host_with_detail(
            CommandFailureCode::DiagnosticBundleFailed,
            stage::DIAGNOSTICS,
            "诊断包导出任务异常中止",
            "无法导出诊断包",
        )
    })?
}

/// Collects transient secrets for diagnostic redaction, failing closed whenever `secrets.enc`
/// exists on disk (even before host services initialize) but cannot be decrypted or verified.
pub(crate) fn collect_known_secrets_for_diagnostics(
    secret_store: Option<&InstanceSecretStore>,
    fallback_data_dir: Option<&Path>,
    build_fallback_store: impl FnOnce(&Path) -> InstanceSecretStore,
) -> HostResult<Vec<String>> {
    if let Some(store) = secret_store {
        return collect_secrets_from_store(store);
    }
    let Some(data_dir) = fallback_data_dir else {
        return Err(HostCommandError::host_with_detail(
            CommandFailureCode::CredentialVaultUnreadable,
            stage::DIAGNOSTICS,
            "无法定位本地数据目录以校验凭据库状态，已拒绝导出诊断包以避免泄露未脱敏凭据",
            "无法确定本地数据目录",
        ));
    };
    match fs::symlink_metadata(data_dir.join(SECRETS_FILE_NAME)) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(_) => Err(HostCommandError::host_with_detail(
            CommandFailureCode::CredentialVaultUnreadable,
            stage::DIAGNOSTICS,
            "无法校验本地凭据库状态，已拒绝导出诊断包以避免泄露未脱敏凭据",
            "本地凭据库状态不可读",
        )),
        Ok(_) => {
            let fallback_store = build_fallback_store(data_dir);
            collect_secrets_from_store(&fallback_store)
        }
    }
}

/// Collects all stored secrets from `store`, translating vault errors into fail-closed export rejections.
fn collect_secrets_from_store(store: &InstanceSecretStore) -> HostResult<Vec<String>> {
    store.try_collect_all_secret_values().map_err(|err| {
        HostCommandError::host_with_detail(
            err.code(),
            stage::DIAGNOSTICS,
            "本地凭据库不可读，已拒绝导出诊断包以避免泄露未脱敏凭据",
            err.summary(),
        )
    })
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

/// Projects `DesktopSettings` (schema v1) into the whitelisted `DiagnosticSettingsSnapshot` structure.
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
        auto_download_updates: settings.auto_download_updates,
        auto_archive_enabled: settings.auto_archive_enabled,
        auto_archive_after_days: settings.auto_archive_after_days,
        worktrees_directory: settings.worktrees_directory.clone(),
        previous_worktrees_directories: settings.previous_worktrees_directories.clone(),
        close_to_tray: settings.close_to_tray,
        launch_at_login: settings.launch_at_login,
        start_minimized_to_tray: settings.start_minimized_to_tray,
        ui_zoom_percent: settings.ui_zoom_percent,
        ui_font_size: settings.ui_font_size,
        ui_font_family: settings.ui_font_family.clone(),
        code_font_size: settings.code_font_size,
        code_font_family: settings.code_font_family.clone(),
        code_word_wrap: settings.code_word_wrap,
        terminal_font_size: settings.terminal_font_size,
        terminal_font_family: settings.terminal_font_family.clone(),
        preferred_external_editor: settings.preferred_external_editor.clone(),
        outbound_proxy_mode: settings.outbound_proxy.mode,
        outbound_proxy_custom_url: settings.outbound_proxy.custom_url.clone(),
        outbound_proxy_no_proxy: settings.outbound_proxy.no_proxy.clone(),
        outbound_proxy_has_password: settings.outbound_proxy.password_secret_ref.is_some(),
        outbound_proxy_custom_ca_cert_path: settings.outbound_proxy.custom_ca_cert_path.clone(),
        disabled_user_skills: settings.disabled_user_skills.clone(),
        provider_instance_count: settings.provider_instances.len(),
        external_mcp_server_count: settings.external_mcp_servers.len(),
    }
}

/// Parses Pi `launch_args` via `pamu_platform::tokenize_cli_args` and masks secret-bearing flag values.
/// Fails closed to a single `[REDACTED]` placeholder when unbalanced quotes prevent safe tokenization.
fn redact_pi_launch_args(raw: &str) -> Vec<String> {
    if raw.trim().is_empty() {
        return Vec::new();
    }
    match pamu_platform::tokenize_cli_args(raw) {
        Ok(tokens) => redact_launch_arg_tokens(tokens),
        Err(_) => vec!["[REDACTED]".to_string()],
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
    let custom_models: Vec<String> = instance
        .config
        .custom_models()
        .iter()
        .map(|model| model.id.clone())
        .collect();

    match &instance.config {
        ProviderConfig::Claude(cfg) => {
            executable_path = cfg.binary_path.clone();
            home_path = cfg.home_path.clone();
        }
        ProviderConfig::Codex(cfg) => {
            executable_path = cfg.binary_path.clone();
            home_path = cfg.home_path.clone();
            shadow_home_path = cfg.shadow_home_path.clone();
        }
        ProviderConfig::Antigravity(cfg) => {
            executable_path = cfg.binary_path.clone();
            auth_method = Some(format!("{:?}", cfg.auth_method).to_ascii_lowercase());
            has_api_key = cfg.api_key_secret_ref.is_some();
        }
        ProviderConfig::OpenCode(cfg) => {
            executable_path = cfg.binary_path.clone();
            server_url = cfg.server_url.clone();
            has_server_password = cfg.server_password_secret_ref.is_some();
        }
        ProviderConfig::Pi(cfg) => {
            executable_path = cfg.binary_path.clone();
            if let Some(args) = &cfg.launch_args {
                launch_args = redact_pi_launch_args(args);
            }
        }
        ProviderConfig::Acp(cfg) => {
            executable_path = cfg.command_path.clone();
            launch_args = redact_launch_arg_tokens(cfg.command_args.clone());
            auth_method = cfg.auth_method_id.clone();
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
        provider_kind: instance.provider_kind.as_str().to_string(),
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
