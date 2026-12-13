//! Shared UTC wall-clock and civil-calendar timestamp helpers used across runtime, diagnostics, and updater.

use std::time::{SystemTime, UNIX_EPOCH};

use jiff::{Timestamp, tz::TimeZone};

/// Returns the current UTC wall-clock timestamp in whole milliseconds.
pub(crate) fn now_epoch_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis().min(i64::MAX as u128) as i64)
        .unwrap_or(0)
}

/// Converts Unix epoch seconds into a UTC civil `jiff::civil::DateTime`.
fn utc_datetime_from_secs(unix_secs: u64) -> jiff::civil::DateTime {
    let secs = i64::try_from(unix_secs).unwrap_or(i64::MAX);
    let ts = Timestamp::from_second(secs).unwrap_or(Timestamp::UNIX_EPOCH);
    TimeZone::UTC.to_datetime(ts)
}

/// Formats Unix epoch seconds into compact UTC `YYYYMMDD-HHMMSSZ` for filenames.
pub fn format_utc_compact_timestamp(unix_secs: u64) -> String {
    let dt = utc_datetime_from_secs(unix_secs);
    format!(
        "{:04}{:02}{:02}-{:02}{:02}{:02}Z",
        dt.year(),
        dt.month(),
        dt.day(),
        dt.hour(),
        dt.minute(),
        dt.second()
    )
}

/// Formats Unix epoch seconds into RFC 3339 UTC `YYYY-MM-DDTHH:MM:SSZ`.
pub fn format_utc_iso8601_timestamp(unix_secs: u64) -> String {
    let dt = utc_datetime_from_secs(unix_secs);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        dt.year(),
        dt.month(),
        dt.day(),
        dt.hour(),
        dt.minute(),
        dt.second()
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
