//! Integration tests for workspace `.mcp.json` declaration scanning, canonical
//! SHA-256 digest-anchored trust & `stale_digest` invalidation, managed worktree shared trust,
//! backend-redacted review projections, malformed entry isolation, 64/65 & 256/257 upper bounds,
//! honest native config notices, and Fail-Closed `WorkspaceSessionTrustPolicy` delivery on turns.
#![allow(clippy::disallowed_methods)]

use crate::common::ProviderCapabilitiesTestExt;
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex},
    time::Duration,
};

use pamu_agent_runtime::{
    AgentRuntime, ExtensionsError, RuntimeError, default_worktrees_directory,
    extensions::{
        GetWorkspaceExtensionsRequest, GrantWorkspaceExtensionTrustRequest, McpServerSource,
        McpServerStatus, RevokeWorkspaceExtensionTrustRequest, TrustWorkspaceExtensionItem,
        WorkspaceExtensionKind, WorkspaceExtensionTrustStatus, compute_declaration_digest,
        compute_workspace_project_config_digest,
    },
    model::CreateThread,
};
use pamu_provider_api::{
    PermissionMode, ProviderAccentColor, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities,
    ProviderCommand, ProviderDescription, ProviderEvent, ProviderFuture, ProviderInstanceResolver,
    ProviderLaunchSpec, ProviderSession, ProviderStatus, ResolvedProviderInstance, SessionContext,
    TurnInput, TurnStatus, WorkspaceSessionTrustPolicy,
};
use tokio::sync::mpsc;
use uuid::Uuid;

/// Spy adapter recording every `WorkspaceSessionTrustPolicy` received in `SessionContext` and
/// completing each turn immediately.
struct SpyTrustAdapter {
    id: &'static str,
    observed_policies: Arc<Mutex<Vec<WorkspaceSessionTrustPolicy>>>,
}

impl SpyTrustAdapter {
    fn new(id: &'static str) -> (Arc<Self>, Arc<Mutex<Vec<WorkspaceSessionTrustPolicy>>>) {
        let observed = Arc::new(Mutex::new(Vec::new()));
        let adapter = Arc::new(Self {
            id,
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
            supports_server_url: self.id == "opencode",
            capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                caps.text_streaming = true;
                caps.hot_switch_model = true;
                caps.hot_switch_permission = true;
            }),
        }
    }

    fn probe(
        &self,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::available("1.0.0", None, ProviderAuthStatus::Unknown { detail: None })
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

/// Minimal resolver returning a remote OpenCode instance for testing honest remote notices.
struct RemoteOpenCodeResolver;

impl ProviderInstanceResolver for RemoteOpenCodeResolver {
    fn resolve(
        &self,
        instance_id: &str,
    ) -> Result<ResolvedProviderInstance, pamu_provider_api::InstanceResolveError> {
        let mut settings = ProviderLaunchSpec::new(if instance_id == "opencode-remote" {
            "opencode"
        } else {
            instance_id
        });
        settings.instance_id = Some(instance_id.to_string());
        if instance_id == "opencode-remote" {
            settings.server_url = Some("http://10.0.0.5:4096".into());
        }
        Ok(ResolvedProviderInstance {
            instance_id: instance_id.to_string(),
            display_name: instance_id.to_string(),
            accent_color: Some(ProviderAccentColor::Blue),
            enabled: true,
            sanitized_spec: settings.clone(),
            runtime_launch: pamu_provider_api::ResolvedProviderLaunch::from_spec(settings),
        })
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

/// Runs a git command inside `dir` and asserts exit code 0.
fn run_git(dir: &Path, args: &[&str]) {
    let status = Command::new("git")
        .current_dir(dir)
        .args(args)
        .status()
        .expect("spawn git");
    assert!(status.success(), "git {args:?} failed with {status}");
}

/// Verifies digest-anchored single/batch trust grant, `stale_digest` on any `.mcp.json` edit,
/// backend-redacted review JSON zero secret leakage, single-entry error isolation, and managed
/// worktree shared trust & revocation.
#[tokio::test]
async fn workspace_mcp_trust_stale_digest_redaction_isolation_and_worktree_sharing() {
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
      "args": ["-y", "@acme/mcp-db", "https://user:supersecret@db.internal/v1?token=leak123"],
      "env": {
        "DB_PASSWORD": "plain-secret-password-999",
        "DB_HOST": "localhost"
      }
    },
    "remote-api": {
      "type": "http",
      "url": "https://alice:topsecret@api.example.com/mcp?api_key=query_secret#frag",
      "headers": {
        "Authorization": "Bearer header-secret-token-777",
        "X-Tenant": "acme-internal"
      }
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

    // 1. Passive snapshot isolates broken-entry, projects healthy entries as Untrusted, and redacts secrets.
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
    assert_eq!(snap.untrusted_count, 2);
    assert!(!snap.untrusted_digest.is_empty());

    let local_db = ws_servers.iter().find(|s| s.name == "local-db").unwrap();
    let remote_api = ws_servers.iter().find(|s| s.name == "remote-api").unwrap();
    assert_eq!(local_db.status, McpServerStatus::Untrusted);
    assert_eq!(
        local_db.trust_status,
        Some(WorkspaceExtensionTrustStatus::Untrusted)
    );
    let local_redacted = local_db.redacted_declaration_json.as_deref().unwrap();
    assert!(local_redacted.contains("DB_PASSWORD"));
    assert!(local_redacted.contains("DB_HOST"));
    assert!(!local_redacted.contains("plain-secret-password-999"));
    assert!(!local_redacted.contains("supersecret"));
    assert!(!local_redacted.contains("leak123"));

    let remote_redacted = remote_api.redacted_declaration_json.as_deref().unwrap();
    assert!(remote_redacted.contains("Authorization"));
    assert!(remote_redacted.contains("X-Tenant"));
    assert!(remote_redacted.contains("https://api.example.com/mcp"));
    assert!(!remote_redacted.contains("topsecret"));
    assert!(!remote_redacted.contains("query_secret"));
    assert!(!remote_redacted.contains("header-secret-token-777"));
    assert!(!remote_redacted.contains("acme-internal"));

    // 2. Sending a turn before granting trust passes Fail-Closed policy with ALL 3 names disabled.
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
        })
        .await
        .unwrap();
    send_and_wait(&runtime, thread.id, "hello untrusted").await;
    {
        let policies = observed.lock().unwrap();
        assert_eq!(policies.len(), 1);
        assert!(!policies[0].workspace_extensions_trusted);
        assert_eq!(
            policies[0].disabled_workspace_mcp_names,
            vec![
                "broken-entry".to_string(),
                "local-db".to_string(),
                "remote-api".to_string()
            ]
        );
    }

    // 3. Batch-grant both healthy MCP servers via managed worktree path -> shared with parent workspace!
    let wt_bucket = default_worktrees_directory(&data_dir).join("repo-bucket");
    fs::create_dir_all(&wt_bucket).unwrap();
    let managed_wt = wt_bucket.join("wt-share");
    run_git(
        &ws_dir,
        &[
            "worktree",
            "add",
            "-b",
            "feat/trust-share",
            managed_wt.to_str().unwrap(),
        ],
    );
    fs::copy(ws_dir.join(".mcp.json"), managed_wt.join(".mcp.json")).unwrap();

    let local_digest = local_db.declaration_digest.clone().unwrap();
    let remote_digest = remote_api.declaration_digest.clone().unwrap();
    runtime
        .grant_workspace_extension_trust(GrantWorkspaceExtensionTrustRequest {
            workspace_id: workspace.id,
            worktree_path: Some(managed_wt.to_string_lossy().into_owned()),
            items: vec![
                TrustWorkspaceExtensionItem {
                    extension_kind: WorkspaceExtensionKind::McpServer,
                    item_key: "local-db".into(),
                    declaration_digest: local_digest,
                },
                TrustWorkspaceExtensionItem {
                    extension_kind: WorkspaceExtensionKind::McpServer,
                    item_key: "remote-api".into(),
                    declaration_digest: remote_digest,
                },
            ],
        })
        .await
        .unwrap();

    let trusted_parent_snap = runtime
        .get_workspace_extensions(GetWorkspaceExtensionsRequest {
            workspace_id: Some(workspace.id),
            worktree_path: None,
            provider_instance_id: Some("claude".into()),
            force_refresh: true,
        })
        .await
        .unwrap();
    assert_eq!(trusted_parent_snap.untrusted_count, 0);
    assert!(trusted_parent_snap.untrusted_digest.is_empty());

    // 4. Modify a single character in `.mcp.json` -> immediate `stale_digest` invalidation!
    let modified = fs::read_to_string(ws_dir.join(".mcp.json"))
        .unwrap()
        .replace("localhost", "127.0.0.1");
    fs::write(ws_dir.join(".mcp.json"), modified).unwrap();

    let stale_snap = runtime
        .get_workspace_extensions(GetWorkspaceExtensionsRequest {
            workspace_id: Some(workspace.id),
            worktree_path: None,
            provider_instance_id: Some("claude".into()),
            force_refresh: true,
        })
        .await
        .unwrap();
    let stale_local = stale_snap
        .mcp_servers
        .iter()
        .find(|s| s.name == "local-db")
        .unwrap();
    assert_eq!(
        stale_local.trust_status,
        Some(WorkspaceExtensionTrustStatus::StaleDigest)
    );
    assert_eq!(stale_local.status, McpServerStatus::Untrusted);
    assert_eq!(stale_snap.untrusted_count, 1);

    // Next turn immediately re-disables `local-db` (while `remote-api` stays enabled).
    send_and_wait(&runtime, thread.id, "after edit").await;
    {
        let policies = observed.lock().unwrap();
        let latest = policies.last().unwrap();
        assert!(
            latest
                .disabled_workspace_mcp_names
                .contains(&"local-db".to_string())
        );
        assert!(
            !latest
                .disabled_workspace_mcp_names
                .contains(&"remote-api".to_string())
        );
    }

    // 5. Revoke all via parent workspace -> worktree sees zero trusts immediately!
    runtime
        .revoke_workspace_extension_trust(RevokeWorkspaceExtensionTrustRequest {
            workspace_id: workspace.id,
            worktree_path: None,
            extension_kind: None,
            item_key: None,
        })
        .await
        .unwrap();
    let wt_after_revoke = runtime
        .get_workspace_extensions(GetWorkspaceExtensionsRequest {
            workspace_id: Some(workspace.id),
            worktree_path: Some(managed_wt.to_string_lossy().into_owned()),
            provider_instance_id: Some("claude".into()),
            force_refresh: true,
        })
        .await
        .unwrap();
    assert_eq!(wt_after_revoke.untrusted_count, 2);

    runtime.shutdown().await;
}

/// Verifies 64/65 workspace `.mcp.json` cap, 256/257 workspace trust record cap, honest native
/// config notices for Antigravity/ACP/remote OpenCode, and Fail-Closed on corrupt trust DB rows.
#[tokio::test]
async fn workspace_mcp_bounds_native_notices_and_fail_closed_on_corrupt_store() {
    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("agent.sqlite3");
    let ws_dir = tmp.path().join("repo-bounds");
    fs::create_dir_all(ws_dir.join(".gemini")).unwrap();
    fs::write(ws_dir.join(".gemini").join("settings.json"), "{}").unwrap();

    // Write 65 workspace MCP servers -> 64 accepted, 65th triggers truncation + diagnostic.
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

    let (ag_adapter, observed) = SpyTrustAdapter::new("antigravity");
    let runtime =
        pamu_agent_runtime::RuntimeBuilder::new(&db_path, [ag_adapter as Arc<dyn ProviderAdapter>])
            .instance_resolver(Arc::new(RemoteOpenCodeResolver))
            .build()
            .unwrap();
    let workspace = runtime.register_workspace(ws_dir.clone()).await.unwrap();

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
    assert!(
        ag_snap
            .native_config_notices
            .iter()
            .any(|n| n.relative_path == ".gemini/settings.json")
    );
    assert!(
        ag_snap
            .native_config_notices
            .iter()
            .any(|n| n.relative_path == ".mcp.json")
    );

    // Remote OpenCode instance emits honest remote notice.
    let remote_oc_snap = runtime
        .get_workspace_extensions(GetWorkspaceExtensionsRequest {
            workspace_id: Some(workspace.id),
            worktree_path: None,
            provider_instance_id: Some("opencode-remote".into()),
            force_refresh: true,
        })
        .await
        .unwrap();
    assert!(
        remote_oc_snap
            .native_config_notices
            .iter()
            .any(|n| n.provider == "opencode")
    );

    // 256/257 workspace trust record upper bound.
    let digest = compute_declaration_digest(b"canonical-payload");
    let batch_256: Vec<TrustWorkspaceExtensionItem> = (0..256)
        .map(|i| TrustWorkspaceExtensionItem {
            extension_kind: WorkspaceExtensionKind::McpServer,
            item_key: format!("item-{i:03}"),
            declaration_digest: digest.clone(),
        })
        .collect();
    runtime
        .grant_workspace_extension_trust(GrantWorkspaceExtensionTrustRequest {
            workspace_id: workspace.id,
            worktree_path: None,
            items: batch_256,
        })
        .await
        .unwrap();

    let err_257 = runtime
        .grant_workspace_extension_trust(GrantWorkspaceExtensionTrustRequest {
            workspace_id: workspace.id,
            worktree_path: None,
            items: vec![TrustWorkspaceExtensionItem {
                extension_kind: WorkspaceExtensionKind::McpServer,
                item_key: "item-256".into(),
                declaration_digest: digest,
            }],
        })
        .await
        .unwrap_err();
    assert!(matches!(
        err_257,
        RuntimeError::Extensions(ExtensionsError::TrustLimitReached)
    ));

    // Corrupt a trust row directly in SQLite -> Fail-Closed on read AND turn dispatch!
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute(
            "UPDATE workspace_extension_trust SET declaration_digest = 'not-a-sha256' WHERE item_key = 'item-000'",
            [],
        )
        .unwrap();
    }
    let corrupt_err = runtime
        .get_workspace_extensions(GetWorkspaceExtensionsRequest {
            workspace_id: Some(workspace.id),
            worktree_path: None,
            provider_instance_id: Some("antigravity".into()),
            force_refresh: true,
        })
        .await
        .unwrap_err();
    assert!(matches!(
        corrupt_err,
        RuntimeError::Extensions(ExtensionsError::TrustStoreCorrupt)
    ));

    // Even with a corrupt trust DB, turn dispatch fails closed (untrusted + all 65 names disabled).
    let thread = runtime
        .create_thread(CreateThread {
            workspace: ws_dir.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("antigravity"),
            instance_id: Some("antigravity".into()),
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap();
    send_and_wait(&runtime, thread.id, "corrupt check").await;
    {
        let policies = observed.lock().unwrap();
        let policy = policies.last().unwrap();
        assert!(!policy.workspace_extensions_trusted);
        assert_eq!(policy.disabled_workspace_mcp_names.len(), 65);
    }

    // Also sanity-check project config digest determinism.
    assert_eq!(compute_workspace_project_config_digest(&ws_dir).len(), 64);

    runtime.shutdown().await;
    let _ = PathBuf::from(&db_path);
}
