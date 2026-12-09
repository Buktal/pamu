//! Codex native history injection (`thread/inject_items`) with explicit RPC-error inline downgrade
//! and uncertain-delivery (timeout/disconnect) duplicate-injection guard.

use std::time::Duration;

use pamu_provider_api::{
    HistoryInjectionItem, HistoryInjectionOutcome, HistoryInjectionRole, ProviderEvent,
};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::session::Session;

/// Bounded wall-clock deadline for one `thread/inject_items` JSON-RPC request.
const INJECT_HISTORY_TIMEOUT: Duration = Duration::from_secs(10);

/// Serializes Pamu `HistoryInjectionItem` records into Codex `thread/inject_items` wire parameters.
pub(crate) fn build_inject_items_params(
    native_session: &str,
    items: &[HistoryInjectionItem],
) -> Value {
    let wire_items: Vec<Value> = items
        .iter()
        .map(|item| {
            let role = match item.role {
                HistoryInjectionRole::System => "system",
                HistoryInjectionRole::User => "user",
                HistoryInjectionRole::Assistant => "assistant",
            };
            json!({
                "type": "message",
                "role": role,
                "content": [{
                    "type": "input_text",
                    "text": item.content,
                }],
            })
        })
        .collect();
    json!({
        "threadId": native_session,
        "items": wire_items,
    })
}

impl Session {
    /// Injects deterministic handoff items via Codex `thread/inject_items`.
    /// Explicit JSON-RPC errors (e.g. `-32601` method not found) cleanly downgrade to inline prepend
    /// on the immediately following `Start`, while timeout or transport disconnect settles as `Failed`
    /// without re-injecting inline so already-applied items cannot be duplicated.
    pub(super) async fn inject_history(
        &mut self,
        handoff_id: Option<Uuid>,
        items: Vec<HistoryInjectionItem>,
        fallback_inline_text: Option<String>,
    ) -> Result<(), String> {
        self.pending_inline_handoff = None;
        if items.is_empty() {
            if let Some(id) = handoff_id {
                self.emit(ProviderEvent::HistoryInjectionResult {
                    handoff_id: id,
                    outcome: HistoryInjectionOutcome::Injected,
                })
                .await?;
            }
            return Ok(());
        }

        let params = build_inject_items_params(&self.native_session, &items);
        match self
            .peer
            .call_raw_within("thread/inject_items", params, INJECT_HISTORY_TIMEOUT)
            .await
        {
            Ok(frame) if frame.get("error").is_none() => {
                if let Some(id) = handoff_id {
                    self.emit(ProviderEvent::HistoryInjectionResult {
                        handoff_id: id,
                        outcome: HistoryInjectionOutcome::Injected,
                    })
                    .await?;
                }
                Ok(())
            }
            Ok(_error_frame) => {
                // Server explicitly rejected `thread/inject_items` before applying; safe to downgrade inline.
                self.pending_inline_handoff = fallback_inline_text.filter(|t| !t.trim().is_empty());
                if let Some(id) = handoff_id {
                    self.emit(ProviderEvent::HistoryInjectionResult {
                        handoff_id: id,
                        outcome: HistoryInjectionOutcome::DowngradedInline,
                    })
                    .await?;
                }
                Ok(())
            }
            Err(uncertain_err) => {
                // Delivery state is uncertain (timeout or EOF); never duplicate-inject inline.
                self.pending_inline_handoff = None;
                if let Some(id) = handoff_id {
                    let _ = self
                        .emit(ProviderEvent::HistoryInjectionResult {
                            handoff_id: id,
                            outcome: HistoryInjectionOutcome::Failed {
                                reason: Some(uncertain_err.clone()),
                            },
                        })
                        .await;
                }
                Ok(())
            }
        }
    }
}
