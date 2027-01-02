//! Runtime state transitions unifying native session binding, cross-provider handoff delivery,
//! and session cursor watermark advancement across `SessionBound` and substantive turn finish.

use pamu_provider_api::{TurnInput, TurnStatus};
use uuid::Uuid;

use crate::{
    model::{ThreadChange, TurnItem},
    runtime::state::State,
    session_ops::{ContextHandoffStrategy, ThreadContextHandoffRecord},
};

/// Pending cross-provider handoff staged by `commit_provider_switch` and consumed once by the
/// thread's next normal turn dispatch (never consumed by context compaction turns).
#[derive(Clone, Debug)]
pub(in crate::runtime) struct PendingHandoff {
    pub handoff_id: Uuid,
    pub from_instance_id: String,
    pub from_provider_id: String,
    pub to_instance_id: String,
    pub to_provider_id: String,
    pub strategy: ContextHandoffStrategy,
    pub carried_turn_count: u32,
    pub omitted_turn_count: u32,
    pub carried_text: String,
    pub created_at: i64,
}

impl PendingHandoff {
    /// Converts a persisted `ThreadContextHandoffRecord` into an in-memory `PendingHandoff`.
    pub(in crate::runtime) fn from_record(record: ThreadContextHandoffRecord) -> Self {
        Self {
            handoff_id: record.id,
            from_instance_id: record.from_instance_id,
            from_provider_id: record.from_provider_id,
            to_instance_id: record.to_instance_id,
            to_provider_id: record.to_provider_id,
            strategy: record.strategy,
            carried_turn_count: record.carried_turn_count,
            omitted_turn_count: record.omitted_turn_count,
            carried_text: record.carried_text,
            created_at: record.created_at,
        }
    }
}

/// Returns whether `prompt` starts with a valid leading `/command` token (excluding `//` comments
/// and filesystem path prefixes like `/src/...`).
pub(in crate::runtime) fn is_leading_slash_command_prompt(prompt: &str) -> bool {
    let trimmed = prompt.trim();
    let Some(rest) = trimmed.strip_prefix('/') else {
        return false;
    };
    if rest.starts_with('/') {
        return false;
    }
    let token = rest.split_whitespace().next().unwrap_or("");
    let mut chars = token.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphabetic()
        && chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | ':'))
}

/// Returns whether a turn is a pure leading `/command [args]` control input that defers handoff delivery.
fn is_pure_leading_slash_command(input: &TurnInput) -> bool {
    if !input.attachments.is_empty() || !input.skills.is_empty() {
        return false;
    }
    let trimmed = input.prompt.trim();
    !trimmed.contains('\n') && is_leading_slash_command_prompt(trimmed)
}

/// Builds the `TurnItem::Handoff` timeline divider record for a pending handoff.
fn build_handoff_turn_item(pending: &PendingHandoff) -> TurnItem {
    TurnItem::Handoff {
        id: format!("handoff-{}", pending.handoff_id),
        handoff_id: pending.handoff_id,
        from_instance_id: pending.from_instance_id.clone(),
        from_provider_id: pending.from_provider_id.clone(),
        to_instance_id: pending.to_instance_id.clone(),
        to_provider_id: pending.to_provider_id.clone(),
        strategy: pending.strategy,
        carried_turn_count: pending.carried_turn_count,
        omitted_turn_count: pending.omitted_turn_count,
        created_at: pending.created_at,
    }
}

impl State {
    /// Returns whether `thread_id` has an unconfirmed pending/in-flight handoff, considering an
    /// optional pre-loaded persisted pending handoff ID from SQLite.
    pub(in crate::runtime) fn has_pending_handoff(
        &self,
        thread_id: Uuid,
        db_pending_handoff_id: Option<Uuid>,
    ) -> bool {
        self.pending_handoffs.contains(&thread_id)
            || self.in_flight_handoffs.contains_key(&thread_id)
            || db_pending_handoff_id.is_some_and(|id| !self.confirmed_handoff_ids.contains(&id))
    }

    /// Upserts one `TurnItem::Handoff` onto the active live turn, broadcasts `TurnItemUpserted`,
    /// and enqueues SQLite persistence.
    fn upsert_and_persist_handoff_item(
        &mut self,
        thread_id: Uuid,
        expected_turn_id: Option<Uuid>,
        pending: &PendingHandoff,
    ) {
        let handoff_item = build_handoff_turn_item(pending);
        let recorded = self
            .live_turns
            .get_mut(&thread_id)
            .filter(|live| expected_turn_id.is_none_or(|id| live.turn_id() == id))
            .map(|live| (live.turn_id(), live.upsert_handoff_item(handoff_item)));
        if let Some((turn_id, item)) = recorded {
            self.broadcast_change(thread_id, ThreadChange::TurnItemUpserted { turn_id, item });
            self.enqueue_persist_live_turn(thread_id);
        }
    }

    /// Stages any pending handoff onto a dispatched normal turn (using a pre-loaded SQLite fallback
    /// after restart) and tracks it in-flight until session binding or confirmed completion.
    pub(in crate::runtime) fn consume_pending_handoff_for_dispatch(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        input: &mut TurnInput,
        db_pending_handoff: Option<PendingHandoff>,
    ) {
        if self.compactions.is_any_active(thread_id) || self.compactions.has_queued(thread_id) {
            return;
        }
        let pending = self.pending_handoffs.pop(&thread_id).or_else(|| {
            db_pending_handoff
                .filter(|record| !self.confirmed_handoff_ids.contains(&record.handoff_id))
        });
        let Some(pending) = pending else {
            return;
        };
        if pending.carried_turn_count > 0 && is_pure_leading_slash_command(input) {
            self.pending_handoffs.put(thread_id, pending);
            return;
        }
        self.upsert_and_persist_handoff_item(thread_id, Some(turn_id), &pending);
        if matches!(
            pending.strategy,
            ContextHandoffStrategy::FullSummary | ContextHandoffStrategy::DeltaResume
        ) && !pending.carried_text.is_empty()
        {
            input.handoff_context = Some(pending.carried_text.clone());
        }
        self.in_flight_handoffs
            .insert(thread_id, (turn_id, pending));
    }

    /// Removes and returns an in-flight handoff only when it belongs to `turn_id`.
    fn take_matching_in_flight_handoff(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
    ) -> Option<PendingHandoff> {
        if self
            .in_flight_handoffs
            .get(&thread_id)
            .is_some_and(|(id, _)| *id == turn_id)
        {
            self.in_flight_handoffs
                .remove(&thread_id)
                .map(|(_, pending)| pending)
        } else {
            None
        }
    }

    /// Clears both pending and in-flight handoff state for `thread_id`.
    pub(in crate::runtime) fn clear_thread_handoff_queues(&mut self, thread_id: Uuid) {
        self.pending_handoffs.pop(&thread_id);
        self.in_flight_handoffs.remove(&thread_id);
    }

    /// Atomically binds `native_session_id`, upserts the active cursor at the latest completed
    /// non-compaction turn, and broadcasts `ProviderBindingUpdated`. Carried handoffs remain
    /// in-flight until substantive turn completion so post-bind start failures re-stage cleanly.
    pub(in crate::runtime) fn on_turn_session_bound(
        &mut self,
        thread_id: Uuid,
        _turn_id: Uuid,
        native_session_id: String,
        now_ms: i64,
    ) {
        let bound_session = native_session_id.clone();
        let continuation_identity = self.weak_inner.upgrade().and_then(|inner| {
            let conn = self.connections.get(&thread_id)?;
            inner
                .providers
                .get(conn.provider_launch.spec.provider.as_str())
                .and_then(|adapter| adapter.continuation_identity(&conn.provider_launch))
        });
        self.enqueue_store_write(move |store| {
            store.bind_session_and_upsert_cursor(
                thread_id,
                &bound_session,
                continuation_identity.as_deref(),
                now_ms,
            )
        });
        if let Some(meta) = self.thread_meta.get_mut(&thread_id) {
            meta.native_session_id = Some(native_session_id);
            let change = ThreadChange::ProviderBindingUpdated {
                provider: meta.provider.clone(),
                instance_id: meta.instance_id.clone(),
                instance_display_name: meta.instance_display_name.clone(),
                instance_accent_color: meta.instance_accent_color,
                instance_deleted: false,
                native_session_id: meta.native_session_id.clone(),
            };
            self.broadcast_change(thread_id, change);
        }
    }

    /// Settles an unconfirmed handoff on turn finish (or re-stages it for retry on failure/interrupt)
    /// and advances the active session cursor watermark after every completed substantive turn.
    pub(in crate::runtime) fn settle_turn_handoff_and_cursor_on_finish(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        status: TurnStatus,
        is_compaction_turn: bool,
        now_ms: i64,
    ) {
        if let Some(pending) = self.take_matching_in_flight_handoff(thread_id, turn_id) {
            if status == TurnStatus::Completed {
                self.confirmed_handoff_ids.put(pending.handoff_id, ());
                let handoff_id = pending.handoff_id;
                self.enqueue_store_write(move |store| {
                    store.confirm_handoff_and_advance_cursor(thread_id, turn_id, handoff_id, now_ms)
                });
            } else if !self.pending_handoffs.contains(&thread_id) {
                self.pending_handoffs.put(thread_id, pending);
            }
            return;
        }
        if status == TurnStatus::Completed && !is_compaction_turn {
            self.enqueue_store_write(move |store| {
                store.advance_thread_session_cursor_ordinal(thread_id, turn_id, now_ms)
            });
        }
    }
}
