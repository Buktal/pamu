//! Explicit deduplication mapping between Pamu's 5 first-class built-in native providers
//! and bridge entries published in the official ACP Registry.

use crate::host_contracts::BuiltinProvider;

/// Explicit mapping from official ACP Registry agent identifiers that duplicate Pamu's
/// 5 built-in native integrations to their corresponding `BuiltinProvider`.
const BUILTIN_DEDUP_REGISTRY_IDS: &[(&str, BuiltinProvider)] = &[
    ("claude", BuiltinProvider::Claude),
    ("claude-acp", BuiltinProvider::Claude),
    ("claude-code", BuiltinProvider::Claude),
    ("claude-code-acp", BuiltinProvider::Claude),
    ("codex", BuiltinProvider::Codex),
    ("codex-acp", BuiltinProvider::Codex),
    ("antigravity", BuiltinProvider::Antigravity),
    ("antigravity-acp", BuiltinProvider::Antigravity),
    ("agy", BuiltinProvider::Antigravity),
    ("agy-acp", BuiltinProvider::Antigravity),
    ("opencode", BuiltinProvider::OpenCode),
    ("opencode-v2", BuiltinProvider::OpenCode),
    ("opencode-acp", BuiltinProvider::OpenCode),
    ("pi", BuiltinProvider::Pi),
    ("pi-acp", BuiltinProvider::Pi),
    ("pi-coding-agent", BuiltinProvider::Pi),
];

/// Returns the first-class `BuiltinProvider` superseded by Pamu when `registry_id` is a duplicate bridge.
pub fn builtin_provider_for_registry_id(registry_id: &str) -> Option<BuiltinProvider> {
    let normalized = registry_id.trim().to_ascii_lowercase();
    BUILTIN_DEDUP_REGISTRY_IDS
        .iter()
        .find(|&&(id, _)| id == normalized)
        .map(|&(_, provider)| provider)
}

/// Returns `true` when `registry_id` should be hidden from the Agent Marketplace because Pamu
/// ships a first-class native integration for the same agent.
pub fn is_builtin_deduped_registry_id(registry_id: &str) -> bool {
    builtin_provider_for_registry_id(registry_id).is_some()
}
