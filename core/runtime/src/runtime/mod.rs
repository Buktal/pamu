//! Top-level `AgentRuntime` assembly, configuration options, and submodule re-exports.

mod activity;
mod builder;
mod catalog;
pub(crate) mod command_rules;
mod commands;
mod compaction;
mod connection;
mod dispatch;
mod followups;
mod hooks;
mod lifecycle;
mod resolver;
mod services;
mod session_ops;
pub(crate) mod state;
mod work_status;

#[cfg(test)]
mod tests;

use std::{sync::Arc, time::Duration};

use tokio::sync::broadcast;

use crate::{
    model::{ThreadEvent, ThreadSnapshot},
    storage::{HistoryPagePolicy, SearchPolicy},
    turn::live::StreamingConfig,
    usage::UsagePolicy,
};

pub use self::builder::RuntimeBuilder;
pub use self::catalog::{CatalogCachePolicy, MAX_CATALOG_PROVIDER_BUCKETS};
pub use self::command_rules::{NoopWorkspaceCommandRulesProvider, WorkspaceCommandRulesProvider};
pub use self::commands::ThreadProvenance;
pub(crate) use self::commands::{
    PrepareScheduledThreadRequest, PreparedScheduledThread, ScheduledThreadPrepMode,
};
pub use self::compaction::{CompactionPolicy, MAX_POST_COMPACTION_TURNS_PER_THREAD};
pub use self::connection::INTERRUPT_DEADLINE;
pub(crate) use self::hooks::{CheckpointHookFuture, CheckpointLifecycleHook, PostTurnAfterGuard};
pub use self::resolver::DefaultProviderInstanceResolver;
pub(crate) use self::resolver::RuntimeInstanceResolver;
pub use self::services::{RuntimeServices, RuntimeServicesOptions};
pub(crate) use self::session_ops::ForkWorktreeDestination;
pub use self::session_ops::{ForkPolicy, ImportPolicy, rewind_thread_with_services};
use self::state::RuntimeInner;

/// Per-thread broadcast buffer upper bound for live subscribers.
/// Slow subscribers that lag beyond this limit must re-fetch a sequenced snapshot.
pub const SUBSCRIPTION_BUFFER_CAPACITY: usize = 512;

/// Maximum graceful wait for active provider sessions to settle during runtime shutdown.
pub const RUNTIME_SHUTDOWN_DEADLINE: Duration = Duration::from_secs(9);

/// Reports whether runtime shutdown completed gracefully or required forced turn settlement.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ShutdownOutcome {
    pub graceful: bool,
    pub forced_turns: usize,
}

/// Configurable conversation-core policies injected when opening `AgentRuntime`.
/// Production hosts use `Default`; tests configure tighter limits
/// through the same public seam without touching internal state.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RuntimeOptions {
    pub streaming: StreamingConfig,
    pub history_page: HistoryPagePolicy,
    pub search: SearchPolicy,
    pub catalog: CatalogCachePolicy,
    pub compaction: CompactionPolicy,
    pub fork: ForkPolicy,
    pub import: ImportPolicy,
    pub usage: UsagePolicy,
}

/// Primary host-independent runtime handle shared across Tauri IPC and integration tests.
#[derive(Clone)]
pub struct AgentRuntime {
    pub(in crate::runtime) inner: Arc<RuntimeInner>,
}

impl AgentRuntime {
    /// Late-binds the host `InternalMcpBridge` once after host MCP services are constructed
    /// (typically via a weak-backed handle to avoid `Arc` cycles with `McpCore`).
    pub fn attach_internal_mcp_bridge(
        &self,
        bridge: Arc<dyn crate::mcp::InternalMcpBridge>,
    ) -> bool {
        self.inner.internal_mcp_bridge.set(bridge).is_ok()
    }
}

/// Sequenced latest-page snapshot paired with a live broadcast receiver for subsequent thread events.
pub struct ThreadSubscription {
    pub snapshot: ThreadSnapshot,
    pub events: broadcast::Receiver<ThreadEvent>,
}
