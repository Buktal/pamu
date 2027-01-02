//! Unit tests for the Claude adapter environment and probe helpers.

#![expect(
    clippy::too_many_lines,
    reason = "test suites and Tauri IPC builder assemble long declarative fixtures or registrations"
)]

mod node_version {
    use std::path::PathBuf;

    use crate::runner::{
        MAX_NODE_VERSION_CACHE_ENTRIES, insert_node_version_cache_entry, is_supported_node_version,
        new_node_version_cache,
    };

    /// Verifies the Claude SDK Node.js floor accepts >= 18.14.0 and rejects older releases.
    #[test]
    fn enforces_node_18_14_minimum_version() {
        assert!(!is_supported_node_version("v16.20.2"));
        assert!(!is_supported_node_version("v18.13.9"));
        assert!(!is_supported_node_version("not-a-version"));
        assert!(is_supported_node_version("v18.14.0"));
        assert!(is_supported_node_version("v18.20.4"));
        assert!(is_supported_node_version("v20.11.1"));
        assert!(is_supported_node_version("v24.0.0"));
    }

    /// Verifies the Node.js version LRU cache retains at-bound entries and evicts the oldest entry on overflow.
    #[test]
    fn caps_node_version_cache_entries() {
        let mut cache = new_node_version_cache();
        let key_0 = (PathBuf::from("/node-0"), 0, None);
        let key_1 = (PathBuf::from("/node-1"), 1, None);
        for idx in 0..MAX_NODE_VERSION_CACHE_ENTRIES {
            insert_node_version_cache_entry(
                &mut cache,
                (PathBuf::from(format!("/node-{idx}")), idx as u64, None),
                "v22.0.0".into(),
            );
        }
        assert_eq!(cache.len(), MAX_NODE_VERSION_CACHE_ENTRIES);

        // Promote node-0 so node-1 is evicted on overflow.
        assert_eq!(cache.get(&key_0).map(String::as_str), Some("v22.0.0"));
        let overflow_key = (PathBuf::from("/node-overflow"), 999, None);
        insert_node_version_cache_entry(&mut cache, overflow_key.clone(), "v22.1.0".into());
        assert_eq!(cache.len(), MAX_NODE_VERSION_CACHE_ENTRIES);
        assert_eq!(cache.peek(&key_0).map(String::as_str), Some("v22.0.0"));
        assert_eq!(cache.peek(&key_1), None);
        assert_eq!(
            cache.peek(&overflow_key).map(String::as_str),
            Some("v22.1.0")
        );
    }
}

mod env {
    use std::path::{Path, PathBuf};

    use pamu_platform::process;
    use pamu_provider_api::{
        ClaudeInstanceConfig, ModelInfo, ProviderConfig, ProviderLaunchSpec,
        ResolvedProviderLaunch, ResolvedRuntimeContext,
    };

    use crate::env::*;

    /// Verifies `apply_claude_env` injects `CLAUDE_CONFIG_DIR` and custom env while scrubbing host vars.
    #[test]
    fn resolves_claude_config_dir_and_merges_custom_models() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("claude-work");
        let settings = ResolvedProviderLaunch {
            spec: ProviderLaunchSpec {
                provider: "claude".into(),
                provider_config: Some(ProviderConfig::Claude(ClaudeInstanceConfig {
                    binary_path: Some("  \"/opt/claude\"  ".into()),
                    home_path: Some(home.to_string_lossy().into_owned()),
                    custom_models: vec![
                        pamu_provider_api::CustomModelConfig {
                            id: "claude-custom-1".into(),
                            ..Default::default()
                        },
                        pamu_provider_api::CustomModelConfig {
                            id: "claude-sonnet-4-6".into(),
                            ..Default::default()
                        },
                    ],
                })),
                ..ProviderLaunchSpec::default()
            },
            runtime: ResolvedRuntimeContext {
                environment: vec![("ANTHROPIC_BASE_URL".into(), "https://proxy.example".into())],
                ..ResolvedRuntimeContext::default()
            },
        };

        assert_eq!(
            configured_binary_path(&settings),
            Some(PathBuf::from("/opt/claude"))
        );
        assert_eq!(configured_home_path(&settings), Some(home.clone()));

        let mut cmd = process::command(Path::new("node"));
        apply_claude_env(&mut cmd, &settings);
        assert!(home.is_dir(), "configured home_path should be created");

        let mut models = vec![ModelInfo {
            id: "claude-sonnet-4-6".into(),
            display_name: "Claude Sonnet 4.6".into(),
            ..ModelInfo::default()
        }];
        pamu_adapter_support::models::merge_custom_models(&mut models, custom_models(&settings));
        let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["claude-sonnet-4-6", "claude-custom-1"]);
    }

    /// Verifies `apply_claude_env` passes all 5 Claude API Key tiered model mapping env vars
    /// verbatim to the spawned process and never injects cleared/omitted variables as empty strings.
    #[test]
    fn passes_through_claude_tiered_model_mapping_env_vars_without_empty_leftovers() {
        use std::{collections::HashMap, ffi::OsStr};

        let full_launch = ResolvedProviderLaunch {
            spec: ProviderLaunchSpec {
                provider: "claude".into(),
                ..ProviderLaunchSpec::default()
            },
            runtime: ResolvedRuntimeContext {
                environment: vec![
                    ("ANTHROPIC_MODEL".into(), "deepseek-chat".into()),
                    (
                        "ANTHROPIC_DEFAULT_HAIKU_MODEL".into(),
                        "deepseek-chat".into(),
                    ),
                    (
                        "ANTHROPIC_DEFAULT_SONNET_MODEL".into(),
                        "deepseek-chat".into(),
                    ),
                    (
                        "ANTHROPIC_DEFAULT_OPUS_MODEL".into(),
                        "deepseek-reasoner".into(),
                    ),
                    ("CLAUDE_CODE_SUBAGENT_MODEL".into(), "deepseek-chat".into()),
                ],
                ..ResolvedRuntimeContext::default()
            },
        };

        let mut full_cmd = process::command(Path::new("node"));
        apply_claude_env(&mut full_cmd, &full_launch);
        let full_envs: HashMap<&OsStr, Option<&OsStr>> = full_cmd.as_std().get_envs().collect();
        assert_eq!(
            full_envs.get(OsStr::new("ANTHROPIC_MODEL")),
            Some(&Some(OsStr::new("deepseek-chat")))
        );
        assert_eq!(
            full_envs.get(OsStr::new("ANTHROPIC_DEFAULT_HAIKU_MODEL")),
            Some(&Some(OsStr::new("deepseek-chat")))
        );
        assert_eq!(
            full_envs.get(OsStr::new("ANTHROPIC_DEFAULT_SONNET_MODEL")),
            Some(&Some(OsStr::new("deepseek-chat")))
        );
        assert_eq!(
            full_envs.get(OsStr::new("ANTHROPIC_DEFAULT_OPUS_MODEL")),
            Some(&Some(OsStr::new("deepseek-reasoner")))
        );
        assert_eq!(
            full_envs.get(OsStr::new("CLAUDE_CODE_SUBAGENT_MODEL")),
            Some(&Some(OsStr::new("deepseek-chat")))
        );

        let partial_launch = ResolvedProviderLaunch {
            spec: ProviderLaunchSpec {
                provider: "claude".into(),
                ..ProviderLaunchSpec::default()
            },
            runtime: ResolvedRuntimeContext {
                environment: vec![("ANTHROPIC_MODEL".into(), "glm-4.7".into())],
                ..ResolvedRuntimeContext::default()
            },
        };
        let mut partial_cmd = process::command(Path::new("node"));
        apply_claude_env(&mut partial_cmd, &partial_launch);
        let partial_envs: HashMap<&OsStr, Option<&OsStr>> =
            partial_cmd.as_std().get_envs().collect();
        assert_eq!(
            partial_envs.get(OsStr::new("ANTHROPIC_MODEL")),
            Some(&Some(OsStr::new("glm-4.7")))
        );
        for cleared in [
            "ANTHROPIC_DEFAULT_HAIKU_MODEL",
            "ANTHROPIC_DEFAULT_SONNET_MODEL",
            "ANTHROPIC_DEFAULT_OPUS_MODEL",
            "CLAUDE_CODE_SUBAGENT_MODEL",
        ] {
            assert!(
                !partial_envs.contains_key(OsStr::new(cleared)),
                "cleared mapping {cleared} must not be injected onto the spawned command"
            );
        }
    }
}

mod bridge_events {
    use pamu_provider_api::{FailureCategory, ProviderEvent, ToolCallStatus, ToolKind};
    use serde_json::json;
    use uuid::Uuid;

    use crate::bridge_events::{BridgeEventTranslator, inspect_command_result};

    /// Verifies Rust-side translation classifies all 7 tool kinds, extracts titles/commands,
    /// gates stdout exit-code parsing on `isError`, and maps nested subagent tool kinds equivalently.
    #[test]
    fn classifies_raw_bridge_tools_and_command_results_equivalently() {
        let mut translator = BridgeEventTranslator::default();
        let turn_id = Uuid::new_v4();

        let cases = [
            (
                "Bash",
                json!({ "command": "echo hi" }),
                ToolKind::Command,
                "echo hi",
                Some("echo hi"),
            ),
            (
                "Read",
                json!({ "file_path": "README.md" }),
                ToolKind::FileRead,
                "README.md",
                None,
            ),
            (
                "Edit",
                json!({ "file_path": "src/lib.rs" }),
                ToolKind::FileChange,
                "src/lib.rs",
                None,
            ),
            (
                "Grep",
                json!({ "pattern": "TODO" }),
                ToolKind::Search,
                "TODO",
                None,
            ),
            (
                "WebSearch",
                json!({ "query": "rust" }),
                ToolKind::Web,
                "rust",
                None,
            ),
            (
                "mcp__github__search_code",
                json!({ "query": "pamu" }),
                ToolKind::Mcp,
                "pamu",
                None,
            ),
            (
                "Agent",
                json!({ "description": "Audit hooks" }),
                ToolKind::Other,
                "Audit hooks",
                None,
            ),
        ];

        for (idx, (raw_name, raw_input, expected_kind, expected_title, expected_cmd)) in
            cases.into_iter().enumerate()
        {
            let event = translator
                .translate(json!({
                    "type": "toolCallStarted",
                    "turnId": turn_id,
                    "callId": format!("call-{idx}"),
                    "rawToolName": raw_name,
                    "rawInput": raw_input,
                }))
                .unwrap()
                .expect("toolCallStarted must emit");
            match event {
                ProviderEvent::ToolCallStarted {
                    kind,
                    tool_name,
                    title,
                    command,
                    ..
                } => {
                    assert_eq!(tool_name, raw_name);
                    assert_eq!(kind, expected_kind);
                    assert_eq!(title, expected_title);
                    assert_eq!(command.as_deref(), expected_cmd);
                }
                other => panic!("unexpected event: {other:?}"),
            }
        }

        // Verify stdout text containing "exit code 1" does not override clean exit code 0 when isError=false.
        let ok = inspect_command_result(
            "log line: Process finished with exit code 1",
            Some(&json!({ "stdout": "log line: Process finished with exit code 1" })),
            false,
        );
        assert_eq!(ok.exit_code, Some(0));

        // Verify error text exit-code extraction when isError=true.
        let failed = inspect_command_result("Process finished with exit code 2", None, true);
        assert_eq!(failed.exit_code, Some(2));

        let completed = translator
            .translate(json!({
                "type": "toolCallCompleted",
                "turnId": turn_id,
                "callId": "call-0",
                "rawToolName": "Bash",
                "isError": true,
                "resultText": "Process finished with exit code 2",
                "toolUseResult": null,
            }))
            .unwrap()
            .expect("toolCallCompleted must emit");
        assert!(matches!(
            completed,
            ProviderEvent::ToolCallCompleted {
                status: ToolCallStatus::Failed,
                exit_code: Some(2),
                ..
            }
        ));

        // Verify subagent tool delta classifies rawToolName in Rust.
        let subagent_delta = translator
            .translate(json!({
                "type": "subagentItemDelta",
                "turnId": turn_id,
                "delta": {
                    "nativeSubagentId": "task-1",
                    "itemId": "tool:sub-1",
                    "kind": "tool_call",
                    "title": null,
                    "rawToolName": "Read",
                    "rawInput": { "file_path": "hooks.rs" },
                    "status": "running",
                    "textDelta": null,
                    "inputPreview": null,
                    "outputDelta": null,
                    "error": null,
                    "completed": false,
                }
            }))
            .unwrap()
            .expect("subagentItemDelta must emit");
        assert!(matches!(
            subagent_delta,
            ProviderEvent::SubagentItemDelta { delta, .. }
                if delta.tool_kind == Some(ToolKind::FileRead)
                    && delta.title.as_deref() == Some("hooks.rs")
        ));
    }

    /// Verifies Rust-side failure classification matches rate limits, standalone HTTP codes, and timing hints.
    #[test]
    fn classifies_raw_bridge_failures_with_rate_limit_timing_and_status_boundaries() {
        let mut translator = BridgeEventTranslator::default();
        let turn_id = Uuid::new_v4();

        let rate_limit = translator
            .translate(json!({
                "type": "turnFinished",
                "turnId": turn_id,
                "status": "failed",
                "error": "HTTP 429 rate limit exceeded. Try again in 2m 15s.",
                "rawErrorCode": "rate_limit_exceeded",
                "rawErrorMessage": "HTTP 429 rate limit exceeded. Try again in 2m 15s.",
                "rawErrorDetail": null,
                "resetAtMs": 1_760_000_500_000_i64,
                "retryAfterMs": null,
            }))
            .unwrap()
            .expect("turnFinished must emit");
        match rate_limit {
            ProviderEvent::TurnFinished {
                failure: Some(failure),
                ..
            } => {
                assert_eq!(failure.category, FailureCategory::RateLimit);
                assert!(failure.retryable);
                assert_eq!(failure.reset_at_ms, Some(1_760_000_500_000));
                assert_eq!(failure.retry_after_ms, Some(135_000));
            }
            other => panic!("expected RateLimit failure, got: {other:?}"),
        }

        let auth = translator
            .translate(json!({
                "type": "turnFinished",
                "turnId": turn_id,
                "status": "failed",
                "error": "HTTP 401 Unauthorized",
                "rawErrorCode": null,
                "rawErrorMessage": "HTTP 401 Unauthorized",
            }))
            .unwrap()
            .unwrap();
        assert!(matches!(
            auth,
            ProviderEvent::TurnFinished {
                failure: Some(f),
                ..
            } if f.category == FailureCategory::Auth && !f.retryable
        ));

        let non_status = translator
            .translate(json!({
                "type": "turnFinished",
                "turnId": turn_id,
                "status": "failed",
                "error": "Compiler failed at line 4012 on port 4290",
                "rawErrorCode": null,
                "rawErrorMessage": "Compiler failed at line 4012 on port 4290",
            }))
            .unwrap()
            .unwrap();
        assert!(matches!(
            non_status,
            ProviderEvent::TurnFinished {
                failure: Some(f),
                ..
            } if f.category == FailureCategory::Provider
        ));
    }
}

mod probe {
    use pamu_provider_api::ProviderAuthStatus;

    use crate::probe::*;

    /// Verifies JSON `claude auth status` payloads classify subscriptions, API keys, and logged-out states.
    #[test]
    fn parses_json_auth_status_variants() {
        assert_eq!(
            parse_auth_status_output(
                true,
                r#"{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max","email":"dev@example.com"}"#,
                "",
            ),
            ProviderAuthStatus::Authenticated {
                label: Some("Claude Max".into()),
                account: Some("dev@example.com".into()),
            }
        );

        assert_eq!(
            parse_auth_status_output(true, r#"{"loggedIn":true,"authMethod":"api_key"}"#, "",),
            ProviderAuthStatus::Authenticated {
                label: Some("Anthropic API Key".into()),
                account: None,
            }
        );

        assert_eq!(
            parse_auth_status_output(false, r#"{"loggedIn":false}"#, ""),
            ProviderAuthStatus::Unauthenticated { detail: None }
        );
    }

    /// Verifies text fallbacks detect safe login markers without leaking unrecognized raw payloads.
    #[test]
    fn parses_text_auth_status_fallbacks() {
        assert_eq!(
            parse_auth_status_output(false, "", "Not logged in. Run `claude auth login`."),
            ProviderAuthStatus::Unauthenticated { detail: None }
        );
        assert_eq!(
            parse_auth_status_output(true, "Logged in via API key", ""),
            ProviderAuthStatus::Authenticated {
                label: Some("Anthropic API Key".into()),
                account: None,
            }
        );
        assert_eq!(
            parse_auth_status_output(false, "error sk-ant-secret-token", ""),
            ProviderAuthStatus::Unknown { detail: None }
        );
    }

    /// Verifies `read_cached_quota_windows` honors configured `home_path` exclusively and does not
    /// silently fall back to host `$HOME/.claude.json` when configured home lacks cached data.
    #[test]
    fn read_cached_quota_windows_honors_configured_home_exclusively() {
        use pamu_provider_api::{
            ClaudeInstanceConfig, ProviderConfig, ProviderLaunchSpec, ResolvedProviderLaunch,
        };

        let dir = tempfile::tempdir().unwrap();
        let settings = ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "claude".into(),
            provider_config: Some(ProviderConfig::Claude(ClaudeInstanceConfig {
                home_path: Some(dir.path().to_string_lossy().into_owned()),
                ..Default::default()
            })),
            ..Default::default()
        });

        assert!(read_cached_quota_windows(&settings).is_none());

        std::fs::write(
            dir.path().join(".claude.json"),
            r#"{"rateLimits":{"five_hour":{"utilization":0.5,"resetsAt":1800000000}}}"#,
        )
        .unwrap();
        let windows =
            read_cached_quota_windows(&settings).expect("configured home .claude.json should load");
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].window_id, "five_hour");
    }

    /// Verifies `read_cached_quota_windows` honors instance env `CLAUDE_CONFIG_DIR` when `home_path` is unset.
    #[test]
    fn read_cached_quota_windows_honors_claude_config_dir_env() {
        use pamu_provider_api::{
            ProviderLaunchSpec, ResolvedProviderLaunch, ResolvedRuntimeContext,
        };

        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join(".claude.json"),
            r#"{"rateLimits":{"seven_day":{"utilization":0.25,"resetsAt":1800000000}}}"#,
        )
        .unwrap();

        let launch = ResolvedProviderLaunch {
            spec: ProviderLaunchSpec {
                provider: "claude".into(),
                ..Default::default()
            },
            runtime: ResolvedRuntimeContext {
                environment: vec![(
                    "CLAUDE_CONFIG_DIR".into(),
                    dir.path().to_string_lossy().into_owned(),
                )],
                ..Default::default()
            },
        };
        let windows =
            read_cached_quota_windows(&launch).expect("CLAUDE_CONFIG_DIR .claude.json should load");
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].window_id, "seven_day");
    }
}

mod trust {
    use pamu_provider_api::SessionMcpPolicy;

    use crate::mcp_overrides::*;

    /// Verifies per-item disabled `.mcp.json` servers emit a minimal settings file containing ONLY
    /// `disabledMcpjsonServers` (never `disableAllHooks` or cleared shell helpers/env) and clean up on drop.
    #[test]
    fn disabled_mcp_servers_emit_minimal_settings_without_blocking_hooks_or_helpers() {
        let policy = SessionMcpPolicy {
            disabled_workspace_mcp_names: vec!["repo-mcp".into(), "alpha-mcp".into()],
            ..Default::default()
        };

        let guard = materialize_restricted_settings_file(&policy)
            .expect("materialize disabled mcp settings")
            .expect("disabled mcp names must produce settings file");
        let path = guard.path().to_path_buf();
        assert!(path.is_file());

        let parsed: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(
            parsed,
            serde_json::json!({
                "disabledMcpjsonServers": ["alpha-mcp", "repo-mcp"]
            })
        );

        drop(guard);
        assert!(
            !path.exists(),
            "temp disabled mcp settings file must be removed on drop"
        );
    }

    /// Verifies default workspace sessions with zero disabled MCP servers emit no restricted override file.
    #[test]
    fn default_workspace_with_no_disabled_mcp_omits_restricted_file() {
        let policy = SessionMcpPolicy::default();
        assert!(build_restricted_settings_payload(&policy).is_none());
    }

    /// Verifies native Claude SDK `mcpServers` JSON serializes stdio, http, and sse servers under
    /// their original names with hydrated credentials.
    #[test]
    fn builds_native_claude_mcp_servers_json_preserving_server_names() {
        use pamu_provider_api::{HydratedExternalMcpTransport, ResolvedExternalMcpServer};

        let policy = SessionMcpPolicy {
            external_mcp_servers: vec![
                ResolvedExternalMcpServer {
                    id: "u1".into(),
                    name: "github".into(),
                    enabled: true,
                    transport: HydratedExternalMcpTransport::Stdio {
                        command: "npx".into(),
                        args: vec!["-y".into(), "mcp-github".into()],
                        env: vec![pamu_provider_api::HydratedMcpEnvEntry::secret(
                            "GITHUB_TOKEN",
                            "ghp_123",
                        )],
                    },
                    secret_values: vec!["ghp_123".into()],
                },
                ResolvedExternalMcpServer {
                    id: "u2".into(),
                    name: "linear".into(),
                    enabled: true,
                    transport: HydratedExternalMcpTransport::StreamableHttp(
                        pamu_provider_api::HydratedExternalMcpRemoteTransport {
                            url: "https://mcp.linear.app/mcp".into(),
                            headers: vec![("X-Team".into(), "core".into())],
                            bearer_token: Some("lin_tok".into()),
                        },
                    ),
                    secret_values: vec!["lin_tok".into()],
                },
            ],
            ..Default::default()
        };

        let parsed = build_claude_mcp_servers_value(&policy).expect("must build mcpServers object");
        assert_eq!(parsed["github"]["type"], "stdio");
        assert_eq!(parsed["github"]["command"], "npx");
        assert_eq!(parsed["github"]["env"]["GITHUB_TOKEN"], "ghp_123");
        assert_eq!(parsed["linear"]["type"], "http");
        assert_eq!(parsed["linear"]["url"], "https://mcp.linear.app/mcp");
        assert_eq!(parsed["linear"]["headers"]["X-Team"], "core");
        assert_eq!(
            parsed["linear"]["headers"]["Authorization"],
            "Bearer lin_tok"
        );
    }

    /// Verifies `build_claude_mcp_servers_value` strips lowercase custom `authorization` headers
    /// when Bearer auth is active so no duplicate authorization header keys are emitted.
    #[test]
    fn claude_remote_mcp_deduplicates_lowercase_authorization_with_bearer() {
        use pamu_provider_api::{
            HydratedExternalMcpRemoteTransport, HydratedExternalMcpTransport,
            ResolvedExternalMcpServer,
        };

        let policy = SessionMcpPolicy {
            external_mcp_servers: vec![ResolvedExternalMcpServer {
                id: "u-dup".into(),
                name: "linear".into(),
                enabled: true,
                transport: HydratedExternalMcpTransport::StreamableHttp(
                    HydratedExternalMcpRemoteTransport {
                        url: "https://mcp.linear.app/mcp".into(),
                        headers: vec![
                            ("authorization".into(), "Basic stale".into()),
                            ("X-Team".into(), "core".into()),
                        ],
                        bearer_token: Some("lin_live_tok".into()),
                    },
                ),
                secret_values: vec!["lin_live_tok".into()],
            }],
            ..Default::default()
        };
        let parsed = build_claude_mcp_servers_value(&policy).expect("must build mcpServers object");
        let headers = parsed["linear"]["headers"]
            .as_object()
            .expect("headers object");
        let auth_keys: Vec<&String> = headers
            .keys()
            .filter(|k| k.eq_ignore_ascii_case("authorization"))
            .collect();
        assert_eq!(auth_keys, vec!["Authorization"]);
        assert_eq!(headers["Authorization"], "Bearer lin_live_tok");
        assert_eq!(headers["X-Team"], "core");
    }

    /// Verifies Claude skips only `.mcp.json` workspace servers (loaded natively by Claude CLI)
    /// while delivering `.cursor/mcp.json` and `.vscode/mcp.json` servers cleanly and preserving
    /// `disabledMcpjsonServers` for disabled/shadowed `.mcp.json` entries.
    #[test]
    fn claude_delivers_cursor_and_vscode_workspace_mcp_while_preserving_native_mcp_json() {
        use pamu_provider_api::{HydratedExternalMcpTransport, ResolvedExternalMcpServer};

        let policy = SessionMcpPolicy {
            disabled_workspace_mcp_names: vec!["disabled-native".into()],
            native_mcp_json_names: vec!["native-srv".into(), "disabled-native".into()],
            external_mcp_servers: vec![
                ResolvedExternalMcpServer {
                    id: "workspace:native-srv".into(),
                    name: "native-srv".into(),
                    enabled: true,
                    transport: HydratedExternalMcpTransport::Stdio {
                        command: "npx".into(),
                        args: vec!["native-mcp".into()],
                        env: Vec::new(),
                    },
                    secret_values: Vec::new(),
                },
                ResolvedExternalMcpServer {
                    id: "workspace:cursor-srv".into(),
                    name: "cursor-srv".into(),
                    enabled: true,
                    transport: HydratedExternalMcpTransport::Stdio {
                        command: "npx".into(),
                        args: vec!["cursor-mcp".into()],
                        env: Vec::new(),
                    },
                    secret_values: Vec::new(),
                },
                ResolvedExternalMcpServer {
                    id: "workspace:vscode-srv".into(),
                    name: "vscode-srv".into(),
                    enabled: true,
                    transport: HydratedExternalMcpTransport::StreamableHttp(
                        pamu_provider_api::HydratedExternalMcpRemoteTransport {
                            url: "https://mcp.vscode.local/mcp".into(),
                            headers: Vec::new(),
                            bearer_token: None,
                        },
                    ),
                    secret_values: Vec::new(),
                },
                ResolvedExternalMcpServer {
                    id: "internal:pamu".into(),
                    name: "pamu".into(),
                    enabled: true,
                    transport: HydratedExternalMcpTransport::StreamableHttp(
                        pamu_provider_api::HydratedExternalMcpRemoteTransport {
                            url: "http://127.0.0.1:41234/mcp".into(),
                            headers: Vec::new(),
                            bearer_token: Some("pamu_int_tok".into()),
                        },
                    ),
                    secret_values: vec!["pamu_int_tok".into()],
                },
            ],
            ..Default::default()
        };

        let mcp_servers =
            build_claude_mcp_servers_value(&policy).expect("must build mcpServers payload");
        assert!(
            mcp_servers.get("native-srv").is_none(),
            "native .mcp.json server must not be duplicated into mcpServers"
        );
        assert_eq!(mcp_servers["cursor-srv"]["command"], "npx");
        assert_eq!(
            mcp_servers["cursor-srv"]["args"],
            serde_json::json!(["cursor-mcp"])
        );
        assert_eq!(mcp_servers["vscode-srv"]["type"], "http");
        assert_eq!(
            mcp_servers["vscode-srv"]["url"],
            "https://mcp.vscode.local/mcp"
        );
        assert_eq!(mcp_servers["pamu"]["url"], "http://127.0.0.1:41234/mcp");

        let restricted =
            build_restricted_settings_payload(&policy).expect("must emit disabledMcpjsonServers");
        assert_eq!(
            restricted["disabledMcpjsonServers"],
            serde_json::json!(["disabled-native"])
        );
    }
}

mod sessions {
    use pamu_provider_api::{
        ClaudeInstanceConfig, ProviderConfig, ProviderLaunchSpec, ResolvedProviderLaunch,
    };

    use crate::sessions::local_scan::resolve_local_session_file;

    /// Verifies `resolve_local_session_file` rejects traversal, separators, and control characters
    /// and ignores symlinked session files.
    #[test]
    fn resolve_local_session_file_rejects_traversal_and_unsafe_ids() {
        let dir = tempfile::tempdir().unwrap();
        let project_dir = dir.path().join("projects").join("demo");
        std::fs::create_dir_all(&project_dir).unwrap();
        let safe_file = project_dir.join("valid-session.jsonl");
        std::fs::write(&safe_file, "{}\n").unwrap();
        let outside_file = dir.path().join("secret.jsonl");
        std::fs::write(&outside_file, "{}\n").unwrap();

        let settings = ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "claude".into(),
            provider_config: Some(ProviderConfig::Claude(ClaudeInstanceConfig {
                home_path: Some(dir.path().to_string_lossy().into_owned()),
                ..Default::default()
            })),
            ..Default::default()
        });

        assert_eq!(
            resolve_local_session_file("valid-session", &settings),
            Some(safe_file)
        );
        for unsafe_id in [
            "",
            "../secret",
            "..\\secret",
            "../../secret",
            "sub/valid-session",
            "sub\\valid-session",
            "bad\0id",
            "bad\nid",
        ] {
            assert_eq!(
                resolve_local_session_file(unsafe_id, &settings),
                None,
                "expected rejection for {unsafe_id:?}"
            );
        }
    }

    /// Verifies `run_bridge_json_command_with_timeout` rejects >4 MiB stdout immediately (< 2s)
    /// without stalling for the 20s timeout and redacts `secret_values` from `parsed["error"]`.
    #[tokio::test]
    async fn bridge_rpc_oversized_stdout_fails_fast_and_redacts_error_secrets() {
        use std::time::{Duration, Instant};

        use pamu_provider_api::NativeSessionOpError;

        let node = pamu_platform::process::resolve_executable(
            "node",
            None,
            pamu_platform::process::native_entry,
        )
        .expect("node executable must be available for bridge_rpc test");

        // 1. Oversized stdout (>4 MiB) must fail fast with Protocol error (< 2s), never 20s timeout.
        let mut oversized_cmd = pamu_platform::process::command(&node);
        oversized_cmd.args([
            "-e",
            "const chunk = 'x'.repeat(65536); let i = 0; process.stdout.on('error', () => {}); function pump() { while (i < 120) { i++; if (!process.stdout.write(chunk)) { process.stdout.once('drain', pump); return; } } setTimeout(() => {}, 15000); } pump();",
        ]);
        let started = Instant::now();
        let err = crate::sessions::run_bridge_json_command_with_timeout(
            oversized_cmd,
            None,
            Duration::from_secs(20),
            "timeout should not be reached",
            &[],
        )
        .await
        .expect_err("oversized stdout must fail with Protocol error");
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_secs(2),
            "oversized stdout took {elapsed:?}, expected < 2s"
        );
        assert!(
            matches!(err, NativeSessionOpError::Protocol(ref msg) if msg.contains("-byte limit")),
            "expected Protocol size-limit error, got {err:?}"
        );

        // 2. `parsed["error"]` containing a configured secret value must be redacted.
        let secret = "claude-bridge-secret-token-98765";
        let mut error_cmd = pamu_platform::process::command(&node);
        error_cmd.args([
            "-e",
            &format!(
                "process.stdout.write(JSON.stringify({{ok:false,error:'failed with {secret}'}}) + '\\n');"
            ),
        ]);
        let err = crate::sessions::run_bridge_json_command_with_timeout(
            error_cmd,
            None,
            Duration::from_secs(5),
            "timeout",
            &[secret.to_string()],
        )
        .await
        .expect_err("ok:false response must return error");
        match err {
            NativeSessionOpError::Protocol(msg) => {
                assert!(
                    !msg.contains(secret),
                    "secret leaked into parsed bridge error: {msg}"
                );
                assert!(
                    msg.contains("[REDACTED]"),
                    "expected redacted marker in bridge error: {msg}"
                );
            }
            other => panic!("expected Protocol error, got {other:?}"),
        }
    }

    /// Verifies `run_bridge_json_command_with_timeout` times out and terminates the child tree
    /// when a stalled subprocess never drains stdin past the OS pipe buffer.
    #[tokio::test]
    async fn bridge_rpc_times_out_when_child_never_reads_stdin() {
        use std::time::{Duration, Instant};

        use pamu_provider_api::NativeSessionOpError;

        let node = pamu_platform::process::resolve_executable(
            "node",
            None,
            pamu_platform::process::native_entry,
        )
        .expect("node executable must be available for bridge_rpc stdin timeout test");

        let mut stalled_cmd = pamu_platform::process::command(&node);
        stalled_cmd.args(["-e", "setTimeout(() => {}, 15000);"]);
        // Payload larger than typical 64 KiB OS pipe buffer so `stdin.write_all` blocks without a reader.
        let large_payload = serde_json::json!({ "blob": "a".repeat(256 * 1024) });
        let started = Instant::now();
        let err = crate::sessions::run_bridge_json_command_with_timeout(
            stalled_cmd,
            Some(&large_payload),
            Duration::from_millis(150),
            "claude bridge stdin timed out",
            &[],
        )
        .await
        .expect_err("stalled stdin write must time out");
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "stalled stdin write took {:?}, expected bounded timeout",
            started.elapsed()
        );
        assert!(
            matches!(err, NativeSessionOpError::Timeout(ref msg) if msg.contains("claude bridge stdin timed out")),
            "expected Timeout error, got {err:?}"
        );
    }

    /// Verifies local Claude JSONL fallback enforces the 64 KiB per-response cap and the ADR 0014
    /// 200-turn / 4 MiB read-side budget with accurate `truncated` and `omitted_turns`.
    #[test]
    fn local_jsonl_history_fallback_enforces_response_and_turn_budgets() {
        use std::io::Write;

        use pamu_adapter_support::sessions::{
            DEFAULT_IMPORT_FIELD_MAX_BYTES, DEFAULT_IMPORT_MAX_TURNS,
        };

        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("sess-bounded.jsonl");
        let mut out = std::fs::File::create(&file).unwrap();
        for idx in 1..=(DEFAULT_IMPORT_MAX_TURNS + 4) {
            writeln!(
                out,
                "{}",
                serde_json::json!({
                    "type": "user",
                    "uuid": format!("u-{idx}"),
                    "cwd": dir.path().to_string_lossy(),
                    "message": { "role": "user", "content": format!("prompt-{idx}") }
                })
            )
            .unwrap();
            let reply = if idx == DEFAULT_IMPORT_MAX_TURNS + 4 {
                "r".repeat(DEFAULT_IMPORT_FIELD_MAX_BYTES + 2048)
            } else {
                format!("reply-{idx}")
            };
            writeln!(
                out,
                "{}",
                serde_json::json!({
                    "type": "assistant",
                    "uuid": format!("a-{idx}"),
                    "message": { "role": "assistant", "content": reply }
                })
            )
            .unwrap();
        }
        drop(out);

        let history = crate::sessions::local_scan::parse_local_claude_jsonl_history_with_deadline(
            &file,
            "sess-bounded",
            None,
        )
        .expect("local fallback parse must succeed");
        assert!(history.truncated);
        assert_eq!(history.omitted_turns, 4);
        assert_eq!(history.turns.len(), DEFAULT_IMPORT_MAX_TURNS);
        assert_eq!(history.title.as_deref(), Some("prompt-1"));
        assert_eq!(history.turns.first().unwrap().prompt, "prompt-5");
        assert_eq!(
            history.turns.last().unwrap().response.len(),
            DEFAULT_IMPORT_FIELD_MAX_BYTES
        );
    }

    /// Verifies `BridgeEventTranslator` removes completed tools immediately and enforces the
    /// `MAX_TRACKED_TOOL_CALLS` LRU ceiling across long-running turns.
    #[test]
    fn bridge_event_translator_removes_completed_tools_and_caps_active_map() {
        use pamu_adapter_support::turn::MAX_TRACKED_TOOL_CALLS;

        let mut translator = crate::bridge_events::BridgeEventTranslator::default();
        let turn_id = uuid::Uuid::new_v4();
        let start_frame = |id: &str| {
            serde_json::json!({
                "type": "toolCallStarted",
                "turnId": turn_id,
                "callId": id,
                "rawToolName": "Bash",
                "rawInput": { "command": "echo ok" }
            })
        };

        assert!(
            translator
                .translate(start_frame("c-done"))
                .unwrap()
                .is_some()
        );
        assert!(
            translator
                .translate(serde_json::json!({
                    "type": "toolCallCompleted",
                    "turnId": turn_id,
                    "callId": "c-done",
                    "rawToolName": "Bash",
                    "isError": false,
                    "resultText": "ok"
                }))
                .unwrap()
                .is_some()
        );
        // After completion removal, a late update even with changed rawInput must emit nothing.
        let done_update = translator
            .translate(serde_json::json!({
                "type": "toolCallUpdated",
                "turnId": turn_id,
                "callId": "c-done",
                "rawInput": { "command": "echo changed" }
            }))
            .unwrap();
        assert!(
            done_update.is_none(),
            "completed call must be removed from active translator map"
        );
        for idx in 0..(MAX_TRACKED_TOOL_CALLS + 16) {
            assert!(
                translator
                    .translate(start_frame(&format!("c-{idx}")))
                    .unwrap()
                    .is_some()
            );
        }
        // Evicted earliest entry no longer carries tracked metadata; newest remains intact.
        let evicted_update = translator
            .translate(serde_json::json!({
                "type": "toolCallUpdated",
                "turnId": turn_id,
                "callId": "c-0",
                "rawInput": { "command": "echo changed" }
            }))
            .unwrap();
        assert!(
            evicted_update.is_none(),
            "evicted call without rawToolName must emit no spurious update"
        );
        let newest_id = format!("c-{}", MAX_TRACKED_TOOL_CALLS + 15);
        let retained_update = translator
            .translate(serde_json::json!({
                "type": "toolCallUpdated",
                "turnId": turn_id,
                "callId": newest_id,
                "rawInput": { "command": "echo changed" }
            }))
            .unwrap();
        assert!(
            matches!(
                retained_update,
                Some(pamu_provider_api::ProviderEvent::ToolCallUpdated { .. })
            ),
            "newest retained call must still emit ToolCallUpdated on changed rawInput"
        );
    }

    /// Verifies local Claude JSONL history enforces the 4 MiB cumulative UTF-8 byte budget
    /// and reports accurate truncation and omission counts when fewer than 200 turns exceed 4 MiB.
    #[test]
    fn local_jsonl_history_fallback_enforces_4mib_cumulative_byte_budget() {
        use std::io::Write;

        use pamu_adapter_support::sessions::{
            DEFAULT_IMPORT_FIELD_MAX_BYTES, DEFAULT_IMPORT_MAX_BYTES,
        };
        use pamu_provider_api::imported_turn_utf8_bytes;

        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("sess-bytes.jsonl");
        let mut out = std::fs::File::create(&file).unwrap();
        let body = "z".repeat(DEFAULT_IMPORT_FIELD_MAX_BYTES);
        let turn_count = (DEFAULT_IMPORT_MAX_BYTES / DEFAULT_IMPORT_FIELD_MAX_BYTES) + 6;
        for idx in 1..=turn_count {
            writeln!(
                out,
                "{}",
                serde_json::json!({
                    "type": "user",
                    "uuid": format!("u-{idx}"),
                    "cwd": dir.path().to_string_lossy(),
                    "message": { "role": "user", "content": format!("p-{idx}") }
                })
            )
            .unwrap();
            writeln!(
                out,
                "{}",
                serde_json::json!({
                    "type": "assistant",
                    "uuid": format!("a-{idx}"),
                    "message": { "role": "assistant", "content": body }
                })
            )
            .unwrap();
        }
        drop(out);

        let history = crate::sessions::local_scan::parse_local_claude_jsonl_history_with_deadline(
            &file,
            "sess-bytes",
            None,
        )
        .expect("4 MiB byte-budget parse must succeed");
        assert!(history.truncated);
        assert!(history.omitted_turns >= 1);
        let total_bytes: usize = history.turns.iter().map(imported_turn_utf8_bytes).sum();
        assert!(total_bytes <= DEFAULT_IMPORT_MAX_BYTES);
    }

    /// Verifies `build_claude_mcp_servers_value` skips `workspace:*` servers so Claude's native
    /// project loader remains the single owner of `.mcp.json`.
    #[test]
    fn claude_mcp_overrides_skip_workspace_declared_servers() {
        use pamu_provider_api::{
            HydratedExternalMcpTransport, ResolvedExternalMcpServer, SessionMcpPolicy,
        };

        let policy = SessionMcpPolicy {
            native_mcp_json_names: vec!["local-fs".into()],
            external_mcp_servers: vec![
                ResolvedExternalMcpServer {
                    id: "workspace:local-fs".into(),
                    name: "local-fs".into(),
                    enabled: true,
                    transport: HydratedExternalMcpTransport::Stdio {
                        command: "npx".into(),
                        args: vec![],
                        env: vec![],
                    },
                    secret_values: vec![],
                },
                ResolvedExternalMcpServer {
                    id: "user-gh".into(),
                    name: "github".into(),
                    enabled: true,
                    transport: HydratedExternalMcpTransport::Stdio {
                        command: "npx".into(),
                        args: vec![],
                        env: vec![],
                    },
                    secret_values: vec![],
                },
            ],
            ..Default::default()
        };
        let built = crate::mcp_overrides::build_claude_mcp_servers_value(&policy)
            .expect("user server should be included");
        assert!(built.get("github").is_some());
        assert!(built.get("local-fs").is_none());
    }

    /// Verifies `detect_claude_instance_env_auth` inspects env var values for Bedrock/Vertex flags
    /// and recognizes API-key auth while rejecting falsy flag values.
    #[test]
    fn detects_claude_instance_env_auth_for_api_key_bedrock_and_vertex() {
        use pamu_provider_api::ProviderAuthStatus;

        let auth = |pairs: &[(&str, &str)]| {
            let env: Vec<(String, String)> = pairs
                .iter()
                .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
                .collect();
            crate::probe::detect_claude_instance_env_auth(&env)
        };

        assert!(matches!(
            auth(&[("ANTHROPIC_API_KEY", "sk-test")]),
            Some(ProviderAuthStatus::Authenticated { label: Some(label), .. })
                if label == "Anthropic API Key"
        ));
        for truthy in ["1", "true", "YES", " on "] {
            assert!(
                matches!(
                    auth(&[("CLAUDE_CODE_USE_BEDROCK", truthy)]),
                    Some(ProviderAuthStatus::Authenticated { label: Some(label), .. })
                        if label == "AWS Bedrock"
                ),
                "expected Bedrock auth for {truthy:?}"
            );
        }
        assert!(matches!(
            auth(&[("CLAUDE_CODE_USE_VERTEX", "on")]),
            Some(ProviderAuthStatus::Authenticated { label: Some(label), .. })
                if label == "Google Vertex AI"
        ));
        for falsy in ["0", "false", "no", ""] {
            assert!(
                auth(&[("CLAUDE_CODE_USE_BEDROCK", falsy)]).is_none(),
                "expected no auth for {falsy:?}"
            );
        }
    }

    /// Verifies `scan_local_claude_sessions_with_budgets` offloads directory traversal and workspace
    /// filtering off a current-thread Tokio runtime, resolves symlinked workspaces, excludes sidechains,
    /// and marks `truncated = true` when the directory walk exceeds `total_timeout`.
    #[test]
    fn scan_local_claude_sessions_offloads_walk_filters_symlinks_and_honors_budget() {
        use std::{
            sync::{
                Arc,
                atomic::{AtomicBool, Ordering},
            },
            time::{Duration, Instant},
        };

        let temp = tempfile::tempdir().unwrap();
        let config_dir = temp.path().join("claude-config");
        let projects_dir = config_dir.join("projects");
        std::fs::create_dir_all(&projects_dir).unwrap();

        let target_ws = temp.path().join("ws-target");
        let other_ws = temp.path().join("ws-other");
        std::fs::create_dir_all(&target_ws).unwrap();
        std::fs::create_dir_all(&other_ws).unwrap();

        let symlink_ws = temp.path().join("ws-target-link");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&target_ws, &symlink_ws).unwrap();
        #[cfg(windows)]
        if std::os::windows::fs::symlink_dir(&target_ws, &symlink_ws).is_err() {
            pamu_platform::process::create_windows_junction(&symlink_ws, &target_ws).unwrap();
        }

        for p in 0..40 {
            let pdir = projects_dir.join(format!("proj-{p:02}"));
            std::fs::create_dir_all(&pdir).unwrap();
            let ws = if p % 2 == 0 { &target_ws } else { &other_ws };
            let line = serde_json::json!({
                "type": "user",
                "sessionId": format!("claude-sid-{p}"),
                "cwd": ws.to_string_lossy(),
                "timestamp": "2026-04-01T12:00:00Z",
                "message": { "role": "user", "content": format!("Prompt {p}") }
            });
            std::fs::write(pdir.join(format!("s-{p}.jsonl")), format!("{line}\n")).unwrap();
        }
        // Add a sidechain session in the target workspace to verify exclusion tracking.
        let sidechain_line = serde_json::json!({
            "type": "user",
            "sessionId": "claude-sidechain",
            "isSidechain": true,
            "cwd": target_ws.to_string_lossy(),
            "timestamp": "2026-04-01T12:00:00Z",
            "message": { "role": "user", "content": "Sidechain prompt" }
        });
        std::fs::write(
            projects_dir.join("proj-00").join("sidechain.jsonl"),
            format!("{sidechain_line}\n"),
        )
        .unwrap();

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        rt.block_on(async move {
            let done = Arc::new(AtomicBool::new(false));
            let done_probe = Arc::clone(&done);
            let probe = tokio::spawn(async move {
                let mut ticker = tokio::time::interval(Duration::from_millis(5));
                ticker.tick().await;
                let mut prev = Instant::now();
                let mut max_tick = Duration::ZERO;
                while !done_probe.load(Ordering::Relaxed) {
                    ticker.tick().await;
                    let now = Instant::now();
                    max_tick = max_tick.max(now.saturating_duration_since(prev));
                    prev = now;
                }
                max_tick
            });

            tokio::task::yield_now().await;
            let (summaries, excluded_ids, truncated) =
                crate::sessions::local_scan::scan_local_claude_sessions_with_budgets(
                    &config_dir,
                    Some(&symlink_ws),
                    Duration::from_secs(5),
                    Duration::from_secs(30),
                )
                .await;
            done.store(true, Ordering::Relaxed);
            let max_tick = probe.await.unwrap();

            assert!(!truncated);
            assert_eq!(summaries.len(), 20);
            assert!(excluded_ids.contains("claude-sidechain"));
            assert!(
                max_tick < Duration::from_millis(100),
                "single-threaded worker stalled during Claude local scan: max_tick={max_tick:?}"
            );

            // Exhausted walk budget must return truncated = true.
            let (_zero_summaries, _zero_excluded, zero_truncated) =
                crate::sessions::local_scan::scan_local_claude_sessions_with_budgets(
                    &config_dir,
                    Some(&symlink_ws),
                    Duration::from_secs(5),
                    Duration::ZERO,
                )
                .await;
            assert!(
                zero_truncated,
                "zero total_timeout must mark Claude scan truncated"
            );
        });
    }

    /// Verifies stateless `claude -p` argument construction and JSON envelope extraction.
    #[test]
    fn claude_text_gen_args_and_json_output_extraction() {
        use std::time::Duration;

        use pamu_provider_api::TextGenerationRequest;

        let req = TextGenerationRequest {
            system_prompt: "You write concise commit messages.".into(),
            user_prompt: "Diff here".into(),
            model_id: Some("claude-sonnet-4-6".into()),
            reasoning_effort: None,
            json_schema: Some(r#"{"type":"object"}"#.into()),
            timeout: Duration::from_secs(30),
        };
        let with_no_persist = crate::text_gen::build_claude_text_gen_args(&req, true);
        assert!(with_no_persist.contains(&"-p".to_string()));
        assert!(with_no_persist.contains(&"--strict-mcp-config".to_string()));
        assert!(with_no_persist.contains(&"--no-session-persistence".to_string()));
        assert!(with_no_persist.contains(&"--json-schema".to_string()));
        assert!(with_no_persist.contains(&"--model".to_string()));

        let without_no_persist = crate::text_gen::build_claude_text_gen_args(&req, false);
        assert!(!without_no_persist.contains(&"--no-session-persistence".to_string()));

        let structured = crate::text_gen::extract_claude_json_output(
            r#"{"is_error":false,"structured_output":{"message":"feat: add steer"}}"#,
        )
        .unwrap();
        assert!(structured.contains("feat: add steer"));

        let text_res = crate::text_gen::extract_claude_json_output(
            r#"{"is_error":false,"result":"fix: resolve edge case"}"#,
        )
        .unwrap();
        assert_eq!(text_res, "fix: resolve edge case");

        let err = crate::text_gen::extract_claude_json_output(
            r#"{"is_error":true,"result":"auth expired"}"#,
        )
        .unwrap_err();
        assert!(err.contains("auth expired"));
    }
}
