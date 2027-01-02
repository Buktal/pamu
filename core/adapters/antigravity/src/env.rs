//! Narrowed host environment scrubbing and per-instance auth/isolation environment construction
//! for Google Antigravity (`agy`) subprocesses. Preserves unrelated host GCP credentials/project
//! variables and live session `TEMP`/`TMP` directories, injecting synthetic `SSH_CONNECTION`
//! strictly for personal OAuth when no existing `SSH_CONNECTION` is present.

use std::path::Path;

use pamu_provider_api::{AntigravityAuthMethod, ProviderConfig, ResolvedProviderLaunch};

/// Antigravity-specific auth, isolation, and Electron host variables scrubbed before spawning `agy`.
/// Unrelated GCP CLI/SDK variables (`GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_PROJECT`,
/// `GOOGLE_CLOUD_LOCATION`, `GOOGLE_CLOUD_QUOTA_PROJECT`, `GCLOUD_PROJECT`, `CLOUDSDK_CORE_PROJECT`)
/// are intentionally preserved so user tools executed inside sessions continue working.
pub(crate) const SCRUBBED_ANTIGRAVITY_ENV_VARS: &[&str] = &[
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_GENAI_USE_VERTEXAI",
    "AGY_ACP_CCPA_PROJECT",
    "AGY_ACP_ENABLE_OAUTH",
    "GEMINI_HOME",
    "AGY_ACP_FORCE_FILE_STORAGE",
    "AGY_CLI_DISABLE_AUTO_UPDATE",
    "BROWSER",
    "PYTHONUNBUFFERED",
    "ELECTRON_RUN_AS_NODE",
    "CHROME_CRASHPAD_PIPE_NAME",
];

/// Synthetic `SSH_CONNECTION` marker instructing `agy 1.5+` to store OAuth tokens inside the
/// per-instance `--gemini-dir` file store instead of the shared OS keyring.
pub(crate) const SSH_CONNECTION_FILE_STORAGE_MARKER: &str = "127.0.0.1 0 127.0.0.1 0";

/// Builds `(env_remove, env_set)` for spawning an Antigravity subprocess.
/// Pass `temp_dir = None` for live ACP sessions so user toolchains keep the host `TEMP`/`TMP`/`TMPDIR`;
/// pass `Some(dir)` only for short-lived CLI probes/logins that unpack temporary archives.
pub fn build_antigravity_env(
    launch: &ResolvedProviderLaunch,
    profile_dir: &Path,
    temp_dir: Option<&Path>,
) -> (Vec<String>, Vec<(String, String)>) {
    let host_ssh = std::env::var("SSH_CONNECTION").ok();
    build_antigravity_env_with_host(launch, profile_dir, temp_dir, host_ssh.as_deref())
}

/// Deterministic, host-env-injectable variant of `build_antigravity_env` used by unit tests.
pub(crate) fn build_antigravity_env_with_host(
    launch: &ResolvedProviderLaunch,
    profile_dir: &Path,
    temp_dir: Option<&Path>,
    host_ssh_connection: Option<&str>,
) -> (Vec<String>, Vec<(String, String)>) {
    let env_remove: Vec<String> = SCRUBBED_ANTIGRAVITY_ENV_VARS
        .iter()
        .map(|key| (*key).to_string())
        .collect();

    let mut env_set: Vec<(String, String)> = Vec::new();

    // 1. User-configured custom instance environment entries (e.g. proxy vars or test markers).
    for (key, value) in &launch.runtime.environment {
        env_set.push((key.clone(), value.clone()));
    }

    // 2. Mandatory per-instance isolation and optional short probe-temp redirection.
    let profile_str = profile_dir.to_string_lossy().into_owned();
    env_set.push(("GEMINI_HOME".into(), profile_str));
    env_set.push(("AGY_ACP_FORCE_FILE_STORAGE".into(), "1".into()));
    env_set.push(("AGY_CLI_DISABLE_AUTO_UPDATE".into(), "true".into()));
    env_set.push(("PYTHONUNBUFFERED".into(), "1".into()));
    if let Some(dir) = temp_dir {
        let temp_str = dir.to_string_lossy().into_owned();
        env_set.push(("TEMP".into(), temp_str.clone()));
        env_set.push(("TMP".into(), temp_str.clone()));
        env_set.push(("TMPDIR".into(), temp_str));
    }

    // 3. Auth-method specific environment bindings.
    let (auth_method, gcp_project, gcp_location) = match &launch.spec.provider_config {
        Some(ProviderConfig::Antigravity(cfg)) => (
            cfg.auth_method,
            cfg.gcp_project
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
            cfg.gcp_location
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
        ),
        _ => (AntigravityAuthMethod::OauthPersonal, None, None),
    };
    let api_key = launch
        .runtime
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    match auth_method {
        AntigravityAuthMethod::OauthPersonal => {
            env_set.push(("AGY_ACP_ENABLE_OAUTH".into(), "1".into()));
            let has_existing_ssh = launch
                .runtime
                .env_value_non_empty("SSH_CONNECTION")
                .is_some()
                || host_ssh_connection
                    .map(str::trim)
                    .is_some_and(|val| !val.is_empty());
            if !has_existing_ssh {
                env_set.push((
                    "SSH_CONNECTION".into(),
                    SSH_CONNECTION_FILE_STORAGE_MARKER.into(),
                ));
            }
        }
        AntigravityAuthMethod::OauthBusiness => {
            env_set.push(("AGY_ACP_ENABLE_OAUTH".into(), "1".into()));
            if let Some(project) = gcp_project {
                env_set.push(("GOOGLE_CLOUD_PROJECT".into(), project.to_string()));
                env_set.push(("AGY_ACP_CCPA_PROJECT".into(), project.to_string()));
            }
            if let Some(location) = gcp_location {
                env_set.push(("GOOGLE_CLOUD_LOCATION".into(), location.to_string()));
            }
        }
        AntigravityAuthMethod::GeminiApiKey => {
            if let Some(key) = api_key {
                env_set.push(("GEMINI_API_KEY".into(), key.to_string()));
            }
        }
        AntigravityAuthMethod::AgentPlatform => {
            if let Some(key) = api_key {
                env_set.push(("GOOGLE_API_KEY".into(), key.to_string()));
            }
            if let Some(project) = gcp_project {
                env_set.push(("GOOGLE_CLOUD_PROJECT".into(), project.to_string()));
            }
            if let Some(location) = gcp_location {
                env_set.push(("GOOGLE_CLOUD_LOCATION".into(), location.to_string()));
            }
            if gcp_project.is_some() || gcp_location.is_some() {
                env_set.push(("GOOGLE_GENAI_USE_VERTEXAI".into(), "true".into()));
            }
        }
    }

    (env_remove, env_set)
}
