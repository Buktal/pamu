//! Non-sensitive global thread activity broadcast channel, workspace-hint resolution,
//! and interaction-open activity synchronization across background and queued turns.

use pamu_provider_api::{Interaction, InteractionReply, InteractionRequest, TurnStatus};
use uuid::Uuid;

use crate::{
    host_contracts::{CommandRuleEffect, ThreadActivityEvent, ThreadActivityStatus},
    model::ThreadChange,
    runtime::command_rules::{CommandRuleDecision, evaluate_approval_command_rules},
    turn::live::LiveTurnState,
};

/// Bounded broadcast buffer for global non-sensitive `ThreadActivityEvent` notifications.
pub const THREAD_ACTIVITY_EVENT_CAPACITY: usize = 256;

/// Explicit workspace ownership hint supplied by activity emitters to avoid redundant lookups.
#[derive(Clone, Copy, Debug)]
pub(in crate::runtime) enum WorkspaceHint {
    Unknown,
    Known(Option<Uuid>),
}

/// Maps a persisted turn status onto the global lightweight thread activity indicator.
pub(super) const fn map_turn_status_to_activity(status: TurnStatus) -> ThreadActivityStatus {
    match status {
        TurnStatus::Starting | TurnStatus::Running | TurnStatus::Stopping => {
            ThreadActivityStatus::Running
        }
        TurnStatus::Completed => ThreadActivityStatus::Completed,
        TurnStatus::Failed => ThreadActivityStatus::Failed,
        TurnStatus::Interrupted => ThreadActivityStatus::Interrupted,
    }
}

impl super::state::State {
    /// Evaluates persisted workspace command rules for an incoming `Interaction::Approval`
    /// before surfacing it to the frontend. Returns `Some((request_id, reply))` when auto-resolved.
    fn try_auto_resolve_approval(
        &mut self,
        thread_id: Uuid,
        request: &InteractionRequest,
        now_ms: i64,
    ) -> Option<(Uuid, InteractionReply)> {
        let Interaction::Approval {
            title,
            detail,
            options,
            command: explicit_command,
        } = &request.interaction
        else {
            return None;
        };
        let inner = self.weak_inner.upgrade()?;
        let (repo_root_key, permission_mode) = self
            .connections
            .get(&thread_id)
            .map(|conn| (conn.repo_root_key.clone(), conn.applied_permission_mode))?;
        let rules = inner
            .workspace_command_rules_provider
            .command_rules_for_repo(&repo_root_key);
        let decision = evaluate_approval_command_rules(
            title,
            detail,
            explicit_command.as_deref(),
            options,
            permission_mode,
            &rules,
        );
        let (effect, matched_pattern, command, reply) = match decision {
            CommandRuleDecision::Ask => return None,
            CommandRuleDecision::Allow {
                matched_pattern,
                command,
                reply,
            } => (CommandRuleEffect::Allow, matched_pattern, command, reply),
            CommandRuleDecision::Deny {
                matched_pattern,
                command,
                reply,
            } => (CommandRuleEffect::Deny, matched_pattern, command, reply),
        };
        if let Some(audit_item) = self
            .live_turns
            .get_mut(&thread_id)
            .filter(|live| live.turn_id() == request.turn_id)
            .map(|live| {
                live.record_permission_rule_audit(
                    request.id,
                    effect,
                    matched_pattern,
                    command,
                    now_ms,
                )
            })
        {
            self.upsert_turn_item_and_persist(thread_id, request.turn_id, audit_item);
        }
        Some((request.id, reply))
    }

    /// Evaluates workspace command rules first; if unmatched, records the opened interaction request,
    /// enqueues sequence/live turn persistence, and emits global thread activity.
    pub(super) fn handle_interaction_opened(
        &mut self,
        thread_id: Uuid,
        request: InteractionRequest,
        now_ms: i64,
    ) -> Option<(Uuid, InteractionReply)> {
        if let Some(auto_reply) = self.try_auto_resolve_approval(thread_id, &request, now_ms) {
            return Some(auto_reply);
        }
        self.flush_pending_deltas(thread_id);
        let seq = self.broadcast_change(
            thread_id,
            ThreadChange::InteractionOpened {
                request: request.clone(),
            },
        );
        if self
            .live_turns
            .get(&thread_id)
            .is_some_and(LiveTurnState::is_dirty_for_disk)
        {
            self.enqueue_persist_live_turn(thread_id);
        } else {
            self.enqueue_store_write(move |store| store.persist_seq_only(thread_id, seq, now_ms));
        }
        let interaction_turn_id = request.turn_id;
        if let Some(connection) = self.connections.get_mut(&thread_id) {
            connection.requests.push(request);
        }
        self.emit_thread_activity(
            thread_id,
            WorkspaceHint::Unknown,
            Some(interaction_turn_id),
            ThreadActivityStatus::Running,
            None,
        );
        None
    }

    /// Returns whether `thread_id` has an active, queued compaction, or post-compaction continuation turn.
    pub(in crate::runtime) fn has_continuing_activity(&self, thread_id: Uuid) -> bool {
        self.thread_work_status(thread_id)
            .has_active_or_queued_turn()
    }

    /// Emits a non-sensitive thread activity envelope onto the runtime-wide broadcast channel
    /// using cached in-memory thread metadata without touching SQLite.
    pub(in crate::runtime) fn emit_thread_activity(
        &self,
        thread_id: Uuid,
        workspace: WorkspaceHint,
        turn_id: Option<Uuid>,
        status: ThreadActivityStatus,
        completed_at: Option<i64>,
    ) {
        let Some(inner) = self.weak_inner.upgrade() else {
            return;
        };
        let workspace_id = match workspace {
            WorkspaceHint::Known(ws) => ws,
            WorkspaceHint::Unknown => self
                .thread_meta
                .peek(&thread_id)
                .and_then(|meta| meta.workspace_id),
        };
        let side_chat_parent_thread_id = self
            .thread_meta
            .peek(&thread_id)
            .and_then(|meta| meta.side_chat_parent_thread_id);
        let has_pending_interaction = self
            .connections
            .get(&thread_id)
            .is_some_and(|connection| !connection.requests.is_empty());
        let _ = inner.thread_activity_tx.send(ThreadActivityEvent {
            thread_id,
            workspace_id,
            side_chat_parent_thread_id,
            turn_id,
            status,
            has_pending_interaction,
            completed_at,
        });
    }

    /// Emits `Running` when queued continuations remain on `thread_id`, otherwise emits `fallback_status`.
    pub(in crate::runtime) fn emit_thread_settled_or_running(
        &self,
        thread_id: Uuid,
        turn_id: Option<Uuid>,
        fallback_status: ThreadActivityStatus,
        completed_at: Option<i64>,
    ) {
        let (status, final_completed_at) = if self.has_continuing_activity(thread_id) {
            (ThreadActivityStatus::Running, None)
        } else {
            (fallback_status, completed_at)
        };
        self.emit_thread_activity(
            thread_id,
            WorkspaceHint::Unknown,
            turn_id,
            status,
            final_completed_at,
        );
    }
}
