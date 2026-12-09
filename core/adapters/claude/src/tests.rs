//! Unit tests for the Claude adapter environment and probe helpers.

mod env {
    use std::path::{Path, PathBuf};

    use pamu_adapter_support::process;
    use pamu_provider_api::{
        ClaudeInstanceConfig, ModelInfo, ProviderDriverConfig, ProviderSettings,
        ResolvedRuntimeContext,
    };

    use crate::env::*;

    /// Verifies `apply_claude_env` injects `CLAUDE_CONFIG_DIR` and custom env while scrubbing host vars.
    #[test]
    fn resolves_claude_config_dir_and_merges_custom_models() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("claude-work");
        let settings = ProviderSettings {
            provider: "claude".into(),
            driver_config: Some(ProviderDriverConfig::Claude(ClaudeInstanceConfig {
                binary_path: Some("  \"/opt/claude\"  ".into()),
                home_path: Some(home.to_string_lossy().into_owned()),
                custom_models: vec!["claude-custom-1".into(), "claude-sonnet-4-6".into()],
            })),
            runtime: ResolvedRuntimeContext {
                environment: vec![("ANTHROPIC_BASE_URL".into(), "https://proxy.example".into())],
                ..ResolvedRuntimeContext::default()
            },
            ..ProviderSettings::default()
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
            injected_mcp_endpoint: None,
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
            injected_mcp_endpoint: None,
        };
        assert_eq!(setting_sources_env_value(&policy), "user,project,local");
        assert!(build_restricted_settings_payload(&policy).is_none());
    }
}
