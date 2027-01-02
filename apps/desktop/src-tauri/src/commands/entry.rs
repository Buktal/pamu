//! Unified desktop host IPC command boundary: main-window `CommandArg` extractor
//! and structured `HostCommandError` wrapper serializing `CommandFailureEnvelope`.

use pamu_agent_runtime::{
    CommandFailureCode, CommandFailureEnvelope, DiagnosticBundleError, RuntimeError,
    diagnostics::{self, stage},
};
use serde::{Serialize, Serializer};
use tauri::{
    AppHandle, Manager, Runtime, Webview, Window, Wry,
    ipc::{CommandArg, CommandItem, InvokeError},
};
use uuid::Uuid;

use crate::{
    host_store::{settings::SettingsError, settings_patch::SettingsPatchError},
    lifecycle::MAIN_WINDOW,
    providers::marketplace::terminal_auth::TerminalAuthPrepError,
};

/// Controlled English fallback message when a non-main WebView invokes a host command.
pub(crate) const MAIN_WINDOW_REQUIRED_MESSAGE: &str =
    "Host command is restricted to the main window";

/// Uniform result alias returned by every desktop host `#[tauri::command]`.
pub(crate) type HostResult<T> = Result<T, HostCommandError>;

/// Verified main-window extractor that automatically enforces main-window origin before command logic runs.
/// Implements Tauri v2's `CommandArg` trait so individual commands cannot omit the security guard.
/// Holds both `Window` and `Webview` handles because adding child WebViews makes `is_webview_window()` return `false`.
pub struct MainWindow<R: Runtime = Wry> {
    window: Window<R>,
    webview: Webview<R>,
}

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
    /// Returns the underlying verified primary `Window`.
    pub(crate) fn window(&self) -> &Window<R> {
        &self.window
    }

    /// Returns the underlying verified primary `Webview`.
    pub(crate) fn webview(&self) -> &Webview<R> {
        &self.webview
    }

    /// Returns the `AppHandle` associated with the verified primary window.
    pub(crate) fn app_handle(&self) -> &AppHandle<R> {
        self.window.app_handle()
    }
}

impl<'de, R: Runtime> CommandArg<'de, R> for MainWindow<R> {
    /// Extracts the caller `Webview` and rejects any window or webview label other than `"main"`.
    fn from_command(command: CommandItem<'de, R>) -> Result<Self, InvokeError> {
        let webview = Webview::<R>::from_command(command)?;
        let window = webview.window();
        ensure_main_window_label(window.label()).map_err(InvokeError::from)?;
        ensure_main_window_label(webview.label()).map_err(InvokeError::from)?;
        Ok(Self { window, webview })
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
/// `Pamu 错误编号` (`errorId`), and an optional sanitized diagnostic `detail` string.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostCommandError {
    error_id: Uuid,
    code: CommandFailureCode,
    summary: &'static str,
    detail: Option<String>,
}

impl HostCommandError {
    /// Creates and logs a host error without dynamic detail.
    pub(crate) fn host(
        code: CommandFailureCode,
        stage: &'static str,
        summary: &'static str,
    ) -> Self {
        let error_id = diagnostics::failure(stage, summary);
        Self {
            error_id,
            code,
            summary,
            detail: None,
        }
    }

    /// Creates a host error logging a controlled static summary alongside an optional redacted,
    /// home-dir-folded, 1024-byte-capped diagnostic detail payload.
    pub(crate) fn host_with_detail(
        code: CommandFailureCode,
        stage: &'static str,
        log_summary: &'static str,
        detail: impl Into<String>,
    ) -> Self {
        let raw = detail.into();
        let sanitized = diagnostics::sanitize_diagnostic_detail(&raw);
        let error_id = diagnostics::failure_with_detail(stage, log_summary, sanitized.as_deref());
        Self {
            error_id,
            code,
            summary: log_summary,
            detail: sanitized,
        }
    }

    /// Returns the `Pamu 错误编号` recorded in the diagnostic log stream for this failure.
    pub(crate) fn error_id(&self) -> Uuid {
        self.error_id
    }

    /// Returns the controlled static summary associated with this failure for native fallback dialogs.
    pub(crate) fn summary(&self) -> &'static str {
        self.summary
    }

    /// Builds the structured wire `CommandFailureEnvelope` serialized across Tauri IPC.
    pub(crate) fn envelope(&self) -> CommandFailureEnvelope {
        CommandFailureEnvelope {
            code: self.code,
            error_id: self.error_id.to_string(),
            detail: self.detail.clone(),
        }
    }
}

impl From<RuntimeError> for HostCommandError {
    /// Logs the runtime error's controlled summary and optional sanitized dynamic detail under `stage::RUNTIME`.
    fn from(error: RuntimeError) -> Self {
        match error.detail() {
            Some(detail) => {
                Self::host_with_detail(error.code(), stage::RUNTIME, error.summary(), detail)
            }
            None => Self::host(error.code(), stage::RUNTIME, error.summary()),
        }
    }
}

impl From<SettingsError> for HostCommandError {
    /// Logs the settings error summary under `stage::STORAGE` with its stable failure code.
    fn from(error: SettingsError) -> Self {
        Self::host(error.code(), stage::STORAGE, error.summary())
    }
}

impl From<SettingsPatchError> for HostCommandError {
    /// Converts a typed settings-patch domain error into a structured `HostCommandError`.
    fn from(error: SettingsPatchError) -> Self {
        match error {
            SettingsPatchError::Settings(err) => Self::from(err),
            SettingsPatchError::SecretStore(err) => {
                Self::host(err.code(), stage::STORAGE, err.summary())
            }
            SettingsPatchError::ProviderInstanceNotFound(instance_id) => Self::host_with_detail(
                CommandFailureCode::ProviderInstanceNotFound,
                stage::PROVIDER,
                "更新 Provider 设置失败",
                format!("找不到 Provider 实例：{instance_id}"),
            ),
            SettingsPatchError::ProxyApplyFailed(detail) => Self::host_with_detail(
                CommandFailureCode::InvalidSettings,
                stage::HOST,
                "应用全局出站代理配置失败",
                detail,
            ),
            SettingsPatchError::CustomCaApplyFailed(detail) => Self::host_with_detail(
                CommandFailureCode::InvalidSettings,
                stage::HOST,
                "应用自定义根证书配置失败",
                detail,
            ),
        }
    }
}

impl From<TerminalAuthPrepError> for HostCommandError {
    /// Converts an ACP terminal-auth preparation failure into a structured `HostCommandError`.
    fn from(error: TerminalAuthPrepError) -> Self {
        match error {
            TerminalAuthPrepError::InstanceNotFound(id) => Self::host_with_detail(
                CommandFailureCode::ProviderInstanceNotFound,
                stage::PROVIDER,
                "Target ACP instance not found",
                format!("Provider instance not found: {id}"),
            ),
            TerminalAuthPrepError::NotAcpInstance(id) => Self::host_with_detail(
                CommandFailureCode::AcpAuthMethodUnsupported,
                stage::PROVIDER,
                "Terminal authentication is only supported for generic ACP instances",
                format!("Instance {id} is not a generic ACP instance"),
            ),
            TerminalAuthPrepError::CliUnavailable(reason) => Self::host_with_detail(
                CommandFailureCode::ProviderAuthFailed,
                stage::PROVIDER,
                "ACP CLI is currently unavailable",
                reason,
            ),
            TerminalAuthPrepError::MethodNotFound {
                instance_id,
                method_id,
            } => Self::host_with_detail(
                CommandFailureCode::AcpAuthMethodUnsupported,
                stage::PROVIDER,
                "ACP terminal authentication method not found",
                format!(
                    "Instance {instance_id} does not declare terminal auth method: {method_id}"
                ),
            ),
            TerminalAuthPrepError::InvalidCommandChars {
                instance_id,
                method_id,
            } => Self::host_with_detail(
                CommandFailureCode::AcpAuthMethodUnsupported,
                stage::PROVIDER,
                "ACP terminal authentication command contains invalid characters",
                format!(
                    "Terminal auth method {method_id} on instance {instance_id} contains invalid control or shell metacharacters"
                ),
            ),
        }
    }
}

/// Runs a blocking closure on Tokio's blocking pool with unified join-error -> `HostCommandError` mapping.
pub(crate) async fn run_blocking_command<T, F>(
    code: CommandFailureCode,
    log_stage: &'static str,
    join_summary: &'static str,
    task: F,
) -> HostResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> HostResult<T> + Send + 'static,
{
    tokio::task::spawn_blocking(task)
        .await
        .map_err(|_| HostCommandError::host(code, log_stage, join_summary))?
}

/// Awaits one native OS file/folder dialog callback oneshot with unified `DialogFailed` error mapping.
pub(crate) async fn await_dialog_selection<T>(
    rx: tokio::sync::oneshot::Receiver<T>,
    log_stage: &'static str,
    error_summary: &'static str,
) -> HostResult<T> {
    rx.await.map_err(|_| {
        HostCommandError::host(CommandFailureCode::DialogFailed, log_stage, error_summary)
    })
}

impl From<DiagnosticBundleError> for HostCommandError {
    /// Logs the diagnostic bundle error summary under `stage::DIAGNOSTICS` with its stable failure code.
    fn from(error: DiagnosticBundleError) -> Self {
        Self::host(error.code(), stage::DIAGNOSTICS, error.summary())
    }
}

impl Serialize for HostCommandError {
    /// Serializes as a structured `CommandFailureEnvelope` JSON object (`{ code, errorId, detail }`).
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
