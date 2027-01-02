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
    assert_eq!(
        normalize_and_validate_font_family(Some("'JetBrains Mono', 'PingFang SC', monospace")),
        Ok(Some("JetBrains Mono, PingFang SC, monospace".to_string()))
    );
    assert_eq!(
        normalize_and_validate_font_family(Some(r#""霞鹜文楷", "PingFang SC", sans-serif"#)),
        Ok(Some("霞鹜文楷, PingFang SC, sans-serif".to_string()))
    );
    assert!(is_valid_font_family("MesloLGS NF"));
    assert!(is_valid_font_family("SF Pro Display"));
    assert!(is_valid_font_family("霞鹜文楷等宽"));
    assert!(is_valid_font_family(
        "'JetBrains Mono', 'PingFang SC', monospace"
    ));
    assert!(is_valid_font_family(
        r#""霞鹜文楷", "PingFang SC", sans-serif"#
    ));

    // Boundary check: exact 128 chars passes, 129 chars fails.
    let exact_cap = "A".repeat(MAX_FONT_FAMILY_CHARS);
    assert_eq!(
        normalize_and_validate_font_family(Some(&exact_cap)),
        Ok(Some(exact_cap))
    );
    let over_cap = "A".repeat(MAX_FONT_FAMILY_CHARS + 1);
    assert!(normalize_and_validate_font_family(Some(&over_cap)).is_err());

    // Rejects unmatched/interior quotes, semicolons, script close tags, newlines, backslashes, CSS functions, and empty entries.
    for malicious in [
        "Inter'; alert(1); //",
        "Inter\"; color: red",
        "\"Inter\"; alert(1)",
        "\"Inter; alert(1)\"",
        "'Inter",
        "Inter'",
        "'Inter\"",
        "Inter\"foo",
        "\"\"",
        "\"\"Inter\"\"",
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
    let quoted_stack = format_css_font_stack(
        "'JetBrains Mono', 'PingFang SC', monospace",
        DEFAULT_CODE_FONT_STACK,
    )
    .unwrap();
    assert!(quoted_stack.starts_with("\"JetBrains Mono\", \"PingFang SC\", monospace, "));
}

/// Verifies OS deep-link parsing accepts all 3 explicit routes, enforces dev/release scheme
/// isolation, and honors the exact 8 KiB prompt bound.
#[test]
fn deep_link_parser_accepts_three_explicit_routes_and_isolates_schemes() {
    use uuid::Uuid;

    use super::deep_link::{
        DEEP_LINK_DEV_SCHEME, DEEP_LINK_RELEASE_SCHEME, DeepLinkParseError, DeepLinkRoute,
        DeepLinkWorkspaceTarget, MAX_DEEP_LINK_PROMPT_BYTES, deep_link_scheme_for_build,
        format_thread_deep_link, parse_deep_link_url,
    };

    assert_eq!(deep_link_scheme_for_build(false), DEEP_LINK_RELEASE_SCHEME);
    assert_eq!(deep_link_scheme_for_build(true), DEEP_LINK_DEV_SCHEME);

    // 1. Valid workspace/open (Windows and POSIX absolute paths) with strict scheme isolation.
    assert_eq!(
        parse_deep_link_url(
            "pamu://workspace/open?path=C%3A%5CProjects%5Cdemo",
            DEEP_LINK_RELEASE_SCHEME,
        ),
        Ok(DeepLinkRoute::WorkspaceOpen {
            path: r"C:\Projects\demo".into(),
        })
    );
    assert_eq!(
        parse_deep_link_url(
            "pamu-dev://workspace/open?path=%2FUsers%2Fdev%2Frepo",
            DEEP_LINK_DEV_SCHEME,
        ),
        Ok(DeepLinkRoute::WorkspaceOpen {
            path: "/Users/dev/repo".into(),
        })
    );
    assert_eq!(
        parse_deep_link_url(
            "pamu://workspace/open?path=%2FUsers%2Fdev%2Frepo",
            DEEP_LINK_DEV_SCHEME,
        ),
        Err(DeepLinkParseError::UnsupportedScheme)
    );
    assert_eq!(
        parse_deep_link_url(
            "pamu-dev://workspace/open?path=%2FUsers%2Fdev%2Frepo",
            DEEP_LINK_RELEASE_SCHEME,
        ),
        Err(DeepLinkParseError::UnsupportedScheme)
    );

    // 2. Valid thread/<uuid> round-trips with canonical MCP formatter.
    let tid = Uuid::new_v4();
    let mcp_link = format_thread_deep_link(tid);
    assert_eq!(mcp_link, format!("pamu://thread/{tid}"));
    assert_eq!(
        parse_deep_link_url(&mcp_link, DEEP_LINK_RELEASE_SCHEME),
        Ok(DeepLinkRoute::Thread { thread_id: tid })
    );
    assert_eq!(
        parse_deep_link_url("pamu://thread/not-a-uuid", DEEP_LINK_RELEASE_SCHEME),
        Err(DeepLinkParseError::InvalidThreadId)
    );
    assert_eq!(
        parse_deep_link_url(
            &format!("pamu://thread/{tid}?extra=1"),
            DEEP_LINK_RELEASE_SCHEME
        ),
        Err(DeepLinkParseError::UnknownRoute)
    );

    // 3. Valid new-thread with UUID or local path + prompt up to exact 8 KiB, stripping bidi chars.
    let ws_id = Uuid::new_v4();
    assert_eq!(
        parse_deep_link_url(
            &format!("pamu://new-thread?workspace={ws_id}&prompt=Fix%20bug%E2%80%AEnow"),
            DEEP_LINK_RELEASE_SCHEME,
        ),
        Ok(DeepLinkRoute::NewThread {
            workspace: DeepLinkWorkspaceTarget::WorkspaceId {
                workspace_id: ws_id,
            },
            prompt: "Fix bugnow".into(),
        })
    );
    let exact_8k = "a".repeat(MAX_DEEP_LINK_PROMPT_BYTES);
    assert_eq!(
        parse_deep_link_url(
            &format!("pamu://new-thread?workspace=%2Frepo%2Fapp&prompt={exact_8k}"),
            DEEP_LINK_RELEASE_SCHEME,
        ),
        Ok(DeepLinkRoute::NewThread {
            workspace: DeepLinkWorkspaceTarget::LocalPath {
                path: "/repo/app".into(),
            },
            prompt: exact_8k,
        })
    );
    let over_8k = "a".repeat(MAX_DEEP_LINK_PROMPT_BYTES + 1);
    assert_eq!(
        parse_deep_link_url(
            &format!("pamu://new-thread?workspace={ws_id}&prompt={over_8k}"),
            DEEP_LINK_RELEASE_SCHEME,
        ),
        Err(DeepLinkParseError::PromptTooLarge)
    );
}

/// Verifies pre-stat security rejections for UNC/SMB/device/automounter paths, `..` traversal,
/// relative paths, ASCII control chars, Unicode bidi spoofing, and unknown routes.
#[test]
fn deep_link_parser_blocks_network_traversal_control_bidi_and_unknown_routes() {
    use uuid::Uuid;

    use super::deep_link::{DEEP_LINK_RELEASE_SCHEME, DeepLinkParseError, parse_deep_link_url};

    let ws_id = Uuid::new_v4();
    for network in [
        r"\\server\share",
        r"\\server\share\repo",
        "//server/share",
        r"\\?\UNC\server\share",
        r"\\.\pipe\evil",
        r"\\.\PhysicalDrive0",
        "/net",
        "/net/fileserver/repo",
    ] {
        let encoded = url::form_urlencoded::byte_serialize(network.as_bytes()).collect::<String>();
        assert_eq!(
            parse_deep_link_url(
                &format!("pamu://workspace/open?path={encoded}"),
                DEEP_LINK_RELEASE_SCHEME,
            ),
            Err(DeepLinkParseError::NetworkPath),
            "must block network path before stat: {network}"
        );
        assert_eq!(
            parse_deep_link_url(
                &format!("pamu://new-thread?workspace={encoded}&prompt=hi"),
                DEEP_LINK_RELEASE_SCHEME,
            ),
            Err(DeepLinkParseError::NetworkPath),
            "must block network workspace in new-thread: {network}"
        );
    }
    for traversal in [r"C:\repo\..\secret", "/Users/dev/../etc", "/a/b/.."] {
        let encoded =
            url::form_urlencoded::byte_serialize(traversal.as_bytes()).collect::<String>();
        assert_eq!(
            parse_deep_link_url(
                &format!("pamu://workspace/open?path={encoded}"),
                DEEP_LINK_RELEASE_SCHEME,
            ),
            Err(DeepLinkParseError::RelativeTraversal),
            "must block traversal path: {traversal}"
        );
    }
    for relative in ["relative/path", "./repo", "C:drive-relative"] {
        let encoded = url::form_urlencoded::byte_serialize(relative.as_bytes()).collect::<String>();
        assert_eq!(
            parse_deep_link_url(
                &format!("pamu://workspace/open?path={encoded}"),
                DEEP_LINK_RELEASE_SCHEME,
            ),
            Err(DeepLinkParseError::NotAbsolutePath),
            "must reject non-absolute path: {relative}"
        );
    }
    for bidi_char in [
        '\u{061C}', '\u{200E}', '\u{200F}', '\u{202A}', '\u{202E}', '\u{2066}', '\u{2069}',
    ] {
        let bad_path = format!("/repo/safe{bidi_char}evil");
        let encoded = url::form_urlencoded::byte_serialize(bad_path.as_bytes()).collect::<String>();
        assert_eq!(
            parse_deep_link_url(
                &format!("pamu://workspace/open?path={encoded}"),
                DEEP_LINK_RELEASE_SCHEME,
            ),
            Err(DeepLinkParseError::UnicodeBidiNotAllowed),
            "must block Unicode bidi char U+{:04X}",
            bidi_char as u32
        );
    }
    assert_eq!(
        parse_deep_link_url(
            "pamu://workspace/open?path=%2Frepo%2Fbad%00dir",
            DEEP_LINK_RELEASE_SCHEME,
        ),
        Err(DeepLinkParseError::InvalidCharacters)
    );
    assert_eq!(
        parse_deep_link_url(
            &format!("pamu://new-thread?workspace={ws_id}&prompt=hi%00there"),
            DEEP_LINK_RELEASE_SCHEME,
        ),
        Err(DeepLinkParseError::InvalidCharacters)
    );
    for unknown in [
        "pamu://settings/open",
        "pamu://workspace/delete?path=%2Frepo",
        "pamu://workspace/open?path=%2Frepo&extra=1",
        "pamu://user:pass@workspace/open?path=%2Frepo",
    ] {
        assert_eq!(
            parse_deep_link_url(unknown, DEEP_LINK_RELEASE_SCHEME),
            Err(DeepLinkParseError::UnknownRoute),
            "must reject unknown route: {unknown}"
        );
    }
}

/// Verifies `is_pre_stat_network_path` blocks case-insensitive `/net` automounter paths
/// (protecting case-insensitive macOS APFS) while allowing unrelated `/network` prefixes.
#[test]
fn pre_stat_network_path_guard_blocks_case_insensitive_net_without_false_positives() {
    use super::deep_link::{
        DEEP_LINK_RELEASE_SCHEME, DeepLinkParseError, is_pre_stat_network_path, parse_deep_link_url,
    };

    for network in [
        "/net",
        "/Net",
        "/NET",
        "/Net/attacker/share",
        "/NET/share",
        r"/net\share",
        r"/NET\share",
    ] {
        assert!(
            is_pre_stat_network_path(network),
            "expected pre-stat network block for {network}"
        );
        let encoded = url::form_urlencoded::byte_serialize(network.as_bytes()).collect::<String>();
        assert_eq!(
            parse_deep_link_url(
                &format!("pamu://workspace/open?path={encoded}"),
                DEEP_LINK_RELEASE_SCHEME,
            ),
            Err(DeepLinkParseError::NetworkPath),
            "deep link must reject case-insensitive /net before stat: {network}"
        );
    }
    assert!(!is_pre_stat_network_path("/network/repo"));
    assert!(!is_pre_stat_network_path("/Network/repo"));
}

/// Verifies diagnostic log redaction strips `?query`, `#fragment`, and userinfo, and confirmation
/// previews strip bidi chars while capping to `<= 240` chars and `<= 4` lines.
#[test]
fn deep_link_log_redaction_and_preview_truncation_enforce_bounds() {
    use super::deep_link::{
        DEEP_LINK_PREVIEW_MAX_CHARS, DEEP_LINK_PREVIEW_MAX_LINES, build_deep_link_prompt_preview,
        redact_deep_link_for_log,
    };

    assert_eq!(
        redact_deep_link_for_log(
            "pamu://new-thread?workspace=/Users/alice/secret&prompt=top-secret-prompt#section"
        ),
        "pamu://new-thread"
    );
    assert_eq!(
        redact_deep_link_for_log("pamu://workspace/open?path=C:\\Users\\alice\\repo#frag"),
        "pamu://workspace/open"
    );
    assert_eq!(
        redact_deep_link_for_log("pamu://user:secret@new-thread?prompt=leak"),
        "pamu://new-thread"
    );
    let malformed_redacted = redact_deep_link_for_log("pamu://broken?secret=123#frag");
    assert!(!malformed_redacted.contains("secret"));
    assert!(!malformed_redacted.contains("frag"));

    let (line_preview, line_cut) = build_deep_link_prompt_preview("L1\nL2\nL3\nL4\nL5");
    assert!(line_cut);
    assert_eq!(line_preview.lines().count(), DEEP_LINK_PREVIEW_MAX_LINES);
    assert_eq!(line_preview, "L1\nL2\nL3\nL4");

    let (char_preview, char_cut) =
        build_deep_link_prompt_preview(&format!("A\u{202E}{}", "b".repeat(300)));
    assert!(char_cut);
    assert_eq!(char_preview.chars().count(), DEEP_LINK_PREVIEW_MAX_CHARS);
    assert!(!char_preview.contains('\u{202E}'));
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
