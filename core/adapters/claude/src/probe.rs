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
    ProviderAuthStatus, ProviderDiagnosticItem, ProviderDiagnosticSeverity, ProviderStatus,
    ResolvedProviderLaunch,
};

use crate::{check_bridge_file, env, resolve_claude_binary, resolve_node_runtime};

const AUTH_STATUS_TIMEOUT: Duration = Duration::from_secs(6);
const AUTH_STATUS_MAX_BYTES: u64 = 64 * 1024;

/// Probes system Node.js, bundled SDK bridge, Claude CLI binary, and isolated account auth status independently.
pub(crate) async fn run_probe(bridge: &Path, launch: ResolvedProviderLaunch) -> ProviderStatus {
    let mut diagnostics = Vec::with_capacity(3);
    let mut first_error: Option<CliProbeError> = None;

    // 1. Check system Node.js (>= 18.14.0) independently.
    let node_path = match resolve_node_runtime().await {
        Ok((path, version)) => {
            diagnostics.push(ProviderDiagnosticItem {
                code: "claude_node".into(),
                severity: ProviderDiagnosticSeverity::Info,
                summary: format!("Node.js 已就绪 ({version})"),
                detail: Some(path.to_string_lossy().into_owned()),
            });
            Some(path)
        }
        Err(error) => {
            diagnostics.push(ProviderDiagnosticItem {
                code: "claude_node".into(),
                severity: ProviderDiagnosticSeverity::Error,
                summary: error.message.clone(),
                detail: Some("请安装 Node.js 18.14 或更新版本并确保 `node` 在 PATH 中可用".into()),
            });
            if first_error.is_none() {
                // Keep missing Node.js classified as `Other` so it never masquerades as missing Claude CLI `NotOnPath`.
                first_error = Some(CliProbeError::other(error.message));
            }
            None
        }
    };

    // 2. Check bundled SDK bridge readability independently.
    match check_bridge_file(bridge) {
        Ok(()) => {
            diagnostics.push(ProviderDiagnosticItem {
                code: "claude_bridge".into(),
                severity: ProviderDiagnosticSeverity::Info,
                summary: "Claude SDK 桥接已就绪".into(),
                detail: Some(bridge.to_string_lossy().into_owned()),
            });
        }
        Err(reason) => {
            diagnostics.push(ProviderDiagnosticItem {
                code: "claude_bridge".into(),
                severity: ProviderDiagnosticSeverity::Error,
                summary: reason.clone(),
                detail: Some(bridge.to_string_lossy().into_owned()),
            });
            if first_error.is_none() {
                first_error = Some(CliProbeError::other(reason));
            }
        }
    }

    // 3. Check Claude CLI executable and `--version` independently (with isolated env).
    let cli_outcome = probe_claude_cli(node_path.as_deref(), &launch).await;
    let ready_cli = match cli_outcome {
        Ok((claude_path, version)) => {
            diagnostics.push(ProviderDiagnosticItem {
                code: "claude_cli".into(),
                severity: ProviderDiagnosticSeverity::Info,
                summary: format!("Claude CLI 已就绪 ({version})"),
                detail: Some(claude_path.to_string_lossy().into_owned()),
            });
            Some((claude_path, version))
        }
        Err(error) => {
            diagnostics.push(ProviderDiagnosticItem {
                code: "claude_cli".into(),
                severity: ProviderDiagnosticSeverity::Error,
                summary: error.message.clone(),
                detail: None,
            });
            if first_error.is_none() {
                first_error = Some(error);
            }
            None
        }
    };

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
        let mut command = process::command(&node);
        command.arg(claude);
        Ok(command)
    } else {
        Ok(process::command(claude))
    }
}

/// Queries `claude auth status` with isolated `CLAUDE_CONFIG_DIR` and scrubbed env within a bounded timeout.
async fn probe_auth(
    claude: &Path,
    node_path: Option<&Path>,
    launch: &ResolvedProviderLaunch,
) -> ProviderAuthStatus {
    let Ok(mut command) = build_claude_command(claude, node_path) else {
        return ProviderAuthStatus::Unknown { detail: None };
    };
    command.args(["auth", "status"]);
    env::apply_claude_env(&mut command, launch);
    let Ok((stdout_bytes, stderr_bytes, status)) = process::read_bounded_output_within(
        command,
        "Claude CLI",
        AUTH_STATUS_TIMEOUT,
        AUTH_STATUS_MAX_BYTES,
        true,
    )
    .await
    else {
        return ProviderAuthStatus::Unknown { detail: None };
    };
    let stdout = String::from_utf8_lossy(&stdout_bytes);
    let stderr = String::from_utf8_lossy(&stderr_bytes);
    parse_auth_status_output(status.success(), &stdout, &stderr)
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

/// Reads cached rate-limit / quota windows from Claude Code's local `.claude.json` on explicit user refresh.
pub(crate) fn read_cached_quota_windows(
    launch: &ResolvedProviderLaunch,
) -> Option<Vec<pamu_provider_api::QuotaWindowSlot>> {
    let mut candidates = Vec::new();
    if let Some(config_dir) = env::configured_home_path(launch) {
        candidates.push(config_dir.join(".claude.json"));
    } else if let Some(home) = platform_paths::user_home_dir() {
        candidates.push(home.join(".claude.json"));
    }
    for path in candidates {
        let Ok(file) = std::fs::File::open(&path) else {
            continue;
        };
        let mut raw = String::new();
        if std::io::Read::read_to_string(
            &mut std::io::Read::take(file, MAX_CLAUDE_JSON_BYTES),
            &mut raw,
        )
        .is_err()
        {
            continue;
        }
        let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let windows = parse_claude_cached_quota_windows(&parsed);
        if !windows.is_empty() {
            return Some(windows);
        }
    }
    None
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
