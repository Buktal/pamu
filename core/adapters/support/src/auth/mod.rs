//! Shared local credential inspection helpers for CLI adapters (OpenCode, Pi):
//! detects configured instance API keys, parses bounded local `auth.json` provider stores,
//! and inspects ambient provider API key environment variables without spawning daemons.

pub mod endpoint;

pub use endpoint::{
    API_ENDPOINT_ENV_PAIRS, ApiEndpointError, ApiProtocol, ConfiguredApiEndpoint,
    GeminiApiEndpoint, build_gemini_models_url, build_models_candidate_urls,
    build_models_endpoint_url, is_loopback_ollama_endpoint, probe_api_endpoint_auth,
    probe_api_endpoint_connection, probe_api_endpoint_models,
    probe_api_endpoint_models_with_custom, probe_api_endpoints_auth, probe_api_endpoints_models,
    probe_gemini_api_connection, probe_gemini_api_models, resolve_claude_api_endpoint,
    resolve_codex_api_endpoint, resolve_gemini_api_endpoint, resolve_multi_provider_api_endpoints,
    validate_api_base_url,
};

use std::path::{Path, PathBuf};

use pamu_provider_api::ProviderAuthStatus;
use serde_json::Value;

/// Maximum byte budget read from a local CLI `auth.json` credential file during probing (256 KiB).
const MAX_AUTH_JSON_BYTES: u64 = 256 * 1024;

/// Common LLM provider API key environment variable names checked when probing CLI auth readiness.
pub const STANDARD_API_KEY_ENV_NAMES: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "OPENROUTER_API_KEY",
    "DEEPSEEK_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "OPENCODE_API_KEY",
    "XAI_API_KEY",
    "GROQ_API_KEY",
    "MISTRAL_API_KEY",
    "TOGETHER_API_KEY",
    "ZHIPU_API_KEY",
    "MOONSHOT_API_KEY",
    "MINIMAX_API_KEY",
    "DASHSCOPE_API_KEY",
];

/// Returns the first non-empty API key variable name configured in an instance's environment list.
pub fn detect_configured_api_key_env(environment: &[(String, String)]) -> Option<String> {
    for (key, value) in environment {
        let name = key.trim();
        if value.trim().is_empty() || name.is_empty() {
            continue;
        }
        let upper = name.to_ascii_uppercase();
        if STANDARD_API_KEY_ENV_NAMES.contains(&upper.as_str()) || upper.ends_with("_API_KEY") {
            return Some(name.to_string());
        }
    }
    None
}

/// Returns the first matching non-empty environment variable name from `candidates` (case-insensitive).
pub fn detect_named_env_var(
    environment: &[(String, String)],
    candidates: &[&'static str],
) -> Option<&'static str> {
    candidates.iter().copied().find(|candidate| {
        environment.iter().any(|(key, value)| {
            key.trim().eq_ignore_ascii_case(candidate) && !value.trim().is_empty()
        })
    })
}

/// Returns the first non-empty standard provider API key present in the ambient process environment.
pub fn detect_ambient_api_key_env() -> Option<&'static str> {
    STANDARD_API_KEY_ENV_NAMES.iter().copied().find(|name| {
        std::env::var_os(name).is_some_and(|val| !val.to_string_lossy().trim().is_empty())
    })
}

/// Reports whether an `auth.json` provider entry holds at least one non-empty credential value.
fn has_non_empty_json_value(value: &Value) -> bool {
    match value {
        Value::String(text) => !text.trim().is_empty(),
        Value::Number(_) | Value::Bool(true) => true,
        Value::Bool(false) | Value::Null => false,
        Value::Array(items) => items.iter().any(has_non_empty_json_value),
        Value::Object(map) => map
            .iter()
            .any(|(key, val)| !key.starts_with('$') && has_non_empty_json_value(val)),
    }
}

/// Reads configured provider IDs from a bounded JSON object file (such as `auth.json`).
/// Returns `None` if the file cannot be read or is not a JSON object, or `Some(providers)` when parsed.
pub fn read_auth_json_providers(path: &Path) -> Option<Vec<String>> {
    let bytes =
        pamu_platform::fs_atomic::read_bounded_regular_file(path, MAX_AUTH_JSON_BYTES).ok()?;
    let raw = String::from_utf8(bytes).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    let object = parsed.as_object()?;
    let mut providers: Vec<String> = object
        .iter()
        .filter_map(|(provider, entry)| {
            let id = provider.trim();
            // Skip JSON schema/metadata keys such as `$schema` so empty config files never read as logged in.
            if id.is_empty() || id.starts_with('$') {
                return None;
            }
            has_non_empty_json_value(entry).then(|| id.to_string())
        })
        .collect();
    providers.sort();
    Some(providers)
}

/// Resolves local CLI authentication status from instance env, local `auth.json` files, and optional ambient env.
pub fn inspect_local_api_or_auth_json(
    instance_env: &[(String, String)],
    auth_json_paths: &[PathBuf],
    check_ambient_env: bool,
) -> ProviderAuthStatus {
    if let Some(env_name) = detect_configured_api_key_env(instance_env) {
        return ProviderAuthStatus::Authenticated {
            label: Some(format!("API Key ({env_name})")),
            account: None,
        };
    }

    for path in auth_json_paths {
        if let Some(providers) = read_auth_json_providers(path)
            && !providers.is_empty()
        {
            return ProviderAuthStatus::Authenticated {
                label: Some(format_provider_list(&providers)),
                account: None,
            };
        }
    }

    if check_ambient_env && let Some(env_name) = detect_ambient_api_key_env() {
        return ProviderAuthStatus::Authenticated {
            label: Some(format!("API Key ({env_name})")),
            account: None,
        };
    }

    ProviderAuthStatus::Unauthenticated { detail: None }
}

/// Formats up to 3 provider labels cleanly for `ProviderAuthStatus::Authenticated.label`.
pub fn format_provider_list(providers: &[String]) -> String {
    if providers.len() <= 3 {
        providers.join(", ")
    } else {
        format!("{} +{}", providers[..3].join(", "), providers.len() - 3)
    }
}
