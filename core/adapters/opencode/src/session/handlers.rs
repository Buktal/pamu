//! Turn item, tool lifecycle, compaction, context-usage, and interaction state handlers
//! for an active OpenCode 2.x session.

use serde_json::Value;
use uuid::Uuid;

use pamu_adapter_support::turn::{ToolCallCompletion, ToolCallStart};
use pamu_provider_api::{CompactionTrigger, Interaction, InteractionRequest, ProviderEvent};

use super::{dispatch::parse_opencode_context_usage, state::Session};
use crate::interaction::PendingRequest;

impl Session {
    /// Registers a pending interaction on the active turn and emits `InteractionOpened` once per native ID.
    pub(super) async fn open_interaction(
        &mut self,
        interaction: Interaction,
        pending: PendingRequest,
        child_ctx: Option<(Uuid, &str)>,
    ) -> Result<(), String> {
        let Some(turn) = self.turn.as_ref() else {
            return Ok(());
        };
        if turn.driver.is_stopping()
            || turn
                .driver
                .find_request_where(|r| r.id == pending.id)
                .is_some()
        {
            return Ok(());
        }
        let turn_id = turn.driver.id();
        let request_id = Uuid::new_v4();
        let (subagent_origin, waiting_event) = match child_ctx {
            Some((tid, child_id)) => match self
                .subagents
                .begin_child_interaction(tid, child_id, request_id)
            {
                Some((origin, ev)) => (Some(origin), Some(ev)),
                None => (None, None),
            },
            None => (None, None),
        };
        if let Some(ev) = waiting_event {
            self.emit(ev).await?;
        }
        let request = InteractionRequest {
            id: request_id,
            turn_id,
            interaction,
            subagent_origin,
            generation_id: None,
            action_id: None,
        };
        if let Some(turn) = self.turn.as_mut() {
            turn.driver.open_request(request.id, pending);
        }
        self.emit(ProviderEvent::InteractionOpened { request })
            .await
    }

    /// Emits `ToolCallStarted` on first sighting of a tool call ID and tracks its classification.
    pub(super) async fn on_tool_started(&mut self, desc: ToolCallStart) -> Result<(), String> {
        self.started().await?;
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.start_tool(desc));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Emits `ToolCallUpdated` with full input/title/command once arguments arrive (or starts if unseen).
    pub(super) async fn on_tool_called(&mut self, desc: ToolCallStart) -> Result<(), String> {
        self.started().await?;
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.start_or_update_tool(desc));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Emits `ToolCallOutputDelta` for incremental tool progress output.
    pub(super) async fn on_tool_progress(
        &mut self,
        call_id: &str,
        chunk: String,
    ) -> Result<(), String> {
        self.started().await?;
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.push_tool_output_delta(call_id, &chunk));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Emits `ToolCallCompleted` once per tool call ID.
    pub(super) async fn on_tool_completed(
        &mut self,
        done: ToolCallCompletion,
    ) -> Result<(), String> {
        self.started().await?;
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.complete_tool(done));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Emits `CompactionStarted` once for the active turn's compaction cycle.
    pub(super) async fn mark_compaction_started(
        &mut self,
        trigger: CompactionTrigger,
    ) -> Result<(), String> {
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.begin_compaction_with_trigger(trigger));
        if let Some(ev) = event {
            self.emit(ev).await?;
        }
        Ok(())
    }

    /// Emits `CompactionCompleted` once for the active compaction cycle, combining optional summary and usage.
    pub(super) async fn settle_compaction_completed(&mut self, data: &Value) -> Result<(), String> {
        let explicit_summary = data["summary"]
            .as_str()
            .or_else(|| data["text"].as_str())
            .map(str::to_string);
        let explicit_usage = parse_opencode_context_usage(data);
        let events = self
            .turn
            .as_mut()
            .map(|turn| {
                turn.driver
                    .complete_compaction(explicit_summary, explicit_usage)
            })
            .unwrap_or_default();
        for ev in events {
            self.emit(ev).await?;
        }
        Ok(())
    }

    /// Emits `CompactionFailed` once for the active compaction cycle.
    pub(super) async fn settle_compaction_failed(&mut self, message: String) -> Result<(), String> {
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.fail_compaction(message));
        if let Some(ev) = event {
            self.emit(ev).await?;
        }
        Ok(())
    }

    /// Parses positive context usage from an OpenCode SSE data object and emits `ContextUsageUpdated`.
    /// Set `allow_during_compaction` only for authoritative session-level post-compaction usage frames.
    pub(super) async fn maybe_emit_context_usage(
        &mut self,
        data: &Value,
        allow_during_compaction: bool,
    ) -> Result<(), String> {
        let Some(usage) = parse_opencode_context_usage(data) else {
            return Ok(());
        };
        let event = match self.turn.as_mut() {
            Some(turn) if allow_during_compaction => {
                turn.driver.record_compaction_context_usage(usage)
            }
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

    /// Appends or reconciles an assistant text block and forwards `TextDelta`, or captures summary during compaction.
    pub(super) async fn push_text(
        &mut self,
        key: &str,
        text: &str,
        delta: bool,
    ) -> Result<(), String> {
        if text.is_empty() {
            return Ok(());
        }
        self.started().await?;
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.push_text(key, text, delta));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Appends or reconciles a reasoning block with a 64 KiB dedup tracking bound and forwards `ReasoningDelta`.
    pub(super) async fn push_reasoning(
        &mut self,
        item_id: &str,
        text: &str,
        delta: bool,
    ) -> Result<(), String> {
        if text.is_empty() {
            return Ok(());
        }
        self.started().await?;
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.push_reasoning(item_id, text, delta));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Emits `ReasoningCompleted` once for a finished reasoning block.
    pub(super) async fn complete_reasoning(&mut self, item_id: &str) -> Result<(), String> {
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.complete_reasoning(item_id));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }
}
