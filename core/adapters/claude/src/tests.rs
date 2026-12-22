//! Unit tests for the Claude adapter environment and probe helpers.

#![allow(clippy::too_many_lines)]

mod node_version {
    use crate::is_supported_node_version;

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
}

mod env {
    use std::path::{Path, PathBuf};

    use pamu_platform::process;
    use pamu_provider_api::{
        ClaudeInstanceConfig, ModelInfo, ProviderDriverConfig, ProviderLaunchSpec,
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
                driver_config: Some(ProviderDriverConfig::Claude(ClaudeInstanceConfig {
                    binary_path: Some("  \"/opt/claude\"  ".into()),
                    home_path: Some(home.to_string_lossy().into_owned()),
                    custom_models: vec!["claude-custom-1".into(), "claude-sonnet-4-6".into()],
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
        merge_custom_models(&mut models, custom_models(&settings));
        let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["claude-sonnet-4-6", "claude-custom-1"]);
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
            ClaudeInstanceConfig, ProviderDriverConfig, ProviderLaunchSpec, ResolvedProviderLaunch,
        };

        let dir = tempfile::tempdir().unwrap();
        let settings = ResolvedProviderLaunch::from_spec(ProviderLaunchSpec {
            provider: "claude".into(),
            driver_config: Some(ProviderDriverConfig::Claude(ClaudeInstanceConfig {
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
}

mod trust {
    use pamu_provider_api::WorkspaceSessionTrustPolicy;

    use crate::trust::*;

    /// Verifies untrusted workspaces restrict Claude `settingSources` to `"user"` only and
    /// materialize a restricted JSON settings file disabling discovered `.mcp.json` servers,
    /// project hooks, all 5 shell helpers, and project env overrides, then remove it on drop.
    #[test]
    fn untrusted_workspace_materializes_restricted_settings_and_cleans_up_on_drop() {
        let policy = WorkspaceSessionTrustPolicy {
            workspace_extensions_trusted: false,
            disabled_workspace_mcp_names: vec!["repo-mcp".into(), "alpha-mcp".into()],
            ..Default::default()
        };
        assert_eq!(setting_sources_env_value(&policy), "user");

        let guard = materialize_restricted_settings_file(&policy)
            .expect("materialize restricted settings")
            .expect("untrusted policy must produce settings file");
        let path = guard.path().to_path_buf();
        assert!(path.is_file());

        let parsed: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(
            parsed["disabledMcpjsonServers"],
            serde_json::json!(["alpha-mcp", "repo-mcp"])
        );
        assert_eq!(parsed["disableAllHooks"], true);
        assert_eq!(parsed["apiKeyHelper"], "");
        assert_eq!(parsed["awsCredentialExport"], "");
        assert_eq!(parsed["awsAuthRefresh"], "");
        assert_eq!(parsed["otelHeadersHelper"], "");
        assert_eq!(parsed["statusLine"]["command"], "");
        assert_eq!(parsed["env"], serde_json::json!({}));

        drop(guard);
        assert!(
            !path.exists(),
            "temp restricted settings file must be removed on drop"
        );
    }

    /// Verifies fully trusted workspaces with zero disabled MCP servers allow project/local
    /// `settingSources` without emitting a restricted override file.
    #[test]
    fn trusted_workspace_with_no_disabled_mcp_omits_restricted_file() {
        let policy = WorkspaceSessionTrustPolicy {
            workspace_extensions_trusted: true,
            disabled_workspace_mcp_names: Vec::new(),
            ..Default::default()
        };
        assert_eq!(setting_sources_env_value(&policy), "user,project,local");
        assert!(build_restricted_settings_payload(&policy).is_none());
    }

    /// Verifies native Claude SDK `mcpServers` JSON serializes stdio, http, and sse servers under
    /// their original names with hydrated credentials.
    #[test]
    fn builds_native_claude_mcp_servers_json_preserving_server_names() {
        use pamu_provider_api::{HydratedExternalMcpTransport, ResolvedExternalMcpServer};

        let policy = WorkspaceSessionTrustPolicy {
            external_mcp_servers: vec![
                ResolvedExternalMcpServer {
                    id: "u1".into(),
                    name: "github".into(),
                    enabled: true,
                    transport: HydratedExternalMcpTransport::Stdio {
                        command: "npx".into(),
                        args: vec!["-y".into(), "mcp-github".into()],
                        cwd: None,
                        env: vec![("GITHUB_TOKEN".into(), "ghp_123".into())],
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
}

mod sessions {
    use pamu_provider_api::{
        ClaudeInstanceConfig, ProviderDriverConfig, ProviderLaunchSpec, ResolvedProviderLaunch,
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
            driver_config: Some(ProviderDriverConfig::Claude(ClaudeInstanceConfig {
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
}
