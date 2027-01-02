//! Unit tests for the generic ACP adapter catalog, flavor policy, and permission handling.
#![expect(
    clippy::too_many_lines,
    reason = "test suites and Tauri IPC builder assemble long declarative fixtures or registrations"
)]

mod catalog {
    use pamu_provider_api::{AcpInstanceConfig, ModelInfo, ProviderConfig, ProviderLaunchSpec};

    use crate::catalog::*;

    /// Verifies generic ACP custom models are merged case-insensitively without duplicating discovered models.
    #[test]
    fn merges_generic_acp_custom_models_deduplicated() {
        let mut models = vec![ModelInfo {
            id: "gemini-2.5-pro".into(),
            display_name: "Gemini 2.5 Pro".into(),
            description: None,
            supports_vision: true,
            supports_tools: None,
            effort_levels: vec!["high".into()],
            default_effort: Some("high".into()),
            context_window: None,
        }];
        let settings = ProviderLaunchSpec {
            provider: "acp".into(),
            provider_config: Some(ProviderConfig::Acp(AcpInstanceConfig {
                custom_models: vec![
                    pamu_provider_api::CustomModelConfig {
                        id: "GEMINI-2.5-PRO".into(),
                        ..Default::default()
                    },
                    pamu_provider_api::CustomModelConfig {
                        id: "  custom-acp-model  ".into(),
                        ..Default::default()
                    },
                    pamu_provider_api::CustomModelConfig {
                        id: "custom-acp-model".into(),
                        ..Default::default()
                    },
                    pamu_provider_api::CustomModelConfig {
                        id: "   ".into(),
                        ..Default::default()
                    },
                ],
                ..AcpInstanceConfig::default()
            })),
            ..ProviderLaunchSpec::default()
        };

        pamu_adapter_support::models::merge_custom_models(
            &mut models,
            acp_custom_models(&settings),
        );
        let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["gemini-2.5-pro", "custom-acp-model"]);
    }
}

mod flavor {
    use agent_client_protocol::v1::schema::{
        AgentCapabilities, SessionCapabilities, SessionForkCapabilities, SessionListCapabilities,
    };
    use pamu_provider_api::{ProviderUnavailableKind, SlashCommandInfo, SlashCommandSource};

    use crate::flavor::{local::probe_via_initialize, *};

    /// Verifies `negotiate_initialize_capabilities` honestly gates `fork_session` and `list_native_sessions`
    /// on ACP `initialize` capabilities and requires `resume`/`load_session` before enabling session listing.
    #[test]
    fn negotiate_initialize_capabilities_reflects_acp_fork_and_list_support() {
        let bare = negotiate_initialize_capabilities(
            GENERIC_ACP_BASELINE_CAPABILITIES,
            &AgentCapabilities::default(),
        );
        assert!(!bare.compact);
        assert!(!bare.fork_session);
        assert!(!bare.fork_at_turn);
        assert!(!bare.list_native_sessions);
        assert!(!bare.subagents);
        assert!(!bare.subagent_cancel);
        assert!(!bare.context_usage);

        // Advertising `session.list` without `load_session`/`resume` must NOT claim `list_native_sessions`.
        let list_without_resume = AgentCapabilities::default().session_capabilities(
            SessionCapabilities::default().list(Some(SessionListCapabilities::default())),
        );
        let negotiated_no_resume = negotiate_initialize_capabilities(
            GENERIC_ACP_BASELINE_CAPABILITIES,
            &list_without_resume,
        );
        assert!(!negotiated_no_resume.resume);
        assert!(!negotiated_no_resume.list_native_sessions);

        // Advertising both `load_session` + `session.list` + `session.fork` enables both flags honestly.
        let full = AgentCapabilities::default()
            .load_session(true)
            .session_capabilities(
                SessionCapabilities::default()
                    .list(Some(SessionListCapabilities::default()))
                    .fork(Some(SessionForkCapabilities::default())),
            );
        let negotiated =
            negotiate_initialize_capabilities(GENERIC_ACP_BASELINE_CAPABILITIES, &full);
        assert!(negotiated.resume);
        assert!(negotiated.list_native_sessions);
        assert!(negotiated.fork_session);
        assert!(!negotiated.fork_at_turn);
    }

    /// Verifies `refine_capabilities_with_slash_commands` opens `compact` only when `/compact` is advertised.
    #[test]
    fn refine_capabilities_with_slash_commands_gates_compaction_honestly() {
        let base = GENERIC_ACP_BASELINE_CAPABILITIES;
        let unrelated = refine_capabilities_with_slash_commands(
            base,
            &[SlashCommandInfo {
                name: "help".into(),
                description: None,
                argument_hint: None,
                source: SlashCommandSource::Native,
            }],
        );
        assert!(unrelated.slash_commands);
        assert!(!unrelated.compact);
        assert!(!unrelated.compact_custom_instructions);

        let with_compact = refine_capabilities_with_slash_commands(
            base,
            &[SlashCommandInfo {
                name: "/compact".into(),
                description: Some("Compact conversation".into()),
                argument_hint: Some("[instructions]".into()),
                source: SlashCommandSource::Native,
            }],
        );
        assert!(with_compact.slash_commands);
        assert!(with_compact.compact);
        assert!(with_compact.compact_custom_instructions);
    }

    /// Verifies that subprocess launch failures during generic ACP handshake probing preserve
    /// `ProviderUnavailableKind::LaunchFailed` rather than collapsing to `Other`.
    #[tokio::test]
    async fn probe_via_initialize_reports_launch_failed_when_executable_cannot_spawn() {
        let missing =
            std::env::temp_dir().join(format!("pamu-acp-missing-probe-{}", std::process::id()));
        let resolved = ResolvedAcpCommand {
            executable: missing,
            args: Vec::new(),
            env_set: Vec::new(),
            env_remove: Vec::new(),
            temp_guard: None,
        };
        let secrets = vec!["dummy-probe-secret".to_string()];
        let error = probe_via_initialize(
            &resolved,
            GenericLocalFlavor.baseline_capabilities(),
            crate::default_handshake_timeout(),
            &secrets,
        )
        .await
        .expect_err("missing executable must fail to launch");
        assert_eq!(error.kind, ProviderUnavailableKind::LaunchFailed);
    }

    /// Verifies ACP short-lived probe and authenticate RPC error paths redact `secret_values` from stderr.
    #[tokio::test]
    async fn acp_ephemeral_probe_and_authenticate_redact_secrets_in_stderr() {
        let node = pamu_platform::process::resolve_executable(
            "node",
            None,
            pamu_platform::process::native_entry,
        )
        .expect("node executable must be available");
        let secret = "acp-top-secret-token-987654";
        let resolved = ResolvedAcpCommand {
            executable: node,
            args: vec![
                "-e".into(),
                format!(
                    "process.stderr.write('fatal auth error Bearer {secret}\\n', () => process.exit(1));"
                ),
            ],
            env_set: Vec::new(),
            env_remove: Vec::new(),
            temp_guard: None,
        };
        let secrets = vec![secret.to_string()];

        let probe_err = probe_via_initialize(
            &resolved,
            GenericLocalFlavor.baseline_capabilities(),
            crate::default_handshake_timeout(),
            &secrets,
        )
        .await
        .expect_err("crashing probe must fail");
        assert!(
            probe_err.message.contains("[REDACTED]"),
            "expected [REDACTED] in probe error: {}",
            probe_err.message
        );
        assert!(
            !probe_err.message.contains(secret),
            "secret leaked in probe error: {}",
            probe_err.message
        );

        let auth_err = authenticate_via_acp(
            &resolved,
            "api-key",
            crate::default_handshake_timeout(),
            &secrets,
        )
        .await
        .expect_err("crashing authenticate must fail");
        let auth_msg = auth_err.to_string();
        assert!(
            auth_msg.contains("[REDACTED]"),
            "expected [REDACTED] in authenticate error: {auth_msg}"
        );
        assert!(
            !auth_msg.contains(secret),
            "secret leaked in authenticate error: {auth_msg}"
        );
    }
}

mod policy {
    use std::{
        fs,
        path::{Path, PathBuf},
    };

    use agent_client_protocol::v1::schema::{
        self, PermissionOption, PermissionOptionKind, RequestPermissionRequest,
    };
    use pamu_provider_api::PermissionMode;

    use crate::policy::*;

    /// Creates a dangling file/dir symlink or Windows junction pointing to an out-of-workspace missing target.
    fn create_dangling_escape_link(workspace: &Path, outside_missing: &Path) -> Option<PathBuf> {
        let link_path = workspace.join("escape");
        #[cfg(unix)]
        {
            if std::os::unix::fs::symlink(outside_missing, &link_path).is_ok() {
                return Some(link_path);
            }
            None
        }
        #[cfg(windows)]
        {
            if std::os::windows::fs::symlink_file(outside_missing, &link_path).is_ok() {
                return Some(link_path);
            }
            // Fallback for Windows environments without Developer Mode symlink privilege:
            // create a directory junction to an external directory and then delete the target so it dangles.
            let outside_dir = outside_missing.parent()?.join("dangling-target-dir");
            fs::create_dir_all(&outside_dir).ok()?;
            pamu_platform::process::create_windows_junction(&link_path, &outside_dir).ok()?;
            fs::remove_dir(&outside_dir).ok()?;
            Some(link_path)
        }
    }

    /// Verifies `auto_edit` rejects dangling symlinks/junctions pointing outside the workspace root
    /// while still permitting plain non-existent new files strictly inside the workspace.
    #[test]
    fn auto_edit_blocks_dangling_symlink_escape_outside_workspace() {
        use pamu_adapter_support::policy::is_path_within_canonical_root;
        let outer = tempfile::tempdir().unwrap();
        let workspace = outer.path().join("workspace");
        let outside = outer.path().join("outside");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&outside).unwrap();

        let canonical_root = dunce::canonicalize(&workspace).unwrap();

        // Plain new file under workspace is allowed.
        assert!(is_path_within_canonical_root(
            &canonical_root,
            Path::new("src/new_file.rs")
        ));
        // Parent traversal out of workspace is blocked.
        assert!(!is_path_within_canonical_root(
            &canonical_root,
            Path::new("src/../../outside/new.txt")
        ));

        let outside_missing = outside.join("new.txt");
        let escape_link = create_dangling_escape_link(&workspace, &outside_missing)
            .expect("expected dangling symlink or Windows junction to be created");

        // Writing directly to the dangling link or beneath it must NOT be treated as inside workspace.
        assert!(!is_path_within_canonical_root(
            &canonical_root,
            Path::new("escape")
        ));
        assert!(!is_path_within_canonical_root(
            &canonical_root,
            &escape_link
        ));
        assert!(!is_path_within_canonical_root(
            &canonical_root,
            Path::new("escape/nested.txt")
        ));

        // Verify full `evaluate_permission_request` in `AutoEdit` mode prompts instead of auto-allowing.
        let mut fields = schema::ToolCallUpdateFields::new();
        fields.kind = Some(schema::ToolKind::Edit);
        fields.locations = Some(vec![schema::ToolCallLocation::new(PathBuf::from("escape"))]);
        let tool_call = schema::ToolCallUpdate::new(schema::ToolCallId::from("edit-1"), fields);
        let request = RequestPermissionRequest::new(
            schema::SessionId::from("sess-1"),
            tool_call,
            vec![
                PermissionOption::new(
                    schema::PermissionOptionId::from("allow_once"),
                    "Allow",
                    PermissionOptionKind::AllowOnce,
                ),
                PermissionOption::new(
                    schema::PermissionOptionId::from("reject_once"),
                    "Reject",
                    PermissionOptionKind::RejectOnce,
                ),
            ],
        );
        let decision = evaluate_permission_request(PermissionMode::AutoEdit, &workspace, &request);
        assert_eq!(decision, GateDecision::PromptUser);
    }

    /// Verifies ACP/Antigravity sessions never inject an MCP router endpoint under default untrusted policy,
    /// Verifies ACP passes authorized external MCP servers natively by original name and filters
    /// HTTP/SSE transports strictly according to `mcp_capabilities`.
    #[test]
    fn acp_passes_authorized_external_mcp_servers_natively() {
        use agent_client_protocol::v1::schema::{AgentCapabilities, McpCapabilities, McpServer};
        use pamu_provider_api::{
            HydratedExternalMcpTransport, ResolvedExternalMcpServer, SessionMcpPolicy,
        };

        let untrusted = SessionMcpPolicy::default();
        let untrusted_built = crate::session_config::build_acp_mcp_servers_with_bridge(
            &untrusted,
            &AgentCapabilities::default(),
            None,
        );
        assert!(untrusted_built.servers.is_empty());
        assert!(untrusted_built.notices.is_empty());

        let authorized = SessionMcpPolicy {
            disabled_workspace_mcp_names: Vec::new(),
            native_mcp_json_names: Vec::new(),
            external_mcp_servers: vec![
                ResolvedExternalMcpServer {
                    id: "srv-stdio".into(),
                    name: "github".into(),
                    enabled: true,
                    transport: HydratedExternalMcpTransport::Stdio {
                        command: "npx".into(),
                        args: vec!["-y".into(), "@modelcontextprotocol/server-github".into()],
                        env: vec![pamu_provider_api::HydratedMcpEnvEntry::secret(
                            "GITHUB_TOKEN",
                            "ghp_secret",
                        )],
                    },
                    secret_values: vec!["ghp_secret".into()],
                },
                ResolvedExternalMcpServer {
                    id: "srv-http".into(),
                    name: "linear".into(),
                    enabled: true,
                    transport: HydratedExternalMcpTransport::StreamableHttp(
                        pamu_provider_api::HydratedExternalMcpRemoteTransport {
                            url: "https://mcp.linear.app/mcp".into(),
                            headers: vec![("X-Org".into(), "acme".into())],
                            bearer_token: Some("lin_tok".into()),
                        },
                    ),
                    secret_values: vec!["lin_tok".into()],
                },
                ResolvedExternalMcpServer {
                    id: "srv-sse".into(),
                    name: "legacy-sse".into(),
                    enabled: true,
                    transport: HydratedExternalMcpTransport::Sse(
                        pamu_provider_api::HydratedExternalMcpRemoteTransport {
                            url: "https://sse.example.com/events".into(),
                            headers: Vec::new(),
                            bearer_token: None,
                        },
                    ),
                    secret_values: Vec::new(),
                },
            ],
            external_mcp_fingerprint: "fp-1".into(),
            is_subagent: false,
        };

        let all_caps = AgentCapabilities::default()
            .mcp_capabilities(McpCapabilities::default().http(true).sse(true));
        let all_built =
            crate::session_config::build_acp_mcp_servers_with_bridge(&authorized, &all_caps, None);
        assert!(all_built.notices.is_empty());
        let all_servers = all_built.servers;
        assert_eq!(all_servers.len(), 3);
        assert!(matches!(&all_servers[0], McpServer::Stdio(s) if s.name == "github"));
        assert!(matches!(&all_servers[1], McpServer::Http(h) if h.name == "linear"));
        assert!(matches!(&all_servers[2], McpServer::Sse(s) if s.name == "legacy-sse"));

        let stdio_only_caps = AgentCapabilities::default();
        let stdio_built = crate::session_config::build_acp_mcp_servers_with_bridge(
            &authorized,
            &stdio_only_caps,
            None,
        );
        assert_eq!(stdio_built.servers.len(), 1);
        assert!(matches!(&stdio_built.servers[0], McpServer::Stdio(s) if s.name == "github"));
        assert_eq!(
            stdio_built.notices,
            vec![
                pamu_provider_api::ProviderNotice::ExternalMcpTransportUnsupported {
                    server_name: "linear".into(),
                    transport: "http".into(),
                },
                pamu_provider_api::ProviderNotice::ExternalMcpTransportUnsupported {
                    server_name: "legacy-sse".into(),
                    transport: "sse".into(),
                },
            ]
        );
    }

    #[test]
    fn acp_negotiates_external_mcp_capability_honestly() {
        use crate::flavor::{GENERIC_ACP_BASELINE_CAPABILITIES, negotiate_initialize_capabilities};
        use agent_client_protocol::v1::schema::{AgentCapabilities, McpCapabilities};

        // Default ACP v1 agent supports stdio MCP.
        let default_caps = negotiate_initialize_capabilities(
            GENERIC_ACP_BASELINE_CAPABILITIES,
            &AgentCapabilities::default(),
        );
        assert!(default_caps.external_mcp);

        // Explicit `_meta.externalMcp = false` disables external MCP when http/sse are false.
        let mut opt_out_meta = serde_json::Map::new();
        opt_out_meta.insert("externalMcp".into(), serde_json::Value::Bool(false));
        let opted_out = negotiate_initialize_capabilities(
            GENERIC_ACP_BASELINE_CAPABILITIES,
            &AgentCapabilities::default().meta(opt_out_meta),
        );
        assert!(!opted_out.external_mcp);

        // Explicit `mcpCapabilities._meta.stdio = false` also disables external MCP when http/sse are false.
        let mut mcp_meta = serde_json::Map::new();
        mcp_meta.insert("stdio".into(), serde_json::Value::Bool(false));
        let no_stdio = negotiate_initialize_capabilities(
            GENERIC_ACP_BASELINE_CAPABILITIES,
            &AgentCapabilities::default()
                .mcp_capabilities(McpCapabilities::default().meta(mcp_meta.clone())),
        );
        assert!(!no_stdio.external_mcp);

        // Advertising HTTP or SSE transport still enables external MCP even if stdio meta is false.
        let http_enabled = negotiate_initialize_capabilities(
            GENERIC_ACP_BASELINE_CAPABILITIES,
            &AgentCapabilities::default()
                .mcp_capabilities(McpCapabilities::default().http(true).meta(mcp_meta)),
        );
        assert!(http_enabled.external_mcp);
    }

    #[test]
    fn acp_usage_normalization_and_rate_limit_error_extraction() {
        use agent_client_protocol::v1::schema::{
            Cost, SessionUpdate, TokenUsage, Usage, UsageUpdate,
        };
        use serde_json::json;
        use uuid::Uuid;

        let mut turn = crate::events::Turn::new(Uuid::new_v4());
        let update = SessionUpdate::UsageUpdate(
            UsageUpdate::new(1_200, 128_000).cost(Cost::new(0.045, "USD")),
        );
        let events = crate::events::translate_update(&mut turn, update);
        assert!(matches!(
            events.first(),
            Some(pamu_provider_api::ProviderEvent::ContextUsageUpdated {
                usage,
                ..
            }) if usage.used_tokens == 1_200 && usage.max_tokens == Some(128_000)
        ));
        assert_eq!(turn.observed_cumulative_cost_usd, Some(0.045));

        let acp_usage = Usage::new(1_300)
            .input_tokens(1_000)
            .output_tokens(300)
            .cached_read_tokens(400)
            .thought_tokens(100);
        let token_events = crate::events::translate_update(
            &mut turn,
            SessionUpdate::TokenUsage(TokenUsage::new(acp_usage).model("gemini-2.5-pro")),
        );
        assert!(token_events.is_empty());
        let report = turn
            .observed_token_usage
            .into_report(None, Some(0.045))
            .expect("normalized acp usage");
        // Overlapping cache_read (400) subtracted from input (1000 -> 600), thought (100) from output (300 -> 200).
        assert_eq!(report.input_tokens, 600);
        assert_eq!(report.cache_read_tokens, 400);
        assert_eq!(report.output_tokens, 200);
        assert_eq!(report.reasoning_tokens, 100);
        assert_eq!(report.model_id.as_deref(), Some("gemini-2.5-pro"));
        assert_eq!(report.provider_reported_cost_usd, Some(0.045));

        // Partial payload omitting `output_tokens` must still subtract cached subsets from `input_tokens`.
        let mut partial_turn = crate::events::Turn::new(Uuid::new_v4());
        let partial_usage = Usage::new(1_000).input_tokens(700).cached_read_tokens(200);
        crate::events::translate_update(
            &mut partial_turn,
            SessionUpdate::TokenUsage(TokenUsage::new(partial_usage)),
        );
        let partial_report = partial_turn
            .observed_token_usage
            .into_report(None, None)
            .expect("partial acp usage");
        assert_eq!(partial_report.input_tokens, 500);
        assert_eq!(partial_report.cache_read_tokens, 200);
        assert_eq!(partial_report.output_tokens, 0);

        let err = agent_client_protocol::Error::new(-32001, "429 Rate limit exceeded")
            .data(json!({ "httpStatusCode": 429, "retryAfterMs": 25_000 }));
        let failure = crate::events::classify_acp_provider_failure(&err);
        assert_eq!(
            failure.category,
            pamu_provider_api::FailureCategory::RateLimit
        );
        assert_eq!(failure.retry_after_ms, Some(25_000));
    }

    /// Verifies ACP compaction summary accumulation caps cleanly at `MAX_COMPACTION_SUMMARY_BYTES`.
    #[test]
    fn acp_compaction_summary_enforces_upper_bound() {
        use agent_client_protocol::v1::schema::{ContentBlock, ContentChunk, SessionUpdate};
        use pamu_adapter_support::turn::MAX_COMPACTION_SUMMARY_BYTES;
        use uuid::Uuid;

        let mut turn = crate::events::Turn::new_compaction(Uuid::new_v4());
        let chunk_text = "x".repeat(MAX_COMPACTION_SUMMARY_BYTES / 2 + 1024);
        for _ in 0..3 {
            let update = SessionUpdate::AgentMessageChunk(ContentChunk::new(ContentBlock::from(
                chunk_text.clone(),
            )));
            let emitted = crate::events::translate_update(&mut turn, update);
            assert!(
                emitted
                    .iter()
                    .all(|ev| !matches!(ev, pamu_provider_api::ProviderEvent::TextDelta { .. }))
            );
        }
        let events = turn.driver.finish_events(
            pamu_adapter_support::turn::NativeOutcome::Completed,
            None,
            None,
        );
        let summary = events.into_iter().find_map(|ev| match ev {
            pamu_provider_api::ProviderEvent::CompactionCompleted { summary, .. } => summary,
            _ => None,
        });
        assert_eq!(
            summary.as_deref().map(str::len),
            Some(MAX_COMPACTION_SUMMARY_BYTES)
        );
    }

    #[test]
    fn derive_acp_auth_status_distinguishes_env_interactive_and_missing_env() {
        use pamu_provider_api::{AcpAuthMethodInfo, AcpAuthMethodKind, ProviderAuthStatus};

        let env_method = AcpAuthMethodInfo {
            id: "api-key".into(),
            name: "API Key".into(),
            description: None,
            kind: AcpAuthMethodKind::EnvVar,
            env_var_name: Some("PAMU_TEST_MISSING_ACP_VAR_999".into()),
            command_hint: None,
            terminal_command: None,
            terminal_args: None,
        };
        let terminal_method = AcpAuthMethodInfo {
            id: "cli-login".into(),
            name: "CLI Login".into(),
            description: None,
            kind: AcpAuthMethodKind::Terminal,
            env_var_name: None,
            command_hint: Some("demo login".into()),
            terminal_command: None,
            terminal_args: None,
        };

        assert!(matches!(
            crate::flavor::derive_acp_auth_status(std::slice::from_ref(&env_method), &[]),
            ProviderAuthStatus::Unauthenticated { .. }
        ));
        assert!(matches!(
            crate::flavor::derive_acp_auth_status(&[env_method.clone(), terminal_method], &[],),
            ProviderAuthStatus::Unknown { .. }
        ));
        assert_eq!(
            crate::flavor::derive_acp_auth_status(
                &[env_method],
                &[("PAMU_TEST_MISSING_ACP_VAR_999".into(), "sk-1".into())],
            ),
            ProviderAuthStatus::Authenticated {
                label: Some("API Key".into()),
                account: None,
            }
        );

        let ambient_method = AcpAuthMethodInfo {
            id: "ambient".into(),
            name: "Ambient".into(),
            description: None,
            kind: AcpAuthMethodKind::EnvVar,
            env_var_name: Some("PATH".into()),
            command_hint: None,
            terminal_command: None,
            terminal_args: None,
        };
        assert_eq!(
            crate::flavor::derive_acp_auth_status(&[ambient_method], &[]),
            ProviderAuthStatus::Authenticated {
                label: Some("Ambient".into()),
                account: None,
            }
        );
    }

    /// Verifies `build_acp_mcp_servers` strips lowercase custom `authorization` headers when Bearer
    /// auth is active so neither HTTP nor SSE ACP servers emit duplicate `Authorization` headers.
    #[test]
    fn acp_remote_mcp_deduplicates_lowercase_authorization_with_bearer() {
        use agent_client_protocol::v1::schema::{AgentCapabilities, McpCapabilities, McpServer};
        use pamu_provider_api::{
            HydratedExternalMcpRemoteTransport, HydratedExternalMcpTransport,
            ResolvedExternalMcpServer, SessionMcpPolicy,
        };

        let policy = SessionMcpPolicy {
            external_mcp_servers: vec![
                ResolvedExternalMcpServer {
                    id: "http-1".into(),
                    name: "http-srv".into(),
                    enabled: true,
                    transport: HydratedExternalMcpTransport::StreamableHttp(
                        HydratedExternalMcpRemoteTransport {
                            url: "https://mcp.example.com/http".into(),
                            headers: vec![
                                ("authorization".into(), "Basic stale".into()),
                                ("X-Team".into(), "core".into()),
                            ],
                            bearer_token: Some("tok-acp-http".into()),
                        },
                    ),
                    secret_values: vec!["tok-acp-http".into()],
                },
                ResolvedExternalMcpServer {
                    id: "sse-1".into(),
                    name: "sse-srv".into(),
                    enabled: true,
                    transport: HydratedExternalMcpTransport::Sse(
                        HydratedExternalMcpRemoteTransport {
                            url: "https://mcp.example.com/sse".into(),
                            headers: vec![("AUTHORIZATION".into(), "Basic old".into())],
                            bearer_token: Some("tok-acp-sse".into()),
                        },
                    ),
                    secret_values: vec!["tok-acp-sse".into()],
                },
            ],
            ..Default::default()
        };
        let caps = AgentCapabilities::default()
            .mcp_capabilities(McpCapabilities::default().http(true).sse(true));
        let built = crate::session_config::build_acp_mcp_servers_with_bridge(&policy, &caps, None);
        assert_eq!(built.servers.len(), 2);
        match &built.servers[0] {
            McpServer::Http(http) => {
                let auth_headers: Vec<_> = http
                    .headers
                    .iter()
                    .filter(|h| h.name.eq_ignore_ascii_case("authorization"))
                    .collect();
                assert_eq!(auth_headers.len(), 1);
                assert_eq!(auth_headers[0].name, "Authorization");
                assert_eq!(auth_headers[0].value, "Bearer tok-acp-http");
            }
            other => panic!("expected Http server, got {other:?}"),
        }
        match &built.servers[1] {
            McpServer::Sse(sse) => {
                let auth_headers: Vec<_> = sse
                    .headers
                    .iter()
                    .filter(|h| h.name.eq_ignore_ascii_case("authorization"))
                    .collect();
                assert_eq!(auth_headers.len(), 1);
                assert_eq!(auth_headers[0].value, "Bearer tok-acp-sse");
            }
            other => panic!("expected Sse server, got {other:?}"),
        }
    }
}

mod transport {
    use std::{
        pin::Pin,
        task::{Context, Poll},
    };

    use futures_util::{Sink, task::noop_waker_ref};
    use tokio::sync::mpsc;

    use crate::transport::*;

    /// Verifies `LineSink` enforces finite bounded channel capacity with `Poll::Pending` backpressure
    /// while permitting outbound attachment frames and relieving backpressure on drain.
    #[test]
    fn line_sink_applies_bounded_backpressure() {
        assert_eq!(ACP_TRANSPORT_CHANNEL_CAPACITY, 128);

        let (tx, mut rx) = mpsc::channel::<String>(1);
        let mut sink = LineSink::new(tx);
        let mut cx = Context::from_waker(noop_waker_ref());

        // Bounded `tokio::sync::mpsc::channel(1)` accepts 1 message then applies backpressure (`Pending`).
        assert!(matches!(
            Pin::new(&mut sink).poll_ready(&mut cx),
            Poll::Ready(Ok(()))
        ));
        Pin::new(&mut sink).start_send("frame-0".into()).unwrap();
        assert!(matches!(
            Pin::new(&mut sink).poll_ready(&mut cx),
            Poll::Pending
        ));

        // Draining one frame from the receiver relieves backpressure immediately.
        assert_eq!(rx.try_recv().unwrap(), "frame-0");
        assert!(matches!(
            Pin::new(&mut sink).poll_ready(&mut cx),
            Poll::Ready(Ok(()))
        ));
    }

    /// Verifies `decode_session_notification` accepts `token_usage` and known variants, ignores
    /// unknown vendor extensions, and passes non-notification dispatches through unchanged.
    #[test]
    fn decode_session_notification_handles_token_usage_unknown_and_requests() {
        use agent_client_protocol::{UntypedMessage, v1::schema::SessionUpdate};

        let parse = |method: &str, params: serde_json::Value| {
            let msg = UntypedMessage::new(method, params).expect("untyped message");
            let dispatch = agent_client_protocol::v1::Dispatch::Notification(msg);
            crate::session::runner::decode_session_notification(dispatch)
        };

        let text = parse(
            "session/update",
            serde_json::json!({
                "sessionId": "s1",
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": { "type": "text", "text": "hi" }
                }
            }),
        );
        assert!(matches!(
            text,
            Ok(Some(SessionUpdate::AgentMessageChunk(_)))
        ));

        let usage = parse(
            "session/update",
            serde_json::json!({
                "sessionId": "s1",
                "update": {
                    "sessionUpdate": "token_usage",
                    "usage": { "totalTokens": 1300, "inputTokens": 1000, "outputTokens": 300 },
                    "model": "gemini-2.5-pro"
                }
            }),
        );
        assert!(matches!(usage, Ok(Some(SessionUpdate::TokenUsage(_)))));

        let unknown = parse(
            "session/update",
            serde_json::json!({
                "sessionId": "s1",
                "update": { "sessionUpdate": "vendor_custom_metric", "value": 42 }
            }),
        );
        assert!(matches!(unknown, Ok(None)));

        let other_notif = parse(
            "session/other_event",
            serde_json::json!({ "sessionId": "s1" }),
        );
        assert!(matches!(
            other_notif,
            Err(ref boxed) if matches!(boxed.as_ref(), agent_client_protocol::Dispatch::Notification(_))
        ));
    }

    /// Verifies `GenericLocalFlavor::reconcile_observed_catalog` preserves configured `custom_models`.
    #[test]
    fn generic_flavor_reconcile_observed_catalog_preserves_custom_models() {
        use pamu_provider_api::{
            AcpInstanceConfig, ModelInfo, ProviderCatalog, ProviderConfig, ProviderLaunchSpec,
            ResolvedProviderLaunch,
        };

        use crate::flavor::{AcpFlavor, GenericLocalFlavor};

        let launch = ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "acp".into(),
            provider_config: Some(ProviderConfig::Acp(AcpInstanceConfig {
                custom_models: vec![pamu_provider_api::CustomModelConfig {
                    id: "custom-acp-model".into(),
                    ..Default::default()
                }],
                ..AcpInstanceConfig::default()
            })),
            ..ProviderLaunchSpec::default()
        });
        let observed = ProviderCatalog {
            models: vec![ModelInfo {
                id: "upstream-model".into(),
                display_name: "Upstream Model".into(),
                description: None,
                supports_vision: true,
                supports_tools: None,
                effort_levels: Vec::new(),
                default_effort: None,
                context_window: None,
            }],
            slash_commands: Vec::new(),
        };
        let reconciled = GenericLocalFlavor.reconcile_observed_catalog(
            &launch,
            observed,
            Some("upstream-model"),
        );
        let ids: Vec<&str> = reconciled.models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["upstream-model", "custom-acp-model"]);

        // Empty peer observations must still retain configured `custom_models`.
        let empty_reconciled = GenericLocalFlavor.reconcile_observed_catalog(
            &launch,
            ProviderCatalog::default(),
            None,
        );
        let empty_ids: Vec<&str> = empty_reconciled
            .models
            .iter()
            .map(|m| m.id.as_str())
            .collect();
        assert_eq!(empty_ids, vec!["custom-acp-model"]);
    }
}

mod elicitation {
    use agent_client_protocol::v1::schema::{
        BooleanPropertySchema, CreateElicitationRequest, ElicitationAction,
        ElicitationContentValue, ElicitationFormMode, ElicitationPropertySchema, ElicitationSchema,
        ElicitationSessionScope, ElicitationUrlMode, EnumOption, IntegerPropertySchema,
        MultiSelectPropertySchema, NumberPropertySchema, OtherElicitationPropertySchema,
        StringPropertySchema,
    };
    use pamu_adapter_support::elicitation::MAX_ELICITATION_QUESTIONS;
    use pamu_provider_api::{Interaction, InteractionReply, ProviderKind, QuestionAnswer};
    use serde_json::json;
    use std::collections::BTreeMap;

    use crate::{
        elicitation::*,
        flavor::{GENERIC_ACP_BASELINE_CAPABILITIES, build_initialize_request},
        policy::build_acp_interaction,
    };

    /// Verifies single-source `question` capability alignment and unified client `initialize` capabilities.
    #[test]
    fn single_source_question_and_client_initialize_capabilities_match_spec() {
        const {
            assert!(GENERIC_ACP_BASELINE_CAPABILITIES.question);
        }
        assert!(ProviderKind::Acp.baseline_capabilities().question);
        assert!(ProviderKind::Antigravity.baseline_capabilities().question);

        let init = build_initialize_request();
        let json = serde_json::to_value(&init).unwrap();
        assert!(json["clientCapabilities"]["elicitation"]["form"].is_object());
        assert!(json["clientCapabilities"]["elicitation"]["url"].is_object());
        assert_eq!(json["clientCapabilities"]["_meta"]["terminal-auth"], true);
    }

    /// Verifies permission-mapped user-choice prompts disable free text (`allows_text = false`)
    /// so typed text cannot fall through as `RequestPermissionOutcome::Cancelled`.
    #[test]
    fn permission_mapped_choice_disables_free_text_and_rejects_text_reply() {
        use agent_client_protocol::v1::schema::{
            self, PermissionOption, PermissionOptionId, PermissionOptionKind,
            RequestPermissionRequest,
        };

        let mut fields = schema::ToolCallUpdateFields::new();
        fields.kind = Some(schema::ToolKind::Other);
        fields.raw_input = Some(json!({ "question": "Pick target" }));
        let req = RequestPermissionRequest::new(
            schema::SessionId::from("s1"),
            schema::ToolCallUpdate::new(schema::ToolCallId::from("c1"), fields),
            vec![
                PermissionOption::new(
                    PermissionOptionId::from("a"),
                    "Alpha",
                    PermissionOptionKind::AllowOnce,
                ),
                PermissionOption::new(
                    PermissionOptionId::from("b"),
                    "Beta",
                    PermissionOptionKind::AllowOnce,
                ),
            ],
        );

        let interaction = build_acp_interaction(&req);
        let Interaction::Question { ref questions } = interaction else {
            panic!("expected Question interaction for user-choice permission prompt");
        };
        assert_eq!(questions.len(), 1);
        assert!(!questions[0].multiple);
        assert!(!questions[0].allows_text);

        let text_reply = InteractionReply::Answer {
            answers: BTreeMap::from([(
                questions[0].id.clone(),
                QuestionAnswer::Text {
                    text: "custom".into(),
                },
            )]),
        };
        assert!(!interaction.accepts(&text_reply));

        let choice_reply = InteractionReply::Answer {
            answers: BTreeMap::from([(
                questions[0].id.clone(),
                QuestionAnswer::Choices {
                    option_ids: vec!["a".into()],
                },
            )]),
        };
        assert!(interaction.accepts(&choice_reply));
    }

    #[test]
    fn maps_reject_always_separately_from_reject_once() {
        use agent_client_protocol::v1::schema::{
            self, PermissionOption, PermissionOptionId, PermissionOptionKind,
            RequestPermissionRequest,
        };
        use pamu_provider_api::InteractionOptionKind;

        let mut fields = schema::ToolCallUpdateFields::new();
        fields.kind = Some(schema::ToolKind::Execute);
        fields.title = Some("Run command".into());
        let req = RequestPermissionRequest::new(
            schema::SessionId::from("s1"),
            schema::ToolCallUpdate::new(schema::ToolCallId::from("c2"), fields),
            vec![
                PermissionOption::new(
                    PermissionOptionId::from("allow"),
                    "Allow",
                    PermissionOptionKind::AllowOnce,
                ),
                PermissionOption::new(
                    PermissionOptionId::from("reject_always"),
                    "Reject always",
                    PermissionOptionKind::RejectAlways,
                ),
                PermissionOption::new(
                    PermissionOptionId::from("reject_once"),
                    "Reject once",
                    PermissionOptionKind::RejectOnce,
                ),
            ],
        );

        let interaction = build_acp_interaction(&req);
        let Interaction::Approval { options, .. } = interaction else {
            panic!("expected Approval interaction");
        };
        assert_eq!(options[1].kind, Some(InteractionOptionKind::DenyAlways));
        assert_eq!(options[2].kind, Some(InteractionOptionKind::DenyOnce));
    }

    /// Verifies deterministic sequential ordering, mixed single/multi/text/boolean/number schema
    /// parsing, and typed `CreateElicitationResponse` serialization.
    #[test]
    fn parses_multi_question_form_in_order_and_serializes_typed_responses() {
        let mut meta = serde_json::Map::new();
        meta.insert("fieldOrder".into(), json!(["env", "tags", "notes"]));

        let schema = ElicitationSchema::new()
            .property("flag", BooleanPropertySchema::new().title("Confirm"), false)
            .property(
                "count",
                IntegerPropertySchema::new()
                    .title("Workers")
                    .minimum(1)
                    .maximum(8),
                false,
            )
            .property(
                "ratio",
                NumberPropertySchema::new().title("Weight").minimum(0.5),
                false,
            )
            .property(
                "notes",
                StringPropertySchema::new().title("Release notes"),
                true,
            )
            .property(
                "tags",
                MultiSelectPropertySchema::new(vec!["fast".into(), "safe".into()]).title("Tags"),
                false,
            )
            .property(
                "env",
                StringPropertySchema::new().title("Target Env").one_of(vec![
                    EnumOption::new("prod", "Production"),
                    EnumOption::new("dev", "Development"),
                ]),
                true,
            )
            .meta(meta);

        let req = CreateElicitationRequest::new(
            ElicitationFormMode::new(ElicitationSessionScope::new("sess-1"), schema),
            "Configure run",
        );

        let (interaction, spec) = parse_elicitation(&req).expect("valid form schema");
        let Interaction::Question { questions } = &interaction else {
            panic!("expected Question interaction");
        };
        let ordered_ids: Vec<&str> = questions.iter().map(|q| q.id.as_str()).collect();
        assert_eq!(
            ordered_ids,
            vec!["env", "tags", "notes", "count", "flag", "ratio"]
        );
        assert!(!questions[0].multiple && !questions[0].allows_text);
        assert!(questions[1].multiple && !questions[1].allows_text);
        assert!(!questions[2].multiple && questions[2].allows_text);
        assert!(questions[3].prompt.contains("[1..8]"));
        let flag_labels: Vec<&str> = questions[4]
            .options
            .iter()
            .map(|o| o.label.as_str())
            .collect();
        assert_eq!(flag_labels, vec!["Yes", "No"]);

        let reply = InteractionReply::Answer {
            answers: BTreeMap::from([
                (
                    "env".into(),
                    QuestionAnswer::Choices {
                        option_ids: vec!["prod".into()],
                    },
                ),
                (
                    "tags".into(),
                    QuestionAnswer::Choices {
                        option_ids: vec!["safe".into(), "fast".into()],
                    },
                ),
                (
                    "notes".into(),
                    QuestionAnswer::Text {
                        text: "ship it".into(),
                    },
                ),
                ("count".into(), QuestionAnswer::Text { text: "4".into() }),
                (
                    "flag".into(),
                    QuestionAnswer::Choices {
                        option_ids: vec!["true".into()],
                    },
                ),
                (
                    "ratio".into(),
                    QuestionAnswer::Text {
                        text: "1.25".into(),
                    },
                ),
            ]),
        };
        assert!(interaction.accepts(&reply));
        let response = build_elicitation_response(&spec, reply);
        let ElicitationAction::Accept(accepted) = response.action else {
            panic!("expected Accept elicitation response");
        };
        let content = accepted.content.unwrap();
        assert_eq!(
            content.get("env"),
            Some(&ElicitationContentValue::String("prod".into()))
        );
        assert_eq!(
            content.get("tags"),
            Some(&ElicitationContentValue::StringArray(vec![
                "safe".into(),
                "fast".into()
            ]))
        );
        assert_eq!(
            content.get("notes"),
            Some(&ElicitationContentValue::String("ship it".into()))
        );
        // Verify direct serializer deduplication even if given duplicate option IDs.
        let dedup_response = build_elicitation_response(
            &spec,
            InteractionReply::Answer {
                answers: BTreeMap::from([
                    (
                        "env".into(),
                        QuestionAnswer::Choices {
                            option_ids: vec!["prod".into()],
                        },
                    ),
                    (
                        "notes".into(),
                        QuestionAnswer::Text {
                            text: "ship it".into(),
                        },
                    ),
                    (
                        "tags".into(),
                        QuestionAnswer::Choices {
                            option_ids: vec!["safe".into(), "safe".into(), "fast".into()],
                        },
                    ),
                ]),
            },
        );
        let ElicitationAction::Accept(dedup_accepted) = dedup_response.action else {
            panic!("expected Accept elicitation response");
        };
        assert_eq!(
            dedup_accepted.content.unwrap().get("tags"),
            Some(&ElicitationContentValue::StringArray(vec![
                "safe".into(),
                "fast".into()
            ]))
        );
        assert_eq!(
            content.get("count"),
            Some(&ElicitationContentValue::Integer(4))
        );
        assert_eq!(
            content.get("flag"),
            Some(&ElicitationContentValue::Boolean(true))
        );
        assert_eq!(
            content.get("ratio"),
            Some(&ElicitationContentValue::Number(1.25))
        );

        // Optional fields (`tags`, `count`, `flag`, `ratio`) may be omitted without declining,
        // while missing required `notes` or invalid numeric values (`count = "99"`) are rejected by `accepts()`.
        let minimal_reply = InteractionReply::Answer {
            answers: BTreeMap::from([
                (
                    "env".into(),
                    QuestionAnswer::Choices {
                        option_ids: vec!["dev".into()],
                    },
                ),
                (
                    "notes".into(),
                    QuestionAnswer::Text {
                        text: "ready".into(),
                    },
                ),
            ]),
        };
        assert!(interaction.accepts(&minimal_reply));
        let minimal_res = build_elicitation_response(&spec, minimal_reply);
        let ElicitationAction::Accept(minimal_accepted) = minimal_res.action else {
            panic!("expected Accept when optional fields are omitted");
        };
        let minimal_content = minimal_accepted.content.unwrap();
        assert_eq!(minimal_content.len(), 2);
        assert_eq!(
            minimal_content.get("env"),
            Some(&ElicitationContentValue::String("dev".into()))
        );
        assert_eq!(
            minimal_content.get("notes"),
            Some(&ElicitationContentValue::String("ready".into()))
        );

        let out_of_range_reply = InteractionReply::Answer {
            answers: BTreeMap::from([
                (
                    "env".into(),
                    QuestionAnswer::Choices {
                        option_ids: vec!["dev".into()],
                    },
                ),
                (
                    "notes".into(),
                    QuestionAnswer::Text {
                        text: "ready".into(),
                    },
                ),
                ("count".into(), QuestionAnswer::Text { text: "99".into() }),
            ]),
        };
        assert!(!interaction.accepts(&out_of_range_reply));
    }

    /// Verifies exact `MAX_ELICITATION_QUESTIONS` bound, over-limit rejection, valid vs invalid
    /// URL mode handling, and unknown custom property schema decline.
    #[test]
    fn enforces_max_question_bound_and_declines_unsupported_schemas() {
        let mut at_limit = ElicitationSchema::new();
        for idx in 0..MAX_ELICITATION_QUESTIONS {
            at_limit = at_limit.string(format!("q_{idx:02}"), false);
        }
        let req_ok = CreateElicitationRequest::new(
            ElicitationFormMode::new(ElicitationSessionScope::new("s1"), at_limit.clone()),
            "Limit check",
        );
        assert!(parse_elicitation(&req_ok).is_some());

        let over_limit = at_limit.string("q_overflow", false);
        let req_over = CreateElicitationRequest::new(
            ElicitationFormMode::new(ElicitationSessionScope::new("s1"), over_limit),
            "Over limit",
        );
        assert!(parse_elicitation(&req_over).is_none());

        let req_url = CreateElicitationRequest::new(
            ElicitationUrlMode::new(
                ElicitationSessionScope::new("s1"),
                "e1",
                "https://example.com/oauth",
            ),
            "Authorize in browser",
        );
        let (url_ix, url_spec) = parse_elicitation(&req_url).expect("valid https URL must parse");
        assert!(matches!(
            url_ix,
            Interaction::Approval { url: Some(ref u), .. } if u == "https://example.com/oauth"
        ));
        assert!(matches!(
            build_elicitation_response(
                &url_spec,
                InteractionReply::Choose {
                    option_id: "accept".into()
                }
            )
            .action,
            ElicitationAction::Accept(_)
        ));
        assert!(matches!(
            build_elicitation_response(
                &url_spec,
                InteractionReply::Choose {
                    option_id: "decline".into()
                }
            )
            .action,
            ElicitationAction::Decline
        ));
        assert!(matches!(
            build_elicitation_response(&url_spec, InteractionReply::Dismiss).action,
            ElicitationAction::Cancel
        ));

        let req_bad_url = CreateElicitationRequest::new(
            ElicitationUrlMode::new(
                ElicitationSessionScope::new("s1"),
                "e2",
                "javascript:alert(1)",
            ),
            "Unsafe URL",
        );
        assert!(parse_elicitation(&req_bad_url).is_none());

        let unknown_schema = ElicitationSchema::new().property(
            "loc",
            ElicitationPropertySchema::Other(OtherElicitationPropertySchema::new(
                "_custom",
                BTreeMap::new(),
            )),
            true,
        );
        let req_unknown = CreateElicitationRequest::new(
            ElicitationFormMode::new(ElicitationSessionScope::new("s1"), unknown_schema),
            "Unknown schema",
        );
        assert!(parse_elicitation(&req_unknown).is_none());
    }
}

mod replay_history_budget {
    use agent_client_protocol::v1::schema::{
        ContentBlock, ContentChunk, SessionUpdate, TextContent, ToolCall, ToolCallId,
    };

    use pamu_adapter_support::sessions::ImportedHistoryCollector;

    use crate::sessions::apply_replay_update;

    fn push_turn(collector: &mut ImportedHistoryCollector, prompt: &str, response: &str) {
        apply_replay_update(
            collector,
            SessionUpdate::UserMessageChunk(ContentChunk::new(ContentBlock::Text(
                TextContent::new(prompt),
            ))),
        );
        apply_replay_update(
            collector,
            SessionUpdate::AgentMessageChunk(ContentChunk::new(ContentBlock::Text(
                TextContent::new(response),
            ))),
        );
    }

    /// Verifies `ImportedHistoryCollector` stays untruncated at exact limit and enforces turn-count,
    /// per-field byte, tool-count, and cumulative byte limits with accurate `omitted_turns`.
    #[test]
    fn enforces_turn_field_tool_and_total_byte_budgets() {
        let mut at_limit = ImportedHistoryCollector::with_limits(3, 64, 512);
        for idx in 1..=3 {
            push_turn(&mut at_limit, &format!("p{idx}"), &format!("r{idx}"));
        }
        let ok = at_limit.into_history("s1".into(), None, None, None, false);
        assert!(!ok.truncated);
        assert_eq!(ok.omitted_turns, 0);
        assert_eq!(ok.turns.len(), 3);

        // Over turn cap: keeps newest 3 turns and reports exact omitted count + initial title.
        let mut over_turns = ImportedHistoryCollector::with_limits(3, 64, 4096);
        for idx in 1..=5 {
            push_turn(
                &mut over_turns,
                &format!("prompt-{idx}"),
                &format!("reply-{idx}"),
            );
        }
        let trimmed = over_turns.into_history("s2".into(), None, None, None, false);
        assert!(trimmed.truncated);
        assert_eq!(trimmed.omitted_turns, 2);
        assert_eq!(trimmed.title.as_deref(), Some("prompt-1"));
        let prompts: Vec<&str> = trimmed.turns.iter().map(|t| t.prompt.as_str()).collect();
        assert_eq!(prompts, vec!["prompt-3", "prompt-4", "prompt-5"]);

        // Over cumulative byte cap + per-field byte cap + per-turn tool summary cap.
        let mut over_bytes = ImportedHistoryCollector::with_limits(10, 40, 100);
        for idx in 1..=4 {
            push_turn(
                &mut over_bytes,
                &"u".repeat(30),
                &format!("a-{idx}-{}", "x".repeat(60)),
            );
        }
        for idx in 0..70 {
            apply_replay_update(
                &mut over_bytes,
                SessionUpdate::ToolCall(ToolCall::new(
                    ToolCallId::new(format!("tc-{idx}")),
                    format!("tool-{idx}"),
                )),
            );
        }
        let bounded = over_bytes.into_history("s3".into(), None, None, None, false);
        assert!(bounded.truncated);
        assert!(bounded.omitted_turns >= 2);
        assert!(bounded.turns.len() <= 2);
        for turn in &bounded.turns {
            assert!(turn.prompt.len() <= 40);
            assert!(turn.response.len() <= 40);
            assert!(turn.tool_summaries.len() <= 64);
        }

        // Unmasked 70-tool cap test with generous byte budget verifies MAX_IMPORTED_TOOLS_PER_TURN = 64.
        let mut unmasked_tools = ImportedHistoryCollector::with_limits(10, 1024, 65_536);
        for idx in 0..70 {
            apply_replay_update(
                &mut unmasked_tools,
                SessionUpdate::ToolCall(ToolCall::new(
                    ToolCallId::new(format!("u-tc-{idx}")),
                    format!("tool-{idx}"),
                )),
            );
        }
        let tool_capped = unmasked_tools.into_history("s4".into(), None, None, None, false);
        assert!(tool_capped.truncated);
        assert_eq!(tool_capped.turns.len(), 1);
        assert_eq!(tool_capped.turns[0].tool_summaries.len(), 64);

        // Exact at-limit boundaries (64 tools, exact field bytes, exact total bytes) remain untruncated.
        let mut exact_tools = ImportedHistoryCollector::with_limits(10, 1024, 65_536);
        for idx in 0..64 {
            apply_replay_update(
                &mut exact_tools,
                SessionUpdate::ToolCall(ToolCall::new(
                    ToolCallId::new(format!("e-tc-{idx}")),
                    format!("t-{idx}"),
                )),
            );
        }
        let exact_tool_res = exact_tools.into_history("s5".into(), None, None, None, false);
        assert!(!exact_tool_res.truncated);
        assert_eq!(exact_tool_res.turns[0].tool_summaries.len(), 64);

        let mut exact_bytes = ImportedHistoryCollector::with_limits(10, 5, 10);
        push_turn(&mut exact_bytes, "12345", "67890");
        let exact_byte_res = exact_bytes.into_history("s6".into(), None, None, None, false);
        assert!(!exact_byte_res.truncated);
        assert_eq!(exact_byte_res.turns.len(), 1);
        assert_eq!(exact_byte_res.turns[0].prompt.len(), 5);
        assert_eq!(exact_byte_res.turns[0].response.len(), 5);
    }

    /// Verifies `PendingInteractionMap` enforces `MAX_PENDING_ACP_INTERACTIONS` and frees capacity
    /// on removal or turn drain so pending ACP responders cannot grow unbounded.
    #[test]
    fn pending_interaction_map_enforces_hard_cap_and_releases_on_remove() {
        use crate::session::responder::{MAX_PENDING_ACP_INTERACTIONS, PendingInteractionMap};
        use uuid::Uuid;

        let mut map: PendingInteractionMap<usize> = PendingInteractionMap::new();
        let mut ids = Vec::new();
        for i in 0..MAX_PENDING_ACP_INTERACTIONS {
            let id = Uuid::new_v4();
            assert!(map.try_insert(id, i).is_ok());
            ids.push(id);
        }
        let overflow_id = Uuid::new_v4();
        assert_eq!(
            map.try_insert(overflow_id, 999),
            Err(999),
            "inserts past MAX_PENDING_ACP_INTERACTIONS must return Err so callers cancel them"
        );
        assert_eq!(map.remove(&ids[0]), Some(0));
        assert!(
            map.try_insert(overflow_id, 999).is_ok(),
            "freeing one slot must allow a new interaction"
        );
        assert_eq!(map.drain().count(), MAX_PENDING_ACP_INTERACTIONS);
        assert!(map.try_insert(Uuid::new_v4(), 1).is_ok());
    }

    /// Verifies ACP reports `ProviderAuthStatus::NotRequired` when no `auth_methods` are advertised.
    #[test]
    fn derive_acp_auth_status_returns_not_required_when_empty() {
        assert_eq!(
            crate::flavor::derive_acp_auth_status(&[], &[]),
            pamu_provider_api::ProviderAuthStatus::NotRequired { label: None }
        );
    }

    /// Verifies `is_pamu_loopback_http_server` only matches Pamu-managed internal/gateway servers
    /// and never intercepts arbitrary user-configured loopback HTTP MCP servers.
    #[test]
    fn is_pamu_loopback_http_server_excludes_user_loopback_servers() {
        use pamu_provider_api::{
            HydratedExternalMcpRemoteTransport, HydratedExternalMcpTransport,
            ResolvedExternalMcpServer,
        };

        let user_remote = HydratedExternalMcpRemoteTransport {
            url: "http://127.0.0.1:9999/mcp".into(),
            headers: vec![("X-Custom-Key".into(), "val".into())],
            bearer_token: None,
        };
        let user_srv = ResolvedExternalMcpServer {
            id: "user-local".into(),
            name: "User Local".into(),
            enabled: true,
            transport: HydratedExternalMcpTransport::StreamableHttp(user_remote.clone()),
            secret_values: Vec::new(),
        };
        assert!(!crate::session_config::is_pamu_loopback_http_server(
            &user_srv,
            &user_remote
        ));

        let gw_remote = HydratedExternalMcpRemoteTransport {
            url: "http://127.0.0.1:41234/mcp/up/linear".into(),
            headers: Vec::new(),
            bearer_token: Some("pamu_gw_abc123".into()),
        };
        let gw_srv = ResolvedExternalMcpServer {
            id: "linear".into(),
            name: "Linear".into(),
            enabled: true,
            transport: HydratedExternalMcpTransport::StreamableHttp(gw_remote.clone()),
            secret_values: Vec::new(),
        };
        assert!(crate::session_config::is_pamu_loopback_http_server(
            &gw_srv, &gw_remote
        ));
    }

    /// Verifies `acp_config_switch_timeout` scales relative to `handshake_timeout` (`10s..=30s`)
    /// without ever exceeding a shorter custom `handshake_timeout`.
    #[test]
    fn acp_config_switch_timeout_scales_cleanly_relative_to_handshake_timeout() {
        use std::time::Duration;

        use crate::session_config::acp_config_switch_timeout;

        assert_eq!(
            acp_config_switch_timeout(Duration::from_secs(30)),
            Duration::from_secs(15)
        );
        assert_eq!(
            acp_config_switch_timeout(Duration::from_secs(90)),
            Duration::from_secs(30)
        );
        assert_eq!(
            acp_config_switch_timeout(Duration::from_secs(180)),
            Duration::from_secs(30)
        );
        assert_eq!(
            acp_config_switch_timeout(Duration::from_secs(16)),
            Duration::from_secs(10)
        );
        assert_eq!(
            acp_config_switch_timeout(Duration::from_secs(4)),
            Duration::from_secs(4)
        );
    }
}
