//! Contract tests for `OpenCodeAdapter::fork_native_session`:
//! - whole-session fork (`POST /api/session/{id}/fork`)
//! - turn-level fork resolving successor user `messageID` via `GET /api/session/{id}/message`
//! - cross-directory fork issuing `POST /api/session/{forkId}/move`
//! - failed `/move` triggering atomic `DELETE /api/session/{forkId}` rollback with zero remote residue

use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use pamu_adapter_opencode::OpenCodeAdapter;
use pamu_provider_api::{
    ForkNativeSessionRequest, NativeSessionOpError, OpenCodeInstanceConfig, ProviderAdapter,
    ProviderConfig, ProviderLaunchSpec, ResolvedProviderLaunch,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
};

/// Returns the path to the OpenCode 2.x fixture server script.
fn v2_fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/opencode-v2.js")
}

/// Builds local OpenCode 2.x settings using the fixture CLI binary.
fn local_opencode_settings() -> ResolvedProviderLaunch {
    let fixture = v2_fixture();
    ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
        provider: "opencode".into(),
        instance_id: Some("opencode-fork-test".into()),
        executable_path: Some(fixture.clone()),
        provider_config: Some(ProviderConfig::OpenCode(OpenCodeInstanceConfig {
            binary_path: Some(fixture.to_string_lossy().into_owned()),
            ..OpenCodeInstanceConfig::default()
        })),
        ..ProviderLaunchSpec::default()
    })
}

/// Spawns a recording OpenCode 2.x HTTP stub that tracks all HTTP requests for rollback assertions.
async fn spawn_recording_opencode_stub(
    fail_move: bool,
) -> (String, Arc<Mutex<Vec<(String, String, String)>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let recorded = Arc::new(Mutex::new(Vec::<(String, String, String)>::new()));
    let log = recorded.clone();

    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let log = log.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stream);
                let mut request_line = String::new();
                if reader.read_line(&mut request_line).await.unwrap_or(0) == 0 {
                    return;
                }
                let mut parts = request_line.split_whitespace();
                let method = parts.next().unwrap_or("").to_string();
                let target = parts.next().unwrap_or("").to_string();
                let path = target.split('?').next().unwrap_or("").to_string();

                let mut content_length = 0usize;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                        break;
                    }
                    if line == "\r\n" || line == "\n" {
                        break;
                    }
                    if let Some((name, value)) = line.split_once(':')
                        && name.eq_ignore_ascii_case("content-length")
                    {
                        content_length = value.trim().parse().unwrap_or(0);
                    }
                }
                let mut body_buf = vec![0u8; content_length];
                if content_length > 0 {
                    let _ = reader.read_exact(&mut body_buf).await;
                }
                let body_str = String::from_utf8_lossy(&body_buf).into_owned();
                log.lock()
                    .unwrap()
                    .push((method.clone(), path.clone(), body_str));

                let (status, payload) = match (method.as_str(), path.as_str()) {
                    ("GET", "/api/info") => ("200 OK", r#"{"version":"2.2.5"}"#),
                    ("GET", "/api/session/ses_src/message") => (
                        "200 OK",
                        r#"{"data":[{"info":{"id":"u1","role":"user"}},{"info":{"id":"a1","role":"assistant"}},{"info":{"id":"u2","role":"user"}},{"info":{"id":"a2","role":"assistant"}}]}"#,
                    ),
                    ("POST", "/api/session/ses_src/fork") => (
                        "200 OK",
                        r#"{"data":{"id":"ses_forked_1","title":"Forked"}}"#,
                    ),
                    ("POST", "/api/session/ses_forked_1/move") => {
                        if fail_move {
                            ("500 Internal Server Error", r#"{"message":"disk error"}"#)
                        } else {
                            ("200 OK", r#"{"id":"ses_forked_1"}"#)
                        }
                    }
                    ("DELETE", "/api/session/ses_forked_1") => ("204 No Content", ""),
                    _ => ("404 Not Found", r#"{"message":"not found"}"#),
                };

                let response = if payload.is_empty() {
                    format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                } else {
                    format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                        payload.len()
                    )
                };
                let _ = reader.into_inner().write_all(response.as_bytes()).await;
            });
        }
    });

    (format!("http://127.0.0.1:{}", addr.port()), recorded)
}

#[tokio::test]
async fn opencode_fork_supports_whole_session_turn_cutoff_and_cross_dir_move() {
    let dir = tempfile::tempdir().unwrap();
    let wt_dir = dir.path().join("wt-target");
    std::fs::create_dir_all(&wt_dir).unwrap();

    let adapter = OpenCodeAdapter::default();
    let settings = local_opencode_settings();

    let full = adapter
        .fork_native_session(
            ForkNativeSessionRequest {
                source_native_session_id: "ses_base".into(),
                workspace: dir.path().to_path_buf(),
                target_workspace: None,
                up_to_turn_ordinal: None,
                up_to_native_ref: None,
                title: None,
            },
            settings.clone(),
        )
        .await
        .expect("whole-session OpenCode fork should succeed");
    assert!(full.native_session_id.starts_with("ses_base_fork_"));
    assert!(full.native_session_id.ends_with("_full"));

    // Fork at turn 2 out of 3: OpenCode exclusive cutoff must pass turn 3's user message ID (`msg_user_3`).
    let at_turn = adapter
        .fork_native_session(
            ForkNativeSessionRequest {
                source_native_session_id: "ses_base".into(),
                workspace: dir.path().to_path_buf(),
                target_workspace: Some(wt_dir),
                up_to_turn_ordinal: Some(2),
                up_to_native_ref: None,
                title: None,
            },
            settings.clone(),
        )
        .await
        .expect("turn-level cross-dir OpenCode fork should succeed");
    assert!(
        at_turn.native_session_id.ends_with("_before_msg_user_3"),
        "expected exclusive successor messageID msg_user_3, got {}",
        at_turn.native_session_id
    );

    let missing = adapter
        .fork_native_session(
            ForkNativeSessionRequest {
                source_native_session_id: "ses_missing".into(),
                workspace: dir.path().to_path_buf(),
                target_workspace: None,
                up_to_turn_ordinal: None,
                up_to_native_ref: None,
                title: None,
            },
            settings,
        )
        .await
        .expect_err("missing session must return NotFound");
    assert!(matches!(missing, NativeSessionOpError::NotFound(_)));
}

#[tokio::test]
async fn opencode_fork_rolls_back_remote_session_with_delete_when_move_fails() {
    let dir = tempfile::tempdir().unwrap();
    let wt_dir = dir.path().join("wt-move-fail");
    std::fs::create_dir_all(&wt_dir).unwrap();

    let (url, recorded) = spawn_recording_opencode_stub(true).await;
    let settings = ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
        provider: "opencode".into(),
        server_url: Some(url.clone()),
        provider_config: Some(ProviderConfig::OpenCode(OpenCodeInstanceConfig {
            server_url: Some(url),
            ..OpenCodeInstanceConfig::default()
        })),
        ..ProviderLaunchSpec::default()
    });

    let adapter = OpenCodeAdapter::default();
    let err = adapter
        .fork_native_session(
            ForkNativeSessionRequest {
                source_native_session_id: "ses_src".into(),
                workspace: dir.path().to_path_buf(),
                target_workspace: Some(wt_dir),
                up_to_turn_ordinal: Some(1),
                up_to_native_ref: None,
                title: None,
            },
            settings,
        )
        .await
        .expect_err("failed /move must return error after DELETE rollback");
    assert!(matches!(err, NativeSessionOpError::Protocol(_)));

    let calls = recorded.lock().unwrap().clone();
    assert!(
        calls
            .iter()
            .any(|(m, p, b)| m == "POST" && p == "/api/session/ses_src/fork" && b.contains("u2")),
        "expected turn-1 fork with successor messageID u2, got: {calls:?}"
    );
    assert!(
        calls
            .iter()
            .any(|(m, p, _)| m == "POST" && p == "/api/session/ses_forked_1/move"),
        "expected /move request, got: {calls:?}"
    );
    assert!(
        calls
            .iter()
            .any(|(m, p, _)| m == "DELETE" && p == "/api/session/ses_forked_1"),
        "expected atomic DELETE rollback of ses_forked_1, got: {calls:?}"
    );
}

#[tokio::test]
async fn opencode_fork_resolves_up_to_native_ref_to_exclusive_successor_message() {
    let dir = tempfile::tempdir().unwrap();
    let (url, recorded) = spawn_recording_opencode_stub(false).await;
    let settings = ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
        provider: "opencode".into(),
        server_url: Some(url.clone()),
        provider_config: Some(ProviderConfig::OpenCode(OpenCodeInstanceConfig {
            server_url: Some(url),
            ..OpenCodeInstanceConfig::default()
        })),
        ..ProviderLaunchSpec::default()
    });
    let adapter = OpenCodeAdapter::default();

    // User message `u1` must advance to successor turn `u2` (exclusive boundary).
    adapter
        .fork_native_session(
            ForkNativeSessionRequest {
                source_native_session_id: "ses_src".into(),
                workspace: dir.path().to_path_buf(),
                target_workspace: None,
                up_to_turn_ordinal: None,
                up_to_native_ref: Some("u1".into()),
                title: None,
            },
            settings.clone(),
        )
        .await
        .expect("fork at u1 should resolve successor u2");

    // Assistant message `a1` must advance to next message `u2`.
    adapter
        .fork_native_session(
            ForkNativeSessionRequest {
                source_native_session_id: "ses_src".into(),
                workspace: dir.path().to_path_buf(),
                target_workspace: None,
                up_to_turn_ordinal: None,
                up_to_native_ref: Some("a1".into()),
                title: None,
            },
            settings.clone(),
        )
        .await
        .expect("fork at a1 should resolve successor u2");

    // Last user message `u2` forks through tail by omitting `messageID`.
    adapter
        .fork_native_session(
            ForkNativeSessionRequest {
                source_native_session_id: "ses_src".into(),
                workspace: dir.path().to_path_buf(),
                target_workspace: None,
                up_to_turn_ordinal: None,
                up_to_native_ref: Some("u2".into()),
                title: None,
            },
            settings.clone(),
        )
        .await
        .expect("fork at tail u2 should omit messageID");

    // Missing reference returns NotFound instead of forwarding an invalid messageID.
    let err = adapter
        .fork_native_session(
            ForkNativeSessionRequest {
                source_native_session_id: "ses_src".into(),
                workspace: dir.path().to_path_buf(),
                target_workspace: None,
                up_to_turn_ordinal: None,
                up_to_native_ref: Some("missing-msg".into()),
                title: None,
            },
            settings,
        )
        .await
        .expect_err("missing native ref must return NotFound");
    assert!(matches!(err, NativeSessionOpError::NotFound(_)));

    let fork_bodies: Vec<String> = recorded
        .lock()
        .unwrap()
        .iter()
        .filter(|(m, p, _)| m == "POST" && p == "/api/session/ses_src/fork")
        .map(|(_, _, b)| b.clone())
        .collect();
    assert_eq!(fork_bodies.len(), 3);
    assert!(
        fork_bodies[0].contains("\"messageID\":\"u2\""),
        "{fork_bodies:?}"
    );
    assert!(
        fork_bodies[1].contains("\"messageID\":\"u2\""),
        "{fork_bodies:?}"
    );
    assert!(!fork_bodies[2].contains("messageID"), "{fork_bodies:?}");
}
