//! Failure classification and structured `FailureDetail` construction for agent turns.
//! Delegates credential scrubbing to `crate::redaction` so all failure details persisted
//! or pushed to the desktop UI stay redacted and size-bounded.

use pamu_provider_api::{FailureCategory, FailureDetail, ProviderFailure};
use uuid::Uuid;

use crate::redaction::redact_secrets_with_values;

use super::terminal::{MAX_STRUCTURED_ITEM_BYTES, truncate_utf8_head};

pub(crate) use crate::redaction::redact_secrets;

/// Default Chinese summary used when a failed turn lacks a provider-supplied error summary.
pub(crate) const DEFAULT_TURN_FAILURE_SUMMARY: &str = "Provider 轮次失败";

/// Maximum byte length for a compact failure summary line.
pub(super) const MAX_FAILURE_SUMMARY_BYTES: usize = 1024;

/// Classifies an unstructured provider error string into a `FailureCategory` and default retryability.
pub fn classify_failure(raw_message: &str) -> (FailureCategory, bool) {
    let lower = raw_message.to_ascii_lowercase();
    if lower.contains("401")
        || lower.contains("403")
        || lower.contains("unauthorized")
        || lower.contains("unauthenticated")
        || lower.contains("invalid api key")
        || lower.contains("invalid_api_key")
        || lower.contains("authentication")
        || raw_message.contains("未登录")
        || raw_message.contains("认证失败")
    {
        return (FailureCategory::Auth, false);
    }
    if lower.contains("429")
        || lower.contains("rate limit")
        || lower.contains("rate_limit")
        || lower.contains("too many requests")
        || lower.contains("quota")
        || raw_message.contains("限流")
        || raw_message.contains("配额")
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
        || raw_message.contains("网络")
        || raw_message.contains("超时")
    {
        return (FailureCategory::Network, true);
    }
    if lower.contains("exited")
        || lower.contains("spawn")
        || lower.contains("broken pipe")
        || raw_message.contains("连接已断开")
        || raw_message.contains("连接已关闭")
        || raw_message.contains("无法接收命令")
        || raw_message.contains("无法启动")
    {
        return (FailureCategory::Process, true);
    }
    (FailureCategory::Provider, true)
}

/// Builds a redacted, bounded, and error-numbered `FailureDetail` from provider or fallback failure info.
pub fn build_failure_detail(
    provider_failure: Option<ProviderFailure>,
    fallback_error: Option<&str>,
    default_summary: &str,
    error_id: Uuid,
) -> FailureDetail {
    build_failure_detail_with_secrets(
        provider_failure,
        fallback_error,
        default_summary,
        error_id,
        &[],
    )
}

/// Builds a redacted, bounded, and error-numbered `FailureDetail`, additionally scrubbing `known_secrets`.
pub fn build_failure_detail_with_secrets(
    provider_failure: Option<ProviderFailure>,
    fallback_error: Option<&str>,
    default_summary: &str,
    error_id: Uuid,
    known_secrets: &[String],
) -> FailureDetail {
    match provider_failure {
        Some(failure) => {
            let redacted_summary =
                redact_secrets_with_values(failure.summary.trim(), known_secrets);
            let base_summary = if redacted_summary.is_empty() {
                default_summary.to_string()
            } else {
                redacted_summary
            };
            let (summary, _) = truncate_utf8_head(&base_summary, MAX_FAILURE_SUMMARY_BYTES);
            let (raw_detail, raw_detail_truncated) = match failure
                .detail
                .as_deref()
                .map(str::trim)
                .filter(|detail| !detail.is_empty())
            {
                Some(raw) => {
                    let redacted = redact_secrets_with_values(raw, known_secrets);
                    let (bounded, truncated) =
                        truncate_utf8_head(&redacted, MAX_STRUCTURED_ITEM_BYTES);
                    (Some(bounded), truncated)
                }
                None => (None, false),
            };
            FailureDetail {
                category: failure.category,
                code: failure.code.filter(|code| !code.trim().is_empty()),
                summary,
                error_id,
                retryable: failure.retryable,
                raw_detail,
                raw_detail_truncated,
                reset_at_ms: failure.reset_at_ms,
                retry_after_ms: failure.retry_after_ms,
            }
        }
        None => {
            let raw_text = fallback_error
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .unwrap_or(default_summary);
            let (category, retryable) = classify_failure(raw_text);
            let redacted = redact_secrets_with_values(raw_text, known_secrets);
            let (summary, summary_truncated) =
                truncate_utf8_head(&redacted, MAX_FAILURE_SUMMARY_BYTES);
            // Keep full redacted detail when it spans multiple lines or exceeds the compact summary.
            let (raw_detail, raw_detail_truncated) =
                if summary_truncated || redacted.contains('\n') || redacted != summary {
                    let (bounded, truncated) =
                        truncate_utf8_head(&redacted, MAX_STRUCTURED_ITEM_BYTES);
                    (Some(bounded), truncated)
                } else {
                    (None, false)
                };
            FailureDetail {
                category,
                code: None,
                summary,
                error_id,
                retryable,
                raw_detail,
                raw_detail_truncated,
                reset_at_ms: None,
                retry_after_ms: None,
            }
        }
    }
}
