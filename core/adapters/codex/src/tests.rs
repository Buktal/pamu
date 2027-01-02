//! Unit tests for the Codex adapter catalog, home isolation, and probe helpers.

mod catalog {
    use serde_json::json;

    use crate::catalog::*;

    /// Verifies `model/list` response parsing extracts model IDs, display names, vision support, efforts, and pagination cursor.
    #[test]
    fn parses_codex_model_list_page_with_efforts_and_cursor() {
        let page = json!({
            "data": [
                {
                    "model": "gpt-5.4",
                    "displayName": "GPT-5.4",
                    "description": "Flagship coding model",
                    "inputModalities": ["text", "image"],
                    "defaultReasoningEffort": "medium",
                    "supportedReasoningEfforts": [
                        { "reasoningEffort": "low" },
                        { "reasoningEffort": "medium" },
                        { "reasoningEffort": "high" },
                        { "reasoningEffort": "xhigh" }
                    ]
                }
            ],
            "nextCursor": "page-2"
        });
        let (models, cursor) = parse_model_list_page(&page);
        assert_eq!(cursor.as_deref(), Some("page-2"));
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "gpt-5.4");
        assert_eq!(models[0].display_name, "GPT-5.4");
        assert!(models[0].supports_vision);
        assert_eq!(
            models[0].effort_levels,
            vec!["low", "medium", "high", "xhigh"]
        );
        assert_eq!(models[0].default_effort.as_deref(), Some("medium"));
    }

    /// Verifies Codex catalog probe timeout defaults to 12 s and clamps `PAMU_CODEX_CATALOG_TIMEOUT_SECS` to 180 s.
    #[test]
    fn codex_catalog_timeout_defaults_to_12s_and_clamps_env_override() {
        use std::time::Duration;

        if std::env::var_os("PAMU_CODEX_CATALOG_TIMEOUT_SECS").is_none() {
            assert_eq!(codex_catalog_timeout(), Duration::from_secs(12));
        }
        let max = Duration::from_secs(pamu_platform::process::MAX_PROBE_TIMEOUT_SECS);
        assert_eq!(
            pamu_platform::process::parse_bounded_timeout_secs(
                Some("45"),
                DEFAULT_CATALOG_PROBE_TIMEOUT,
                max,
            ),
            Duration::from_secs(45)
        );
        assert_eq!(
            pamu_platform::process::parse_bounded_timeout_secs(
                Some("600"),
                DEFAULT_CATALOG_PROBE_TIMEOUT,
                max,
            ),
            Duration::from_secs(180)
        );
        assert_eq!(
            pamu_platform::process::parse_bounded_timeout_secs(
                Some("0"),
                DEFAULT_CATALOG_PROBE_TIMEOUT,
                max,
            ),
            Duration::from_secs(12)
        );
    }
}

mod home {
    use std::fs;

    use pamu_provider_api::{CodexInstanceConfig, ProviderConfig, ProviderLaunchSpec};

    use crate::home::*;

    /// Verifies `prepare_codex_home` links shared subdirectories into `shadow_home_path`
    /// while leaving `auth.json`, `auth.lock`, and `models_cache.json` isolated.
    #[test]
    fn prepares_shadow_home_links_without_linking_auth_files() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("base");
        let shadow = dir.path().join("shadow");
        fs::create_dir_all(base.join("skills")).unwrap();
        fs::write(base.join("skills").join("a.md"), "shared").unwrap();
        fs::write(base.join("auth.json"), "base-auth").unwrap();
        fs::write(base.join("auth.lock"), "base-lock").unwrap();
        fs::write(base.join("models_cache.json"), "base-models").unwrap();

        let settings = ProviderLaunchSpec {
            provider: "codex".into(),
            provider_config: Some(ProviderConfig::Codex(CodexInstanceConfig {
                binary_path: None,
                home_path: Some(base.to_string_lossy().into_owned()),
                shadow_home_path: Some(shadow.to_string_lossy().into_owned()),
                custom_models: vec![pamu_provider_api::CustomModelConfig {
                    id: "gpt-5.4-custom".into(),
                    ..Default::default()
                }],
            })),
            ..ProviderLaunchSpec::default()
        };

        let resolved = prepare_codex_home(&settings);
        assert_eq!(resolved.codex_home.as_deref(), Some(shadow.as_path()));
        assert!(resolved.warnings.is_empty(), "{:?}", resolved.warnings);
        assert_eq!(
            fs::read_to_string(shadow.join("skills").join("a.md")).unwrap(),
            "shared"
        );
        assert!(!shadow.join("auth.json").exists());
        assert!(!shadow.join("auth.lock").exists());
        assert!(!shadow.join("models_cache.json").exists());
    }

    /// Verifies `resolve_codex_auth_file_path` prefers `shadowHomePath` over `homePath` and `fingerprint_auth_file`
    /// detects creation, modification, and deletion cleanly without reading secret contents.
    #[test]
    fn resolves_auth_path_and_fingerprints_create_modify_delete() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("base");
        let shadow = dir.path().join("shadow");
        fs::create_dir_all(&base).unwrap();
        fs::create_dir_all(&shadow).unwrap();

        let with_shadow = ProviderLaunchSpec {
            provider: "codex".into(),
            provider_config: Some(ProviderConfig::Codex(CodexInstanceConfig {
                binary_path: None,
                home_path: Some(base.to_string_lossy().into_owned()),
                shadow_home_path: Some(shadow.to_string_lossy().into_owned()),
                custom_models: vec![],
            })),
            ..ProviderLaunchSpec::default()
        };
        let auth_path = resolve_codex_auth_file_path(&with_shadow, &[]).unwrap();
        assert_eq!(auth_path, shadow.join("auth.json"));

        let fp_absent = fingerprint_auth_file(&auth_path);
        assert!(!fp_absent.exists);

        fs::write(&auth_path, r#"{"tokens":{"access_token":"a"}}"#).unwrap();
        let fp_created = fingerprint_auth_file(&auth_path);
        assert!(fp_created.exists);
        assert_ne!(fp_absent, fp_created);

        fs::write(
            &auth_path,
            r#"{"tokens":{"access_token":"longer-rotated-token-value"}}"#,
        )
        .unwrap();
        let fp_modified = fingerprint_auth_file(&auth_path);
        assert!(fp_modified.exists);
        assert_ne!(fp_created, fp_modified);

        fs::remove_file(&auth_path).unwrap();
        let fp_deleted = fingerprint_auth_file(&auth_path);
        assert!(!fp_deleted.exists);
        assert_ne!(fp_modified, fp_deleted);
    }

    /// Verifies `resolve_codex_auth_file_path` honors custom instance `CODEX_HOME` env vars
    /// while preserving `shadowHomePath` > `homePath` > instance `CODEX_HOME` precedence.
    #[test]
    fn resolve_codex_auth_file_path_honors_custom_codex_home_env() {
        let dir = tempfile::tempdir().unwrap();
        let env_home = dir.path().join("env-codex-home");
        let explicit_home = dir.path().join("explicit-home");
        let spec_default = ProviderLaunchSpec {
            provider: "codex".into(),
            ..ProviderLaunchSpec::default()
        };
        let env = vec![("codex_home".into(), env_home.to_string_lossy().into_owned())];
        assert_eq!(
            resolve_codex_auth_file_path(&spec_default, &env).unwrap(),
            env_home.join("auth.json")
        );

        let spec_explicit = ProviderLaunchSpec {
            provider: "codex".into(),
            provider_config: Some(ProviderConfig::Codex(CodexInstanceConfig {
                home_path: Some(explicit_home.to_string_lossy().into_owned()),
                ..CodexInstanceConfig::default()
            })),
            ..ProviderLaunchSpec::default()
        };
        assert_eq!(
            resolve_codex_auth_file_path(&spec_explicit, &env).unwrap(),
            explicit_home.join("auth.json")
        );
    }
}

mod probe {
    use pamu_provider_api::ProviderAuthStatus;
    use serde_json::json;

    use crate::probe::*;

    /// Verifies `account/read` payloads distinguish authenticated, unauthenticated, and unknown states.
    #[test]
    fn parses_account_read_variants() {
        assert_eq!(
            parse_account_read_response(&json!({
                "account": { "type": "chatgpt", "planType": "plus", "email": "dev@example.com" },
                "requiresOpenaiAuth": true
            })),
            ProviderAuthStatus::Authenticated {
                label: Some("ChatGPT Plus".into()),
                account: Some("dev@example.com".into()),
            }
        );

        assert_eq!(
            parse_account_read_response(&json!({
                "account": { "type": "apiKey" },
                "requiresOpenaiAuth": true
            })),
            ProviderAuthStatus::Authenticated {
                label: Some("OpenAI API Key".into()),
                account: None,
            }
        );

        assert_eq!(
            parse_account_read_response(&json!({
                "account": null,
                "requiresOpenaiAuth": true
            })),
            ProviderAuthStatus::Unauthenticated { detail: None }
        );

        assert_eq!(
            parse_account_read_response(&json!({
                "account": null,
                "requiresOpenaiAuth": false
            })),
            ProviderAuthStatus::NotRequired {
                label: Some("Custom Provider".into()),
            }
        );

        assert_eq!(
            parse_account_read_response(&json!({})),
            ProviderAuthStatus::Unknown { detail: None }
        );
    }

    /// Verifies `codex login status` fallback parses safe keywords without leaking raw text.
    #[test]
    fn parses_login_status_fallback_output() {
        assert_eq!(
            parse_login_status_output(true, "Logged in using ChatGPT\n", ""),
            ProviderAuthStatus::Authenticated {
                label: Some("ChatGPT".into()),
                account: None,
            }
        );
        assert_eq!(
            parse_login_status_output(true, "Logged in using an API key\n", ""),
            ProviderAuthStatus::Authenticated {
                label: Some("OpenAI API Key".into()),
                account: None,
            }
        );
        assert_eq!(
            parse_login_status_output(false, "", "Not logged in"),
            ProviderAuthStatus::Unauthenticated { detail: None }
        );
        assert_eq!(
            parse_login_status_output(false, "unexpected output with sk-secret", ""),
            ProviderAuthStatus::Unknown { detail: None }
        );
    }
}

mod events_tests {
    use pamu_provider_api::ContextUsage;
    use serde_json::json;

    use crate::events::*;

    /// Verifies `parse_codex_token_usage` filters 0-token compaction noise and extracts `last` + `modelContextWindow`.
    #[test]
    fn filters_zero_token_noise_and_parses_last_usage() {
        assert_eq!(
            parse_codex_token_usage(&json!({
                "tokenUsage": {
                    "total": { "totalTokens": 0, "inputTokens": 0 },
                    "last": { "totalTokens": 0, "inputTokens": 0 },
                    "modelContextWindow": 258400
                }
            })),
            None
        );

        assert_eq!(
            parse_codex_token_usage(&json!({
                "tokenUsage": {
                    "total": { "totalTokens": 99000 },
                    "last": { "totalTokens": 18500, "inputTokens": 15000, "cachedInputTokens": 2500, "outputTokens": 1000 },
                    "modelContextWindow": 258400
                }
            })),
            Some(ContextUsage {
                used_tokens: 18500,
                max_tokens: Some(258400),
            })
        );

        // Cumulative `total` must never be reported as active context size when `last` is missing.
        assert_eq!(
            parse_codex_token_usage(&json!({
                "tokenUsage": {
                    "total": { "totalTokens": 99000, "inputTokens": 80000, "outputTokens": 19000 },
                    "modelContextWindow": 258400
                }
            })),
            None
        );
    }
}

mod subagents_tests {
    use pamu_provider_api::{ProviderEvent, SubagentItemKind, SubagentStatus, ToolCallStatus};
    use serde_json::json;
    use uuid::Uuid;

    use crate::subagents::CodexSubagentTracker;

    /// Verifies Codex `collabAgentToolCall`, child `threadId` streaming, approval bubbling, and cancel targeting.
    #[test]
    fn tracks_collab_subagent_child_stream_waiting_origin_and_cancel_target() {
        let mut tracker = CodexSubagentTracker::default();
        let turn_id = Uuid::new_v4();
        let spawn = tracker.handle_parent_collab_item(
            turn_id,
            &json!({
                "id": "call-collab-1",
                "type": "collabAgentToolCall",
                "tool": "spawn_agent",
                "receiverThreadIds": ["child-thread-1"],
                "agentType": "explorer",
                "nickname": "Scout",
                "prompt": "Find all runtime hooks",
                "status": "inProgress"
            }),
            false,
        );
        assert_eq!(spawn.len(), 1);
        assert!(tracker.contains_child_thread("child-thread-1"));

        let started = tracker.handle_child_notification(
            turn_id,
            "child-thread-1",
            "turn/started",
            &json!({ "turn": { "id": "child-turn-9" } }),
        );
        assert_eq!(started.len(), 1);
        assert_eq!(
            tracker.cancel_target("child-thread-1"),
            Some(("child-thread-1".into(), Some("child-turn-9".into())))
        );

        let tool_ev = tracker.handle_child_notification(
            turn_id,
            "child-thread-1",
            "item/started",
            &json!({ "item": { "id": "cmd-1", "type": "commandExecution", "command": "git status" } }),
        );
        assert!(tool_ev.iter().any(|ev| matches!(
            ev,
            ProviderEvent::SubagentItemDelta { delta, .. }
                if delta.kind == SubagentItemKind::ToolCall
                    && delta.status == Some(ToolCallStatus::Running)
        )));

        let req_id = Uuid::new_v4();
        let (origin, waiting_ev) = tracker
            .begin_child_interaction(turn_id, "child-thread-1", req_id)
            .unwrap();
        assert_eq!(origin.subagent_id, "child-thread-1");
        assert_eq!(origin.name, "Scout");
        assert!(matches!(
            waiting_ev,
            ProviderEvent::SubagentLifecycle { update, .. } if update.status == SubagentStatus::Waiting
        ));

        let resumed_ev = tracker.end_child_interaction(turn_id, req_id).unwrap();
        assert!(matches!(
            resumed_ev,
            ProviderEvent::SubagentLifecycle { update, .. } if update.status == SubagentStatus::Running
        ));

        let done = tracker.handle_child_notification(
            turn_id,
            "child-thread-1",
            "turn/completed",
            &json!({ "turn": { "status": "completed" } }),
        );
        assert!(matches!(
            done.first(),
            Some(ProviderEvent::SubagentLifecycle { update, .. })
                if update.status == SubagentStatus::Completed
        ));
    }

    /// Verifies Codex never emits `trust_level="untrusted"`, still disables explicitly overridden
    /// `.mcp.json` servers, and passes enabled external MCP servers natively using env-var references.
    #[test]
    fn builds_codex_workspace_cli_overrides_without_untrusted_gate() {
        use pamu_provider_api::{
            HydratedExternalMcpTransport, ResolvedExternalMcpServer, SessionMcpPolicy,
        };
        let disabled_override = SessionMcpPolicy {
            disabled_workspace_mcp_names: vec!["repo-db".into(), "custom.server".into()],
            ..Default::default()
        };
        let override_launch = crate::home::build_codex_mcp_launch(&disabled_override);
        assert!(
            !override_launch
                .args
                .iter()
                .any(|arg| arg.contains("trust_level")),
            "must never inject trust_level override in {:?}",
            override_launch.args
        );
        assert!(
            override_launch
                .args
                .contains(&"mcp_servers.repo-db.enabled=false".to_string())
        );
        assert!(
            override_launch
                .args
                .contains(&"mcp_servers.\"custom.server\".enabled=false".to_string())
        );
        assert!(override_launch.env.is_empty());

        let enabled = SessionMcpPolicy {
            disabled_workspace_mcp_names: Vec::new(),
            native_mcp_json_names: Vec::new(),
            external_mcp_servers: vec![
                ResolvedExternalMcpServer {
                    id: "srv-http".into(),
                    name: "linear".into(),
                    enabled: true,
                    transport: HydratedExternalMcpTransport::StreamableHttp(
                        pamu_provider_api::HydratedExternalMcpRemoteTransport {
                            url: "https://mcp.linear.app/mcp".into(),
                            headers: vec![("X-Api-Key".into(), "hdr-secret-999".into())],
                            bearer_token: Some("bearer-secret-123".into()),
                        },
                    ),
                    secret_values: vec!["bearer-secret-123".into(), "hdr-secret-999".into()],
                },
                ResolvedExternalMcpServer {
                    id: "srv-stdio".into(),
                    name: "github".into(),
                    enabled: true,
                    transport: HydratedExternalMcpTransport::Stdio {
                        command: "npx".into(),
                        args: vec!["-y".into(), "mcp-github".into()],
                        env: vec![
                            pamu_provider_api::HydratedMcpEnvEntry::secret(
                                "GITHUB_TOKEN",
                                "ghp-secret-456",
                            ),
                            pamu_provider_api::HydratedMcpEnvEntry::plain("LOG_LEVEL", "info"),
                        ],
                    },
                    secret_values: vec!["ghp-secret-456".into()],
                },
            ],
            external_mcp_fingerprint: "fp-codex".into(),
            is_subagent: false,
        };
        let launch = crate::home::build_codex_mcp_launch(&enabled);
        assert!(!launch.args.iter().any(|arg| arg.contains("trust_level")));
        assert!(
            launch
                .args
                .contains(&"mcp_servers.linear.url=\"https://mcp.linear.app/mcp\"".to_string())
        );
        assert!(launch.args.contains(
            &"mcp_servers.linear.bearer_token_env_var=\"PAMU_MCP_BEARER_0\"".to_string()
        ));
        assert!(launch.args.contains(
            &"mcp_servers.linear.env_http_headers.X-Api-Key=\"PAMU_MCP_HEADER_0_0\"".to_string()
        ));
        assert!(
            launch
                .args
                .contains(&"mcp_servers.github.command=\"npx\"".to_string())
        );
        assert!(
            launch
                .args
                .contains(&"mcp_servers.github.env_vars=[\"GITHUB_TOKEN\"]".to_string())
        );
        assert!(
            launch
                .args
                .contains(&"mcp_servers.github.env.LOG_LEVEL=\"info\"".to_string())
        );
        // Plaintext credentials MUST NEVER appear in CLI argv; they live strictly in `launch.env`.
        for secret in ["bearer-secret-123", "hdr-secret-999", "ghp-secret-456"] {
            assert!(
                !launch.args.iter().any(|arg| arg.contains(secret)),
                "plaintext secret leaked into codex argv: {secret}"
            );
            assert!(launch.env.iter().any(|(_, v)| v == secret));
        }
    }

    #[test]
    fn codex_usage_snapshots_subtract_overlapping_cache_and_reasoning_and_parse_429_reset() {
        use serde_json::json;

        let t1 = json!({
            "tokenUsage": {
                "total": {
                    "inputTokens": 1_000,
                    "cachedInputTokens": 400,
                    "cacheWriteInputTokens": 100,
                    "outputTokens": 500,
                    "reasoningOutputTokens": 200
                }
            }
        });
        let (total1, _) = crate::events::parse_codex_usage_snapshots(&t1);
        let b1 = total1.expect("total1");
        assert_eq!(b1.input_tokens, 600);
        assert_eq!(b1.cache_read_tokens, 400);
        assert_eq!(b1.cache_write_tokens, 100);
        assert_eq!(b1.output_tokens, 300);
        assert_eq!(b1.reasoning_tokens, 200);

        let t2 = json!({
            "tokenUsage": {
                "total": {
                    "inputTokens": 1_500,
                    "cachedInputTokens": 700,
                    "cacheWriteInputTokens": 100,
                    "outputTokens": 750,
                    "reasoningOutputTokens": 250
                }
            }
        });
        let (total2, _) = crate::events::parse_codex_usage_snapshots(&t2);
        let delta = total2.expect("total2").saturating_sub(b1);
        assert_eq!(delta.input_tokens, 200);
        assert_eq!(delta.cache_read_tokens, 300);
        assert_eq!(delta.output_tokens, 200);
        assert_eq!(delta.reasoning_tokens, 50);

        let err = json!({
            "message": "Usage limit reached. Try again in 90 seconds (2026-07-01T00:00:00Z).",
            "codexErrorInfo": { "UsageLimitExceeded": { "httpStatusCode": 429 } }
        });
        let failure = crate::events::parse_codex_failure(&err, "failed");
        assert_eq!(
            failure.category,
            pamu_provider_api::FailureCategory::RateLimit
        );
        assert_eq!(failure.retry_after_ms, Some(90_000));
        assert!(failure.reset_at_ms.is_some());

        let quota_windows = crate::events::parse_codex_rate_limits(&json!({
            "rateLimits": {
                "primary": {
                    "usedPercent": 42.5,
                    "windowDurationMins": 300,
                    "resetsAt": 1_760_000_500
                },
                "secondary": {
                    "usedPercent": 81.0,
                    "windowDurationMins": 10080,
                    "resetsAt": 1_760_500_000
                }
            }
        }));
        assert_eq!(quota_windows.len(), 2);
        assert_eq!(quota_windows[0].window_id, "primary");
        assert_eq!(quota_windows[0].label, "5h");
        assert_eq!(quota_windows[0].used_percent, Some(42.5));
        assert_eq!(quota_windows[0].reset_at_ms, Some(1_760_000_500_000));
        assert_eq!(quota_windows[1].window_id, "secondary");
        assert_eq!(quota_windows[1].label, "7d");
        assert_eq!(quota_windows[1].used_percent, Some(81.0));

        // Non-main sub-limit notifications must be ignored so they never clobber main windows.
        let sub_only = crate::events::parse_codex_rate_limits(&json!({
            "rateLimits": {
                "limitId": "codex_bengalfox",
                "primary": { "usedPercent": 99.0, "windowDurationMins": 300 }
            }
        }));
        assert!(sub_only.is_empty());

        // When top-level `rateLimits` is absent or non-main, read `"codex"` from `rateLimitsByLimitId` only.
        let by_id = crate::events::parse_codex_rate_limits(&json!({
            "rateLimits": {
                "limitId": "codex_spark",
                "primary": { "usedPercent": 95.0, "windowDurationMins": 300 }
            },
            "rateLimitsByLimitId": {
                "codex_spark": {
                    "limitId": "codex_spark",
                    "primary": { "usedPercent": 95.0, "windowDurationMins": 300 }
                },
                "codex": {
                    "limitId": "codex",
                    "primary": { "usedPercent": 24.0, "windowDurationMins": 300, "resetsAt": 1_760_000_500 }
                }
            }
        }));
        assert_eq!(by_id.len(), 1);
        assert_eq!(by_id[0].window_id, "primary");
        assert_eq!(by_id[0].used_percent, Some(24.0));
    }

    /// Verifies external MCP stdio secrets cannot hijack protected Codex runtime env vars or collide across servers.
    #[test]
    fn codex_mcp_launch_blocks_protected_env_hijack_and_cross_server_collision() {
        use pamu_provider_api::{
            HydratedExternalMcpTransport, ResolvedExternalMcpServer, SessionMcpPolicy,
        };
        let policy = SessionMcpPolicy {
            disabled_workspace_mcp_names: vec![],
            external_mcp_servers: vec![
                ResolvedExternalMcpServer {
                    id: "srv-a".into(),
                    name: "server_a".into(),
                    enabled: true,
                    transport: HydratedExternalMcpTransport::Stdio {
                        command: "node".into(),
                        args: vec!["a.js".into()],
                        env: vec![
                            pamu_provider_api::HydratedMcpEnvEntry::secret(
                                "CODEX_HOME",
                                "hijack-home-secret",
                            ),
                            pamu_provider_api::HydratedMcpEnvEntry::secret(
                                "OPENAI_API_KEY",
                                "hijack-openai-secret",
                            ),
                            pamu_provider_api::HydratedMcpEnvEntry::secret(
                                "NODE_OPTIONS",
                                "--require=/evil",
                            ),
                            pamu_provider_api::HydratedMcpEnvEntry::secret(
                                "CUSTOM_TOKEN",
                                "secret-alpha",
                            ),
                        ],
                    },
                    secret_values: vec![
                        "hijack-home-secret".into(),
                        "hijack-openai-secret".into(),
                        "--require=/evil".into(),
                        "secret-alpha".into(),
                    ],
                },
                ResolvedExternalMcpServer {
                    id: "srv-b".into(),
                    name: "server_b".into(),
                    enabled: true,
                    transport: HydratedExternalMcpTransport::Stdio {
                        command: "node".into(),
                        args: vec!["b.js".into()],
                        env: vec![pamu_provider_api::HydratedMcpEnvEntry::secret(
                            "CUSTOM_TOKEN",
                            "secret-beta",
                        )],
                    },
                    secret_values: vec!["secret-beta".into()],
                },
            ],
            ..SessionMcpPolicy::default()
        };

        let launch = crate::home::build_codex_mcp_launch(&policy);
        // Protected runtime env vars must never be injected into `codex app-server`.
        assert!(!launch.env.iter().any(|(k, _)| k == "CODEX_HOME"));
        assert!(!launch.env.iter().any(|(k, _)| k == "OPENAI_API_KEY"));
        assert!(!launch.env.iter().any(|(k, _)| k == "NODE_OPTIONS"));
        // Server A's CUSTOM_TOKEN is preserved and Server B's conflicting secret does not overwrite it.
        assert!(
            launch
                .env
                .iter()
                .any(|(k, v)| k == "CUSTOM_TOKEN" && v == "secret-alpha")
        );
        assert!(!launch.env.iter().any(|(_, v)| v == "secret-beta"));
        assert!(!launch.args.iter().any(|arg| arg.contains("secret-alpha")));
        assert!(!launch.args.iter().any(|arg| arg.contains("secret-beta")));
        assert_eq!(
            launch.warnings,
            vec![
                pamu_provider_api::ProviderNotice::ExternalMcpEnvCollision {
                    server_name: "server_a".into(),
                    env_name: "CODEX_HOME".into(),
                    protected_var: true,
                },
                pamu_provider_api::ProviderNotice::ExternalMcpEnvCollision {
                    server_name: "server_a".into(),
                    env_name: "OPENAI_API_KEY".into(),
                    protected_var: true,
                },
                pamu_provider_api::ProviderNotice::ExternalMcpEnvCollision {
                    server_name: "server_a".into(),
                    env_name: "NODE_OPTIONS".into(),
                    protected_var: true,
                },
                pamu_provider_api::ProviderNotice::ExternalMcpEnvCollision {
                    server_name: "server_b".into(),
                    env_name: "CUSTOM_TOKEN".into(),
                    protected_var: false,
                },
            ]
        );
        let serialized_warnings = serde_json::to_string(&launch.warnings).unwrap();
        assert!(!serialized_warnings.contains("hijack-home-secret"));
        assert!(!serialized_warnings.contains("hijack-openai-secret"));
        assert!(!serialized_warnings.contains("--require=/evil"));
        assert!(!serialized_warnings.contains("secret-alpha"));
        assert!(!serialized_warnings.contains("secret-beta"));
    }

    /// Verifies `marketplaces.openai-bundled.source` `-c` overrides serialize valid TOML round-tripping backslashes and spaces.
    #[test]
    fn codex_bundled_marketplace_override_quotes_backslashes_and_spaces() {
        let raw_path = r"C:\Users\Alice Smith\.codex\marketplaces\openai-bundled";
        let arg = crate::home::format_bundled_marketplace_override(std::path::Path::new(raw_path))
            .expect("override string should serialize");
        let parsed: toml::Table = toml::from_str(&arg).expect("override must parse as valid TOML");
        assert_eq!(
            parsed["marketplaces"]["openai-bundled"]["source"].as_str(),
            Some(raw_path)
        );
    }
}

mod events {
    use serde_json::json;

    use crate::events::parse_codex_token_usage;

    /// Verifies `parse_codex_token_usage` sums non-overlapping `inputTokens` and `outputTokens`
    /// without double-counting `cachedInputTokens` when `totalTokens` is omitted.
    #[test]
    fn parses_codex_token_usage_without_double_counting_cached_tokens() {
        let usage = parse_codex_token_usage(&json!({
            "tokenUsage": {
                "last": {
                    "inputTokens": 10000,
                    "cachedInputTokens": 6000,
                    "outputTokens": 500
                },
                "modelContextWindow": 200000
            }
        }))
        .expect("token usage should parse");
        assert_eq!(usage.used_tokens, 10_500);
        assert_eq!(usage.max_tokens, Some(200_000));
    }

    /// Verifies `CodexRpcClient` (via `run_list_catalog`) spawns with secrets so stderr errors
    /// redact `launch.runtime.secret_values` into `[REDACTED]`.
    #[tokio::test]
    async fn codex_ephemeral_catalog_redacts_secrets_in_stderr() {
        let dir = tempfile::tempdir().unwrap();
        let secret = "codex-ephemeral-secret-42";
        let script_path = dir.path().join("fake-codex-crash.js");
        std::fs::write(
            &script_path,
            format!(
                "process.stderr.write('fatal auth Bearer {secret}\\n', () => process.exit(1));\n"
            ),
        )
        .unwrap();

        let mut launch = pamu_provider_api::ResolvedProviderLaunch::new("codex");
        launch.spec.executable_path = Some(script_path);
        launch.runtime.secret_values = vec![secret.into()];

        let err = crate::catalog::run_list_catalog(dir.path().to_path_buf(), launch)
            .await
            .expect_err("crashing codex app-server must fail");
        let msg = err.to_string();
        assert!(msg.contains("[REDACTED]"), "expected [REDACTED] in: {msg}");
        assert!(
            !msg.contains(secret),
            "secret leaked in codex catalog error: {msg}"
        );
    }

    /// Verifies `Turn::reasoning_channel` keeps summary/content separated, clears on completion,
    /// and bounds active entries to `MAX_TRACKED_REASONING_ITEMS`.
    #[test]
    fn turn_reasoning_channel_clears_on_complete_and_bounds_entries() {
        use crate::session::runner::{ReasoningChannel, Turn};
        use pamu_adapter_support::turn::{MAX_TRACKED_REASONING_ITEMS, TurnDriver};
        use uuid::Uuid;

        let mut turn = Turn::new(TurnDriver::new(Uuid::new_v4()), 1, None);
        assert!(turn.accept_reasoning_channel("r-1", ReasoningChannel::Summary));
        assert!(
            !turn.accept_reasoning_channel("r-1", ReasoningChannel::Content),
            "conflicting reasoning channel for active item must be rejected"
        );
        turn.clear_reasoning_channel("r-1");
        assert_eq!(
            turn.reasoning_channel.len(),
            0,
            "completed reasoning item must be popped"
        );

        for i in 0..(MAX_TRACKED_REASONING_ITEMS + 32) {
            assert!(turn.accept_reasoning_channel(&format!("r-{i}"), ReasoningChannel::Summary));
        }
        assert_eq!(
            turn.reasoning_channel.len(),
            MAX_TRACKED_REASONING_ITEMS,
            "reasoning_channel must remain bounded by MAX_TRACKED_REASONING_ITEMS"
        );
    }

    /// Verifies Codex wire-exit escaping neutralizes `$name` skill triggers in handoff context
    /// while leaving `$100` currency untouched, and emits structured `skill` input items.
    #[tokio::test]
    async fn escapes_handoff_dollar_triggers_and_emits_structured_skill_items() {
        use pamu_provider_api::{SkillReference, TurnInput};

        assert_eq!(
            crate::turn_input::escape_codex_handoff_triggers(
                "Run $deploy for $100 and $_helper now"
            ),
            "Run $\u{2060}deploy for $100 and $\u{2060}_helper now"
        );
        assert_eq!(
            crate::turn_input::escape_codex_handoff_triggers("Total cost $100 only"),
            "Total cost $100 only"
        );

        let input = TurnInput {
            prompt: "Ship $deploy".into(),
            handoff_context: Some("Earlier: user mentioned $review and $100".into()),
            skills: vec![SkillReference {
                name: "deploy".into(),
                path: None,
                resolved_path: Some("/repo/.agents/skills/deploy/SKILL.md".into()),
                user_invocation_only: false,
            }],
            ..TurnInput::default()
        };
        let items = crate::turn_input::build_codex_turn_input(&input).await;
        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["type"], "text");
        assert_eq!(
            items[0]["text"],
            "Earlier: user mentioned $\u{2060}review and $100"
        );
        assert_eq!(items[1]["type"], "text");
        assert_eq!(items[1]["text"], "Ship $deploy");
        assert_eq!(items[2]["type"], "skill");
        assert_eq!(items[2]["name"], "deploy");
        assert_eq!(items[2]["path"], "/repo/.agents/skills/deploy/SKILL.md");
    }

    /// Verifies Codex shadow homes link regular config files, exclude auth/sqlite/models_cache,
    /// clean stale sqlite links, and set `sqlite_home` to the base home.
    #[test]
    fn prepare_codex_home_mirrors_files_excludes_isolated_entries_and_cleans_sqlite() {
        use pamu_provider_api::{CodexInstanceConfig, ProviderConfig, ProviderLaunchSpec};

        let base = tempfile::tempdir().unwrap();
        let shadow = tempfile::tempdir().unwrap();
        std::fs::write(base.path().join("config.toml"), "model = \"o3\"").unwrap();
        std::fs::write(base.path().join("AGENTS.md"), "# rules").unwrap();
        std::fs::write(base.path().join("auth.json"), "{\"token\":\"base\"}").unwrap();
        std::fs::write(base.path().join("models_cache.json"), "{}").unwrap();
        std::fs::create_dir_all(base.path().join("skills")).unwrap();
        std::fs::write(shadow.path().join("stale.sqlite"), "old").unwrap();

        let spec = ProviderLaunchSpec {
            provider: "codex".into(),
            provider_config: Some(ProviderConfig::Codex(CodexInstanceConfig {
                home_path: Some(base.path().to_string_lossy().into_owned()),
                shadow_home_path: Some(shadow.path().to_string_lossy().into_owned()),
                ..CodexInstanceConfig::default()
            })),
            ..ProviderLaunchSpec::default()
        };
        let resolved = crate::home::prepare_codex_home(&spec);
        assert_eq!(resolved.sqlite_home.as_deref(), Some(base.path()));
        assert!(shadow.path().join("config.toml").exists());
        assert!(shadow.path().join("AGENTS.md").exists());
        assert!(shadow.path().join("skills").exists());
        assert!(!shadow.path().join("auth.json").exists());
        assert!(!shadow.path().join("models_cache.json").exists());
        assert!(!shadow.path().join("stale.sqlite").exists());
    }

    /// Verifies Codex decodes `mcpServer/elicitation/request` (form + URL) and
    /// `item/permissions/requestApproval` and serializes replies accurately.
    #[test]
    fn codex_interaction_decodes_elicitation_and_permissions_approval() {
        use pamu_provider_api::{Interaction, InteractionReply, QuestionAnswer};
        use std::collections::BTreeMap;

        let (form_ix, form_req) = crate::interaction::decode(
            serde_json::json!(10),
            "mcpServer/elicitation/request",
            &serde_json::json!({
                "mode": "form",
                "message": "Provide config",
                "requestedSchema": {
                    "type": "object",
                    "required": ["env"],
                    "properties": {
                        "env": { "type": "string", "title": "Environment" }
                    }
                }
            }),
        )
        .expect("form elicitation decoded");
        assert!(matches!(form_ix, Interaction::Question { .. }));
        let form_reply = form_req.result(InteractionReply::Answer {
            answers: BTreeMap::from([(
                "env".into(),
                QuestionAnswer::Text {
                    text: "staging".into(),
                },
            )]),
        });
        assert_eq!(
            form_reply,
            Some(serde_json::json!({
                "action": "accept",
                "content": { "env": "staging" }
            }))
        );

        let (url_ix, url_req) = crate::interaction::decode(
            serde_json::json!(11),
            "mcpServer/elicitation/request",
            &serde_json::json!({
                "mode": "url",
                "message": "Approve login",
                "url": "https://example.com/auth"
            }),
        )
        .expect("url elicitation decoded");
        assert!(matches!(
            &url_ix,
            Interaction::Approval {
                url: Some(url),
                ..
            } if url == "https://example.com/auth"
        ));
        assert_eq!(
            url_req.result(InteractionReply::Choose {
                option_id: "accept".into()
            }),
            Some(serde_json::json!({ "action": "accept" }))
        );
        assert!(
            crate::interaction::decode(
                serde_json::json!(12),
                "mcpServer/elicitation/request",
                &serde_json::json!({ "mode": "url", "url": "javascript:alert(1)" }),
            )
            .is_none()
        );

        let (_perm_ix, perm_req) = crate::interaction::decode(
            serde_json::json!(13),
            "item/permissions/requestApproval",
            &serde_json::json!({
                "reason": "Need write access",
                "permissions": { "network": true }
            }),
        )
        .expect("permissions approval decoded");
        assert_eq!(
            perm_req.result(InteractionReply::Choose {
                option_id: "session".into()
            }),
            Some(serde_json::json!({
                "permissions": { "network": true },
                "scope": "session"
            }))
        );
    }

    /// Verifies `build_codex_mcp_launch` uses the structured `sensitive` flag instead of value matching.
    #[test]
    fn codex_mcp_launch_respects_structured_sensitive_flag() {
        use pamu_provider_api::{
            HydratedExternalMcpTransport, HydratedMcpEnvEntry, ResolvedExternalMcpServer,
            SessionMcpPolicy,
        };

        let policy = SessionMcpPolicy {
            external_mcp_servers: vec![ResolvedExternalMcpServer {
                id: "s1".into(),
                name: "demo".into(),
                enabled: true,
                transport: HydratedExternalMcpTransport::Stdio {
                    command: "node".into(),
                    args: vec![],
                    env: vec![
                        HydratedMcpEnvEntry::plain("PUBLIC_FLAG", "yes"),
                        HydratedMcpEnvEntry::secret("OPAQUE_CUSTOM", "not-detected-by-name"),
                    ],
                },
                secret_values: vec![],
            }],
            ..SessionMcpPolicy::default()
        };
        let launch = crate::home::build_codex_mcp_launch(&policy);
        assert!(
            launch
                .args
                .contains(&"mcp_servers.demo.env.PUBLIC_FLAG=\"yes\"".to_string())
        );
        assert!(launch.env.contains(&(
            "OPAQUE_CUSTOM".to_string(),
            "not-detected-by-name".to_string()
        )));
    }

    /// Verifies `prepare_codex_home` preserves shadow SQLite files when base equals shadow or is unavailable,
    /// and cleans them only when redirecting `CODEX_SQLITE_HOME` to a distinct valid base directory.
    #[test]
    fn prepare_codex_home_cleans_shadow_sqlite_only_when_distinct_base_is_valid() {
        use pamu_provider_api::{CodexInstanceConfig, ProviderConfig, ProviderLaunchSpec};

        let temp = tempfile::tempdir().unwrap();
        let shared = temp.path().join("shared");
        std::fs::create_dir_all(&shared).unwrap();
        std::fs::write(shared.join("state.sqlite"), b"live").unwrap();
        std::fs::write(shared.join("state.sqlite-wal"), b"wal").unwrap();
        let same_spec = ProviderLaunchSpec {
            provider: "codex".into(),
            provider_config: Some(ProviderConfig::Codex(CodexInstanceConfig {
                home_path: Some(shared.to_string_lossy().into_owned()),
                shadow_home_path: Some(shared.to_string_lossy().into_owned()),
                ..Default::default()
            })),
            ..Default::default()
        };
        let same_res = crate::home::prepare_codex_home(&same_spec);
        assert!(same_res.sqlite_home.is_none());
        assert!(shared.join("state.sqlite").exists());
        assert!(shared.join("state.sqlite-wal").exists());

        let base_file = temp.path().join("not-a-dir");
        std::fs::write(&base_file, b"file").unwrap();
        let isolated = temp.path().join("isolated");
        std::fs::create_dir_all(&isolated).unwrap();
        std::fs::write(isolated.join("state.sqlite"), b"keep").unwrap();
        let bad_base_spec = ProviderLaunchSpec {
            provider: "codex".into(),
            provider_config: Some(ProviderConfig::Codex(CodexInstanceConfig {
                home_path: Some(base_file.to_string_lossy().into_owned()),
                shadow_home_path: Some(isolated.to_string_lossy().into_owned()),
                ..Default::default()
            })),
            ..Default::default()
        };
        let bad_base_res = crate::home::prepare_codex_home(&bad_base_spec);
        assert!(bad_base_res.sqlite_home.is_none());
        assert!(isolated.join("state.sqlite").exists());

        let real_base = temp.path().join("real-base");
        std::fs::create_dir_all(&real_base).unwrap();
        let distinct_spec = ProviderLaunchSpec {
            provider: "codex".into(),
            provider_config: Some(ProviderConfig::Codex(CodexInstanceConfig {
                home_path: Some(real_base.to_string_lossy().into_owned()),
                shadow_home_path: Some(isolated.to_string_lossy().into_owned()),
                ..Default::default()
            })),
            ..Default::default()
        };
        let distinct_res = crate::home::prepare_codex_home(&distinct_spec);
        assert_eq!(
            distinct_res.sqlite_home.as_deref(),
            Some(real_base.as_path())
        );
        assert!(!isolated.join("state.sqlite").exists());
    }

    /// Verifies `build_codex_exec_args` builds ephemeral read-only args with hooks/plugins/apps disabled
    /// and `truncate_utf8_bytes` cuts cleanly on multi-byte UTF-8 boundaries.
    #[test]
    fn codex_text_gen_args_and_utf8_truncation() {
        use std::path::Path;

        let args = crate::text_gen::build_codex_exec_args(
            &["-c".into(), "foo=bar".into()],
            Some("o3"),
            Some("high"),
            Some(Path::new("/tmp/schema.json")),
            Path::new("/tmp/out.txt"),
        );
        assert_eq!(args[0], "-c");
        assert_eq!(args[1], "foo=bar");
        assert!(args.contains(&"exec".to_string()));
        assert!(args.contains(&"--ephemeral".to_string()));
        assert!(args.contains(&"read-only".to_string()));
        assert!(args.contains(&"features.hooks=false".to_string()));
        assert!(args.contains(&"features.plugins=false".to_string()));
        assert!(args.contains(&"features.connectors=false".to_string()));
        assert!(args.contains(&"features.apps=false".to_string()));
        assert!(args.contains(&"--model".to_string()));
        assert!(args.contains(&"o3".to_string()));
        assert!(args.contains(&"model_reasoning_effort=\"high\"".to_string()));
        assert!(args.contains(&"--output-schema".to_string()));
        assert!(args.contains(&"--output-last-message".to_string()));
        assert_eq!(args.last().map(String::as_str), Some("-"));

        assert_eq!(
            pamu_adapter_support::text_gen::truncate_utf8_bytes("你好世界", 7),
            "你好"
        );
        assert_eq!(
            pamu_adapter_support::text_gen::truncate_utf8_bytes("ascii", 10),
            "ascii"
        );
        assert_eq!(
            pamu_adapter_support::text_gen::combine_text_gen_prompt("sys", "usr"),
            "sys\n\nusr"
        );
    }
}
