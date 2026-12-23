//! Unified desktop host IPC command boundary: main-window `CommandArg` extractor
//! and structured `HostCommandError` wrapper serializing `CommandFailureEnvelope`.

use pamu_agent_runtime::{
    CommandFailureCode, CommandFailureEnvelope, DiagnosticBundleError, RuntimeError,
    diagnostics::{self, stage},
    redact_absolute_paths, redact_secrets,
};
use serde::{Serialize, Serializer};
use tauri::{
    AppHandle, Manager, Runtime, WebviewWindow, Wry,
    ipc::{CommandArg, CommandItem, InvokeError},
};
use uuid::Uuid;

use crate::{host_store::settings::SettingsError, lifecycle::MAIN_WINDOW};

/// Controlled English fallback message when a non-main WebView invokes a host command.
pub(crate) const MAIN_WINDOW_REQUIRED_MESSAGE: &str =
    "Host command is restricted to the main window";

/// Uniform result alias returned by every desktop host `#[tauri::command]`.
pub(crate) type HostResult<T> = Result<T, HostCommandError>;

/// Verified main-window extractor that automatically enforces main-window origin before command logic runs.
/// Implements Tauri v2's `CommandArg` trait so individual commands cannot omit the security guard.
pub struct MainWindow<R: Runtime = Wry>(WebviewWindow<R>);

/// Opaque Specta marker identifying Tauri-injected `MainWindow` extractors so exporters strip them
/// from frontend TypeScript command signatures without mutating Rust command signatures.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct InjectedMainWindowMarker;

impl<R: Runtime> specta::Type for MainWindow<R> {
    fn definition(_types: &mut specta::Types) -> specta::datatype::DataType {
        specta::datatype::DataType::Reference(specta::datatype::Reference::opaque(
            InjectedMainWindowMarker,
        ))
    }
}

impl<R: Runtime> MainWindow<R> {
    /// Returns the underlying verified primary `WebviewWindow`.
    pub(crate) fn webview_window(&self) -> &WebviewWindow<R> {
        &self.0
    }

    /// Returns the `AppHandle` associated with the verified primary window.
    pub(crate) fn app_handle(&self) -> &AppHandle<R> {
        self.0.app_handle()
    }
}

impl<'de, R: Runtime> CommandArg<'de, R> for MainWindow<R> {
    /// Extracts the caller `WebviewWindow` and rejects any label other than `"main"`.
    fn from_command(command: CommandItem<'de, R>) -> Result<Self, InvokeError> {
        let window = WebviewWindow::<R>::from_command(command)?;
        ensure_main_window_label(window.label()).map_err(InvokeError::from)?;
        Ok(Self(window))
    }
}

/// Validates that an IPC caller belongs to the application's primary `"main"` WebView.
pub(crate) fn ensure_main_window_label(label: &str) -> HostResult<()> {
    if label == MAIN_WINDOW {
        Ok(())
    } else {
        Err(HostCommandError::host(
            CommandFailureCode::MainWindowRequired,
            stage::WINDOW,
            MAIN_WINDOW_REQUIRED_MESSAGE,
        ))
    }
}

/// Unified serializable host IPC error pairing a stable `CommandFailureCode`, a logged
/// `Pamu 错误编号` (`errorId`), and a sanitized fallback message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostCommandError {
    error_id: Uuid,
    code: CommandFailureCode,
    message: String,
}

impl HostCommandError {
    /// Creates and logs a host error whose fallback message matches its controlled diagnostic summary.
    pub(crate) fn host(
        code: CommandFailureCode,
        stage: &'static str,
        summary: &'static str,
    ) -> Self {
        let error_id = diagnostics::failure(stage, summary);
        Self {
            error_id,
            code,
            message: summary.to_string(),
        }
    }

    /// Creates a host error logging a controlled static summary while scrubbing secrets and
    /// absolute filesystem paths from the fallback message.
    pub(crate) fn host_with_message(
        code: CommandFailureCode,
        stage: &'static str,
        log_summary: &'static str,
        message: impl Into<String>,
    ) -> Self {
        let error_id = diagnostics::failure(stage, log_summary);
        let scrubbed = redact_absolute_paths(&redact_secrets(&message.into()));
        Self {
            error_id,
            code,
            message: if scrubbed.trim().is_empty() {
                log_summary.to_string()
            } else {
                scrubbed
            },
        }
    }

    /// Returns the `Pamu 错误编号` recorded in the diagnostic log stream for this failure.
    pub(crate) fn error_id(&self) -> Uuid {
        self.error_id
    }

    /// Builds the structured wire `CommandFailureEnvelope` serialized across Tauri IPC.
    pub(crate) fn envelope(&self) -> CommandFailureEnvelope {
        CommandFailureEnvelope {
            code: self.code,
            error_id: self.error_id.to_string(),
            message: self.message.clone(),
        }
    }
}

impl From<RuntimeError> for HostCommandError {
    /// Logs the runtime error's controlled summary under `stage::RUNTIME` with its stable failure code.
    fn from(error: RuntimeError) -> Self {
        Self::host(error.code(), stage::RUNTIME, error.summary())
    }
}

impl From<SettingsError> for HostCommandError {
    /// Logs the settings error summary under `stage::STORAGE` with its stable failure code.
    fn from(error: SettingsError) -> Self {
        Self::host(error.code(), stage::STORAGE, error.summary())
    }
}

impl From<DiagnosticBundleError> for HostCommandError {
    /// Logs the diagnostic bundle error summary under `stage::DIAGNOSTICS` with its stable failure code.
    fn from(error: DiagnosticBundleError) -> Self {
        Self::host(error.code(), stage::DIAGNOSTICS, error.summary())
    }
}

impl Serialize for HostCommandError {
    /// Serializes as a structured `CommandFailureEnvelope` JSON object (`{ code, errorId, message }`).
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.envelope().serialize(serializer)
    }
}

impl specta::Type for HostCommandError {
    /// Exports `HostCommandError` identically to its wire representation `CommandFailureEnvelope`.
    fn definition(types: &mut specta::Types) -> specta::datatype::DataType {
        CommandFailureEnvelope::definition(types)
    }
}
