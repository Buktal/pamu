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

/// Verifies `HostWakeEvent` serializes with camelCase wall-clock and sleep-delta fields.
#[test]
fn serializes_host_wake_event_wire_payload() {
    let event = super::HostWakeEvent {
        wall_time_ms: 1_750_000_600_000,
        sleep_delta_ms: 600_000,
    };
    let value = serde_json::to_value(event).unwrap();
    assert_eq!(
        value,
        serde_json::json!({
            "wallTimeMs": 1_750_000_600_000_i64,
            "sleepDeltaMs": 600_000_i64,
        })
    );
    let round_trip: super::HostWakeEvent = serde_json::from_value(value).unwrap();
    assert_eq!(round_trip, event);
}

/// Verifies strict font-family validation, normalization, length bounds, and CSS stack formatting.
#[test]
fn validates_font_families_and_formats_css_stacks_safely() {
    use super::typography::{
        DEFAULT_CODE_FONT_STACK, DEFAULT_UI_FONT_STACK, MAX_FONT_FAMILY_CHARS,
        format_css_font_stack, is_valid_font_family, normalize_and_validate_font_family,
    };

    assert_eq!(normalize_and_validate_font_family(None), Ok(None));
    assert_eq!(normalize_and_validate_font_family(Some("   ")), Ok(None));
    assert_eq!(
        normalize_and_validate_font_family(Some("  JetBrainsMono Nerd Font  ")),
        Ok(Some("JetBrainsMono Nerd Font".to_string()))
    );
    assert_eq!(
        normalize_and_validate_font_family(Some("Inter,  微软雅黑,  M+ 1m")),
        Ok(Some("Inter, 微软雅黑, M+ 1m".to_string()))
    );
    assert!(is_valid_font_family("MesloLGS NF"));
    assert!(is_valid_font_family("SF Pro Display"));
    assert!(is_valid_font_family("霞鹜文楷等宽"));

    // Boundary check: exact 128 chars passes, 129 chars fails.
    let exact_cap = "A".repeat(MAX_FONT_FAMILY_CHARS);
    assert_eq!(
        normalize_and_validate_font_family(Some(&exact_cap)),
        Ok(Some(exact_cap))
    );
    let over_cap = "A".repeat(MAX_FONT_FAMILY_CHARS + 1);
    assert!(normalize_and_validate_font_family(Some(&over_cap)).is_err());

    // Rejects quotes, semicolons, script close tags, newlines, backslashes, CSS functions, and empty entries.
    for malicious in [
        "Inter'; alert(1); //",
        "Inter\"; color: red",
        "Mono</script><script>alert(1)</script>",
        "Font\nwindow.pwn=1",
        "Font\r\nBad",
        "Font\\Name",
        "url(https://evil.example/font.woff2)",
        "Inter, , Consolas",
        ",",
        "---",
        "Font{color:red}",
        "Font`backtick`",
    ] {
        assert!(
            normalize_and_validate_font_family(Some(malicious)).is_err(),
            "expected malicious font input to be rejected: {malicious:?}"
        );
        assert!(!is_valid_font_family(malicious));
        assert!(format_css_font_stack(malicious, DEFAULT_CODE_FONT_STACK).is_none());
    }

    // Formats custom families quoted while preserving generic CSS family keywords unquoted.
    let ui_stack = format_css_font_stack("Inter, sans-serif", DEFAULT_UI_FONT_STACK).unwrap();
    assert!(ui_stack.starts_with("\"Inter\", sans-serif, ui-sans-serif"));
    let term_stack = format_css_font_stack("MesloLGS NF", DEFAULT_CODE_FONT_STACK).unwrap();
    assert!(term_stack.starts_with("\"MesloLGS NF\", \"JetBrains Mono Variable\""));
}
