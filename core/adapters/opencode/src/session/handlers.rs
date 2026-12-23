//! Turn item, tool lifecycle, compaction, context-usage, and interaction state handlers
//! for an active OpenCode 2.x session.

use serde_json::Value;
use uuid::Uuid;

use pamu_adapter_support::turn::{ToolCallCompletion, ToolCallStart, append_bounded_utf8};
use pamu_provider_api::{CompactionTrigger, Interaction, InteractionRequest, ProviderEvent};

use super::{Session, dispatch::parse_opencode_context_usage};
use crate::interaction::PendingRequest;

/// Hard UTF-8 byte ceiling retained for an active turn's compaction summary buffer (64 KiB).
pub(crate) const MAX_COMPACTION_SUMMARY_BYTES: usize = 64 * 1024;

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
        let Some(turn) = self.turn.as_mut() else {
            return Ok(());
        };
        if turn.compaction_started && !turn.compaction_settled {
            return Ok(());
        }
        turn.compaction_started = true;
        turn.compaction_settled = false;
        let turn_id = turn.driver.id();
        self.emit(ProviderEvent::CompactionStarted { turn_id, trigger })
            .await
    }

    /// Emits `CompactionCompleted` once for the active compaction cycle, combining optional summary and usage.
    pub(super) async fn settle_compaction_completed(&mut self, data: &Value) -> Result<(), String> {
        let Some(turn) = self.turn.as_mut() else {
            return Ok(());
        };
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
        let explicit_summary = data["summary"]
            .as_str()
            .or_else(|| data["text"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| {
                let mut bounded = String::new();
                append_bounded_utf8(&mut bounded, s, MAX_COMPACTION_SUMMARY_BYTES);
                bounded
            });
        let summary = explicit_summary.or_else(|| {
            let trimmed = turn.compaction_summary.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        });
        let usage = parse_opencode_context_usage(data).or(turn.last_context_usage);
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

    /// Emits `CompactionFailed` once for the active compaction cycle.
    pub(super) async fn settle_compaction_failed(&mut self, message: String) -> Result<(), String> {
        let Some(turn) = self.turn.as_mut() else {
            return Ok(());
        };
        if turn.compaction_settled {
            return Ok(());
        }
        let turn_id = turn.driver.id();
        turn.compaction_started = true;
        turn.compaction_settled = true;
        self.emit(ProviderEvent::CompactionFailed { turn_id, message })
            .await
    }

    /// Parses positive context usage from an OpenCode SSE data object and emits `ContextUsageUpdated`.
    pub(super) async fn maybe_emit_context_usage(&mut self, data: &Value) -> Result<(), String> {
        let Some(usage) = parse_opencode_context_usage(data) else {
            return Ok(());
        };
        let turn_id = self.turn.as_mut().map(|t| {
            t.last_context_usage = Some(usage);
            t.driver.id()
        });
        self.emit(ProviderEvent::ContextUsageUpdated { turn_id, usage })
            .await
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
        if let Some(turn) = self.turn.as_mut()
            && turn.is_compaction
        {
            if delta {
                append_bounded_utf8(
                    &mut turn.compaction_summary,
                    text,
                    MAX_COMPACTION_SUMMARY_BYTES,
                );
            } else if !text.trim().is_empty() {
                turn.compaction_summary.clear();
                append_bounded_utf8(
                    &mut turn.compaction_summary,
                    text,
                    MAX_COMPACTION_SUMMARY_BYTES,
                );
            }
            return Ok(());
        }
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.push_text(key, text, delta));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Appends or reconciles a reasoning block with a 32 KiB dedup tracking bound and forwards `ReasoningDelta`.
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
