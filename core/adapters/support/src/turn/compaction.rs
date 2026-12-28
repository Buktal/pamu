//! Per-turn context compaction and post-compaction context-usage tracking owned by `TurnDriver`.

use uuid::Uuid;

use pamu_provider_api::{CompactionTrigger, ContextUsage, ProviderEvent, TurnStatus};

use super::tracks::{MAX_COMPACTION_SUMMARY_BYTES, append_bounded_utf8};

/// Encapsulates manual `/compact` and mid-turn auto-compaction state alongside stale-usage invalidation.
#[derive(Debug, Default)]
pub(super) struct TurnCompactionState {
    manual: bool,
    cycle_started: bool,
    cycle_settled: bool,
    active: bool,
    summary: String,
    last_context_usage: Option<ContextUsage>,
}

impl TurnCompactionState {
    /// Initializes compaction tracking for either a standard turn or a dedicated `/compact` turn.
    pub(super) fn new(manual: bool) -> Self {
        Self {
            manual,
            ..Self::default()
        }
    }

    /// Returns whether this turn is a dedicated manual `/compact` turn.
    pub(super) fn is_manual(&self) -> bool {
        self.manual
    }

    /// Updates manual-compaction mode before output starts (for slash-command `/compact` promotion or fallback).
    pub(super) fn set_manual(&mut self, manual: bool) {
        self.manual = manual;
    }

    /// Returns whether a manual compaction turn or an in-flight auto-compaction cycle remains unsettled.
    pub(super) fn has_unsettled(&self) -> bool {
        (self.manual || self.active) && !self.cycle_settled
    }

    /// Captures assistant prose into the bounded summary buffer during manual `/compact` turns.
    pub(super) fn capture_summary_text(&mut self, text: &str, delta: bool) {
        if delta {
            append_bounded_utf8(&mut self.summary, text, MAX_COMPACTION_SUMMARY_BYTES);
        } else if !text.trim().is_empty() {
            self.summary.clear();
            append_bounded_utf8(&mut self.summary, text, MAX_COMPACTION_SUMMARY_BYTES);
        }
    }

    /// Records non-compaction context usage while suppressing transient readings during active compaction.
    pub(super) fn record_context_usage(
        &mut self,
        turn_id: Uuid,
        usage: ContextUsage,
    ) -> Option<ProviderEvent> {
        if self.active {
            return None;
        }
        self.last_context_usage = Some(usage);
        Some(ProviderEvent::ContextUsageUpdated {
            turn_id: Some(turn_id),
            usage,
        })
    }

    /// Captures post-compaction context usage emitted during an active compaction cycle without
    /// publishing a premature `ContextUsageUpdated`; delegates to `record_context_usage` when idle.
    pub(super) fn record_compaction_context_usage(
        &mut self,
        turn_id: Uuid,
        usage: ContextUsage,
    ) -> Option<ProviderEvent> {
        if self.active {
            self.last_context_usage = Some(usage);
            return None;
        }
        self.record_context_usage(turn_id, usage)
    }

    /// Begins a manual or auto compaction cycle, clearing pre-compaction context usage.
    pub(super) fn begin(
        &mut self,
        turn_id: Uuid,
        trigger: CompactionTrigger,
    ) -> Option<ProviderEvent> {
        if self.cycle_started && !self.cycle_settled {
            self.active = true;
            return None;
        }
        self.active = true;
        // Clear any pre-compaction reading so completion never reports stale tokens as post-compaction usage.
        self.last_context_usage = None;
        self.cycle_started = true;
        self.cycle_settled = false;
        Some(ProviderEvent::CompactionStarted { turn_id, trigger })
    }

    /// Settles the active compaction cycle once, synthesizing `CompactionStarted` when omitted upstream.
    pub(super) fn complete(
        &mut self,
        turn_id: Uuid,
        explicit_summary: Option<String>,
        explicit_usage: Option<ContextUsage>,
    ) -> Vec<ProviderEvent> {
        if self.cycle_settled && !self.active {
            return Vec::new();
        }
        let need_start = !self.cycle_started;
        let trigger = if self.manual {
            CompactionTrigger::Manual
        } else {
            CompactionTrigger::Auto
        };
        self.active = false;
        self.cycle_started = true;
        self.cycle_settled = true;

        // Without an earlier start frame, `last_context_usage` reflects pre-compaction tokens and must be dropped.
        let usage = if need_start {
            self.last_context_usage = None;
            explicit_usage
        } else {
            explicit_usage.or(self.last_context_usage)
        };
        let summary = explicit_summary
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| {
                let mut bounded = String::new();
                append_bounded_utf8(&mut bounded, s, MAX_COMPACTION_SUMMARY_BYTES);
                bounded
            })
            .or_else(|| {
                let trimmed = self.summary.trim();
                (!trimmed.is_empty()).then(|| trimmed.to_string())
            });

        let mut events = Vec::with_capacity(usize::from(need_start) + 1);
        if need_start {
            events.push(ProviderEvent::CompactionStarted { turn_id, trigger });
        }
        events.push(ProviderEvent::CompactionCompleted {
            turn_id,
            summary,
            usage,
        });
        events
    }

    /// Marks the active compaction cycle failed once and emits `CompactionFailed`.
    pub(super) fn fail(&mut self, turn_id: Uuid, message: String) -> Option<ProviderEvent> {
        if self.cycle_settled {
            return None;
        }
        self.active = false;
        self.cycle_started = true;
        self.cycle_settled = true;
        Some(ProviderEvent::CompactionFailed { turn_id, message })
    }

    /// Emits any required compaction settlement event before `TurnUsageRecorded` and `TurnFinished`.
    pub(super) fn settle_on_finish(
        &mut self,
        turn_id: Uuid,
        status: TurnStatus,
        error: Option<&str>,
    ) -> Vec<ProviderEvent> {
        if !self.has_unsettled() {
            return Vec::new();
        }
        match status {
            TurnStatus::Completed => self.complete(turn_id, None, None),
            TurnStatus::Interrupted => self
                .fail(turn_id, "Context compaction cancelled".into())
                .into_iter()
                .collect(),
            TurnStatus::Failed => self
                .fail(
                    turn_id,
                    error.unwrap_or("Context compaction failed").to_string(),
                )
                .into_iter()
                .collect(),
            TurnStatus::Queued
            | TurnStatus::Starting
            | TurnStatus::Running
            | TurnStatus::Stopping => Vec::new(),
        }
    }
}

/// Builds the standard `[CompactionFailed, TurnFinished(Failed)]` event pair when a compaction
/// request is rejected before starting (for example, concurrency, unsupported capability, or setup failure).
pub fn build_compaction_rejection_events(
    turn_id: Uuid,
    message: impl Into<String>,
) -> [ProviderEvent; 2] {
    let message = message.into();
    let failure = crate::failure::build_provider_failure(None, None, message.clone(), None);
    [
        ProviderEvent::CompactionFailed {
            turn_id,
            message: message.clone(),
        },
        ProviderEvent::TurnFinished {
            turn_id,
            status: TurnStatus::Failed,
            error: Some(message),
            failure: Some(failure),
        },
    ]
}
