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

/// Scans text for an embedded RFC 3339 UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`) and returns epoch ms.
fn extract_iso_timestamp_from_text(text: &str) -> Option<i64> {
    let bytes = text.as_bytes();
    if bytes.len() < 20 {
        return None;
    }
    for start in 0..=bytes.len().saturating_sub(20) {
        if bytes[start + 4] == b'-'
            && bytes[start + 7] == b'-'
            && (bytes[start + 10] == b'T' || bytes[start + 10] == b' ')
            && bytes[start + 13] == b':'
            && bytes[start + 16] == b':'
        {
            let slice = &text[start..];
            let end = slice
                .find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '-' | ':' | '.' | '+')))
                .unwrap_or(slice.len());
            if let Some(ms) = parse_rfc3339_utc_ms(&slice[..end]) {
                return Some(ms);
            }
        }
    }
    None
}

/// Parses an RFC 3339 timestamp (`YYYY-MM-DDTHH:MM:SS[.fff](Z|+HH:MM|-HH:MM)`) into epoch ms.
pub fn parse_rfc3339_utc_ms(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.len() < 20 {
        return None;
    }
    let year: i64 = s.get(0..4)?.parse().ok()?;
    let month: u64 = s.get(5..7)?.parse().ok()?;
    let day: u64 = s.get(8..10)?.parse().ok()?;
    let hour: i64 = s.get(11..13)?.parse().ok()?;
    let minute: i64 = s.get(14..16)?.parse().ok()?;
    let second: i64 = s.get(17..19)?.parse().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }
    let mut rest = s.get(19..)?;
    let mut millis: i64 = 0;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits_len = after_dot.bytes().take_while(|b| b.is_ascii_digit()).count();
        let frac = &after_dot[..digits_len];
        if !frac.is_empty() {
            let mut padded = frac.chars().take(3).collect::<String>();
            while padded.len() < 3 {
                padded.push('0');
            }
            millis = padded.parse().ok()?;
        }
        rest = &after_dot[digits_len..];
    }
    let offset_secs: i64 = if rest.eq_ignore_ascii_case("Z") {
        0
    } else if (rest.starts_with('+') || rest.starts_with('-')) && rest.len() == 6 {
        let sign = if rest.starts_with('+') { 1 } else { -1 };
        let oh: i64 = rest.get(1..3)?.parse().ok()?;
        let om: i64 = rest.get(4..6)?.parse().ok()?;
        sign * (oh * 3_600 + om * 60)
    } else {
        return None;
    };

    let days = civil_to_days(year, month, day);
    let total_secs = days * 86_400 + hour * 3_600 + minute * 60 + second - offset_secs;
    total_secs.checked_mul(1_000)?.checked_add(millis)
}

/// Converts a UTC civil date `(year, month, day)` to Unix epoch days (Howard Hinnant formula).
fn civil_to_days(year: i64, month: u64, day: u64) -> i64 {
    let adj_year = year - i64::from(month <= 2);
    let era = if adj_year >= 0 {
        adj_year
    } else {
        adj_year - 399
    } / 400;
    let yoe = (adj_year - era * 400) as u64;
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

/// Maps an English month name or 3-letter abbreviation to `1..=12`.
fn parse_english_month(token: &str) -> Option<u64> {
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
fn extract_try_again_at_from_text(text: &str) -> Option<i64> {
    let lower = text.to_ascii_lowercase();
    let pos = lower
        .find("try again at ")
        .or_else(|| lower.find("resets at "))?;
    let tail = text[pos..]
        .split_once(" at ")
        .map(|(_, after)| after.trim())?;
    // Handle `YYYY-MM-DD HH:MM(:SS)?` without trailing `Z` as UTC.
    if tail.len() >= 16
        && tail.as_bytes()[4] == b'-'
        && tail.as_bytes()[7] == b'-'
        && tail.as_bytes()[13] == b':'
    {
        let year: i64 = tail.get(0..4)?.parse().ok()?;
        let month: u64 = tail.get(5..7)?.parse().ok()?;
        let day: u64 = tail.get(8..10)?.parse().ok()?;
        let hour: i64 = tail.get(11..13)?.parse().ok()?;
        let minute: i64 = tail.get(14..16)?.parse().ok()?;
        let second: i64 = tail.get(17..19).and_then(|s| s.parse().ok()).unwrap_or(0);
        if (1..=12).contains(&month) && (1..=31).contains(&day) && hour <= 23 && minute <= 59 {
            let secs =
                civil_to_days(year, month, day) * 86_400 + hour * 3_600 + minute * 60 + second;
            return secs.checked_mul(1_000);
        }
    }
    // Handle `<Mon> <DD>, <YYYY>[,] <H>:<MM> [AM|PM]` (e.g. `Dec 7, 2026, 3:45 PM`).
    let tokens: Vec<&str> = tail
        .split(|c: char| c.is_whitespace() || c == ',')
        .filter(|t| !t.is_empty())
        .collect();
    if tokens.len() < 4 {
        return None;
    }
    let month = parse_english_month(tokens[0])?;
    let day: u64 = tokens[1]
        .trim_end_matches(|c: char| !c.is_ascii_digit())
        .parse()
        .ok()?;
    let year: i64 = tokens[2].parse().ok()?;
    let (h_str, m_str) = tokens[3].split_once(':')?;
    let mut hour: i64 = h_str.parse().ok()?;
    let minute: i64 = m_str
        .trim_end_matches(|c: char| !c.is_ascii_digit())
        .parse()
        .ok()?;
    let meridiem = tokens
        .get(4)
        .map(|s| s.trim_matches('.').to_ascii_lowercase());
    match meridiem.as_deref() {
        Some("pm") if hour < 12 => hour += 12,
        Some("am") if hour == 12 => hour = 0,
        _ => {}
    }
    if !(1..=31).contains(&day) || !(0..=23).contains(&hour) || !(0..=59).contains(&minute) {
        return None;
    }
    let secs = civil_to_days(year, month, day) * 86_400 + hour * 3_600 + minute * 60;
    secs.checked_mul(1_000)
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
        rest = rest[unit_len..].trim_start_matches([' ', ',', 'a', 'n', 'd']);
        if unit.is_empty() {
            break;
        }
    }
    (matched_any && total_ms > 0).then_some(total_ms)
}

/// Falls back to message keyword heuristics when structured status and code are absent.
fn classify_from_message(raw_message: &str) -> (FailureCategory, bool) {
    let trimmed = raw_message.trim();
    if trimmed.is_empty() {
        return (FailureCategory::Unknown, true);
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("401")
        || lower.contains("403")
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
    if lower.contains("429")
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
