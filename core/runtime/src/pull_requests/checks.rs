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

/// Compares two RFC 3339 / ISO-8601 UTC/offset timestamps with arbitrary fractional-second precision.
fn compare_iso_timestamps(left: &str, right: &str) -> std::cmp::Ordering {
    match (parse_iso_timestamp(left), parse_iso_timestamp(right)) {
        (Some((l_secs, l_frac)), Some((r_secs, r_frac))) => l_secs
            .cmp(&r_secs)
            .then_with(|| compare_fraction_digits(&l_frac, &r_frac)),
        _ => left.cmp(right),
    }
}

/// Compares fractional-second digit strings by right-padding the shorter side with zeros.
fn compare_fraction_digits(left: &str, right: &str) -> std::cmp::Ordering {
    let max_len = left.len().max(right.len());
    for index in 0..max_len {
        let l = left.as_bytes().get(index).copied().unwrap_or(b'0');
        let r = right.as_bytes().get(index).copied().unwrap_or(b'0');
        match l.cmp(&r) {
            std::cmp::Ordering::Equal => continue,
            ordering => return ordering,
        }
    }
    std::cmp::Ordering::Equal
}

/// Parses an RFC 3339 timestamp (`YYYY-MM-DDTHH:MM:SS[.frac](Z|+HH:MM|-HH:MM)`) into `(utc_epoch_secs, frac_digits)`.
fn parse_iso_timestamp(raw: &str) -> Option<(i64, String)> {
    let trimmed = raw.trim();
    let sep = trimmed.find(['T', 't'])?;
    let date_str = &trimmed[..sep];
    let time_and_tz = &trimmed[sep + 1..];

    let mut date_parts = date_str.split('-');
    let year: i64 = date_parts.next()?.parse().ok()?;
    let month: u32 = date_parts.next()?.parse().ok()?;
    let day: u32 = date_parts.next()?.parse().ok()?;
    if date_parts.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }

    let (time_body, offset_secs) = split_timezone_offset(time_and_tz)?;
    let (hms, frac) = match time_body.split_once('.') {
        Some((h, f)) if !f.is_empty() && f.bytes().all(|b| b.is_ascii_digit()) => {
            (h, f.to_string())
        }
        Some(_) => return None,
        None => (time_body, String::new()),
    };

    let mut hms_parts = hms.split(':');
    let hour: i64 = hms_parts.next()?.parse().ok()?;
    let minute: i64 = hms_parts.next()?.parse().ok()?;
    let second: i64 = hms_parts.next()?.parse().ok()?;
    if hms_parts.next().is_some()
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }

    let days = days_from_civil(year, month, day)?;
    let secs = days * 86_400 + hour * 3_600 + minute * 60 + second - offset_secs;
    Some((secs, frac))
}

/// Splits a trailing `Z`/`z` or `±HH:MM` timezone offset from the time portion of an ISO-8601 string.
fn split_timezone_offset(input: &str) -> Option<(&str, i64)> {
    if let Some(body) = input.strip_suffix(['Z', 'z']) {
        return Some((body, 0));
    }
    let sign_pos = input.rfind(['+', '-'])?;
    let body = &input[..sign_pos];
    let tz = &input[sign_pos..];
    let sign = if tz.starts_with('-') { -1 } else { 1 };
    let (h_str, m_str) = tz[1..].split_once(':')?;
    let hours: i64 = h_str.parse().ok()?;
    let minutes: i64 = m_str.parse().ok()?;
    if !(0..=23).contains(&hours) || !(0..=59).contains(&minutes) {
        return None;
    }
    Some((body, sign * (hours * 3_600 + minutes * 60)))
}

/// Converts a validated Gregorian `(year, month, day)` date into days since `1970-01-01`.
fn days_from_civil(year: i64, month: u32, day: u32) -> Option<i64> {
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            let leap = (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0);
            if leap { 29 } else { 28 }
        }
        _ => return None,
    };
    if day > max_day {
        return None;
    }
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let m = i64::from(month);
    let d = i64::from(day);
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146_097 + doe - 719_468)
}
