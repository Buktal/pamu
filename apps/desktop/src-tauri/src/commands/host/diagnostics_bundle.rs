//! Thin Tauri IPC command handler for direct offline streaming `.zip` diagnostic bundle export.
//! Delegates host snapshot assembly and atomic file streaming to `crate::diagnostics_bundle`.

use pamu_agent_runtime::{
    DiagnosticBundleExportResult,
    diagnostics::{self, stage},
};
use tauri::Manager;
use tauri_plugin_opener::OpenerExt;

use crate::commands::{HostResult, MainWindow};

use super::dialogs::pick_save_file_path;
use crate::{
    diagnostics_bundle::{export_host_diagnostic_bundle, suggested_bundle_file_name},
    host::DesktopHost,
};

/// Prompts for a native Save path, streams a redacted diagnostic `.zip` offline, and reveals it in the file manager.
#[tauri::command]
pub async fn shell_export_diagnostic_bundle(
    main: MainWindow,
) -> HostResult<DiagnosticBundleExportResult> {
    let suggested = suggested_bundle_file_name(main.app_handle());
    let target_path = pick_save_file_path(
        &main,
        &suggested,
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
            truncated: false,
            included_events: 0,
            omitted_events: 0,
        });
    };

    let runtime = main
        .app_handle()
        .state::<DesktopHost>()
        .services()
        .map(|services| services.runtime.clone());
    let summary =
        export_host_diagnostic_bundle(main.app_handle(), runtime.as_ref(), target_path.clone())
            .await?;

    let reveal_app = main.app_handle().clone();
    let reveal_path = target_path.clone();
    let _ = tokio::task::spawn_blocking(move || {
        let _ = reveal_app.opener().reveal_item_in_dir(&reveal_path);
    })
    .await;
    diagnostics::info(stage::DIAGNOSTICS, "已离线导出脱敏诊断包");
    Ok(DiagnosticBundleExportResult {
        saved: true,
        file_path: Some(target_path.to_string_lossy().into_owned()),
        bytes_written: summary.bytes_written,
        truncated: summary.truncated,
        included_events: summary.included_events,
        omitted_events: summary.omitted_events,
    })
}
