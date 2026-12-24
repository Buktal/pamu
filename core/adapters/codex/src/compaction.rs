//! Codex app-server compaction lifecycle and context token usage reporting helpers
//! kept alongside `session.rs` to maintain clean module size bounds.

use serde_json::{Value, json};
use uuid::Uuid;

use pamu_adapter_support::{failure::build_provider_failure, turn::TurnDriver};
use pamu_provider_api::{CompactionTrigger, ProviderEvent, TurnStatus};

use crate::events;

use super::session::{Session, Turn};

impl Session {
    /// Starts native context compaction via `thread/compact/start` on the bound Codex thread.
    pub(super) async fn compact(&mut self, turn_id: Uuid) -> Result<(), String> {
        if self.turn.is_some() {
            let message =
                "Codex already has an active turn; cannot compact context concurrently".to_string();
            let failure = build_provider_failure(None, None, message.clone(), None);
            let _ = self
                .emit(ProviderEvent::CompactionFailed {
                    turn_id,
                    message: message.clone(),
                })
                .await;
            let _ = self
                .emit(ProviderEvent::TurnFinished {
                    turn_id,
                    status: TurnStatus::Failed,
                    error: Some(message),
                    failure: Some(failure),
                })
                .await;
            return Ok(());
        }
        self.emit(ProviderEvent::SessionBound {
            turn_id,
            native_session: self.native_session.clone(),
        })
        .await?;
        let start_request = self
            .peer
            .send(
                "thread/compact/start",
                json!({ "threadId": self.native_session }),
            )
            .await?;
        self.turn = Some(Turn::new(
            TurnDriver::new(turn_id),
            start_request,
            true,
            None,
        ));
        Ok(())
    }

    /// Handles `thread/tokenUsage/updated`, filtering 0-token and in-flight compaction noise
    /// while computing cumulative per-turn non-overlapping token deltas for usage telemetry.
    pub(super) async fn handle_token_usage_updated(
        &mut self,
        params: &Value,
    ) -> Result<(), String> {
        let (total_snap, last_snap) = events::parse_codex_usage_snapshots(params);
        if let Some(total) = total_snap {
            let delta = match self.last_total_usage {
                Some(prev) => total.saturating_sub(prev),
                None => total,
            };
            self.last_total_usage = Some(total);
            if !delta.is_zero()
                && let Some(turn) = self.turn.as_mut()
            {
                turn.accumulated_usage.add_assign(delta);
            }
        } else if let Some(last) = last_snap
            && let Some(turn) = self.turn.as_mut()
        {
            turn.accumulated_usage.add_assign(last);
        }
        if let Some(model) = params["tokenUsage"]["model"]
            .as_str()
            .or_else(|| params["model"].as_str())
            .map(str::trim)
            .filter(|m| !m.is_empty())
            && let Some(turn) = self.turn.as_mut()
        {
            turn.observed_model_id = Some(model.to_string());
        }
        if self.turn.as_ref().is_some_and(|t| t.compaction_active) {
            return Ok(());
        }
        let Some(usage) = events::parse_codex_token_usage(params) else {
            return Ok(());
        };
        let turn_id = self.turn.as_mut().map(|t| {
            t.last_context_usage = Some(usage);
            t.driver.id()
        });
        self.emit(ProviderEvent::ContextUsageUpdated { turn_id, usage })
            .await
    }

    /// Emits `CompactionStarted` when a Codex `contextCompaction` item begins.
    pub(super) async fn start_compaction_item(&mut self) -> Result<(), String> {
        let Some(turn) = self.turn.as_mut() else {
            return Ok(());
        };
        turn.compaction_active = true;
        // Clear any pre-compaction context usage so completion only reports a fresh post-compaction reading.
        turn.last_context_usage = None;
        if turn.compaction_started {
            return Ok(());
        }
        turn.compaction_started = true;
        turn.compaction_settled = false;
        let turn_id = turn.driver.id();
        let trigger = if turn.is_compaction {
            CompactionTrigger::Manual
        } else {
            CompactionTrigger::Auto
        };
        self.emit(ProviderEvent::CompactionStarted { turn_id, trigger })
            .await
    }

    /// Emits `CompactionCompleted` once when a Codex `contextCompaction` item or `thread/compacted` settles.
    pub(super) async fn complete_compaction_item(&mut self, item: &Value) -> Result<(), String> {
        let Some(turn) = self.turn.as_mut() else {
            return Ok(());
        };
        turn.compaction_active = false;
        if turn.compaction_settled {
            return Ok(());
        }
        let turn_id = turn.driver.id();
        let need_start = !turn.compaction_started;
        let trigger = if turn.is_compaction {
            CompactionTrigger::Manual
        } else {
            CompactionTrigger::Auto
        };
        turn.compaction_started = true;
        turn.compaction_settled = true;
        // If compaction settled without an earlier start frame, `last_context_usage` is pre-compaction
        // and must not be re-emitted as fresh post-compaction usage.
        let usage = if need_start {
            turn.last_context_usage = None;
            None
        } else {
            turn.last_context_usage
        };
        let summary = events::extract_compaction_summary(item);
        if need_start {
            self.emit(ProviderEvent::CompactionStarted { turn_id, trigger })
                .await?;
        }
        self.emit(ProviderEvent::CompactionCompleted {
            turn_id,
            summary,
            usage,
        })
        .await
    }
}
