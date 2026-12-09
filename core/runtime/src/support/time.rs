//! Shared UTC wall-clock and civil-calendar timestamp helpers used across runtime, diagnostics, and updater.

use std::time::{SystemTime, UNIX_EPOCH};

/// Decomposed UTC calendar date and wall-clock time computed via Howard Hinnant's civil algorithm.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct UtcCivilDateTime {
    year: i64,
    month: u64,
    day: u64,
    hour: u64,
    minute: u64,
    second: u64,
}

/// Returns the current UTC wall-clock timestamp in whole milliseconds.
pub(crate) fn now_epoch_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis().min(i64::MAX as u128) as i64)
        .unwrap_or(0)
}

/// Decomposes Unix epoch seconds into UTC calendar components using Howard Hinnant's algorithm.
fn decompose_utc_seconds(unix_secs: u64) -> UtcCivilDateTime {
    let days = (unix_secs / 86_400) as i64;
    let secs_of_day = unix_secs % 86_400;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(month <= 2);

    UtcCivilDateTime {
        year,
        month,
        day,
        hour: secs_of_day / 3_600,
        minute: (secs_of_day % 3_600) / 60,
        second: secs_of_day % 60,
    }
}

/// Formats Unix epoch seconds into compact UTC `YYYYMMDD-HHMMSSZ` for filenames.
pub fn format_utc_compact_timestamp(unix_secs: u64) -> String {
    let dt = decompose_utc_seconds(unix_secs);
    format!(
        "{:04}{:02}{:02}-{:02}{:02}{:02}Z",
        dt.year, dt.month, dt.day, dt.hour, dt.minute, dt.second
    )
}

/// Formats Unix epoch seconds into RFC 3339 UTC `YYYY-MM-DDTHH:MM:SSZ`.
pub fn format_utc_iso8601_timestamp(unix_secs: u64) -> String {
    let dt = decompose_utc_seconds(unix_secs);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        dt.year, dt.month, dt.day, dt.hour, dt.minute, dt.second
    )
}

/// Converts a civil date `(year, month, day)` to signed days since `1970-01-01`
/// using Howard Hinnant's algorithm.
pub(crate) fn days_from_civil(year: i64, month: u64, day: u64) -> i64 {
    let adjusted_year = year - i64::from(month <= 2);
    let era = if adjusted_year >= 0 {
        adjusted_year
    } else {
        adjusted_year - 399
    } / 400;
    let yoe = (adjusted_year - era * 400) as u64;
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

/// Formats signed days since `1970-01-01` as an ISO civil date `YYYY-MM-DD`.
pub(crate) fn format_civil_date_from_days(days_since_epoch: i64) -> String {
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}")
}

/// Parses an ISO civil date `YYYY-MM-DD` into signed days since `1970-01-01`.
pub(crate) fn parse_civil_date_days(date: &str) -> Option<i64> {
    let mut parts = date.split('-');
    let year: i64 = parts.next()?.parse().ok()?;
    let month: u64 = parts.next()?.parse().ok()?;
    let day: u64 = parts.next()?.parse().ok()?;
    if parts.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    Some(days_from_civil(year, month, day))
}

/// Shifts a `YYYY-MM-DD` civil date by `delta_days` calendar days.
pub(crate) fn shift_civil_date(date: &str, delta_days: i64) -> Option<String> {
    let days = parse_civil_date_days(date)?;
    Some(format_civil_date_from_days(days.saturating_add(delta_days)))
}
