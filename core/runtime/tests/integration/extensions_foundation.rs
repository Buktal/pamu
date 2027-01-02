//! Black-box integration tests for workspace extension override foundations,
//! `workspace_extension_overrides` cascade cleanup, `auto_run_worktree_setup` persistence,
//! `ExternalMcpResolver` decoupling, and `activeMcpServers` exit seam.

use std::{fs, sync::Arc};

use pamu_agent_runtime::{
    CURRENT_SCHEMA_VERSION, ExitBlockerSource, RuntimeBuilder,
    extensions::{
        GetWorkspaceExtensionsRequest, SetWorkspaceExtensionOverrideRequest, WorkspaceExtensionKind,
    },
    model::RuntimeExitSummary,
    session_ops::ActiveCompactionSummary,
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
                env: vec![pamu_provider_api::HydratedMcpEnvEntry::secret(
                    "API_KEY",
                    "in-memory-secret-5555",
                )],
            },
            secret_values: vec!["in-memory-secret-5555".into()],
        })
    }

    fn collect_active_secret_values(
        &self,
    ) -> Result<Vec<String>, pamu_provider_api::ExternalMcpResolveError> {
        Ok(vec!["in-memory-secret-5555".into()])
    }
}

/// Stub `ExitBlockerSource` verifying custom exit blocker registration via `RuntimeBuilder`.
struct FixedExitBlockerSource;

impl ExitBlockerSource for FixedExitBlockerSource {
    fn collect_blockers(&self, summary: &mut RuntimeExitSummary) {
        summary.active_compactions.push(ActiveCompactionSummary {
            thread_id: uuid::Uuid::nil(),
            thread_title: None,
            provider: "claude".into(),
            turn_id: None,
            status: pamu_agent_runtime::session_ops::CompactionStatus::Running,
        });
    }
}

/// Verifies `workspace_extension_overrides` cascade cleanup on workspace removal,
/// absence of `workspace_extension_trusts` in the 17-table baseline, and `auto_run_worktree_setup` round-trip.
#[tokio::test]
async fn workspace_extension_overrides_cascade_and_auto_run_setup_persists() {
    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("agent.sqlite3");
    let ws_dir = tmp.path().join("project-a");
    fs::create_dir_all(&ws_dir).unwrap();

    let runtime = pamu_agent_runtime::RuntimeBuilder::new(&db_path, [])
        .build()
        .unwrap();
    let workspace = runtime.register_workspace(ws_dir.clone()).await.unwrap();
    assert!(!workspace.auto_run_worktree_setup);

    let updated = runtime
        .set_workspace_auto_run_worktree_setup(workspace.id, true)
        .await
        .unwrap();
    assert!(updated.auto_run_worktree_setup);

    let override_rec = runtime
        .set_workspace_extension_override(SetWorkspaceExtensionOverrideRequest {
            workspace_id: workspace.id,
            worktree_path: None,
            extension_kind: WorkspaceExtensionKind::McpServer,
            extension_key: "mcp-0".into(),
            is_enabled: false,
        })
        .await
        .unwrap();
    assert!(!override_rec.is_enabled);

    runtime.remove_workspace(workspace.id).await.unwrap();
    drop(runtime);

    let conn = Connection::open(&db_path).unwrap();
    let schema_version: i64 = conn
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    assert_eq!(schema_version, CURRENT_SCHEMA_VERSION);
    let trust_table_exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name = 'workspace_extension_trusts'",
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
    assert_eq!(trust_table_exists, 0);
    assert_eq!(override_count, 0);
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
    assert_eq!(exit_summary.active_compactions.len(), 1);
    assert_eq!(exit_summary.active_compactions[0].provider, "claude");

    // Raw SQLite file bytes must never contain hydrated secret values.
    drop(runtime);
    let db_bytes = fs::read(&db_path).unwrap();
    assert!(
        !db_bytes
            .windows(b"in-memory-secret-5555".len())
            .any(|w| w == b"in-memory-secret-5555")
    );
}
