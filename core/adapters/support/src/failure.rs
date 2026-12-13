//! Structured provider failure classification helpers shared across Rust adapters.
//! Maps native error codes, HTTP statuses, JSON-RPC codes, and error messages into Pamu's
//! `ProviderFailure` contract before runtime redaction and error numbering.

use pamu_provider_api::{FailureCategory, ProviderFailure};
use serde_json::Value;

/// Classifies a provider failure by optional error code, HTTP status, and error message.
pub fn classify_provider_failure(
    code: Option<&str>,
    http_status: Option<u16>,
    message: &str,
) -> (FailureCategory, bool) {
    if let Some(status) = http_status {
        match status {
            401 | 403 => return (FailureCategory::Auth, false),
            429 => return (FailureCategory::RateLimit, true),
            408 | 502 | 503 | 504 => return (FailureCategory::Network, true),
            500..=599 => return (FailureCategory::Provider, true),
            400..=499 => return (FailureCategory::Provider, false),
            _ => {}
        }
    }

    if let Some(raw_code) = code.map(str::trim).filter(|c| !c.is_empty()) {
        let lower = raw_code.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "auth"
                | "auth_required"
                | "authentication_failed"
                | "unauthenticated"
                | "unauthorized"
                | "invalid_api_key"
                | "oauth_org_not_allowed"
                | "account_on_hold"
                | "verification_required"
                | "billing_error"
                | "cloud_credential_error"
                | "-32000"
        ) {
            return (FailureCategory::Auth, false);
        }
        if matches!(
            lower.as_str(),
            "rate_limit"
                | "rate_limit_exceeded"
                | "usage_limit_exceeded"
                | "usagelimitexceeded"
                | "too_many_requests"
                | "overloaded"
                | "quota_exceeded"
        ) {
            return (FailureCategory::RateLimit, true);
        }
        if matches!(
            lower.as_str(),
            "network"
                | "network_error"
                | "timeout"
                | "httpconnectionfailed"
                | "http_connection_failed"
                | "responsestreamdisconnected"
                | "response_stream_disconnected"
                | "connection_error"
        ) {
            return (FailureCategory::Network, true);
        }
        if matches!(
            lower.as_str(),
            "process_exited" | "spawn_failed" | "sandboxerror" | "sandbox_error"
        ) {
            return (FailureCategory::Process, true);
        }
        if matches!(
            lower.as_str(),
            "internal"
                | "internal_error"
                | "internalservererror"
                | "-32600"
                | "-32601"
                | "-32602"
                | "-32603"
                | "-32700"
        ) {
            return (FailureCategory::Internal, false);
        }
        if matches!(
            lower.as_str(),
            "error_max_turns"
                | "error_max_budget_usd"
                | "error_max_structured_output_retries"
                | "invalid_request"
                | "model_not_found"
                | "max_output_tokens"
                | "contextwindowexceeded"
                | "context_window_exceeded"
                | "badrequest"
                | "bad_request"
        ) {
            return (FailureCategory::Provider, false);
        }
        if matches!(
            lower.as_str(),
            "error_during_execution"
                | "server_error"
                | "provider_error"
                | "other"
                | "responsetoomanyfailedattempts"
        ) {
            return (FailureCategory::Provider, true);
        }
    }

    classify_from_message(message)
}

/// Builds a structured `ProviderFailure` from optional code, HTTP status, summary, and detail,
/// automatically extracting `reset_at_ms` / `retry_after_ms` when classified as `RateLimit`.
pub fn build_provider_failure(
    code: Option<String>,
    http_status: Option<u16>,
    summary: impl Into<String>,
    detail: Option<String>,
) -> ProviderFailure {
    build_provider_failure_with_hint(code, http_status, summary, detail, None)
}

/// Builds a structured `ProviderFailure` with an optional raw JSON error object for extracting
/// structured rate-limit reset timestamps (`resetsAt`, `retryAfterMs`, `retry_after`, etc.).
pub fn build_provider_failure_with_hint(
    code: Option<String>,
    http_status: Option<u16>,
    summary: impl Into<String>,
    detail: Option<String>,
    json_hint: Option<&Value>,
) -> ProviderFailure {
    let summary = summary.into();
    let trimmed_code = code.map(|c| c.trim().to_string()).filter(|c| !c.is_empty());
    let combined = match detail.as_deref() {
        Some(extra) if !extra.trim().is_empty() && extra.trim() != summary.trim() => {
            format!("{summary}\n{extra}")
        }
        _ => summary.clone(),
    };
    let (category, retryable) =
        classify_provider_failure(trimmed_code.as_deref(), http_status, &combined);
    let (reset_at_ms, retry_after_ms) = if category == FailureCategory::RateLimit {
        extract_rate_limit_timing(&combined, json_hint)
    } else {
        (None, None)
    };
    // Retain detail whenever it differs from summary or holds multi-line/long text that summary may truncate.
    let clean_detail = detail
        .map(|d| d.trim().to_string())
        .filter(|d| !d.is_empty() && (d != summary.trim() || d.contains('\n') || d.len() > 240));
    ProviderFailure {
        category,
        code: trimmed_code,
        summary,
        detail: clean_detail,
        retryable,
        reset_at_ms,
        retry_after_ms,
    }
}

/// Extracts optional `(reset_at_ms, retry_after_ms)` from structured JSON error fields and/or
/// human-readable rate-limit text (such as `Retry-After: 30`, `Try again in 2m 15s`, or RFC 3339 timestamps).
pub fn extract_rate_limit_timing(
    text: &str,
    json_hint: Option<&Value>,
) -> (Option<i64>, Option<u64>) {
    let mut reset_at_ms = None;
    let mut retry_after_ms = None;
    if let Some(value) = json_hint {
        let (j_reset, j_retry) = extract_timing_from_json(value, 0);
        reset_at_ms = j_reset;
        retry_after_ms = j_retry;
    }
    if reset_at_ms.is_none() {
        reset_at_ms =
            extract_iso_timestamp_from_text(text).or_else(|| extract_try_again_at_from_text(text));
    }
    if retry_after_ms.is_none() {
        retry_after_ms = extract_retry_after_from_text(text);
    }
    (reset_at_ms, retry_after_ms)
}

/// Recursively inspects up to 3 levels of a JSON object for standard rate-limit timing keys.
fn extract_timing_from_json(value: &Value, depth: usize) -> (Option<i64>, Option<u64>) {
    if depth > 3 {
        return (None, None);
    }
    let Some(map) = value.as_object() else {
        return (None, None);
    };
    let mut reset_at_ms = None;
    let mut retry_after_ms = None;
    for (key, val) in map {
        let lower = key.to_ascii_lowercase();
        if reset_at_ms.is_none()
            && matches!(
                lower.as_str(),
                "resetsat"
                    | "resetat"
                    | "resets_at"
                    | "reset_at"
                    | "reset_at_ms"
                    | "resetsatms"
                    | "next"
            )
        {
            reset_at_ms = parse_epoch_ms_value(val);
        }
        if retry_after_ms.is_none()
            && matches!(
                lower.as_str(),
                "retryafterms" | "retry_after_ms" | "delayms" | "delay_ms"
            )
        {
            retry_after_ms = val.as_u64().filter(|&ms| ms > 0);
        }
        if retry_after_ms.is_none()
            && matches!(
                lower.as_str(),
                "retryafter" | "retry_after" | "retryafterseconds" | "retry_after_seconds"
            )
        {
            retry_after_ms = parse_seconds_as_ms_value(val);
        }
        if (reset_at_ms.is_none() || retry_after_ms.is_none()) && val.is_object() {
            let (child_reset, child_retry) = extract_timing_from_json(val, depth + 1);
            reset_at_ms = reset_at_ms.or(child_reset);
            retry_after_ms = retry_after_ms.or(child_retry);
        }
    }
    (reset_at_ms, retry_after_ms)
}

/// Parses an epoch millisecond/second JSON number or RFC 3339 UTC timestamp string into epoch ms.
fn parse_epoch_ms_value(val: &Value) -> Option<i64> {
    if let Some(n) = val.as_i64() {
        if n >= 1_000_000_000_000 {
            return Some(n);
        }
        if n >= 1_000_000_000 {
            return n.checked_mul(1_000);
        }
        return None;
    }
    if let Some(f) = val.as_f64().filter(|f| f.is_finite() && *f > 0.0) {
        let n = f as i64;
        if n >= 1_000_000_000_000 {
            return Some(n);
        }
        if n >= 1_000_000_000 {
            return n.checked_mul(1_000);
        }
        return None;
    }
    val.as_str().and_then(parse_rfc3339_utc_ms)
}

/// Parses a JSON number/string representing seconds into milliseconds.
fn parse_seconds_as_ms_value(val: &Value) -> Option<u64> {
    if let Some(secs) = val.as_f64().filter(|s| s.is_finite() && *s > 0.0) {
        return Some((secs * 1_000.0).round() as u64);
    }
    if let Some(s) = val.as_str()
        && let Ok(secs) = s.trim().parse::<f64>()
        && secs.is_finite()
        && secs > 0.0
    {
        return Some((secs * 1_000.0).round() as u64);
    }
    None
}

/// Returns whether `bytes[start..start + 19]` matches ASCII `YYYY-MM-DD[T|t| ]HH:MM:SS`.
fn is_ascii_iso_datetime_prefix(bytes: &[u8], start: usize) -> bool {
    if start + 19 > bytes.len() {
        return false;
    }
    let slice = &bytes[start..start + 19];
    slice[0..4].iter().all(u8::is_ascii_digit)
        && slice[4] == b'-'
        && slice[5..7].iter().all(u8::is_ascii_digit)
        && slice[7] == b'-'
        && slice[8..10].iter().all(u8::is_ascii_digit)
        && matches!(slice[10], b'T' | b't' | b' ')
        && slice[11..13].iter().all(u8::is_ascii_digit)
        && slice[13] == b':'
        && slice[14..16].iter().all(u8::is_ascii_digit)
        && slice[16] == b':'
        && slice[17..19].iter().all(u8::is_ascii_digit)
}

/// Scans text for an embedded RFC 3339 timestamp (`YYYY-MM-DD[T| ]HH:MM:SS[.fff](Z|±HH:MM)`) and returns epoch ms.
fn extract_iso_timestamp_from_text(text: &str) -> Option<i64> {
    let bytes = text.as_bytes();
    if bytes.len() < 20 {
        return None;
    }
    for start in 0..=bytes.len().saturating_sub(20) {
        if !is_ascii_iso_datetime_prefix(bytes, start) {
            continue;
        }
        // All 19 prefix bytes are verified ASCII, so `start` and `start + 19` are guaranteed UTF-8 boundaries.
        let tail = &text[start + 19..];
        let tail_end = tail
            .find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '-' | ':' | '.' | '+')))
            .unwrap_or(tail.len());
        let candidate = text[start..start + 19 + tail_end].trim_end_matches('.');
        let normalized = if bytes[start + 10] == b' ' {
            let mut owned = candidate.to_string();
            owned.replace_range(10..11, "T");
            owned
        } else {
            candidate.to_string()
        };
        if let Some(ms) = parse_rfc3339_utc_ms(&normalized) {
            return Some(ms);
        }
    }
    None
}

/// Parses an RFC 3339 timestamp (`YYYY-MM-DDTHH:MM:SS[.fff](Z|+HH:MM|-HH:MM)`) into epoch ms via `jiff`.
pub fn parse_rfc3339_utc_ms(raw: &str) -> Option<i64> {
    raw.trim()
        .parse::<jiff::Timestamp>()
        .ok()
        .map(jiff::Timestamp::as_millisecond)
}

/// Converts a civil date/time into Unix epoch milliseconds in UTC (when `explicit_utc`) or host local timezone.
fn civil_to_epoch_ms(
    year: i16,
    month: i8,
    day: i8,
    hour: i8,
    minute: i8,
    second: i8,
    explicit_utc: bool,
) -> Option<i64> {
    let dt = jiff::civil::DateTime::new(year, month, day, hour, minute, second, 0).ok()?;
    let ts = if explicit_utc {
        jiff::tz::TimeZone::UTC.to_timestamp(dt).ok()?
    } else {
        jiff::tz::TimeZone::system()
            .to_ambiguous_timestamp(dt)
            .compatible()
            .ok()?
    };
    Some(ts.as_millisecond())
}

/// Returns whether an optional timezone token explicitly denotes UTC/GMT.
fn is_explicit_utc_token(token: Option<&str>) -> bool {
    let Some(raw) = token else {
        return false;
    };
    let clean = raw.trim_matches(|c: char| !c.is_ascii_alphanumeric());
    matches!(clean.to_ascii_lowercase().as_str(), "utc" | "gmt" | "z")
}

/// Maps an English month name or 3-letter abbreviation to `1..=12`.
fn parse_english_month(token: &str) -> Option<i8> {
    let clean = token.trim_matches(|c: char| !c.is_ascii_alphabetic());
    match clean.to_ascii_lowercase().as_str() {
        "jan" | "january" => Some(1),
        "feb" | "february" => Some(2),
        "mar" | "march" => Some(3),
        "apr" | "april" => Some(4),
        "may" => Some(5),
        "jun" | "june" => Some(6),
        "jul" | "july" => Some(7),
        "aug" | "august" => Some(8),
        "sep" | "sept" | "september" => Some(9),
        "oct" | "october" => Some(10),
        "nov" | "november" => Some(11),
        "dec" | "december" => Some(12),
        _ => None,
    }
}

/// Parses Codex-style human-readable `Try again at <Mon DD, YYYY, H:MM AM/PM>` or `Try again at <YYYY-MM-DD HH:MM[:SS]>`.
/// Timezone-less timestamps resolve in the host local timezone via `jiff::tz::TimeZone::system()` (ADR 0016).
fn extract_try_again_at_from_text(text: &str) -> Option<i64> {
    let lower = text.to_ascii_lowercase();
    let pos = lower
        .find("try again at ")
        .or_else(|| lower.find("resets at "))?;
    let at_rel = lower[pos..].find(" at ")?;
    let tail = text[pos + at_rel + 4..].trim();
    // Handle `YYYY-MM-DD HH:MM(:SS)? [UTC|GMT]`.
    if tail.len() >= 16
        && tail.as_bytes()[0..4].iter().all(u8::is_ascii_digit)
        && tail.as_bytes()[4] == b'-'
        && tail.as_bytes()[5..7].iter().all(u8::is_ascii_digit)
        && tail.as_bytes()[7] == b'-'
        && tail.as_bytes()[8..10].iter().all(u8::is_ascii_digit)
        && tail.as_bytes()[11..13].iter().all(u8::is_ascii_digit)
        && tail.as_bytes()[13] == b':'
        && tail.as_bytes()[14..16].iter().all(u8::is_ascii_digit)
    {
        let year: i16 = tail.get(0..4)?.parse().ok()?;
        let month: i8 = tail.get(5..7)?.parse().ok()?;
        let day: i8 = tail.get(8..10)?.parse().ok()?;
        let hour: i8 = tail.get(11..13)?.parse().ok()?;
        let minute: i8 = tail.get(14..16)?.parse().ok()?;
        let (second, rest_offset) = if tail.as_bytes().get(16) == Some(&b':')
            && tail
                .as_bytes()
                .get(17..19)
                .is_some_and(|s| s.iter().all(u8::is_ascii_digit))
        {
            (tail.get(17..19)?.parse().ok()?, 19)
        } else {
            (0, 16)
        };
        let tz_token = tail
            .get(rest_offset..)
            .and_then(|s| s.split_whitespace().next());
        let explicit_utc = is_explicit_utc_token(tz_token);
        if let Some(ms) = civil_to_epoch_ms(year, month, day, hour, minute, second, explicit_utc) {
            return Some(ms);
        }
    }
    // Handle `<Mon> <DD>, <YYYY>[,] <H>:<MM> [AM|PM] [UTC|GMT]` (e.g. `Dec 7, 2026, 3:45 PM`).
    let tokens: Vec<&str> = tail
        .split(|c: char| c.is_whitespace() || c == ',')
        .filter(|t| !t.is_empty())
        .collect();
    if tokens.len() < 4 {
        return None;
    }
    let month = parse_english_month(tokens[0])?;
    let day: i8 = tokens[1]
        .trim_end_matches(|c: char| !c.is_ascii_digit())
        .parse()
        .ok()?;
    let year: i16 = tokens[2].parse().ok()?;
    let (h_str, m_str) = tokens[3].split_once(':')?;
    let mut hour: i8 = h_str.parse().ok()?;
    let minute: i8 = m_str
        .trim_end_matches(|c: char| !c.is_ascii_digit())
        .parse()
        .ok()?;
    let inline_meridiem = m_str
        .trim_start_matches(|c: char| c.is_ascii_digit())
        .trim_matches('.')
        .to_ascii_lowercase();
    let (meridiem, tz_index) = if matches!(inline_meridiem.as_str(), "am" | "pm") {
        (Some(inline_meridiem), 4)
    } else {
        let next = tokens
            .get(4)
            .map(|s| s.trim_matches('.').to_ascii_lowercase());
        let tz_index = if matches!(next.as_deref(), Some("am" | "pm")) {
            5
        } else {
            4
        };
        (next, tz_index)
    };
    match meridiem.as_deref() {
        Some("pm") if hour < 12 => hour += 12,
        Some("am") if hour == 12 => hour = 0,
        _ => {}
    }
    let explicit_utc = is_explicit_utc_token(tokens.get(tz_index).copied());
    civil_to_epoch_ms(year, month, day, hour, minute, 0, explicit_utc)
}

/// Scans text for `retry-after`, `try again in`, or `retry in` relative duration expressions.
fn extract_retry_after_from_text(text: &str) -> Option<u64> {
    let lower = text.to_ascii_lowercase();
    for needle in [
        "retry-after:",
        "retry after ",
        "try again in ",
        "retry in ",
        "wait ",
    ] {
        if let Some(pos) = lower.find(needle) {
            let tail = &lower[pos + needle.len()..];
            if let Some(ms) = parse_relative_duration_ms(tail) {
                return Some(ms);
            }
        }
    }
    None
}

/// Parses relative durations like `45`, `30s`, `2m 15s`, `1h 5m`, `500ms`, or `2 minutes`.
fn parse_relative_duration_ms(tail: &str) -> Option<u64> {
    let mut total_ms: u64 = 0;
    let mut matched_any = false;
    let mut rest = tail.trim_start();
    for _ in 0..3 {
        let num_len = rest
            .bytes()
            .take_while(|b| b.is_ascii_digit() || *b == b'.')
            .count();
        if num_len == 0 {
            break;
        }
        let Ok(value) = rest[..num_len].parse::<f64>() else {
            break;
        };
        if !value.is_finite() || value <= 0.0 {
            break;
        }
        rest = rest[num_len..].trim_start();
        let unit_len = rest.bytes().take_while(|b| b.is_ascii_alphabetic()).count();
        let unit = &rest[..unit_len];
        let mult_ms = match unit {
            "ms" | "millisecond" | "milliseconds" => 1.0,
            "" | "s" | "sec" | "secs" | "second" | "seconds" => 1_000.0,
            "m" | "min" | "mins" | "minute" | "minutes" => 60_000.0,
            "h" | "hr" | "hrs" | "hour" | "hours" => 3_600_000.0,
            _ => break,
        };
        total_ms = total_ms.saturating_add((value * mult_ms).round() as u64);
        matched_any = true;
        rest = rest[unit_len..].trim_start_matches([' ', ',']);
        if let Some(after_and) = rest.strip_prefix("and")
            && after_and.starts_with(|c: char| c.is_whitespace())
        {
            rest = after_and.trim_start();
        }
        if unit.is_empty() {
            break;
        }
    }
    (matched_any && total_ms > 0).then_some(total_ms)
}

/// Returns whether `haystack` contains HTTP status `code` as a standalone token.
fn contains_status_code(haystack: &str, code: &str) -> bool {
    let bytes = haystack.as_bytes();
    let mut offset = 0usize;
    while let Some(rel) = haystack[offset..].find(code) {
        let start = offset + rel;
        let end = start + code.len();
        let before_ok =
            start == 0 || (!bytes[start - 1].is_ascii_alphanumeric() && bytes[start - 1] != b'_');
        let after_ok =
            end == bytes.len() || (!bytes[end].is_ascii_alphanumeric() && bytes[end] != b'_');
        if before_ok && after_ok {
            return true;
        }
        offset = end;
    }
    false
}

/// Falls back to message keyword heuristics when structured status and code are absent.
fn classify_from_message(raw_message: &str) -> (FailureCategory, bool) {
    let trimmed = raw_message.trim();
    if trimmed.is_empty() {
        return (FailureCategory::Unknown, true);
    }
    let lower = trimmed.to_ascii_lowercase();
    if contains_status_code(&lower, "401")
        || contains_status_code(&lower, "403")
        || lower.contains("unauthorized")
        || lower.contains("unauthenticated")
        || lower.contains("invalid api key")
        || lower.contains("invalid_api_key")
        || lower.contains("authentication")
        || trimmed.contains("未登录")
        || trimmed.contains("认证失败")
    {
        return (FailureCategory::Auth, false);
    }
    if contains_status_code(&lower, "429")
        || lower.contains("rate limit")
        || lower.contains("rate_limit")
        || lower.contains("too many requests")
        || lower.contains("quota")
        || lower.contains("overloaded")
        || trimmed.contains("限流")
        || trimmed.contains("配额")
    {
        return (FailureCategory::RateLimit, true);
    }
    if lower.contains("timeout")
        || lower.contains("timed out")
        || lower.contains("connection refused")
        || lower.contains("connection reset")
        || lower.contains("dns")
        || lower.contains("network")
        || lower.contains("tls")
        || lower.contains("econnreset")
        || lower.contains("enotfound")
        || trimmed.contains("网络")
        || trimmed.contains("超时")
    {
        return (FailureCategory::Network, true);
    }
    if lower.contains("exited")
        || lower.contains("spawn")
        || lower.contains("broken pipe")
        || trimmed.contains("进程已退出")
        || trimmed.contains("连接已断开")
        || trimmed.contains("连接已关闭")
    {
        return (FailureCategory::Process, true);
    }
    (FailureCategory::Provider, true)
}
