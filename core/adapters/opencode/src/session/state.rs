//! Shared OpenCode 2.x per-turn and session state structs decoupling `open`, `dispatch`,
//! `handlers`, and `runner` into an acyclic module graph.

use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
};

use tokio::{sync::mpsc, time::Instant};
use uuid::Uuid;

use pamu_adapter_support::turn::TurnDriver;
use pamu_provider_api::{PermissionMode, ProviderEvent};

use super::{mcp::RemoteMcpLease, reconnect::SseReconnectPolicy};
use crate::{
    http::Endpoint, interaction::PendingRequest, sse::Sse, subagents::OpenCodeSubagentTracker,
};

/// Active per-turn state delegating text, bounded reasoning, tool lifecycle, compaction,
/// context-usage invalidation, and pending interaction tracking to `TurnDriver`.
pub(super) struct Turn {
    pub(super) driver: TurnDriver<PendingRequest>,
    pub(super) pending_steers: HashMap<String, Uuid>,
    pub(super) usage_accum: pamu_provider_api::TurnUsageReport,
    pub(super) last_retry_reset_at_ms: Option<i64>,
    pub(super) last_retry_after_ms: Option<u64>,
}

impl Turn {
    /// Creates a new OpenCode turn container, optionally marking it as a native compaction turn.
    pub(super) fn new(turn_id: Uuid, is_compaction: bool) -> Self {
        let driver = if is_compaction {
            TurnDriver::new_compaction(turn_id)
        } else {
            TurnDriver::new(turn_id)
        };
        Self {
            driver,
            pending_steers: HashMap::new(),
            usage_accum: pamu_provider_api::TurnUsageReport::default(),
            last_retry_reset_at_ms: None,
            last_retry_after_ms: None,
        }
    }

    /// Accumulates one `session.step.ended` report into this turn's totals.
    pub(super) fn add_step_usage(&mut self, step: pamu_provider_api::TurnUsageReport) {
        self.usage_accum.accumulate(step);
    }
}

/// Stateful OpenCode 2.x session multiplexing Pamu commands against `/api/event` SSE frames.
pub(crate) struct Session {
    pub(super) api: Endpoint,
    pub(super) stream: Sse,
    pub(super) stream_opened_at: Instant,
    pub(super) sse_reconnect: SseReconnectPolicy,
    pub(super) id: String,
    pub(super) workspace: PathBuf,
    pub(super) directory: String,
    pub(super) active_permission_mode: PermissionMode,
    pub(super) active_model: (Option<String>, Option<String>),
    pub(super) default_model_ref: Option<serde_json::Value>,
    pub(super) known_commands: Option<HashSet<String>>,
    pub(super) subagents: OpenCodeSubagentTracker,
    pub(super) events: mpsc::Sender<ProviderEvent>,
    pub(super) turn: Option<Turn>,
    pub(super) _remote_mcp_lease: Option<RemoteMcpLease>,
}
