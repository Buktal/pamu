//! Desktop host diagnostic bundle collection, bounded preview/probe caches, and atomic `.zip` export.
//! Strictly offline (zero network calls), caches the exact previewed `.zip` (`<= 10 MiB`), and drops
//! transient secrets immediately after assembly.

use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use pamu_agent_runtime::{
    AgentRuntime, BuiltDiagnosticBundle, CommandFailureCode, DIAGNOSTIC_BUNDLE_MAX_BYTES,
    DiagnosticBundleBuilder, DiagnosticBundleInput, DiagnosticBundlePreview,
    DiagnosticProviderEnvSnapshot, DiagnosticProviderProbeSummary, DiagnosticProviderSnapshot,
    DiagnosticSettingsSnapshot,
    diagnostics::stage,
    fs_atomic::rename_with_retry,
    model::{ProviderDriverConfig, ProviderInstanceConfig},
    updater::DesktopUpdatePackagingKind,
};
use pamu_provider_api::{ProviderAuthStatus, ProviderStatus};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

use crate::{
    commands::{HostCommandError, HostResult},
    host_store::{
        secrets::InstanceSecretStore,
        settings::{DesktopSettings, LanguagePreference, SettingsStore, ThemePreference},
    },
    lifecycle::local_logs::LocalLogs,
    updater::packaging::detect_packaging,
};

/// Single-slot bounded cache retaining the exact `.zip` bytes (`<= 10 MiB`) built for the active preview dialog.
/// Cleared immediately after a successful export or overwritten on the next preview refresh.
#[derive(Default)]
pub struct DiagnosticBundlePreviewCache {
    cached: Mutex<Option<BuiltDiagnosticBundle>>,
}

impl DiagnosticBundlePreviewCache {
    /// Stores the latest built diagnostic bundle, replacing any previous preview archive.
    pub(crate) fn store(&self, built: BuiltDiagnosticBundle) {
        let mut guard = self
            .cached
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some(built);
    }

    /// Clones the currently previewed bundle so a cancelled save dialog can still retry exporting the exact preview.
    pub(crate) fn snapshot(&self) -> Option<(DiagnosticBundlePreview, Vec<u8>)> {
        let guard = self
            .cached
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .as_ref()
            .map(|built| (built.preview.clone(), built.zip_bytes.clone()))
    }

    /// Clears the cached preview archive to release memory after a completed export.
    pub(crate) fn clear(&self) {
        let mut guard = self
            .cached
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = None;
    }
}

/// Session-scoped in-memory cache storing secret-free provider probe summaries for `providers.redacted.json`.
#[derive(Default)]
pub struct ProviderProbeSummaryCache {
    summaries: Mutex<HashMap<String, DiagnosticProviderProbeSummary>>,
}

impl ProviderProbeSummaryCache {
    /// Records the latest redacted probe summary for `instance_id` after `agent_probe_instance` completes.
    pub(crate) fn record(&self, instance_id: &str, status: &ProviderStatus) {
        let summary = summarize_provider_status(status);
        let mut guard = self
            .summaries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.insert(instance_id.to_string(), summary);
    }

    /// Returns the cached probe summary for `instance_id`, or `"not_probed"` if never probed this session.
    pub(crate) fn get(&self, instance_id: &str) -> DiagnosticProviderProbeSummary {
        let guard = self
            .summaries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.get(instance_id).cloned().unwrap_or_default()
    }
}

/// Projects a live `ProviderStatus` into a secret-free `DiagnosticProviderProbeSummary` (dropping account identifiers).
pub(crate) fn summarize_provider_status(status: &ProviderStatus) -> DiagnosticProviderProbeSummary {
    match status {
        ProviderStatus::Available {
            version,
            auth,
            diagnostics: items,
            ..
        } => {
            let (auth_state, reason) = match auth {
                ProviderAuthStatus::Authenticated { .. } => ("authenticated", None),
                ProviderAuthStatus::Unauthenticated { detail } => {
                    ("unauthenticated", detail.clone())
                }
                ProviderAuthStatus::Unknown { detail } => ("unknown", detail.clone()),
            };
            DiagnosticProviderProbeSummary {
                status: "available".to_string(),
                version: Some(version.clone()),
                auth_state: Some(auth_state.to_string()),
                reason,
                diagnostic_codes: items
                    .as_ref()
                    .map(|list| list.iter().map(|item| item.code.clone()).collect())
                    .unwrap_or_default(),
            }
        }
        ProviderStatus::Unavailable {
            kind: _,
            reason,
            diagnostics: items,
        } => DiagnosticProviderProbeSummary {
            status: "unavailable".to_string(),
            version: None,
            auth_state: None,
            reason: Some(reason.clone()),
            diagnostic_codes: items
                .as_ref()
                .map(|list| list.iter().map(|item| item.code.clone()).collect())
                .unwrap_or_default(),
        },
    }
}

/// Collects host state + transient secrets and executes `DiagnosticBundleBuilder::build` off the async executor.
/// Accepts `runtime = None` so Startup Recovery Mode can still export redacted offline diagnostic bundles.
pub(crate) async fn build_host_diagnostic_bundle(
    app: &AppHandle,
    runtime: Option<&AgentRuntime>,
) -> HostResult<BuiltDiagnosticBundle> {
    // Flush active buffered diagnostic records to disk before reading rotated logs.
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
    let owned_refs: Vec<String> = settings_snapshot
        .provider_instances
        .values()
        .flat_map(ProviderInstanceConfig::owned_secret_refs)
        .chain(
            settings_snapshot
                .external_mcp_servers
                .values()
                .flat_map(pamu_provider_api::ExternalMcpServerConfig::owned_secret_refs),
        )
        .collect();
    let known_secrets = app
        .try_state::<Arc<InstanceSecretStore>>()
        .map(|store| store.collect_all_secret_values(&owned_refs))
        .unwrap_or_default();

    let probe_cache = app.try_state::<ProviderProbeSummaryCache>();
    let providers: Vec<DiagnosticProviderSnapshot> = settings_snapshot
        .provider_instances
        .values()
        .map(|instance| {
            let probe_summary = probe_cache
                .as_ref()
                .map(|cache| cache.get(&instance.id))
                .unwrap_or_default();
            build_provider_snapshot(instance, probe_summary)
        })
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

    let input = DiagnosticBundleInput {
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
        known_secrets,
        settings: build_settings_snapshot(&settings_snapshot),
        providers,
        external_mcp_servers,
        max_bytes: DIAGNOSTIC_BUNDLE_MAX_BYTES,
    };

    tokio::task::spawn_blocking(move || DiagnosticBundleBuilder::build(input))
        .await
        .map_err(|_| {
            HostCommandError::host_with_message(
                CommandFailureCode::DiagnosticBundleFailed,
                stage::DIAGNOSTICS,
                "诊断包构建任务异常中止",
                "无法生成诊断包",
            )
        })?
        .map_err(HostCommandError::from)
}

/// Atomically writes `bytes` to `target` via a sibling `.tmp` file, `sync_all`, and retried rename.
/// Always cleans up the temporary sibling file on any failure so partial `.zip` files are never left behind.
pub(crate) fn write_zip_atomically(target: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = target
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let temp_path = parent.join(format!(".pamu-diag-{}.tmp", Uuid::new_v4().simple()));

    let write_result = (|| -> io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(error) = write_result {
        let _ = fs::remove_file(&temp_path);
        return Err(error);
    }

    if let Err(error) = rename_with_retry(&temp_path, target) {
        let _ = fs::remove_file(&temp_path);
        return Err(error);
    }
    Ok(())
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

/// Projects `DesktopSettings` into the whitelisted `DiagnosticSettingsSnapshot` structure.
fn build_settings_snapshot(settings: &DesktopSettings) -> DiagnosticSettingsSnapshot {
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
        provider_instance_count: settings.provider_instances.len(),
    }
}

/// Projects one `ProviderInstanceConfig` and its latest probe summary into a secret-free `DiagnosticProviderSnapshot`.
pub(crate) fn build_provider_snapshot(
    instance: &ProviderInstanceConfig,
    probe_summary: DiagnosticProviderProbeSummary,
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
                launch_args.push(args.clone());
            }
            custom_models = cfg.custom_models.clone();
        }
        ProviderDriverConfig::Acp(cfg) => {
            executable_path = cfg.command_path.clone();
            launch_args = cfg.command_args.clone();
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
        probe_summary,
    }
}
