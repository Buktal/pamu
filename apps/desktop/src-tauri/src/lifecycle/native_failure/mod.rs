//! Native failure dialogs, controlled data-directory actions, and startup storage classification facade.

pub(super) mod copy;
mod dialogs;

pub(super) use self::copy::{
    FailureNotice, IssueSeverity, LocalizedText, StartupStorageFailure, TITLE_LOGS_UNAVAILABLE,
    TITLE_STARTUP_FAILURE, TITLE_UI_ERROR, classify_host_io_open_failure,
    classify_runtime_open_failure, classify_settings_open_failure, format_native_numbered_message,
};
pub(crate) use self::dialogs::show_cold_data_failure;
pub(super) use self::dialogs::{handle_storage_open_failure, show_issue};
