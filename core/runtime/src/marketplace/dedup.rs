//! Explicit deduplication mapping between Pamu's 5 first-class built-in native drivers
//! and bridge entries published in the official ACP Registry.

use crate::host_contracts::BuiltinDriver;

/// Explicit mapping from official ACP Registry agent identifiers that duplicate Pamu's
/// 5 built-in native integrations to their corresponding `BuiltinDriver`.
const BUILTIN_DEDUP_REGISTRY_IDS: &[(&str, BuiltinDriver)] = &[
    ("claude", BuiltinDriver::Claude),
    ("claude-acp", BuiltinDriver::Claude),
    ("claude-code", BuiltinDriver::Claude),
    ("claude-code-acp", BuiltinDriver::Claude),
    ("codex", BuiltinDriver::Codex),
    ("codex-acp", BuiltinDriver::Codex),
    ("antigravity", BuiltinDriver::Antigravity),
    ("antigravity-acp", BuiltinDriver::Antigravity),
    ("agy", BuiltinDriver::Antigravity),
    ("agy-acp", BuiltinDriver::Antigravity),
    ("opencode", BuiltinDriver::OpenCode),
    ("opencode-v2", BuiltinDriver::OpenCode),
    ("opencode-acp", BuiltinDriver::OpenCode),
    ("pi", BuiltinDriver::Pi),
    ("pi-acp", BuiltinDriver::Pi),
    ("pi-coding-agent", BuiltinDriver::Pi),
];

/// Returns the first-class `BuiltinDriver` superseded by Pamu when `registry_id` is a duplicate bridge.
pub fn builtin_driver_for_registry_id(registry_id: &str) -> Option<BuiltinDriver> {
    let normalized = registry_id.trim().to_ascii_lowercase();
    BUILTIN_DEDUP_REGISTRY_IDS
        .iter()
        .find(|&&(id, _)| id == normalized)
        .map(|&(_, driver)| driver)
}

/// Returns `true` when `registry_id` should be hidden from the Agent Marketplace because Pamu
/// ships a first-class native integration for the same agent.
pub fn is_builtin_deduped_registry_id(registry_id: &str) -> bool {
    builtin_driver_for_registry_id(registry_id).is_some()
}
