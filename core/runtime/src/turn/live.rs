//! Manages active turn in-memory lifecycle state, streaming batch configuration,
//! SQLite checkpoint assembly, settlement, and snapshot/export projection.
//! High-frequency text, reasoning, and tool delta coalescing live in sibling `delta.rs`.

use std::{
    collections::{BTreeSet, HashMap},
    time::Duration,
};

use pamu_provider_api::{
    CompactionTrigger, ContextUsage, ExecutionPlan, FailureDetail, PermissionMode, PlanStep,
    SkillReference, SubagentItemDelta, SubagentLifecycleUpdate, SubagentStatus, ToolCallStatus,
    TurnAttachmentMeta, TurnStatus, WorkspaceReference,
};
use uuid::Uuid;

use crate::{
    model::{MAX_STEERS_PER_TURN, SteerStatus, ThreadChange, Turn, TurnItem, TurnItemDetail},
    session_ops::{CompactionStatus, TurnKind},
    storage::TurnFlushBatch,
};

use super::{
    delta::PendingDeltaQueue,
    extract_item_detail, project_item_for_snapshot,
    subagent::{
        apply_subagent_delta_in_place, apply_subagent_lifecycle_in_place,
        merge_subagent_delta_item, merge_subagent_lifecycle_item, subagent_item_identity,
    },
    terminal::TerminalNormalizer,
};

/// Default coalescing window (24 ms, ~40 Hz) paired with leading-edge immediate flush for high-frequency streaming deltas.
pub const STREAM_BATCH_INTERVAL: Duration = Duration::from_millis(24);

/// Default periodic interval (~2s) for checkpointing dirty live turn state to SQLite.
pub const STREAM_CHECKPOINT_INTERVAL: Duration = Duration::from_secs(2);

/// Timing configuration governing streaming batch broadcasts and periodic SQLite checkpoints.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StreamingConfig {
    pub batch_interval: Duration,
    pub checkpoint_interval: Duration,
}

impl Default for StreamingConfig {
    /// Returns the production ADR 0004 intervals (leading-edge + 24 ms batch push, 2 s SQLite checkpoint).
    fn default() -> Self {
        Self {
            batch_interval: STREAM_BATCH_INTERVAL,
            checkpoint_interval: STREAM_CHECKPOINT_INTERVAL,
        }
    }
}

/// Holds the authoritative live in-memory state of one active turn prior to settlement.
/// All mutable fields stay encapsulated within `core/runtime/src/turn/` so status transitions and
/// dirty tracking cannot drift out of sync across callers.
pub(crate) struct LiveTurnState {
    pub(super) turn_id: Uuid,
    kind: TurnKind,
    ordinal: u32,
    instance_id: Option<String>,
    provider: Option<String>,
    model_id: Option<String>,
    prompt: String,
    status: TurnStatus,
    permission_mode: PermissionMode,
    attachments: Vec<TurnAttachmentMeta>,
    references: Vec<WorkspaceReference>,
    skills: Vec<SkillReference>,
    pub(super) response: String,
    error: Option<String>,
    failure: Option<FailureDetail>,
    started_at: i64,
    completed_at: Option<i64>,
    pub(super) items: Vec<TurnItem>,
    pub(super) item_index_by_id: HashMap<String, usize>,
    pub(super) call_id_to_item_id: HashMap<String, String>,
    pub(super) normalizers: HashMap<String, TerminalNormalizer>,
    pub(super) next_text_seq: usize,
    pub(super) next_reasoning_seq: usize,
    next_plan_seq: usize,
    next_compaction_seq: usize,
    pub(super) active_reasoning_id: Option<String>,
    pub(super) pending_deltas: PendingDeltaQueue,
    last_batch_flush_at: Option<tokio::time::Instant>,
    pub(super) dirty_item_indices: BTreeSet<usize>,
    pub(super) dirty_for_disk: bool,
    latest_plan: Option<ExecutionPlan>,
}

impl LiveTurnState {
    /// Initializes live in-memory tracking for a newly created turn.
    pub fn new(turn: &Turn) -> Self {
        let mut item_index_by_id = HashMap::with_capacity(turn.items.len());
        for (idx, item) in turn.items.iter().enumerate() {
            item_index_by_id.insert(item.id().to_string(), idx);
        }
        Self {
            turn_id: turn.id,
            kind: turn.kind,
            ordinal: turn.ordinal,
            instance_id: turn.instance_id.clone(),
            provider: turn.provider.clone(),
            model_id: turn.model_id.clone(),
            prompt: turn.prompt.clone(),
            status: turn.status,
            permission_mode: turn.permission_mode,
            attachments: turn.attachments.clone(),
            references: turn.references.clone(),
            skills: turn.skills.clone(),
            response: turn.response.clone(),
            error: turn.error.clone(),
            failure: turn.failure.clone(),
            started_at: turn.started_at,
            completed_at: turn.completed_at,
            items: turn.items.clone(),
            item_index_by_id,
            call_id_to_item_id: HashMap::new(),
            normalizers: HashMap::new(),
            next_text_seq: 0,
            next_reasoning_seq: 0,
            next_plan_seq: 0,
            next_compaction_seq: 0,
            active_reasoning_id: None,
            pending_deltas: PendingDeltaQueue::default(),
            last_batch_flush_at: None,
            dirty_item_indices: BTreeSet::new(),
            dirty_for_disk: false,
            latest_plan: None,
        }
    }

    /// Returns the turn identifier tracked by this live state.
    pub fn turn_id(&self) -> Uuid {
        self.turn_id
    }

    /// Returns the structural kind of the tracked turn (`standard`, `compaction`, or `imported`).
    pub fn kind(&self) -> TurnKind {
        self.kind
    }

    /// Returns the current lifecycle status tracked by this live state.
    pub fn status(&self) -> TurnStatus {
        self.status
    }

    /// Returns whether any high-frequency deltas are queued waiting for batch broadcast.
    pub fn has_pending_deltas(&self) -> bool {
        !self.pending_deltas.is_empty()
    }

    /// Returns whether queued deltas qualify for an immediate leading-edge flush (first frame
    /// or after at least `batch_interval` has elapsed since the previous flush).
    pub fn should_flush_leading_edge(
        &self,
        batch_interval: Duration,
        now: tokio::time::Instant,
    ) -> bool {
        self.has_pending_deltas()
            && self
                .last_batch_flush_at
                .is_none_or(|last| now.saturating_duration_since(last) >= batch_interval)
    }

    /// Returns the remaining wait before the current `batch_interval` window closes.
    pub fn remaining_batch_delay(
        &self,
        batch_interval: Duration,
        now: tokio::time::Instant,
    ) -> Duration {
        match self.last_batch_flush_at {
            Some(last) => batch_interval.saturating_sub(now.saturating_duration_since(last)),
            None => Duration::ZERO,
        }
    }

    /// Returns whether this live turn has unpersisted changes awaiting a SQLite checkpoint.
    pub fn is_dirty_for_disk(&self) -> bool {
        self.dirty_for_disk
    }

    /// Returns the latest execution plan recorded during this live turn, if any.
    pub fn latest_plan(&self) -> Option<&ExecutionPlan> {
        self.latest_plan.as_ref()
    }

    /// Updates turn status and terminal fields while marking the turn dirty for persistence.
    pub fn apply_status(
        &mut self,
        status: TurnStatus,
        error: Option<String>,
        failure: Option<FailureDetail>,
        completed_at: Option<i64>,
    ) {
        self.status = status;
        self.error = error;
        self.failure = failure;
        self.completed_at = completed_at;
        self.dirty_for_disk = true;
    }

    /// Records a thread-level execution plan update and appends a corresponding `PlanUpdate` turn item.
    pub fn record_plan_update(
        &mut self,
        explanation: Option<String>,
        steps: Vec<PlanStep>,
        now_ms: i64,
    ) -> (ExecutionPlan, TurnItem) {
        let plan = ExecutionPlan {
            explanation: explanation.clone(),
            steps: steps.clone(),
            updated_at: now_ms,
        };
        let item_id = format!("plan-{}-{}", self.turn_id, self.next_plan_seq);
        self.next_plan_seq += 1;
        let item = TurnItem::PlanUpdate {
            id: item_id,
            explanation,
            steps,
            created_at: now_ms,
        };
        let idx = self.push_new_item(item.clone());
        self.dirty_item_indices.insert(idx);
        self.dirty_for_disk = true;
        self.latest_plan = Some(plan.clone());
        (plan, item)
    }

    /// Appends a structured `Failure` turn item when a turn reaches `TurnStatus::Failed`.
    pub fn record_failure_item(&mut self, detail: FailureDetail, now_ms: i64) -> TurnItem {
        let item = TurnItem::Failure {
            id: format!("failure-{}", detail.error_id),
            detail,
            created_at: now_ms,
        };
        let idx = self.push_new_item(item.clone());
        self.dirty_item_indices.insert(idx);
        self.dirty_for_disk = true;
        item
    }

    /// Appends a non-blocking `PermissionRuleAudit` note when a workspace rule auto-resolves a command.
    pub fn record_permission_rule_audit(
        &mut self,
        request_id: Uuid,
        effect: crate::host_contracts::CommandRuleEffect,
        pattern: String,
        command: String,
        now_ms: i64,
    ) -> TurnItem {
        let item = TurnItem::PermissionRuleAudit {
            id: format!("perm-audit-{request_id}"),
            effect,
            pattern,
            command,
            created_at: now_ms,
        };
        let idx = self.push_new_item(item.clone());
        self.dirty_item_indices.insert(idx);
        self.dirty_for_disk = true;
        item
    }

    /// Appends a `Pending` mid-turn `TurnItem::UserSteer` while enforcing `MAX_STEERS_PER_TURN`.
    /// Pushing a non-text item automatically breaks any preceding `AssistantText` stream block.
    pub fn record_user_steer(
        &mut self,
        steer_id: Uuid,
        prompt: String,
        attachments: Vec<TurnAttachmentMeta>,
        references: Vec<WorkspaceReference>,
        now_ms: i64,
    ) -> Result<TurnItem, ()> {
        let existing_steers = self
            .items
            .iter()
            .filter(|item| matches!(item, TurnItem::UserSteer { .. }))
            .count();
        if existing_steers >= MAX_STEERS_PER_TURN {
            return Err(());
        }
        let item = TurnItem::UserSteer {
            id: format!("steer-{steer_id}"),
            prompt,
            attachments,
            references,
            status: SteerStatus::Pending,
            reason: None,
            created_at: now_ms,
            settled_at: None,
        };
        let idx = self.push_new_item(item.clone());
        self.dirty_item_indices.insert(idx);
        self.dirty_for_disk = true;
        Ok(item)
    }

    /// Transitions a tracked `TurnItem::UserSteer` to `Accepted` or `Rejected` (also allowing late
    /// `Accepted -> Rejected` when a provider cancels a previously accepted steer before execution).
    pub fn settle_user_steer(
        &mut self,
        steer_id: Uuid,
        accepted: bool,
        reason: Option<String>,
        now_ms: i64,
        clear_attachments: bool,
    ) -> Option<TurnItem> {
        let item_id = format!("steer-{steer_id}");
        let &idx = self.item_index_by_id.get(&item_id)?;
        let item = self.items.get_mut(idx)?;
        if let TurnItem::UserSteer {
            status,
            reason: stored_reason,
            settled_at,
            attachments,
            ..
        } = item
        {
            if accepted {
                if *status != SteerStatus::Pending {
                    return None;
                }
                *status = SteerStatus::Accepted;
            } else {
                if *status == SteerStatus::Rejected {
                    return None;
                }
                *status = SteerStatus::Rejected;
                *stored_reason = reason;
                if clear_attachments {
                    attachments.clear();
                }
            }
            *settled_at = Some(now_ms);
        }
        self.dirty_item_indices.insert(idx);
        self.dirty_for_disk = true;
        Some(self.items[idx].clone())
    }

    /// Upserts one single-line `TurnItem::SubagentSummary` item in place from a provider lifecycle event.
    pub fn upsert_subagent_summary(
        &mut self,
        update: &SubagentLifecycleUpdate,
        known_secrets: &[String],
        now_ms: i64,
    ) -> TurnItem {
        let (_, item_id) = subagent_item_identity(self.turn_id, &update.native_subagent_id);
        if let Some(&idx) = self.item_index_by_id.get(&item_id)
            && apply_subagent_lifecycle_in_place(
                &mut self.items[idx],
                update,
                known_secrets,
                now_ms,
            )
        {
            self.dirty_item_indices.insert(idx);
            self.dirty_for_disk = true;
            return self.items[idx].clone();
        }
        let item = merge_subagent_lifecycle_item(None, self.turn_id, update, known_secrets, now_ms);
        self.upsert_subagent_item_inner(item)
    }

    /// Updates a `TurnItem::SubagentSummary` live step preview in place from an item delta.
    pub fn update_subagent_step_summary(
        &mut self,
        delta: &SubagentItemDelta,
        known_secrets: &[String],
        now_ms: i64,
    ) -> TurnItem {
        let (_, item_id) = subagent_item_identity(self.turn_id, &delta.native_subagent_id);
        if let Some(&idx) = self.item_index_by_id.get(&item_id)
            && apply_subagent_delta_in_place(&mut self.items[idx], delta, known_secrets)
        {
            self.dirty_item_indices.insert(idx);
            self.dirty_for_disk = true;
            return self.items[idx].clone();
        }
        let item = merge_subagent_delta_item(None, self.turn_id, delta, known_secrets, now_ms);
        self.upsert_subagent_item_inner(item)
    }

    /// Inserts or replaces a `TurnItem::SubagentSummary` and marks it dirty for SQLite persistence.
    fn upsert_subagent_item_inner(&mut self, item: TurnItem) -> TurnItem {
        let item_id = item.id().to_string();
        if let Some(&idx) = self.item_index_by_id.get(&item_id) {
            self.items[idx] = item.clone();
            self.dirty_item_indices.insert(idx);
        } else {
            let idx = self.push_new_item(item.clone());
            self.dirty_item_indices.insert(idx);
        }
        self.dirty_for_disk = true;
        item
    }

    /// Starts or updates an active `TurnItem::Compaction` item for manual or mid-turn auto-compaction.
    pub fn start_compaction_item(
        &mut self,
        trigger: CompactionTrigger,
        custom_instructions: Option<String>,
        tokens_before: Option<u32>,
        now_ms: i64,
    ) -> TurnItem {
        if let Some((idx, item)) = self.items.iter_mut().enumerate().rev().find(|(_, item)| {
            matches!(
                item,
                TurnItem::Compaction {
                    status: CompactionStatus::Queued | CompactionStatus::Running,
                    ..
                }
            )
        }) {
            if let TurnItem::Compaction {
                trigger: existing_trigger,
                status,
                tokens_before: existing_before,
                custom_instructions: existing_instructions,
                ..
            } = item
            {
                *existing_trigger = trigger;
                *status = CompactionStatus::Running;
                if existing_before.is_none() {
                    *existing_before = tokens_before;
                }
                if existing_instructions.is_none() {
                    *existing_instructions = custom_instructions;
                }
            }
            let updated = item.clone();
            self.dirty_item_indices.insert(idx);
            self.dirty_for_disk = true;
            return updated;
        }
        let item_id = format!("compaction-{}-{}", self.turn_id, self.next_compaction_seq);
        self.next_compaction_seq += 1;
        let item = TurnItem::Compaction {
            id: item_id,
            trigger,
            status: CompactionStatus::Running,
            summary: None,
            tokens_before,
            tokens_after: None,
            custom_instructions,
            error: None,
            created_at: now_ms,
            completed_at: None,
        };
        let idx = self.push_new_item(item.clone());
        self.dirty_item_indices.insert(idx);
        self.dirty_for_disk = true;
        item
    }

    /// Completes the latest active `TurnItem::Compaction` (or appends one if start was skipped).
    pub fn complete_compaction_item(
        &mut self,
        default_trigger: CompactionTrigger,
        summary: Option<String>,
        usage: Option<ContextUsage>,
        now_ms: i64,
    ) -> TurnItem {
        let tokens_after = usage.and_then(|u| u32::try_from(u.used_tokens).ok());
        if let Some((idx, item)) = self.items.iter_mut().enumerate().rev().find(|(_, item)| {
            matches!(
                item,
                TurnItem::Compaction {
                    status: CompactionStatus::Queued | CompactionStatus::Running,
                    ..
                }
            )
        }) {
            if let TurnItem::Compaction {
                status,
                summary: existing_summary,
                tokens_after: existing_after,
                completed_at,
                ..
            } = item
            {
                *status = CompactionStatus::Completed;
                if summary.is_some() {
                    *existing_summary = summary;
                }
                if tokens_after.is_some() {
                    *existing_after = tokens_after;
                }
                *completed_at = Some(now_ms);
            }
            let updated = item.clone();
            self.dirty_item_indices.insert(idx);
            self.dirty_for_disk = true;
            return updated;
        }
        let item_id = format!("compaction-{}-{}", self.turn_id, self.next_compaction_seq);
        self.next_compaction_seq += 1;
        let item = TurnItem::Compaction {
            id: item_id,
            trigger: default_trigger,
            status: CompactionStatus::Completed,
            summary,
            tokens_before: None,
            tokens_after,
            custom_instructions: None,
            error: None,
            created_at: now_ms,
            completed_at: Some(now_ms),
        };
        let idx = self.push_new_item(item.clone());
        self.dirty_item_indices.insert(idx);
        self.dirty_for_disk = true;
        item
    }

    /// Marks the latest open `TurnItem::Compaction` as `Failed` or `Cancelled` with an optional error.
    pub fn fail_compaction_item(
        &mut self,
        default_trigger: CompactionTrigger,
        terminal_status: CompactionStatus,
        error: Option<String>,
        now_ms: i64,
    ) -> TurnItem {
        if let Some((idx, item)) = self.items.iter_mut().enumerate().rev().find(|(_, item)| {
            matches!(
                item,
                TurnItem::Compaction {
                    status: CompactionStatus::Queued | CompactionStatus::Running,
                    ..
                }
            )
        }) {
            if let TurnItem::Compaction {
                status,
                error: existing_error,
                completed_at,
                ..
            } = item
            {
                *status = terminal_status;
                if error.is_some() {
                    *existing_error = error;
                }
                *completed_at = Some(now_ms);
            }
            let updated = item.clone();
            self.dirty_item_indices.insert(idx);
            self.dirty_for_disk = true;
            return updated;
        }
        let item_id = format!("compaction-{}-{}", self.turn_id, self.next_compaction_seq);
        self.next_compaction_seq += 1;
        let item = TurnItem::Compaction {
            id: item_id,
            trigger: default_trigger,
            status: terminal_status,
            summary: None,
            tokens_before: None,
            tokens_after: None,
            custom_instructions: None,
            error,
            created_at: now_ms,
            completed_at: Some(now_ms),
        };
        let idx = self.push_new_item(item.clone());
        self.dirty_item_indices.insert(idx);
        self.dirty_for_disk = true;
        item
    }

    /// Settles any still-running tool calls, open reasoning blocks, and open compaction items when the turn ends.
    pub fn settle_open_items(&mut self, terminal_status: TurnStatus, now_ms: i64) -> Vec<TurnItem> {
        let settled_tool_status = match terminal_status {
            TurnStatus::Completed => ToolCallStatus::Completed,
            TurnStatus::Interrupted => ToolCallStatus::Interrupted,
            _ => ToolCallStatus::Failed,
        };
        let settled_compaction_status = match terminal_status {
            TurnStatus::Completed => CompactionStatus::Completed,
            TurnStatus::Interrupted => CompactionStatus::Cancelled,
            _ => CompactionStatus::Failed,
        };
        let mut updated = Vec::new();
        for (idx, item) in self.items.iter_mut().enumerate() {
            match item {
                TurnItem::ToolCall {
                    status,
                    completed_at,
                    ..
                } if *status == ToolCallStatus::Running => {
                    *status = settled_tool_status;
                    *completed_at = Some(now_ms);
                    self.dirty_item_indices.insert(idx);
                    self.dirty_for_disk = true;
                    updated.push(item.clone());
                }
                TurnItem::Reasoning { completed_at, .. } if completed_at.is_none() => {
                    *completed_at = Some(now_ms);
                    self.dirty_item_indices.insert(idx);
                    self.dirty_for_disk = true;
                    updated.push(item.clone());
                }
                TurnItem::Compaction {
                    status,
                    completed_at,
                    ..
                } if matches!(
                    *status,
                    CompactionStatus::Queued | CompactionStatus::Running
                ) =>
                {
                    *status = settled_compaction_status;
                    *completed_at = Some(now_ms);
                    self.dirty_item_indices.insert(idx);
                    self.dirty_for_disk = true;
                    updated.push(item.clone());
                }
                TurnItem::SubagentSummary {
                    status,
                    can_cancel,
                    ended_at,
                    trace_items,
                    ..
                } if (*status != SubagentStatus::Idle && !status.is_terminal())
                    || (*status == SubagentStatus::Idle
                        && terminal_status != TurnStatus::Completed) =>
                {
                    *status = if terminal_status == TurnStatus::Completed {
                        SubagentStatus::Cancelled
                    } else {
                        SubagentStatus::Interrupted
                    };
                    *can_cancel = false;
                    if ended_at.is_none() {
                        *ended_at = Some(now_ms);
                    }
                    crate::turn::subagent::settle_open_subagent_trace_items(trace_items, *status);
                    self.dirty_item_indices.insert(idx);
                    self.dirty_for_disk = true;
                    updated.push(item.clone());
                }
                TurnItem::UserSteer {
                    status,
                    reason,
                    settled_at,
                    ..
                } if *status == SteerStatus::Pending => {
                    *status = SteerStatus::Rejected;
                    *reason = Some("Turn finished before guidance was applied".into());
                    *settled_at = Some(now_ms);
                    self.dirty_item_indices.insert(idx);
                    self.dirty_for_disk = true;
                    updated.push(item.clone());
                }
                _ => {}
            }
        }
        updated
    }

    /// Drains queued high-frequency deltas into ordered, coalesced `ThreadChange` events and records `now`.
    pub fn drain_pending_changes_at(&mut self, now: tokio::time::Instant) -> Vec<ThreadChange> {
        let changes = self.pending_deltas.drain_changes(self.turn_id);
        if !changes.is_empty() {
            self.last_batch_flush_at = Some(now);
        }
        changes
    }

    /// Drains queued high-frequency deltas using the current Tokio clock instant.
    pub fn drain_pending_changes(&mut self) -> Vec<ThreadChange> {
        self.drain_pending_changes_at(tokio::time::Instant::now())
    }

    /// Collects all items modified since the last SQLite write as `(ordinal, item)` pairs.
    pub fn collect_dirty_items(&self) -> Vec<(i64, TurnItem)> {
        self.dirty_item_indices
            .iter()
            .filter_map(|&idx| self.items.get(idx).cloned().map(|item| (idx as i64, item)))
            .collect()
    }

    /// Builds a `TurnFlushBatch` borrowing this live turn and the provided dirty item slice.
    pub fn as_checkpoint<'a>(&'a self, dirty_items: &'a [(i64, TurnItem)]) -> TurnFlushBatch<'a> {
        TurnFlushBatch {
            turn_id: self.turn_id,
            status: self.status,
            error: self.error.as_deref(),
            failure: self.failure.as_ref(),
            completed_at: self.completed_at,
            items: dirty_items,
            plan: self.latest_plan.as_ref(),
        }
    }

    /// Marks the current live state as flushed to SQLite.
    pub fn mark_persisted(&mut self) {
        self.dirty_item_indices.clear();
        self.dirty_for_disk = false;
    }

    /// Returns the live turn's original start timestamp in epoch milliseconds.
    pub fn started_at(&self) -> i64 {
        self.started_at
    }

    /// Updates the observed `model_id` recorded on the active turn.
    pub fn set_model_id(&mut self, model_id: Option<String>) {
        if let Some(m) = model_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
        {
            self.model_id = Some(m);
        }
    }

    /// Returns the current observed or requested `model_id` on this live turn.
    pub fn model_id(&self) -> Option<&str> {
        self.model_id.as_deref()
    }

    /// Shared constructor building a `Turn` snapshot from `self` and a projected or full `items` list.
    fn to_turn_with_items(&self, items: Vec<TurnItem>) -> Turn {
        Turn {
            id: self.turn_id,
            kind: self.kind,
            ordinal: self.ordinal,
            instance_id: self.instance_id.clone(),
            provider: self.provider.clone(),
            model_id: self.model_id.clone(),
            prompt: self.prompt.clone(),
            response: self.response.clone(),
            status: self.status,
            permission_mode: self.permission_mode,
            attachments: self.attachments.clone(),
            references: self.references.clone(),
            skills: self.skills.clone(),
            error: self.error.clone(),
            items,
            failure: self.failure.clone(),
            checkpoint: None,
            started_at: self.started_at,
            completed_at: self.completed_at,
        }
    }

    /// Builds the `Turn` representation overlaid onto `ThreadSnapshot` while this turn is active
    /// (applying `<= 4 KiB` preview truncation to already-completed items).
    pub fn to_snapshot_turn(&self) -> Turn {
        let is_live = !self.status.is_terminal();
        let items = self
            .items
            .iter()
            .map(|item| project_item_for_snapshot(item, is_live))
            .collect();
        self.to_turn_with_items(items)
    }

    /// Builds the full unprojected `Turn` representation for single-thread export so completed
    /// tool outputs and reasoning items retain their full payloads rather than 4 KiB previews.
    pub fn to_full_turn(&self) -> Turn {
        self.to_turn_with_items(self.items.clone())
    }

    /// Looks up the full in-memory retained payload for an item inside this live turn.
    pub fn get_item_detail(&self, item_id: &str) -> Option<TurnItemDetail> {
        let &index = self.item_index_by_id.get(item_id)?;
        extract_item_detail(&self.items[index])
    }

    /// Inserts a new `TurnItem` at the end of `items` and indexes it by its stable identifier.
    pub(super) fn push_new_item(&mut self, item: TurnItem) -> usize {
        let idx = self.items.len();
        self.item_index_by_id.insert(item.id().to_string(), idx);
        self.items.push(item);
        idx
    }

    /// Inserts or updates a `TurnItem::Handoff` on this live turn and marks it dirty for disk persistence.
    pub fn upsert_handoff_item(&mut self, item: TurnItem) -> TurnItem {
        let item_id = item.id().to_string();
        let idx = if let Some(&existing_idx) = self.item_index_by_id.get(&item_id) {
            self.items[existing_idx] = item.clone();
            existing_idx
        } else {
            self.push_new_item(item.clone())
        };
        self.dirty_item_indices.insert(idx);
        self.dirty_for_disk = true;
        item
    }
}
