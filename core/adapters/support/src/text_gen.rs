//! Shared UTF-8 truncation and prompt-combination helpers for stateless `ProviderAdapter::generate_text`
//! implementations across provider adapters.

/// Truncates `text` to at most `max_bytes` UTF-8 bytes without splitting multi-byte codepoints.
pub fn truncate_utf8_bytes(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    text[..text.floor_char_boundary(max_bytes)].to_string()
}

/// Joins an optional system prompt and user prompt into one plain prompt body for CLI transports
/// that accept a single prompt argument or stdin payload.
pub fn combine_text_gen_prompt(system_prompt: &str, user_prompt: &str) -> String {
    let trimmed_system = system_prompt.trim();
    if trimmed_system.is_empty() {
        user_prompt.to_string()
    } else {
        format!("{trimmed_system}\n\n{user_prompt}")
    }
}
