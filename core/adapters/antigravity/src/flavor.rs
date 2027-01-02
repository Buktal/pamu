//! Dedicated Google Antigravity `AcpFlavor` implementation: command resolution, version-cached
//! probing, catalog cache reconciliation, permission mode mapping, and on-demand quota probing.

use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use pamu_adapter_support::failure::CliProbeError;
use pamu_platform::process;
use pamu_provider_api::{
    PermissionMode, ProviderCapabilities, ProviderCatalog, ProviderConfig, ProviderError,
    ProviderFuture, ProviderKind, ProviderLaunchSpec, ProviderStatus, ResolvedProviderLaunch,
};

use pamu_adapter_acp::{
    AcpAdapter,
    flavor::{AcpFlavor, ResolvedAcpCommand},
};

use crate::{
    auth, catalog,
    discovery::locate_agy_for_launch,
    env,
    profile::{
        self, load_model_catalog_cache, load_runtime_modes, resolve_profile_dir,
        sweep_stale_run_temp_dirs,
    },
    version_cache,
};

/// Returns the bounded Antigravity cold-start version probe timeout (default 90 s).
fn antigravity_version_timeout() -> Duration {
    process::bounded_timeout_from_env(
        "PAMU_ANTIGRAVITY_VERSION_TIMEOUT_SECS",
        Duration::from_secs(90),
        Duration::from_secs(process::MAX_PROBE_TIMEOUT_SECS),
    )
}

/// Returns the bounded Antigravity on-demand usage timeout (default 60 s).
fn antigravity_usage_timeout() -> Duration {
    process::bounded_timeout_from_env(
        "PAMU_ANTIGRAVITY_USAGE_TIMEOUT_SECS",
        Duration::from_secs(60),
        Duration::from_secs(process::MAX_PROBE_TIMEOUT_SECS),
    )
}

const ANTIGRAVITY_USAGE_MAX_BYTES: u64 = 256 * 1024;

/// Baseline capabilities declared for the curated Google Antigravity built-in flavor.
const ANTIGRAVITY_CAPABILITIES: ProviderCapabilities =
    ProviderKind::Antigravity.baseline_capabilities();

/// Dedicated ACP flavor for Google Antigravity (`agy acp`).
pub struct AntigravityFlavor;

/// Creates the curated Google Antigravity ACP adapter backed by `AntigravityFlavor`.
pub fn adapter() -> AcpAdapter {
    AcpAdapter::new(Arc::new(AntigravityFlavor))
}

impl AcpFlavor for AntigravityFlavor {
    /// Returns the registered provider identifier for Google Antigravity.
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

    /// Extends ACP handshake timeout for Antigravity's cold-unpacking binary (default 90 s).
    fn handshake_timeout(&self) -> Duration {
        process::bounded_timeout_from_env(
            "PAMU_ANTIGRAVITY_HANDSHAKE_TIMEOUT_SECS",
            Duration::from_secs(90),
            Duration::from_secs(process::MAX_PROBE_TIMEOUT_SECS),
        )
    }

    /// Neutralizes standalone `/command` tokens in handoff context while keeping paths and closing tags intact.
    fn escape_handoff_context<'a>(&self, handoff: &'a str) -> std::borrow::Cow<'a, str> {
        std::borrow::Cow::Owned(escape_antigravity_slash_triggers(handoff))
    }

    /// Resolves the `agy` executable, isolated profile, and narrowed environment for live sessions
    /// without overwriting host `TEMP`/`TMP`/`TMPDIR`.
    fn resolve_command(
        &self,
        launch: &ResolvedProviderLaunch,
    ) -> Result<ResolvedAcpCommand, CliProbeError> {
        let executable = locate_agy_for_launch(launch)?;
        if let Some(data_dir) = launch.runtime.data_dir.as_deref() {
            sweep_stale_run_temp_dirs(data_dir);
        }
        let profile_dir = profile::prepare_profile_dir(launch)?;
        let (env_remove, env_set) = env::build_antigravity_env(launch, &profile_dir, None);
        Ok(ResolvedAcpCommand {
            executable,
            args: vec![
                "acp".into(),
                "--gemini-dir".into(),
                profile_dir.to_string_lossy().into_owned(),
            ],
            env_set,
            env_remove,
            temp_guard: None,
        })
    }

    /// Probes Antigravity readiness using the fingerprint version cache and local auth inspection.
    fn probe(&self, launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
        Box::pin(async move {
            let launch_for_locate = launch.clone();
            let executable = match tokio::task::spawn_blocking(move || {
                locate_agy_for_launch(&launch_for_locate)
            })
            .await
            .unwrap_or_else(|err| {
                Err(pamu_adapter_support::failure::CliProbeError {
                    kind: pamu_provider_api::ProviderUnavailableKind::Other,
                    message: format!("Antigravity locate task failed: {err}"),
                })
            }) {
                Ok(path) => path,
                Err(error) => return ProviderStatus::unavailable_kind(error.kind, error.message),
            };
            let profile_dir = resolve_profile_dir(&launch);
            let version = match probe_version_with_cache(&executable, &launch).await {
                Ok(v) => v,
                Err(error) => return ProviderStatus::unavailable_kind(error.kind, error.message),
            };

            let launch_for_auth = launch.clone();
            let profile_for_auth = profile_dir.clone();
            let auth = tokio::task::spawn_blocking(move || {
                auth::inspect_auth_status(&launch_for_auth, &profile_for_auth)
            })
            .await
            .unwrap_or(pamu_provider_api::ProviderAuthStatus::Unknown { detail: None });
            ProviderStatus::available(version, Some(executable), auth)
        })
    }

    /// Probes Antigravity's per-model thought-level catalog and disk cache for `workspace`.
    fn list_catalog(
        &self,
        workspace: PathBuf,
        launch: ResolvedProviderLaunch,
    ) -> Option<ProviderFuture<Result<ProviderCatalog, ProviderError>>> {
        Some(Box::pin(async move {
            catalog::probe_antigravity_catalog(&AntigravityFlavor, workspace, launch).await
        }))
    }

    /// Reads the persisted Antigravity model catalog cache without spawning `agy acp`.
    fn load_cached_catalog(&self, launch: &ResolvedProviderLaunch) -> Option<ProviderCatalog> {
        let (profile_dir, auth_method) = catalog_cache_target(launch);
        let mut catalog = load_model_catalog_cache(&profile_dir, auth_method)?;
        let custom_models = launch
            .spec
            .provider_config
            .as_ref()
            .map_or(&[][..], ProviderConfig::custom_models);
        pamu_adapter_support::models::merge_custom_models(&mut catalog.models, custom_models);
        (!catalog.models.is_empty() || !catalog.slash_commands.is_empty()).then_some(catalog)
    }

    fn persists_instance_catalog_cache(&self) -> bool {
        true
    }

    fn requires_strict_mcp_tool_schema(&self) -> bool {
        true
    }

    /// Returns the deterministic isolated `--gemini-dir` profile directory for native MCP discovery.
    fn native_config_dir(&self, launch: &ResolvedProviderLaunch) -> Option<PathBuf> {
        Some(resolve_profile_dir(launch))
    }

    /// Persists models or slash commands observed during live sessions into `<profile_dir>/model-catalog-cache.json`
    /// while preserving existing per-model thought-level metadata (including empty `[]`), keeping
    /// `custom_models` off disk, and returning the reconciled catalog with `custom_models` merged for live emission.
    fn reconcile_observed_catalog(
        &self,
        launch: &ResolvedProviderLaunch,
        observed: ProviderCatalog,
        active_model_id: Option<&str>,
    ) -> ProviderCatalog {
        let (profile_dir, auth_method) = catalog_cache_target(launch);
        let existing = load_model_catalog_cache(&profile_dir, auth_method);
        let mut reconciled = match profile::merge_observed_catalog_with_cache(
            existing,
            &observed,
            active_model_id,
        ) {
            Some(merged) => {
                let _ = profile::save_model_catalog_cache(&profile_dir, auth_method, &merged);
                merged
            }
            None => observed,
        };
        if !reconciled.models.is_empty() {
            let custom_models = launch
                .spec
                .provider_config
                .as_ref()
                .map_or(&[][..], ProviderConfig::custom_models);
            pamu_adapter_support::models::merge_custom_models(
                &mut reconciled.models,
                custom_models,
            );
        }
        reconciled
    }

    /// Returns previously persisted Antigravity ACP session mode IDs for read-only fallback.
    fn remembered_session_modes(&self, launch: &ResolvedProviderLaunch) -> Vec<String> {
        let (profile_dir, auth_method) = catalog_cache_target(launch);
        load_runtime_modes(&profile_dir, auth_method)
    }

    /// Persists advertised ACP session mode IDs into the instance's profile directory.
    fn on_session_modes_observed(&self, launch: &ResolvedProviderLaunch, modes: &[String]) {
        let (profile_dir, auth_method) = catalog_cache_target(launch);
        let _ = profile::save_runtime_modes(&profile_dir, auth_method, modes);
    }

    /// Maps Pamu's permission mode to a safe `agy` ACP session mode while enforcing writes client-side.
    fn preferred_acp_session_mode(
        &self,
        _launch: &ResolvedProviderLaunch,
        permission_mode: PermissionMode,
        default_mode: Option<&str>,
        read_only_mode: Option<&str>,
    ) -> Option<String> {
        // `agy` CLI rejects `yolo` and `auto_edit` in `session/set_mode`: keep ACP in `"default"`
        // for all writable modes and enforce Pamu's 4-tier `PermissionMode` in `policy.rs`.
        if permission_mode == PermissionMode::ReadOnly {
            return read_only_mode.or(default_mode).map(str::to_string);
        }
        default_mode
            .map(str::to_string)
            .or_else(|| Some("default".to_string()))
    }

    /// Runs `agy usage --json` strictly on explicit manual user refresh (zero background polling).
    fn refresh_quota_windows(
        &self,
        launch: ResolvedProviderLaunch,
    ) -> Option<ProviderFuture<Option<Vec<pamu_provider_api::QuotaWindowSlot>>>> {
        Some(Box::pin(async move { probe_usage_windows(&launch).await }))
    }
}

/// Inserts U+2060 after `/` for standalone `/command` tokens while preserving paths and closing tags.
fn escape_antigravity_slash_triggers(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    let mut idx = 0;
    while idx < bytes.len() {
        if bytes[idx] == b'/' && is_slash_trigger_boundary(text, idx) {
            let start = idx + 1;
            if let Some(&first) = bytes.get(start)
                && first.is_ascii_alphabetic()
            {
                let mut end = start + 1;
                while let Some(&b) = bytes.get(end) {
                    if b.is_ascii_alphanumeric() || b == b'_' || b == b'-' {
                        end += 1;
                    } else {
                        break;
                    }
                }
                let next = bytes.get(end).copied();
                if !matches!(next, Some(b'/' | b'.')) {
                    out.push_str(&text[last..=idx]);
                    out.push('\u{2060}');
                    last = start;
                }
                idx = end;
                continue;
            }
        }
        idx += 1;
    }
    if last == 0 {
        return text.to_string();
    }
    out.push_str(&text[last..]);
    out
}

/// Checks whether the character immediately before `slash_idx` permits a standalone `/command` trigger.
fn is_slash_trigger_boundary(text: &str, slash_idx: usize) -> bool {
    let Some(prev) = text[..slash_idx].chars().next_back() else {
        return true;
    };
    prev.is_whitespace() || matches!(prev, '(' | '[' | '{' | '"' | '\'')
}

/// Runs `agy usage --json` on explicit user refresh and parses any reported quota windows.
async fn probe_usage_windows(
    launch: &ResolvedProviderLaunch,
) -> Option<Vec<pamu_provider_api::QuotaWindowSlot>> {
    let executable = locate_agy_for_launch(launch).ok()?;
    let temp_guard = profile::RunTempGuard::create(
        launch.runtime.data_dir.as_deref(),
        &format!("usage-{}", launch.effective_instance_id()),
    )
    .ok()?;
    let profile_dir = resolve_profile_dir(launch);
    let (env_remove, env_set) =
        env::build_antigravity_env(launch, &profile_dir, Some(temp_guard.path()));
    let instance_path = launch
        .runtime
        .env_value_non_empty("PATH")
        .map(std::ffi::OsStr::new);
    let result = async {
        let mut command = process::cli_command_with_path(&executable, instance_path).ok()?;
        command
            .args(["usage", "--json", "--gemini-dir"])
            .arg(&profile_dir);
        for key in &env_remove {
            command.env_remove(key);
        }
        for (key, value) in &env_set {
            command.env(key, value);
        }
        let (stdout_bytes, _, status) = process::read_bounded_output_within(
            command,
            "Antigravity CLI",
            antigravity_usage_timeout(),
            ANTIGRAVITY_USAGE_MAX_BYTES + 1,
            false,
        )
        .await
        .ok()?;
        if !status.success() || stdout_bytes.len() as u64 > ANTIGRAVITY_USAGE_MAX_BYTES {
            return None;
        }
        let parsed: serde_json::Value = serde_json::from_slice(&stdout_bytes).ok()?;
        let windows = parse_antigravity_usage_json(&parsed);
        (!windows.is_empty()).then_some(windows)
    }
    .await;
    temp_guard.cleanup_async().await;
    result
}

/// Parses `agy usage --json` output into normalized `QuotaWindowSlot` entries.
pub(crate) fn parse_antigravity_usage_json(
    value: &serde_json::Value,
) -> Vec<pamu_provider_api::QuotaWindowSlot> {
    let entries = value
        .get("windows")
        .or_else(|| value.get("quotas"))
        .or_else(|| value.get("models"))
        .and_then(serde_json::Value::as_array)
        .or_else(|| value.as_array());
    let Some(items) = entries else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (idx, item) in items.iter().enumerate() {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let label = obj
            .get("label")
            .or_else(|| obj.get("model"))
            .or_else(|| obj.get("name"))
            .or_else(|| obj.get("id"))
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("Window {}", idx + 1));
        let window_id = obj
            .get("windowId")
            .or_else(|| obj.get("id"))
            .or_else(|| obj.get("model"))
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("agy-{}", idx + 1));
        let used_percent = obj
            .get("usedPercent")
            .or_else(|| obj.get("used_percent"))
            .and_then(serde_json::Value::as_f64)
            .or_else(|| {
                obj.get("remainingPercent")
                    .or_else(|| obj.get("remaining_percent"))
                    .and_then(serde_json::Value::as_f64)
                    .map(|rem| 100.0 - rem)
            })
            .or_else(|| {
                obj.get("remainingFraction")
                    .or_else(|| obj.get("remaining_fraction"))
                    .and_then(serde_json::Value::as_f64)
                    .map(|frac| (1.0 - frac) * 100.0)
            })
            .filter(|v| v.is_finite())
            .map(|v| v.clamp(0.0, 100.0));
        let reset_at_ms = pamu_adapter_support::sessions::parse_quota_reset_ms(
            obj.get("resetAtMs")
                .or_else(|| obj.get("resetAt"))
                .or_else(|| obj.get("resetsAt"))
                .or_else(|| obj.get("resetTime")),
        );
        if used_percent.is_none() && reset_at_ms.is_none() {
            continue;
        }
        out.push(pamu_provider_api::QuotaWindowSlot {
            window_id,
            label,
            used_percent,
            reset_at_ms,
        });
    }
    out
}

/// Resolves the isolated profile directory and configured auth method governing an Antigravity disk cache.
fn catalog_cache_target(
    launch: &ResolvedProviderLaunch,
) -> (PathBuf, pamu_provider_api::AntigravityAuthMethod) {
    (
        resolve_profile_dir(launch),
        profile::configured_auth_method(&launch.spec),
    )
}

/// Probes `agy --version` using the fingerprint cache, short isolated temp directory,
/// scrubbed environment, optional instance `PATH`, and 12-second cold-unpack budget.
pub async fn probe_antigravity_executable_version(
    executable: &Path,
    data_dir: Option<&Path>,
    instance_path_env: Option<&std::ffi::OsStr>,
) -> Result<String, CliProbeError> {
    let exe_owned = executable.to_path_buf();
    let resolved_exe = tokio::task::spawn_blocking(move || {
        pamu_adapter_acp::flavor::resolve_acp_entry(&exe_owned).unwrap_or(exe_owned)
    })
    .await
    .unwrap_or_else(|_| executable.to_path_buf());
    let mut launch = ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
        provider: "antigravity".into(),
        instance_id: None,
        executable_path: Some(resolved_exe.clone()),
        server_url: None,
        provider_config: None,
    });
    launch.runtime.data_dir = data_dir.map(Path::to_path_buf);
    if let Some(path_env) = instance_path_env.and_then(std::ffi::OsStr::to_str)
        && !path_env.trim().is_empty()
    {
        launch
            .runtime
            .environment
            .push(("PATH".into(), path_env.to_string()));
    }
    probe_version_with_cache(&resolved_exe, &launch).await
}

/// Resolves an Antigravity executable version via fingerprint cache, falling back to cold unpack.
async fn probe_version_with_cache(
    executable: &Path,
    launch: &ResolvedProviderLaunch,
) -> Result<String, CliProbeError> {
    let data_dir = launch.runtime.data_dir.clone();
    if let Some(dir) = data_dir.clone() {
        let exe = executable.to_path_buf();
        if let Ok(Some(cached)) =
            tokio::task::spawn_blocking(move || version_cache::lookup_cached_version(&dir, &exe))
                .await
        {
            return Ok(cached);
        }
    }
    let version = probe_version_cold(executable, launch).await?;
    if let Some(dir) = data_dir {
        let exe = executable.to_path_buf();
        let ver = version.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let _ = version_cache::store_cached_version(&dir, &exe, &ver);
        })
        .await;
    }
    Ok(version)
}

/// Spawns `agy --version` on a cold cache miss using a short per-run temp directory cleaned up on exit.
async fn probe_version_cold(
    executable: &Path,
    launch: &ResolvedProviderLaunch,
) -> Result<String, CliProbeError> {
    let temp_guard = profile::RunTempGuard::create(
        launch.runtime.data_dir.as_deref(),
        &format!("probe-{}", launch.effective_instance_id()),
    )?;
    let profile_dir = resolve_profile_dir(launch);
    let (env_remove, env_set) =
        env::build_antigravity_env(launch, &profile_dir, Some(temp_guard.path()));
    let instance_path = launch
        .runtime
        .env_value_non_empty("PATH")
        .map(std::ffi::OsStr::new);
    let result = async {
        let mut command = process::cli_probe_command_with_path(executable, instance_path)?;
        for key in &env_remove {
            command.env_remove(key);
        }
        for (key, value) in &env_set {
            command.env(key, value);
        }
        process::read_version_within(command, "Google Antigravity", antigravity_version_timeout())
            .await
            .map_err(CliProbeError::from)
    }
    .await;
    temp_guard.cleanup_async().await;
    result
}
