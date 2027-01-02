//! Unit tests for host IPC contract wire serialization invariants.

use crate::model::RuntimeExitSummary;

use super::updater::{
    DesktopUpdateErrorContext, DesktopUpdateInstallOutcome, DesktopUpdatePackagingKind,
    DesktopUpdateStatus,
};

/// Requires one snapshot path and rejects the retired optional-path restore request.
#[test]
fn database_restore_requires_one_snapshot_path() {
    let request = serde_json::json!({"snapshotPath": "C:\\backup\\pamu.sqlite3"});
    let decoded: super::DatabaseRestoreRequest = serde_json::from_value(request.clone()).unwrap();
    assert_eq!(serde_json::to_value(decoded).unwrap(), request);
    for retired in [
        serde_json::json!({}),
        serde_json::json!({"backupFilename": "manual.sqlite3", "customPath": null}),
        serde_json::json!({"backupFilename": null, "customPath": "C:\\backup.sqlite3"}),
    ] {
        assert!(serde_json::from_value::<super::DatabaseRestoreRequest>(retired).is_err());
    }
}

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
        summary: RuntimeExitSummary::default(),
    };
    let value = serde_json::to_value(&outcome).unwrap();
    assert_eq!(value["kind"], "needs_confirmation");
    assert_eq!(value["activeTurns"], 2);
    assert_eq!(value["pendingApprovals"], 1);
}

/// Verifies `LocalMcpSettings` defaults, secret-ref ownership/clearing, port bounds, and LAN auth guard.
#[test]
fn local_mcp_settings_enforces_bounds_lan_token_and_secret_ref_clearing() {
    use pamu_provider_api::PermissionMode;

    use super::settings::{LocalMcpHttpBindMode, LocalMcpSettings};

    let defaults = LocalMcpSettings::default();
    assert!(!defaults.enabled);
    assert!(!defaults.http_enabled);
    assert_eq!(defaults.http_bind_mode, LocalMcpHttpBindMode::Loopback);
    assert_eq!(defaults.max_permission_mode, PermissionMode::AutoEdit);
    assert!(defaults.default_use_worktree);
    assert!(!defaults.allow_model_override);
    assert!(!defaults.internal_agent_bridge_enabled);
    assert!(defaults.clone().normalize_and_validate().is_ok());

    // Privileged port (< 1024) must fail validation.
    let bad_port = LocalMcpSettings {
        http_port: Some(80),
        ..LocalMcpSettings::default()
    };
    assert!(bad_port.normalize_and_validate().is_err());

    // LAN exposure without a token secretRef must fail closed.
    let lan_no_token = LocalMcpSettings {
        enabled: true,
        http_enabled: true,
        http_bind_mode: LocalMcpHttpBindMode::Lan,
        http_port: Some(38421),
        http_auth_token_secret_ref: None,
        ..LocalMcpSettings::default()
    };
    assert!(lan_no_token.normalize_and_validate().is_err());

    // Valid LAN exposure with a `sec_*` token clears both token and `http_enabled` on vault reset.
    let mut lan_valid = LocalMcpSettings {
        enabled: true,
        http_enabled: true,
        http_bind_mode: LocalMcpHttpBindMode::Lan,
        http_port: Some(38421),
        http_auth_token_secret_ref: Some("sec_0123456789abcdef0123456789abcdef".to_string()),
        ..LocalMcpSettings::default()
    }
    .normalize_and_validate()
    .unwrap();
    assert_eq!(
        lan_valid.owned_secret_refs(),
        vec!["sec_0123456789abcdef0123456789abcdef".to_string()]
    );
    assert_eq!(lan_valid.clear_secret_refs(), 1);
    assert!(lan_valid.owned_secret_refs().is_empty());
    assert!(!lan_valid.http_enabled);
    assert!(lan_valid.normalize_and_validate().is_ok());
}

/// Verifies `OutboundProxySettingsPatch` requires explicit `mode` (no silent default to `system`),
/// full-replaces omitted non-secret fields to `None`, and preserves 3-state `password` semantics.
#[test]
fn outbound_proxy_patch_requires_mode_and_preserves_three_state_password() {
    use super::settings::{OutboundProxyMode, OutboundProxySettingsPatch};

    // Omitting `mode` must be rejected rather than silently defaulting to `system`.
    assert!(
        serde_json::from_value::<OutboundProxySettingsPatch>(serde_json::json!({
            "customUrl": "http://127.0.0.1:7890"
        }))
        .is_err()
    );

    // Explicit `mode` with omitted `password` -> `None` (keep existing vault secret).
    let keep: OutboundProxySettingsPatch = serde_json::from_value(serde_json::json!({
        "mode": "custom",
        "customUrl": "http://127.0.0.1:7890"
    }))
    .unwrap();
    assert_eq!(keep.mode, OutboundProxyMode::Custom);
    assert_eq!(keep.custom_url.as_deref(), Some("http://127.0.0.1:7890"));
    assert_eq!(keep.no_proxy, None);
    assert_eq!(keep.username, None);
    assert_eq!(keep.password, None);

    // Explicit `password: null` -> `Some(None)` (clear stored secret).
    let clear: OutboundProxySettingsPatch = serde_json::from_value(serde_json::json!({
        "mode": "custom",
        "customUrl": "http://127.0.0.1:7890",
        "password": null
    }))
    .unwrap();
    assert_eq!(clear.password, Some(None));

    // Explicit `password: "secret"` -> `Some(Some("secret"))` (replace stored secret).
    let replace: OutboundProxySettingsPatch = serde_json::from_value(serde_json::json!({
        "mode": "direct",
        "password": "secret"
    }))
    .unwrap();
    assert_eq!(replace.mode, OutboundProxyMode::Direct);
    assert_eq!(replace.password, Some(Some("secret".to_string())));
}
