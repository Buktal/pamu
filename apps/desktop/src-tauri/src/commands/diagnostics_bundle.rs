//! Thin Tauri IPC command handlers for offline redacted diagnostic bundle preview and atomic `.zip` export.
//! Delegates host snapshot assembly, caching, and atomic file replacement to `crate::diagnostics_bundle`.

use pamu_agent_runtime::{
    AgentRuntime, CommandFailureCode, DiagnosticBundleExportResult, DiagnosticBundlePreview,
    diagnostics::{self, stage},
};
use tauri::{Manager, State};

use super::{HostCommandError, HostResult, MainWindow, dialogs::pick_save_file_path};
use crate::diagnostics_bundle::{
    DiagnosticBundlePreviewCache, build_host_diagnostic_bundle, write_zip_atomically,
};

/// Generates an in-memory redacted diagnostic bundle preview and caches its exact `.zip` bytes for export.
#[tauri::command]
pub async fn shell_preview_diagnostic_bundle(
    main: MainWindow,
    cache: State<'_, DiagnosticBundlePreviewCache>,
) -> HostResult<DiagnosticBundlePreview> {
    let runtime = main.app_handle().try_state::<AgentRuntime>();
    let built = build_host_diagnostic_bundle(main.app_handle(), runtime.as_deref()).await?;
    let preview = built.preview.clone();
    cache.store(built);
    Ok(preview)
}

/// Prompts for a native Save path and atomically writes the exact previewed redacted diagnostic `.zip` offline.
#[tauri::command]
pub async fn shell_export_diagnostic_bundle(
    main: MainWindow,
    cache: State<'_, DiagnosticBundlePreviewCache>,
) -> HostResult<DiagnosticBundleExportResult> {
    let (preview, zip_bytes) = match cache.snapshot() {
        Some(cached) => cached,
        None => {
            let runtime = main.app_handle().try_state::<AgentRuntime>();
            let built = build_host_diagnostic_bundle(main.app_handle(), runtime.as_deref()).await?;
            let preview = built.preview.clone();
            let bytes = built.zip_bytes.clone();
            cache.store(built);
            (preview, bytes)
        }
    };

    let target_path = pick_save_file_path(
        &main,
        &preview.suggested_file_name,
        "ZIP Archive",
        &["zip"],
        stage::DIAGNOSTICS,
        "无法读取诊断包保存路径",
    )
    .await?;

    let Some(target_path) = target_path else {
        return Ok(DiagnosticBundleExportResult {
            saved: false,
            file_path: None,
            bytes_written: 0,
            truncated: preview.truncated,
            included_events: preview.included_events,
            omitted_events: preview.omitted_events,
        });
    };

    let bytes_written = zip_bytes.len() as u64;
    let write_target = target_path.clone();
    tokio::task::spawn_blocking(move || write_zip_atomically(&write_target, &zip_bytes))
        .await
        .map_err(|_| {
            HostCommandError::host_with_message(
                CommandFailureCode::DiagnosticBundleFailed,
                stage::DIAGNOSTICS,
                "诊断包写入任务异常中止",
                "无法保存诊断包",
            )
        })?
        .map_err(|_| {
            HostCommandError::host_with_message(
                CommandFailureCode::DiagnosticBundleFailed,
                stage::DIAGNOSTICS,
                "无法将诊断包写入目标路径",
                "无法将诊断包写入所选位置，请检查目录写入权限后重试",
            )
        })?;

    cache.clear();
    diagnostics::info(stage::DIAGNOSTICS, "已离线导出脱敏诊断包");
    Ok(DiagnosticBundleExportResult {
        saved: true,
        file_path: Some(target_path.to_string_lossy().into_owned()),
        bytes_written,
        truncated: preview.truncated,
        included_events: preview.included_events,
        omitted_events: preview.omitted_events,
    })
}

crate::define_command_fragment!(
    pub(crate) const COMMAND_FRAGMENT => [
        shell_preview_diagnostic_bundle,
        shell_export_diagnostic_bundle,
    ]
);
