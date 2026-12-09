//! Shared UTC wall-clock and civil-calendar timestamp helpers used across runtime, diagnostics, and updater.

use std::time::{SystemTime, UNIX_EPOCH};

use jiff::{Timestamp, tz::TimeZone};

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

/// Converts a UTC epoch millisecond timestamp into the host's local civil date via `jiff`.
pub(crate) fn local_civil_date(epoch_ms: i64) -> jiff::civil::Date {
    let ts = Timestamp::from_millisecond(epoch_ms).unwrap_or(Timestamp::UNIX_EPOCH);
    TimeZone::system().to_datetime(ts).date()
}

/// Formats a UTC epoch millisecond timestamp as the host's local ISO date (`YYYY-MM-DD`).
pub(crate) fn local_date_string(epoch_ms: i64) -> String {
    let d = local_civil_date(epoch_ms);
    format!("{:04}-{:02}-{:02}", d.year(), d.month(), d.day())
}

/// Returns the UTC epoch millisecond boundary at local midnight (`00:00:00.000`) for `date`,
/// enabling B-Tree index range queries `[start_ms, end_ms)` without SQL `date(...)` functions.
pub(crate) fn local_day_start_epoch_ms(date: jiff::civil::Date) -> i64 {
    TimeZone::system()
        .to_ambiguous_timestamp(date.at(0, 0, 0, 0))
        .compatible()
        .map(|ts| ts.as_millisecond())
        .unwrap_or(0)
}
