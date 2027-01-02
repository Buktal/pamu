//! Unit and loopback HTTP fixture tests for authenticated API endpoint validation,
//! SSRF/no-redirect/redaction guards, and model catalog discovery.

#![expect(
    clippy::too_many_lines,
    reason = "test suites assemble long declarative loopback HTTP fixtures"
)]

use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use pamu_provider_api::ProviderAuthStatus;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

use super::{
    API_ENDPOINT_ENV_PAIRS, ApiEndpointError, ApiProtocol, build_gemini_models_url,
    build_models_candidate_urls, build_models_endpoint_url, probe_api_endpoint_auth,
    probe_api_endpoint_connection, probe_api_endpoint_models,
    probe_api_endpoint_models_with_custom, probe_api_endpoints_auth, probe_api_endpoints_models,
    probe_gemini_api_connection, probe_gemini_api_models, resolve_claude_api_endpoint,
    resolve_codex_api_endpoint, resolve_gemini_api_endpoint, resolve_multi_provider_api_endpoints,
    validate_api_base_url,
};

/// Parsed HTTP request received by `spawn_routed_mock_server`.
struct MockHttpRequest {
    method: String,
    target: String,
    headers: Vec<(String, String)>,
    body: String,
}

impl MockHttpRequest {
    /// Looks up the first header value matching `name` case-insensitively.
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

/// Response returned by a `spawn_routed_mock_server` handler.
struct MockHttpResponse {
    status_line: &'static str,
    content_type: &'static str,
    extra_headers: Vec<(&'static str, String)>,
    body: Vec<u8>,
}

impl MockHttpResponse {
    /// Constructs a JSON HTTP response.
    fn json(status_line: &'static str, body: impl Into<String>) -> Self {
        Self {
            status_line,
            content_type: "application/json",
            extra_headers: Vec::new(),
            body: body.into().into_bytes(),
        }
    }
}

/// Reads one HTTP/1.1 request (headers + optional Content-Length body) from `socket`.
async fn read_http_request(socket: &mut tokio::net::TcpStream) -> Option<MockHttpRequest> {
    let mut raw = Vec::new();
    let mut buf = [0u8; 4096];
    let header_end = loop {
        let n = socket.read(&mut buf).await.ok()?;
        if n == 0 {
            return None;
        }
        raw.extend_from_slice(&buf[..n]);
        if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        if raw.len() > 64 * 1024 {
            return None;
        }
    };
    let head_text = String::from_utf8_lossy(&raw[..header_end]);
    let mut lines = head_text.lines();
    let request_line = lines.next()?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_string();
    let target = parts.next()?.to_string();
    let mut headers = Vec::new();
    let mut content_length = 0usize;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_string();
            let val = v.trim().to_string();
            if key.eq_ignore_ascii_case("content-length") {
                content_length = val.parse::<usize>().unwrap_or(0);
            }
            headers.push((key, val));
        }
    }
    while raw.len() < header_end + content_length {
        let n = socket.read(&mut buf).await.ok()?;
        if n == 0 {
            break;
        }
        raw.extend_from_slice(&buf[..n]);
    }
    let body =
        String::from_utf8_lossy(&raw[header_end..raw.len().min(header_end + content_length)])
            .into_owned();
    Some(MockHttpRequest {
        method,
        target,
        headers,
        body,
    })
}

/// Spawns a concurrent loopback HTTP/1.1 mock server handled by `handler` until dropped.
async fn spawn_routed_mock_server<F, Fut>(handler: F) -> (String, tokio::task::JoinHandle<()>)
where
    F: Fn(MockHttpRequest) -> Fut + Send + Sync + 'static,
    Fut: std::future::Future<Output = MockHttpResponse> + Send + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handler = Arc::new(handler);
    let handle = tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let handler = Arc::clone(&handler);
            tokio::spawn(async move {
                let Some(req) = read_http_request(&mut socket).await else {
                    return;
                };
                let resp = handler(req).await;
                let mut head = format!(
                    "HTTP/1.1 {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    resp.status_line,
                    resp.content_type,
                    resp.body.len()
                );
                for (name, val) in resp.extra_headers {
                    head.push_str(&format!("{name}: {val}\r\n"));
                }
                head.push_str("\r\n");
                let _ = socket.write_all(head.as_bytes()).await;
                let _ = socket.write_all(&resp.body).await;
                let _ = socket.shutdown().await;
            });
        }
    });
    (format!("http://{addr}"), handle)
}

async fn spawn_mock_http_server(
    status_line: &'static str,
    content_type: &'static str,
    body: impl Into<String>,
) -> (String, tokio::task::JoinHandle<String>) {
    let body = body.into();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut req_buf = vec![0u8; 4096];
        let n = socket.read(&mut req_buf).await.unwrap_or(0);
        let request_text = String::from_utf8_lossy(&req_buf[..n]).into_owned();
        let response = format!(
            "HTTP/1.1 {status_line}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = socket.write_all(response.as_bytes()).await;
        let _ = socket.shutdown().await;
        request_text
    });
    (format!("http://{addr}"), handle)
}

#[test]
fn validates_urls_and_builds_protocol_model_endpoints() {
    assert!(validate_api_base_url("https://api.example.com").is_ok());
    assert!(validate_api_base_url("http://127.0.0.1:8080/v1").is_ok());
    assert_eq!(
        validate_api_base_url("ftp://example.com").unwrap_err(),
        ApiEndpointError::InvalidBaseUrl
    );
    assert_eq!(
        validate_api_base_url("not-a-url").unwrap_err(),
        ApiEndpointError::InvalidBaseUrl
    );
    assert_eq!(
        validate_api_base_url("https://user:pass@example.com").unwrap_err(),
        ApiEndpointError::InvalidBaseUrl
    );
    assert_eq!(
        validate_api_base_url("https://example.com?foo=bar").unwrap_err(),
        ApiEndpointError::InvalidBaseUrl
    );

    let base = validate_api_base_url("https://proxy.example.com").unwrap();
    assert_eq!(
        build_models_endpoint_url(&base, ApiProtocol::Anthropic)
            .unwrap()
            .as_str(),
        "https://proxy.example.com/v1/models"
    );
    assert_eq!(
        build_models_endpoint_url(&base, ApiProtocol::OpenAi)
            .unwrap()
            .as_str(),
        "https://proxy.example.com/v1/models"
    );

    let custom_v1 = validate_api_base_url("https://proxy.example.com/api/v1/").unwrap();
    assert_eq!(
        build_models_endpoint_url(&custom_v1, ApiProtocol::Anthropic)
            .unwrap()
            .as_str(),
        "https://proxy.example.com/api/v1/models"
    );
    assert_eq!(
        build_models_endpoint_url(&custom_v1, ApiProtocol::OpenAi)
            .unwrap()
            .as_str(),
        "https://proxy.example.com/api/v1/models"
    );
}

#[test]
fn resolves_claude_codex_and_multi_provider_endpoints_and_redacts_debug() {
    assert!(resolve_claude_api_endpoint(&[]).is_none());
    assert!(resolve_codex_api_endpoint(&[]).is_none());
    assert!(
        resolve_multi_provider_api_endpoints(&[], false)
            .unwrap()
            .is_empty()
    );

    let missing_key = resolve_claude_api_endpoint(&[(
        "ANTHROPIC_BASE_URL".into(),
        "https://proxy.example.com".into(),
    )]);
    assert_eq!(missing_key, Some(Err(ApiEndpointError::MissingApiKey)));

    let invalid_url = resolve_codex_api_endpoint(&[
        ("OPENAI_API_KEY".into(), "test-api-key-fixture".into()),
        ("OPENAI_BASE_URL".into(), "bad-url".into()),
    ]);
    assert_eq!(invalid_url, Some(Err(ApiEndpointError::InvalidBaseUrl)));

    let claude = resolve_claude_api_endpoint(&[
        (
            "ANTHROPIC_API_KEY".into(),
            "super-secret-fixture-value".into(),
        ),
        (
            "ANTHROPIC_BASE_URL".into(),
            "https://proxy.example.com".into(),
        ),
    ])
    .unwrap()
    .unwrap();
    let debug_str = format!("{claude:?}");
    assert!(debug_str.contains("[REDACTED]"));
    assert!(!debug_str.contains("super-secret-fixture-value"));

    let pi = resolve_multi_provider_api_endpoints(
        &[
            ("OPENAI_API_KEY".into(), "test-openai-fixture".into()),
            (
                "OPENAI_BASE_URL".into(),
                "https://proxy.example.com/v1".into(),
            ),
        ],
        true,
    )
    .unwrap();
    assert_eq!(pi.len(), 1);
    assert_eq!(pi[0].protocol, ApiProtocol::OpenAi);
    assert_eq!(pi[0].model_prefix, Some("openai"));

    // OPENAI_BASE_URL must not leak to OpenRouter or DeepSeek endpoints.
    let openrouter = resolve_multi_provider_api_endpoints(
        &[
            (
                "OPENROUTER_API_KEY".into(),
                "test-openrouter-fixture".into(),
            ),
            (
                "OPENAI_BASE_URL".into(),
                "https://custom-openai-proxy.example.com/v1".into(),
            ),
        ],
        true,
    )
    .unwrap();
    assert_eq!(openrouter.len(), 1);
    assert_eq!(openrouter[0].model_prefix, Some("openrouter"));
    assert_eq!(
        openrouter[0].models_url.as_str(),
        "https://openrouter.ai/api/v1/models"
    );

    let deepseek = resolve_multi_provider_api_endpoints(
        &[
            ("DEEPSEEK_API_KEY".into(), "test-deepseek-fixture".into()),
            (
                "OPENAI_BASE_URL".into(),
                "https://custom-openai-proxy.example.com/v1".into(),
            ),
        ],
        true,
    )
    .unwrap();
    assert_eq!(deepseek.len(), 1);
    assert_eq!(deepseek[0].model_prefix, Some("deepseek"));
    assert_eq!(
        deepseek[0].models_url.as_str(),
        "https://api.deepseek.com/v1/models"
    );

    // ANTHROPIC_BASE_URL without an Anthropic credential must not shadow OPENAI_API_KEY.
    let unshadowed = resolve_multi_provider_api_endpoints(
        &[
            (
                "ANTHROPIC_BASE_URL".into(),
                "https://anthropic-proxy.example.com".into(),
            ),
            ("OPENAI_API_KEY".into(), "test-openai-fixture".into()),
        ],
        true,
    )
    .unwrap();
    assert_eq!(unshadowed.len(), 1);
    assert_eq!(unshadowed[0].protocol, ApiProtocol::OpenAi);
    assert_eq!(unshadowed[0].model_prefix, Some("openai"));
    assert_eq!(
        unshadowed[0].models_url.as_str(),
        "https://api.openai.com/v1/models"
    );
}

#[test]
fn multi_provider_resolves_all_configured_keys_without_short_circuiting() {
    let env = vec![
        ("ANTHROPIC_API_KEY".into(), "sk-ant".into()),
        ("OPENAI_API_KEY".into(), "sk-oai".into()),
        ("OPENROUTER_API_KEY".into(), "sk-or".into()),
        (
            "OPENROUTER_BASE_URL".into(),
            "https://or-proxy.example.com/api/v1".into(),
        ),
        ("DEEPSEEK_API_KEY".into(), "sk-ds".into()),
        (
            "DEEPSEEK_BASE_URL".into(),
            "https://ds-proxy.example.com/v1".into(),
        ),
    ];
    let endpoints = resolve_multi_provider_api_endpoints(&env, true).unwrap();
    assert_eq!(endpoints.len(), 4);
    assert_eq!(endpoints[0].model_prefix, Some("anthropic"));
    assert_eq!(endpoints[1].model_prefix, Some("openai"));
    assert_eq!(endpoints[2].model_prefix, Some("openrouter"));
    assert_eq!(
        endpoints[2].models_url.as_str(),
        "https://or-proxy.example.com/api/v1/models"
    );
    assert_eq!(endpoints[3].model_prefix, Some("deepseek"));
    assert_eq!(
        endpoints[3].models_url.as_str(),
        "https://ds-proxy.example.com/v1/models"
    );
    assert!(API_ENDPOINT_ENV_PAIRS.contains(&("OPENROUTER_API_KEY", "OPENROUTER_BASE_URL")));
    assert!(API_ENDPOINT_ENV_PAIRS.contains(&("DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL")));
}

#[tokio::test]
async fn probes_anthropic_and_openai_models_endpoints_and_sends_expected_headers() {
    let (anthropic_url, anthropic_req) = spawn_mock_http_server(
        "200 OK",
        "application/json",
        r#"{"data":[{"id":"claude-custom-1","display_name":"Claude Custom 1"}]}"#,
    )
    .await;
    let endpoint = resolve_claude_api_endpoint(&[
        ("ANTHROPIC_API_KEY".into(), "test-anthropic-key".into()),
        ("ANTHROPIC_BASE_URL".into(), anthropic_url),
    ])
    .unwrap()
    .unwrap();
    let models = probe_api_endpoint_models(&endpoint, &[]).await.unwrap();
    assert_eq!(models.len(), 1);
    assert_eq!(models[0].id, "claude-custom-1");
    assert_eq!(models[0].display_name, "Claude Custom 1");
    let req = anthropic_req.await.unwrap().to_ascii_lowercase();
    assert!(req.contains("get /v1/models "), "req: {req}");
    assert!(req.contains("x-api-key: test-anthropic-key"), "req: {req}");
    assert!(req.contains("anthropic-version: 2023-06-01"), "req: {req}");

    let (openai_url, openai_req) = spawn_mock_http_server(
        "200 OK",
        "application/json",
        r#"{"object":"list","data":[{"id":"gpt-custom-1"}]}"#,
    )
    .await;
    let openai_ep = resolve_codex_api_endpoint(&[
        ("OPENAI_API_KEY".into(), "test-openai-key".into()),
        ("OPENAI_BASE_URL".into(), openai_url),
    ])
    .unwrap()
    .unwrap();
    let auth = probe_api_endpoint_auth(&openai_ep, &[]).await;
    assert!(matches!(auth, ProviderAuthStatus::Authenticated { .. }));
    let req = openai_req.await.unwrap().to_ascii_lowercase();
    assert!(req.contains("get /v1/models "), "req: {req}");
    assert!(
        req.contains("authorization: bearer test-openai-key"),
        "req: {req}"
    );
}

#[tokio::test]
async fn rejects_unauthorized_server_error_html_and_unreachable_endpoints() {
    let (unauth_url, _) = spawn_mock_http_server(
        "401 Unauthorized",
        "application/json",
        r#"{"error":{"message":"invalid key"}}"#,
    )
    .await;
    let unauth_ep = resolve_codex_api_endpoint(&[
        ("OPENAI_API_KEY".into(), "wrong-key-fixture".into()),
        ("OPENAI_BASE_URL".into(), unauth_url),
    ])
    .unwrap()
    .unwrap();
    let err = probe_api_endpoint_models(&unauth_ep, &[])
        .await
        .unwrap_err();
    assert_eq!(err, ApiEndpointError::Unauthorized(401));
    assert!(!err.to_string().contains("wrong-key-fixture"));

    let (err500_url, _) = spawn_mock_http_server(
        "500 Internal Server Error",
        "text/plain",
        "upstream failure",
    )
    .await;
    let err500_ep = resolve_codex_api_endpoint(&[
        ("OPENAI_API_KEY".into(), "test-key-fixture".into()),
        ("OPENAI_BASE_URL".into(), err500_url),
    ])
    .unwrap()
    .unwrap();
    assert_eq!(
        probe_api_endpoint_models(&err500_ep, &[])
            .await
            .unwrap_err(),
        ApiEndpointError::HttpStatus(500)
    );

    let (html_url, _) = spawn_mock_http_server(
        "200 OK",
        "text/html",
        "<html><body>Not an API</body></html>",
    )
    .await;
    let html_ep = resolve_codex_api_endpoint(&[
        ("OPENAI_API_KEY".into(), "test-key-fixture".into()),
        ("OPENAI_BASE_URL".into(), html_url),
    ])
    .unwrap()
    .unwrap();
    assert_eq!(
        probe_api_endpoint_models(&html_ep, &[]).await.unwrap_err(),
        ApiEndpointError::UnexpectedResponse
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let closed_port = listener.local_addr().unwrap().port();
    drop(listener);
    let dead_ep = resolve_codex_api_endpoint(&[
        ("OPENAI_API_KEY".into(), "test-key-fixture".into()),
        (
            "OPENAI_BASE_URL".into(),
            format!("http://127.0.0.1:{closed_port}"),
        ),
    ])
    .unwrap()
    .unwrap();
    assert_eq!(
        probe_api_endpoint_models(&dead_ep, &[]).await.unwrap_err(),
        ApiEndpointError::ConnectFailed
    );
}

#[test]
fn api_base_url_blocks_metadata_and_unspecified_ips_while_allowing_loopback_and_lan() {
    for blocked in [
        "http://0.0.0.0:8080/v1",
        "http://[::]:8080/v1",
        "http://169.254.169.254/latest/meta-data",
        "http://[fe80::1]/v1",
        "http://[::ffff:169.254.169.254]/v1",
        "http://[fd00:ec2::254]/latest/meta-data",
        "http://[::169.254.169.254]/v1",
        "http://[64:ff9b::169.254.169.254]/v1",
        "http://[64:ff9b:1::1]/v1",
        "http://[2002:a9fe:a9fe::1]/v1",
        "http://[2001:0000:4136:e378:8000:63bf:5601:5601]/v1",
        "http://metadata.google.internal/computeMetadata/v1",
        "http://metadata.azure.internal/metadata/instance",
    ] {
        assert!(
            validate_api_base_url(blocked).is_err(),
            "expected blocked base URL: {blocked}"
        );
    }
    let alibaba_metadata_url = format!(
        "http://{}/latest/meta-data",
        std::net::Ipv4Addr::new(100, 100, 100, 200)
    );
    assert!(
        validate_api_base_url(&alibaba_metadata_url).is_err(),
        "expected blocked base URL: {alibaba_metadata_url}"
    );
    for allowed in [
        "http://127.0.0.1:11434/v1",
        "http://192.168.1.10:8080/v1",
        "https://api.openai.com/v1",
    ] {
        assert!(
            validate_api_base_url(allowed).is_ok(),
            "expected allowed base URL: {allowed}"
        );
    }
    // RFC 2765 IPv4-translated IPv6 addresses targeting IMDS must be blocked.
    let translated_imds = format!(
        "http://[::ffff:0:{}]/v1",
        std::net::Ipv4Addr::new(100, 100, 100, 200)
    );
    for blocked in [
        "http://[::ffff:0:169.254.169.254]/v1",
        translated_imds.as_str(),
    ] {
        assert!(
            validate_api_base_url(blocked).is_err(),
            "expected blocked RFC 2765 IPv4-translated URL: {blocked}"
        );
    }
}

#[tokio::test]
async fn probe_api_endpoint_models_caps_discovered_models() {
    let items: Vec<String> = (0..2_050)
        .map(|idx| format!(r#"{{"id":"model-{idx}"}}"#))
        .collect();
    let body = format!(r#"{{"data":[{}]}}"#, items.join(","));
    let (url, _req) = spawn_mock_http_server("200 OK", "application/json", body).await;
    let endpoint = resolve_codex_api_endpoint(&[
        ("OPENAI_API_KEY".into(), "test-key-fixture".into()),
        ("OPENAI_BASE_URL".into(), url),
    ])
    .unwrap()
    .unwrap();
    let models = probe_api_endpoint_models(&endpoint, &[]).await.unwrap();
    assert_eq!(models.len(), 2_000);
    assert_eq!(models.first().map(|m| m.id.as_str()), Some("model-0"));
    assert_eq!(models.last().map(|m| m.id.as_str()), Some("model-1999"));
}

#[test]
fn validate_api_base_url_blocks_zero_net_and_azure_wireserver() {
    let zero_one = std::net::Ipv4Addr::new(0, 0, 0, 1);
    let zero_max = std::net::Ipv4Addr::new(0, 255, 255, 255);
    let azure_ws = std::net::Ipv4Addr::new(168, 63, 129, 16);
    let blocked_urls = [
        format!("http://{zero_one}/v1"),
        format!("http://{zero_max}/v1"),
        format!("http://{azure_ws}/v1"),
        format!("http://[::ffff:{zero_one}]/v1"),
        format!("http://[::ffff:{azure_ws}]/v1"),
    ];
    for blocked in blocked_urls {
        assert!(
            validate_api_base_url(&blocked).is_err(),
            "expected blocked base URL: {blocked}"
        );
    }
}

#[test]
fn builds_versioned_paths_and_compat_suffix_fallback_candidates() {
    let v4 = validate_api_base_url("https://open.bigmodel.cn/api/paas/v4").unwrap();
    assert_eq!(
        build_models_endpoint_url(&v4, ApiProtocol::Anthropic)
            .unwrap()
            .as_str(),
        "https://open.bigmodel.cn/api/paas/v4/models"
    );
    assert_eq!(
        build_models_endpoint_url(&v4, ApiProtocol::OpenAi)
            .unwrap()
            .as_str(),
        "https://open.bigmodel.cn/api/paas/v4/models"
    );

    let v3 = validate_api_base_url("https://ark.example.com/api/v3/").unwrap();
    assert_eq!(
        build_models_endpoint_url(&v3, ApiProtocol::Anthropic)
            .unwrap()
            .as_str(),
        "https://ark.example.com/api/v3/models"
    );

    let deepseek = validate_api_base_url("https://api.deepseek.com/anthropic").unwrap();
    let ds_urls: Vec<String> = build_models_candidate_urls(&deepseek, ApiProtocol::Anthropic)
        .into_iter()
        .map(|u| u.to_string())
        .collect();
    assert_eq!(
        ds_urls,
        vec![
            "https://api.deepseek.com/anthropic/v1/models",
            "https://api.deepseek.com/anthropic/models",
            "https://api.deepseek.com/v1/models",
            "https://api.deepseek.com/models",
        ]
    );

    let bigmodel = validate_api_base_url("https://open.bigmodel.cn/api/anthropic").unwrap();
    let bm_urls: Vec<String> = build_models_candidate_urls(&bigmodel, ApiProtocol::Anthropic)
        .into_iter()
        .map(|u| u.to_string())
        .collect();
    assert!(
        bm_urls.contains(&"https://open.bigmodel.cn/api/v1/models".to_string()),
        "got: {bm_urls:?}"
    );
    assert!(
        bm_urls.contains(&"https://open.bigmodel.cn/v1/models".to_string()),
        "got: {bm_urls:?}"
    );

    let dashscope = validate_api_base_url("https://dashscope.aliyuncs.com/apps/anthropic").unwrap();
    let dash_urls: Vec<String> = build_models_candidate_urls(&dashscope, ApiProtocol::Anthropic)
        .into_iter()
        .map(|u| u.to_string())
        .collect();
    assert!(
        dash_urls.contains(&"https://dashscope.aliyuncs.com/compatible-mode/v1/models".to_string()),
        "got: {dash_urls:?}"
    );

    let coding = validate_api_base_url("https://api.kimi.com/coding").unwrap();
    let coding_urls: Vec<String> = build_models_candidate_urls(&coding, ApiProtocol::Anthropic)
        .into_iter()
        .map(|u| u.to_string())
        .collect();
    assert!(
        coding_urls.contains(&"https://api.kimi.com/v1/models".to_string()),
        "got: {coding_urls:?}"
    );
}

#[tokio::test]
async fn falls_back_across_compat_paths_on_404_405_with_standard_user_agent_and_bearer_retry() {
    let seen_paths = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let seen_ref = Arc::clone(&seen_paths);
    let (base_url, server) = spawn_routed_mock_server(move |req| {
        let seen_ref = Arc::clone(&seen_ref);
        async move {
            // Simulate strict WAF/gateway returning 403 whenever standard Pamu User-Agent is missing.
            let ua_ok = req
                .header("user-agent")
                .is_some_and(|ua| ua.starts_with("Pamu/"));
            if !ua_ok {
                return MockHttpResponse::json(
                    "403 Forbidden",
                    r#"{"error":"missing user-agent"}"#,
                );
            }
            seen_ref.lock().unwrap().push(req.target.clone());
            match req.target.as_str() {
                "/anthropic/v1/models" => MockHttpResponse::json("404 Not Found", "{}"),
                "/anthropic/models" => MockHttpResponse::json("405 Method Not Allowed", "{}"),
                "/v1/models" => {
                    // Simulate OpenAI-compatible /v1/models endpoint requiring Bearer auth.
                    if req.header("authorization") == Some("Bearer deepseek-secret-key") {
                        MockHttpResponse::json(
                            "200 OK",
                            r#"{"object":"list","data":[{"id":"deepseek-chat"}]}"#,
                        )
                    } else {
                        MockHttpResponse::json("401 Unauthorized", r#"{"error":"need bearer"}"#)
                    }
                }
                _ => MockHttpResponse::json("404 Not Found", "{}"),
            }
        }
    })
    .await;

    let endpoint = resolve_claude_api_endpoint(&[
        ("ANTHROPIC_API_KEY".into(), "deepseek-secret-key".into()),
        ("ANTHROPIC_BASE_URL".into(), format!("{base_url}/anthropic")),
    ])
    .unwrap()
    .unwrap();
    let models = probe_api_endpoint_models(&endpoint, &[]).await.unwrap();
    assert_eq!(models.len(), 1);
    assert_eq!(models[0].id, "deepseek-chat");
    let paths = seen_paths.lock().unwrap().clone();
    assert_eq!(paths[0], "/anthropic/v1/models");
    assert_eq!(paths[1], "/anthropic/models");
    assert!(paths.iter().any(|p| p == "/v1/models"));
    server.abort();
}

#[tokio::test]
async fn falls_back_to_dashscope_compatible_mode_when_apps_anthropic_returns_404() {
    let (base_url, server) = spawn_routed_mock_server(|req| async move {
        let ua_ok = req
            .header("user-agent")
            .is_some_and(|ua| ua.starts_with("Pamu/"));
        if !ua_ok {
            return MockHttpResponse::json("403 Forbidden", "{}");
        }
        if req.target == "/compatible-mode/v1/models"
            && req.header("authorization") == Some("Bearer dash-key")
        {
            MockHttpResponse::json(
                "200 OK",
                r#"{"object":"list","data":[{"id":"qwen3-coder-plus"}]}"#,
            )
        } else {
            MockHttpResponse::json("404 Not Found", "{}")
        }
    })
    .await;

    let endpoint = resolve_claude_api_endpoint(&[
        ("ANTHROPIC_API_KEY".into(), "dash-key".into()),
        (
            "ANTHROPIC_BASE_URL".into(),
            format!("{base_url}/apps/anthropic"),
        ),
    ])
    .unwrap()
    .unwrap();
    let models = probe_api_endpoint_models(&endpoint, &[]).await.unwrap();
    assert_eq!(models.len(), 1);
    assert_eq!(models[0].id, "qwen3-coder-plus");
    server.abort();
}

#[tokio::test]
async fn enforces_no_redirect_2mib_cap_and_does_not_fallback_on_primary_401() {
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_ref = Arc::clone(&hits);
    let (redirect_url, redirect_server) = spawn_routed_mock_server(move |_| {
        let hits_ref = Arc::clone(&hits_ref);
        async move {
            hits_ref.fetch_add(1, Ordering::SeqCst);
            MockHttpResponse {
                status_line: "302 Found",
                content_type: "text/plain",
                extra_headers: vec![("Location", "http://169.254.169.254/latest".into())],
                body: Vec::new(),
            }
        }
    })
    .await;
    let redirect_ep = resolve_codex_api_endpoint(&[
        ("OPENAI_API_KEY".into(), "test-key".into()),
        ("OPENAI_BASE_URL".into(), redirect_url),
    ])
    .unwrap()
    .unwrap();
    assert_eq!(
        probe_api_endpoint_models(&redirect_ep, &[])
            .await
            .unwrap_err(),
        ApiEndpointError::HttpStatus(302)
    );
    assert_eq!(hits.load(Ordering::SeqCst), 1);
    redirect_server.abort();

    let (oversized_url, oversized_server) = spawn_routed_mock_server(|_| async move {
        let huge = format!(
            r#"{{"data":[{{"id":"{}"}}]}}"#,
            "a".repeat(2 * 1024 * 1024 + 64)
        );
        MockHttpResponse::json("200 OK", huge)
    })
    .await;
    let oversized_ep = resolve_codex_api_endpoint(&[
        ("OPENAI_API_KEY".into(), "test-key".into()),
        ("OPENAI_BASE_URL".into(), oversized_url),
    ])
    .unwrap()
    .unwrap();
    assert_eq!(
        probe_api_endpoint_models(&oversized_ep, &[])
            .await
            .unwrap_err(),
        ApiEndpointError::ResponseTooLarge
    );
    oversized_server.abort();
}

#[tokio::test]
async fn anthropic_cursor_pagination_aggregates_pages_and_caps_at_10() {
    let (paged_url, paged_server) = spawn_routed_mock_server(|req| async move {
        let ua_ok = req
            .header("user-agent")
            .is_some_and(|ua| ua.starts_with("Pamu/"));
        if !ua_ok {
            return MockHttpResponse::json("403 Forbidden", "{}");
        }
        match req.target.as_str() {
            "/v1/models" => MockHttpResponse::json(
                "200 OK",
                r#"{"data":[{"id":"claude-page-1"}],"has_more":true,"last_id":"cursor-1"}"#,
            ),
            "/v1/models?after_id=cursor-1" => MockHttpResponse::json(
                "200 OK",
                r#"{"data":[{"id":"claude-page-2"}],"has_more":true,"last_id":"cursor-2"}"#,
            ),
            "/v1/models?after_id=cursor-2" => MockHttpResponse::json(
                "200 OK",
                r#"{"data":[{"id":"claude-page-3"}],"has_more":false,"last_id":"cursor-3"}"#,
            ),
            _ => MockHttpResponse::json("404 Not Found", "{}"),
        }
    })
    .await;
    let ep = resolve_claude_api_endpoint(&[
        ("ANTHROPIC_API_KEY".into(), "test-key".into()),
        ("ANTHROPIC_BASE_URL".into(), paged_url),
    ])
    .unwrap()
    .unwrap();
    let models = probe_api_endpoint_models(&ep, &[]).await.unwrap();
    let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(ids, vec!["claude-page-1", "claude-page-2", "claude-page-3"]);
    paged_server.abort();

    let page_hits = Arc::new(AtomicUsize::new(0));
    let page_hits_ref = Arc::clone(&page_hits);
    let (many_url, many_server) = spawn_routed_mock_server(move |req| {
        let page_hits_ref = Arc::clone(&page_hits_ref);
        async move {
            if !req.target.starts_with("/v1/models") {
                return MockHttpResponse::json("404 Not Found", "{}");
            }
            let n = page_hits_ref.fetch_add(1, Ordering::SeqCst) + 1;
            MockHttpResponse::json(
                "200 OK",
                format!(
                    r#"{{"data":[{{"id":"claude-p-{n}"}}],"has_more":true,"last_id":"c-{n}"}}"#
                ),
            )
        }
    })
    .await;
    let many_ep = resolve_claude_api_endpoint(&[
        ("ANTHROPIC_API_KEY".into(), "test-key".into()),
        ("ANTHROPIC_BASE_URL".into(), many_url),
    ])
    .unwrap()
    .unwrap();
    let capped = probe_api_endpoint_models(&many_ep, &[]).await.unwrap();
    assert_eq!(capped.len(), 10);
    assert_eq!(page_hits.load(Ordering::SeqCst), 10);
    many_server.abort();
}

#[tokio::test]
async fn anthropic_cursor_pagination_stops_cycles_and_enforces_shared_deadline() {
    let cycle_hits = Arc::new(AtomicUsize::new(0));
    let cycle_hits_ref = Arc::clone(&cycle_hits);
    let (cycle_url, cycle_server) = spawn_routed_mock_server(move |req| {
        let cycle_hits_ref = Arc::clone(&cycle_hits_ref);
        async move {
            if !req.target.starts_with("/v1/models") {
                return MockHttpResponse::json("404 Not Found", "{}");
            }
            let n = cycle_hits_ref.fetch_add(1, Ordering::SeqCst) + 1;
            MockHttpResponse::json(
                "200 OK",
                format!(
                    r#"{{"data":[{{"id":"claude-cycle-{n}"}}],"has_more":true,"last_id":"same-cursor"}}"#
                ),
            )
        }
    })
    .await;
    let cycle_ep = resolve_claude_api_endpoint(&[
        ("ANTHROPIC_API_KEY".into(), "test-key".into()),
        ("ANTHROPIC_BASE_URL".into(), cycle_url),
    ])
    .unwrap()
    .unwrap();
    let cyclic = probe_api_endpoint_models(&cycle_ep, &[]).await.unwrap();
    assert_eq!(cyclic.len(), 2);
    assert_eq!(cycle_hits.load(Ordering::SeqCst), 2);
    cycle_server.abort();

    let (slow_url, slow_server) = spawn_routed_mock_server(|req| async move {
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        if req.target == "/v1/models" {
            MockHttpResponse::json(
                "200 OK",
                r#"{"data":[{"id":"claude-slow-1"}],"has_more":true,"last_id":"slow-1"}"#,
            )
        } else {
            MockHttpResponse::json(
                "200 OK",
                r#"{"data":[{"id":"claude-slow-2"}],"has_more":true,"last_id":"slow-2"}"#,
            )
        }
    })
    .await;
    let slow_ep = resolve_claude_api_endpoint(&[
        ("ANTHROPIC_API_KEY".into(), "test-key".into()),
        ("ANTHROPIC_BASE_URL".into(), slow_url),
    ])
    .unwrap()
    .unwrap();
    let err = super::probe::probe_api_endpoint_models_within(
        &slow_ep,
        &[],
        std::time::Duration::from_millis(200),
    )
    .await
    .unwrap_err();
    assert_eq!(err, ApiEndpointError::Timeout);
    slow_server.abort();
}

#[tokio::test]
async fn filters_non_chat_models_and_conservatively_extracts_official_capabilities() {
    let payload = r#"{
        "data": [
            {
                "id": "claude-sonnet-4-6",
                "display_name": "Claude Sonnet 4.6",
                "type": "model",
                "max_input_tokens": 200000,
                "capabilities": {
                    "image_input": { "supported": true },
                    "thinking": { "supported": true },
                    "effort": {
                        "supported": true,
                        "low": { "supported": true },
                        "medium": { "supported": true },
                        "high": { "supported": true },
                        "max": { "supported": true }
                    }
                }
            },
            {
                "id": "gpt-reasoning-1",
                "input_modalities": ["text", "image"],
                "supported_reasoning_efforts": ["low", "high"],
                "default_reasoning_effort": "high",
                "supports_tools": true,
                "context_window": 128000
            },
            {
                "id": "openrouter/thinking-only",
                "architecture": {
                    "modality": "text+image->text",
                    "output_modalities": ["text"]
                },
                "supported_parameters": ["tools", "reasoning"],
                "context_length": 64000
            },
            { "id": "plain-chat-model" },
            { "id": "qwen-vl-max" },
            { "id": "text-embedding-3-large" },
            { "id": "BAAI/bge-reranker-v2-m3" },
            { "id": "dall-e-3" },
            { "id": "gpt-image-1" },
            { "id": "sora-2" },
            { "id": "veo-3.0-generate-001" },
            { "id": "whisper-1" },
            { "id": "tts-1-hd" },
            { "id": "omni-moderation-latest" },
            { "id": "custom-typed-embed", "type": "embedding" },
            { "id": "custom-endpoint-image", "endpoints": ["/v1/images/generations"] },
            {
                "id": "custom-modality-video",
                "architecture": { "output_modalities": ["video"] }
            }
        ]
    }"#;
    let (url, server) =
        spawn_routed_mock_server(move |_| async move { MockHttpResponse::json("200 OK", payload) })
            .await;
    let ep = resolve_claude_api_endpoint(&[
        ("ANTHROPIC_API_KEY".into(), "test-key".into()),
        ("ANTHROPIC_BASE_URL".into(), url),
    ])
    .unwrap()
    .unwrap();
    let models = probe_api_endpoint_models(&ep, &[]).await.unwrap();
    let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(
        ids,
        vec![
            "claude-sonnet-4-6",
            "gpt-reasoning-1",
            "openrouter/thinking-only",
            "plain-chat-model",
            "qwen-vl-max",
        ]
    );

    assert!(models[0].supports_vision);
    assert_eq!(models[0].context_window, Some(200_000));
    assert_eq!(
        models[0].effort_levels,
        vec!["low", "medium", "high", "max"]
    );
    assert_eq!(models[0].default_effort.as_deref(), Some("medium"));

    assert!(models[1].supports_vision);
    assert_eq!(models[1].supports_tools, Some(true));
    assert_eq!(models[1].effort_levels, vec!["low", "high"]);
    assert_eq!(models[1].default_effort.as_deref(), Some("high"));
    assert_eq!(models[1].context_window, Some(128_000));

    assert!(models[2].supports_vision);
    assert_eq!(models[2].supports_tools, Some(true));
    assert_eq!(models[2].effort_levels, vec!["low", "medium", "high"]);
    assert_eq!(models[2].context_window, Some(64_000));

    // Unknown/plain models keep conservative defaults (never fabricated).
    assert!(!models[3].supports_vision);
    assert_eq!(models[3].supports_tools, None);
    assert!(models[3].effort_levels.is_empty());
    assert_eq!(models[3].default_effort, None);
    assert_eq!(models[3].context_window, None);

    server.abort();
}

/// Returns the `/api/show` mock JSON payload for one Ollama fixture model name.
fn ollama_show_fixture_body(name: &str) -> &'static str {
    match name {
        "qwen3-vl:8b" => {
            r#"{"capabilities":["completion","vision","tools","thinking"],"model_info":{"general.architecture":"qwen3","qwen3.context_length":131072}}"#
        }
        "legacy-llama:8b" => {
            r#"{"parameters":"temperature 0.5\nnum_ctx 65536\n","template":"{{ if .Tools }}tools{{ end }}","details":{"families":["llama","clip"]},"model_info":{"llama.context_length":8192}}"#
        }
        "embed-only-custom:latest" => r#"{"capabilities":["embedding"]}"#,
        _ => r#"{"capabilities":["completion"],"model_info":{"llama.context_length":32768}}"#,
    }
}

#[tokio::test]
async fn enriches_loopback_ollama_models_via_tags_and_bounded_concurrent_show() {
    let in_flight = Arc::new(AtomicUsize::new(0));
    let peak_in_flight = Arc::new(AtomicUsize::new(0));
    let in_flight_ref = Arc::clone(&in_flight);
    let peak_ref = Arc::clone(&peak_in_flight);
    let model_names = [
        "qwen3-vl:8b",
        "legacy-llama:8b",
        "embed-only-custom:latest",
        "worker-1:latest",
        "worker-2:latest",
        "worker-3:latest",
        "worker-4:latest",
        "worker-5:latest",
        "worker-6:latest",
    ];
    let openai_body = format!(
        r#"{{"object":"list","data":[{}]}}"#,
        model_names
            .iter()
            .map(|id| format!(r#"{{"id":"{id}","owned_by":"library"}}"#))
            .collect::<Vec<_>>()
            .join(",")
    );
    let tags_body = format!(
        r#"{{"models":[{}]}}"#,
        model_names
            .iter()
            .map(|id| format!(r#"{{"name":"{id}","model":"{id}"}}"#))
            .collect::<Vec<_>>()
            .join(",")
    );

    let (base_url, server) = spawn_routed_mock_server(move |req| {
        let in_flight_ref = Arc::clone(&in_flight_ref);
        let peak_ref = Arc::clone(&peak_ref);
        let openai_body = openai_body.clone();
        let tags_body = tags_body.clone();
        async move {
            let ua_ok = req
                .header("user-agent")
                .is_some_and(|ua| ua.starts_with("Pamu/"));
            if !ua_ok {
                return MockHttpResponse::json("403 Forbidden", "{}");
            }
            match (req.method.as_str(), req.target.as_str()) {
                ("GET", "/v1/models") => MockHttpResponse::json("200 OK", openai_body),
                ("GET", "/api/tags") => MockHttpResponse::json("200 OK", tags_body),
                ("POST", "/api/show") => {
                    let active = in_flight_ref.fetch_add(1, Ordering::SeqCst) + 1;
                    peak_ref.fetch_max(active, Ordering::SeqCst);
                    tokio::time::sleep(std::time::Duration::from_millis(35)).await;
                    let parsed: serde_json::Value =
                        serde_json::from_str(&req.body).unwrap_or_default();
                    let body = ollama_show_fixture_body(parsed["model"].as_str().unwrap_or(""));
                    in_flight_ref.fetch_sub(1, Ordering::SeqCst);
                    MockHttpResponse::json("200 OK", body)
                }
                _ => MockHttpResponse::json("404 Not Found", "{}"),
            }
        }
    })
    .await;

    let ep = resolve_codex_api_endpoint(&[
        ("OPENAI_API_KEY".into(), "ollama".into()),
        ("OPENAI_BASE_URL".into(), format!("{base_url}/v1")),
    ])
    .unwrap()
    .unwrap();
    let models = probe_api_endpoint_models(&ep, &[]).await.unwrap();
    assert!(!models.iter().any(|m| m.id == "embed-only-custom:latest"));

    let qwen = models.iter().find(|m| m.id == "qwen3-vl:8b").unwrap();
    assert_eq!(qwen.context_window, Some(131_072));
    assert!(qwen.supports_vision);
    assert_eq!(qwen.supports_tools, Some(true));
    assert_eq!(qwen.effort_levels, vec!["low", "medium", "high"]);

    let legacy = models.iter().find(|m| m.id == "legacy-llama:8b").unwrap();
    assert_eq!(legacy.context_window, Some(65_536));
    assert!(legacy.supports_vision);
    assert_eq!(legacy.supports_tools, Some(true));

    let worker1 = models.iter().find(|m| m.id == "worker-1:latest").unwrap();
    assert_eq!(worker1.context_window, Some(32_768));
    assert!(!worker1.supports_vision);
    assert_eq!(worker1.supports_tools, Some(false));

    let peak = peak_in_flight.load(Ordering::SeqCst);
    assert!(
        peak >= 2,
        "expected concurrent /api/show probes, got {peak}"
    );
    assert!(peak <= super::ollama::OLLAMA_SHOW_MAX_CONCURRENCY);
    server.abort();
}

#[tokio::test]
async fn discovers_loopback_ollama_models_from_tags_when_v1_models_returns_404() {
    let (base_url, server) = spawn_routed_mock_server(|req| async move {
        match (req.method.as_str(), req.target.as_str()) {
            ("GET", "/api/tags") => MockHttpResponse::json(
                "200 OK",
                r#"{"models":[
                    {"name":"qwen2.5-coder:32b"},
                    {"name":"nomic-embed-text:latest"}
                ]}"#,
            ),
            ("POST", "/api/show") => MockHttpResponse::json(
                "200 OK",
                r#"{
                    "capabilities": ["completion", "tools"],
                    "model_info": { "qwen2.context_length": 32768 }
                }"#,
            ),
            _ => MockHttpResponse::json("404 Not Found", "{}"),
        }
    })
    .await;

    let endpoints = resolve_multi_provider_api_endpoints(
        &[
            ("OPENAI_API_KEY".into(), "ollama".into()),
            ("OPENAI_BASE_URL".into(), format!("{base_url}/v1")),
        ],
        true,
    )
    .unwrap();
    let models = probe_api_endpoint_models(&endpoints[0], &[]).await.unwrap();
    assert_eq!(models.len(), 1);
    assert_eq!(models[0].id, "openai/qwen2.5-coder:32b");
    assert_eq!(models[0].context_window, Some(32_768));
    assert_eq!(models[0].supports_tools, Some(true));
    assert!(!models[0].supports_vision);
    server.abort();
}

#[test]
fn resolves_gemini_endpoint_urls_blocks_ssrf_and_redacts_debug() {
    let default_ep = resolve_gemini_api_endpoint(Some("AIza-secret-gemini-key"), &[])
        .unwrap()
        .unwrap();
    assert_eq!(
        default_ep.models_url.as_str(),
        "https://generativelanguage.googleapis.com/v1beta/models"
    );
    let debug_str = format!("{default_ep:?}");
    assert!(debug_str.contains("[REDACTED]"));
    assert!(!debug_str.contains("AIza-secret-gemini-key"));

    let versioned = validate_api_base_url("https://gemini-proxy.example.com/v1/").unwrap();
    assert_eq!(
        build_gemini_models_url(&versioned).as_str(),
        "https://gemini-proxy.example.com/v1/models"
    );

    let ssrf = resolve_gemini_api_endpoint(
        Some("AIza-key"),
        &[(
            "GOOGLE_GEMINI_BASE_URL".into(),
            "http://169.254.169.254/v1beta".into(),
        )],
    );
    assert_eq!(ssrf, Some(Err(ApiEndpointError::InvalidBaseUrl)));
}

#[tokio::test]
async fn probes_gemini_v1beta_models_with_pagination_filtering_and_header_auth() {
    let (base_url, server) = spawn_routed_mock_server(|req| async move {
        let ua_ok = req
            .header("user-agent")
            .is_some_and(|ua| ua.starts_with("Pamu/"));
        if !ua_ok {
            return MockHttpResponse::json("403 Forbidden", "{}");
        }
        if req.target.contains("AIza-live-fixture-key")
            || req.header("x-goog-api-key") != Some("AIza-live-fixture-key")
        {
            return MockHttpResponse::json("401 Unauthorized", "{}");
        }
        match req.target.as_str() {
            "/v1beta/models" => MockHttpResponse::json(
                "200 OK",
                r#"{"models":[
                    {"name":"models/gemini-2.5-pro","displayName":"Gemini 2.5 Pro","description":"Flagship model","inputTokenLimit":1048576,"supportedGenerationMethods":["generateContent","countTokens"],"thinking":true},
                    {"name":"models/text-embedding-004","displayName":"Text Embedding 004","supportedGenerationMethods":["embedContent"]},
                    {"name":"models/imagen-3.0-generate-002","displayName":"Imagen 3","supportedGenerationMethods":["predict"]}
                ],"nextPageToken":"page-2-tok"}"#,
            ),
            "/v1beta/models?pageToken=page-2-tok" => MockHttpResponse::json(
                "200 OK",
                r#"{"models":[
                    {"name":"models/gemini-2.5-flash","displayName":"Gemini 2.5 Flash","inputTokenLimit":1048576,"supportedGenerationMethods":["generateContent"],"thinking":false},
                    {"name":"models/gemini-2.5-flash-image","displayName":"Gemini Flash Image Gen","supportedGenerationMethods":["generateContent"]}
                ]}"#,
            ),
            _ => MockHttpResponse::json("404 Not Found", "{}"),
        }
    })
    .await;

    let ep = resolve_gemini_api_endpoint(
        Some("AIza-live-fixture-key"),
        &[("GOOGLE_GEMINI_BASE_URL".into(), base_url)],
    )
    .unwrap()
    .unwrap();
    let models = probe_gemini_api_models(&ep, &[]).await.unwrap();
    let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(ids, vec!["gemini-2.5-pro", "gemini-2.5-flash"]);
    assert_eq!(models[0].display_name, "Gemini 2.5 Pro");
    assert_eq!(models[0].context_window, Some(1_048_576));
    assert_eq!(models[0].effort_levels, vec!["low", "medium", "high"]);
    assert_eq!(models[0].default_effort.as_deref(), Some("medium"));
    assert_eq!(models[1].context_window, Some(1_048_576));
    assert!(models[1].effort_levels.is_empty());
    server.abort();
}

#[test]
fn ollama_api_url_only_targets_loopback_hosts() {
    let loopback = validate_api_base_url("http://127.0.0.1:11434/v1").unwrap();
    assert_eq!(
        super::ollama::build_ollama_api_url(&loopback, "/api/tags")
            .unwrap()
            .as_str(),
        "http://127.0.0.1:11434/api/tags"
    );
    let localhost = validate_api_base_url("http://localhost:11434/ollama/v1/").unwrap();
    assert_eq!(
        super::ollama::build_ollama_api_url(&localhost, "/api/show")
            .unwrap()
            .as_str(),
        "http://localhost:11434/ollama/api/show"
    );
    let lan = validate_api_base_url("http://192.168.1.10:11434/v1").unwrap();
    assert!(super::ollama::build_ollama_api_url(&lan, "/api/tags").is_none());
    let remote = validate_api_base_url("https://api.openai.com/v1").unwrap();
    assert!(super::ollama::build_ollama_api_url(&remote, "/api/tags").is_none());
}

#[tokio::test]
async fn gemini_pagination_caps_at_10_pages_and_blocks_redirects_and_oversized_bodies() {
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_ref = Arc::clone(&hits);
    let (paged_url, paged_server) = spawn_routed_mock_server(move |_req| {
        let hits_ref = Arc::clone(&hits_ref);
        async move {
            let n = hits_ref.fetch_add(1, Ordering::SeqCst) + 1;
            MockHttpResponse::json(
                "200 OK",
                format!(
                    r#"{{"models":[{{"name":"models/gemini-p-{n}","supportedGenerationMethods":["generateContent"]}}],"nextPageToken":"tok-{n}"}}"#
                ),
            )
        }
    })
    .await;
    let paged_ep = resolve_gemini_api_endpoint(
        Some("AIza-paged"),
        &[("GOOGLE_GEMINI_BASE_URL".into(), paged_url)],
    )
    .unwrap()
    .unwrap();
    let models = probe_gemini_api_models(&paged_ep, &[]).await.unwrap();
    assert_eq!(models.len(), 10);
    assert_eq!(hits.load(Ordering::SeqCst), 10);
    paged_server.abort();

    let (redir_url, redir_server) = spawn_routed_mock_server(|_| async move {
        MockHttpResponse {
            status_line: "302 Found",
            content_type: "text/plain",
            extra_headers: vec![("Location", "http://169.254.169.254/latest".into())],
            body: Vec::new(),
        }
    })
    .await;
    let redir_ep = resolve_gemini_api_endpoint(
        Some("AIza-redir"),
        &[("GOOGLE_GEMINI_BASE_URL".into(), redir_url)],
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        probe_gemini_api_models(&redir_ep, &[]).await.unwrap_err(),
        ApiEndpointError::HttpStatus(302)
    );
    redir_server.abort();
}

#[tokio::test]
async fn dry_run_connection_probe_measures_ttfb_and_distinguishes_404_405_from_401_403() {
    use pamu_provider_api::ProviderConnectionTestStatus;

    // 1. Connected with controlled header delay -> measures real TTFB latency_ms & model_count.
    let (ok_url, ok_server) = spawn_routed_mock_server(|req| async move {
        if req.target == "/v1/models" {
            tokio::time::sleep(std::time::Duration::from_millis(45)).await;
            MockHttpResponse::json(
                "200 OK",
                r#"{"data":[{"id":"gpt-5"},{"id":"gpt-5-mini"},{"id":"text-embedding-3-large"}]}"#,
            )
        } else {
            MockHttpResponse::json("404 Not Found", "{}")
        }
    })
    .await;
    let ok_ep = resolve_codex_api_endpoint(&[
        ("OPENAI_API_KEY".into(), "dry-run-ok-secret".into()),
        ("OPENAI_BASE_URL".into(), ok_url),
    ])
    .unwrap()
    .unwrap();
    let ok_res = probe_api_endpoint_connection(&ok_ep, &[]).await;
    assert_eq!(ok_res.status, ProviderConnectionTestStatus::Connected);
    assert_eq!(ok_res.http_status, Some(200));
    assert_eq!(ok_res.model_count, Some(2));
    assert!(
        ok_res.latency_ms.is_some_and(|ms| ms >= 30),
        "expected measured TTFB >= 30ms, got {:?}",
        ok_res.latency_ms
    );
    ok_server.abort();

    // 2. Relay disabling `/models` (404 and 405) -> ModelsEndpointUnsupported with TTFB, distinct from 401/403.
    for (status_line, expected_code) in [("404 Not Found", 404u16), ("405 Method Not Allowed", 405)]
    {
        let (nf_url, nf_server) = spawn_routed_mock_server(move |_| async move {
            MockHttpResponse::json(status_line, r#"{"error":"models listing disabled"}"#)
        })
        .await;
        let nf_ep = resolve_claude_api_endpoint(&[
            ("ANTHROPIC_API_KEY".into(), "relay-valid-key".into()),
            ("ANTHROPIC_BASE_URL".into(), nf_url),
        ])
        .unwrap()
        .unwrap();
        let nf_res = probe_api_endpoint_connection(&nf_ep, &[]).await;
        assert_eq!(
            nf_res.status,
            ProviderConnectionTestStatus::ModelsEndpointUnsupported
        );
        assert_eq!(nf_res.http_status, Some(expected_code));
        assert!(nf_res.latency_ms.is_some());
        assert_eq!(nf_res.model_count, None);
        nf_server.abort();
    }

    // 3. Auth failure (401 & 403), including after primary compat path 404s -> Unauthorized.
    let (unauth_url, unauth_server) = spawn_routed_mock_server(|req| async move {
        if req.target.starts_with("/anthropic/") {
            MockHttpResponse::json("404 Not Found", "{}")
        } else {
            MockHttpResponse::json("403 Forbidden", r#"{"error":"forbidden"}"#)
        }
    })
    .await;
    let unauth_ep = resolve_claude_api_endpoint(&[
        ("ANTHROPIC_API_KEY".into(), "bad-key-fixture".into()),
        (
            "ANTHROPIC_BASE_URL".into(),
            format!("{unauth_url}/anthropic"),
        ),
    ])
    .unwrap()
    .unwrap();
    let unauth_res = probe_api_endpoint_connection(&unauth_ep, &[]).await;
    assert_eq!(
        unauth_res.status,
        ProviderConnectionTestStatus::Unauthorized
    );
    assert_eq!(unauth_res.http_status, Some(403));
    assert!(unauth_res.latency_ms.is_some());
    unauth_server.abort();
}

#[tokio::test]
async fn dry_run_connection_probe_classifies_http_html_timeout_and_unreachable() {
    use pamu_provider_api::ProviderConnectionTestStatus;

    // 1. 502 server error -> HttpError; HTML 200 -> UnexpectedResponse.
    let (err_url, err_server) = spawn_routed_mock_server(|req| async move {
        if req.target == "/v1/models" {
            MockHttpResponse::json("502 Bad Gateway", "{}")
        } else {
            MockHttpResponse::json("404 Not Found", "{}")
        }
    })
    .await;
    let err_ep = resolve_codex_api_endpoint(&[
        ("OPENAI_API_KEY".into(), "test-key".into()),
        ("OPENAI_BASE_URL".into(), err_url),
    ])
    .unwrap()
    .unwrap();
    let err_res = probe_api_endpoint_connection(&err_ep, &[]).await;
    assert_eq!(err_res.status, ProviderConnectionTestStatus::HttpError);
    assert_eq!(err_res.http_status, Some(502));
    err_server.abort();

    let (html_url, html_server) = spawn_routed_mock_server(|_| async move {
        MockHttpResponse {
            status_line: "200 OK",
            content_type: "text/html",
            extra_headers: Vec::new(),
            body: b"<html>not json</html>".to_vec(),
        }
    })
    .await;
    let html_ep = resolve_codex_api_endpoint(&[
        ("OPENAI_API_KEY".into(), "test-key".into()),
        ("OPENAI_BASE_URL".into(), html_url),
    ])
    .unwrap()
    .unwrap();
    let html_res = probe_api_endpoint_connection(&html_ep, &[]).await;
    assert_eq!(
        html_res.status,
        ProviderConnectionTestStatus::UnexpectedResponse
    );
    assert_eq!(html_res.http_status, Some(200));
    html_server.abort();

    // 2. Timeout & Unreachable.
    let (slow_url, slow_server) = spawn_routed_mock_server(|_| async move {
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        MockHttpResponse::json("200 OK", r#"{"data":[]}"#)
    })
    .await;
    let slow_ep = resolve_codex_api_endpoint(&[
        ("OPENAI_API_KEY".into(), "test-key".into()),
        ("OPENAI_BASE_URL".into(), slow_url),
    ])
    .unwrap()
    .unwrap();
    let timeout_res = super::probe::probe_api_endpoint_connection_within(
        &slow_ep,
        &[],
        std::time::Duration::from_millis(50),
    )
    .await;
    assert_eq!(timeout_res.status, ProviderConnectionTestStatus::Timeout);
    assert_eq!(timeout_res.latency_ms, None);
    slow_server.abort();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let closed_port = listener.local_addr().unwrap().port();
    drop(listener);
    let dead_ep = resolve_codex_api_endpoint(&[
        ("OPENAI_API_KEY".into(), "test-key".into()),
        (
            "OPENAI_BASE_URL".into(),
            format!("http://127.0.0.1:{closed_port}"),
        ),
    ])
    .unwrap()
    .unwrap();
    let dead_res = probe_api_endpoint_connection(&dead_ep, &[]).await;
    assert_eq!(dead_res.status, ProviderConnectionTestStatus::Unreachable);
    assert_eq!(dead_res.latency_ms, None);
}

#[tokio::test]
async fn dry_run_gemini_connection_probe_distinguishes_200_404_405_and_401() {
    use pamu_provider_api::ProviderConnectionTestStatus;

    let (ok_url, ok_server) = spawn_routed_mock_server(|req| async move {
        if req.header("x-goog-api-key") == Some("AIza-good-dry-run") {
            MockHttpResponse::json(
                "200 OK",
                r#"{"models":[{"name":"models/gemini-2.5-pro","supportedGenerationMethods":["generateContent"]}]}"#,
            )
        } else {
            MockHttpResponse::json("401 Unauthorized", "{}")
        }
    })
    .await;
    let ok_ep = resolve_gemini_api_endpoint(
        Some("AIza-good-dry-run"),
        &[("GOOGLE_GEMINI_BASE_URL".into(), ok_url.clone())],
    )
    .unwrap()
    .unwrap();
    let ok_res = probe_gemini_api_connection(&ok_ep, &[]).await;
    assert_eq!(ok_res.status, ProviderConnectionTestStatus::Connected);
    assert_eq!(ok_res.http_status, Some(200));
    assert_eq!(ok_res.model_count, Some(1));
    assert!(ok_res.latency_ms.is_some());

    let bad_ep = resolve_gemini_api_endpoint(
        Some("AIza-wrong-key"),
        &[("GOOGLE_GEMINI_BASE_URL".into(), ok_url)],
    )
    .unwrap()
    .unwrap();
    let bad_res = probe_gemini_api_connection(&bad_ep, &[]).await;
    assert_eq!(bad_res.status, ProviderConnectionTestStatus::Unauthorized);
    assert_eq!(bad_res.http_status, Some(401));
    ok_server.abort();

    let (nf_url, nf_server) = spawn_routed_mock_server(|_| async move {
        MockHttpResponse::json("405 Method Not Allowed", "{}")
    })
    .await;
    let nf_ep = resolve_gemini_api_endpoint(
        Some("AIza-good-dry-run"),
        &[("GOOGLE_GEMINI_BASE_URL".into(), nf_url)],
    )
    .unwrap()
    .unwrap();
    let nf_res = probe_gemini_api_connection(&nf_ep, &[]).await;
    assert_eq!(
        nf_res.status,
        ProviderConnectionTestStatus::ModelsEndpointUnsupported
    );
    assert_eq!(nf_res.http_status, Some(405));
    assert!(nf_res.latency_ms.is_some());
    nf_server.abort();
}

#[tokio::test]
async fn models_unsupported_404_405_marks_auth_unknown_and_falls_back_to_custom_models() {
    use pamu_provider_api::{CustomModelConfig, ProviderError};

    let custom_models = vec![CustomModelConfig {
        id: "relay-claude-opus".into(),
        display_name: Some("Relay Opus".into()),
        supports_vision: true,
        effort_levels: vec!["low".into(), "high".into()],
        default_effort: Some("high".into()),
        ..Default::default()
    }];

    for (status_line, code_str) in [("404 Not Found", "404"), ("405 Method Not Allowed", "405")] {
        let (url, server) = spawn_routed_mock_server(move |_| async move {
            MockHttpResponse::json(status_line, r#"{"error":"models endpoint disabled"}"#)
        })
        .await;
        let ep = resolve_claude_api_endpoint(&[
            ("ANTHROPIC_API_KEY".into(), "relay-valid-key".into()),
            ("ANTHROPIC_BASE_URL".into(), url),
        ])
        .unwrap()
        .unwrap();

        let auth = probe_api_endpoint_auth(&ep, &[]).await;
        assert_eq!(
            auth,
            ProviderAuthStatus::Unknown {
                detail: Some(format!(
                    "API endpoint returned HTTP {code_str}; /models is unavailable"
                )),
            }
        );

        let fallback = probe_api_endpoint_models_with_custom(&ep, &[], &custom_models)
            .await
            .expect("custom models must remain selectable when relay returns 404/405");
        assert_eq!(fallback.len(), 1);
        assert_eq!(fallback[0].id, "relay-claude-opus");
        assert_eq!(fallback[0].display_name, "Relay Opus");
        assert!(fallback[0].supports_vision);
        assert_eq!(fallback[0].effort_levels, vec!["low", "high"]);
        assert_eq!(fallback[0].default_effort.as_deref(), Some("high"));

        let empty_err = probe_api_endpoint_models_with_custom(&ep, &[], &[])
            .await
            .expect_err("404/405 without custom models must still surface unsupported error");
        assert!(
            matches!(empty_err, ProviderError::Protocol(ref msg) if msg.contains(code_str)),
            "expected Protocol error mentioning HTTP {code_str}, got: {empty_err:?}"
        );

        server.abort();
    }

    let (unauth_url, unauth_server) = spawn_routed_mock_server(|_| async move {
        MockHttpResponse::json("401 Unauthorized", r#"{"error":"invalid key"}"#)
    })
    .await;
    let unauth_ep = resolve_claude_api_endpoint(&[
        ("ANTHROPIC_API_KEY".into(), "bad-key".into()),
        ("ANTHROPIC_BASE_URL".into(), unauth_url),
    ])
    .unwrap()
    .unwrap();
    assert!(matches!(
        probe_api_endpoint_auth(&unauth_ep, &[]).await,
        ProviderAuthStatus::Unauthenticated { detail: Some(_) }
    ));
    let auth_err = probe_api_endpoint_models_with_custom(&unauth_ep, &[], &custom_models)
        .await
        .expect_err("401 must fail even when custom models are configured");
    assert!(matches!(auth_err, ProviderError::AuthFailed(_)));
    unauth_server.abort();
}

#[tokio::test]
async fn resolves_and_probes_loopback_ollama_keyless_without_auth_header_while_requiring_keys_elsewhere()
 {
    use pamu_provider_api::ProviderConnectionTestStatus;

    for loopback_ollama in [
        "http://127.0.0.1:11434/v1",
        "http://localhost:11434/v1",
        "http://[::1]:11434/v1",
        "http://127.0.0.1:11434",
        "http://localhost:8080/ollama/v1",
    ] {
        let parsed = validate_api_base_url(loopback_ollama).unwrap();
        assert!(
            super::is_loopback_ollama_endpoint(&parsed),
            "expected loopback Ollama endpoint: {loopback_ollama}"
        );

        let codex_ep =
            resolve_codex_api_endpoint(&[("OPENAI_BASE_URL".into(), loopback_ollama.into())])
                .unwrap()
                .expect("loopback Ollama must resolve without OPENAI_API_KEY");
        assert!(codex_ep.api_key.is_empty());
        assert_eq!(codex_ep.auth_label, "Ollama (Local)");

        let multi_eps = resolve_multi_provider_api_endpoints(
            &[("OPENAI_BASE_URL".into(), loopback_ollama.into())],
            false,
        )
        .expect("multi-provider loopback Ollama must resolve without OPENAI_API_KEY");
        assert_eq!(multi_eps.len(), 1);
        assert!(multi_eps[0].api_key.is_empty());
        assert_eq!(multi_eps[0].auth_label, "Ollama (Local)");
    }

    // Non-Ollama loopback endpoints (e.g. llama.cpp / LM Studio on :8080) also permit keyless access
    // with a generic local label while remaining distinct from `is_loopback_ollama_endpoint`.
    let generic_loopback = validate_api_base_url("http://127.0.0.1:8080/v1").unwrap();
    assert!(!super::is_loopback_ollama_endpoint(&generic_loopback));
    let generic_ep = resolve_codex_api_endpoint(&[(
        "OPENAI_BASE_URL".into(),
        "http://127.0.0.1:8080/v1".into(),
    )])
    .unwrap()
    .expect("generic loopback inference server must resolve keyless");
    assert!(generic_ep.api_key.is_empty());
    assert_eq!(generic_ep.auth_label, "Local API Endpoint");

    let claude_local = resolve_claude_api_endpoint(&[(
        "ANTHROPIC_BASE_URL".into(),
        "http://localhost:11434".into(),
    )])
    .unwrap()
    .unwrap();
    assert!(claude_local.api_key.is_empty());
    assert_eq!(claude_local.auth_label, "Ollama (Local)");

    for requires_key in [
        "http://192.168.1.10:11434/v1",
        "https://ollama.example.com:11434/v1",
        "https://api.openai.com/v1",
    ] {
        let parsed = validate_api_base_url(requires_key).unwrap();
        assert!(
            !super::is_loopback_ollama_endpoint(&parsed),
            "non-loopback endpoint must not allow keyless access: {requires_key}"
        );
        assert_eq!(
            resolve_codex_api_endpoint(&[("OPENAI_BASE_URL".into(), requires_key.into())]),
            Some(Err(ApiEndpointError::MissingApiKey))
        );
        assert_eq!(
            resolve_multi_provider_api_endpoints(
                &[("OPENAI_BASE_URL".into(), requires_key.into())],
                false,
            ),
            Err(ApiEndpointError::MissingApiKey)
        );
    }

    // Live loopback Ollama probe with empty API key must omit Authorization header completely.
    let saw_auth_header = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let saw_auth_ref = Arc::clone(&saw_auth_header);
    let (base_url, server) = spawn_routed_mock_server(move |req| {
        let saw_auth_ref = Arc::clone(&saw_auth_ref);
        async move {
            if req.header("authorization").is_some() {
                saw_auth_ref.store(true, Ordering::SeqCst);
            }
            match req.target.as_str() {
                "/ollama/v1/models" => MockHttpResponse::json(
                    "200 OK",
                    r#"{"object":"list","data":[{"id":"qwen3:8b"}]}"#,
                ),
                "/ollama/api/tags" => {
                    MockHttpResponse::json("200 OK", r#"{"models":[{"name":"qwen3:8b"}]}"#)
                }
                _ => MockHttpResponse::json("404 Not Found", "{}"),
            }
        }
    })
    .await;

    let ep =
        resolve_codex_api_endpoint(&[("OPENAI_BASE_URL".into(), format!("{base_url}/ollama/v1"))])
            .unwrap()
            .unwrap();
    let conn = probe_api_endpoint_connection(&ep, &[]).await;
    assert_eq!(conn.status, ProviderConnectionTestStatus::Connected);
    assert_eq!(conn.model_count, Some(1));
    let auth = probe_api_endpoint_auth(&ep, &[]).await;
    assert_eq!(
        auth,
        ProviderAuthStatus::NotRequired {
            label: Some("Ollama (Local)".into()),
        }
    );
    let models = probe_api_endpoint_models(&ep, &[]).await.unwrap();
    assert_eq!(models.len(), 1);
    assert_eq!(models[0].id, "qwen3:8b");
    assert!(
        !saw_auth_header.load(Ordering::SeqCst),
        "keyless loopback Ollama probes must not send an Authorization header"
    );
    server.abort();
}

#[tokio::test]
async fn prefixes_composite_openrouter_model_ids_without_misrouting() {
    let (or_url, _) = spawn_mock_http_server(
        "200 OK",
        "application/json",
        r#"{"data":[
            {"id":"anthropic/claude-3.7-sonnet"},
            {"id":"openrouter/openai/gpt-4o"},
            {"id":"deepseek-r1"}
        ]}"#,
    )
    .await;
    let endpoints = resolve_multi_provider_api_endpoints(
        &[
            ("OPENROUTER_API_KEY".into(), "sk-or-test".into()),
            ("OPENROUTER_BASE_URL".into(), format!("{or_url}/api/v1")),
        ],
        true,
    )
    .unwrap();
    let models = probe_api_endpoint_models(&endpoints[0], &[]).await.unwrap();
    let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(
        ids,
        vec![
            "openrouter/anthropic/claude-3.7-sonnet",
            "openrouter/openai/gpt-4o",
            "openrouter/deepseek-r1",
        ]
    );
}

#[tokio::test]
async fn probes_multiple_endpoints_concurrently_for_auth_and_models() {
    let (ant_url, ant_server) = spawn_routed_mock_server(|req| async move {
        if req.target == "/v1/models" {
            MockHttpResponse::json("200 OK", r#"{"data":[{"id":"claude-sonnet-4-5"}]}"#)
        } else {
            MockHttpResponse::json("404 Not Found", "{}")
        }
    })
    .await;
    let (or_url, or_server) = spawn_routed_mock_server(|req| async move {
        if req.target == "/api/v1/models" {
            MockHttpResponse::json(
                "200 OK",
                r#"{"data":[{"id":"anthropic/claude-3.7-sonnet"}]}"#,
            )
        } else {
            MockHttpResponse::json("404 Not Found", "{}")
        }
    })
    .await;
    let env = vec![
        ("ANTHROPIC_API_KEY".into(), "sk-ant".into()),
        ("ANTHROPIC_BASE_URL".into(), ant_url),
        ("OPENROUTER_API_KEY".into(), "sk-or".into()),
        ("OPENROUTER_BASE_URL".into(), format!("{or_url}/api/v1")),
    ];
    let endpoints = resolve_multi_provider_api_endpoints(&env, true).unwrap();
    assert_eq!(endpoints.len(), 2);

    let results = probe_api_endpoints_models(&endpoints, &[]).await;
    assert_eq!(results.len(), 2);
    assert_eq!(
        results[0].as_ref().unwrap()[0].id,
        "anthropic/claude-sonnet-4-5"
    );
    assert_eq!(
        results[1].as_ref().unwrap()[0].id,
        "openrouter/anthropic/claude-3.7-sonnet"
    );
    ant_server.abort();
    or_server.abort();

    let (ant_url2, ant_server2) = spawn_routed_mock_server(|req| async move {
        if req.target == "/v1/models" {
            MockHttpResponse::json("200 OK", r#"{"data":[{"id":"claude-sonnet-4-5"}]}"#)
        } else {
            MockHttpResponse::json("404 Not Found", "{}")
        }
    })
    .await;
    let (or_url2, or_server2) = spawn_routed_mock_server(|_| async move {
        MockHttpResponse::json("404 Not Found", "not found")
    })
    .await;
    let env2 = vec![
        ("ANTHROPIC_API_KEY".into(), "sk-ant".into()),
        ("ANTHROPIC_BASE_URL".into(), ant_url2),
        ("OPENROUTER_API_KEY".into(), "sk-or".into()),
        ("OPENROUTER_BASE_URL".into(), format!("{or_url2}/api/v1")),
    ];
    let endpoints2 = resolve_multi_provider_api_endpoints(&env2, true).unwrap();
    let auth = probe_api_endpoints_auth(&endpoints2, &[]).await;
    assert!(matches!(auth, ProviderAuthStatus::Authenticated { .. }));
    ant_server2.abort();
    or_server2.abort();
}
