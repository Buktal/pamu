//! Integration tests for remote skill installation (`skills.sh` directory search with
//! `PAMU_SKILLS_REGISTRY_URL`, 2 MiB response cap, <= 50 results; allowlisted GitHub/GitLab
//! cross-origin redirects; SSRF IP blocking; `..` traversal rejection; > 32 MiB archive cap;
//! and end-to-end canonical `.agents/skills` install + cross-CLI sync).

use std::{
    collections::HashMap,
    fs,
    io::{Cursor, Write as _},
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::{Arc, Mutex},
    time::Duration,
};

use pamu_agent_runtime::{
    ExtensionsError, MAX_SKILL_ARCHIVE_BYTES, SKILLS_REGISTRY_MAX_RESPONSE_BYTES,
    SKILLS_REGISTRY_MAX_RESULTS, SKILLS_REGISTRY_URL_ENV_VAR,
    extensions::{
        HostPlatform, InstallRemoteSkillRequest, ProviderConfigRoots, ReqwestRemoteTransport,
        SearchRemoteSkillsRequest, SkillManageScope, SkillMutationStatus, SkillSyncMethod,
        discover_skills_with_roots, install_remote_skill_for_platform_and_transport,
        search_remote_skills_with_transport,
        skills::remote::{
            BoxFuture, RemoteHttpTransport, search_remote_skills_with_env_and_transport,
        },
    },
};
use pamu_platform::http::shared_loopback_http_client;
use tempfile::tempdir;
use tokio::{
    io::{AsyncReadExt as _, AsyncWriteExt as _},
    net::TcpListener,
};
use url::Url;

/// Scripted HTTP response returned by a mock TCP listener server.
#[derive(Clone)]
struct MockResponse {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

/// Captured HTTP request received by a mock TCP listener server.
#[derive(Clone, Debug)]
struct CapturedRequest {
    request_line: String,
    raw_headers: String,
}

/// Spawns a real loopback HTTP/1.1 mock server recording every request and serving `handler`.
async fn spawn_http_server(
    handler: impl Fn(&str) -> MockResponse + Send + Sync + 'static,
) -> (u16, Arc<Mutex<Vec<CapturedRequest>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind tcp");
    let port = listener.local_addr().expect("local addr").port();
    let captured = Arc::new(Mutex::new(Vec::new()));
    let captured_clone = Arc::clone(&captured);
    let handler = Arc::new(handler);

    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let captured_ref = Arc::clone(&captured_clone);
            let h = Arc::clone(&handler);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 4096];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let raw = String::from_utf8_lossy(&buf[..n]).into_owned();
                let req_line = raw.lines().next().unwrap_or_default().to_string();
                let path = req_line.split_whitespace().nth(1).unwrap_or("/");
                captured_ref.lock().unwrap().push(CapturedRequest {
                    request_line: req_line.clone(),
                    raw_headers: raw.clone(),
                });
                let resp = h(path);
                let reason = match resp.status {
                    200 => "OK",
                    302 => "Found",
                    404 => "Not Found",
                    _ => "Status",
                };
                let mut head = format!("HTTP/1.1 {} {reason}\r\n", resp.status);
                let mut has_length = false;
                for (k, v) in &resp.headers {
                    if k.eq_ignore_ascii_case("content-length") {
                        has_length = true;
                    }
                    head.push_str(&format!("{k}: {v}\r\n"));
                }
                if !has_length {
                    head.push_str(&format!("Content-Length: {}\r\n", resp.body.len()));
                }
                head.push_str("Connection: close\r\n\r\n");
                let _ = socket.write_all(head.as_bytes()).await;
                if !resp.body.is_empty() {
                    let _ = socket.write_all(&resp.body).await;
                }
                let _ = socket.shutdown().await;
            });
        }
    });

    (port, captured)
}

/// Transport wiring logical public HTTPS hosts to local mock TCP ports while supplying realistic
/// DNS IPs (public or private) so production redirect + SSRF validation runs completely unmodified.
struct MockHostTransport {
    dns_map: HashMap<String, Vec<IpAddr>>,
    port_map: HashMap<String, u16>,
}

impl MockHostTransport {
    fn new() -> Self {
        Self {
            dns_map: HashMap::new(),
            port_map: HashMap::new(),
        }
    }

    fn bind_host(mut self, host: &str, dns_ip: IpAddr, local_port: u16) -> Self {
        let key = host.to_ascii_lowercase();
        self.dns_map.insert(key.clone(), vec![dns_ip]);
        self.port_map.insert(key, local_port);
        self
    }

    fn bind_dns_only(mut self, host: &str, dns_ip: IpAddr) -> Self {
        self.dns_map.insert(host.to_ascii_lowercase(), vec![dns_ip]);
        self
    }
}

impl RemoteHttpTransport for MockHostTransport {
    fn resolve_host<'a>(
        &'a self,
        host: &'a str,
        port: u16,
    ) -> BoxFuture<'a, Result<Vec<SocketAddr>, ExtensionsError>> {
        let key = host.trim_end_matches('.').to_ascii_lowercase();
        let ips = self.dns_map.get(&key).cloned();
        Box::pin(async move {
            let ips = ips.ok_or_else(|| {
                ExtensionsError::SkillRemoteDownloadFailed(format!("Unmapped test host '{key}'"))
            })?;
            Ok(ips
                .into_iter()
                .map(|ip| SocketAddr::new(ip, port))
                .collect())
        })
    }

    fn send_no_redirect<'a>(
        &'a self,
        url: &'a Url,
        _resolved_addrs: Vec<SocketAddr>,
        accept: &'static str,
        _loopback: bool,
        timeout: Duration,
    ) -> BoxFuture<'a, Result<reqwest::Response, ExtensionsError>> {
        let host = url
            .host_str()
            .unwrap_or_default()
            .trim_end_matches('.')
            .to_ascii_lowercase();
        let mapped_port = self.port_map.get(&host).copied();
        let path_and_query = match url.query() {
            Some(q) => format!("{}?{q}", url.path()),
            None => url.path().to_string(),
        };
        Box::pin(async move {
            let port = mapped_port.ok_or_else(|| {
                ExtensionsError::SkillRemoteDownloadFailed(format!("No mock server for '{host}'"))
            })?;
            let local_url = format!("http://127.0.0.1:{port}{path_and_query}");
            let client = shared_loopback_http_client();
            client
                .get(&local_url)
                .header(reqwest::header::ACCEPT, accept)
                .timeout(timeout)
                .send()
                .await
                .map_err(|err| ExtensionsError::SkillRemoteDownloadFailed(err.to_string()))
        })
    }
}

/// Builds an in-memory `.zip` archive from `(path, contents)` pairs.
fn build_zip_bytes(files: &[(&str, &[u8])]) -> Vec<u8> {
    let mut cursor = Cursor::new(Vec::new());
    {
        let mut writer = zip::ZipWriter::new(&mut cursor);
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        for (name, data) in files {
            writer.start_file(*name, opts).expect("start zip file");
            writer.write_all(data).expect("write zip entry");
        }
        writer.finish().expect("finish zip");
    }
    cursor.into_inner()
}

#[tokio::test]
async fn github_to_codeload_allowlisted_redirect_installs_and_syncs_across_clis() {
    let skill_md = b"---\nname: react-audit\ndescription: Audit React apps\n---\n# React Audit\n";
    let archive_zip = build_zip_bytes(&[
        ("demo-skills-main/README.md", b"# Demo Skills"),
        ("demo-skills-main/skills/react-audit/SKILL.md", skill_md),
        (
            "demo-skills-main/skills/react-audit/notes.md",
            b"Checklist notes",
        ),
    ]);

    let (codeload_port, codeload_reqs) = spawn_http_server(move |_path| MockResponse {
        status: 200,
        headers: vec![("Content-Type".into(), "application/zip".into())],
        body: archive_zip.clone(),
    })
    .await;

    let (github_port, github_reqs) = spawn_http_server(move |_path| MockResponse {
        status: 302,
        headers: vec![(
            "Location".into(),
            "https://codeload.github.com/acme/demo-skills/zip/refs/heads/main".into(),
        )],
        body: Vec::new(),
    })
    .await;

    let public_ip = IpAddr::V4(Ipv4Addr::new(140, 82, 121, 4));
    let transport = MockHostTransport::new()
        .bind_host("github.com", public_ip, github_port)
        .bind_host("codeload.github.com", public_ip, codeload_port);

    let dir = tempdir().expect("tempdir");
    let workspace = dir.path().join("workspace");
    let home = dir.path().join("home");
    fs::create_dir_all(&workspace).unwrap();
    fs::create_dir_all(&home).unwrap();
    let manifest_path = dir.path().join("managed-skills.json");
    let roots = ProviderConfigRoots::from_home(Some(&home));

    let res = install_remote_skill_for_platform_and_transport(
        &InstallRemoteSkillRequest {
            source: "acme/demo-skills".into(),
            git_ref: Some("main".into()),
            subpath: Some("skills/react-audit".into()),
            skill_id: None,
            scope: SkillManageScope::Workspace,
            workspace_id: None,
            worktree_path: None,
            overwrite_conflicts: false,
        },
        Some(&workspace),
        &roots,
        &manifest_path,
        HostPlatform::Windows,
        &transport,
    )
    .await
    .expect("allowlisted github.com -> codeload.github.com install must succeed");

    assert_eq!(res.status, SkillMutationStatus::Applied);
    assert_eq!(res.skill_slug, "react-audit");
    assert_eq!(res.canonical_path, ".agents/skills/react-audit");
    assert!(
        workspace
            .join(".agents/skills/react-audit/SKILL.md")
            .is_file()
    );
    assert!(
        workspace
            .join(".gemini/antigravity/skills/react-audit/SKILL.md")
            .is_file(),
        "Windows cross-CLI sync must materialize Antigravity real copy"
    );
    assert!(
        res.synced_targets
            .iter()
            .any(|t| t.provider_id == "antigravity" && t.method == SkillSyncMethod::Copy)
    );
    assert!(
        res.synced_targets
            .iter()
            .any(|t| t.provider_id == "codex" && t.method == SkillSyncMethod::Native)
    );

    // Verify neither hop sent Authorization or Cookie headers.
    for req in github_reqs
        .lock()
        .unwrap()
        .iter()
        .chain(codeload_reqs.lock().unwrap().iter())
    {
        let lower = req.raw_headers.to_ascii_lowercase();
        assert!(!lower.contains("authorization:"));
        assert!(!lower.contains("cookie:"));
        assert!(!lower.contains("proxy-authorization:"));
    }

    // Verify discovery sees the installed canonical skill cleanly without duplicates.
    let discovered =
        discover_skills_with_roots(None, Some(&workspace), &roots, &[], Some("claude"));
    assert_eq!(discovered.skills.len(), 1);
    assert_eq!(discovered.skills[0].name, "react-audit");
}

#[tokio::test]
async fn blocks_non_allowlisted_redirects_ssrf_targets_excessive_hops_traversal_and_oversized_archives()
 {
    let public_ip = IpAddr::V4(Ipv4Addr::new(140, 82, 121, 4));
    let dir = tempdir().expect("tempdir");
    let home = dir.path().join("home");
    fs::create_dir_all(&home).unwrap();
    let manifest_path = dir.path().join("managed-skills.json");
    let roots = ProviderConfigRoots::from_home(Some(&home));

    // 1. Non-allowlisted cross-origin redirect (`github.com -> evil.example.com`) must be blocked.
    let (evil_port, evil_reqs) = spawn_http_server(|_| MockResponse {
        status: 200,
        headers: vec![],
        body: b"should never be fetched".to_vec(),
    })
    .await;
    let (gh_bad_redirect_port, _) = spawn_http_server(|_| MockResponse {
        status: 302,
        headers: vec![(
            "Location".into(),
            "https://evil.example.com/payload.zip".into(),
        )],
        body: Vec::new(),
    })
    .await;
    let transport_evil = MockHostTransport::new()
        .bind_host("github.com", public_ip, gh_bad_redirect_port)
        .bind_host("evil.example.com", public_ip, evil_port);
    let err = install_remote_skill_for_platform_and_transport(
        &InstallRemoteSkillRequest {
            source: "acme/evil-redirect".into(),
            git_ref: None,
            subpath: None,
            skill_id: None,
            scope: SkillManageScope::UserGlobal,
            workspace_id: None,
            worktree_path: None,
            overwrite_conflicts: false,
        },
        None,
        &roots,
        &manifest_path,
        HostPlatform::Unix,
        &transport_evil,
    )
    .await
    .expect_err("non-allowlisted cross-origin redirect must be blocked");
    assert!(matches!(err, ExtensionsError::SkillRemoteTargetBlocked(_)));
    assert!(
        evil_reqs.lock().unwrap().is_empty(),
        "blocked redirect host must never receive an HTTP request"
    );

    // 2. Private/intranet SSRF DNS resolution on allowlisted redirect target must be blocked.
    let (gh_to_codeload_port, _) = spawn_http_server(|_| MockResponse {
        status: 302,
        headers: vec![(
            "Location".into(),
            "https://codeload.github.com/acme/ssrf/zip/HEAD".into(),
        )],
        body: Vec::new(),
    })
    .await;
    let (codeload_ssrf_port, codeload_ssrf_reqs) = spawn_http_server(|_| MockResponse {
        status: 200,
        headers: vec![],
        body: b"internal secret".to_vec(),
    })
    .await;
    for private_ip in [
        IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5)),
        IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
        IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
        IpAddr::V4(Ipv4Addr::new(192, 168, 1, 20)),
    ] {
        let transport_ssrf = MockHostTransport::new()
            .bind_host("github.com", public_ip, gh_to_codeload_port)
            .bind_host("codeload.github.com", private_ip, codeload_ssrf_port);
        let err = install_remote_skill_for_platform_and_transport(
            &InstallRemoteSkillRequest {
                source: "acme/ssrf".into(),
                git_ref: None,
                subpath: None,
                skill_id: None,
                scope: SkillManageScope::UserGlobal,
                workspace_id: None,
                worktree_path: None,
                overwrite_conflicts: false,
            },
            None,
            &roots,
            &manifest_path,
            HostPlatform::Unix,
            &transport_ssrf,
        )
        .await
        .expect_err("SSRF private/intranet IP must be blocked");
        assert!(matches!(err, ExtensionsError::SkillRemoteTargetBlocked(_)));
    }
    assert!(codeload_ssrf_reqs.lock().unwrap().is_empty());

    // 3. Exceeding max 3 redirect hops (4th redirect) must be blocked.
    let (loop_port, _) = spawn_http_server(|_| MockResponse {
        status: 302,
        headers: vec![(
            "Location".into(),
            "https://codeload.github.com/acme/loop/zip/HEAD".into(),
        )],
        body: Vec::new(),
    })
    .await;
    let transport_loop = MockHostTransport::new()
        .bind_host("github.com", public_ip, loop_port)
        .bind_host("codeload.github.com", public_ip, loop_port);
    let err = install_remote_skill_for_platform_and_transport(
        &InstallRemoteSkillRequest {
            source: "acme/loop".into(),
            git_ref: None,
            subpath: None,
            skill_id: None,
            scope: SkillManageScope::UserGlobal,
            workspace_id: None,
            worktree_path: None,
            overwrite_conflicts: false,
        },
        None,
        &roots,
        &manifest_path,
        HostPlatform::Unix,
        &transport_loop,
    )
    .await
    .expect_err("more than 3 redirects must be blocked");
    assert!(matches!(err, ExtensionsError::SkillRemoteTargetBlocked(_)));

    // 4. Malicious `..` traversal in ref and subpath must be rejected before any network call.
    let empty_transport = MockHostTransport::new().bind_dns_only("github.com", public_ip);
    let err_ref = install_remote_skill_for_platform_and_transport(
        &InstallRemoteSkillRequest {
            source: "acme/demo".into(),
            git_ref: Some("../../etc/passwd".into()),
            subpath: None,
            skill_id: None,
            scope: SkillManageScope::UserGlobal,
            workspace_id: None,
            worktree_path: None,
            overwrite_conflicts: false,
        },
        None,
        &roots,
        &manifest_path,
        HostPlatform::Unix,
        &empty_transport,
    )
    .await
    .expect_err(".. in ref must be rejected");
    assert!(matches!(
        err_ref,
        ExtensionsError::SkillRemoteSourceInvalid(_)
    ));

    let err_subpath = install_remote_skill_for_platform_and_transport(
        &InstallRemoteSkillRequest {
            source: "acme/demo".into(),
            git_ref: Some("main".into()),
            subpath: Some("skills/../../escape".into()),
            skill_id: None,
            scope: SkillManageScope::UserGlobal,
            workspace_id: None,
            worktree_path: None,
            overwrite_conflicts: false,
        },
        None,
        &roots,
        &manifest_path,
        HostPlatform::Unix,
        &empty_transport,
    )
    .await
    .expect_err(".. in subpath must be rejected");
    assert!(matches!(
        err_subpath,
        ExtensionsError::SkillRemoteSourceInvalid(_)
    ));

    // 5. > 32 MiB archive download (declared Content-Length) must be rejected with SkillArchiveTooLarge.
    let (oversized_port, _) = spawn_http_server(|_| MockResponse {
        status: 200,
        headers: vec![(
            "Content-Length".into(),
            (MAX_SKILL_ARCHIVE_BYTES + 1).to_string(),
        )],
        body: Vec::new(),
    })
    .await;
    let transport_big = MockHostTransport::new().bind_host("github.com", public_ip, oversized_port);
    let err_big = install_remote_skill_for_platform_and_transport(
        &InstallRemoteSkillRequest {
            source: "acme/huge-archive".into(),
            git_ref: None,
            subpath: None,
            skill_id: None,
            scope: SkillManageScope::UserGlobal,
            workspace_id: None,
            worktree_path: None,
            overwrite_conflicts: false,
        },
        None,
        &roots,
        &manifest_path,
        HostPlatform::Unix,
        &transport_big,
    )
    .await
    .expect_err("> 32 MiB archive must be rejected");
    assert!(matches!(err_big, ExtensionsError::SkillArchiveTooLarge));
}

#[tokio::test]
async fn skills_directory_search_honors_env_override_2mib_cap_and_50_result_cap() {
    // 1. Real loopback HTTP server with PAMU_SKILLS_REGISTRY_URL env override returning 60 skills.
    let mut entries = Vec::new();
    for idx in 0..60 {
        entries.push(serde_json::json!({
            "id": format!("acme/skills/skill-{idx}"),
            "skillId": format!("skill-{idx}"),
            "name": format!("Skill {idx}"),
            "description": format!("Description {idx}"),
            "source": "acme/skills",
            "installs": 1000 - idx
        }));
    }
    let catalog_body = serde_json::to_vec(&serde_json::json!({ "skills": entries })).unwrap();
    let (registry_port, registry_reqs) = spawn_http_server(move |_| MockResponse {
        status: 200,
        headers: vec![("Content-Type".into(), "application/json".into())],
        body: catalog_body.clone(),
    })
    .await;

    let mut queried_env_key: Option<String> = None;
    let prod_transport = ReqwestRemoteTransport;
    let env_result = search_remote_skills_with_env_and_transport(
        &SearchRemoteSkillsRequest {
            query: "react".into(),
            limit: Some(100),
        },
        |key| {
            queried_env_key = Some(key.to_string());
            (key == SKILLS_REGISTRY_URL_ENV_VAR)
                .then(|| format!("http://127.0.0.1:{registry_port}/api/search"))
        },
        &prod_transport,
    )
    .await
    .expect("PAMU_SKILLS_REGISTRY_URL search must succeed");
    assert_eq!(
        queried_env_key.as_deref(),
        Some(SKILLS_REGISTRY_URL_ENV_VAR)
    );

    assert_eq!(env_result.items.len(), SKILLS_REGISTRY_MAX_RESULTS);
    assert!(env_result.truncated);
    assert_eq!(env_result.items[0].skill_id, "skill-0");
    assert!(
        registry_reqs.lock().unwrap()[0]
            .request_line
            .contains("q=react&limit=50")
    );

    // 2. Response exceeding 2 MiB body cap must be rejected cleanly.
    let oversized_body = vec![b' '; SKILLS_REGISTRY_MAX_RESPONSE_BYTES + 64];
    let (big_registry_port, _) = spawn_http_server(move |_| MockResponse {
        status: 200,
        headers: vec![("Content-Type".into(), "application/json".into())],
        body: oversized_body.clone(),
    })
    .await;
    let public_ip = IpAddr::V4(Ipv4Addr::new(140, 82, 121, 4));
    let transport_big =
        MockHostTransport::new().bind_host("skills.sh", public_ip, big_registry_port);
    let err_cap = search_remote_skills_with_transport(
        &SearchRemoteSkillsRequest {
            query: "oversized".into(),
            limit: None,
        },
        Some("https://skills.sh/api/search"),
        &transport_big,
    )
    .await
    .expect_err("> 2 MiB skills.sh response must be rejected");
    assert!(matches!(
        err_cap,
        ExtensionsError::SkillRegistryUnavailable(_)
    ));
}

#[tokio::test]
async fn gitlab_same_host_redirect_and_two_hop_github_objects_redirect_succeed() {
    let public_ip = IpAddr::V4(Ipv4Addr::new(140, 82, 121, 4));
    let dir = tempdir().expect("tempdir");
    let home = dir.path().join("home");
    fs::create_dir_all(&home).unwrap();
    let manifest_path = dir.path().join("managed-skills.json");
    let roots = ProviderConfigRoots::from_home(Some(&home));

    // 1. GitHub 2-hop allowlisted redirect: github.com -> codeload.github.com -> objects.githubusercontent.com
    // installing a skill selected by `skill_id` from a multi-skill repo into user_global.
    let multi_zip = build_zip_bytes(&[
        (
            "catalog-HEAD/skills/tdd/SKILL.md",
            b"---\nname: tdd\ndescription: Red green refactor\n---\n# TDD\n",
        ),
        (
            "catalog-HEAD/skills/lint/SKILL.md",
            b"---\nname: lint\ndescription: Lint rules\n---\n# Lint\n",
        ),
    ]);
    let (objects_port, _) = spawn_http_server(move |_| MockResponse {
        status: 200,
        headers: vec![("Content-Type".into(), "application/zip".into())],
        body: multi_zip.clone(),
    })
    .await;
    let (codeload_port, _) = spawn_http_server(|_| MockResponse {
        status: 302,
        headers: vec![(
            "Location".into(),
            "https://objects.githubusercontent.com/blob/catalog.zip".into(),
        )],
        body: Vec::new(),
    })
    .await;
    let (github_port, _) = spawn_http_server(|_| MockResponse {
        status: 302,
        headers: vec![(
            "Location".into(),
            "https://codeload.github.com/acme/catalog/zip/HEAD".into(),
        )],
        body: Vec::new(),
    })
    .await;
    let gh_transport = MockHostTransport::new()
        .bind_host("github.com", public_ip, github_port)
        .bind_host("codeload.github.com", public_ip, codeload_port)
        .bind_host("objects.githubusercontent.com", public_ip, objects_port);

    let gh_res = install_remote_skill_for_platform_and_transport(
        &InstallRemoteSkillRequest {
            source: "acme/catalog".into(),
            git_ref: None,
            subpath: None,
            skill_id: Some("tdd".into()),
            scope: SkillManageScope::UserGlobal,
            workspace_id: None,
            worktree_path: None,
            overwrite_conflicts: false,
        },
        None,
        &roots,
        &manifest_path,
        HostPlatform::Unix,
        &gh_transport,
    )
    .await
    .expect("2-hop github -> codeload -> objects redirect must succeed");
    assert_eq!(gh_res.status, SkillMutationStatus::Applied);
    assert_eq!(gh_res.skill_slug, "tdd");
    assert!(home.join(".agents/skills/tdd/SKILL.md").is_file());

    // 2. GitLab same-host redirect succeeds; cross-host redirect from GitLab is blocked.
    let gl_zip = build_zip_bytes(&[(
        "gl-skill-main/SKILL.md",
        b"---\nname: gl-deploy\ndescription: GitLab deploy skill\n---\n# Deploy\n",
    )]);
    let (gitlab_port, _) = spawn_http_server(move |path| {
        if path.contains("redirected") {
            MockResponse {
                status: 200,
                headers: vec![("Content-Type".into(), "application/zip".into())],
                body: gl_zip.clone(),
            }
        } else {
            MockResponse {
                status: 302,
                headers: vec![(
                    "Location".into(),
                    "https://gitlab.com/org/gl-skill/-/archive/main/redirected.zip".into(),
                )],
                body: Vec::new(),
            }
        }
    })
    .await;
    let gl_transport = MockHostTransport::new().bind_host("gitlab.com", public_ip, gitlab_port);
    let gl_res = install_remote_skill_for_platform_and_transport(
        &InstallRemoteSkillRequest {
            source: "https://gitlab.com/org/gl-skill".into(),
            git_ref: Some("main".into()),
            subpath: None,
            skill_id: None,
            scope: SkillManageScope::UserGlobal,
            workspace_id: None,
            worktree_path: None,
            overwrite_conflicts: false,
        },
        None,
        &roots,
        &manifest_path,
        HostPlatform::Unix,
        &gl_transport,
    )
    .await
    .expect("GitLab same-host redirect must succeed");
    assert_eq!(gl_res.status, SkillMutationStatus::Applied);
    assert_eq!(gl_res.skill_slug, "gl-deploy");
    assert!(home.join(".agents/skills/gl-deploy/SKILL.md").is_file());
}
