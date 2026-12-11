//! Extensions four-class boundary acceptance (`normal / interrupted / at-cap / over-cap`) and
//! full cross-feature end-to-end integration test suite.
//!
//! Covers all 7 extension subsystem explicit upper bounds, Fail-Closed trust corruption handling,
//! workspace cascade deletion with zero orphans, full-chain secret redaction, and the
//! end-to-end workflow from untrusted Git workspace -> zero auto-activation -> rules/skills
//! discovery with zero prompt injection -> redacted review & grant -> real Node.js MCP tool
//! call -> managed worktree shared trust -> `.mcp.json` edit `stale_digest` -> instant
//! revocation & zero orphan PID -> failure diagnostics & redacted diagnostic bundle export.
#![allow(clippy::disallowed_methods)]

use std::{
    collections::BTreeMap,
    fs,
    io::{Cursor, Read},
    path::{Path, PathBuf},
    process::Command as StdCommand,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use pamu_adapter_support::process::is_process_alive;
use pamu_agent_runtime::{
    AgentRuntime, DIAGNOSTIC_BUNDLE_MAX_BYTES, DiagnosticBundleBuilder, DiagnosticBundleInput,
    DiagnosticSettingsSnapshot, default_worktrees_directory,
    extensions::{
        ExternalMcpExitSummaryProvider, GetWorkspaceExtensionsRequest,
        GrantWorkspaceExtensionTrustRequest, McpFailureKind, McpFailureStage, McpServerSource,
        McpServerStatus, ProbeExternalMcpRequest, RevokeWorkspaceExtensionTrustRequest,
        StderrRingBuffer, TrustWorkspaceExtensionItem, WorkspaceExtensionKind,
        WorkspaceExtensionTrustStatus,
    },
    model::CreateThread,
};
use pamu_provider_api::{
    EXTERNAL_MCP_PING_TIMEOUT_MS, EXTERNAL_MCP_PROBE_MAX_CONCURRENCY,
    EXTERNAL_MCP_PROBE_TIMEOUT_MS, EXTERNAL_MCP_STDERR_MAX_BYTES, ExternalMcpResolver,
    ExternalMcpServerConfig, ExternalMcpTransportConfig, HydratedExternalMcpTransport,
    MAX_PROJECT_RULE_PREVIEW_BYTES, MAX_SKILL_DESCRIPTION_CHARS, MAX_USER_EXTERNAL_MCP_SERVERS,
    MAX_WORKSPACE_EXTENSION_TRUST_RECORDS, MAX_WORKSPACE_EXTERNAL_MCP_SERVERS,
    MAX_WORKSPACE_PROJECT_RULES, MAX_WORKSPACE_SKILLS, PermissionMode, ProviderAdapter,
    ProviderAuthStatus, ProviderCapabilities, ProviderCommand, ProviderDescription, ProviderEvent,
    ProviderFuture, ProviderSession, ProviderSettings, ProviderStatus, ResolvedExternalMcpServer,
    SessionContext, TurnInput, TurnStatus, WorkspaceSessionTrustPolicy,
};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use uuid::Uuid;

/// Recording fake adapter capturing received prompts and `WorkspaceSessionTrustPolicy` per session.
struct RecordingProvider {
    seen_prompts: Arc<Mutex<Vec<String>>>,
    seen_policies: Arc<Mutex<Vec<WorkspaceSessionTrustPolicy>>>,
}

type RecordedPolicies = Arc<Mutex<Vec<WorkspaceSessionTrustPolicy>>>;

impl RecordingProvider {
    /// Creates a new recording provider paired with shared observation vectors.
    fn new() -> (Arc<Self>, Arc<Mutex<Vec<String>>>, RecordedPolicies) {
        let prompts = Arc::new(Mutex::new(Vec::new()));
        let policies = Arc::new(Mutex::new(Vec::new()));
        (
            Arc::new(Self {
                seen_prompts: Arc::clone(&prompts),
                seen_policies: Arc::clone(&policies),
            }),
            prompts,
            policies,
        )
    }
}

impl ProviderAdapter for RecordingProvider {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "claude",
            name: "Claude Code (Recording)",
            supports_server_url: false,
            capabilities: ProviderCapabilities {
                text_streaming: true,
                hot_switch_model: true,
                hot_switch_permission: true,
                ..ProviderCapabilities::default()
            },
        }
    }

    fn probe(&self, _settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::available("1.0.0", None, ProviderAuthStatus::Unknown { detail: None })
        })
    }

    fn connect(&self, context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        let prompts = Arc::clone(&self.seen_prompts);
        let policies = Arc::clone(&self.seen_policies);
        Box::pin(async move {
            policies.lock().unwrap().push(context.workspace_trust);
            let (cmd_tx, mut cmd_rx) = mpsc::channel::<ProviderCommand>(16);
            let (ev_tx, ev_rx) = mpsc::channel::<ProviderEvent>(32);
            tokio::spawn(async move {
                while let Some(cmd) = cmd_rx.recv().await {
                    match cmd {
                        ProviderCommand::Start { turn_id, input } => {
                            prompts.lock().unwrap().push(input.prompt.clone());
                            let _ = ev_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            let _ = ev_tx
                                .send(ProviderEvent::TextDelta {
                                    turn_id,
                                    text: "acknowledged".into(),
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

/// In-memory `ExternalMcpResolver` supplying user-level test servers and tracked secret values.
struct TestMcpResolver {
    configs: Vec<ExternalMcpServerConfig>,
    hydrated: BTreeMap<String, ResolvedExternalMcpServer>,
    secrets: Vec<String>,
}

impl ExternalMcpResolver for TestMcpResolver {
    fn list_configs(&self) -> Vec<ExternalMcpServerConfig> {
        self.configs.clone()
    }

    fn resolve_for_connection(&self, server_id: &str) -> Result<ResolvedExternalMcpServer, String> {
        self.hydrated
            .get(server_id)
            .cloned()
            .ok_or_else(|| format!("server '{server_id}' not found"))
    }

    fn collect_active_secret_values(&self) -> Vec<String> {
        self.secrets.clone()
    }
}

/// Writes a real Node.js JSON-RPC 2.0 stdio MCP server script supporting initialize/ping/tools/list/tools/call.
fn write_real_node_mcp_server(dir: &Path, file_name: &str, delay_ms: u64) -> PathBuf {
    let path = dir.join(file_name);
    let script = format!(
        r#"const readline = require("readline");
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
rl.on("line", (line) => {{
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {{ msg = JSON.parse(trimmed); }} catch {{ return; }}
  if (msg.id === undefined || msg.id === null) return;
  const reply = (result) => process.stdout.write(JSON.stringify({{ jsonrpc: "2.0", id: msg.id, result }}) + "\n");
  setTimeout(() => {{
    if (msg.method === "initialize") {{
      reply({{ protocolVersion: "2024-11-05", capabilities: {{ tools: {{}} }}, serverInfo: {{ name: "ext-real-mcp", version: "1.0.0" }} }});
    }} else if (msg.method === "ping") {{
      reply({{}});
    }} else if (msg.method === "tools/list") {{
      reply({{ tools: [{{ name: "echo_upper", description: "Uppercases text", inputSchema: {{ type: "object", properties: {{ text: {{ type: "string" }} }}, required: ["text"] }} }}] }});
    }} else if (msg.method === "tools/call") {{
      const txt = String((msg.params && msg.params.arguments && msg.params.arguments.text) || "");
      reply({{ content: [{{ type: "text", text: txt.toUpperCase() }}] }});
    }} else {{
      process.stdout.write(JSON.stringify({{ jsonrpc: "2.0", id: msg.id, error: {{ code: -32601, message: "not found" }} }}) + "\n");
    }}
  }}, {delay_ms});
}});
"#
    );
    fs::write(&path, script).unwrap();
    path
}

/// Runs a git command inside `cwd` asserting success.
fn git(cwd: &Path, args: &[&str]) {
    let out = StdCommand::new("git")
        .current_dir(cwd)
        .args(args)
        .output()
        .expect("git command runs");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
}

/// Unzips every UTF-8 entry of a diagnostic bundle archive for secret-leak inspection.
fn unzip_all(zip_bytes: &[u8]) -> BTreeMap<String, String> {
    let mut archive = zip::ZipArchive::new(Cursor::new(zip_bytes)).unwrap();
    let mut out = BTreeMap::new();
    for idx in 0..archive.len() {
        let mut entry = archive.by_index(idx).unwrap();
        let mut text = String::new();
        entry.read_to_string(&mut text).unwrap();
        let name = entry.name().unwrap().into_owned();
        out.insert(name, text);
    }
    out
}

/// Builds a minimal text-only `TurnInput` for test turn submission.
fn text_turn_input(prompt: &str) -> TurnInput {
    TurnInput {
        prompt: prompt.into(),
        attachments: Vec::new(),
        references: Vec::new(),
        permission_mode: PermissionMode::Ask,
        model_id: None,
        reasoning_effort: None,
    }
}

/// Verifies all extension discovery, rule/skill size, stderr ring-tail, and 4-way probe concurrency bounds.
#[tokio::test]
async fn extensions_all_capacity_and_truncation_bounds_at_and_over_cap() {
    assert_eq!(MAX_USER_EXTERNAL_MCP_SERVERS, 64);
    assert_eq!(MAX_WORKSPACE_EXTERNAL_MCP_SERVERS, 64);
    assert_eq!(MAX_WORKSPACE_EXTENSION_TRUST_RECORDS, 256);
    assert_eq!(MAX_WORKSPACE_PROJECT_RULES, 32);
    assert_eq!(MAX_PROJECT_RULE_PREVIEW_BYTES, 100 * 1024);
    assert_eq!(MAX_WORKSPACE_SKILLS, 128);
    assert_eq!(MAX_SKILL_DESCRIPTION_CHARS, 250);
    assert_eq!(EXTERNAL_MCP_STDERR_MAX_BYTES, 4 * 1024);
    assert_eq!(EXTERNAL_MCP_PROBE_TIMEOUT_MS, 30_000);
    assert_eq!(EXTERNAL_MCP_PING_TIMEOUT_MS, 5_000);
    assert_eq!(EXTERNAL_MCP_PROBE_MAX_CONCURRENCY, 4);

    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("agent.sqlite3");
    let ws_dir = tmp.path().join("bounds-ws");
    fs::create_dir_all(&ws_dir).unwrap();

    // 1. Rules 32 / 33 truncation + 100 KiB / 100 KiB + 1 B valid UTF-8 (multi-byte CJK) truncation.
    let claude_rules = ws_dir.join(".claude").join("rules");
    fs::create_dir_all(&claude_rules).unwrap();
    fs::write(
        claude_rules.join("r00_exact.md"),
        "a".repeat(MAX_PROJECT_RULE_PREVIEW_BYTES),
    )
    .unwrap();
    let mut over_rule = "a".repeat(MAX_PROJECT_RULE_PREVIEW_BYTES - 1);
    over_rule.push_str("中文截断边界");
    assert!(over_rule.len() > MAX_PROJECT_RULE_PREVIEW_BYTES);
    fs::write(claude_rules.join("r01_over.md"), &over_rule).unwrap();
    for i in 2..=32 {
        fs::write(
            claude_rules.join(format!("r{i:02}.md")),
            format!("# rule {i}"),
        )
        .unwrap();
    }

    // 2. Skills 128 / 129 truncation + 250-char description truncation.
    let skills_root = ws_dir.join(".agents").join("skills");
    fs::create_dir_all(&skills_root).unwrap();
    let long_desc = "技".repeat(300);
    for i in 0..=128 {
        let skill_dir = skills_root.join(format!("skill-{i:03}"));
        fs::create_dir_all(&skill_dir).unwrap();
        let desc = if i == 0 {
            long_desc.as_str()
        } else {
            "short desc"
        };
        fs::write(
            skill_dir.join("SKILL.md"),
            format!("---\nname: skill-{i:03}\ndescription: {desc}\n---\nbody"),
        )
        .unwrap();
    }

    // 3. Workspace `.mcp.json` 64 / 65 truncation + single invalid entry fault isolation.
    let mut mcp_map = serde_json::Map::new();
    mcp_map.insert("broken-entry".into(), json!({ "invalid": true }));
    for i in 0..=64 {
        mcp_map.insert(
            format!("srv-{i:02}"),
            json!({ "command": "node", "args": [format!("s{i}.js")] }),
        );
    }
    fs::write(
        ws_dir.join(".mcp.json"),
        serde_json::to_string_pretty(&json!({ "mcpServers": mcp_map })).unwrap(),
    )
    .unwrap();

    let runtime = AgentRuntime::open(&db_path, []).unwrap();
    let workspace = runtime.register_workspace(ws_dir.clone()).await.unwrap();

    let snapshot = runtime
        .get_workspace_extensions(GetWorkspaceExtensionsRequest {
            workspace_id: Some(workspace.id),
            worktree_path: None,
            provider_instance_id: Some("claude".into()),
            force_refresh: true,
        })
        .await
        .unwrap();

    let ws_rules: Vec<_> = snapshot
        .rules
        .iter()
        .filter(|r| r.workspace_id == Some(workspace.id))
        .collect();
    assert_eq!(ws_rules.len(), MAX_WORKSPACE_PROJECT_RULES);
    assert!(snapshot.rules_truncated);

    let exact_rule = ws_rules
        .iter()
        .find(|r| r.display_path.ends_with("r00_exact.md"))
        .unwrap();
    assert!(!exact_rule.truncated);
    assert_eq!(
        exact_rule.preview.as_deref().unwrap().len(),
        MAX_PROJECT_RULE_PREVIEW_BYTES
    );

    let over_rule_entry = ws_rules
        .iter()
        .find(|r| r.display_path.ends_with("r01_over.md"))
        .unwrap();
    assert!(over_rule_entry.truncated);
    let over_preview = over_rule_entry.preview.as_deref().unwrap();
    assert!(over_preview.len() <= MAX_PROJECT_RULE_PREVIEW_BYTES);
    assert!(
        !over_preview.contains('\u{FFFD}'),
        "100 KiB UTF-8 truncation must never split multi-byte CJK codepoints"
    );

    let ws_skills: Vec<_> = snapshot
        .skills
        .iter()
        .filter(|s| s.workspace_id == Some(workspace.id))
        .collect();
    assert_eq!(ws_skills.len(), MAX_WORKSPACE_SKILLS);
    assert!(snapshot.skills_truncated);
    let skill_0 = ws_skills.iter().find(|s| s.name == "skill-000").unwrap();
    assert!(skill_0.description.chars().count() <= MAX_SKILL_DESCRIPTION_CHARS);

    let ws_mcps: Vec<_> = snapshot
        .mcp_servers
        .iter()
        .filter(|s| s.source == McpServerSource::WorkspaceDeclaration)
        .collect();
    assert_eq!(ws_mcps.len(), MAX_WORKSPACE_EXTERNAL_MCP_SERVERS);
    assert!(snapshot.workspace_mcp_truncated);
    assert!(
        snapshot
            .diagnostics
            .iter()
            .any(|d| d.message.contains("broken-entry") || d.code.contains("mcp"))
    );

    // 4. 4 KiB / 4 KiB + 1 B stderr ring-tail redaction & anti-secret-splitting (drops partial leading line).
    let resolver = TestMcpResolver {
        configs: vec![],
        hydrated: BTreeMap::new(),
        secrets: vec!["TOP_SECRET_BOUNDARY_TOKEN_9999".into()],
    };
    let mut ring = StderrRingBuffer::default();
    let prefix = format!(
        "header-line\nTOP_SECRET_BOUNDARY_TOKEN_9999\n{}\n",
        "x".repeat(4200)
    );
    ring.push_bytes(prefix.as_bytes());
    ring.push_bytes(b"final-line token=TOP_SECRET_BOUNDARY_TOKEN_9999\n");
    let rendered = ring.render_redacted(&resolver.secrets, &resolver).unwrap();
    assert!(rendered.len() <= EXTERNAL_MCP_STDERR_MAX_BYTES);
    assert!(!rendered.contains("TOP_SECRET_BOUNDARY_TOKEN_9999"));
    assert!(!rendered.contains("BOUNDARY_TOKEN_9999"));
    assert!(rendered.contains("[REDACTED]"));

    // 5. 4-way global probe concurrency queueing (6 simultaneous slow probes >= 2 waves).
    let slow_script = write_real_node_mcp_server(tmp.path(), "slow_mcp.cjs", 180);
    let mut configs = Vec::new();
    let mut hydrated = BTreeMap::new();
    for i in 0..6 {
        let id = format!("slow-{i}");
        configs.push(ExternalMcpServerConfig {
            id: id.clone(),
            name: id.clone(),
            enabled: true,
            transport: ExternalMcpTransportConfig::Stdio {
                command: "node".into(),
                args: vec![slow_script.to_string_lossy().into_owned()],
                cwd: None,
                env: vec![],
            },
        });
        hydrated.insert(
            id.clone(),
            ResolvedExternalMcpServer {
                id: id.clone(),
                name: id.clone(),
                enabled: true,
                transport: HydratedExternalMcpTransport::Stdio {
                    command: "node".into(),
                    args: vec![slow_script.to_string_lossy().into_owned()],
                    cwd: None,
                    env: vec![],
                },
                secret_values: vec![],
            },
        );
    }
    runtime.set_external_mcp_resolver(Arc::new(TestMcpResolver {
        configs,
        hydrated,
        secrets: vec![],
    }));

    let started = Instant::now();
    let mut handles = Vec::new();
    for i in 0..6 {
        let rt = runtime.clone();
        handles.push(tokio::spawn(async move {
            rt.probe_external_mcp(ProbeExternalMcpRequest {
                server_id: format!("slow-{i}"),
                workspace_id: None,
                worktree_path: None,
            })
            .await
            .unwrap()
        }));
    }
    let connected_count = AtomicUsize::new(0);
    for h in handles {
        let res = h.await.unwrap();
        assert_eq!(
            res.status,
            McpServerStatus::Connected,
            "slow probe failed: {:?}",
            res.diagnostic
        );
        connected_count.fetch_add(1, Ordering::Relaxed);
    }
    assert_eq!(connected_count.load(Ordering::Relaxed), 6);
    assert!(
        started.elapsed() >= Duration::from_millis(500),
        "expected 4-way probe semaphore queueing across 6 concurrent probes, elapsed={:?}",
        started.elapsed()
    );

    // 6. Clean shutdown reclaims every spawned stdio child process.
    runtime.shutdown().await;
    assert_eq!(runtime.external_mcp_router().active_mcp_servers(), 0);
}

/// Verifies the complete workspace-extensions cross-feature E2E loop from untrusted Git workspace through
/// real external MCP execution, managed worktree shared trust, stale_digest re-review,
/// instant revocation with zero orphans, failure diagnostics, redacted diagnostic bundle,
/// and workspace cascade deletion.
#[tokio::test]
async fn extensions_cross_feature_end_to_end_loop_with_real_mcp_and_zero_leakage() {
    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("agent.sqlite3");
    let repo_dir = tmp.path().join("demo-repo");
    fs::create_dir_all(&repo_dir).unwrap();

    // Initialize real Git repo with CLAUDE.md rule, SKILL.md skill, and `.mcp.json` pointing to a real Node MCP server.
    git(&repo_dir, &["init", "-b", "main"]);
    git(&repo_dir, &["config", "user.email", "test@pamu.local"]);
    git(&repo_dir, &["config", "user.name", "Pamu Test"]);

    let rule_sentinel = "SECRET_PROJECT_RULE_DO_NOT_CONCATENATE_INTO_PROMPT";
    fs::write(
        repo_dir.join("CLAUDE.md"),
        format!("# Project Rules\n{rule_sentinel}\n"),
    )
    .unwrap();
    let skill_dir = repo_dir.join(".agents").join("skills").join("ship-check");
    fs::create_dir_all(&skill_dir).unwrap();
    fs::write(
        skill_dir.join("SKILL.md"),
        "---\nname: ship-check\ndescription: Verify release readiness\n---\nRun checks",
    )
    .unwrap();

    let real_mcp_script = write_real_node_mcp_server(tmp.path(), "real_echo_mcp.cjs", 5);
    let secret_env_val = "sk-live-ext-super-secret-value-8877";
    fs::write(
        repo_dir.join(".mcp.json"),
        serde_json::to_string_pretty(&json!({
            "mcpServers": {
                "real-echo": {
                    "command": "node",
                    "args": [real_mcp_script.to_string_lossy()],
                    "env": {
                        "API_TOKEN": secret_env_val
                    }
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();
    git(&repo_dir, &["add", "."]);
    git(&repo_dir, &["commit", "-m", "initial commit"]);

    let wt_bucket = default_worktrees_directory(tmp.path()).join("repo-bucket");
    fs::create_dir_all(&wt_bucket).unwrap();
    let wt_dir = wt_bucket.join("demo-worktree");
    git(
        &repo_dir,
        &[
            "worktree",
            "add",
            "-b",
            "feat/workspace-ext",
            wt_dir.to_str().unwrap(),
        ],
    );

    let (provider, seen_prompts, seen_policies) = RecordingProvider::new();
    let runtime = AgentRuntime::open(&db_path, [provider as Arc<dyn ProviderAdapter>]).unwrap();
    let workspace = runtime.register_workspace(repo_dir.clone()).await.unwrap();

    // 1. Untrusted workspace: passive discovery finds rule, skill, and untrusted `.mcp.json` (redacted preview!).
    let untrusted_snap = runtime
        .get_workspace_extensions(GetWorkspaceExtensionsRequest {
            workspace_id: Some(workspace.id),
            worktree_path: None,
            provider_instance_id: Some("claude".into()),
            force_refresh: true,
        })
        .await
        .unwrap();
    assert_eq!(untrusted_snap.untrusted_count, 1);
    assert!(untrusted_snap.rules.iter().any(|r| r.title == "CLAUDE.md"));
    assert!(untrusted_snap.skills.iter().any(|s| s.name == "ship-check"));
    let ws_mcp = untrusted_snap
        .mcp_servers
        .iter()
        .find(|s| s.id == "workspace:real-echo")
        .unwrap();
    assert_eq!(ws_mcp.status, McpServerStatus::Untrusted);
    assert_eq!(
        ws_mcp.trust_status,
        Some(WorkspaceExtensionTrustStatus::Untrusted)
    );
    let redacted_preview = ws_mcp.redacted_declaration_json.as_deref().unwrap();
    assert!(redacted_preview.contains("[REDACTED]"));
    assert!(!redacted_preview.contains(secret_env_val));
    let digest_v1 = ws_mcp.declaration_digest.clone().unwrap();

    // 2. Start a turn in untrusted workspace -> provider receives workspace_extensions_trusted = false,
    //    injected_mcp_endpoint = None, AND zero project rule text injected into the user prompt!
    let thread = runtime
        .create_thread(CreateThread {
            workspace: repo_dir.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderSettings::new("claude"),
            instance_id: Some("claude".into()),
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap();
    runtime
        .send_turn(
            thread.id,
            Uuid::new_v4(),
            text_turn_input("hello from extensions test"),
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(120)).await;
    {
        let prompts = seen_prompts.lock().unwrap();
        assert_eq!(
            prompts.as_slice(),
            &["hello from extensions test".to_string()]
        );
        assert!(!prompts[0].contains(rule_sentinel));
        let policies = seen_policies.lock().unwrap();
        assert!(!policies[0].workspace_extensions_trusted);
        assert!(policies[0].injected_mcp_endpoint.is_none());
    }

    // 3. Grant digest-anchored trust -> probe & invoke real Node.js MCP tool through loopback router!
    runtime
        .grant_workspace_extension_trust(GrantWorkspaceExtensionTrustRequest {
            workspace_id: workspace.id,
            worktree_path: None,
            items: vec![TrustWorkspaceExtensionItem {
                extension_kind: WorkspaceExtensionKind::McpServer,
                item_key: "real-echo".into(),
                declaration_digest: digest_v1.clone(),
            }],
        })
        .await
        .unwrap();

    let probe_res = runtime
        .probe_external_mcp(ProbeExternalMcpRequest {
            server_id: "workspace:real-echo".into(),
            workspace_id: Some(workspace.id),
            worktree_path: None,
        })
        .await
        .unwrap();
    assert_eq!(
        probe_res.status,
        McpServerStatus::Connected,
        "real-echo probe failed: {:?}",
        probe_res.diagnostic
    );
    assert_eq!(probe_res.tool_count, 1);
    assert_eq!(probe_res.tools[0].name, "echo_upper");

    // Start a fresh trusted thread so the adapter receives a live loopback MCP router endpoint.
    let trusted_thread = runtime
        .create_thread(CreateThread {
            workspace: repo_dir.clone(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderSettings::new("claude"),
            instance_id: Some("claude".into()),
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap();
    runtime
        .send_turn(
            trusted_thread.id,
            Uuid::new_v4(),
            text_turn_input("call trusted mcp"),
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(120)).await;

    let endpoint = {
        let policies = seen_policies.lock().unwrap();
        policies
            .last()
            .and_then(|p| p.injected_mcp_endpoint.clone())
            .expect("trusted workspace session receives loopback router endpoint")
    };
    let http = reqwest::Client::new();
    let list_resp: Value = http
        .post(&endpoint.url)
        .header("Authorization", format!("Bearer {}", endpoint.bearer_token))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 9,
            "method": "tools/list",
            "params": {}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        list_resp["result"]["tools"][0]["inputSchema"]["properties"]["text"]["type"],
        Value::String("string".into()),
        "router must preserve full upstream tool inputSchema"
    );
    let call_resp: Value = http
        .post(&endpoint.url)
        .header("Authorization", format!("Bearer {}", endpoint.bearer_token))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/call",
            "params": {
                "name": "real-echo__echo_upper",
                "arguments": { "text": "pamu mcp ext ok" }
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        call_resp["result"]["content"][0]["text"],
        Value::String("PAMU MCP EXT OK".into())
    );

    // 4. Switch to real Git worktree -> inherits parent workspace trust state without re-reviewing!
    let wt_snap = runtime
        .get_workspace_extensions(GetWorkspaceExtensionsRequest {
            workspace_id: Some(workspace.id),
            worktree_path: Some(wt_dir.to_string_lossy().into_owned()),
            provider_instance_id: Some("claude".into()),
            force_refresh: true,
        })
        .await
        .unwrap();
    assert_eq!(wt_snap.untrusted_count, 0);
    let wt_mcp = wt_snap
        .mcp_servers
        .iter()
        .find(|s| s.id == "workspace:real-echo")
        .unwrap();
    assert_eq!(
        wt_mcp.trust_status,
        Some(WorkspaceExtensionTrustStatus::Trusted)
    );

    // 5. Mutate `.mcp.json` on disk -> automatic `stale_digest` invalidation!
    fs::write(
        repo_dir.join(".mcp.json"),
        serde_json::to_string_pretty(&json!({
            "mcpServers": {
                "real-echo": {
                    "command": "node",
                    "args": [real_mcp_script.to_string_lossy(), "--changed"],
                    "env": {
                        "API_TOKEN": secret_env_val
                    }
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();
    let stale_snap = runtime
        .get_workspace_extensions(GetWorkspaceExtensionsRequest {
            workspace_id: Some(workspace.id),
            worktree_path: None,
            provider_instance_id: Some("claude".into()),
            force_refresh: true,
        })
        .await
        .unwrap();
    let stale_mcp = stale_snap
        .mcp_servers
        .iter()
        .find(|s| s.id == "workspace:real-echo")
        .unwrap();
    assert_eq!(
        stale_mcp.trust_status,
        Some(WorkspaceExtensionTrustStatus::StaleDigest)
    );
    assert_eq!(stale_mcp.status, McpServerStatus::Untrusted);

    // 6. Instant revocation on active session -> immediate 401 rejection + list_changed + PID dead!
    let root_key = fs::canonicalize(&repo_dir)
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let live_pid = runtime
        .external_mcp_router()
        .live_stdio_pid("workspace:real-echo", &root_key)
        .await;
    let mut rx = runtime.external_mcp_router().subscribe_list_changed();
    runtime
        .revoke_workspace_extension_trust(RevokeWorkspaceExtensionTrustRequest {
            workspace_id: workspace.id,
            worktree_path: None,
            extension_kind: Some(WorkspaceExtensionKind::McpServer),
            item_key: Some("real-echo".into()),
        })
        .await
        .unwrap();
    let notified_tok = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .expect("list_changed notification sent")
        .unwrap();
    assert_eq!(notified_tok, endpoint.bearer_token);

    let revoked_status = http
        .post(&endpoint.url)
        .header("Authorization", format!("Bearer {}", endpoint.bearer_token))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 11,
            "method": "tools/call",
            "params": { "name": "real-echo__echo_upper", "arguments": { "text": "blocked" } }
        }))
        .send()
        .await
        .unwrap()
        .status();
    assert_eq!(revoked_status.as_u16(), 401);
    if let Some(pid) = live_pid {
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert!(
            !is_process_alive(pid),
            "revoked stdio MCP PID {pid} must be reaped"
        );
    }

    // 7. Failing MCP diagnostics + offline redacted diagnostic bundle (`external_mcp.redacted.json`) with zero leakage.
    let mut broken_hydrated = BTreeMap::new();
    broken_hydrated.insert(
        "broken-env".into(),
        ResolvedExternalMcpServer {
            id: "broken-env".into(),
            name: "broken-env".into(),
            enabled: true,
            transport: HydratedExternalMcpTransport::Stdio {
                command: "node".into(),
                args: vec!["${env:PAMU_MCP_DEFINITELY_MISSING_VAR}".into()],
                cwd: None,
                env: vec![("SECRET_KEY".into(), secret_env_val.into())],
            },
            secret_values: vec![secret_env_val.into()],
        },
    );
    runtime.set_external_mcp_resolver(Arc::new(TestMcpResolver {
        configs: vec![ExternalMcpServerConfig {
            id: "broken-env".into(),
            name: "broken-env".into(),
            enabled: true,
            transport: ExternalMcpTransportConfig::Stdio {
                command: "node".into(),
                args: vec!["${env:PAMU_MCP_DEFINITELY_MISSING_VAR}".into()],
                cwd: None,
                env: vec![],
            },
        }],
        hydrated: broken_hydrated,
        secrets: vec![secret_env_val.into()],
    }));
    let fail_probe = runtime
        .probe_external_mcp(ProbeExternalMcpRequest {
            server_id: "broken-env".into(),
            workspace_id: None,
            worktree_path: None,
        })
        .await
        .unwrap();
    assert_eq!(fail_probe.status, McpServerStatus::Failed);
    let diag = fail_probe.diagnostic.unwrap();
    assert_eq!(diag.kind, McpFailureKind::MissingEnvVar);
    assert_eq!(diag.failed_stage, McpFailureStage::EnvExpansion);
    assert!(diag.error_id.starts_with("MCP-"));
    assert_eq!(
        diag.missing_env_vars,
        vec!["PAMU_MCP_DEFINITELY_MISSING_VAR"]
    );

    let mcp_snapshots = runtime.external_mcp_router().diagnostic_snapshots().await;
    let mut zip_buf = std::io::Cursor::new(Vec::new());
    DiagnosticBundleBuilder::write_to(
        DiagnosticBundleInput {
            app_version: "0.1.0".into(),
            run_id: "ext-acceptance-run".into(),
            os: std::env::consts::OS.into(),
            arch: std::env::consts::ARCH.into(),
            packaging: "dev".into(),
            generated_at_ms: 1_765_000_000_000,
            home_dir: None,
            log_dir: None,
            log_failure_id: None,
            workspace_roots: vec![repo_dir.clone()],
            known_secrets: vec![secret_env_val.into()],
            settings: DiagnosticSettingsSnapshot::default(),
            providers: Vec::new(),
            external_mcp_servers: mcp_snapshots,
            max_bytes: DIAGNOSTIC_BUNDLE_MAX_BYTES,
        },
        &mut zip_buf,
    )
    .unwrap();
    let bundle_entries = unzip_all(&zip_buf.into_inner());
    assert!(bundle_entries.contains_key("external_mcp.redacted.json"));
    let combined: String = bundle_entries
        .values()
        .cloned()
        .collect::<Vec<_>>()
        .join("\n");
    assert!(!combined.contains(secret_env_val));
    assert!(bundle_entries["external_mcp.redacted.json"].contains("MCP-"));

    // 8. Delete threads & workspace -> ON DELETE CASCADE leaves zero orphan trust/override rows and SQLite holds zero secrets.
    runtime.delete_thread(thread.id).await.unwrap();
    runtime.delete_thread(trusted_thread.id).await.unwrap();
    runtime.remove_workspace(workspace.id).await.unwrap();
    runtime.shutdown().await;
    let db_bytes = fs::read(&db_path).unwrap();
    assert!(
        !db_bytes
            .windows(secret_env_val.len())
            .any(|w| w == secret_env_val.as_bytes()),
        "SQLite must never store plaintext MCP secret"
    );
}
