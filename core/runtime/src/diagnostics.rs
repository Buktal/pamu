//! Shared diagnostic records for the runtime and its hosts.
//! Only controlled summaries belong in this stream.

use uuid::Uuid;

pub const LOG_TARGET: &str = "pamu::diagnostics";

/// Shared user-facing summary when local SQLite or desktop settings require a newer Pamu build.
pub const UNSUPPORTED_DATA_VERSION_SUMMARY: &str =
    "本地数据来自更高版本的 Pamu，请升级 Pamu 后再打开";

/// Stage names for diagnostic records; the single source shared by the runtime and hosts.
pub mod stage {
    pub const HOST: &str = "host";
    pub const STARTUP: &str = "startup";
    pub const STORAGE: &str = "storage";
    pub const WINDOW: &str = "window";
    pub const UI: &str = "ui";
    pub const READY: &str = "ready";
    pub const ACTIVATION: &str = "activation";
    pub const EXIT: &str = "exit";
    pub const LOGGING: &str = "logging";
    pub const RUNTIME: &str = "runtime";
    pub const PROVIDER: &str = "provider";
    pub const DIAGNOSTICS: &str = "diagnostics";
    pub const UPDATER: &str = "updater";
}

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

/// Attaches the identifier to an existing user-facing error message.
pub fn numbered_message(message: impl std::fmt::Display, id: Uuid) -> String {
    format!("{message}{ERROR_ID_PREFIX}{id}")
}
