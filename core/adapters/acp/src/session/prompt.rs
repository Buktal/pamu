//! ACP v1 prompt and compaction turn dispatch, prompt block assembly, and turn settlement.

use std::sync::atomic::Ordering;

use agent_client_protocol::v1::{
    self,
    schema::{ContentBlock, ImageContent, StopReason},
};
use uuid::Uuid;

use pamu_adapter_support::{
    attachments::prepare_prompt_attachments_async, session, skills::format_invoked_skill_pointers,
    turn::NativeOutcome,
};
use pamu_provider_api::{CompactionTrigger, ProviderEvent, TurnInput, TurnStatus};

use crate::{
    events::{self, Turn},
    flavor::{ACP_MAX_INLINE_IMAGE_BYTES, ACP_MAX_INLINE_TOTAL_BYTES},
    session_config::reject_compact_turn,
};

use super::state::AcpConversation;

impl AcpConversation {
    /// Handles `ProviderCommand::Start`; returns `Ok(false)` when the subprocess is already dead.
    pub(super) async fn handle_start(
        &mut self,
        turn_id: Uuid,
        turn_input: TurnInput,
    ) -> Result<bool, agent_client_protocol::Error> {
        if self.turn.is_some() {
            return Err(agent_client_protocol::Error::internal_error());
        }
        if self.dead.load(Ordering::Acquire) {
            // Process already dead: send no more prompts to the stale session; disconnect settles the turn.
            return Ok(false);
        }
        self.ensure_session_open().await?;
        if let Err(error) = self.apply_turn_settings(&turn_input).await {
            session::emit(
                &self.events,
                "ACP",
                ProviderEvent::TurnFinished {
                    turn_id,
                    status: TurnStatus::Failed,
                    error: Some(error),
                    failure: None,
                },
            )
            .await
            .map_err(|_| agent_client_protocol::Error::internal_error())?;
            return Ok(true);
        }

        let native_session_id = self
            .session
            .as_ref()
            .expect("session was just opened")
            .session_id()
            .to_string();
        session::emit(
            &self.events,
            "ACP",
            ProviderEvent::SessionBound {
                turn_id,
                native_session_id,
            },
        )
        .await
        .map_err(|_| agent_client_protocol::Error::internal_error())?;

        let blocks =
            build_acp_prompt_blocks(&turn_input, self.supports_vision, &*self.flavor).await;
        self.session
            .as_mut()
            .expect("session was just opened")
            .send_prompt_blocks(blocks)?;
        self.turn = Some(Turn::new(turn_id));
        Ok(true)
    }

    /// Handles `ProviderCommand::Compact`: honestly rejects when the ACP peer did not advertise
    /// `/compact`, or dispatches `/compact [instructions]` with structured compaction events.
    pub(super) async fn handle_compact(
        &mut self,
        turn_id: Uuid,
        custom_instructions: Option<String>,
    ) -> Result<bool, agent_client_protocol::Error> {
        if self.turn.is_some() {
            return Err(agent_client_protocol::Error::internal_error());
        }
        if self.dead.load(Ordering::Acquire) {
            return Ok(false);
        }
        let was_open = self.session.is_some();
        self.ensure_session_open().await?;
        if !was_open
            && !self.negotiated.compact
            && !self.saw_available_commands
            && !self.settle_compact_capability_after_open().await?
        {
            return Ok(false);
        }
        if !self.negotiated.compact {
            return reject_compact_turn(
                &self.events,
                turn_id,
                "Current ACP agent does not advertise context compaction support".to_string(),
            )
            .await;
        }
        let desired_model = self.desired_model_id.clone();
        let desired_effort = self.desired_effort.clone();
        if let Err(error) = self
            .apply_session_settings(
                self.active_permission_mode,
                desired_model.as_deref(),
                desired_effort.as_deref(),
            )
            .await
        {
            return reject_compact_turn(&self.events, turn_id, error).await;
        }

        let native_session_id = self
            .session
            .as_ref()
            .expect("session was just opened")
            .session_id()
            .to_string();
        session::emit(
            &self.events,
            "ACP",
            ProviderEvent::SessionBound {
                turn_id,
                native_session_id,
            },
        )
        .await
        .map_err(|_| agent_client_protocol::Error::internal_error())?;

        let mut turn = Turn::new_compaction(turn_id);
        let mut startup_events = Vec::new();
        turn.ensure_started(&mut startup_events);
        startup_events.push(ProviderEvent::CompactionStarted {
            turn_id,
            trigger: CompactionTrigger::Manual,
        });
        for event in startup_events {
            session::emit(&self.events, "ACP", event)
                .await
                .map_err(|_| agent_client_protocol::Error::internal_error())?;
        }

        let prompt = build_acp_compact_prompt(
            custom_instructions.as_deref(),
            self.negotiated.compact_custom_instructions,
        );
        self.session
            .as_mut()
            .expect("session was just opened")
            .send_prompt_blocks(vec![ContentBlock::from(prompt)])?;
        self.turn = Some(turn);
        Ok(true)
    }

    /// Settles the active turn when `session/prompt` completes, fails, or is cancelled.
    pub(super) async fn handle_prompt_response(
        &mut self,
        result: Result<v1::schema::PromptResponse, agent_client_protocol::Error>,
    ) -> Result<bool, agent_client_protocol::Error> {
        let Some(mut current) = self.turn.take() else {
            return Ok(true);
        };
        for (_, interaction) in self.pending.drain() {
            let _ = interaction.cancel();
        }
        let mut closing_events = Vec::new();
        current.close_active_reasoning(&mut closing_events);
        for closing_event in closing_events {
            session::emit(&self.events, "ACP", closing_event)
                .await
                .map_err(|_| agent_client_protocol::Error::internal_error())?;
        }
        let turn_id = current.driver.id();
        let cost_delta = current.observed_cumulative_cost_usd.and_then(|cum| {
            let delta = (cum - self.last_cumulative_cost_usd).max(0.0);
            if cum > self.last_cumulative_cost_usd {
                self.last_cumulative_cost_usd = cum;
            }
            (delta > 0.0).then_some(delta)
        });
        let observed_model = self
            .applied_model_id
            .clone()
            .or_else(|| self.default_model_id.clone());

        let (outcome, failure) = match result {
            Ok(response) => {
                let outcome = match response.stop_reason {
                    StopReason::Cancelled => NativeOutcome::Interrupted,
                    _ => NativeOutcome::Completed,
                };
                (outcome, None)
            }
            Err(_) if self.dead.load(Ordering::Acquire) => {
                // In-flight request failure caused by process death: let Disconnected rule the turn failed.
                return Ok(false);
            }
            Err(error) => {
                let structured = events::classify_acp_provider_failure(&error);
                let summary = structured.summary.clone();
                (NativeOutcome::Failed(summary), Some(structured))
            }
        };
        if let Some(usage_report) = current
            .observed_token_usage
            .into_report(observed_model, cost_delta)
        {
            session::emit(
                &self.events,
                "ACP",
                ProviderEvent::TurnUsageRecorded {
                    turn_id,
                    usage: usage_report,
                },
            )
            .await
            .map_err(|_| agent_client_protocol::Error::internal_error())?;
        }
        if current.is_compaction {
            let turn_id = current.driver.id();
            let compaction_event = match &outcome {
                NativeOutcome::Completed => {
                    let trimmed = current.compaction_summary.trim();
                    let summary = (!trimmed.is_empty()).then(|| trimmed.to_string());
                    ProviderEvent::CompactionCompleted {
                        turn_id,
                        summary,
                        usage: None,
                    }
                }
                NativeOutcome::Interrupted => ProviderEvent::CompactionFailed {
                    turn_id,
                    message: "Context compaction cancelled".into(),
                },
                NativeOutcome::Failed(msg) => ProviderEvent::CompactionFailed {
                    turn_id,
                    message: msg.clone(),
                },
            };
            session::emit(&self.events, "ACP", compaction_event)
                .await
                .map_err(|_| agent_client_protocol::Error::internal_error())?;
        }
        let finished = current.driver.finish_with_failure(outcome, failure);
        session::emit(&self.events, "ACP", finished)
            .await
            .map_err(|_| agent_client_protocol::Error::internal_error())?;
        Ok(true)
    }
}

/// Formats the ACP `/compact` slash prompt, appending trimmed instructions only when advertised.
fn build_acp_compact_prompt(
    custom_instructions: Option<&str>,
    supports_custom_instructions: bool,
) -> String {
    if supports_custom_instructions
        && let Some(instructions) = custom_instructions
            .map(str::trim)
            .filter(|text| !text.is_empty())
    {
        return format!("/compact {instructions}");
    }
    "/compact".to_string()
}

/// Builds ACP prompt blocks with optional flavor-escaped handoff context, attachments, and skill pointers.
async fn build_acp_prompt_blocks(
    input: &TurnInput,
    supports_image: bool,
    flavor: &dyn crate::flavor::AcpFlavor,
) -> Vec<ContentBlock> {
    let prepared = prepare_prompt_attachments_async(
        input.prompt.clone(),
        input.attachments.clone(),
        supports_image,
        ACP_MAX_INLINE_IMAGE_BYTES,
        ACP_MAX_INLINE_TOTAL_BYTES,
    )
    .await;
    let handoff = input
        .handoff_context
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty());
    let skill_notes = format_invoked_skill_pointers(&input.skills);
    let prompt_text = if skill_notes.is_empty() {
        prepared.prompt_text
    } else if prepared.prompt_text.is_empty() {
        skill_notes.join("\n")
    } else {
        format!("{}\n\n{}", prepared.prompt_text, skill_notes.join("\n"))
    };

    let mut blocks =
        Vec::with_capacity(usize::from(handoff.is_some()) + 1 + prepared.inline_images.len());
    if let Some(ctx) = handoff {
        let escaped = flavor.escape_handoff_context(ctx);
        blocks.push(ContentBlock::from(format!("{escaped}\n\n")));
    }
    if !prompt_text.is_empty() || blocks.is_empty() {
        blocks.push(ContentBlock::from(prompt_text));
    }
    for image in prepared.inline_images {
        blocks.push(ContentBlock::Image(ImageContent::new(
            image.base64,
            image.mime_type,
        )));
    }
    blocks
}
