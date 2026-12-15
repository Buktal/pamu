//! Unit tests for the generic ACP adapter catalog, flavor policy, and permission handling.
#![allow(clippy::disallowed_methods)]

mod catalog {
    use pamu_provider_api::{AcpInstanceConfig, ModelInfo, ProviderDriverConfig, ProviderSettings};

    use crate::catalog::*;

    /// Verifies generic ACP custom models are merged case-insensitively without duplicating discovered models.
    #[test]
    fn merges_generic_acp_custom_models_deduplicated() {
        let mut models = vec![ModelInfo {
            id: "gemini-2.5-pro".into(),
            display_name: "Gemini 2.5 Pro".into(),
            description: None,
            supports_vision: true,
            effort_levels: vec!["high".into()],
            default_effort: Some("high".into()),
            context_window: None,
        }];
        let settings = ProviderSettings {
            provider: "acp".into(),
            driver_config: Some(ProviderDriverConfig::Acp(AcpInstanceConfig {
                custom_models: vec![
                    "GEMINI-2.5-PRO".into(),
                    "  custom-acp-model  ".into(),
                    "custom-acp-model".into(),
                    "   ".into(),
                ],
                ..AcpInstanceConfig::default()
            })),
            ..ProviderSettings::default()
        };

        merge_generic_acp_custom_models(&mut models, &settings, false);
        let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["gemini-2.5-pro", "custom-acp-model"]);
    }
}

mod flavor {
    use agent_client_protocol::v1::schema::{
        AgentCapabilities, SessionCapabilities, SessionForkCapabilities, SessionListCapabilities,
    };
    use pamu_provider_api::{ProviderUnavailableKind, SlashCommandInfo, SlashCommandSource};

    use crate::flavor::*;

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
        let error = probe_via_initialize(&resolved, GenericLocalFlavor.baseline_capabilities())
            .await
            .expect_err("missing executable must fail to launch");
        assert_eq!(error.kind, ProviderUnavailableKind::LaunchFailed);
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
            let status = std::process::Command::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    link_path.to_str()?,
                    outside_dir.to_str()?,
                ])
                .status()
                .ok()?;
            if !status.success() {
                return None;
            }
            fs::remove_dir(&outside_dir).ok()?;
            Some(link_path)
        }
    }

    /// Verifies `auto_edit` rejects dangling symlinks/junctions pointing outside the workspace root
    /// while still permitting plain non-existent new files strictly inside the workspace.
    #[test]
    fn auto_edit_blocks_dangling_symlink_escape_outside_workspace() {
        use pamu_adapter_support::path::is_path_within_canonical_root;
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
            HydratedExternalMcpTransport, ResolvedExternalMcpServer, WorkspaceSessionTrustPolicy,
        };

        let untrusted = WorkspaceSessionTrustPolicy::default();
        assert!(
            crate::session_config::build_acp_mcp_servers(&untrusted, &AgentCapabilities::default())
                .is_empty()
        );

        let authorized = WorkspaceSessionTrustPolicy {
            workspace_extensions_trusted: false,
            disabled_workspace_mcp_names: Vec::new(),
            external_mcp_servers: vec![
                ResolvedExternalMcpServer {
                    id: "srv-stdio".into(),
                    name: "github".into(),
                    enabled: true,
                    transport: HydratedExternalMcpTransport::Stdio {
                        command: "npx".into(),
                        args: vec!["-y".into(), "@modelcontextprotocol/server-github".into()],
                        cwd: None,
                        env: vec![("GITHUB_TOKEN".into(), "ghp_secret".into())],
                    },
                    secret_values: vec!["ghp_secret".into()],
                },
                ResolvedExternalMcpServer {
                    id: "srv-http".into(),
                    name: "linear".into(),
                    enabled: true,
                    transport: HydratedExternalMcpTransport::StreamableHttp {
                        url: "https://mcp.linear.app/mcp".into(),
                        headers: vec![("X-Org".into(), "acme".into())],
                        bearer_token: Some("lin_tok".into()),
                    },
                    secret_values: vec!["lin_tok".into()],
                },
                ResolvedExternalMcpServer {
                    id: "srv-sse".into(),
                    name: "legacy-sse".into(),
                    enabled: true,
                    transport: HydratedExternalMcpTransport::Sse {
                        url: "https://sse.example.com/events".into(),
                        headers: Vec::new(),
                        bearer_token: None,
                    },
                    secret_values: Vec::new(),
                },
            ],
            external_mcp_fingerprint: "fp-1".into(),
        };

        let all_caps = AgentCapabilities::default()
            .mcp_capabilities(McpCapabilities::default().http(true).sse(true));
        let all_servers = crate::session_config::build_acp_mcp_servers(&authorized, &all_caps);
        assert_eq!(all_servers.len(), 3);
        assert!(matches!(&all_servers[0], McpServer::Stdio(s) if s.name == "github"));
        assert!(matches!(&all_servers[1], McpServer::Http(h) if h.name == "linear"));
        assert!(matches!(&all_servers[2], McpServer::Sse(s) if s.name == "legacy-sse"));

        let stdio_only_caps = AgentCapabilities::default();
        let stdio_servers =
            crate::session_config::build_acp_mcp_servers(&authorized, &stdio_only_caps);
        assert_eq!(stdio_servers.len(), 1);
        assert!(matches!(&stdio_servers[0], McpServer::Stdio(s) if s.name == "github"));
    }

    #[test]
    fn acp_usage_normalization_and_rate_limit_error_extraction() {
        use agent_client_protocol::v1::schema::{Cost, SessionUpdate, Usage, UsageUpdate};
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

        // `Usage::new(total_tokens, input_tokens, output_tokens)`
        let acp_usage = Usage::new(1_300, 1_000, 300)
            .cached_read_tokens(400)
            .thought_tokens(100);
        let report = crate::events::normalize_acp_prompt_usage(
            Some(&acp_usage),
            Some("gemini-2.5-pro".into()),
            Some(0.045),
        )
        .expect("normalized acp usage");
        // Overlapping cache_read (400) subtracted from input (1000 -> 600), thought (100) from output (300 -> 200).
        assert_eq!(report.input_tokens, 600);
        assert_eq!(report.cache_read_tokens, 400);
        assert_eq!(report.output_tokens, 200);
        assert_eq!(report.reasoning_tokens, 100);
        assert_eq!(report.provider_reported_cost_usd, Some(0.045));

        let err = agent_client_protocol::Error::new(-32001, "429 Rate limit exceeded")
            .data(json!({ "httpStatusCode": 429, "retryAfterMs": 25_000 }));
        let failure = crate::events::classify_acp_error(&err);
        assert_eq!(
            failure.category,
            pamu_provider_api::FailureCategory::RateLimit
        );
        assert_eq!(failure.retry_after_ms, Some(25_000));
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
}

mod transport {
    use std::{
        pin::Pin,
        task::{Context, Poll},
    };

    use futures::{Sink, channel::mpsc, task::noop_waker_ref};

    use crate::transport::*;

    /// Verifies `LineSink` enforces finite bounded channel capacity with `Poll::Pending` backpressure
    /// while permitting outbound attachment frames and relieving backpressure on drain.
    #[test]
    fn line_sink_applies_bounded_backpressure() {
        assert_eq!(ACP_TRANSPORT_CHANNEL_CAPACITY, 128);

        let (tx, mut rx) = mpsc::channel::<String>(1);
        let mut sink = LineSink::new(tx);
        let mut cx = Context::from_waker(noop_waker_ref());

        // Bounded `mpsc::channel(1)` accepts `cap + 1` messages from one sender, then applies backpressure (`Pending`).
        for idx in 0..2 {
            assert!(matches!(
                Pin::new(&mut sink).poll_ready(&mut cx),
                Poll::Ready(Ok(()))
            ));
            Pin::new(&mut sink)
                .start_send(format!("frame-{idx}"))
                .unwrap();
        }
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
}
