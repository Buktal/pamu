//! Integration tests for default-trusted workspace `.mcp.json` discovery, per-item disable
//! overrides shared with managed worktrees, single-entry and malformed-file fault isolation
//! preserving user-global external MCP servers, 64/65 entry caps, and dynamic provider MCP flags.

use crate::common::{ProviderCapabilitiesTestExt, run_git};
use std::{
    fs,
    sync::{Arc, Mutex},
    time::Duration,
};

use pamu_agent_runtime::{
    AgentRuntime, default_worktrees_directory,
    extensions::{
        GetWorkspaceExtensionsRequest, McpServerSource, McpServerStatus,
        SetWorkspaceExtensionOverrideRequest, WorkspaceExtensionKind,
    },
    model::CreateThread,
};
use pamu_provider_api::{
    ExternalMcpAuthConfig, ExternalMcpRemoteTransportConfig, ExternalMcpResolveError,
    ExternalMcpResolver, ExternalMcpServerConfig, ExternalMcpTransportConfig,
    HydratedExternalMcpRemoteTransport, HydratedExternalMcpTransport, PermissionMode,
    ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderCommand,
    ProviderDescription, ProviderEvent, ProviderFuture, ProviderLaunchSpec, ProviderSession,
    ProviderStatus, ResolvedExternalMcpServer, SessionContext, SessionMcpPolicy, TurnInput,
    TurnStatus,
};
use tokio::sync::mpsc;
use uuid::Uuid;

/// Spy adapter recording every `SessionMcpPolicy` received in `SessionContext`.
struct SpyTrustAdapter {
    id: &'static str,
    static_external_mcp: bool,
    probed_external_mcp: Option<bool>,
    observed_policies: Arc<Mutex<Vec<SessionMcpPolicy>>>,
}

impl SpyTrustAdapter {
    fn new(id: &'static str) -> (Arc<Self>, Arc<Mutex<Vec<SessionMcpPolicy>>>) {
        Self::with_options(id, true, None)
    }

    fn with_options(
        id: &'static str,
        static_external_mcp: bool,
        probed_external_mcp: Option<bool>,
    ) -> (Arc<Self>, Arc<Mutex<Vec<SessionMcpPolicy>>>) {
        let observed = Arc::new(Mutex::new(Vec::new()));
        let adapter = Arc::new(Self {
            id,
            static_external_mcp,
            probed_external_mcp,
            observed_policies: Arc::clone(&observed),
        });
        (adapter, observed)
    }
}

impl ProviderAdapter for SpyTrustAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: self.id,
            name: self.id,
            supports_server_url: false,
            capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                caps.text_streaming = true;
                caps.hot_switch_model = true;
                caps.hot_switch_permission = true;
                caps.external_mcp = self.static_external_mcp;
            }),
        }
    }

    fn probe(
        &self,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<ProviderStatus> {
        let probed_external_mcp = self.probed_external_mcp;
        let base_caps = self.description().capabilities;
        Box::pin(async move {
            let capabilities = probed_external_mcp.map(|ext_mcp| {
                let mut caps = base_caps;
                caps.external_mcp = ext_mcp;
                caps
            });
            ProviderStatus::Available {
                version: "1.0.0".into(),
                executable_path: None,
                auth: ProviderAuthStatus::Unknown { detail: None },
                diagnostics: None,
                capabilities,
                auth_methods: None,
            }
        })
    }

    fn connect(
        &self,
        context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        let observed = Arc::clone(&self.observed_policies);
        Box::pin(async move {
            observed.lock().unwrap().push(context.workspace_trust);
            let (cmd_tx, mut cmd_rx) = mpsc::channel(16);
            let (ev_tx, ev_rx) = mpsc::channel(32);
            tokio::spawn(async move {
                while let Some(cmd) = cmd_rx.recv().await {
                    match cmd {
                        ProviderCommand::Start { turn_id, .. } => {
                            let _ = ev_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            let _ = ev_tx
                                .send(ProviderEvent::TextDelta {
                                    turn_id,
                                    text: "ok".into(),
                                })
                                .await;
                            let _ = ev_tx
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: TurnStatus::Completed,
                                    error: None,
                                    failure: None,
                                })
                                .await;
                        }
                        ProviderCommand::Shutdown => break,
                        _ => {}
                    }
                }
            });
            Ok(ProviderSession {
                commands: cmd_tx,
                events: ev_rx,
            })
        })
    }
}

/// Minimal resolver providing one user-global external MCP server for fault-isolation checks.
struct SingleUserMcpResolver {
    config: ExternalMcpServerConfig,
    hydrated: ResolvedExternalMcpServer,
}

impl SingleUserMcpResolver {
    fn new(id: &str, name: &str, url: &str) -> Arc<Self> {
        Arc::new(Self {
            config: ExternalMcpServerConfig {
                id: id.to_string(),
                name: name.to_string(),
                enabled: true,
                transport: ExternalMcpTransportConfig::StreamableHttp(
                    ExternalMcpRemoteTransportConfig {
                        url: url.to_string(),
                        headers: Vec::new(),
                        auth: ExternalMcpAuthConfig::None,
                    },
                ),
            },
            hydrated: ResolvedExternalMcpServer {
                id: id.to_string(),
                name: name.to_string(),
                enabled: true,
                transport: HydratedExternalMcpTransport::StreamableHttp(
                    HydratedExternalMcpRemoteTransport {
                        url: url.to_string(),
                        headers: Vec::new(),
                        bearer_token: None,
                    },
                ),
                secret_values: Vec::new(),
            },
        })
    }
}

impl ExternalMcpResolver for SingleUserMcpResolver {
    fn list_configs(&self) -> Vec<ExternalMcpServerConfig> {
        vec![self.config.clone()]
    }

    fn resolve_for_connection(
        &self,
        server_id: &str,
    ) -> Result<ResolvedExternalMcpServer, ExternalMcpResolveError> {
        if server_id == self.hydrated.id {
            Ok(self.hydrated.clone())
        } else {
            Err(ExternalMcpResolveError::InvalidConfig("not found".into()))
        }
    }

    fn collect_active_secret_values(&self) -> Vec<String> {
        Vec::new()
    }
}

async fn send_and_wait(runtime: &AgentRuntime, thread_id: Uuid, prompt: &str) {
    let mut sub = runtime.subscribe(thread_id).await.unwrap();
    let turn_id = Uuid::new_v4();
    runtime
        .send_turn(
            thread_id,
            turn_id,
            TurnInput {
                prompt: prompt.into(),
                permission_mode: PermissionMode::ReadOnly,
                ..TurnInput::default()
            },
        )
        .await
        .unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if tokio::time::Instant::now() >= deadline {
            panic!("timed out waiting for turn {turn_id}");
        }
        let snap = runtime.snapshot(thread_id).await.unwrap();
        if snap
            .turns
            .iter()
            .any(|t| t.id == turn_id && t.status.is_terminal())
        {
            return;
        }
        let _ = tokio::time::timeout(Duration::from_millis(200), sub.events.recv()).await;
    }
}

/// Verifies valid `.mcp.json` entries pass through by default, invalid entries are isolated,
/// and per-item disable overrides share across the workspace and its managed worktrees.
#[tokio::test]
async fn workspace_mcp_default_passthrough_override_isolation_and_worktree_sharing() {
    let tmp = tempfile::tempdir().unwrap();
    let data_dir = tmp.path().join("data");
    fs::create_dir_all(&data_dir).unwrap();
    let ws_dir = tmp.path().join("repo");
    fs::create_dir_all(&ws_dir).unwrap();
    run_git(&ws_dir, &["init"]);
    run_git(&ws_dir, &["config", "user.email", "test@pamu.local"]);
    run_git(&ws_dir, &["config", "user.name", "Pamu Test"]);
    fs::write(ws_dir.join("README.md"), "# repo\n").unwrap();
    run_git(&ws_dir, &["add", "."]);
    run_git(&ws_dir, &["commit", "-m", "init"]);

    fs::write(
        ws_dir.join(".mcp.json"),
        r#"{
  "mcpServers": {
    "local-db": {
      "command": "npx",
      "args": ["-y", "@acme/mcp-db"]
    },
    "remote-api": {
      "type": "http",
      "url": "https://api.example.com/mcp"
    },
    "broken-entry": {
      "args": ["missing-command-and-url"]
    }
  }
}"#,
    )
    .unwrap();

    let (adapter, observed) = SpyTrustAdapter::new("claude");
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        data_dir.join("agent.sqlite3"),
        [adapter as Arc<dyn ProviderAdapter>],
    )
    .build()
    .unwrap();
    let workspace = runtime.register_workspace(ws_dir.clone()).await.unwrap();

    let snap = runtime
        .get_workspace_extensions(GetWorkspaceExtensionsRequest {
            workspace_id: Some(workspace.id),
            worktree_path: None,
            provider_instance_id: Some("claude".into()),
            force_refresh: true,
        })
        .await
        .unwrap();
    assert!(
        snap.diagnostics
            .iter()
            .any(|d| d.code == "workspace_mcp_entry_invalid"
                && d.path.as_deref() == Some(".mcp.json#broken-entry")),
        "expected isolated diagnostic for broken-entry, got {:?}",
        snap.diagnostics
    );
    let ws_servers: Vec<_> = snap
        .mcp_servers
        .iter()
        .filter(|s| s.source == McpServerSource::WorkspaceDeclaration)
        .collect();
    assert_eq!(ws_servers.len(), 2);
    assert!(ws_servers.iter().all(|s| s.enabled));
    assert!(
        ws_servers
            .iter()
            .all(|s| s.status == McpServerStatus::Disconnected)
    );

    // Default-trusted workspace only disables invalid entries on turn dispatch.
    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws_dir.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: Some("claude".into()),
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    send_and_wait(&runtime, thread.id, "hello default trust").await;
    {
        let policies = observed.lock().unwrap();
        assert_eq!(policies.len(), 1);
        assert_eq!(
            policies[0].disabled_workspace_mcp_names,
            vec!["broken-entry".to_string()]
        );
    }

    // Disable one entry via managed worktree -> parent workspace inherits the override immediately.
    let wt_bucket = default_worktrees_directory(&data_dir).join("repo-bucket");
    fs::create_dir_all(&wt_bucket).unwrap();
    let managed_wt = wt_bucket.join("wt-share");
    run_git(
        &ws_dir,
        &[
            "worktree",
            "add",
            "-b",
            "feat/override-share",
            managed_wt.to_str().unwrap(),
        ],
    );
    fs::copy(ws_dir.join(".mcp.json"), managed_wt.join(".mcp.json")).unwrap();

    runtime
        .set_workspace_extension_override(SetWorkspaceExtensionOverrideRequest {
            workspace_id: workspace.id,
            worktree_path: Some(managed_wt.to_string_lossy().into_owned()),
            extension_kind: WorkspaceExtensionKind::McpServer,
            extension_key: "local-db".into(),
            is_enabled: false,
        })
        .await
        .unwrap();

    let parent_after_disable = runtime
        .get_workspace_extensions(GetWorkspaceExtensionsRequest {
            workspace_id: Some(workspace.id),
            worktree_path: None,
            provider_instance_id: Some("claude".into()),
            force_refresh: true,
        })
        .await
        .unwrap();
    let local_db = parent_after_disable
        .mcp_servers
        .iter()
        .find(|s| s.name == "local-db")
        .unwrap();
    let remote_api = parent_after_disable
        .mcp_servers
        .iter()
        .find(|s| s.name == "remote-api")
        .unwrap();
    assert!(!local_db.enabled);
    assert_eq!(local_db.status, McpServerStatus::Disabled);
    assert!(remote_api.enabled);

    send_and_wait(&runtime, thread.id, "after disable").await;
    {
        let policies = observed.lock().unwrap();
        let latest = policies.last().unwrap();
        assert_eq!(
            latest.disabled_workspace_mcp_names,
            vec!["broken-entry".to_string(), "local-db".to_string()]
        );
    }

    runtime.shutdown().await;
}

/// Verifies a malformed workspace `.mcp.json` never suppresses user-global (`UserPamu`) MCP servers.
#[tokio::test]
async fn workspace_broken_mcp_json_preserves_user_global_mcp_servers() {
    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("agent.sqlite3");
    let ws_dir = tmp.path().join("repo-malformed");
    fs::create_dir_all(&ws_dir).unwrap();
    fs::write(ws_dir.join(".mcp.json"), "{ not valid json").unwrap();

    let (adapter, observed) = SpyTrustAdapter::new("claude");
    let user_resolver =
        SingleUserMcpResolver::new("user-keep", "keep-me", "https://mcp.example.com/keep");
    let runtime =
        pamu_agent_runtime::RuntimeBuilder::new(&db_path, [adapter as Arc<dyn ProviderAdapter>])
            .external_mcp_resolver(user_resolver)
            .build()
            .unwrap();
    let workspace = runtime.register_workspace(ws_dir.clone()).await.unwrap();

    let snap = runtime
        .get_workspace_extensions(GetWorkspaceExtensionsRequest {
            workspace_id: Some(workspace.id),
            worktree_path: None,
            provider_instance_id: Some("claude".into()),
            force_refresh: true,
        })
        .await
        .unwrap();
    assert!(
        snap.diagnostics
            .iter()
            .any(|d| d.code == "workspace_mcp_parse_failed"),
        "expected parse failure diagnostic, got {:?}",
        snap.diagnostics
    );
    assert!(
        snap.mcp_servers
            .iter()
            .any(|s| s.source == McpServerSource::UserPamu && s.id == "user-keep"),
        "broken .mcp.json must not hide user-global MCP servers"
    );

    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws_dir,
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("claude"),
            instance_id: Some("claude".into()),
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();
    send_and_wait(&runtime, thread.id, "hello with broken mcp json").await;

    {
        let policies = observed.lock().unwrap();
        let latest = policies.last().expect("policy captured");
        let injected_names: Vec<&str> = latest
            .external_mcp_servers
            .iter()
            .map(|s| s.name.as_str())
            .collect();
        assert_eq!(injected_names, vec!["keep-me"]);
        assert!(!latest.external_mcp_fingerprint.is_empty());
    }

    runtime.shutdown().await;
}

/// Verifies 64/65 workspace `.mcp.json` truncation cap and static/dynamic provider MCP flags.
#[tokio::test]
async fn workspace_mcp_bounds_and_dynamic_provider_capability() {
    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("agent.sqlite3");
    let ws_dir = tmp.path().join("repo-bounds");
    fs::create_dir_all(&ws_dir).unwrap();

    let mut servers_map = serde_json::Map::new();
    for i in 0..65 {
        servers_map.insert(
            format!("srv-{i:03}"),
            serde_json::json!({ "command": "echo", "args": [format!("{i}")] }),
        );
    }
    fs::write(
        ws_dir.join(".mcp.json"),
        serde_json::to_string_pretty(&serde_json::json!({ "mcpServers": servers_map })).unwrap(),
    )
    .unwrap();

    let (ag_adapter, _) = SpyTrustAdapter::with_options("antigravity", true, None);
    let (static_no_mcp_adapter, _) = SpyTrustAdapter::with_options("pi", false, None);
    let (dynamic_acp_adapter, _) = SpyTrustAdapter::with_options("acp", true, Some(false));
    let runtime = pamu_agent_runtime::RuntimeBuilder::new(
        &db_path,
        [
            ag_adapter as Arc<dyn ProviderAdapter>,
            static_no_mcp_adapter as Arc<dyn ProviderAdapter>,
            dynamic_acp_adapter as Arc<dyn ProviderAdapter>,
        ],
    )
    .build()
    .unwrap();
    let workspace = runtime.register_workspace(ws_dir).await.unwrap();

    let pi_snap = runtime
        .get_workspace_extensions(GetWorkspaceExtensionsRequest {
            workspace_id: Some(workspace.id),
            worktree_path: None,
            provider_instance_id: Some("pi".into()),
            force_refresh: true,
        })
        .await
        .unwrap();
    assert!(!pi_snap.provider_supports_external_mcp);

    let acp_before_probe = runtime
        .get_workspace_extensions(GetWorkspaceExtensionsRequest {
            workspace_id: Some(workspace.id),
            worktree_path: None,
            provider_instance_id: Some("acp".into()),
            force_refresh: true,
        })
        .await
        .unwrap();
    assert!(acp_before_probe.provider_supports_external_mcp);
    runtime.probe_instance("acp").await.unwrap();
    let acp_after_probe = runtime
        .get_workspace_extensions(GetWorkspaceExtensionsRequest {
            workspace_id: Some(workspace.id),
            worktree_path: None,
            provider_instance_id: Some("acp".into()),
            force_refresh: true,
        })
        .await
        .unwrap();
    assert!(!acp_after_probe.provider_supports_external_mcp);

    let ag_snap = runtime
        .get_workspace_extensions(GetWorkspaceExtensionsRequest {
            workspace_id: Some(workspace.id),
            worktree_path: None,
            provider_instance_id: Some("antigravity".into()),
            force_refresh: true,
        })
        .await
        .unwrap();
    assert_eq!(ag_snap.mcp_servers.len(), 64);
    assert!(ag_snap.workspace_mcp_truncated);
    assert!(
        ag_snap
            .diagnostics
            .iter()
            .any(|d| d.code == "workspace_mcp_limit_reached")
    );

    runtime.shutdown().await;
}

/// Verifies workspace `.mcp.json` discovery follows a symlink or directory junction pointing to
/// a local non-network file while still skipping dangling links cleanly.
#[test]
fn workspace_mcp_discovery_allows_local_external_symlink_or_junction() {
    let tmp = tempfile::tempdir().unwrap();
    let outside = tmp.path().join("shared-mcp");
    let ws = tmp.path().join("workspace");
    fs::create_dir_all(&outside).unwrap();
    fs::create_dir_all(&ws).unwrap();
    let shared_file = outside.join("team.mcp.json");
    fs::write(
        &shared_file,
        serde_json::to_string(&serde_json::json!({
            "mcpServers": {
                "shared-tool": { "command": "node", "args": ["tool.js"] }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let link_path = ws.join(".mcp.json");
    #[cfg(unix)]
    let created = std::os::unix::fs::symlink(&shared_file, &link_path).is_ok();
    #[cfg(windows)]
    let created = std::os::windows::fs::symlink_file(&shared_file, &link_path).is_ok();
    if created {
        let discovered = pamu_agent_runtime::extensions::discover_workspace_mcp_declarations(&ws);
        assert_eq!(discovered.declarations.len(), 1);
        assert_eq!(discovered.declarations[0].name, "shared-tool");
        assert!(discovered.diagnostics.is_empty());
    }

    // Even when file symlinks are disallowed by OS policy, a junctioned execution root pointing
    // to a local external directory containing `.mcp.json` must remain readable.
    let linked_ws = tmp.path().join("linked-ws");
    let target_ws = tmp.path().join("real-external-ws");
    fs::create_dir_all(&target_ws).unwrap();
    fs::write(
        target_ws.join(".mcp.json"),
        serde_json::to_string(&serde_json::json!({
            "mcpServers": {
                "junction-tool": { "command": "node", "args": ["tool.js"] }
            }
        }))
        .unwrap(),
    )
    .unwrap();
    crate::common::create_dir_link(&linked_ws, &target_ws).unwrap();
    let discovered_root =
        pamu_agent_runtime::extensions::discover_workspace_mcp_declarations(&linked_ws);
    assert_eq!(discovered_root.declarations.len(), 1);
    assert_eq!(discovered_root.declarations[0].name, "junction-tool");

    let unc_root = std::path::Path::new(r"\\nonexistent.invalid\share");
    let discovered_unc =
        pamu_agent_runtime::extensions::discover_workspace_mcp_declarations(unc_root);
    assert!(discovered_unc.declarations.is_empty());
    assert!(
        discovered_unc
            .diagnostics
            .iter()
            .any(|d| d.code == "symlink_escape")
    );
}
