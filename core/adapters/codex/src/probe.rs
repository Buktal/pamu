//! Probes Codex CLI availability, version, and independent account authentication status.
//! Prefers `codex app-server` `account/read` and falls back to `codex login status` with bounded timeouts.

use std::{path::Path, time::Duration};

use serde_json::{Value, json};
use tokio::time::timeout;

use pamu_adapter_support::{failure::CliProbeError, stdio::JsonProcess};
use pamu_platform::process;
use pamu_provider_api::{ProviderAuthStatus, ProviderStatus, ResolvedProviderLaunch};

use crate::{
    Peer,
    home::{self, ResolvedCodexHome},
    locate,
};

const APP_SERVER_PROBE_TIMEOUT: Duration = Duration::from_secs(6);
const LOGIN_STATUS_TIMEOUT: Duration = Duration::from_secs(5);
const LOGIN_STATUS_MAX_BYTES: u64 = 64 * 1024;

/// Probes Codex CLI launchability, version, and account authentication state separately
/// under the instance's resolved `CODEX_HOME` (including optional `shadowHomePath`) and custom env.
pub(crate) async fn run_probe(launch: ResolvedProviderLaunch) -> ProviderStatus {
    let resolved_home = home::prepare_codex_home(&launch.spec);
    let cli = async {
        let path = locate(&launch.spec)?;
        let mut command = process::cli_command(&path)?;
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

/// Probes Codex authentication state using `app-server` first, then `codex login status`.
async fn probe_auth(
    executable_path: &Path,
    launch: &ResolvedProviderLaunch,
    resolved_home: &ResolvedCodexHome,
) -> ProviderAuthStatus {
    if let Some(status) = probe_auth_via_app_server(executable_path, launch, resolved_home).await {
        return status;
    }
    probe_auth_via_login_status(executable_path, launch, resolved_home).await
}

/// Queries `account/read` over a short-lived `codex app-server` stdio connection.
async fn probe_auth_via_app_server(
    executable_path: &Path,
    launch: &ResolvedProviderLaunch,
    resolved_home: &ResolvedCodexHome,
) -> Option<ProviderAuthStatus> {
    let mut command = process::cli_command(executable_path).ok()?;
    command.args(&resolved_home.extra_args).arg("app-server");
    home::apply_codex_env(&mut command, launch, resolved_home);
    let process = JsonProcess::spawn(command).ok()?;
    let mut peer = Peer::new(process);

    let result = timeout(APP_SERVER_PROBE_TIMEOUT, async {
        peer.call_within(
            "initialize",
            json!({
                "clientInfo": {
                    "name": "pamu",
                    "title": "Pamu",
                    "version": env!("CARGO_PKG_VERSION"),
                },
                "capabilities": { "experimentalApi": true },
            }),
            APP_SERVER_PROBE_TIMEOUT,
        )
        .await?;
        peer.send_frame(&json!({ "method": "initialized" })).await?;
        peer.call_within("account/read", json!({}), APP_SERVER_PROBE_TIMEOUT)
            .await
    })
    .await;

    peer.close().await;

    match result {
        Ok(Ok(payload)) => Some(parse_account_read_response(&payload)),
        _ => None,
    }
}

/// Runs `codex login status` as a secret-free fallback for older CLIs without `account/read`.
async fn probe_auth_via_login_status(
    executable_path: &Path,
    launch: &ResolvedProviderLaunch,
    resolved_home: &ResolvedCodexHome,
) -> ProviderAuthStatus {
    let Ok(mut command) = process::cli_command(executable_path) else {
        return ProviderAuthStatus::Unknown { detail: None };
    };
    command.args(["login", "status"]);
    home::apply_codex_env(&mut command, launch, resolved_home);
    let Ok((stdout_bytes, stderr_bytes, status)) = process::read_bounded_output_within(
        command,
        "Codex CLI",
        LOGIN_STATUS_TIMEOUT,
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
        Some(false) | None => ProviderAuthStatus::Unknown { detail: None },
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
