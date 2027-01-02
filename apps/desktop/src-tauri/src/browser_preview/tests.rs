//! Unit and loopback integration tests for `browser_preview` URL policies, tab validation,
//! picker poll decoding, and the isolated local HTML preview HTTP server.

use std::fs;

use pamu_agent_runtime::host_contracts::{
    BrowserMoreMenuAction, BrowserMoreMenuItem, BrowserPreviewEventPayload, BrowserViewportBounds,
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
        validate_browser_preview_url, validate_new_window_url,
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

    // on_new_window validation allows http/https non-tauri URLs and blocks blank/unsafe schemes.
    assert_eq!(
        validate_new_window_url(&Url::parse("https://example.com/guide").unwrap()).as_deref(),
        Some("https://example.com/guide")
    );
    assert_eq!(
        validate_new_window_url(&Url::parse("http://127.0.0.1:4173/demo").unwrap()).as_deref(),
        Some("http://127.0.0.1:4173/demo")
    );
    for denied in [
        "about:blank",
        "file:///etc/passwd",
        "javascript:alert(1)",
        "data:text/html,hi",
        "http://tauri.localhost/index.html",
        "https://sub.tauri.localhost/api",
    ] {
        assert_eq!(
            validate_new_window_url(&Url::parse(denied).unwrap()),
            None,
            "expected new-window URL to be denied: {denied}"
        );
    }
}

#[tokio::test]
async fn sync_bounds_reports_missing_tab_and_new_events_round_trip() {
    let manager = super::BrowserPreviewManager::default();
    let visible = BrowserViewportBounds {
        x: 700.0,
        y: 88.0,
        width: 480.0,
        height: 600.0,
        visible: true,
    };
    assert!(
        !manager
            .sync_bounds("browser:evicted-tab", visible, 1.0)
            .await
            .expect("valid tab id succeeds"),
        "missing or LRU-evicted tabs must report false so frontend rebuilds them"
    );

    let new_win = BrowserPreviewEventPayload::NewWindowRequested {
        tab_id: "browser:tab-1".to_string(),
        url: "https://example.com/docs".to_string(),
    };
    let new_win_json = serde_json::to_string(&new_win).expect("serialize new_window_requested");
    assert!(new_win_json.contains(r#""type":"new_window_requested""#));
    assert!(new_win_json.contains(r#""tabId":"browser:tab-1""#));

    let evicted = BrowserPreviewEventPayload::Evicted {
        tab_id: "browser:tab-2".to_string(),
    };
    let evicted_json = serde_json::to_string(&evicted).expect("serialize evicted");
    assert!(evicted_json.contains(r#""type":"evicted""#));
    assert!(evicted_json.contains(r#""tabId":"browser:tab-2""#));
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

async fn send_http_method(addr: &str, method: &str, path: &str) -> String {
    send_raw_http(
        addr,
        &format!("{method} {path} HTTP/1.1\r\nHost: {addr}\r\n\r\n"),
    )
    .await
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

    let ok_html = send_http_method(addr, "GET", html_path).await;
    assert!(ok_html.starts_with("HTTP/1.1 200 OK"));
    assert!(ok_html.contains("text/html; charset=utf-8"));
    assert!(ok_html.contains("X-Content-Type-Options: nosniff"));
    assert!(ok_html.contains("Cache-Control: no-store"));
    assert!(ok_html.contains("Content-Security-Policy: default-src 'self' data: blob:"));
    for directive in [
        "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: https:",
        "style-src 'self' 'unsafe-inline' data: blob: https:",
        "img-src 'self' data: blob: https:",
        "font-src 'self' data: blob: https:",
        "media-src 'self' data: blob: https:",
        "connect-src 'self' data: blob:",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
    ] {
        assert!(
            ok_html.contains(directive),
            "missing CSP directive: {directive}"
        );
    }
    assert!(!ok_html.contains(" http:"));
    assert!(ok_html.ends_with("<h1>ok</h1>"));

    let head_html = send_http_method(addr, "HEAD", html_path).await;
    assert!(head_html.starts_with("HTTP/1.1 200 OK"));
    assert!(head_html.contains("Content-Length: 11"));

    let ok_js = send_http_method(addr, "GET", &format!("/{token}/app.js")).await;
    assert!(ok_js.starts_with("HTTP/1.1 200 OK") && ok_js.contains("javascript"));
    assert!(
        send_http_method(addr, "GET", &format!("/{token}/..%2Fsecret.txt"))
            .await
            .starts_with("HTTP/1.1 403 Forbidden")
    );

    fs::create_dir_all(root.join(".git")).expect("create .git");
    fs::write(root.join(".git").join("config"), "[core]\n").expect("write git config");
    assert!(
        send_http_method(addr, "GET", &format!("/{token}/.git/config"))
            .await
            .starts_with("HTTP/1.1 403 Forbidden")
    );
    assert!(
        send_http_method(addr, "GET", &format!("/{token}/GIT~1/config"))
            .await
            .starts_with("HTTP/1.1 403 Forbidden")
    );
    assert!(
        send_http_method(addr, "GET", &format!("/{}/index.html", "0".repeat(32)))
            .await
            .starts_with("HTTP/1.1 404 Not Found")
    );
    assert!(
        send_http_method(addr, "POST", html_path)
            .await
            .starts_with("HTTP/1.1 405 Method Not Allowed")
    );

    let huge_file = fs::File::create(root.join("huge.bin")).expect("create huge");
    huge_file
        .set_len(MAX_BROWSER_LOCAL_ASSET_BYTES + 1)
        .expect("grow huge");
    assert!(
        send_http_method(addr, "GET", &format!("/{token}/huge.bin"))
            .await
            .starts_with("HTTP/1.1 413 Payload Too Large")
    );

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, root.join("escape.txt")).expect("symlink");
        assert!(
            send_http_method(addr, "GET", &format!("/{token}/escape.txt"))
                .await
                .starts_with("HTTP/1.1 403 Forbidden")
        );
    }

    server.shutdown();
}

#[tokio::test]
async fn local_preview_server_blocks_sensitive_files_and_narrows_root() {
    let temp = tempfile::tempdir().expect("temp dir");
    let root = temp.path().join("workspace");
    let demo_dir = root.join("docs").join("demo");
    let sibling_dir = root.join("docs").join("sibling");
    for dir in [
        &demo_dir,
        &sibling_dir,
        &demo_dir.join(".ssh"),
        &demo_dir.join(".aws"),
        &demo_dir.join("certs"),
        &demo_dir.join("keys"),
    ] {
        fs::create_dir_all(dir).expect("create fixture dir");
    }

    fs::write(root.join("root-secret.txt"), "root-secret").expect("write root secret");
    fs::write(sibling_dir.join("other.txt"), "sibling-secret").expect("write sibling");
    fs::write(demo_dir.join("index.html"), "<h1>demo</h1>").expect("write demo html");
    fs::write(demo_dir.join("app.js"), "console.log('demo');").expect("write demo js");
    fs::write(demo_dir.join(".ssh").join("index.html"), "<h1>hidden</h1>")
        .expect("write hidden html");

    for (rel, body) in [
        (".env", "API_KEY=secret"),
        (".env.local", "SECRET=1"),
        (".env.production", "SECRET=2"),
        ("prod.env", "SECRET=3"),
        (".npmrc", "//registry/:_authToken=abc"),
        (".netrc", "machine example login a password b"),
        ("_netrc", "machine example login a password b"),
        (".mcp.json", "{}"),
        (".ssh/id_rsa", "PRIVATE KEY"),
        (".aws/credentials", "aws_secret"),
        ("keys/id_ed25519", "OPENSSH PRIVATE KEY"),
        ("certs/server.pem", "-----BEGIN PRIVATE KEY-----"),
        ("certs/private.key", "-----BEGIN RSA PRIVATE KEY-----"),
        ("certs/bundle.p12", "pkcs12"),
    ] {
        fs::write(demo_dir.join(rel), body).expect("write sensitive fixture");
    }

    let canonical_root = dunce::canonicalize(&root).expect("canonical root");
    let server = LocalPreviewServer::default();
    assert!(
        server
            .register_workspace_file(canonical_root.clone(), "docs/demo/.ssh/index.html".as_ref())
            .await
            .is_err(),
        "HTML entries inside sensitive dot-directories must be rejected"
    );
    let html_url = server
        .register_workspace_file(canonical_root, "docs/demo/index.html".as_ref())
        .await
        .expect("register narrowed html");
    let (addr, html_path) = split_loopback_url(&html_url);
    assert!(
        html_path.ends_with("/index.html") && !html_path.contains("/docs/demo/"),
        "expected narrowed serve root URL, got {html_path}"
    );
    let token = html_path.trim_start_matches('/').split('/').next().unwrap();

    // Narrowed root serves its own entry and sibling assets, never parent or sibling workspace dirs.
    let demo_res = send_http_method(addr, "GET", html_path).await;
    assert!(demo_res.starts_with("HTTP/1.1 200 OK") && demo_res.ends_with("<h1>demo</h1>"));
    assert!(
        send_http_method(addr, "GET", &format!("/{token}/app.js"))
            .await
            .starts_with("HTTP/1.1 200 OK")
    );
    assert!(
        send_http_method(addr, "GET", &format!("/{token}/..%2F..%2Froot-secret.txt"))
            .await
            .starts_with("HTTP/1.1 403 Forbidden")
    );
    assert!(
        send_http_method(addr, "GET", &format!("/{token}/root-secret.txt"))
            .await
            .starts_with("HTTP/1.1 404 Not Found")
    );

    // Every sensitive dotfile, dot-directory, credential file, and private key is rejected with 403.
    for blocked in [
        ".env",
        ".env.local",
        ".env.production",
        "prod.env",
        ".npmrc",
        ".netrc",
        "_netrc",
        ".mcp.json",
        ".ssh",
        ".ssh/",
        ".ssh/id_rsa",
        ".aws",
        ".aws/credentials",
        "keys/id_ed25519",
        "certs/server.pem",
        "certs/private.key",
        "certs/bundle.p12",
    ] {
        let res = send_http_method(addr, "GET", &format!("/{token}/{blocked}")).await;
        assert!(
            res.starts_with("HTTP/1.1 403 Forbidden"),
            "expected 403 for {blocked}, got: {res}"
        );
    }

    server.shutdown();
}

#[tokio::test]
async fn local_preview_server_redirects_directories_to_trailing_slash_index() {
    let temp = tempfile::tempdir().expect("temp dir");
    let root = temp.path().join("workspace");
    let demo_dir = root.join("docs").join("demo");
    let guide_dir = demo_dir.join("guide");
    let alt_dir = demo_dir.join("alt");
    let empty_dir = demo_dir.join("empty");
    for dir in [&guide_dir, &alt_dir, &empty_dir] {
        fs::create_dir_all(dir).expect("create dir");
    }
    fs::write(demo_dir.join("index.html"), "<h1>demo</h1>").expect("write demo html");
    fs::write(guide_dir.join("index.html"), "<h1>guide</h1>").expect("write guide html");
    fs::write(alt_dir.join("index.htm"), "<h1>alt</h1>").expect("write alt htm");

    let canonical_root = dunce::canonicalize(&root).expect("canonical root");
    let server = LocalPreviewServer::default();
    let html_url = server
        .register_workspace_file(canonical_root, "docs/demo/index.html".as_ref())
        .await
        .expect("register narrowed html");
    let (addr, html_path) = split_loopback_url(&html_url);
    let token = html_path.trim_start_matches('/').split('/').next().unwrap();

    // Trailing-slash directory redirects (308) resolve index.html / index.htm cleanly.
    let token_redirect = send_http_method(addr, "GET", &format!("/{token}")).await;
    assert!(token_redirect.starts_with("HTTP/1.1 308 Permanent Redirect"));
    assert!(token_redirect.contains(&format!("Location: /{token}/\r\n")));

    let root_index = send_http_method(addr, "GET", &format!("/{token}/")).await;
    assert!(root_index.starts_with("HTTP/1.1 200 OK") && root_index.ends_with("<h1>demo</h1>"));

    let dir_redirect = send_http_method(addr, "GET", &format!("/{token}/guide?tab=1")).await;
    assert!(dir_redirect.starts_with("HTTP/1.1 308 Permanent Redirect"));
    assert!(dir_redirect.contains(&format!("Location: /{token}/guide/?tab=1\r\n")));

    let dir_head_redirect = send_http_method(addr, "HEAD", &format!("/{token}/guide")).await;
    assert!(dir_head_redirect.starts_with("HTTP/1.1 308 Permanent Redirect"));
    assert!(dir_head_redirect.contains(&format!("Location: /{token}/guide/\r\n")));

    let guide_index = send_http_method(addr, "GET", &format!("/{token}/guide/")).await;
    assert!(guide_index.starts_with("HTTP/1.1 200 OK") && guide_index.ends_with("<h1>guide</h1>"));

    let alt_index = send_http_method(addr, "GET", &format!("/{token}/alt/")).await;
    assert!(alt_index.starts_with("HTTP/1.1 200 OK") && alt_index.ends_with("<h1>alt</h1>"));

    let empty_index = send_http_method(addr, "GET", &format!("/{token}/empty/")).await;
    assert!(empty_index.starts_with("HTTP/1.1 404 Not Found"));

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
fn perception_parsers_bound_dom_summary_and_console_errors() {
    use super::perception::{parse_console_errors_output, parse_dom_summary_output};

    let raw_dom = serde_json::to_string(
        &serde_json::json!({
            "url": "http://127.0.0.1:4173/demo",
            "title": "Demo App",
            "ready_state": "complete",
            "text_summary": "a".repeat(250),
            "truncated": false
        })
        .to_string(),
    )
    .unwrap();
    let dom = parse_dom_summary_output(
        &raw_dom,
        "browser:tab-1".to_string(),
        "http://127.0.0.1:4173/fallback".to_string(),
        None,
        120,
    );
    assert_eq!(dom.url, "http://127.0.0.1:4173/demo");
    assert_eq!(dom.title, "Demo App");
    assert_eq!(dom.ready_state, "complete");
    assert_eq!(dom.text_summary.len(), 120);
    assert!(dom.truncated);

    let raw_errors = serde_json::to_string(
        &serde_json::json!({
            "url": "http://127.0.0.1:4173/demo",
            "errors": [
                { "level": "error", "message": "boom 1", "source": "app.js:1", "timestamp_ms": 10 },
                { "level": "uncaught_error", "message": "boom 2", "source": null, "timestamp_ms": 20 },
                { "level": "error", "message": "", "source": null, "timestamp_ms": 30 }
            ],
            "truncated": false
        })
        .to_string(),
    )
    .unwrap();
    let errors = parse_console_errors_output(
        &raw_errors,
        "browser:tab-1".to_string(),
        "http://127.0.0.1:4173/fallback".to_string(),
        1,
    );
    assert_eq!(errors.errors.len(), 1);
    assert_eq!(errors.errors[0].message, "boom 1");
    assert!(errors.truncated);
}

#[tokio::test]
async fn desktop_host_toolkit_provider_works_without_viewport_bounds_when_no_tabs_open() {
    use super::{BrowserPreviewManager, DesktopHostToolkitProvider};
    use pamu_agent_runtime::mcp::HostToolkitProvider;

    let toolkit = DesktopHostToolkitProvider::new(BrowserPreviewManager::default());
    let tabs = toolkit
        .browser_preview_status(None)
        .await
        .expect("empty status succeeds without viewport bounds");
    assert!(tabs.is_empty());
    assert!(
        toolkit
            .browser_preview_dom_summary(None, 500)
            .await
            .is_err()
    );
    assert!(
        toolkit
            .browser_preview_console_errors(None, 10)
            .await
            .is_err()
    );
}
