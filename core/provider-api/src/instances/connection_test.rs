//! Secret-safe request and response contracts for dry-run provider API connection testing.
//! Plaintext draft credentials are redacted in `Debug` output and never persisted to disk.

use std::fmt;

use serde::{Deserialize, Serialize};

use super::ProviderKind;

/// Time-to-first-byte threshold (milliseconds) above which a provider API connection test
/// is classified as slow rather than normal in UI latency badges.
pub const PROVIDER_CONNECTION_SLOW_LATENCY_MS: u64 = 6_000;

/// Wire authentication protocol used by a dry-run provider API connection probe.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ProviderConnectionAuthMode {
    AnthropicApiKey,
    AnthropicBearer,
    #[serde(rename = "openai_bearer")]
    OpenAiBearer,
    GeminiApiKey,
}

/// Credential source supplied for a dry-run provider API connection test without persisting secrets.
#[derive(Clone, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum DryRunApiCredential {
    /// Unsaved plaintext API key entered in the form draft (memory-only, never persisted or logged).
    Inline { api_key: String },
    /// Opaque `sec_*` secret handle referencing an already-saved vault slot owned by `instance_id`.
    StoredSecret { secret_ref: String },
}

impl fmt::Debug for DryRunApiCredential {
    /// Formats credential metadata while strictly redacting unsaved plaintext API keys.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Inline { .. } => write!(f, "DryRunApiCredential::Inline([REDACTED])"),
            Self::StoredSecret { secret_ref } => f
                .debug_struct("DryRunApiCredential::StoredSecret")
                .field("secret_ref", secret_ref)
                .finish(),
        }
    }
}

/// Request payload for dry-run API endpoint connection testing without mutating settings or secrets.
#[derive(Clone, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TestProviderConnectionInput {
    pub provider_kind: ProviderKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance_id: Option<String>,
    pub auth_mode: ProviderConnectionAuthMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_env: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    pub credential: DryRunApiCredential,
}

impl fmt::Debug for TestProviderConnectionInput {
    /// Formats dry-run request metadata while strictly redacting inline API keys.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TestProviderConnectionInput")
            .field("provider_kind", &self.provider_kind)
            .field("instance_id", &self.instance_id)
            .field("auth_mode", &self.auth_mode)
            .field("api_key_env", &self.api_key_env)
            .field("base_url", &self.base_url)
            .field("credential", &self.credential)
            .finish()
    }
}

/// Classified connectivity outcome returned by a dry-run zero-token `/models` connection test.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ProviderConnectionTestStatus {
    Connected,
    ModelsEndpointUnsupported,
    Unauthorized,
    InvalidBaseUrl,
    MissingApiKey,
    Timeout,
    Unreachable,
    HttpError,
    UnexpectedResponse,
}

/// Secret-free structured outcome of a dry-run provider API connection test.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TestProviderConnectionResult {
    pub status: ProviderConnectionTestStatus,
    pub latency_ms: Option<u64>,
    pub http_status: Option<u16>,
    pub model_count: Option<u32>,
}

impl TestProviderConnectionResult {
    /// Builds a successful connection result carrying TTFB `latency_ms` and discovered model count.
    pub const fn connected(latency_ms: u64, http_status: u16, model_count: u32) -> Self {
        Self {
            status: ProviderConnectionTestStatus::Connected,
            latency_ms: Some(latency_ms),
            http_status: Some(http_status),
            model_count: Some(model_count),
        }
    }

    /// Builds a reachable-host result when all `/models` candidates returned HTTP 404 or 405.
    pub const fn models_unsupported(latency_ms: u64, http_status: u16) -> Self {
        Self {
            status: ProviderConnectionTestStatus::ModelsEndpointUnsupported,
            latency_ms: Some(latency_ms),
            http_status: Some(http_status),
            model_count: None,
        }
    }

    /// Builds an authentication rejection result for HTTP 401 or 403 responses.
    pub const fn unauthorized(latency_ms: u64, http_status: u16) -> Self {
        Self {
            status: ProviderConnectionTestStatus::Unauthorized,
            latency_ms: Some(latency_ms),
            http_status: Some(http_status),
            model_count: None,
        }
    }

    /// Builds an HTTP error result for unexpected non-2xx statuses other than 401/403/404/405.
    pub const fn http_error(latency_ms: u64, http_status: u16) -> Self {
        Self {
            status: ProviderConnectionTestStatus::HttpError,
            latency_ms: Some(latency_ms),
            http_status: Some(http_status),
            model_count: None,
        }
    }

    /// Builds an unexpected-response result when a 2xx response failed JSON validation or size bounds.
    pub const fn unexpected_response(latency_ms: u64, http_status: u16) -> Self {
        Self {
            status: ProviderConnectionTestStatus::UnexpectedResponse,
            latency_ms: Some(latency_ms),
            http_status: Some(http_status),
            model_count: None,
        }
    }

    /// Builds a transport or pre-flight validation result with no HTTP response metadata.
    pub const fn without_http(status: ProviderConnectionTestStatus) -> Self {
        Self {
            status,
            latency_ms: None,
            http_status: None,
            model_count: None,
        }
    }
}
