//! CI check deduplication, aggregate rollup classification, and attention-first sorting.
//! Normalizes check rollup semantics across GitHub `CheckRun` and `StatusContext` entries.

use std::collections::HashMap;

use super::types::{
    PullRequestCheck, PullRequestCheckGroup, PullRequestCheckStatus, PullRequestChecksState,
};

/// Un-deduplicated check entry parsed from a hosting provider rollup alongside rerun ordering hints.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RawPullRequestCheck {
    pub check: PullRequestCheck,
    pub workflow_name: Option<String>,
    pub timestamp: Option<String>,
    pub sequence: usize,
}

/// Maps an individual check status into its display priority group (`attention`, `running`, or `completed`).
pub const fn check_group_for_status(status: PullRequestCheckStatus) -> PullRequestCheckGroup {
    match status {
        PullRequestCheckStatus::Failure
        | PullRequestCheckStatus::Cancelled
        | PullRequestCheckStatus::TimedOut
        | PullRequestCheckStatus::ActionRequired => PullRequestCheckGroup::Attention,
        PullRequestCheckStatus::InProgress
        | PullRequestCheckStatus::Queued
        | PullRequestCheckStatus::Pending => PullRequestCheckGroup::Running,
        PullRequestCheckStatus::Success
        | PullRequestCheckStatus::Neutral
        | PullRequestCheckStatus::Skipped => PullRequestCheckGroup::Completed,
    }
}

/// Computes the aggregate `PullRequestChecksState` across all deduplicated check statuses.
pub fn rollup_check_statuses(statuses: &[PullRequestCheckStatus]) -> PullRequestChecksState {
    if statuses.is_empty() {
        return PullRequestChecksState::None;
    }
    if statuses.iter().any(|status| {
        matches!(
            status,
            PullRequestCheckStatus::Failure
                | PullRequestCheckStatus::Cancelled
                | PullRequestCheckStatus::TimedOut
        )
    }) {
        return PullRequestChecksState::Failing;
    }
    if statuses.iter().any(|status| {
        matches!(
            status,
            PullRequestCheckStatus::ActionRequired
                | PullRequestCheckStatus::Pending
                | PullRequestCheckStatus::InProgress
                | PullRequestCheckStatus::Queued
        )
    }) {
        return PullRequestChecksState::Pending;
    }
    PullRequestChecksState::Passing
}

/// Sorts deduplicated checks in attention-first order (`attention` -> `running` -> `completed`),
/// then by severity within each group and case-insensitive check name.
pub fn sort_checks(mut checks: Vec<PullRequestCheck>) -> Vec<PullRequestCheck> {
    checks.sort_by(|left, right| {
        left.group
            .cmp(&right.group)
            .then_with(|| status_sort_rank(left.status).cmp(&status_sort_rank(right.status)))
            .then_with(|| {
                left.name
                    .to_ascii_lowercase()
                    .cmp(&right.name.to_ascii_lowercase())
            })
    });
    checks
}

/// Deduplicates rerun check entries by `(workflow_name, name)` keeping only the latest attempt,
/// disambiguates colliding job names across distinct workflows, and sorts attention-first.
pub fn dedupe_and_sort_checks(entries: Vec<RawPullRequestCheck>) -> Vec<PullRequestCheck> {
    let mut newest_by_key: HashMap<(String, String), RawPullRequestCheck> = HashMap::new();
    for entry in entries {
        let key = (
            entry.workflow_name.clone().unwrap_or_default(),
            entry.check.name.clone(),
        );
        let replace = match newest_by_key.get(&key) {
            None => true,
            Some(kept) => is_candidate_newer(&entry, kept),
        };
        if replace {
            newest_by_key.insert(key, entry);
        }
    }

    let survivors: Vec<RawPullRequestCheck> = newest_by_key.into_values().collect();
    let mut counts_by_name: HashMap<String, usize> = HashMap::new();
    for entry in &survivors {
        *counts_by_name.entry(entry.check.name.clone()).or_insert(0) += 1;
    }

    let checks = survivors
        .into_iter()
        .map(|mut entry| {
            entry.check.group = check_group_for_status(entry.check.status);
            let duplicate_name = counts_by_name.get(&entry.check.name).copied().unwrap_or(0) > 1;
            if duplicate_name
                && let Some(workflow) = entry.workflow_name.as_deref()
                && !workflow.is_empty()
            {
                entry.check.name = format!("{workflow} / {}", entry.check.name);
            }
            entry.check
        })
        .collect();

    sort_checks(checks)
}

/// Returns intra-group sort priority so failures precede cancellations and in-progress precedes queued.
const fn status_sort_rank(status: PullRequestCheckStatus) -> u8 {
    match status {
        PullRequestCheckStatus::Failure => 0,
        PullRequestCheckStatus::TimedOut => 1,
        PullRequestCheckStatus::Cancelled => 2,
        PullRequestCheckStatus::ActionRequired => 3,
        PullRequestCheckStatus::InProgress => 4,
        PullRequestCheckStatus::Pending => 5,
        PullRequestCheckStatus::Queued => 6,
        PullRequestCheckStatus::Success => 7,
        PullRequestCheckStatus::Neutral => 8,
        PullRequestCheckStatus::Skipped => 9,
    }
}

/// Determines whether `candidate` should supersede `kept` for the same `(workflow_name, name)` key.
fn is_candidate_newer(candidate: &RawPullRequestCheck, kept: &RawPullRequestCheck) -> bool {
    match (candidate.timestamp.as_deref(), kept.timestamp.as_deref()) {
        (None, None) => candidate.sequence >= kept.sequence,
        (None, Some(_)) => false,
        (Some(_), None) => true,
        (Some(cand_ts), Some(kept_ts)) => {
            match compare_iso_timestamps(cand_ts, kept_ts) {
                std::cmp::Ordering::Greater => true,
                std::cmp::Ordering::Less => false,
                // Hosts with one-second timestamp resolution can stamp a final status equal to an earlier one.
                std::cmp::Ordering::Equal => candidate.sequence >= kept.sequence,
            }
        }
    }
}

/// Compares two RFC 3339 / ISO-8601 UTC/offset timestamps via `jiff::Timestamp`, falling back lexicographically.
pub(super) fn compare_iso_timestamps(left: &str, right: &str) -> std::cmp::Ordering {
    match (
        left.trim().parse::<jiff::Timestamp>(),
        right.trim().parse::<jiff::Timestamp>(),
    ) {
        (Ok(l_ts), Ok(r_ts)) => l_ts.cmp(&r_ts),
        _ => left.cmp(right),
    }
}
