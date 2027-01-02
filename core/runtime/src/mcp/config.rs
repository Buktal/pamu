//! Policy provider seam, invocation scopes, timing configuration, capacity constants,
//! and canonical 4-tier `PermissionMode` ceiling clamping for Pamu's inbound MCP protocol core.

use std::{
    sync::{Arc, RwLock},
    time::Duration,
};

use pamu_provider_api::PermissionMode;
use uuid::Uuid;

use crate::{
    host_contracts::LocalMcpSettings,
    model::{MAX_MCP_CALLER_LABEL_CHARS, ThreadOrigin},
};

/// Hard upper bound on `wait_ms` accepted by `pamu_wait_tasks`, `pamu_ask`, and `pamu_delegate`
/// (150 s, safely below mainstream 180 s MCP client tool call timeouts).
pub const MCP_WAIT_MAX_MS: u64 = 150_000;

/// Default periodic `notifications/progress` heartbeat interval during blocking waits (15 s).
pub const MCP_PROGRESS_INTERVAL_MS: u64 = 15_000;

/// Maximum serialized UTF-8 byte budget for standard `pamu_task_control` inspect receipts (8 KiB).
pub const MCP_INSPECT_MAX_BYTES: usize = 8 * 1024;

/// Bounded LRU capacity for `pamu_delegate` `idempotency_key` deduplication entries.
pub const MCP_IDEMPOTENCY_LRU_CAPACITY: usize = 256;

/// Bounded LRU capacity for tracking ephemeral MCP managed worktrees pending auto-reclamation.
pub const MCP_EPHEMERAL_WORKTREE_TRACK_CAPACITY: usize = 512;

/// Bounded LRU capacity for per-thread monotonic transition cursors.
pub const MCP_CURSOR_TRACKER_CAPACITY: usize = 2048;

/// Maximum number of target task IDs accepted in a single `pamu_wait_tasks` call.
pub const MCP_WAIT_MAX_TASKS: usize = 32;

/// Maximum parent chain hops inspected when blocking internal self/ancestor thread manipulation.
pub const MCP_MAX_PARENT_DEPTH: usize = 64;

/// Default page size for paginated `pamu_task_control(action = "inspect")` responses.
pub const MCP_DEFAULT_INSPECT_PAGE_LIMIT: usize = 10;

/// Maximum page size for paginated `pamu_task_control(action = "inspect")` responses.
pub const MCP_MAX_INSPECT_PAGE_LIMIT: usize = 50;

/// Maximum character length permitted for a client-supplied `idempotency_key`.
pub(crate) const MCP_MAX_IDEMPOTENCY_KEY_CHARS: usize = 256;

/// Default wait duration for single-shot `pamu_ask` consultations when `wait_ms` is omitted.
pub(crate) const MCP_DEFAULT_ASK_WAIT_MS: u64 = 60_000;

/// Default wait duration for `pamu_wait_tasks` when `wait_ms` is omitted.
pub(crate) const MCP_DEFAULT_WAIT_TASKS_MS: u64 = 30_000;

/// Bounded wait for post-turn background cleanup (`pamu_ask` auto-archive and `pamu_delegate`
/// ephemeral worktree reclamation) before emitting the settled tool receipt.
pub(crate) const MCP_POST_TURN_CLEANUP_WAIT: Duration = Duration::from_secs(5);

/// Timing parameters for `McpCore` blocking waits and progress heartbeats.
/// Production callers use `Default::default()` (15 s heartbeat interval).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct McpCoreTiming {
    pub progress_interval: Duration,
}

impl Default for McpCoreTiming {
    /// Returns the production timing defaults (`15 s` progress heartbeat interval).
    fn default() -> Self {
        Self {
            progress_interval: Duration::from_millis(MCP_PROGRESS_INTERVAL_MS),
        }
    }
}

/// Host-independent seam supplying live `LocalMcpSettings` policy snapshots without coupling
/// `pamu-agent-runtime` to Tauri or desktop settings storage.
pub trait LocalMcpPolicyProvider: Send + Sync {
    /// Returns the current `LocalMcpSettings` snapshot used for authorization and ceiling checks.
    fn local_mcp_settings(&self) -> LocalMcpSettings;
}

/// Mutable in-memory `LocalMcpPolicyProvider` backed by a `RwLock<LocalMcpSettings>`.
#[derive(Debug)]
pub struct StaticLocalMcpPolicyProvider {
    settings: RwLock<LocalMcpSettings>,
}

impl StaticLocalMcpPolicyProvider {
    /// Creates a policy provider initialized with `settings`.
    pub fn new(settings: LocalMcpSettings) -> Self {
        Self {
            settings: RwLock::new(settings),
        }
    }

    /// Mutates the stored `LocalMcpSettings` in place so live policy updates take effect immediately.
    pub fn update(&self, mutate: impl FnOnce(&mut LocalMcpSettings)) {
        let mut guard = self.settings.write().expect("lock poisoned");
        mutate(&mut guard);
    }

    /// Replaces the stored `LocalMcpSettings` wholesale.
    pub fn replace(&self, next: LocalMcpSettings) {
        *self.settings.write().expect("lock poisoned") = next;
    }
}

impl Default for StaticLocalMcpPolicyProvider {
    /// Creates a policy provider initialized with safe default `LocalMcpSettings`.
    fn default() -> Self {
        Self::new(LocalMcpSettings::default())
    }
}

impl LocalMcpPolicyProvider for StaticLocalMcpPolicyProvider {
    /// Clones the latest `LocalMcpSettings` snapshot.
    fn local_mcp_settings(&self) -> LocalMcpSettings {
        self.settings.read().expect("lock poisoned").clone()
    }
}

impl<T: LocalMcpPolicyProvider + ?Sized> LocalMcpPolicyProvider for Arc<T> {
    /// Delegates policy lookup through an `Arc`.
    fn local_mcp_settings(&self) -> LocalMcpSettings {
        (**self).local_mcp_settings()
    }
}

/// Three-identity caller context distinguishing external MCP clients, internal primary threads,
/// and internal subagents (which are locked to recursion depth <= 1).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum McpInvocationScope {
    ExternalClient {
        caller_label: Option<String>,
    },
    InternalThread {
        thread_id: Uuid,
        caller_label: Option<String>,
        ceiling: PermissionMode,
    },
    InternalSubagent {
        parent_thread_id: Uuid,
        thread_id: Uuid,
        caller_label: Option<String>,
        ceiling: PermissionMode,
    },
}

impl McpInvocationScope {
    /// Constructs an external MCP client invocation scope with an optional caller label.
    pub fn external(caller_label: Option<String>) -> Self {
        Self::ExternalClient { caller_label }
    }

    /// Returns a compact, non-sensitive scope kind tag for metadata-only structured tracing logs.
    pub const fn kind_str(&self) -> &'static str {
        match self {
            Self::ExternalClient { .. } => "external_client",
            Self::InternalThread { .. } => "internal_thread",
            Self::InternalSubagent { .. } => "internal_subagent",
        }
    }

    /// Returns the persisted `ThreadOrigin` stamped onto threads created under this scope.
    pub const fn thread_origin(&self) -> ThreadOrigin {
        match self {
            Self::ExternalClient { .. } => ThreadOrigin::McpExternal,
            Self::InternalThread { .. } | Self::InternalSubagent { .. } => {
                ThreadOrigin::McpInternal
            }
        }
    }

    /// Returns whether this scope represents an external MCP client.
    pub const fn is_external(&self) -> bool {
        matches!(self, Self::ExternalClient { .. })
    }

    /// Returns whether this scope represents an internal subagent forbidden from recursive delegation.
    pub const fn is_subagent(&self) -> bool {
        matches!(self, Self::InternalSubagent { .. })
    }

    /// Returns the internal caller thread ID when invoked from an internal thread or subagent.
    pub const fn caller_thread_id(&self) -> Option<Uuid> {
        match self {
            Self::ExternalClient { .. } => None,
            Self::InternalThread { thread_id, .. } | Self::InternalSubagent { thread_id, .. } => {
                Some(*thread_id)
            }
        }
    }

    /// Returns the parent thread ID recorded on newly delegated child threads (`None` for external).
    pub const fn parent_thread_id(&self) -> Option<Uuid> {
        match self {
            Self::ExternalClient { .. } => None,
            Self::InternalThread { thread_id, .. } => Some(*thread_id),
            Self::InternalSubagent {
                parent_thread_id, ..
            } => Some(*parent_thread_id),
        }
    }

    /// Returns the caller-scoped permission ceiling, or `FullAccess` when governed solely by policy.
    pub const fn scope_ceiling(&self) -> PermissionMode {
        match self {
            Self::ExternalClient { .. } => PermissionMode::FullAccess,
            Self::InternalThread { ceiling, .. } | Self::InternalSubagent { ceiling, .. } => {
                *ceiling
            }
        }
    }

    /// Returns a stable isolation key partitioning `idempotency_key` namespaces across callers.
    pub fn idempotency_namespace(&self, resolved_label: &str) -> String {
        match self {
            Self::ExternalClient { .. } => format!("ext:{resolved_label}"),
            Self::InternalThread { thread_id, .. } => format!("int:{thread_id}"),
            Self::InternalSubagent { thread_id, .. } => format!("sub:{thread_id}"),
        }
    }

    /// Resolves the normalized non-empty caller label bounded to `MAX_MCP_CALLER_LABEL_CHARS`.
    pub fn normalized_label(&self, fallback_client_name: Option<&str>) -> Option<String> {
        let explicit = match self {
            Self::ExternalClient { caller_label }
            | Self::InternalThread { caller_label, .. }
            | Self::InternalSubagent { caller_label, .. } => caller_label.as_deref(),
        };
        explicit
            .or(fallback_client_name)
            .and_then(normalize_caller_label)
    }

    /// Returns whether this scope is currently enabled under `policy`.
    pub const fn is_enabled_by_policy(&self, policy: &LocalMcpSettings) -> bool {
        match self {
            Self::ExternalClient { .. } => policy.enabled,
            Self::InternalThread { .. } | Self::InternalSubagent { .. } => {
                policy.internal_agent_bridge_enabled
            }
        }
    }

    /// Computes the effective permission ceiling for this scope given live `policy` and an optional
    /// tighter constraint (for example, `Some(PermissionMode::Ask)` for non-Git default isolation).
    /// `policy.max_permission_mode` constrains external MCP clients only; internal threads retain
    /// their own `PermissionMode` ceiling.
    pub fn effective_ceiling(
        &self,
        policy: &LocalMcpSettings,
        extra_ceiling: Option<PermissionMode>,
    ) -> PermissionMode {
        let mut ceiling = match self {
            Self::ExternalClient { .. } => policy.max_permission_mode,
            Self::InternalThread { ceiling, .. } | Self::InternalSubagent { ceiling, .. } => {
                *ceiling
            }
        };
        if let Some(extra) = extra_ceiling {
            ceiling = clamp_permission_mode(ceiling, extra);
        }
        ceiling
    }
}

/// Maps Pamu's canonical 4-tier `PermissionMode` onto a strict total order (`0..=3`).
pub const fn permission_mode_rank(mode: PermissionMode) -> u8 {
    match mode {
        PermissionMode::ReadOnly => 0,
        PermissionMode::Ask => 1,
        PermissionMode::AutoEdit => 2,
        PermissionMode::FullAccess => 3,
    }
}

/// Clamps `requested` downward so it never exceeds `ceiling` (ceilings only lower, never raise).
pub const fn clamp_permission_mode(
    requested: PermissionMode,
    ceiling: PermissionMode,
) -> PermissionMode {
    if permission_mode_rank(requested) <= permission_mode_rank(ceiling) {
        requested
    } else {
        ceiling
    }
}

/// Trims and bounds a caller label to `MAX_MCP_CALLER_LABEL_CHARS`, mapping blank strings to `None`.
pub(crate) fn normalize_caller_label(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let bounded: String = trimmed
        .chars()
        .filter(|ch| !ch.is_control())
        .take(MAX_MCP_CALLER_LABEL_CHARS)
        .collect();
    let final_trimmed = bounded.trim();
    (!final_trimmed.is_empty()).then(|| final_trimmed.to_string())
}
