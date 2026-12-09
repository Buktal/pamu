//! Dedicated host IPC module for OS-native file, directory, executable, and save dialogs.
//! Keeps parent-window binding, oneshot callback bridging, and dialog error numbering in one place.

use std::path::PathBuf;

use pamu_agent_runtime::{CommandFailureCode, diagnostics::stage};
use tauri_plugin_dialog::{DialogExt, FilePath};
use tokio::sync::oneshot;

use super::{HostCommandError, HostResult, MainWindow};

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
        .set_parent(main.webview_window())
        .pick_folder(move |selection| {
            let _ = tx.send(selection);
        });
    let selection = rx.await.map_err(|_| {
        HostCommandError::host(
            CommandFailureCode::DialogFailed,
            stage::HOST,
            "无法读取目录选择结果",
        )
    })?;
    Ok(selection.and_then(file_path_to_string))
}

/// Opens a native folder dialog so the user can choose a custom managed worktree root directory.
#[tauri::command]
pub async fn shell_pick_worktrees_directory(main: MainWindow) -> HostResult<Option<String>> {
    shell_pick_workspace_directory(main).await
}

/// Opens a native multi-file dialog so the user can pick one or more local files to stage as turn attachments.
#[tauri::command]
pub async fn shell_pick_attachments(main: MainWindow) -> HostResult<Vec<String>> {
    let (tx, rx) = oneshot::channel();
    main.app_handle()
        .dialog()
        .file()
        .set_parent(main.webview_window())
        .pick_files(move |selection| {
            let _ = tx.send(selection);
        });
    let selection = rx.await.map_err(|_| {
        HostCommandError::host(
            CommandFailureCode::DialogFailed,
            stage::HOST,
            "无法读取附件文件选择结果",
        )
    })?;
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
        .set_parent(main.webview_window())
        .set_file_name(suggested_file_name)
        .add_filter(filter_label, extensions)
        .save_file(move |selection| {
            let _ = tx.send(selection);
        });
    let selection = rx.await.map_err(|_| {
        HostCommandError::host(CommandFailureCode::DialogFailed, error_stage, error_summary)
    })?;
    Ok(selection.and_then(file_path_to_path_buf))
}

/// Opens a native single-file dialog with optional Windows executable filters and returns the selected path.
async fn pick_single_executable_file(
    main: &MainWindow,
    #[cfg_attr(not(target_os = "windows"), allow(unused_variables))] filter_label: &str,
    #[cfg_attr(not(target_os = "windows"), allow(unused_variables))] extensions: &[&str],
) -> HostResult<Option<String>> {
    let (tx, rx) = oneshot::channel();
    let dialog = main
        .app_handle()
        .dialog()
        .file()
        .set_parent(main.webview_window());
    #[cfg(target_os = "windows")]
    let dialog = dialog
        .add_filter(filter_label, extensions)
        .add_filter("All Files", &["*"]);
    dialog.pick_file(move |selection| {
        let _ = tx.send(selection);
    });
    let selection = rx.await.map_err(|_| {
        HostCommandError::host(
            CommandFailureCode::DialogFailed,
            stage::HOST,
            "无法读取文件选择结果",
        )
    })?;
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
pub(super) fn file_path_to_string(path: FilePath) -> Option<String> {
    file_path_to_path_buf(path).map(|path_buf| path_buf.to_string_lossy().into_owned())
}

crate::define_command_fragment!(
    pub(crate) const COMMAND_FRAGMENT => [
        shell_pick_terminal_shell,
        shell_pick_provider_executable,
        shell_pick_workspace_directory,
        shell_pick_worktrees_directory,
        shell_pick_attachments,
    ]
);
