//! Unit tests for host IPC contract wire serialization invariants.

use crate::model::RuntimeExitSummary;

use super::updater::{
    DesktopUpdateErrorContext, DesktopUpdateInstallOutcome, DesktopUpdatePackagingKind,
    DesktopUpdateStatus,
};

// Verifies updater enums serialize to the exact kebab-case tags documented in ADR 0009.
#[test]
fn serializes_updater_status_and_context_literals() {
    assert_eq!(
        serde_json::to_string(&DesktopUpdateStatus::UpToDate).unwrap(),
        r#""up-to-date""#
    );
    assert_eq!(
        serde_json::to_string(&DesktopUpdateStatus::Preparing).unwrap(),
        r#""preparing""#
    );
    assert_eq!(
        serde_json::to_string(&DesktopUpdateErrorContext::Verify).unwrap(),
        r#""verify""#
    );
    assert_eq!(
        serde_json::to_string(&DesktopUpdatePackagingKind::Appimage).unwrap(),
        r#""appimage""#
    );
}

// Verifies DesktopUpdateInstallOutcome uses snake_case tag with camelCase variant fields.
#[test]
fn serializes_install_outcome_tagged_union() {
    let outcome = DesktopUpdateInstallOutcome::NeedsConfirmation {
        active_turns: 2,
        pending_approvals: 1,
        unsaved_files: 3,
        summary: RuntimeExitSummary::default(),
    };
    let value = serde_json::to_value(&outcome).unwrap();
    assert_eq!(value["kind"], "needs_confirmation");
    assert_eq!(value["activeTurns"], 2);
    assert_eq!(value["pendingApprovals"], 1);
    assert_eq!(value["unsavedFiles"], 3);
}
