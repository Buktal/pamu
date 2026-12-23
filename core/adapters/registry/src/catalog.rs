//! Built-in adapter catalog converged per ADR 0002: five first-class built-in providers
//! (`claude`, `codex`, `antigravity`, `opencode`, `pi`) plus one generic ACP (`acp`) provider.

use std::{path::PathBuf, sync::Arc};

use pamu_adapter_acp::AcpAdapter;
use pamu_adapter_antigravity as antigravity_adapter;
use pamu_adapter_claude::ClaudeAdapter;
use pamu_adapter_codex::CodexAdapter;
use pamu_adapter_opencode::OpenCodeAdapter;
use pamu_adapter_pi::PiAdapter;
use pamu_provider_api::ProviderAdapter;

/// Canonical provider IDs for the five first-class built-in providers that ship with default instances.
pub const BUILTIN_PROVIDERS: &[&str] = &["claude", "codex", "antigravity", "opencode", "pi"];

/// Canonical provider IDs exposed by the converged runtime catalog (5 built-ins + 1 generic ACP).
pub const ALL_PROVIDERS: &[&str] = &["claude", "codex", "antigravity", "opencode", "pi", "acp"];

/// Assembles all six converged provider adapters; `claude_bridge` is the bundled SDK bridge resource path.
pub fn builtin_adapters(claude_bridge: PathBuf) -> Vec<Arc<dyn ProviderAdapter>> {
    vec![
        Arc::new(ClaudeAdapter::new(claude_bridge)),
        Arc::new(CodexAdapter),
        Arc::new(antigravity_adapter::adapter()),
        Arc::new(OpenCodeAdapter::default()),
        Arc::new(PiAdapter),
        Arc::new(AcpAdapter::generic()),
    ]
}
