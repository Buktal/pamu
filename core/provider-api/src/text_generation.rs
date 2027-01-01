//! Stateless auxiliary text generation request/response contracts and explicit bounds.
//! Used by provider adapters for read-only, non-persisted generation (e.g. commit messages, PR drafts).

use std::time::Duration;

/// Default timeout for a single stateless auxiliary text generation call (2 minutes).
pub const TEXT_GENERATION_TIMEOUT_MS: u64 = 120_000;

/// Maximum UTF-8 byte budget for combined system and user prompt input.
pub const TEXT_GENERATION_MAX_PROMPT_BYTES: usize = 64 * 1024;

/// Maximum UTF-8 byte budget retained from a provider's generated text output.
pub const TEXT_GENERATION_MAX_OUTPUT_BYTES: usize = 32 * 1024;

/// Stateless, zero-tool text generation request executed by a [`crate::ProviderAdapter`].
#[derive(Clone, Debug)]
pub struct TextGenerationRequest {
    pub system_prompt: String,
    pub user_prompt: String,
    pub model_id: Option<String>,
    pub reasoning_effort: Option<String>,
    /// Optional serialized JSON Schema string enforced by providers with native schema support.
    pub json_schema: Option<String>,
    pub timeout: Duration,
}

/// Raw text output returned by a stateless [`crate::ProviderAdapter::generate_text`] call.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TextGenerationResult {
    pub text: String,
}
