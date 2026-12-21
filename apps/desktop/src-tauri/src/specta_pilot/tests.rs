//! Acceptance tests for the `tauri-specta` v2 pilot: deterministic TS binding export,
//! zero `MainWindow` leakage, complete coverage of all 10 commands + 2 events, and wire round-trip.

#![allow(clippy::too_many_lines)]

use std::{fs, path::PathBuf};

use pamu_agent_runtime::{
    CommandFailureCode, CommandFailureEnvelope,
    diagnostics::stage,
    host_contracts::MenuAction,
    updater::{DesktopUpdatePackagingKind, DesktopUpdateState, DesktopUpdateStatus},
};

use super::{MenuActionEvent, PamuTypescript, UpdaterStateEvent, pilot_builder};
use crate::commands::HostCommandError;

/// Resolves the workspace-committed pilot binding path under `packages/contracts/specta-pilot.ts`.
fn pilot_bindings_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../packages/contracts/specta-pilot.ts")
}

/// Exports the pilot TypeScript bindings deterministically and asserts every required command,
/// event, `CommandFailureEnvelope` error result, and `MainWindow` extractor omission.
#[test]
fn export_specta_pilot_bindings_and_verify_surface() {
    let builder = pilot_builder();
    let out_path = pilot_bindings_path();
    builder
        .export(PamuTypescript::default(), &out_path)
        .expect("export tauri-specta pilot TypeScript bindings");

    let first = fs::read_to_string(&out_path).expect("read exported specta-pilot.ts");

    // Re-export to a temporary path to prove byte-for-byte determinism across runs.
    let temp = tempfile::tempdir().expect("create temp dir");
    let second_path = temp.path().join("specta-pilot.ts");
    builder
        .export(PamuTypescript::default(), &second_path)
        .expect("re-export specta-pilot.ts");
    let second = fs::read_to_string(&second_path).expect("read second export");
    assert_eq!(first, second, "tauri-specta export must be deterministic");

    // Verify all 10 pilot commands are exported with camelCase accessors and original Tauri wire names.
    for (accessor, wire_name) in [
        ("agentSubscribe", "agent_subscribe"),
        ("agentTerminalAttach", "agent_terminal_attach"),
        ("agentTerminalCreate", "agent_terminal_create"),
        ("agentSearchWorkspaceFiles", "agent_search_workspace_files"),
        (
            "agentReadWorkspaceFilePreview",
            "agent_read_workspace_file_preview",
        ),
        (
            "agentValidateWorkspaceReferences",
            "agent_validate_workspace_references",
        ),
        ("shellOpenInExternalEditor", "shell_open_in_external_editor"),
        ("shellGetUpdateState", "shell_get_update_state"),
        (
            "shellExportDiagnosticBundle",
            "shell_export_diagnostic_bundle",
        ),
        (
            "shellGetPendingExitSummary",
            "shell_get_pending_exit_summary",
        ),
    ] {
        assert!(
            first.contains(&format!("{accessor}: (")),
            "missing exported command accessor `{accessor}`"
        );
        assert!(
            first.contains(&format!("\"{wire_name}\"")),
            "missing Tauri invoke wire name `{wire_name}`"
        );
    }

    // Verify both Channel<T> commands emit typed `Channel<...>` parameters.
    assert!(
        first.contains("Channel<StreamMessage_Serialize>"),
        "expected typed `Channel<StreamMessage_Serialize>` for `agent_subscribe`"
    );
    assert!(
        first.contains("Channel<TerminalStreamEvent_Serialize>"),
        "expected typed `Channel<TerminalStreamEvent_Serialize>` for `agent_terminal_attach`"
    );

    // Verify structured `Result<T, CommandFailureEnvelope>` error return types.
    assert!(
        first.contains("CommandFailureEnvelope"),
        "expected structured `CommandFailureEnvelope` error type in exported bindings"
    );

    // Verify both backend push events are exported under their real `pamu://` event names.
    assert!(
        first.contains("pamu://updater-state"),
        "missing `pamu://updater-state` event binding"
    );
    assert!(
        first.contains("pamu://menu-action"),
        "missing `pamu://menu-action` event binding"
    );

    // Verify injected `MainWindow` extractors never leak into frontend parameters or exported types.
    assert!(
        !first.contains("MainWindow"),
        "injected `MainWindow` extractor leaked into generated TypeScript bindings"
    );
    assert!(
        !first.contains("_main:") && !first.contains("main:"),
        "injected `main`/`_main` parameter name leaked into generated TypeScript command signatures"
    );
}

/// Verifies Rust-side wire serialization for `HostCommandError` -> `CommandFailureEnvelope`
/// and typed `tauri_specta::Event` wrappers matches the exported TypeScript contract.
#[test]
fn pilot_error_envelope_and_event_payloads_round_trip() {
    let err = HostCommandError::host(
        CommandFailureCode::MainWindowRequired,
        stage::WINDOW,
        "仅主窗口允许调用该宿主能力",
    );
    let json = serde_json::to_value(&err).expect("serialize HostCommandError");
    let round_trip: CommandFailureEnvelope =
        serde_json::from_value(json).expect("deserialize CommandFailureEnvelope");
    assert_eq!(round_trip.code, CommandFailureCode::MainWindowRequired);
    assert_eq!(round_trip.error_id, err.error_id().to_string());
    assert_eq!(round_trip.message, "仅主窗口允许调用该宿主能力");

    let updater_event = UpdaterStateEvent(DesktopUpdateState {
        status: DesktopUpdateStatus::Idle,
        current_version: "0.1.0".into(),
        available_version: None,
        downloaded_version: None,
        release_notes: None,
        release_date: None,
        download_url: None,
        in_app_update_supported: true,
        packaging_kind: DesktopUpdatePackagingKind::Nsis,
        checked_at: None,
        download_progress: None,
        message: None,
        error_context: None,
        error_id: None,
        can_retry: false,
        endpoint_overridden: false,
    });
    let updater_json = serde_json::to_value(&updater_event).expect("serialize UpdaterStateEvent");
    let updater_back: UpdaterStateEvent =
        serde_json::from_value(updater_json).expect("deserialize UpdaterStateEvent");
    assert_eq!(updater_back.0.status, DesktopUpdateStatus::Idle);
    assert_eq!(updater_back.0.current_version, "0.1.0");

    let menu_event = MenuActionEvent(MenuAction::OpenSettings);
    let menu_json = serde_json::to_value(&menu_event).expect("serialize MenuActionEvent");
    assert_eq!(menu_json, serde_json::json!("open-settings"));
    let menu_back: MenuActionEvent =
        serde_json::from_value(menu_json).expect("deserialize MenuActionEvent");
    assert_eq!(menu_back.0, MenuAction::OpenSettings);
}
