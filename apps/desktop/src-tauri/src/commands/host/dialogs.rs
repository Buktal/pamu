//! Dedicated host IPC module for OS-native file, directory, executable, and save dialogs.
//! Keeps parent-window binding, oneshot callback bridging, and dialog error numbering in one place.

use std::path::PathBuf;

use pamu_agent_runtime::diagnostics::stage;
use tauri_plugin_dialog::{DialogExt, FilePath};
use tokio::sync::oneshot;

use crate::commands::{HostResult, MainWindow, entry::await_dialog_selection};

/// Opens a native single-file dialog so the user can pick a custom terminal shell executable.
#[tauri::command]
pub async fn shell_pick_terminal_shell(main: MainWindow) -> HostResult<Option<String>> {
    pick_single_executable_file(&main, "Shell Executable", &["exe", "cmd", "bat"]).await
}

/// Opens a native single-file dialog so the user can pick a local CLI executable path.
#[tauri::command]
pub async fn shell_pick_provider_executable(main: MainWindow) -> HostResult<Option<String>> {
    pick_single_executable_file(
        &main,
        "CLI Executable",
        &["exe", "cmd", "bat", "js", "mjs", "cjs"],
    )
    .await
}

/// Opens a native folder dialog so the user can choose or relocate a local workspace directory.
#[tauri::command]
pub async fn shell_pick_workspace_directory(main: MainWindow) -> HostResult<Option<String>> {
    let (tx, rx) = oneshot::channel();
    main.app_handle()
        .dialog()
        .file()
        .set_parent(main.window())
        .pick_folder(move |selection| {
            let _ = tx.send(selection);
        });
    let selection = await_dialog_selection(rx, stage::HOST, "无法读取目录选择结果").await?;
    Ok(selection.and_then(file_path_to_string))
}

/// Opens a native single-file dialog so the user can pick a local `.zip` skill archive.
#[tauri::command]
pub async fn shell_pick_skill_archive(main: MainWindow) -> HostResult<Option<String>> {
    let (tx, rx) = oneshot::channel();
    main.app_handle()
        .dialog()
        .file()
        .set_parent(main.window())
        .add_filter("Skill Archive", &["zip"])
        .pick_file(move |selection| {
            let _ = tx.send(selection);
        });
    let selection = await_dialog_selection(rx, stage::HOST, "无法读取技能压缩包选择结果").await?;
    Ok(selection.and_then(file_path_to_string))
}

/// Opens a native single-file dialog so the user can pick a custom enterprise `.pem` root CA file.
#[tauri::command]
pub async fn shell_pick_ca_certificate(main: MainWindow) -> HostResult<Option<String>> {
    let (tx, rx) = oneshot::channel();
    main.app_handle()
        .dialog()
        .file()
        .set_parent(main.window())
        .add_filter("PEM Certificate", &["pem", "crt", "cer"])
        .pick_file(move |selection| {
            let _ = tx.send(selection);
        });
    let selection = await_dialog_selection(rx, stage::HOST, "无法读取自定义根证书选择结果").await?;
    Ok(selection.and_then(file_path_to_string))
}

/// Opens a native multi-file dialog so the user can pick one or more local files to stage as turn attachments.
#[tauri::command]
pub async fn shell_pick_attachments(main: MainWindow) -> HostResult<Vec<String>> {
    let (tx, rx) = oneshot::channel();
    main.app_handle()
        .dialog()
        .file()
        .set_parent(main.window())
        .pick_files(move |selection| {
            let _ = tx.send(selection);
        });
    let selection = await_dialog_selection(rx, stage::HOST, "无法读取附件文件选择结果").await?;
    Ok(selection
        .unwrap_or_default()
        .into_iter()
        .filter_map(file_path_to_string)
        .collect())
}

/// Opens a native Save dialog bound to the main window and returns the chosen local target path.
pub(crate) async fn pick_save_file_path(
    main: &MainWindow,
    suggested_file_name: &str,
    filter_label: &str,
    extensions: &[&str],
    error_stage: &'static str,
    error_summary: &'static str,
) -> HostResult<Option<PathBuf>> {
    let (tx, rx) = oneshot::channel();
    main.app_handle()
        .dialog()
        .file()
        .set_parent(main.window())
        .set_file_name(suggested_file_name)
        .add_filter(filter_label, extensions)
        .save_file(move |selection| {
            let _ = tx.send(selection);
        });
    let selection = await_dialog_selection(rx, error_stage, error_summary).await?;
    Ok(selection.and_then(file_path_to_path_buf))
}

/// Opens a native single-file dialog with optional Windows executable filters and returns the selected path.
async fn pick_single_executable_file(
    main: &MainWindow,
    filter_label: &str,
    extensions: &[&str],
) -> HostResult<Option<String>> {
    let (tx, rx) = oneshot::channel();
    let dialog = main.app_handle().dialog().file().set_parent(main.window());
    #[cfg(target_os = "windows")]
    let dialog = dialog
        .add_filter(filter_label, extensions)
        .add_filter("All Files", &["*"]);
    #[cfg(not(target_os = "windows"))]
    let _ = (filter_label, extensions);
    dialog.pick_file(move |selection| {
        let _ = tx.send(selection);
    });
    let selection = await_dialog_selection(rx, stage::HOST, "无法读取文件选择结果").await?;
    Ok(selection.and_then(file_path_to_string))
}

/// Extracts a local `PathBuf` from a desktop dialog selection, ignoring non-path URLs.
fn file_path_to_path_buf(path: FilePath) -> Option<PathBuf> {
    match path {
        FilePath::Path(path_buf) => Some(path_buf),
        FilePath::Url(_) => None,
    }
}

/// Converts a desktop dialog file selection into an owned UTF-8 path string.
pub(in crate::commands) fn file_path_to_string(path: FilePath) -> Option<String> {
    file_path_to_path_buf(path).map(|path_buf| path_buf.to_string_lossy().into_owned())
}
