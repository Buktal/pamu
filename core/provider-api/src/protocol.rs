//! Bidirectional runtime-to-adapter command and event protocol enums and ordering contract.

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

use crate::{
    CONTRACTS_FILE,
    adapter::{ModelInfo, ProviderCapabilities, SlashCommandInfo},
    interactions::{InteractionReply, InteractionRequest},
    session_ops::{
        CompactionTrigger, ContextUsage, HistoryInjectionItem, HistoryInjectionOutcome,
        SubagentItemDelta, SubagentLifecycleUpdate,
    },
    turn::{PlanStep, ProviderFailure, ToolCallStatus, ToolKind, TurnInput, TurnStatus},
    usage::TurnUsageReport,
};

// Commands sent from the orchestration runtime to an open native provider session.
#[derive(Debug, Serialize, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ProviderCommand {
    Start {
        turn_id: Uuid,
        input: TurnInput,
    },
    Interrupt {
        turn_id: Uuid,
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
    InjectHistory {
        #[serde(default)]
        handoff_id: Option<Uuid>,
        items: Vec<HistoryInjectionItem>,
        #[serde(default)]
        fallback_inline_text: Option<String>,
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
#[derive(Debug, Deserialize, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ProviderEvent {
    SessionBound {
        turn_id: Uuid,
        native_session: String,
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
    SubagentLifecycle {
        turn_id: Uuid,
        update: SubagentLifecycleUpdate,
    },
    SubagentItemDelta {
        turn_id: Uuid,
        delta: SubagentItemDelta,
    },
    HistoryInjectionResult {
        handoff_id: Uuid,
        outcome: HistoryInjectionOutcome,
    },
    Disconnected {
        reason: String,
    },
}
