//! Authenticated HTTP endpoint validation, lightweight connection probing, and model discovery
//! for provider instances configured in API Key mode.
//! Organizes security guards (`security`), endpoint resolution (`resolve`), payload normalization
//! (`payload`), HTTP probing (`probe`), native loopback Ollama discovery (`ollama`), and Google
//! Gemini `/v1beta/models` discovery (`gemini`) into focused vertical submodules.

mod gemini;
mod ollama;
mod payload;
mod probe;
mod resolve;
mod security;

#[cfg(test)]
mod tests;

pub use gemini::{
    GeminiApiEndpoint, build_gemini_models_url, probe_gemini_api_connection,
    probe_gemini_api_models, resolve_gemini_api_endpoint,
};
pub use probe::{
    probe_api_endpoint_auth, probe_api_endpoint_connection, probe_api_endpoint_models,
    probe_api_endpoint_models_with_custom, probe_api_endpoints_auth, probe_api_endpoints_models,
};
pub use resolve::{
    API_ENDPOINT_ENV_PAIRS, ApiEndpointError, ApiProtocol, ConfiguredApiEndpoint,
    build_models_candidate_urls, build_models_endpoint_url, is_loopback_ollama_endpoint,
    resolve_claude_api_endpoint, resolve_codex_api_endpoint, resolve_multi_provider_api_endpoints,
};
pub use security::validate_api_base_url;
