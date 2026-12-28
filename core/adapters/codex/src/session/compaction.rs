//! Codex app-server compaction lifecycle and context token usage reporting helpers.

use serde_json::{Value, json};
use uuid::Uuid;

use pamu_adapter_support::turn::{TurnDriver, build_compaction_rejection_events};
use pamu_provider_api::ProviderEvent;

use crate::events;

use super::runner::{Session, Turn};

impl Session {
    /// Starts native context compaction via `thread/compact/start` on the bound Codex thread.
    pub(super) async fn compact(&mut self, turn_id: Uuid) -> Result<(), String> {
        if self.turn.is_some() {
            for event in build_compaction_rejection_events(
                turn_id,
                "Codex already has an active turn; cannot compact context concurrently",
            ) {
                let _ = self.emit(event).await;
            }
            return Ok(());
        }
        self.emit(ProviderEvent::SessionBound {
            turn_id,
            native_session_id: self.native_session_id.clone(),
        })
        .await?;
        let start_request = self
            .peer
            .send(
                "thread/compact/start",
                json!({ "threadId": self.native_session_id }),
            )
            .await?;
        self.turn = Some(Turn::new(
            TurnDriver::new_compaction(turn_id),
            start_request,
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
        let Some(usage) = events::parse_codex_token_usage(params) else {
            return Ok(());
        };
        let event = match self.turn.as_mut() {
            Some(turn) => turn.driver.record_context_usage(usage),
            None => Some(ProviderEvent::ContextUsageUpdated {
                turn_id: None,
                usage,
            }),
        };
        if let Some(ev) = event {
            self.emit(ev).await?;
        }
        Ok(())
    }

    /// Emits `CompactionStarted` when a Codex `contextCompaction` item begins.
    pub(super) async fn start_compaction_item(&mut self) -> Result<(), String> {
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.begin_compaction());
        if let Some(ev) = event {
            self.emit(ev).await?;
        }
        Ok(())
    }

    /// Emits `CompactionCompleted` once when a Codex `contextCompaction` item or `thread/compacted` settles.
    pub(super) async fn complete_compaction_item(&mut self, item: &Value) -> Result<(), String> {
        let summary = events::extract_compaction_summary(item);
        let events = self
            .turn
            .as_mut()
            .map(|turn| turn.driver.complete_compaction(summary, None))
            .unwrap_or_default();
        for ev in events {
            self.emit(ev).await?;
        }
        Ok(())
    }
}
