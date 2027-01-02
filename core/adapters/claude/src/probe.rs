//! Probes Claude Code CLI launchability, Node.js (>= 18.14) bridge readiness, and account auth status.
//! Emits independent structured diagnostics for system Node.js, bundled SDK bridge, and Claude CLI,
//! and runs `claude auth status` under the instance's isolated `CLAUDE_CONFIG_DIR` and scrubbed env.

use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use serde_json::Value;

use pamu_adapter_support::failure::CliProbeError;
use pamu_platform::{paths as platform_paths, process};
use pamu_provider_api::{
    ProviderAuthStatus, ProviderDiagnosticCode, ProviderDiagnosticItem, ProviderDiagnosticSeverity,
    ProviderStatus, ResolvedProviderLaunch,
};

use crate::{
    check_bridge_file, env, resolve_claude_binary, resolve_node_runtime_for_launch,
    runner::{BridgeFileError, NodeRuntimeError},
};

const AUTH_STATUS_MAX_BYTES: u64 = 64 * 1024;

/// Returns the bounded Claude auth status probe timeout (default 20 s).
fn auth_status_timeout() -> Duration {
    process::bounded_timeout_from_env(
        "PAMU_CLAUDE_AUTH_TIMEOUT_SECS",
        Duration::from_secs(20),
        Duration::from_secs(process::MAX_PROBE_TIMEOUT_SECS),
    )
}

/// Probes system Node.js, bundled SDK bridge, Claude CLI binary, and isolated account auth status independently.
pub(crate) async fn run_probe(bridge: &Path, launch: ResolvedProviderLaunch) -> ProviderStatus {
    let mut diagnostics = Vec::with_capacity(3);
    let mut first_error: Option<CliProbeError> = None;

    let node_path = probe_node_step(&launch, &mut diagnostics, &mut first_error).await;
    probe_bridge_step(bridge, &mut diagnostics, &mut first_error);
    let ready_cli = probe_cli_step(
        node_path.as_deref(),
        &launch,
        &mut diagnostics,
        &mut first_error,
    )
    .await;

    if let Some(error) = first_error {
        return ProviderStatus::Unavailable {
            kind: error.kind,
            reason: error.message,
            diagnostics: Some(diagnostics),
        };
    }

    let (claude_path, version) = ready_cli.expect("ready_cli is Some when first_error is None");
    let auth = probe_auth(&claude_path, node_path.as_deref(), &launch).await;
    ProviderStatus::Available {
        version,
        executable_path: Some(claude_path),
        auth,
        diagnostics: Some(diagnostics),
        capabilities: None,
        auth_methods: None,
    }
}

/// Checks system Node.js (>= 18.14.0), honoring instance `PATH` overrides, and appends its diagnostic.
async fn probe_node_step(
    launch: &ResolvedProviderLaunch,
    diagnostics: &mut Vec<ProviderDiagnosticItem>,
    first_error: &mut Option<CliProbeError>,
) -> Option<PathBuf> {
    match resolve_node_runtime_for_launch(launch).await {
        Ok((path, version)) => {
            diagnostics.push(ProviderDiagnosticItem {
                code: ProviderDiagnosticCode::ClaudeNodeReady,
                severity: ProviderDiagnosticSeverity::Info,
                summary: format!("Node.js ready ({version})"),
                detail: Some(path.to_string_lossy().into_owned()),
            });
            Some(path)
        }
        Err(error) => {
            let code = match error {
                NodeRuntimeError::TooOld { .. } => ProviderDiagnosticCode::ClaudeNodeTooOld,
                NodeRuntimeError::Missing(_) => ProviderDiagnosticCode::ClaudeNodeMissing,
                NodeRuntimeError::ProbeFailed(_) => ProviderDiagnosticCode::ClaudeNodeError,
            };
            let summary = error.message().to_string();
            diagnostics.push(ProviderDiagnosticItem {
                code,
                severity: ProviderDiagnosticSeverity::Error,
                summary: summary.clone(),
                detail: Some(
                    "Install Node.js 18.14 or newer and ensure `node` is available on PATH.".into(),
                ),
            });
            if first_error.is_none() {
                // Keep missing Node.js classified as `Other` so it never masquerades as missing Claude CLI `NotOnPath`.
                *first_error = Some(CliProbeError::other(summary));
            }
            None
        }
    }
}

/// Checks bundled Claude SDK bridge readability and appends its diagnostic.
fn probe_bridge_step(
    bridge: &Path,
    diagnostics: &mut Vec<ProviderDiagnosticItem>,
    first_error: &mut Option<CliProbeError>,
) {
    match check_bridge_file(bridge) {
        Ok(()) => {
            diagnostics.push(ProviderDiagnosticItem {
                code: ProviderDiagnosticCode::ClaudeBridgeReady,
                severity: ProviderDiagnosticSeverity::Info,
                summary: "Claude SDK bridge ready".into(),
                detail: Some(bridge.to_string_lossy().into_owned()),
            });
        }
        Err(error) => {
            let code = match error {
                BridgeFileError::Unreadable(_) => ProviderDiagnosticCode::ClaudeBridgeUnreadable,
                BridgeFileError::Missing(_) => ProviderDiagnosticCode::ClaudeBridgeMissing,
            };
            let reason = error.message().to_string();
            diagnostics.push(ProviderDiagnosticItem {
                code,
                severity: ProviderDiagnosticSeverity::Error,
                summary: reason.clone(),
                detail: Some(bridge.to_string_lossy().into_owned()),
            });
            if first_error.is_none() {
                *first_error = Some(CliProbeError::other(reason));
            }
        }
    }
}

/// Checks Claude CLI launchability and `--version` under isolated env, appending its diagnostic.
async fn probe_cli_step(
    node_path: Option<&Path>,
    launch: &ResolvedProviderLaunch,
    diagnostics: &mut Vec<ProviderDiagnosticItem>,
    first_error: &mut Option<CliProbeError>,
) -> Option<(PathBuf, String)> {
    match probe_claude_cli(node_path, launch).await {
        Ok((claude_path, version)) => {
            diagnostics.push(ProviderDiagnosticItem {
                code: ProviderDiagnosticCode::ClaudeCliReady,
                severity: ProviderDiagnosticSeverity::Info,
                summary: format!("Claude CLI ready ({version})"),
                detail: Some(claude_path.to_string_lossy().into_owned()),
            });
            Some((claude_path, version))
        }
        Err(error) => {
            let code = if matches!(
                error.kind,
                pamu_provider_api::ProviderUnavailableKind::NotOnPath
                    | pamu_provider_api::ProviderUnavailableKind::ExecutableNotFound
            ) {
                ProviderDiagnosticCode::ClaudeCliMissing
            } else {
                ProviderDiagnosticCode::ClaudeCliError
            };
            diagnostics.push(ProviderDiagnosticItem {
                code,
                severity: ProviderDiagnosticSeverity::Error,
                summary: error.message.clone(),
                detail: None,
            });
            if first_error.is_none() {
                *first_error = Some(error);
            }
            None
        }
    }
}

/// Resolves and runs `claude --version` under the instance's scrubbed environment.
async fn probe_claude_cli(
    node_path: Option<&Path>,
    launch: &ResolvedProviderLaunch,
) -> Result<(PathBuf, String), CliProbeError> {
    let claude = resolve_claude_binary(launch)?;
    let mut command = build_claude_command(&claude, node_path).map_err(CliProbeError::other)?;
    env::apply_claude_env(&mut command, launch);
    let version = process::read_version(command, "Claude Code").await?;
    Ok((claude, version))
}

/// Builds a subprocess Command for the resolved Claude executable (native binary or Node script).
fn build_claude_command(
    claude: &Path,
    node_path: Option<&Path>,
) -> Result<tokio::process::Command, String> {
    if process::is_node_script(claude) {
        let node = match node_path {
            Some(path) => path.to_path_buf(),
            None => process::resolve_executable("node", None, process::native_entry)?,
        };
        let mut command = process::probe_command(&node);
        command.arg(claude);
        Ok(command)
    } else {
        Ok(process::probe_command(claude))
    }
}

/// Queries configured Anthropic API endpoint directly in API Key mode, or `claude auth status`
/// with isolated `CLAUDE_CONFIG_DIR` and scrubbed env in official login mode.
async fn probe_auth(
    claude: &Path,
    node_path: Option<&Path>,
    launch: &ResolvedProviderLaunch,
) -> ProviderAuthStatus {
    if let Some(endpoint_result) =
        pamu_adapter_support::auth::resolve_claude_api_endpoint(&launch.runtime.environment)
    {
        return match endpoint_result {
            Ok(endpoint) => {
                pamu_adapter_support::auth::probe_api_endpoint_auth(
                    &endpoint,
                    &launch.runtime.secret_values,
                )
                .await
            }
            Err(error) => ProviderAuthStatus::Unauthenticated {
                detail: Some(error.to_string()),
            },
        };
    }

    let status = match build_claude_command(claude, node_path) {
        Ok(mut command) => {
            command.args(["auth", "status"]);
            env::apply_claude_env(&mut command, launch);
            match process::read_bounded_output_within(
                command,
                "Claude CLI",
                auth_status_timeout(),
                AUTH_STATUS_MAX_BYTES,
                true,
            )
            .await
            {
                Ok((stdout_bytes, stderr_bytes, exit_status)) => {
                    let stdout = String::from_utf8_lossy(&stdout_bytes);
                    let stderr = String::from_utf8_lossy(&stderr_bytes);
                    parse_auth_status_output(exit_status.success(), &stdout, &stderr)
                }
                Err(_) => ProviderAuthStatus::Unknown { detail: None },
            }
        }
        Err(_) => ProviderAuthStatus::Unknown { detail: None },
    };
    if matches!(
        status,
        ProviderAuthStatus::Unknown { .. } | ProviderAuthStatus::Unauthenticated { .. }
    ) && let Some(env_auth) = detect_claude_instance_env_auth(&launch.runtime.environment)
    {
        return env_auth;
    }
    status
}

/// Returns whether a named environment variable is set to a truthy boolean flag (`1|true|yes|on`).
fn is_truthy_env_flag(environment: &[(String, String)], key: &str) -> bool {
    pamu_provider_api::lookup_env_non_empty(environment, key).is_some_and(|val| {
        matches!(
            val.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        )
    })
}

/// Checks instance env vars for direct Claude API-key or cloud-backend authentication.
pub(crate) fn detect_claude_instance_env_auth(
    environment: &[(String, String)],
) -> Option<ProviderAuthStatus> {
    let label = if pamu_adapter_support::auth::detect_named_env_var(
        environment,
        &["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
    )
    .is_some()
    {
        "Anthropic API Key"
    } else if is_truthy_env_flag(environment, "CLAUDE_CODE_USE_BEDROCK") {
        "AWS Bedrock"
    } else if is_truthy_env_flag(environment, "CLAUDE_CODE_USE_VERTEX") {
        "Google Vertex AI"
    } else {
        return None;
    };
    Some(ProviderAuthStatus::Authenticated {
        label: Some(label.into()),
        account: None,
    })
}

/// Parses `claude auth status` JSON or text output into a secret-free authentication status.
pub(crate) fn parse_auth_status_output(
    success: bool,
    stdout: &str,
    stderr: &str,
) -> ProviderAuthStatus {
    if let Ok(value) = serde_json::from_str::<Value>(stdout.trim())
        && let Some(status) = parse_auth_status_json(&value)
    {
        return status;
    }

    let combined = format!("{stdout}\n{stderr}").to_ascii_lowercase();
    if combined.contains("not logged in") || combined.contains("logged in: false") {
        return ProviderAuthStatus::Unauthenticated { detail: None };
    }
    if success && combined.contains("logged in") {
        let label = if combined.contains("api key") || combined.contains("api_key") {
            Some("Anthropic API Key".into())
        } else {
            Some("Claude".into())
        };
        return ProviderAuthStatus::Authenticated {
            label,
            account: None,
        };
    }
    ProviderAuthStatus::Unknown { detail: None }
}

/// Maps structured JSON from `claude auth status` into an independent authentication status.
fn parse_auth_status_json(value: &Value) -> Option<ProviderAuthStatus> {
    let logged_in = value.get("loggedIn").and_then(Value::as_bool)?;
    if !logged_in {
        return Some(ProviderAuthStatus::Unauthenticated { detail: None });
    }
    let account = process::non_empty_trimmed(value["email"].as_str());
    let label = format_claude_auth_label(
        value["authMethod"].as_str(),
        value["subscriptionType"].as_str(),
        value["apiProvider"].as_str(),
    );
    Some(ProviderAuthStatus::Authenticated { label, account })
}

/// Formats Claude auth method, subscription tier, or cloud API provider into a concise label.
fn format_claude_auth_label(
    auth_method: Option<&str>,
    subscription_type: Option<&str>,
    api_provider: Option<&str>,
) -> Option<String> {
    if let Some(provider) = api_provider.map(str::trim) {
        if provider.eq_ignore_ascii_case("bedrock") {
            return Some("AWS Bedrock".into());
        }
        if provider.eq_ignore_ascii_case("vertex") {
            return Some("Google Vertex AI".into());
        }
    }
    if let Some(method) = auth_method.map(str::trim) {
        let normalized = method.to_ascii_lowercase().replace(['_', '-', ' '], "");
        if matches!(
            normalized.as_str(),
            "apikey" | "anthropicapikey" | "anthropicauthtoken"
        ) {
            return Some("Anthropic API Key".into());
        }
    }
    if let Some(sub) = subscription_type.map(str::trim).filter(|s| !s.is_empty()) {
        let normalized = sub.to_ascii_lowercase().replace(['_', '-', ' '], "");
        let tier = match normalized.as_str() {
            "max" | "max5" | "maxplan" | "claudemaxsubscription" | "claudemax5xsubscription" => {
                "Claude Max"
            }
            "max20" | "claudemax20xsubscription" => "Claude Ultra",
            "pro" | "claudeprosubscription" => "Claude Pro",
            "team" | "claudeteamsubscription" => "Claude Team",
            "enterprise" | "claudeenterprisesubscription" => "Claude Enterprise",
            "free" | "claudefreesubscription" => "Claude Free",
            _ => return Some(format!("Claude {sub}")),
        };
        return Some(tier.into());
    }
    Some("Claude".into())
}

/// Maximum byte budget read from local `.claude.json` when manually refreshing cached quota windows.
const MAX_CLAUDE_JSON_BYTES: u64 = 512 * 1024;

/// Hard timeout for standalone Claude SDK `--usage` control requests before falling back to cache.
const CLAUDE_USAGE_PROBE_TIMEOUT: Duration = Duration::from_secs(12);

/// Refreshes Claude Code quota windows strictly on explicit user request (zero tokens, zero polling):
/// tries the official SDK/CLI `get_usage` control request via `claude-bridge --usage` first, and
/// gracefully falls back to local `.claude.json` cached windows whenever unavailable or unsupported.
pub(crate) async fn refresh_quota_windows(
    bridge: &Path,
    launch: ResolvedProviderLaunch,
) -> Option<Vec<pamu_provider_api::QuotaWindowSlot>> {
    if pamu_adapter_support::auth::resolve_claude_api_endpoint(&launch.runtime.environment)
        .is_some()
    {
        return None;
    }
    if let Some(live_windows) = probe_live_quota_windows_via_bridge(bridge, &launch).await {
        return Some(live_windows);
    }
    tokio::task::spawn_blocking(move || read_cached_quota_windows(&launch))
        .await
        .ok()
        .flatten()
}

/// Runs `claude-bridge --usage` within a bounded timeout and validates returned quota window slots.
async fn probe_live_quota_windows_via_bridge(
    bridge: &Path,
    launch: &ResolvedProviderLaunch,
) -> Option<Vec<pamu_provider_api::QuotaWindowSlot>> {
    let command = crate::sessions::build_bridge_command(bridge, "--usage", None, launch)
        .await
        .ok()?;
    let parsed = crate::sessions::run_bridge_json_command_with_timeout(
        command,
        None,
        CLAUDE_USAGE_PROBE_TIMEOUT,
        "Claude quota lookup timed out",
        &launch.runtime.secret_values,
    )
    .await
    .ok()?;
    let raw = parsed.get("quotaWindows")?.clone();
    let windows: Vec<pamu_provider_api::QuotaWindowSlot> = serde_json::from_value(raw).ok()?;
    let valid: Vec<_> = windows
        .into_iter()
        .filter(|slot| {
            !slot.window_id.trim().is_empty()
                && !slot.label.trim().is_empty()
                && (slot.used_percent.is_some() || slot.reset_at_ms.is_some())
        })
        .collect();
    (!valid.is_empty()).then_some(valid)
}

/// Reads cached rate-limit / quota windows from Claude Code's local `.claude.json` on explicit user refresh.
/// Honors configured `home_path`, instance env `CLAUDE_CONFIG_DIR`, or process env `CLAUDE_CONFIG_DIR`
/// exclusively before falling back to the user's home directory.
pub(crate) fn read_cached_quota_windows(
    launch: &ResolvedProviderLaunch,
) -> Option<Vec<pamu_provider_api::QuotaWindowSlot>> {
    let path = if let Some(config_dir) = env::effective_config_dir(launch) {
        config_dir.join(".claude.json")
    } else {
        platform_paths::user_home_dir()?.join(".claude.json")
    };
    let bytes =
        pamu_platform::fs_atomic::read_bounded_regular_file(&path, MAX_CLAUDE_JSON_BYTES).ok()?;
    let parsed: Value = serde_json::from_slice(&bytes).ok()?;
    let windows = parse_claude_cached_quota_windows(&parsed);
    (!windows.is_empty()).then_some(windows)
}

/// Extracts optional cached subscription quota windows from parsed `.claude.json` content.
pub(crate) fn parse_claude_cached_quota_windows(
    value: &Value,
) -> Vec<pamu_provider_api::QuotaWindowSlot> {
    let mut windows = Vec::new();
    let Some(map) = value
        .get("rateLimits")
        .or_else(|| value.get("rate_limits"))
        .or_else(|| value.get("quotaWindows"))
        .and_then(Value::as_object)
    else {
        return windows;
    };
    for (key, entry) in map {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let used_percent = obj
            .get("utilization")
            .or_else(|| obj.get("usedPercent"))
            .or_else(|| obj.get("used_percent"))
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite())
            .map(|v| if v <= 1.0 { v * 100.0 } else { v }.clamp(0.0, 100.0));
        let reset_at_ms = pamu_adapter_support::sessions::parse_quota_reset_ms(
            obj.get("resetsAt")
                .or_else(|| obj.get("resets_at"))
                .or_else(|| obj.get("resetAt")),
        );
        if used_percent.is_none() && reset_at_ms.is_none() {
            continue;
        }
        let label = match key.as_str() {
            "five_hour" | "5h" => "5h".to_string(),
            "seven_day" | "7d" => "7d".to_string(),
            "seven_day_sonnet" => "7d Sonnet".to_string(),
            "seven_day_opus" => "7d Opus".to_string(),
            other => other.to_string(),
        };
        windows.push(pamu_provider_api::QuotaWindowSlot {
            window_id: key.clone(),
            label,
            used_percent,
            reset_at_ms,
        });
    }
    windows.sort_by(|a, b| a.window_id.cmp(&b.window_id));
    windows
}
