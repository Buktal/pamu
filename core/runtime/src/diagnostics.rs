//! Shared diagnostic records for the runtime and its hosts.
//! Only controlled summaries belong in this stream.

use uuid::Uuid;

pub const LOG_TARGET: &str = "pamu::diagnostics";

/// Shared user-facing summary when local SQLite or desktop settings require a newer Pamu build.
pub const UNSUPPORTED_DATA_VERSION_SUMMARY: &str =
    "本地数据来自更高版本的 Pamu，请升级 Pamu 后再打开";

pub use pamu_platform::diagnostics::stage;

/// Records a completed lifecycle step with an application-owned summary.
pub fn info(stage: &'static str, summary: &'static str) {
    log::info!(target: LOG_TARGET, stage = stage; "{summary}");
}

/// Assigns and records an identifier for a failure.
pub fn failure(stage: &'static str, summary: &'static str) -> Uuid {
    let id = Uuid::new_v4();
    failure_with_id(stage, id, summary);
    id
}

/// Records an unfinished prior run and returns its new failure identifier.
pub fn unfinished_run(stage: &'static str, summary: &'static str, previous_run_id: Uuid) -> Uuid {
    let id = Uuid::new_v4();
    let error_id = id.to_string();
    let previous = previous_run_id.to_string();
    log::warn!(
        target: LOG_TARGET,
        stage = stage,
        error_id = error_id.as_str(),
        previous_run_id = previous.as_str();
        "{summary}"
    );
    id
}

/// Records another observation of an existing failure.
pub fn failure_with_id(stage: &'static str, id: Uuid, summary: &'static str) {
    let error_id = id.to_string();
    log::error!(target: LOG_TARGET, stage = stage, error_id = error_id.as_str(); "{summary}");
}

/// Delimiter prefix shared between formatted diagnostic messages and legacy failure parsing.
pub const ERROR_ID_PREFIX: &str = "\n错误编号：";

/// Sanitizes dynamic diagnostic detail by scrubbing secrets, folding the user's home directory
/// prefix to `~`, trimming whitespace, and truncating to `MAX_IPC_ERROR_DETAIL_BYTES`.
pub fn sanitize_diagnostic_detail(raw: &str) -> Option<String> {
    let redacted = crate::redact_secrets(raw);
    let folded = fold_home_dir_prefix(&redacted);
    let trimmed = folded.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (capped, _) = crate::truncate_utf8_head(
        trimmed,
        crate::host_contracts::errors::MAX_IPC_ERROR_DETAIL_BYTES,
    );
    let final_trimmed = capped.trim();
    (!final_trimmed.is_empty()).then(|| final_trimmed.to_string())
}

/// Replaces boundary-aligned occurrences of the user's home directory prefix (case-insensitive on Windows) with `~`.
fn fold_home_dir_prefix(input: &str) -> String {
    let Some(home) = pamu_platform::paths::user_home_dir() else {
        return input.to_string();
    };
    crate::diagnostics_bundle::fold_home_dir_paths(input, &home)
}

/// Assigns and records an identifier for a failure together with optional sanitized diagnostic detail.
pub fn failure_with_detail(
    stage: &'static str,
    summary: &'static str,
    detail: Option<&str>,
) -> Uuid {
    let id = Uuid::new_v4();
    let error_id = id.to_string();
    if let Some(detail) = detail.and_then(sanitize_diagnostic_detail) {
        log::error!(
            target: LOG_TARGET,
            stage = stage,
            error_id = error_id.as_str(),
            detail = detail.as_str();
            "{summary}"
        );
    } else {
        log::error!(target: LOG_TARGET, stage = stage, error_id = error_id.as_str(); "{summary}");
    }
    id
}

/// Attaches the identifier to an existing user-facing error message.
pub fn numbered_message(message: impl std::fmt::Display, id: Uuid) -> String {
    format!("{message}{ERROR_ID_PREFIX}{id}")
}
