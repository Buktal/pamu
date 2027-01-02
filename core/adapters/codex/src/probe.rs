//! Probes Codex CLI availability, version, and independent account authentication status.
//! Prefers `codex app-server` `account/read` and falls back to `codex login status` with bounded timeouts.

use std::{path::Path, time::Duration};

use serde_json::{Value, json};

use pamu_adapter_support::failure::CliProbeError;
use pamu_platform::process;
use pamu_provider_api::{
    ProviderAuthStatus, ProviderStatus, QuotaWindowSlot, ResolvedProviderLaunch,
};

use crate::{
    home::{self, ResolvedCodexHome},
    rpc_client::{CodexRpcClient, locate_for_launch},
};

const LOGIN_STATUS_MAX_BYTES: u64 = 64 * 1024;

/// Returns the bounded Codex `app-server` auth probe timeout (default 20 s).
fn app_server_probe_timeout() -> Duration {
    process::bounded_timeout_from_env(
        "PAMU_CODEX_APP_SERVER_PROBE_TIMEOUT_SECS",
        Duration::from_secs(20),
        Duration::from_secs(process::MAX_PROBE_TIMEOUT_SECS),
    )
}

/// Returns the bounded Codex `login status` probe timeout (default 15 s).
fn login_status_timeout() -> Duration {
    process::bounded_timeout_from_env(
        "PAMU_CODEX_LOGIN_STATUS_TIMEOUT_SECS",
        Duration::from_secs(15),
        Duration::from_secs(process::MAX_PROBE_TIMEOUT_SECS),
    )
}

/// Probes Codex CLI launchability, version, and account authentication state separately
/// under the instance's resolved `CODEX_HOME` (including optional `shadowHomePath`) and custom env.
pub(crate) async fn run_probe(launch: ResolvedProviderLaunch) -> ProviderStatus {
    let spec_for_home = launch.spec.clone();
    let resolved_home =
        tokio::task::spawn_blocking(move || home::prepare_codex_home(&spec_for_home))
            .await
            .unwrap_or_else(|_| home::prepare_codex_home(&launch.spec));
    let cli = async {
        let path = locate_for_launch(&launch)?;
        let instance_path = launch
            .runtime
            .env_value_non_empty("PATH")
            .map(std::ffi::OsStr::new);
        let mut command = process::cli_probe_command_with_path(&path, instance_path)?;
        home::apply_codex_env(&mut command, &launch, &resolved_home);
        let version = process::read_version(command, "Codex").await?;
        Ok::<_, CliProbeError>((path, version))
    }
    .await;

    let diagnostics =
        (!resolved_home.warnings.is_empty()).then_some(resolved_home.warnings.clone());
    match cli {
        Ok((executable_path, version)) => {
            let auth = probe_auth(&executable_path, &launch, &resolved_home).await;
            ProviderStatus::Available {
                version,
                executable_path: Some(executable_path),
                auth,
                diagnostics,
                capabilities: None,
                auth_methods: None,
            }
        }
        Err(error) => ProviderStatus::Unavailable {
            kind: error.kind,
            reason: error.message,
            diagnostics,
        },
    }
}

/// Probes Codex authentication state directly against the configured OpenAI-compatible API endpoint
/// in API Key mode, or via `app-server` / `codex login status` in official ChatGPT login mode.
async fn probe_auth(
    executable_path: &Path,
    launch: &ResolvedProviderLaunch,
    resolved_home: &ResolvedCodexHome,
) -> ProviderAuthStatus {
    if let Some(endpoint_result) =
        pamu_adapter_support::auth::resolve_codex_api_endpoint(&launch.runtime.environment)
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

    let app_status = probe_auth_via_app_server(executable_path, launch, resolved_home).await;
    if let Some(status) = app_status
        && !matches!(status, ProviderAuthStatus::Unknown { .. })
    {
        return status;
    }
    let cli_status = probe_auth_via_login_status(executable_path, launch, resolved_home).await;
    if !matches!(cli_status, ProviderAuthStatus::Unknown { .. }) {
        return cli_status;
    }
    if pamu_adapter_support::auth::detect_named_env_var(
        &launch.runtime.environment,
        &["OPENAI_API_KEY"],
    )
    .is_some()
    {
        return ProviderAuthStatus::Authenticated {
            label: Some("OpenAI API Key".into()),
            account: None,
        };
    }
    cli_status
}

/// Queries `account/read` over a short-lived `codex app-server` stdio connection.
async fn probe_auth_via_app_server(
    executable_path: &Path,
    launch: &ResolvedProviderLaunch,
    resolved_home: &ResolvedCodexHome,
) -> Option<ProviderAuthStatus> {
    let budget = app_server_probe_timeout();
    let payload = CodexRpcClient::run(
        launch,
        Some(executable_path),
        Some(resolved_home),
        None,
        budget,
        async |peer| peer.call_within("account/read", json!({}), budget).await,
    )
    .await
    .ok()?;
    Some(parse_account_read_response(&payload))
}

/// Queries `account/rateLimits/read` over a short-lived `codex app-server` stdio connection
/// strictly on explicit user refresh (zero tokens, zero background polling).
pub(crate) async fn refresh_quota_windows(
    launch: ResolvedProviderLaunch,
) -> Option<Vec<QuotaWindowSlot>> {
    if pamu_adapter_support::auth::resolve_codex_api_endpoint(&launch.runtime.environment).is_some()
    {
        return None;
    }
    let budget = app_server_probe_timeout();
    let payload = CodexRpcClient::run(&launch, None, None, None, budget, async |peer| {
        peer.call_within("account/rateLimits/read", json!({}), budget)
            .await
    })
    .await
    .ok()?;
    let windows = crate::events::parse_codex_rate_limits(&payload);
    (!windows.is_empty()).then_some(windows)
}

/// Runs `codex login status` as a secret-free fallback for older CLIs without `account/read`.
async fn probe_auth_via_login_status(
    executable_path: &Path,
    launch: &ResolvedProviderLaunch,
    resolved_home: &ResolvedCodexHome,
) -> ProviderAuthStatus {
    let instance_path = launch
        .runtime
        .env_value_non_empty("PATH")
        .map(std::ffi::OsStr::new);
    let Ok(mut command) = process::cli_probe_command_with_path(executable_path, instance_path)
    else {
        return ProviderAuthStatus::Unknown { detail: None };
    };
    command.args(["login", "status"]);
    home::apply_codex_env(&mut command, launch, resolved_home);
    let Ok((stdout_bytes, stderr_bytes, status)) = process::read_bounded_output_within(
        command,
        "Codex CLI",
        login_status_timeout(),
        LOGIN_STATUS_MAX_BYTES,
        true,
    )
    .await
    else {
        return ProviderAuthStatus::Unknown { detail: None };
    };
    let stdout = String::from_utf8_lossy(&stdout_bytes);
    let stderr = String::from_utf8_lossy(&stderr_bytes);
    parse_login_status_output(status.success(), &stdout, &stderr)
}

/// Maps a Codex `account/read` JSON payload into an independent authentication status.
pub(crate) fn parse_account_read_response(result: &Value) -> ProviderAuthStatus {
    if let Some(account) = result.get("account").filter(|value| value.is_object()) {
        return match account["type"].as_str().map(str::trim) {
            Some("chatgpt") => ProviderAuthStatus::Authenticated {
                label: Some(format_chatgpt_plan(account["planType"].as_str())),
                account: process::non_empty_trimmed(account["email"].as_str()),
            },
            Some("apiKey") => ProviderAuthStatus::Authenticated {
                label: Some("OpenAI API Key".into()),
                account: None,
            },
            Some("amazonBedrock") => ProviderAuthStatus::Authenticated {
                label: Some("AWS Bedrock".into()),
                account: None,
            },
            Some("gcp") => ProviderAuthStatus::Authenticated {
                label: Some("Google Cloud".into()),
                account: None,
            },
            Some(other) if !other.is_empty() => ProviderAuthStatus::Authenticated {
                label: Some(other.into()),
                account: None,
            },
            _ => ProviderAuthStatus::Unknown { detail: None },
        };
    }

    match result.get("requiresOpenaiAuth").and_then(Value::as_bool) {
        Some(true) => ProviderAuthStatus::Unauthenticated { detail: None },
        Some(false) => ProviderAuthStatus::NotRequired {
            label: Some("Custom Provider".into()),
        },
        None => ProviderAuthStatus::Unknown { detail: None },
    }
}

/// Classifies `codex login status` output without exposing raw command text or secrets.
pub(crate) fn parse_login_status_output(
    success: bool,
    stdout: &str,
    stderr: &str,
) -> ProviderAuthStatus {
    let combined = format!("{stdout}\n{stderr}").to_ascii_lowercase();
    if combined.contains("not logged in") {
        return ProviderAuthStatus::Unauthenticated { detail: None };
    }
    if success && combined.contains("logged in") {
        let label = if combined.contains("api key") {
            Some("OpenAI API Key".into())
        } else if combined.contains("chatgpt") {
            Some("ChatGPT".into())
        } else {
            None
        };
        return ProviderAuthStatus::Authenticated {
            label,
            account: None,
        };
    }
    ProviderAuthStatus::Unknown { detail: None }
}

/// Formats a Codex ChatGPT subscription plan code into a concise human-readable label.
fn format_chatgpt_plan(plan: Option<&str>) -> String {
    match plan.map(str::trim) {
        Some("free") => "ChatGPT Free".into(),
        Some("go") => "ChatGPT Go".into(),
        Some("plus") => "ChatGPT Plus".into(),
        Some("pro") | Some("prolite") | Some("promax") => "ChatGPT Pro".into(),
        Some("team")
        | Some("business")
        | Some("self_serve_business_prolite")
        | Some("self_serve_business_usage_based") => "ChatGPT Business".into(),
        Some("enterprise")
        | Some("ent26")
        | Some("enterprise_cbp_automation")
        | Some("enterprise_cbp_usage_based") => "ChatGPT Enterprise".into(),
        Some("edu") | Some("edu_plus") | Some("edu_pro") => "ChatGPT Edu".into(),
        _ => "ChatGPT".into(),
    }
}
