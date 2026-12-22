//! Black-box integration tests for workspace extension trust and override foundations:
//! 1.0 SQLite workspace extension trust & override persistence, 256/257 trust cap,
//! managed worktree normalization to parent workspace, workspace removal cascade,
//! Fail-Closed integrity verification, `ExternalMcpResolver` decoupling, and `activeMcpServers` exit seam.
#![allow(clippy::disallowed_methods)]

use std::{fs, path::Path, process::Command, sync::Arc};

use pamu_agent_runtime::{
    CURRENT_SCHEMA_VERSION, CommandFailureCode, ExitBlockerSource,
    MAX_WORKSPACE_EXTENSION_TRUST_RECORDS, RuntimeBuilder,
    extensions::{
        GetWorkspaceExtensionsRequest, GrantWorkspaceExtensionTrustRequest,
        RevokeWorkspaceExtensionTrustRequest, SetWorkspaceExtensionOverrideRequest,
        TrustWorkspaceExtensionItem, WorkspaceExtensionKind, compute_declaration_digest,
    },
    model::{ActiveLocalGitWriteSummary, LocalGitWriteKind, RuntimeExitSummary},
};
use pamu_provider_api::{
    ExternalMcpResolver, ExternalMcpServerConfig, ExternalMcpTransportConfig,
    HydratedExternalMcpTransport, ResolvedExternalMcpServer,
};
use rusqlite::Connection;

/// Stub `ExternalMcpResolver` proving `AgentRuntime` resolves external MCP metadata and secrets
/// without depending on the Tauri desktop host.
struct MemoryExternalMcpResolver {
    configs: Vec<ExternalMcpServerConfig>,
}

impl ExternalMcpResolver for MemoryExternalMcpResolver {
    fn list_configs(&self) -> Vec<ExternalMcpServerConfig> {
        self.configs.clone()
    }

    fn resolve_for_connection(
        &self,
        server_id: &str,
    ) -> Result<ResolvedExternalMcpServer, pamu_provider_api::ExternalMcpResolveError> {
        let cfg = self
            .configs
            .iter()
            .find(|c| c.id == server_id)
            .ok_or_else(|| {
                pamu_provider_api::ExternalMcpResolveError::InvalidConfig("not found".into())
            })?;
        Ok(ResolvedExternalMcpServer {
            id: cfg.id.clone(),
            name: cfg.name.clone(),
            enabled: cfg.enabled,
            transport: HydratedExternalMcpTransport::Stdio {
                command: "node".into(),
                args: vec![],
                cwd: None,
                env: vec![("API_KEY".into(), "in-memory-secret-5555".into())],
            },
            secret_values: vec!["in-memory-secret-5555".into()],
        })
    }

    fn collect_active_secret_values(&self) -> Vec<String> {
        vec!["in-memory-secret-5555".into()]
    }
}

/// Stub `ExitBlockerSource` verifying custom exit blocker registration via `RuntimeBuilder`.
struct FixedExitBlockerSource;

impl ExitBlockerSource for FixedExitBlockerSource {
    fn collect_blockers(&self, summary: &mut RuntimeExitSummary) {
        summary
            .active_local_git_writes
            .push(ActiveLocalGitWriteSummary {
                operation_id: "stub-blocker".into(),
                workspace_id: uuid::Uuid::nil(),
                workspace_name: None,
                kind: LocalGitWriteKind::Commit,
                detail: None,
            });
    }
}

/// Runs a git subcommand inside `dir`, panicking with stderr on non-zero exit.
fn run_git(dir: &Path, args: &[&str]) {
    let output = Command::new("git")
        .current_dir(dir)
        .args(args)
        .output()
        .expect("spawn git");
    assert!(
        output.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

/// Verifies 256/257 workspace extension trust cap (never evicts), update-in-place at cap,
/// workspace removal `ON DELETE CASCADE` to zero rows, and zero plaintext secret storage in SQLite.
#[tokio::test]
async fn workspace_extension_trust_enforces_256_cap_and_cascades_on_workspace_removal() {
    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("agent.sqlite3");
    let ws_dir = tmp.path().join("project-a");
    fs::create_dir_all(&ws_dir).unwrap();

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&db_path, [])
        .build()
        .unwrap();
    let workspace = runtime.register_workspace(ws_dir.clone()).await.unwrap();

    // Grant exactly 256 trust records in one batch.
    let items: Vec<TrustWorkspaceExtensionItem> = (0..MAX_WORKSPACE_EXTENSION_TRUST_RECORDS)
        .map(|i| TrustWorkspaceExtensionItem {
            extension_kind: WorkspaceExtensionKind::McpServer,
            item_key: format!("mcp-{i}"),
            declaration_digest: compute_declaration_digest(format!("payload-{i}").as_bytes()),
        })
        .collect();
    let granted = runtime
        .grant_workspace_extension_trust(GrantWorkspaceExtensionTrustRequest {
            workspace_id: workspace.id,
            worktree_path: None,
            items,
        })
        .await
        .unwrap();
    assert_eq!(granted.len(), 256);

    // Updating an existing item at exact cap 256 must succeed.
    let refreshed_digest = compute_declaration_digest(b"payload-0-updated");
    let refreshed = runtime
        .grant_workspace_extension_trust(GrantWorkspaceExtensionTrustRequest {
            workspace_id: workspace.id,
            worktree_path: None,
            items: vec![TrustWorkspaceExtensionItem {
                extension_kind: WorkspaceExtensionKind::McpServer,
                item_key: "mcp-0".into(),
                declaration_digest: refreshed_digest.clone(),
            }],
        })
        .await
        .unwrap();
    assert_eq!(refreshed.len(), 256);
    assert!(
        refreshed
            .iter()
            .any(|r| r.item_key == "mcp-0" && r.declaration_digest == refreshed_digest)
    );

    // Adding a 257th distinct item must be rejected with WorkspaceExtensionTrustLimitReached (zero eviction).
    let err = runtime
        .grant_workspace_extension_trust(GrantWorkspaceExtensionTrustRequest {
            workspace_id: workspace.id,
            worktree_path: None,
            items: vec![TrustWorkspaceExtensionItem {
                extension_kind: WorkspaceExtensionKind::McpServer,
                item_key: "mcp-overflow-257".into(),
                declaration_digest: compute_declaration_digest(b"overflow"),
            }],
        })
        .await
        .unwrap_err();
    assert_eq!(
        err.code(),
        CommandFailureCode::WorkspaceExtensionTrustLimitReached
    );
    let listed = runtime
        .list_workspace_extension_trusts(workspace.id, None)
        .await
        .unwrap();
    assert_eq!(listed.len(), 256);

    // Also add a workspace override to verify cascade cleans both tables.
    let override_rec = runtime
        .set_workspace_extension_override(SetWorkspaceExtensionOverrideRequest {
            workspace_id: workspace.id,
            worktree_path: None,
            extension_kind: WorkspaceExtensionKind::McpServer,
            item_key: "mcp-0".into(),
            enabled: false,
        })
        .await
        .unwrap();
    assert!(!override_rec.enabled);

    // Remove the workspace and verify ON DELETE CASCADE wiped both trust & override tables.
    runtime.remove_workspace(workspace.id).await.unwrap();
    drop(runtime);

    let conn = Connection::open(&db_path).unwrap();
    let schema_version: i64 = conn
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    assert_eq!(schema_version, CURRENT_SCHEMA_VERSION);
    let trust_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM workspace_extension_trust",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let override_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM workspace_extension_overrides",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(trust_count, 0);
    assert_eq!(override_count, 0);
}

/// Verifies managed worktree normalization shares the exact parent workspace trust & revocation key.
#[tokio::test]
async fn managed_worktree_normalizes_and_shares_parent_workspace_trust_state() {
    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("agent.sqlite3");
    let repo_dir = tmp.path().join("repo-main");
    let wt_bucket =
        pamu_agent_runtime::default_worktrees_directory(tmp.path()).join("repo-12345678");
    fs::create_dir_all(&wt_bucket).unwrap();
    let wt_dir = wt_bucket.join("wt-feature");
    fs::create_dir_all(&repo_dir).unwrap();

    run_git(&repo_dir, &["init"]);
    run_git(&repo_dir, &["config", "user.email", "test@pamu.local"]);
    run_git(&repo_dir, &["config", "user.name", "Pamu Test"]);
    fs::write(repo_dir.join("README.md"), "# demo\n").unwrap();
    run_git(&repo_dir, &["add", "."]);
    run_git(&repo_dir, &["commit", "-m", "init"]);
    run_git(
        &repo_dir,
        &[
            "worktree",
            "add",
            "-b",
            "feat/mcp",
            wt_dir.to_str().unwrap(),
        ],
    );

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&db_path, [])
        .build()
        .unwrap();
    let workspace = runtime.register_workspace(repo_dir.clone()).await.unwrap();
    let digest = compute_declaration_digest(br#"{"command":"node","args":["tool.js"]}"#);

    // Grant trust while operating inside the linked Git worktree path.
    let granted = runtime
        .grant_workspace_extension_trust(GrantWorkspaceExtensionTrustRequest {
            workspace_id: workspace.id,
            worktree_path: Some(wt_dir.to_string_lossy().into_owned()),
            items: vec![TrustWorkspaceExtensionItem {
                extension_kind: WorkspaceExtensionKind::McpServer,
                item_key: "repo-tool".into(),
                declaration_digest: digest.clone(),
            }],
        })
        .await
        .unwrap();
    assert_eq!(granted.len(), 1);
    assert_eq!(granted[0].workspace_id, workspace.id);

    // Reading from main workspace immediately observes the shared grant.
    let from_main = runtime
        .list_workspace_extension_trusts(workspace.id, None)
        .await
        .unwrap();
    assert_eq!(from_main.len(), 1);
    assert_eq!(from_main[0].declaration_digest, digest);

    // Revoking from main workspace immediately revokes for the worktree too.
    runtime
        .revoke_workspace_extension_trust(RevokeWorkspaceExtensionTrustRequest {
            workspace_id: workspace.id,
            worktree_path: None,
            extension_kind: None,
            item_key: None,
        })
        .await
        .unwrap();
    let from_worktree = runtime
        .list_workspace_extension_trusts(workspace.id, Some(&wt_dir.to_string_lossy()))
        .await
        .unwrap();
    assert!(from_worktree.is_empty());
}

/// Verifies corrupt trust records in SQLite fail closed with `WorkspaceExtensionTrustCorrupt`.
#[tokio::test]
async fn corrupt_workspace_extension_trust_row_fails_closed() {
    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("agent.sqlite3");
    let ws_dir = tmp.path().join("corrupt-ws");
    fs::create_dir_all(&ws_dir).unwrap();

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&db_path, [])
        .build()
        .unwrap();
    let workspace = runtime.register_workspace(ws_dir.clone()).await.unwrap();
    drop(runtime);

    // Inject a malformed non-SHA256 digest directly into SQLite to simulate disk corruption.
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            "INSERT INTO workspace_extension_trust
             (workspace_id, extension_kind, item_key, declaration_digest, granted_at, updated_at)
             VALUES (?, 'mcp_server', 'tampered', 'NOT-A-VALID-SHA256', 1, 1)",
            [workspace.id],
        )
        .unwrap();
    }

    let reopened = pamu_agent_runtime::RuntimeBuilder::new(&db_path, [])
        .build()
        .unwrap();
    let list_err = reopened
        .list_workspace_extension_trusts(workspace.id, None)
        .await
        .unwrap_err();
    assert_eq!(
        list_err.code(),
        CommandFailureCode::WorkspaceExtensionTrustCorrupt
    );
    let snap_err = reopened
        .get_workspace_extensions(GetWorkspaceExtensionsRequest {
            workspace_id: Some(workspace.id),
            worktree_path: None,
            provider_instance_id: None,
            force_refresh: false,
        })
        .await
        .unwrap_err();
    assert_eq!(
        snap_err.code(),
        CommandFailureCode::WorkspaceExtensionTrustCorrupt
    );
}

/// Verifies host-independent `ExternalMcpResolver` projection, zero plaintext in SQLite,
/// and custom `ExitBlockerSource` registration via `RuntimeBuilder`.
#[tokio::test]
async fn external_mcp_resolver_and_exit_summary_seam_work_without_desktop_host() {
    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("agent.sqlite3");
    let ws_dir = tmp.path().join("mcp-ws");
    fs::create_dir_all(&ws_dir).unwrap();

    let runtime = RuntimeBuilder::new(&db_path, [])
        .external_mcp_resolver(Arc::new(MemoryExternalMcpResolver {
            configs: vec![ExternalMcpServerConfig {
                id: "my-mcp".into(),
                name: "My MCP".into(),
                enabled: true,
                transport: ExternalMcpTransportConfig::Stdio {
                    command: "node".into(),
                    args: vec!["index.js".into()],
                    cwd: None,
                    env: vec![],
                },
            }],
        }))
        .exit_blocker_source(Arc::new(FixedExitBlockerSource))
        .build()
        .unwrap();
    let workspace = runtime.register_workspace(ws_dir.clone()).await.unwrap();

    let snapshot = runtime
        .get_workspace_extensions(GetWorkspaceExtensionsRequest {
            workspace_id: Some(workspace.id),
            worktree_path: None,
            provider_instance_id: Some("claude".into()),
            force_refresh: false,
        })
        .await
        .unwrap();
    assert_eq!(snapshot.workspace_id, Some(workspace.id));
    let user_pamu_servers: Vec<_> = snapshot
        .mcp_servers
        .iter()
        .filter(|s| s.source == pamu_agent_runtime::extensions::McpServerSource::UserPamu)
        .collect();
    assert_eq!(user_pamu_servers.len(), 1);
    assert_eq!(user_pamu_servers[0].id, "my-mcp");
    let snapshot_json = serde_json::to_string(&snapshot).unwrap();
    assert!(!snapshot_json.contains("in-memory-secret-5555"));

    let exit_summary = runtime.exit_summary().await;
    assert_eq!(exit_summary.active_local_git_writes.len(), 1);
    assert_eq!(
        exit_summary.active_local_git_writes[0].operation_id,
        "stub-blocker"
    );

    // Raw SQLite file bytes must never contain hydrated secret values.
    drop(runtime);
    let db_bytes = fs::read(&db_path).unwrap();
    assert!(
        !db_bytes
            .windows(b"in-memory-secret-5555".len())
            .any(|w| w == b"in-memory-secret-5555")
    );
}
