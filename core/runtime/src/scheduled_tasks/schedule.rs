//! Pure `jiff`-backed schedule validation and next-occurrence computation across
//! one-time, anchored-interval, and DST-aware fixed-time triggers.

use jiff::{Timestamp, tz::TimeZone};

use super::{
    MAX_SCHEDULED_TASK_GATE_COMMAND_CHARS, MAX_SCHEDULED_TASK_PROMPT_BYTES,
    MAX_SCHEDULED_TASK_REFERENCES, MAX_SCHEDULED_TASK_RICH_PROMPT_BYTES,
    MAX_SCHEDULED_TASK_TITLE_CHARS, MIN_SCHEDULE_INTERVAL_MS, ScheduledTaskError,
    model::TaskSchedule,
};

const MAX_SCHEDULED_TASK_REFERENCE_PATH_BYTES: usize = 4_096;

/// Normalizes and validates a scheduled task title (`1..=120` Unicode scalar chars).
pub fn normalize_and_validate_task_title(raw: &str) -> Result<String, ScheduledTaskError> {
    let single_line = raw.replace(['\r', '\n'], " ");
    let trimmed = single_line.trim();
    if trimmed.is_empty() {
        return Err(ScheduledTaskError::EmptyTitle);
    }
    if trimmed.chars().count() > MAX_SCHEDULED_TASK_TITLE_CHARS {
        return Err(ScheduledTaskError::TitleTooLong);
    }
    Ok(trimmed.to_string())
}

/// Validates a scheduled task prompt text byte length (must be non-empty when no references or skills exist).
pub fn validate_task_prompt(
    prompt: &str,
    has_non_text_tokens: bool,
) -> Result<(), ScheduledTaskError> {
    if prompt.trim().is_empty() && !has_non_text_tokens {
        return Err(ScheduledTaskError::InvalidSchedule);
    }
    if prompt.len() > MAX_SCHEDULED_TASK_PROMPT_BYTES {
        return Err(ScheduledTaskError::InvalidSchedule);
    }
    Ok(())
}

/// Validates bounded sizes for optional Lexical rich prompt JSON and attached workspace references.
pub fn validate_task_rich_payload(
    rich_prompt_json: Option<&str>,
    references: &[pamu_provider_api::WorkspaceReference],
) -> Result<(), ScheduledTaskError> {
    if let Some(rich) = rich_prompt_json
        && rich.len() > MAX_SCHEDULED_TASK_RICH_PROMPT_BYTES
    {
        return Err(ScheduledTaskError::InvalidSchedule);
    }
    if references.len() > MAX_SCHEDULED_TASK_REFERENCES {
        return Err(ScheduledTaskError::InvalidSchedule);
    }
    if references
        .iter()
        .any(|r| r.relative_path.len() > MAX_SCHEDULED_TASK_REFERENCE_PATH_BYTES)
    {
        return Err(ScheduledTaskError::InvalidSchedule);
    }
    Ok(())
}

/// Normalizes an optional pre-check shell command, returning `None` when blank.
pub fn normalize_and_validate_gate_command(
    raw: Option<&str>,
) -> Result<Option<String>, ScheduledTaskError> {
    let Some(value) = raw else {
        return Ok(None);
    };
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > MAX_SCHEDULED_TASK_GATE_COMMAND_CHARS || trimmed.contains('\0') {
        return Err(ScheduledTaskError::InvalidGateCommand);
    }
    Ok(Some(trimmed.to_string()))
}

/// Normalizes and validates a `TaskSchedule` against hard bounds and timezone validity.
pub fn normalize_and_validate_schedule(
    schedule: &TaskSchedule,
    now_ms: i64,
    require_future_once: bool,
) -> Result<TaskSchedule, ScheduledTaskError> {
    match schedule {
        TaskSchedule::Once { run_at_ms } => {
            if *run_at_ms <= 0 {
                return Err(ScheduledTaskError::InvalidSchedule);
            }
            if require_future_once && *run_at_ms <= now_ms {
                return Err(ScheduledTaskError::PastOnceTime);
            }
            Ok(TaskSchedule::Once {
                run_at_ms: *run_at_ms,
            })
        }
        TaskSchedule::Interval {
            every_ms,
            anchor_ms,
        } => {
            if *every_ms < MIN_SCHEDULE_INTERVAL_MS || *anchor_ms <= 0 {
                return Err(ScheduledTaskError::InvalidSchedule);
            }
            Ok(TaskSchedule::Interval {
                every_ms: *every_ms,
                anchor_ms: *anchor_ms,
            })
        }
        TaskSchedule::FixedTime {
            hour,
            minute,
            weekdays,
            timezone,
        } => {
            if *hour > 23 || *minute > 59 || weekdays.is_empty() {
                return Err(ScheduledTaskError::InvalidSchedule);
            }
            let mut normalized_days: Vec<u8> = Vec::with_capacity(weekdays.len());
            for &day in weekdays {
                if !(1..=7).contains(&day) {
                    return Err(ScheduledTaskError::InvalidSchedule);
                }
                if !normalized_days.contains(&day) {
                    normalized_days.push(day);
                }
            }
            normalized_days.sort_unstable();
            let normalized_tz = match timezone.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(name) => {
                    TimeZone::get(name).map_err(|_| ScheduledTaskError::InvalidSchedule)?;
                    Some(name.to_string())
                }
                None => None,
            };
            Ok(TaskSchedule::FixedTime {
                hour: *hour,
                minute: *minute,
                weekdays: normalized_days,
                timezone: normalized_tz,
            })
        }
    }
}

/// Resolves the target `jiff::tz::TimeZone` (explicit IANA zone or current OS local zone).
pub(super) fn resolve_schedule_timezone(
    timezone: Option<&str>,
) -> Result<TimeZone, ScheduledTaskError> {
    match timezone.map(str::trim).filter(|s| !s.is_empty()) {
        Some(name) => TimeZone::get(name).map_err(|_| ScheduledTaskError::InvalidSchedule),
        None => Ok(TimeZone::system()),
    }
}

/// Returns the next occurrence strictly greater than `after_ms`, or `None` for exhausted one-shot schedules.
pub fn compute_next_run_at(
    schedule: &TaskSchedule,
    after_ms: i64,
) -> Result<Option<i64>, ScheduledTaskError> {
    match schedule {
        TaskSchedule::Once { run_at_ms } => Ok((*run_at_ms > after_ms).then_some(*run_at_ms)),
        TaskSchedule::Interval {
            every_ms,
            anchor_ms,
        } => {
            if *every_ms < MIN_SCHEDULE_INTERVAL_MS || *anchor_ms <= 0 {
                return Err(ScheduledTaskError::InvalidSchedule);
            }
            if *anchor_ms > after_ms {
                return Ok(Some(*anchor_ms));
            }
            let elapsed = after_ms.saturating_sub(*anchor_ms);
            let steps = elapsed.div_euclid(*every_ms).saturating_add(1);
            let next = anchor_ms.saturating_add(steps.saturating_mul(*every_ms));
            Ok(Some(next))
        }
        TaskSchedule::FixedTime {
            hour,
            minute,
            weekdays,
            timezone,
        } => compute_next_fixed_time_ms(*hour, *minute, weekdays, timezone.as_deref(), after_ms),
    }
}

/// Resolves the earliest DST-compatible `FixedTime` epoch millisecond timestamp strictly after `after_ms`.
fn compute_next_fixed_time_ms(
    hour: u8,
    minute: u8,
    weekdays: &[u8],
    timezone: Option<&str>,
    after_ms: i64,
) -> Result<Option<i64>, ScheduledTaskError> {
    if hour > 23 || minute > 59 || weekdays.is_empty() {
        return Err(ScheduledTaskError::InvalidSchedule);
    }
    let tz = resolve_schedule_timezone(timezone)?;
    let after_ts =
        Timestamp::from_millisecond(after_ms).map_err(|_| ScheduledTaskError::InvalidSchedule)?;
    let mut candidate_date = tz.to_datetime(after_ts).date();

    // Scan up to 9 calendar days to cover DST boundary shifts and full ISO week wrap-around.
    for _ in 0..9 {
        let iso_day = candidate_date.weekday().to_monday_one_offset() as u8;
        if weekdays.contains(&iso_day) {
            let civil = candidate_date.at(hour as i8, minute as i8, 0, 0);
            let candidate_ts = tz
                .to_ambiguous_timestamp(civil)
                .compatible()
                .map_err(|_| ScheduledTaskError::InvalidSchedule)?;
            let candidate_ms = candidate_ts.as_millisecond();
            if candidate_ms > after_ms {
                return Ok(Some(candidate_ms));
            }
        }
        candidate_date = candidate_date
            .tomorrow()
            .map_err(|_| ScheduledTaskError::InvalidSchedule)?;
    }

    Ok(None)
}

/// Returns the active OS local timezone name (or offset fallback) for timezone-change detection.
pub fn current_local_timezone_signature() -> String {
    let tz = TimeZone::system();
    if let Some(iana) = tz.iana_name() {
        return iana.to_string();
    }
    let now_offset = tz.to_offset(Timestamp::now());
    format!("offset:{}", now_offset.seconds())
}
