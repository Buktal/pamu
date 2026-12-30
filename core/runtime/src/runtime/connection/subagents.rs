//! Provider diagnostic notice redaction/bounding and native subagent lifecycle tracking,
//! detached summary persistence, and off-lock disconnection settlement.

use pamu_provider_api::{
    ProviderNotice, SubagentItemDelta, SubagentLifecycleUpdate, SubagentStatus, TurnStatus,
};
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{ThreadChange, TurnItem},
    redaction::redact_secrets_with_values,
    runtime::{
        dispatch::DeferredReceiveAction,
        state::{RuntimeInner, State, TrackedSubagentState},
    },
    turn::{subagent::subagent_item_identity, terminal::truncate_utf8_head},
};

use super::MAX_PROVIDER_NOTICE_DETAIL_BYTES;

/// Maximum UTF-8 byte length retained on notice entity names (such as MCP server names).
const MAX_PROVIDER_NOTICE_NAME_BYTES: usize = 128;

/// Maximum UTF-8 byte length retained on sanitized server origin URLs in notices.
const MAX_PROVIDER_NOTICE_URL_BYTES: usize = 256;

/// Maximum unsynced server names included in a remote MCP isolation notice.
const MAX_PROVIDER_NOTICE_LIST_ITEMS: usize = 16;

/// Redacts secrets from `raw`, trims whitespace, and caps output to `max_bytes` UTF-8 bytes.
fn sanitize_notice_text(raw: &str, known_secrets: &[String], max_bytes: usize) -> String {
    let redacted = redact_secrets_with_values(raw.trim(), known_secrets);
    let (bounded, _) = truncate_utf8_head(&redacted, max_bytes);
    bounded
}

/// Scrubs known credentials and bounds verbose upstream detail strings on a `ProviderNotice`.
pub(in crate::runtime) fn sanitize_provider_notice(
    notice: ProviderNotice,
    known_secrets: &[String],
) -> ProviderNotice {
    match notice {
        ProviderNotice::ModelCatalogRefreshFailed { detail } => {
            ProviderNotice::ModelCatalogRefreshFailed {
                detail: sanitize_notice_text(
                    &detail,
                    known_secrets,
                    MAX_PROVIDER_NOTICE_DETAIL_BYTES,
                ),
            }
        }
        ProviderNotice::FollowupDispatchFailed { detail } => {
            ProviderNotice::FollowupDispatchFailed {
                detail: sanitize_notice_text(
                    &detail,
                    known_secrets,
                    MAX_PROVIDER_NOTICE_DETAIL_BYTES,
                ),
            }
        }
        ProviderNotice::ExternalMcpRegistrationFailed {
            server_name,
            detail,
        } => ProviderNotice::ExternalMcpRegistrationFailed {
            server_name: sanitize_notice_text(
                &server_name,
                known_secrets,
                MAX_PROVIDER_NOTICE_NAME_BYTES,
            ),
            detail: sanitize_notice_text(&detail, known_secrets, MAX_PROVIDER_NOTICE_DETAIL_BYTES),
        },
        ProviderNotice::ExternalMcpTransportUnsupported {
            server_name,
            transport,
        } => ProviderNotice::ExternalMcpTransportUnsupported {
            server_name: sanitize_notice_text(
                &server_name,
                known_secrets,
                MAX_PROVIDER_NOTICE_NAME_BYTES,
            ),
            transport: sanitize_notice_text(
                &transport,
                known_secrets,
                MAX_PROVIDER_NOTICE_NAME_BYTES,
            ),
        },
        ProviderNotice::RemoteMcpIsolationNotice {
            server_url,
            unsynced_servers,
        } => ProviderNotice::RemoteMcpIsolationNotice {
            server_url: sanitize_notice_text(
                &server_url,
                known_secrets,
                MAX_PROVIDER_NOTICE_URL_BYTES,
            ),
            unsynced_servers: unsynced_servers
                .into_iter()
                .take(MAX_PROVIDER_NOTICE_LIST_ITEMS)
                .map(|name| {
                    sanitize_notice_text(&name, known_secrets, MAX_PROVIDER_NOTICE_NAME_BYTES)
                })
                .filter(|name| !name.is_empty())
                .collect(),
        },
        other => other,
    }
}

/// Broadcasts and persists one detached subagent summary item after off-lock SQLite merge.
pub(super) async fn persist_detached_subagent_item(
    runtime: &RuntimeInner,
    thread_id: Uuid,
    turn_id: Uuid,
    item: TurnItem,
    now_ms: i64,
) -> Result<(), RuntimeError> {
    let persist = {
        let mut state = runtime.state.lock().await;
        if state.deleting_threads.contains(&thread_id) {
            return Ok(());
        }
        state.flush_pending_deltas(thread_id);
        let seq = state.broadcast_change(
            thread_id,
            ThreadChange::TurnItemUpserted {
                turn_id,
                item: item.clone(),
            },
        );
        state.enqueue_store_write(move |store| {
            store.upsert_turn_item(thread_id, turn_id, &item, seq, now_ms)
        });
        state.take_persist_batch()
    };
    persist.finish(runtime).await
}

/// Settles any non-terminal subagent items drained from a disconnecting or torn-down connection
/// without holding `Mutex<State>` across SQLite I/O.
pub(in crate::runtime) async fn settle_drained_connection_subagents(
    runtime: &RuntimeInner,
    thread_id: Uuid,
    entries: Vec<(Uuid, String, SubagentStatus)>,
    now_ms: i64,
) {
    if entries.is_empty() {
        return;
    }
    let loaded = runtime
        .store
        .read(move |store| {
            let mut updated = Vec::new();
            for (turn_id, native_subagent_id, tracked_status) in entries {
                let (_, item_id) = subagent_item_identity(turn_id, &native_subagent_id);
                let Some(mut item) = store.load_turn_item(thread_id, turn_id, &item_id)? else {
                    continue;
                };
                if let TurnItem::SubagentSummary {
                    status,
                    can_cancel,
                    ended_at,
                    trace_items,
                    ..
                } = &mut item
                {
                    if status.is_terminal() {
                        continue;
                    }
                    *status = if tracked_status == SubagentStatus::Idle {
                        SubagentStatus::Completed
                    } else {
                        SubagentStatus::Interrupted
                    };
                    *can_cancel = false;
                    if ended_at.is_none() {
                        *ended_at = Some(now_ms);
                    }
                    crate::turn::subagent::settle_open_subagent_trace_items(trace_items, *status);
                }
                updated.push((turn_id, item));
            }
            Ok(updated)
        })
        .await;
    let Ok(items) = loaded else {
        return;
    };
    if items.is_empty() {
        return;
    }
    let persist = {
        let mut state = runtime.state.lock().await;
        if state.deleting_threads.contains(&thread_id) {
            return;
        }
        for (turn_id, item) in items {
            let seq = state.broadcast_change(
                thread_id,
                ThreadChange::TurnItemUpserted {
                    turn_id,
                    item: item.clone(),
                },
            );
            state.enqueue_store_write(move |store| {
                store.upsert_turn_item(thread_id, turn_id, &item, seq, now_ms)
            });
        }
        state.take_persist_batch()
    };
    let _ = persist.finish(runtime).await;
}

impl State {
    /// Projects one incoming `SubagentLifecycleUpdate` directly onto `TurnItem::SubagentSummary`
    /// and tracks live non-terminal subagent activity on the owning connection for keep-alive.
    pub(in crate::runtime) fn receive_subagent_lifecycle(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        update: SubagentLifecycleUpdate,
        now_ms: i64,
    ) -> DeferredReceiveAction {
        if let Some(conn) = self.connections.get_mut(&thread_id) {
            if update.status.is_terminal() {
                conn.subagent_states.remove(&update.native_subagent_id);
            } else {
                conn.subagent_states.insert(
                    update.native_subagent_id.clone(),
                    TrackedSubagentState {
                        turn_id,
                        status: update.status,
                        can_cancel: update.status.is_active() && update.can_cancel,
                    },
                );
            }
        }
        let known_secrets = self.active_secret_values(thread_id).to_vec();
        if let Some(live) = self
            .live_turns
            .get_mut(&thread_id)
            .filter(|live| live.turn_id() == turn_id)
        {
            let item = live.upsert_subagent_summary(&update, &known_secrets, now_ms);
            self.upsert_turn_item_and_persist(thread_id, turn_id, item);
            return DeferredReceiveAction::None;
        }
        DeferredReceiveAction::UpsertDetachedSubagentLifecycle {
            thread_id,
            turn_id,
            update,
            known_secrets,
            now_ms,
        }
    }

    /// Projects one incoming `SubagentItemDelta` onto its parent `TurnItem::SubagentSummary` card.
    pub(in crate::runtime) fn receive_subagent_item_delta(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        delta: SubagentItemDelta,
        now_ms: i64,
    ) -> DeferredReceiveAction {
        if let Some(conn) = self.connections.get_mut(&thread_id) {
            conn.subagent_states
                .entry(delta.native_subagent_id.clone())
                .or_insert(TrackedSubagentState {
                    turn_id,
                    status: SubagentStatus::Running,
                    can_cancel: false,
                });
        }
        let known_secrets = self.active_secret_values(thread_id).to_vec();
        if let Some(live) = self
            .live_turns
            .get_mut(&thread_id)
            .filter(|live| live.turn_id() == turn_id)
        {
            let item = live.update_subagent_step_summary(&delta, &known_secrets, now_ms);
            self.upsert_turn_item_and_persist(thread_id, turn_id, item);
            return DeferredReceiveAction::None;
        }
        DeferredReceiveAction::UpsertDetachedSubagentDelta {
            thread_id,
            turn_id,
            delta,
            known_secrets,
            now_ms,
        }
    }

    /// Synchronizes connection subagent keep-alive entries after a parent turn settles.
    pub(in crate::runtime) fn settle_turn_subagent_tracking(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        terminal_status: TurnStatus,
    ) {
        if let Some(conn) = self.connections.get_mut(&thread_id) {
            conn.subagent_states.retain(|_, state| {
                state.turn_id != turn_id
                    || (state.status == SubagentStatus::Idle
                        && terminal_status == TurnStatus::Completed)
            });
        }
    }

    /// Drains tracked non-terminal subagent entries from `thread_id`'s connection for off-lock settlement.
    pub(in crate::runtime) fn drain_connection_subagents(
        &mut self,
        thread_id: Uuid,
    ) -> Vec<(Uuid, String, SubagentStatus)> {
        self.connections
            .get_mut(&thread_id)
            .map(|conn| {
                conn.subagent_states
                    .drain()
                    .map(|(native_id, state)| (state.turn_id, native_id, state.status))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Returns whether `thread_id` has an active (`pending`/`running`/`waiting`) native subagent.
    pub(in crate::runtime) fn has_active_subagents(&self, thread_id: Uuid) -> bool {
        self.connections.get(&thread_id).is_some_and(|conn| {
            conn.subagent_states
                .values()
                .any(|state| state.status.is_active())
        })
    }
}
