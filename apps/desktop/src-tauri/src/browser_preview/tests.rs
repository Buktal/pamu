//! Unit and loopback integration tests for `browser_preview` URL policies, tab validation,
//! picker poll decoding, and the isolated local HTML preview HTTP server.

use std::fs;

use pamu_agent_runtime::host_contracts::{
    BrowserMoreMenuAction, BrowserMoreMenuItem, BrowserViewportBounds,
    MAX_BROWSER_LOCAL_ASSET_BYTES,
};
use tauri::Url;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
};

use super::{
    bounds::{
        AppliedWebviewState, PhysicalBoundsRect, compute_physical_bounds,
        effective_physical_bounds, plan_webview_bounds_ops,
    },
    local_server::LocalPreviewServer,
    more_menu::{
        BrowserMoreMenuController, format_more_menu_item_id, parse_more_menu_item_id,
        validate_more_menu_request,
    },
    picker_script::{PickerPollStatus, parse_picker_poll_output},
    url_policy::{
        MAX_BROWSER_URL_CHARS, is_allowed_child_navigation, tab_id_to_webview_label,
        validate_browser_preview_url,
    },
};

/// Sends a raw HTTP/1.1 request to `addr` and returns the complete response text.
async fn send_raw_http(addr: &str, request: &str) -> String {
    let mut stream = TcpStream::connect(addr).await.expect("connect loopback");
    stream.write_all(request.as_bytes()).await.expect("write");
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).await.expect("read");
    String::from_utf8_lossy(&buf).into_owned()
}

/// Extracts `(host_port, path_and_query)` from a loopback HTTP URL.
fn split_loopback_url(url: &str) -> (&str, &str) {
    let rest = url.strip_prefix("http://").expect("http prefix");
    let idx = rest.find('/').expect("slash");
    (&rest[..idx], &rest[idx..])
}

#[test]
fn tab_id_validation_rejects_main_and_unsafe_suffixes() {
    assert_eq!(
        tab_id_to_webview_label("browser:tab_1-a").unwrap(),
        "browser-preview-tab_1-a"
    );
    assert!(tab_id_to_webview_label("main").is_err());
    assert!(tab_id_to_webview_label("browser:").is_err());
    assert!(tab_id_to_webview_label("browser:../evil").is_err());
    assert!(tab_id_to_webview_label(&format!("browser:{}", "a".repeat(65))).is_err());
}

#[test]
fn url_policy_allows_http_https_blank_and_blocks_tauri_and_dangerous_schemes() {
    assert!(validate_browser_preview_url("about:blank").is_ok());
    assert!(validate_browser_preview_url("http://localhost:5173/app").is_ok());
    assert!(validate_browser_preview_url("https://example.com/docs").is_ok());

    for blocked in [
        "file:///C:/Windows/win.ini",
        "javascript:alert(1)",
        "data:text/html,<h1>hi</h1>",
        "tauri://localhost/index.html",
        "http://tauri.localhost/index.html",
        "https://sub.tauri.localhost/api",
        "http://localhost:3000/\nheader",
        "",
    ] {
        assert!(
            validate_browser_preview_url(blocked).is_err(),
            "expected blocked URL: {blocked}"
        );
    }

    let oversized = format!("https://example.com/{}", "a".repeat(MAX_BROWSER_URL_CHARS));
    assert!(validate_browser_preview_url(&oversized).is_err());
    assert!(!is_allowed_child_navigation(
        &Url::parse("https://tauri.localhost/x").unwrap()
    ));
}

#[test]
fn picker_poll_parser_handles_double_encoded_and_direct_json() {
    let active_direct = r#"{"status":"active"}"#;
    assert_eq!(
        parse_picker_poll_output(active_direct),
        Some(PickerPollStatus::Active)
    );

    let active_double = serde_json::to_string(active_direct).unwrap();
    assert_eq!(
        parse_picker_poll_output(&active_double),
        Some(PickerPollStatus::Active)
    );

    let picked_inner = r#"{"status":"picked","element":{"pageUrl":"http://localhost:5173/","pageTitle":"Demo","selector":"button#go","tagName":"button","elementId":"go","classes":["primary"],"role":"button","ariaLabel":null,"textPreview":"Go","outerHtmlPreview":"<button id=\"go\">Go</button>","attributes":{"id":"go"},"rect":{"x":10,"y":20,"width":80,"height":32},"computedStyle":{"color":"rgb(255, 255, 255)","backgroundColor":"rgb(47, 107, 200)","fontSize":"14px","fontFamily":"sans-serif"}}}"#;
    let picked_double = serde_json::to_string(picked_inner).unwrap();
    assert!(matches!(
        parse_picker_poll_output(&picked_double),
        Some(PickerPollStatus::Picked { element }) if element.selector == "button#go"
    ));

    let bad_url = r#"{"status":"picked","element":{"pageUrl":"file:///etc/passwd","pageTitle":"X","selector":"div","tagName":"div","elementId":null,"classes":[],"role":null,"ariaLabel":null,"textPreview":"hi","outerHtmlPreview":"<div>hi</div>","attributes":{},"rect":{"x":0,"y":0,"width":10,"height":10},"computedStyle":{"color":"black","backgroundColor":"white","fontSize":"12px","fontFamily":"sans-serif"}}}"#;
    assert_eq!(parse_picker_poll_output(bad_url), None);
}

#[tokio::test]
async fn local_preview_server_serves_assets_and_blocks_traversal_and_oversized_files() {
    let temp = tempfile::tempdir().expect("temp dir");
    let root = temp.path().join("workspace");
    let outside = temp.path().join("secret.txt");
    fs::create_dir_all(&root).expect("create root");
    fs::write(root.join("index.html"), "<h1>ok</h1>").expect("write html");
    fs::write(root.join("app.js"), "console.log('hi');").expect("write js");
    fs::write(&outside, "top-secret").expect("write outside");
    let canonical_root = dunce::canonicalize(&root).expect("canonical root");

    let server = LocalPreviewServer::default();
    let html_url = server
        .register_workspace_file(canonical_root.clone(), "index.html".as_ref())
        .await
        .expect("register html");
    let (addr, html_path) = split_loopback_url(&html_url);
    let token = html_path.trim_start_matches('/').split('/').next().unwrap();

    let ok_html = send_raw_http(
        addr,
        &format!("GET {html_path} HTTP/1.1\r\nHost: {addr}\r\n\r\n"),
    )
    .await;
    assert!(ok_html.starts_with("HTTP/1.1 200 OK"));
    assert!(ok_html.contains("text/html; charset=utf-8"));
    assert!(ok_html.contains("X-Content-Type-Options: nosniff"));
    assert!(ok_html.contains("Cache-Control: no-store"));
    assert!(ok_html.contains("Content-Security-Policy: default-src 'self' data: blob:"));
    assert!(ok_html.contains("connect-src 'self' data: blob:"));
    assert!(ok_html.contains("object-src 'none'"));
    assert!(ok_html.contains("frame-ancestors 'none'"));
    assert!(ok_html.ends_with("<h1>ok</h1>"));

    let head_html = send_raw_http(
        addr,
        &format!("HEAD {html_path} HTTP/1.1\r\nHost: {addr}\r\n\r\n"),
    )
    .await;
    assert!(head_html.starts_with("HTTP/1.1 200 OK"));
    assert!(head_html.contains("Content-Length: 11"));

    let ok_js = send_raw_http(
        addr,
        &format!("GET /{token}/app.js HTTP/1.1\r\nHost: {addr}\r\n\r\n"),
    )
    .await;
    assert!(ok_js.starts_with("HTTP/1.1 200 OK"));
    assert!(ok_js.contains("javascript"));

    let traversal = send_raw_http(
        addr,
        &format!("GET /{token}/..%2Fsecret.txt HTTP/1.1\r\nHost: {addr}\r\n\r\n"),
    )
    .await;
    assert!(traversal.starts_with("HTTP/1.1 403 Forbidden"));

    fs::create_dir_all(root.join(".git")).expect("create .git");
    fs::write(root.join(".git").join("config"), "[core]\n").expect("write git config");
    let git_meta = send_raw_http(
        addr,
        &format!("GET /{token}/.git/config HTTP/1.1\r\nHost: {addr}\r\n\r\n"),
    )
    .await;
    assert!(git_meta.starts_with("HTTP/1.1 403 Forbidden"));
    let git_short = send_raw_http(
        addr,
        &format!("GET /{token}/GIT~1/config HTTP/1.1\r\nHost: {addr}\r\n\r\n"),
    )
    .await;
    assert!(git_short.starts_with("HTTP/1.1 403 Forbidden"));

    let bad_token = send_raw_http(
        addr,
        &format!(
            "GET /{}/index.html HTTP/1.1\r\nHost: {addr}\r\n\r\n",
            "0".repeat(32)
        ),
    )
    .await;
    assert!(bad_token.starts_with("HTTP/1.1 404 Not Found"));

    let post_denied = send_raw_http(
        addr,
        &format!("POST {html_path} HTTP/1.1\r\nHost: {addr}\r\n\r\n"),
    )
    .await;
    assert!(post_denied.starts_with("HTTP/1.1 405 Method Not Allowed"));

    let huge = root.join("huge.bin");
    let huge_file = fs::File::create(&huge).expect("create huge");
    huge_file
        .set_len(MAX_BROWSER_LOCAL_ASSET_BYTES + 1)
        .expect("grow huge");
    let too_large = send_raw_http(
        addr,
        &format!("GET /{token}/huge.bin HTTP/1.1\r\nHost: {addr}\r\n\r\n"),
    )
    .await;
    assert!(too_large.starts_with("HTTP/1.1 413 Payload Too Large"));

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, root.join("escape.txt")).expect("symlink");
        let escaped = send_raw_http(
            addr,
            &format!("GET /{token}/escape.txt HTTP/1.1\r\nHost: {addr}\r\n\r\n"),
        )
        .await;
        assert!(escaped.starts_with("HTTP/1.1 403 Forbidden"));
    }

    server.shutdown();
}

#[test]
fn physical_bounds_snap_outer_edges_across_dpi_scales_and_reject_hidden_or_invalid() {
    let bounds = BrowserViewportBounds {
        x: 700.4,
        y: 88.4,
        width: 499.6,
        height: 600.4,
        visible: true,
    };
    assert_eq!(
        compute_physical_bounds(&bounds, 1.0),
        Some(PhysicalBoundsRect {
            x: 700,
            y: 88,
            width: 500,
            height: 601,
        })
    );
    assert_eq!(
        compute_physical_bounds(&bounds, 1.25),
        Some(PhysicalBoundsRect {
            x: 876,
            y: 111,
            width: 624,
            height: 750,
        })
    );
    assert_eq!(
        compute_physical_bounds(&bounds, 1.5),
        Some(PhysicalBoundsRect {
            x: 1051,
            y: 133,
            width: 749,
            height: 900,
        })
    );

    for rejected in [
        BrowserViewportBounds {
            visible: false,
            ..bounds.clone()
        },
        BrowserViewportBounds {
            width: 1.5,
            ..bounds.clone()
        },
        BrowserViewportBounds {
            x: f64::NAN,
            ..bounds.clone()
        },
    ] {
        assert_eq!(compute_physical_bounds(&rejected, 1.25), None);
    }
}

#[test]
fn webview_bounds_planner_skips_redundant_show_hide_and_unchanged_rects() {
    let r1 = PhysicalBoundsRect {
        x: 700,
        y: 88,
        width: 480,
        height: 600,
    };
    let r2 = PhysicalBoundsRect {
        x: 640,
        y: 88,
        width: 540,
        height: 600,
    };

    // Hidden -> visible sets bounds and shows once.
    let shown = plan_webview_bounds_ops(AppliedWebviewState::default(), Some(r1));
    assert_eq!(shown.set_bounds, Some(r1));
    assert!(shown.show);
    assert!(!shown.hide);
    assert_eq!(
        shown.next_state,
        AppliedWebviewState {
            rect: Some(r1),
            visible: true,
        }
    );

    // Visible unchanged is a complete no-op.
    let noop = plan_webview_bounds_ops(shown.next_state, Some(r1));
    assert_eq!(noop.set_bounds, None);
    assert!(!noop.show);
    assert!(!noop.hide);

    // Resizing while already visible updates bounds without calling show().
    let resized = plan_webview_bounds_ops(shown.next_state, Some(r2));
    assert_eq!(resized.set_bounds, Some(r2));
    assert!(!resized.show);
    assert!(!resized.hide);

    // Visible -> hidden hides once and clears cached rect; repeated hides are no-ops.
    let hidden = plan_webview_bounds_ops(resized.next_state, None);
    assert_eq!(hidden.set_bounds, None);
    assert!(!hidden.show);
    assert!(hidden.hide);
    assert_eq!(
        hidden.next_state,
        AppliedWebviewState {
            rect: None,
            visible: false,
        }
    );
    let hidden_again = plan_webview_bounds_ops(hidden.next_state, None);
    assert_eq!(hidden_again.set_bounds, None);
    assert!(!hidden_again.show);
    assert!(!hidden_again.hide);

    // Hidden -> visible at the exact previous rect re-applies both set_bounds and show (e.g. after minimize/restore).
    let restored = plan_webview_bounds_ops(hidden.next_state, Some(r2));
    assert_eq!(restored.set_bounds, Some(r2));
    assert!(restored.show);
    assert!(!restored.hide);
    assert_eq!(
        restored.next_state,
        AppliedWebviewState {
            rect: Some(r2),
            visible: true,
        }
    );
}

#[test]
fn effective_physical_bounds_suppresses_visible_bounds_while_window_is_minimized_or_hidden() {
    let visible_bounds = BrowserViewportBounds {
        x: 700.0,
        y: 88.0,
        width: 480.0,
        height: 600.0,
        visible: true,
    };

    assert_eq!(effective_physical_bounds(&visible_bounds, 1.25, true), None);

    let restored_rect = effective_physical_bounds(&visible_bounds, 1.25, false);
    assert_eq!(
        restored_rect,
        Some(PhysicalBoundsRect {
            x: 875,
            y: 110,
            width: 600,
            height: 750,
        })
    );

    // Simulated minimize -> restore cycle with identical bounds forces both set_bounds and show on restore.
    let before_minimize = plan_webview_bounds_ops(AppliedWebviewState::default(), restored_rect);
    let minimized = plan_webview_bounds_ops(before_minimize.next_state, None);
    assert!(minimized.hide);
    let after_restore = plan_webview_bounds_ops(minimized.next_state, restored_rect);
    assert_eq!(after_restore.set_bounds, restored_rect);
    assert!(after_restore.show);
    assert!(!after_restore.hide);
}

#[test]
fn more_menu_item_ids_and_validation_enforce_bounds_and_one_shot_consumption() {
    let id = format_more_menu_item_id(7, BrowserMoreMenuAction::OpenExternal);
    assert_eq!(
        parse_more_menu_item_id(&id),
        Some((7, BrowserMoreMenuAction::OpenExternal))
    );
    assert_eq!(parse_more_menu_item_id("quit-app"), None);
    assert_eq!(
        parse_more_menu_item_id("browser-more:abc:view_source"),
        None
    );
    assert_eq!(parse_more_menu_item_id("browser-more:1:unknown"), None);

    let valid_items = vec![
        BrowserMoreMenuItem {
            action: BrowserMoreMenuAction::ViewSource,
            label: "View source".into(),
            enabled: true,
            separator_before: false,
        },
        BrowserMoreMenuItem {
            action: BrowserMoreMenuAction::OpenExternal,
            label: "Open in default browser".into(),
            enabled: true,
            separator_before: false,
        },
        BrowserMoreMenuItem {
            action: BrowserMoreMenuAction::RevealFile,
            label: "Reveal in Finder".into(),
            enabled: true,
            separator_before: true,
        },
    ];
    assert!(validate_more_menu_request(1120.0, 88.0, &valid_items).is_ok());
    assert!(validate_more_menu_request(f64::NAN, 88.0, &valid_items).is_err());
    assert!(validate_more_menu_request(100.0, 88.0, &[]).is_err());
    assert!(
        validate_more_menu_request(
            100.0,
            88.0,
            &[BrowserMoreMenuItem {
                action: BrowserMoreMenuAction::OpenExternal,
                label: "   ".into(),
                enabled: true,
                separator_before: false,
            }]
        )
        .is_err()
    );

    let controller = BrowserMoreMenuController::default();
    let seq1 = controller
        .reserve_menu_slot("browser:tab-1".into())
        .expect("reserve slot 1");
    let seq2 = controller
        .reserve_menu_slot("browser:tab-2".into())
        .expect("reserve slot 2");
    assert_ne!(seq1, seq2);

    // Clearing a superseded sequence must not drop the active menu slot.
    controller.clear_active_if_seq(seq1);

    // Stale sequence from the superseded menu is ignored.
    assert_eq!(
        controller.consume_menu_event(&format_more_menu_item_id(
            seq1,
            BrowserMoreMenuAction::ViewSource,
        )),
        None
    );
    // Active sequence consumes once and rejects duplicate delivery.
    let active_id = format_more_menu_item_id(seq2, BrowserMoreMenuAction::RevealFile);
    assert_eq!(
        controller.consume_menu_event(&active_id),
        Some((
            "browser:tab-2".to_string(),
            BrowserMoreMenuAction::RevealFile
        ))
    );
    assert_eq!(controller.consume_menu_event(&active_id), None);

    // Clearing the matching active sequence drops it before event delivery.
    let seq3 = controller
        .reserve_menu_slot("browser:tab-3".into())
        .expect("reserve slot 3");
    controller.clear_active_if_seq(seq3);
    assert_eq!(
        controller.consume_menu_event(&format_more_menu_item_id(
            seq3,
            BrowserMoreMenuAction::OpenExternal,
        )),
        None
    );

    // Shutdown permanently rejects new menu reservations and clears any active slot.
    let seq4 = controller
        .reserve_menu_slot("browser:tab-4".into())
        .expect("reserve slot 4");
    controller.shutdown();
    assert!(
        controller
            .reserve_menu_slot("browser:tab-5".into())
            .is_err()
    );
    assert_eq!(
        controller.consume_menu_event(&format_more_menu_item_id(
            seq4,
            BrowserMoreMenuAction::OpenExternal,
        )),
        None
    );
}

#[test]
fn round8_plan_effective_bounds_ops_hides_visible_webview_when_force_reapply_and_hidden() {
    use super::bounds::{AppliedWebviewState, PhysicalBoundsRect, plan_effective_bounds_ops};

    let bounds = BrowserViewportBounds {
        x: 10.0,
        y: 20.0,
        width: 400.0,
        height: 300.0,
        visible: true,
    };
    let applied = AppliedWebviewState {
        rect: Some(PhysicalBoundsRect {
            x: 10,
            y: 20,
            width: 400,
            height: 300,
        }),
        visible: true,
    };

    let ops = plan_effective_bounds_ops(&bounds, 1.0, true, applied, true);
    assert!(ops.hide, "force_reapply must not suppress webview.hide()");
    assert!(!ops.show);
    assert_eq!(ops.set_bounds, None);
    assert!(!ops.next_state.visible);

    let visible_ops = plan_effective_bounds_ops(&bounds, 1.0, false, applied, true);
    assert!(visible_ops.show);
    assert!(!visible_ops.hide);
    assert!(visible_ops.set_bounds.is_some());

    // Round 9: planning against visible applied state still produces a hide transition when hidden.
    let hide_after_failed_show = plan_effective_bounds_ops(&bounds, 1.0, true, applied, false);
    assert!(hide_after_failed_show.hide);
}

#[test]
fn browser_history_stack_tracks_back_forward_redirects_reloads_and_stop() {
    use super::history::{BrowserHistoryStack, HistoryDirection, NavigationFlags};

    let mut stack = BrowserHistoryStack::default();
    assert_eq!(
        stack.flags(),
        NavigationFlags {
            can_go_back: false,
            can_go_forward: false,
        }
    );

    // Initial load stays at index 0 with both directions disabled; redirect replaces current entry.
    assert_eq!(
        stack.record_page_load(true, "http://localhost:5173/".into()),
        NavigationFlags {
            can_go_back: false,
            can_go_forward: false,
        }
    );
    assert_eq!(
        stack.record_page_load(true, "http://localhost:5173/dashboard".into()),
        NavigationFlags {
            can_go_back: false,
            can_go_forward: false,
        }
    );
    assert_eq!(
        stack.record_page_load(false, "http://localhost:5173/dashboard".into()),
        NavigationFlags {
            can_go_back: false,
            can_go_forward: false,
        }
    );

    // Navigating to a second page enables Back while keeping Forward disabled; reload preserves flags.
    assert_eq!(
        stack.record_page_load(true, "http://localhost:5173/settings".into()),
        NavigationFlags {
            can_go_back: true,
            can_go_forward: false,
        }
    );
    assert_eq!(
        stack.record_page_load(false, "http://localhost:5173/settings".into()),
        NavigationFlags {
            can_go_back: true,
            can_go_forward: false,
        }
    );
    assert_eq!(
        stack.record_page_load(true, "http://localhost:5173/settings".into()),
        NavigationFlags {
            can_go_back: true,
            can_go_forward: false,
        }
    );
    assert_eq!(
        stack.record_page_load(false, "http://localhost:5173/settings".into()),
        NavigationFlags {
            can_go_back: true,
            can_go_forward: false,
        }
    );

    // Stepping back disables Back at index 0 and enables Forward.
    stack.set_pending_direction(HistoryDirection::Back);
    assert_eq!(
        stack.record_page_load(true, "http://localhost:5173/dashboard".into()),
        NavigationFlags {
            can_go_back: false,
            can_go_forward: true,
        }
    );
    assert_eq!(
        stack.record_page_load(false, "http://localhost:5173/dashboard".into()),
        NavigationFlags {
            can_go_back: false,
            can_go_forward: true,
        }
    );

    // Stepping forward restores Back and stopping reports current URL and flags cleanly.
    stack.set_pending_direction(HistoryDirection::Forward);
    assert_eq!(
        stack.record_page_load(true, "http://localhost:5173/settings".into()),
        NavigationFlags {
            can_go_back: true,
            can_go_forward: false,
        }
    );
    let (stopped_url, stopped_flags) = stack.record_stop();
    assert_eq!(
        stopped_url.as_deref(),
        Some("http://localhost:5173/settings")
    );
    assert_eq!(
        stopped_flags,
        NavigationFlags {
            can_go_back: true,
            can_go_forward: false,
        }
    );
}

#[test]
fn browser_history_stack_truncates_forward_branch_and_caps_depth() {
    use super::history::{
        BrowserHistoryStack, HistoryDirection, MAX_BROWSER_HISTORY_ENTRIES, NavigationFlags,
    };

    let mut stack = BrowserHistoryStack::default();
    stack.record_page_load(true, "http://localhost:5173/dashboard".into());
    stack.record_page_load(false, "http://localhost:5173/dashboard".into());
    stack.record_page_load(true, "http://localhost:5173/settings".into());
    stack.record_page_load(false, "http://localhost:5173/settings".into());

    // Navigating to a new page after going back truncates forward history.
    stack.set_pending_direction(HistoryDirection::Back);
    stack.record_page_load(true, "http://localhost:5173/dashboard".into());
    stack.record_page_load(false, "http://localhost:5173/dashboard".into());
    assert_eq!(
        stack.record_page_load(true, "http://localhost:5173/logs".into()),
        NavigationFlags {
            can_go_back: true,
            can_go_forward: false,
        }
    );
    stack.record_page_load(false, "http://localhost:5173/logs".into());

    // Bounded history eviction keeps the stack capped at MAX_BROWSER_HISTORY_ENTRIES.
    for i in 0..(MAX_BROWSER_HISTORY_ENTRIES + 10) {
        let url = format!("http://localhost:5173/page-{i}");
        stack.record_page_load(true, url.clone());
        stack.record_page_load(false, url);
    }
    let mut back_steps = 0;
    while stack.flags().can_go_back {
        stack.set_pending_direction(HistoryDirection::Back);
        stack.record_page_load(true, format!("http://localhost:5173/back-{back_steps}"));
        stack.record_page_load(false, format!("http://localhost:5173/back-{back_steps}"));
        back_steps += 1;
    }
    assert_eq!(back_steps, MAX_BROWSER_HISTORY_ENTRIES - 1);
}
