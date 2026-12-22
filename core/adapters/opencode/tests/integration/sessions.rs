//! Contract tests for `OpenCodeAdapter::list_native_sessions` (`GET /api/session?parentID=null`)
//! and `OpenCodeAdapter::read_native_session_history` (`GET /api/session/{id}/message`).

use std::sync::{Arc, Mutex};

use pamu_adapter_opencode::OpenCodeAdapter;
use pamu_provider_api::{
    NativeSessionListRequest, OpenCodeInstanceConfig, ProviderAdapter, ProviderDriverConfig,
    ProviderLaunchSpec, ResolvedProviderLaunch,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
};

/// Spawns a recording OpenCode 2.x HTTP stub serving `/api/global/health`, `/api/session`,
/// `/api/session/{id}`, and `/api/session/{id}/message`.
async fn spawn_opencode_sessions_stub(workspace: String) -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let recorded = Arc::new(Mutex::new(Vec::<String>::new()));
    let log = recorded.clone();

    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let log = log.clone();
            let workspace = workspace.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stream);
                let mut req_line = String::new();
                if reader.read_line(&mut req_line).await.unwrap_or(0) == 0 {
                    return;
                }
                let mut parts = req_line.split_whitespace();
                let method = parts.next().unwrap_or("").to_string();
                let target = parts.next().unwrap_or("").to_string();
                loop {
                    let mut header = String::new();
                    if reader.read_line(&mut header).await.unwrap_or(0) == 0
                        || header == "\r\n"
                        || header == "\n"
                    {
                        break;
                    }
                }
                log.lock().unwrap().push(format!("{method} {target}"));

                let body = if target.starts_with("/api/info") {
                    r#"{"version":"2.4.0"}"#.to_string()
                } else if target.starts_with("/api/session/oc-1/message") {
                    serde_json::json!([
                        {
                            "info": { "id": "m-u1", "role": "user", "time": { "created": 1730000100000_i64 } },
                            "parts": [{ "type": "text", "text": "Fix retry loop" }]
                        },
                        {
                            "info": { "id": "m-a1", "role": "assistant", "time": { "created": 1730000105000_i64 } },
                            "parts": [
                                { "type": "tool", "tool": "bash", "state": { "title": "cargo test" } },
                                { "type": "text", "text": "Retry backoff updated." }
                            ]
                        }
                    ])
                    .to_string()
                } else if target.starts_with("/api/session/oc-1") {
                    serde_json::json!({
                        "id": "oc-1",
                        "title": "Fix retry loop",
                        "directory": workspace,
                        "time": { "created": 1730000100000_i64, "updated": 1730000200000_i64 }
                    })
                    .to_string()
                } else if target.starts_with("/api/session") {
                    serde_json::json!([
                        {
                            "id": "oc-1",
                            "title": "Fix retry loop",
                            "directory": workspace,
                            "parentID": null,
                            "time": { "created": 1730000100000_i64, "updated": 1730000200000_i64 }
                        },
                        {
                            "id": "oc-child-subagent",
                            "title": "Subagent child",
                            "directory": workspace,
                            "parentID": "oc-1",
                            "time": { "created": 1730000150000_i64, "updated": 1730000250000_i64 }
                        }
                    ])
                    .to_string()
                } else {
                    "{}".to_string()
                };

                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let mut stream = reader.into_inner();
                let _ = stream.write_all(response.as_bytes()).await;
            });
        }
    });

    (format!("http://{addr}"), recorded)
}

#[tokio::test]
async fn opencode_lists_top_level_sessions_with_parent_filter_and_reads_messages() {
    let temp = tempfile::tempdir().unwrap();
    let ws_str = temp.path().to_string_lossy().into_owned();
    let (url, recorded) = spawn_opencode_sessions_stub(ws_str).await;

    let adapter = OpenCodeAdapter::default();
    let settings = ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
        provider: "opencode".into(),
        server_url: Some(url.clone()),
        driver_config: Some(ProviderDriverConfig::OpenCode(OpenCodeInstanceConfig {
            server_url: Some(url),
            ..OpenCodeInstanceConfig::default()
        })),
        ..ProviderLaunchSpec::default()
    });

    let page = adapter
        .list_native_sessions(
            NativeSessionListRequest {
                workspace: Some(temp.path().to_path_buf()),
                limit: 50,
                cursor: None,
            },
            settings.clone(),
        )
        .await
        .unwrap();
    assert_eq!(page.sessions.len(), 1);
    assert_eq!(page.sessions[0].native_session, "oc-1");
    assert_eq!(page.sessions[0].title.as_deref(), Some("Fix retry loop"));

    let requests = recorded.lock().unwrap().clone();
    assert!(
        requests
            .iter()
            .any(|line| line.starts_with("GET /api/session?") && line.contains("parentID=null")),
        "expected GET /api/session with parentID=null, got: {requests:?}"
    );

    let history = adapter
        .read_native_session_history("oc-1".into(), Some(temp.path().to_path_buf()), settings)
        .await
        .unwrap();
    assert_eq!(history.turns.len(), 1);
    assert_eq!(history.turns[0].prompt, "Fix retry loop");
    assert_eq!(history.turns[0].response, "Retry backoff updated.");
    assert_eq!(history.turns[0].tool_summaries.len(), 1);
    assert_eq!(history.turns[0].tool_summaries[0].tool_name, "bash");
}
