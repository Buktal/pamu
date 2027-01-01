//! Bidirectional runtime-to-adapter command and event protocol enums and ordering contract.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    adapter::{ModelInfo, ProviderCapabilities, SlashCommandInfo},
    interactions::{InteractionReply, InteractionRequest},
    session_ops::{CompactionTrigger, ContextUsage, SubagentItemDelta, SubagentLifecycleUpdate},
    turn::{
        PermissionMode, PlanStep, ProviderFailure, ToolCallStatus, ToolKind, TurnInput, TurnStatus,
    },
    usage::TurnUsageReport,
};

/// Structured non-fatal diagnostic notice emitted by a provider adapter during session setup or execution.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, specta::Type)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ProviderNotice {
    PermissionDowngraded {
        requested_mode: PermissionMode,
        effective_mode: PermissionMode,
    },
    ExternalMcpEnvCollision {
        server_name: String,
        env_name: String,
        protected_var: bool,
    },
    ModelCatalogRefreshFailed {
        detail: String,
    },
    ExternalMcpRegistrationFailed {
        server_name: String,
        detail: String,
    },
    ExternalMcpTransportUnsupported {
        server_name: String,
        transport: String,
    },
    RemoteMcpIsolationNotice {
        server_url: String,
        unsynced_servers: Vec<String>,
    },
    FollowupDispatchFailed {
        detail: String,
    },
}

// Commands sent from the orchestration runtime to an open native provider session.
#[derive(Debug, Serialize, specta::Type)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ProviderCommand {
    Start {
        turn_id: Uuid,
        input: TurnInput,
    },
    Interrupt {
        turn_id: Uuid,
    },
    Steer {
        turn_id: Uuid,
        steer_id: Uuid,
        input: TurnInput,
    },
    Respond {
        request_id: Uuid,
        reply: InteractionReply,
    },
    Compact {
        turn_id: Uuid,
        #[serde(default)]
        custom_instructions: Option<String>,
    },
    CancelSubagent {
        native_subagent_id: String,
    },
    Shutdown,
}

// Event ordering contract (enforced by the runtime State; violating events are dropped silently):
// - SessionBound: at most once per connection, before all turn events on that connection
// - TurnStarted: at most once per turn, before that turn's streaming/tool/plan/interaction events
// - TextDelta / ReasoningDelta / ToolCall* / PlanUpdated: only while the turn is alive
// - InteractionOpened / InteractionClosed come in pairs; an Opened arriving after the turn
//   ended is dropped
// - TurnFinished: exactly once per turn, terminating it; in-flight interactions and running tool
//   calls settle with the turn
// - Disconnected: the connection-level terminal state and the last event on that connection
// The single terminal-state rule lives in the shared adapter turn skeleton: any turn in
// stopping resolves to Interrupted.
#[derive(Debug, Deserialize, specta::Type)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ProviderEvent {
    SessionBound {
        turn_id: Uuid,
        native_session_id: String,
    },
    TurnStarted {
        turn_id: Uuid,
    },
    TextDelta {
        turn_id: Uuid,
        text: String,
    },
    ReasoningDelta {
        turn_id: Uuid,
        item_id: String,
        text: String,
    },
    ReasoningCompleted {
        turn_id: Uuid,
        item_id: String,
    },
    ToolCallStarted {
        turn_id: Uuid,
        call_id: String,
        kind: ToolKind,
        tool_name: String,
        title: String,
        #[serde(default)]
        command: Option<String>,
        #[serde(default)]
        input: Option<String>,
    },
    ToolCallUpdated {
        turn_id: Uuid,
        call_id: String,
        #[serde(default)]
        kind: Option<ToolKind>,
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        command: Option<String>,
        #[serde(default)]
        input: Option<String>,
        #[serde(default)]
        status: Option<ToolCallStatus>,
    },
    ToolCallOutputDelta {
        turn_id: Uuid,
        call_id: String,
        chunk: String,
    },
    ToolCallCompleted {
        turn_id: Uuid,
        call_id: String,
        status: ToolCallStatus,
        #[serde(default)]
        output: Option<String>,
        #[serde(default)]
        result: Option<String>,
        #[serde(default)]
        exit_code: Option<i32>,
        #[serde(default)]
        error: Option<String>,
    },
    PlanUpdated {
        turn_id: Uuid,
        #[serde(default)]
        explanation: Option<String>,
        steps: Vec<PlanStep>,
    },
    InteractionOpened {
        request: InteractionRequest,
    },
    InteractionClosed {
        request_id: Uuid,
    },
    TurnFinished {
        turn_id: Uuid,
        status: TurnStatus,
        error: Option<String>,
        #[serde(default)]
        failure: Option<ProviderFailure>,
    },
    CatalogUpdated {
        #[serde(default)]
        models: Option<Vec<ModelInfo>>,
        #[serde(default)]
        slash_commands: Option<Vec<SlashCommandInfo>>,
    },
    CapabilitiesUpdated {
        capabilities: ProviderCapabilities,
    },
    Notice {
        #[serde(default)]
        turn_id: Option<Uuid>,
        notice: ProviderNotice,
    },
    CompactionStarted {
        turn_id: Uuid,
        trigger: CompactionTrigger,
    },
    CompactionCompleted {
        turn_id: Uuid,
        #[serde(default)]
        summary: Option<String>,
        #[serde(default)]
        usage: Option<ContextUsage>,
    },
    CompactionFailed {
        turn_id: Uuid,
        message: String,
    },
    ContextUsageUpdated {
        #[serde(default)]
        turn_id: Option<Uuid>,
        usage: ContextUsage,
    },
    TurnUsageRecorded {
        turn_id: Uuid,
        usage: TurnUsageReport,
    },
    QuotaWindowsUpdated {
        windows: Vec<crate::usage::QuotaWindowSlot>,
    },
    SubagentLifecycle {
        turn_id: Uuid,
        update: SubagentLifecycleUpdate,
    },
    SubagentItemDelta {
        turn_id: Uuid,
        delta: SubagentItemDelta,
    },
    SteerAccepted {
        turn_id: Uuid,
        steer_id: Uuid,
    },
    SteerRejected {
        turn_id: Uuid,
        steer_id: Uuid,
        reason: String,
    },
    Disconnected {
        reason: String,
    },
}
