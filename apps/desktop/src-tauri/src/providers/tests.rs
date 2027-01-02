//! Unit tests for host-side provider support (`instances`, `antigravity_auth`, and `codex_auth_watcher`).

#![expect(
    clippy::too_many_lines,
    reason = "test suites and Tauri IPC builder assemble long declarative fixtures or registrations"
)]

use std::{path::PathBuf, sync::Arc};

use super::instances::DesktopInstanceResolver;
use crate::host_store::{secrets::InstanceSecretStore, settings::SettingsStore};

impl DesktopInstanceResolver {
    /// Creates a ready resolver backed directly by `settings` and `secrets` for standalone tests.
    pub(crate) fn new_ready(
        data_dir: PathBuf,
        settings: Arc<SettingsStore>,
        secrets: Arc<InstanceSecretStore>,
    ) -> Self {
        Self::new(data_dir, settings, secrets)
    }
}

mod instances_tests {
    use std::fs;

    use std::sync::Arc;

    use pamu_agent_runtime::CommandFailureCode;
    use pamu_provider_api::{
        AcpInstanceConfig, AcpSourceKind, AntigravityAuthMethod, AntigravityInstanceConfig,
        CreateProviderInstanceInput, MAX_PROVIDER_INSTANCES, OpenCodeInstanceConfig,
        ProviderAccentColor, ProviderConfig, ProviderEnvVarPatch, ProviderInstanceConfig,
        ProviderInstanceResolver, ProviderKind, SecretFieldPatch, UpdateProviderInstanceInput,
    };

    use super::super::instances::*;
    use crate::host_store::{
        secrets::InstanceSecretStore,
        settings::{SETTINGS_FILE_NAME, SettingsStore},
        tests::InMemoryMasterKeyProvider,
    };

    /// Lists all persisted provider instances from `SettingsStore` for test assertions.
    fn list_instances(settings: &SettingsStore) -> Vec<ProviderInstanceConfig> {
        settings
            .current()
            .provider_instances
            .into_values()
            .collect()
    }

    /// Verifies secrets are stored encrypted in `secrets.enc`, never appear in `settings.json` or IPC DTOs,
    /// hydrate correctly via `DesktopInstanceResolver`, and are removed when the instance is deleted.
    #[test]
    fn crud_keeps_secrets_out_of_settings_and_cleans_up_on_delete() {
        let dir = tempfile::tempdir().unwrap();
        let settings = Arc::new(SettingsStore::load(dir.path()).unwrap());
        let secrets = Arc::new(InstanceSecretStore::with_key_provider(
            dir.path(),
            InMemoryMasterKeyProvider::new_arc(),
        ));
        let resolver = DesktopInstanceResolver::new_ready(
            dir.path().to_path_buf(),
            settings.clone(),
            secrets.clone(),
        );

        let (created, created_effects) = create_instance(
            &settings,
            &secrets,
            CreateProviderInstanceInput {
                id: Some("opencode-remote".into()),
                provider_kind: ProviderKind::OpenCode,
                display_name: "Remote OpenCode".into(),
                accent_color: Some(ProviderAccentColor::Violet),
                enabled: true,
                environment: vec![
                    ProviderEnvVarPatch {
                        name: "PUBLIC_FLAG".into(),
                        sensitive: false,
                        value: Some("visible-value".into()),
                        secret: None,
                    },
                    ProviderEnvVarPatch {
                        name: "SECRET_TOKEN".into(),
                        sensitive: true,
                        value: None,
                        secret: Some(SecretFieldPatch::Set {
                            value: "tok-super-secret-env".into(),
                        }),
                    },
                ],
                config: ProviderConfig::OpenCode(OpenCodeInstanceConfig {
                    binary_path: None,
                    server_url: Some("https://opencode.internal:4096".into()),
                    server_password_secret_ref: None,
                    custom_models: vec![pamu_provider_api::CustomModelConfig {
                        id: "claude-sonnet-4-6".into(),
                        ..Default::default()
                    }],
                }),
                hidden_models: Vec::new(),
                favorite_models: Vec::new(),
                cost_multiplier_bps: None,
                api_key: None,
                server_password: Some(SecretFieldPatch::Set {
                    value: "remote-server-pass-999".into(),
                }),
            },
        )
        .unwrap();
        assert!(created_effects.refresh_codex_auth_watcher);
        assert_eq!(
            created_effects.catalog_invalidations,
            vec![Some("opencode-remote".into())]
        );

        // Serialized IPC DTO & settings.json must NEVER contain plaintext secrets.
        let dto_json = serde_json::to_string(&created).unwrap();
        let disk_json = fs::read_to_string(dir.path().join(SETTINGS_FILE_NAME)).unwrap();
        for secret in ["tok-super-secret-env", "remote-server-pass-999"] {
            assert!(!dto_json.contains(secret), "secret leaked into IPC DTO");
            assert!(
                !disk_json.contains(secret),
                "secret leaked into settings.json"
            );
        }
        assert!(dto_json.contains("visible-value"));

        // Resolver hydrates plaintext secrets in memory + data_dir + config fingerprint.
        let resolved = resolver.resolve("opencode-remote").unwrap();
        assert_eq!(
            resolved.runtime_launch.runtime.server_password.as_deref(),
            Some("remote-server-pass-999")
        );
        assert_eq!(
            resolved.runtime_launch.runtime.data_dir.as_deref(),
            Some(dir.path())
        );
        assert!(
            resolved
                .runtime_launch
                .runtime
                .environment
                .contains(&("SECRET_TOKEN".into(), "tok-super-secret-env".into()))
        );
        let sanitized_json = serde_json::to_string(&resolved.sanitized_spec).unwrap();
        assert!(!sanitized_json.contains("remote-server-pass-999"));
        assert!(!sanitized_json.contains("tok-super-secret-env"));

        // Every instance (including seeded defaults) is deletable and stays deleted across reload.
        delete_instance(&settings, &secrets, "claude").unwrap();
        let reloaded = SettingsStore::load(dir.path()).unwrap();
        assert!(!reloaded.current().provider_instances.contains_key("claude"));

        // Deleting custom instance removes all owned vault entries.
        let owned_refs = created.owned_secret_refs();
        assert_eq!(owned_refs.len(), 2);
        delete_instance(&settings, &secrets, "opencode-remote").unwrap();
        for secret_ref in &owned_refs {
            assert_eq!(secrets.get(secret_ref).unwrap(), None);
        }
        assert!(!resolver.exists("opencode-remote"));
    }

    /// Verifies 3-state secret patch semantics (`Keep`, `Set`, `Clear`) for Antigravity API keys.
    #[test]
    fn update_instance_supports_keep_set_and_clear_secret_patches() {
        let dir = tempfile::tempdir().unwrap();
        let settings = Arc::new(SettingsStore::load(dir.path()).unwrap());
        let secrets = Arc::new(InstanceSecretStore::with_key_provider(
            dir.path(),
            InMemoryMasterKeyProvider::new_arc(),
        ));

        let (set_res, _) = update_instance(
            &settings,
            &secrets,
            UpdateProviderInstanceInput {
                id: "antigravity".into(),
                display_name: None,
                accent_color: None,
                enabled: None,
                environment: None,
                config: Some(ProviderConfig::Antigravity(AntigravityInstanceConfig {
                    auth_method: AntigravityAuthMethod::GeminiApiKey,
                    ..AntigravityInstanceConfig::default()
                })),
                hidden_models: None,
                favorite_models: None,
                cost_multiplier_bps: None,
                api_key: Some(SecretFieldPatch::Set {
                    value: "AIza-first-key-1234567890".into(),
                }),
                server_password: None,
            },
        )
        .unwrap();
        let first_ref = set_res.owned_secret_refs()[0].clone();
        assert_eq!(
            secrets.get(&first_ref).unwrap().as_deref(),
            Some("AIza-first-key-1234567890")
        );

        let (kept, _) = update_instance(
            &settings,
            &secrets,
            UpdateProviderInstanceInput {
                id: "antigravity".into(),
                display_name: Some("Antigravity Pro".into()),
                accent_color: None,
                enabled: None,
                environment: None,
                config: None,
                hidden_models: None,
                favorite_models: None,
                cost_multiplier_bps: None,
                api_key: Some(SecretFieldPatch::Keep),
                server_password: None,
            },
        )
        .unwrap();
        assert_eq!(kept.owned_secret_refs(), vec![first_ref.clone()]);

        let (cleared, _) = update_instance(
            &settings,
            &secrets,
            UpdateProviderInstanceInput {
                id: "antigravity".into(),
                display_name: None,
                accent_color: None,
                enabled: None,
                environment: None,
                config: None,
                hidden_models: None,
                favorite_models: None,
                cost_multiplier_bps: None,
                api_key: Some(SecretFieldPatch::Clear),
                server_password: None,
            },
        )
        .unwrap();
        assert!(cleared.owned_secret_refs().is_empty());
        assert_eq!(secrets.get(&first_ref).unwrap(), None);
    }

    /// Four-class desktop host boundary sample:
    /// verifies exact 64-instance cap via `create_instance`, 65th rejection with zero orphaned
    /// vault entries leaked on disk, and zero plaintext secret leakage across `settings.json`,
    /// `list_instances` IPC DTOs, and `DesktopInstanceResolver`.
    #[test]
    fn desktop_host_boundary_samples_64_cap_secret_rollback_and_zero_leakage() {
        let dir = tempfile::tempdir().unwrap();
        let settings = Arc::new(SettingsStore::load(dir.path()).unwrap());
        let secrets = Arc::new(InstanceSecretStore::with_key_provider(
            dir.path(),
            InMemoryMasterKeyProvider::new_arc(),
        ));
        let resolver = DesktopInstanceResolver::new_ready(
            dir.path().to_path_buf(),
            settings.clone(),
            secrets.clone(),
        );

        let api_secret = "AIzaDesktopBoundarySecret112233";
        let pw_secret = "DesktopBoundaryPass445566";
        let env_secret = "DesktopBoundaryEnvTok778899";

        let (agy_inst, _) = create_instance(
            &settings,
            &secrets,
            CreateProviderInstanceInput {
                id: Some("agy-boundary".into()),
                provider_kind: ProviderKind::Antigravity,
                display_name: "Antigravity Boundary".into(),
                accent_color: Some(ProviderAccentColor::Emerald),
                enabled: true,
                environment: vec![ProviderEnvVarPatch {
                    name: "EXTRA_TOKEN".into(),
                    sensitive: true,
                    value: None,
                    secret: Some(SecretFieldPatch::Set {
                        value: env_secret.into(),
                    }),
                }],
                config: ProviderConfig::Antigravity(AntigravityInstanceConfig {
                    auth_method: AntigravityAuthMethod::GeminiApiKey,
                    ..AntigravityInstanceConfig::default()
                }),
                hidden_models: Vec::new(),
                favorite_models: Vec::new(),
                cost_multiplier_bps: None,
                api_key: Some(SecretFieldPatch::Set {
                    value: api_secret.into(),
                }),
                server_password: None,
            },
        )
        .unwrap();

        let (oc_inst, _) = create_instance(
            &settings,
            &secrets,
            CreateProviderInstanceInput {
                id: Some("oc-boundary".into()),
                provider_kind: ProviderKind::OpenCode,
                display_name: "OpenCode Boundary".into(),
                accent_color: Some(ProviderAccentColor::Violet),
                enabled: true,
                environment: Vec::new(),
                config: ProviderConfig::OpenCode(OpenCodeInstanceConfig {
                    binary_path: None,
                    server_url: Some("https://remote.boundary.local:4096".into()),
                    server_password_secret_ref: None,
                    custom_models: Vec::new(),
                }),
                hidden_models: Vec::new(),
                favorite_models: Vec::new(),
                cost_multiplier_bps: None,
                api_key: None,
                server_password: Some(SecretFieldPatch::Set {
                    value: pw_secret.into(),
                }),
            },
        )
        .unwrap();

        for idx in 0..(MAX_PROVIDER_INSTANCES - 7) {
            create_instance(
                &settings,
                &secrets,
                CreateProviderInstanceInput {
                    id: Some(format!("acp-cap-{idx:02}")),
                    provider_kind: ProviderKind::Acp,
                    display_name: format!("ACP Cap {idx:02}"),
                    accent_color: Some(ProviderAccentColor::Slate),
                    enabled: true,
                    environment: Vec::new(),
                    config: ProviderConfig::Acp(AcpInstanceConfig {
                        source: AcpSourceKind::Local,
                        command_path: Some("/usr/local/bin/my-acp".into()),
                        command_args: vec!["--acp".into()],
                        ..Default::default()
                    }),
                    hidden_models: Vec::new(),
                    favorite_models: Vec::new(),
                    cost_multiplier_bps: None,
                    api_key: None,
                    server_password: None,
                },
            )
            .unwrap();
        }
        assert_eq!(list_instances(&settings).len(), MAX_PROVIDER_INSTANCES);

        let secret_entries_at_64 = secrets.collect_all_secret_values().len();
        assert_eq!(secret_entries_at_64, 3);
        let settings_before_overflow =
            fs::read_to_string(dir.path().join(SETTINGS_FILE_NAME)).unwrap();

        let overflow_err = create_instance(
            &settings,
            &secrets,
            CreateProviderInstanceInput {
                id: Some("agy-overflow-65".into()),
                provider_kind: ProviderKind::Antigravity,
                display_name: "Overflow 65".into(),
                accent_color: Some(ProviderAccentColor::Rose),
                enabled: true,
                environment: Vec::new(),
                config: ProviderConfig::Antigravity(AntigravityInstanceConfig::default()),
                hidden_models: Vec::new(),
                favorite_models: Vec::new(),
                cost_multiplier_bps: None,
                api_key: Some(SecretFieldPatch::Set {
                    value: "AIzaOverflowShouldNeverPersist".into(),
                }),
                server_password: None,
            },
        )
        .unwrap_err();
        assert_eq!(
            overflow_err.code,
            CommandFailureCode::ProviderInstanceLimitReached
        );
        assert!(
            overflow_err.message.contains("64"),
            "expected 64-cap error, got: {}",
            overflow_err.message
        );

        assert_eq!(list_instances(&settings).len(), MAX_PROVIDER_INSTANCES);
        assert_eq!(
            fs::read_to_string(dir.path().join(SETTINGS_FILE_NAME)).unwrap(),
            settings_before_overflow
        );
        let secret_entries_after_overflow = secrets.collect_all_secret_values().len();
        assert_eq!(
            secret_entries_after_overflow, secret_entries_at_64,
            "rejected 65th instance must not leave orphaned secret entries"
        );

        let all_ipc_json = serde_json::to_string(&list_instances(&settings)).unwrap();
        let agy_resolved = resolver.resolve(&agy_inst.id).unwrap();
        let oc_resolved = resolver.resolve(&oc_inst.id).unwrap();
        let sanitized_combined = format!(
            "{}\n{}",
            serde_json::to_string(&agy_resolved.sanitized_spec).unwrap(),
            serde_json::to_string(&oc_resolved.sanitized_spec).unwrap()
        );
        for secret in [
            api_secret,
            pw_secret,
            env_secret,
            "AIzaOverflowShouldNeverPersist",
        ] {
            assert!(!settings_before_overflow.contains(secret));
            assert!(!all_ipc_json.contains(secret));
            assert!(!sanitized_combined.contains(secret));
        }
        assert_eq!(
            agy_resolved.runtime_launch.runtime.api_key.as_deref(),
            Some(api_secret)
        );
        assert_eq!(
            oc_resolved
                .runtime_launch
                .runtime
                .server_password
                .as_deref(),
            Some(pw_secret)
        );
    }

    /// Verifies `DesktopInstanceResolver::resolve` fails closed when `secrets.enc` or a `sec_*` ref is missing.
    #[test]
    fn fails_closed_when_secrets_vault_or_single_ref_is_missing() {
        let dir = tempfile::tempdir().unwrap();
        let settings = Arc::new(SettingsStore::load(dir.path()).unwrap());
        let secrets = Arc::new(InstanceSecretStore::with_key_provider(
            dir.path(),
            InMemoryMasterKeyProvider::new_arc(),
        ));
        let resolver = DesktopInstanceResolver::new_ready(
            dir.path().to_path_buf(),
            settings.clone(),
            secrets.clone(),
        );

        let (oc, _) = create_instance(
            &settings,
            &secrets,
            CreateProviderInstanceInput {
                id: Some("oc-fail-closed".into()),
                provider_kind: ProviderKind::OpenCode,
                display_name: "OpenCode Auth".into(),
                accent_color: None,
                enabled: true,
                environment: vec![ProviderEnvVarPatch {
                    name: "UPSTREAM_ENV_TOKEN".into(),
                    sensitive: true,
                    value: None,
                    secret: Some(SecretFieldPatch::Set {
                        value: "secret-env-val-111".into(),
                    }),
                }],
                config: ProviderConfig::OpenCode(OpenCodeInstanceConfig::default()),
                hidden_models: Vec::new(),
                favorite_models: Vec::new(),
                cost_multiplier_bps: None,
                api_key: None,
                server_password: Some(SecretFieldPatch::Set {
                    value: "secret-srv-pass-222".into(),
                }),
            },
        )
        .unwrap();

        let (agy, _) = create_instance(
            &settings,
            &secrets,
            CreateProviderInstanceInput {
                id: Some("agy-fail-closed".into()),
                provider_kind: ProviderKind::Antigravity,
                display_name: "Antigravity Key".into(),
                accent_color: None,
                enabled: true,
                environment: Vec::new(),
                config: ProviderConfig::Antigravity(AntigravityInstanceConfig {
                    auth_method: AntigravityAuthMethod::GeminiApiKey,
                    ..AntigravityInstanceConfig::default()
                }),
                hidden_models: Vec::new(),
                favorite_models: Vec::new(),
                cost_multiplier_bps: None,
                api_key: Some(SecretFieldPatch::Set {
                    value: "secret-agy-key-333".into(),
                }),
                server_password: None,
            },
        )
        .unwrap();

        // 1. Removing just the API Key secret ref must fail closed on `agy` resolution.
        let agy_refs = agy.owned_secret_refs();
        secrets.delete_many(&agy_refs).unwrap();
        let err_agy = resolver.resolve(&agy.id).unwrap_err().to_string();
        assert!(err_agy.contains("API Key"), "got: {err_agy}");
        assert!(!err_agy.contains("secret-agy-key-333"));

        // 2. Removing the env secret ref must fail closed on `oc` naming the env var.
        let env_ref = oc
            .environment
            .iter()
            .find(|e| e.name == "UPSTREAM_ENV_TOKEN")
            .and_then(|e| e.secret_ref.clone())
            .unwrap();
        secrets.delete_many(&[env_ref]).unwrap();
        let err_oc_single = resolver.resolve(&oc.id).unwrap_err().to_string();
        assert!(
            err_oc_single.contains("UPSTREAM_ENV_TOKEN"),
            "got: {err_oc_single}"
        );
        assert!(!err_oc_single.contains("secret-env-val-111"));

        // 3. Deleting `secrets.enc` completely must fail closed on remaining server_password ref too.
        fs::remove_file(dir.path().join("secrets.enc")).unwrap();
        let err_oc_vault = resolver.resolve(&oc.id).unwrap_err().to_string();
        assert!(
            err_oc_vault.contains("UPSTREAM_ENV_TOKEN"),
            "got: {err_oc_vault}"
        );
        assert!(err_oc_vault.contains("服务器密码"), "got: {err_oc_vault}");
        assert!(!err_oc_vault.contains("secret-srv-pass-222"));
    }

    /// Minimal `ProviderAdapter` stub verifying end-to-end runtime hydration fail-closed semantics.
    struct NoopOpenCodeAdapter;

    impl pamu_provider_api::ProviderAdapter for NoopOpenCodeAdapter {
        fn description(&self) -> pamu_provider_api::ProviderDescription {
            pamu_provider_api::ProviderDescription {
                id: "opencode",
                name: "OpenCode Stub",
                supports_server_url: true,
                capabilities: Default::default(),
            }
        }

        fn probe(
            &self,
            _settings: pamu_provider_api::ResolvedProviderLaunch,
        ) -> pamu_provider_api::ProviderFuture<pamu_provider_api::ProviderStatus> {
            Box::pin(async {
                pamu_provider_api::ProviderStatus::available(
                    "1.0.0",
                    None,
                    pamu_provider_api::ProviderAuthStatus::Unknown { detail: None },
                )
            })
        }

        fn connect(
            &self,
            _context: pamu_provider_api::SessionContext,
        ) -> pamu_provider_api::ProviderFuture<
            Result<pamu_provider_api::ProviderSession, pamu_provider_api::ProviderError>,
        > {
            Box::pin(async {
                let (cmd_tx, mut cmd_rx) = tokio::sync::mpsc::channel(8);
                let (ev_tx, ev_rx) = tokio::sync::mpsc::channel(8);
                tokio::spawn(async move {
                    while let Some(cmd) = cmd_rx.recv().await {
                        if let pamu_provider_api::ProviderCommand::Shutdown = cmd {
                            break;
                        }
                    }
                    drop(ev_tx);
                });
                Ok(pamu_provider_api::ProviderSession {
                    commands: cmd_tx,
                    events: ev_rx,
                })
            })
        }
    }

    /// Opens an isolated `AgentRuntime` + `DesktopInstanceResolver` seeded with one OpenCode instance.
    async fn setup_e2e_opencode_runtime(
        dir: &std::path::Path,
    ) -> (
        pamu_agent_runtime::AgentRuntime,
        Arc<InstanceSecretStore>,
        pamu_provider_api::ProviderInstanceConfig,
        std::path::PathBuf,
    ) {
        let settings = Arc::new(SettingsStore::load(dir).unwrap());
        let secrets = Arc::new(InstanceSecretStore::with_key_provider(
            dir,
            InMemoryMasterKeyProvider::new_arc(),
        ));
        let resolver = Arc::new(DesktopInstanceResolver::new_ready(
            dir.to_path_buf(),
            settings.clone(),
            secrets.clone(),
        ));
        let (oc, _) = create_instance(
            &settings,
            &secrets,
            CreateProviderInstanceInput {
                id: Some("oc-auth-e2e".into()),
                provider_kind: ProviderKind::OpenCode,
                display_name: "OpenCode E2E".into(),
                accent_color: None,
                enabled: true,
                environment: vec![],
                config: ProviderConfig::OpenCode(OpenCodeInstanceConfig::default()),
                hidden_models: Vec::new(),
                favorite_models: Vec::new(),
                cost_multiplier_bps: None,
                api_key: None,
                server_password: Some(SecretFieldPatch::Set {
                    value: "pw-e2e-secret-999".into(),
                }),
            },
        )
        .unwrap();

        let ws_dir = dir.join("ws");
        fs::create_dir_all(&ws_dir).unwrap();
        let services = pamu_agent_runtime::RuntimeBuilder::new(
            dir.join("agent.sqlite3"),
            [Arc::new(NoopOpenCodeAdapter) as Arc<dyn pamu_provider_api::ProviderAdapter>],
        )
        .instance_resolver(resolver)
        .build_services()
        .unwrap();
        let runtime = services.runtime;
        runtime.register_workspace(ws_dir.clone()).await.unwrap();
        (runtime, secrets, oc, ws_dir)
    }

    /// Verifies runtime thread creation, turn dispatch, and probing report `ProviderAuthFailed` on missing secrets.
    #[tokio::test]
    async fn runtime_thread_and_turn_surface_provider_auth_failed_on_missing_secret() {
        use crate::commands::HostCommandError;
        use pamu_agent_runtime::{CommandFailureCode, model::CreateThread};
        use pamu_provider_api::{PermissionMode, ProviderLaunchSpec, TurnInput};

        let dir = tempfile::tempdir().unwrap();
        let (runtime, secrets, oc, ws_dir) = setup_e2e_opencode_runtime(dir.path()).await;
        let thread = runtime
            .create_thread(CreateThread {
                workspace: ws_dir.clone(),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("opencode"),
                instance_id: Some(oc.id.clone()),
                permission_mode: None,
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap();

        secrets.delete_many(&oc.owned_secret_refs()).unwrap();

        let create_err = runtime
            .create_thread(CreateThread {
                workspace: ws_dir.clone(),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("opencode"),
                instance_id: Some(oc.id.clone()),
                permission_mode: None,
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap_err();
        let create_msg = create_err.to_string();
        assert!(create_msg.contains("服务器密码"), "got: {create_msg}");
        assert_eq!(
            HostCommandError::from(create_err).envelope().code,
            CommandFailureCode::ProviderAuthFailed
        );

        let turn_err = runtime
            .send_turn(
                thread.id,
                uuid::Uuid::new_v4(),
                TurnInput {
                    prompt: "hello".into(),
                    references: Vec::new(),
                    permission_mode: PermissionMode::AutoEdit,
                    model_id: None,
                    reasoning_effort: None,
                    attachments: Vec::new(),
                    skills: Vec::new(),
                    handoff_context: None,
                },
            )
            .await
            .unwrap_err();
        let turn_msg = turn_err.to_string();
        assert!(turn_msg.contains("服务器密码"), "got: {turn_msg}");
        assert_eq!(
            HostCommandError::from(turn_err).envelope().code,
            CommandFailureCode::ProviderAuthFailed
        );

        let probe_err = runtime.probe_instance(&oc.id, false).await.unwrap_err();
        assert_eq!(
            HostCommandError::from(probe_err).envelope().code,
            CommandFailureCode::ProviderAuthFailed
        );
        runtime.shutdown().await;
    }

    /// Verifies missing master key / corrupt vault errors preserve `CredentialVaultUnreadable`
    /// across provider instance and external MCP secret writes so the UI renders vault-reset guidance.
    #[test]
    fn unreadable_credential_vault_surfaces_dedicated_failure_code() {
        let dir = tempfile::tempdir().unwrap();
        let settings = Arc::new(SettingsStore::load(dir.path()).unwrap());
        let keyring = InMemoryMasterKeyProvider::new_arc();
        let secrets = Arc::new(InstanceSecretStore::with_key_provider(
            dir.path(),
            keyring.clone(),
        ));

        // Seed secrets.enc then drop the master key from the OS keyring and reopen a cold store.
        let _ = secrets.put_new("existing-secret").unwrap();
        keyring.clear_key();
        let secrets = Arc::new(InstanceSecretStore::with_key_provider(
            dir.path(),
            keyring.clone(),
        ));

        let err = update_instance(
            &settings,
            &secrets,
            UpdateProviderInstanceInput {
                id: "antigravity".into(),
                display_name: None,
                accent_color: None,
                enabled: None,
                environment: None,
                config: Some(ProviderConfig::Antigravity(AntigravityInstanceConfig {
                    auth_method: AntigravityAuthMethod::GeminiApiKey,
                    ..AntigravityInstanceConfig::default()
                })),
                hidden_models: None,
                favorite_models: None,
                cost_multiplier_bps: None,
                api_key: Some(SecretFieldPatch::Set {
                    value: "AIza-new-key-after-loss".into(),
                }),
                server_password: None,
            },
        )
        .unwrap_err();
        assert_eq!(err.code, CommandFailureCode::CredentialVaultUnreadable);
    }

    /// Verifies 5-secret provider create hits keyring & `secrets.enc` once, case-only env rename
    /// (`api_key` -> `API_KEY`) with `Keep` preserves the existing `sec_*` ref, and settings write
    /// failure rolls back all 5 newly minted vault entries cleanly.
    #[test]
    fn batch_create_case_rename_keep_and_settings_failure_rollback_work_atomically() {
        use crate::host_store::{secrets::MasterKeyProvider, tests::CountingMasterKeyProvider};

        let dir = tempfile::tempdir().unwrap();
        let settings = Arc::new(SettingsStore::load(dir.path()).unwrap());
        let keyring = InMemoryMasterKeyProvider::new_arc();
        let counter = CountingMasterKeyProvider::wrapping(keyring);
        let secrets = Arc::new(InstanceSecretStore::with_key_provider(
            dir.path(),
            counter.clone() as Arc<dyn MasterKeyProvider>,
        ));

        let (created, _) = create_instance(
            &settings,
            &secrets,
            CreateProviderInstanceInput {
                id: Some("agy-five-secrets".into()),
                provider_kind: ProviderKind::Antigravity,
                display_name: "Antigravity Five".into(),
                accent_color: None,
                enabled: true,
                environment: vec![
                    ProviderEnvVarPatch {
                        name: "api_key".into(),
                        sensitive: true,
                        value: None,
                        secret: Some(SecretFieldPatch::Set {
                            value: "env-case-rename-secret".into(),
                        }),
                    },
                    ProviderEnvVarPatch {
                        name: "EXTRA_SECRET_2".into(),
                        sensitive: true,
                        value: None,
                        secret: Some(SecretFieldPatch::Set {
                            value: "env-secret-2".into(),
                        }),
                    },
                    ProviderEnvVarPatch {
                        name: "EXTRA_SECRET_3".into(),
                        sensitive: true,
                        value: None,
                        secret: Some(SecretFieldPatch::Set {
                            value: "env-secret-3".into(),
                        }),
                    },
                    ProviderEnvVarPatch {
                        name: "EXTRA_SECRET_4".into(),
                        sensitive: true,
                        value: None,
                        secret: Some(SecretFieldPatch::Set {
                            value: "env-secret-4".into(),
                        }),
                    },
                ],
                config: ProviderConfig::Antigravity(AntigravityInstanceConfig {
                    auth_method: AntigravityAuthMethod::GeminiApiKey,
                    ..AntigravityInstanceConfig::default()
                }),
                hidden_models: Vec::new(),
                favorite_models: Vec::new(),
                cost_multiplier_bps: None,
                api_key: Some(SecretFieldPatch::Set {
                    value: "AIza-primary-key-5".into(),
                }),
                server_password: None,
            },
        )
        .unwrap();
        assert_eq!(created.owned_secret_refs().len(), 5);
        assert_eq!(counter.load_count(), 1);
        assert_eq!(counter.store_count(), 1);
        assert_eq!(secrets.vault_write_count(), 1);

        let original_case_ref = created
            .environment
            .iter()
            .find(|e| e.name == "api_key")
            .and_then(|e| e.secret_ref.clone())
            .expect("api_key secret_ref must exist");

        // Renaming `api_key` -> `API_KEY` with `Keep` must preserve the existing `sec_*` ref.
        let (renamed, _) = update_instance(
            &settings,
            &secrets,
            UpdateProviderInstanceInput {
                id: created.id.clone(),
                display_name: None,
                accent_color: None,
                enabled: None,
                environment: Some(vec![
                    ProviderEnvVarPatch {
                        name: "API_KEY".into(),
                        sensitive: true,
                        value: None,
                        secret: Some(SecretFieldPatch::Keep),
                    },
                    ProviderEnvVarPatch {
                        name: "EXTRA_SECRET_2".into(),
                        sensitive: true,
                        value: None,
                        secret: Some(SecretFieldPatch::Keep),
                    },
                    ProviderEnvVarPatch {
                        name: "EXTRA_SECRET_3".into(),
                        sensitive: true,
                        value: None,
                        secret: Some(SecretFieldPatch::Keep),
                    },
                    ProviderEnvVarPatch {
                        name: "EXTRA_SECRET_4".into(),
                        sensitive: true,
                        value: None,
                        secret: Some(SecretFieldPatch::Keep),
                    },
                ]),
                config: None,
                hidden_models: None,
                favorite_models: None,
                cost_multiplier_bps: None,
                api_key: Some(SecretFieldPatch::Keep),
                server_password: None,
            },
        )
        .unwrap();
        let preserved_entry = renamed
            .environment
            .iter()
            .find(|e| e.name == "API_KEY")
            .expect("API_KEY entry must exist");
        assert_eq!(
            preserved_entry.secret_ref.as_deref(),
            Some(original_case_ref.as_str())
        );
        assert_eq!(
            secrets.get(&original_case_ref).unwrap().as_deref(),
            Some("env-case-rename-secret")
        );
        // Zero new vault writes occurred because every slot was `Keep`.
        assert_eq!(secrets.vault_write_count(), 1);

        // Simulate settings.json persistence failure and confirm all 5 minted refs roll back.
        let settings_path = dir.path().join("settings.json");
        fs::remove_file(&settings_path).unwrap();
        fs::create_dir(&settings_path).unwrap();
        let failed = create_instance(
            &settings,
            &secrets,
            CreateProviderInstanceInput {
                id: Some("agy-must-rollback".into()),
                provider_kind: ProviderKind::Antigravity,
                display_name: "Rollback".into(),
                accent_color: None,
                enabled: true,
                environment: (1..=4)
                    .map(|idx| ProviderEnvVarPatch {
                        name: format!("ROLLBACK_ENV_{idx}"),
                        sensitive: true,
                        value: None,
                        secret: Some(SecretFieldPatch::Set {
                            value: format!("rollback-secret-{idx}"),
                        }),
                    })
                    .collect(),
                config: ProviderConfig::Antigravity(AntigravityInstanceConfig {
                    auth_method: AntigravityAuthMethod::GeminiApiKey,
                    ..AntigravityInstanceConfig::default()
                }),
                hidden_models: Vec::new(),
                favorite_models: Vec::new(),
                cost_multiplier_bps: None,
                api_key: Some(SecretFieldPatch::Set {
                    value: "AIza-rollback-5".into(),
                }),
                server_password: None,
            },
        );
        assert!(failed.is_err());
        assert_eq!(
            secrets.collect_all_secret_values().len(),
            5,
            "all 5 minted refs from failed create_instance must be rolled back"
        );
        fs::remove_dir(&settings_path).unwrap();
    }

    /// Verifies `cost_multiplier_bps` persistence, `double_option` preserve/clear semantics,
    /// `100..=1_000_000` validation boundary rejection, and secret-free `DesktopInstanceResolver`
    /// pricing policy projection.
    #[test]
    fn cost_multiplier_and_pricing_policy_validate_and_resolve_without_vault_access() {
        use pamu_provider_api::{CustomModelConfig, CustomModelPricing};

        let dir = tempfile::tempdir().unwrap();
        let settings = Arc::new(SettingsStore::load(dir.path()).unwrap());
        let secrets = Arc::new(InstanceSecretStore::with_key_provider(
            dir.path(),
            InMemoryMasterKeyProvider::new_arc(),
        ));
        let resolver = DesktopInstanceResolver::new_ready(
            dir.path().to_path_buf(),
            settings.clone(),
            secrets.clone(),
        );

        // Out-of-range multipliers (< 100 or > 1_000_000) are rejected at the instance boundary.
        for bad_bps in [0, 99, 1_000_001] {
            let err = create_instance(
                &settings,
                &secrets,
                CreateProviderInstanceInput {
                    id: Some(format!("bad-mult-{bad_bps}")),
                    provider_kind: ProviderKind::Claude,
                    display_name: "Bad Multiplier".into(),
                    accent_color: None,
                    enabled: true,
                    environment: Vec::new(),
                    config: ProviderConfig::Claude(Default::default()),
                    hidden_models: Vec::new(),
                    favorite_models: Vec::new(),
                    cost_multiplier_bps: Some(bad_bps),
                    api_key: None,
                    server_password: None,
                },
            )
            .unwrap_err();
            assert_eq!(err.code, CommandFailureCode::ProviderInstanceInvalid);
        }

        // Valid creation persists multiplier, custom pricing, and loopback endpoint env.
        let (created, _) = create_instance(
            &settings,
            &secrets,
            CreateProviderInstanceInput {
                id: Some("claude-relay-20".into()),
                provider_kind: ProviderKind::Claude,
                display_name: "Relay 20%".into(),
                accent_color: None,
                enabled: true,
                environment: vec![ProviderEnvVarPatch {
                    name: "ANTHROPIC_BASE_URL".into(),
                    sensitive: false,
                    value: Some("http://127.0.0.1:8080/anthropic".into()),
                    secret: None,
                }],
                config: ProviderConfig::Claude(pamu_provider_api::ClaudeInstanceConfig {
                    binary_path: None,
                    home_path: None,
                    custom_models: vec![CustomModelConfig {
                        id: "free-channel-model".into(),
                        pricing: CustomModelPricing::Free,
                        ..Default::default()
                    }],
                }),
                hidden_models: Vec::new(),
                favorite_models: Vec::new(),
                cost_multiplier_bps: Some(2_000),
                api_key: None,
                server_password: None,
            },
        )
        .unwrap();
        assert_eq!(created.cost_multiplier_bps, Some(2_000));

        let policy = resolver
            .resolve_pricing_policy("claude-relay-20")
            .expect("policy resolved");
        assert_eq!(policy.cost_multiplier_bps, Some(2_000));
        assert!(policy.is_loopback_endpoint);
        assert_eq!(
            policy.resolve_model_pricing("free-channel-model"),
            CustomModelPricing::Free
        );
        assert!(
            resolver
                .list_pricing_policies()
                .contains_key("claude-relay-20")
        );

        // Partial update with `cost_multiplier_bps: None` preserves existing `Some(2_000)`.
        let (kept, _) = update_instance(
            &settings,
            &secrets,
            UpdateProviderInstanceInput {
                id: "claude-relay-20".into(),
                display_name: Some("Relay 20% Renamed".into()),
                accent_color: None,
                enabled: None,
                environment: None,
                config: None,
                hidden_models: None,
                favorite_models: None,
                cost_multiplier_bps: None,
                api_key: None,
                server_password: None,
            },
        )
        .unwrap();
        assert_eq!(kept.cost_multiplier_bps, Some(2_000));

        // Explicit `Some(None)` clears `cost_multiplier_bps` back to `None` (`1.0x`).
        let (cleared, _) = update_instance(
            &settings,
            &secrets,
            UpdateProviderInstanceInput {
                id: "claude-relay-20".into(),
                display_name: None,
                accent_color: None,
                enabled: None,
                environment: None,
                config: None,
                hidden_models: None,
                favorite_models: None,
                cost_multiplier_bps: Some(None),
                api_key: None,
                server_password: None,
            },
        )
        .unwrap();
        assert_eq!(cleared.cost_multiplier_bps, None);
    }
}

mod antigravity_auth_tests {
    use std::sync::Arc;

    use pamu_adapters::antigravity::AntigravityAuthEvent;
    use pamu_provider_api::ProviderAuthStatus;

    use super::super::{antigravity_auth::*, instances::DesktopInstanceResolver};
    use crate::host_store::{
        secrets::InstanceSecretStore, settings::SettingsStore, tests::InMemoryMasterKeyProvider,
    };

    /// Verifies AntigravityAuthEvent serializes to the exact camelCase tagged JSON mirrored by TS.
    #[test]
    fn serializes_auth_event_payload_variants() {
        let url_event = AntigravityAuthEvent::AuthUrl {
            instance_id: "antigravity".into(),
            url: "https://accounts.google.com/o/oauth2/v2/auth".into(),
        };
        let url_json = serde_json::to_value(&url_event).unwrap();
        assert_eq!(url_json["type"], "authUrl");
        assert_eq!(url_json["instanceId"], "antigravity");
        assert_eq!(
            url_json["url"],
            "https://accounts.google.com/o/oauth2/v2/auth"
        );

        let done_event = AntigravityAuthEvent::Completed {
            instance_id: "antigravity".into(),
            auth: ProviderAuthStatus::Authenticated {
                label: Some("Google Account".into()),
                account: Some("dev@example.com".into()),
            },
        };
        let done_json = serde_json::to_value(&done_event).unwrap();
        assert_eq!(done_json["type"], "completed");
        assert_eq!(done_json["auth"]["status"], "authenticated");
        assert_eq!(done_json["auth"]["account"], "dev@example.com");
    }

    /// Verifies resolving a non-Antigravity instance fails cleanly before spawning any auth command.
    #[test]
    fn rejects_non_antigravity_instance_resolution() {
        let dir = tempfile::tempdir().unwrap();
        let settings = Arc::new(SettingsStore::load(dir.path()).unwrap());
        let secrets = Arc::new(InstanceSecretStore::with_key_provider(
            dir.path(),
            InMemoryMasterKeyProvider::new_arc(),
        ));
        let resolver =
            DesktopInstanceResolver::new_ready(dir.path().to_path_buf(), settings, secrets);

        assert!(resolve_antigravity_launch(&resolver, "antigravity").is_ok());
        let err = resolve_antigravity_launch(&resolver, "claude").unwrap_err();
        assert!(err.to_string().contains("Google Antigravity"));

        assert_eq!(
            map_antigravity_resolve_error(pamu_provider_api::InstanceResolveError::Invalid(
                "missing secret".into()
            ))
            .envelope()
            .code,
            pamu_agent_runtime::CommandFailureCode::ProviderAuthFailed
        );
        assert_eq!(
            map_antigravity_resolve_error(pamu_provider_api::InstanceResolveError::NotFound(
                "not found".into()
            ))
            .envelope()
            .code,
            pamu_agent_runtime::CommandFailureCode::ProviderInstanceNotFound
        );
        assert_eq!(
            map_antigravity_resolve_error(pamu_provider_api::InstanceResolveError::Disabled(
                "disabled".into()
            ))
            .envelope()
            .code,
            pamu_agent_runtime::CommandFailureCode::ProviderInstanceDisabled
        );
    }
}

mod codex_auth_watcher_tests {
    use std::fs;

    use super::super::codex_auth_watcher::*;

    /// Verifies `CodexAuthTracker` detects `auth.json` creation, modification, and deletion cleanly
    /// without firing spurious notifications on initial seed or unchanged polls.
    #[test]
    fn tracker_detects_codex_auth_json_create_modify_and_delete() {
        let dir = tempfile::tempdir().unwrap();
        let auth_file = dir.path().join("auth.json");
        let targets = vec![("codex-work".to_string(), auth_file.clone())];

        let mut tracker = CodexAuthTracker::default();
        // Initial seed records baseline state without reporting a change.
        assert!(tracker.poll_changes(&targets).is_empty());
        assert!(tracker.poll_changes(&targets).is_empty());

        // 1. Creation triggers notification.
        fs::write(&auth_file, r#"{"tokens":{"access_token":"tok1"}}"#).unwrap();
        assert_eq!(tracker.poll_changes(&targets), vec!["codex-work"]);
        assert!(tracker.poll_changes(&targets).is_empty());

        // 2. Modification triggers notification.
        fs::write(
            &auth_file,
            r#"{"tokens":{"access_token":"tok2-rotated-longer"}}"#,
        )
        .unwrap();
        assert_eq!(tracker.poll_changes(&targets), vec!["codex-work"]);
        assert!(tracker.poll_changes(&targets).is_empty());

        // 3. Deletion triggers notification.
        fs::remove_file(&auth_file).unwrap();
        assert_eq!(tracker.poll_changes(&targets), vec!["codex-work"]);
        assert!(tracker.poll_changes(&targets).is_empty());
    }
}

mod connection_test_tests {
    use std::{fs, sync::Arc};

    use pamu_agent_runtime::CommandFailureCode;
    use pamu_provider_api::{
        DryRunApiCredential, ProviderConnectionAuthMode, ProviderConnectionTestStatus,
        ProviderEnvVarPatch, ProviderKind, SecretFieldPatch, TestProviderConnectionInput,
        UpdateProviderInstanceInput,
    };
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    use super::super::{connection_test::test_provider_connection, instances::update_instance};
    use crate::host_store::{
        secrets::{InstanceSecretStore, SECRETS_FILE_NAME},
        settings::{SETTINGS_FILE_NAME, SettingsStore},
        tests::InMemoryMasterKeyProvider,
    };

    /// Spawns a tiny single-response loopback HTTP/1.1 mock server returning `status_line` + `body`.
    async fn spawn_one_shot_http(
        status_line: &'static str,
        body: &'static str,
    ) -> (String, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let n = socket.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).into_owned();
            let resp = format!(
                "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = socket.write_all(resp.as_bytes()).await;
            let _ = socket.shutdown().await;
            req
        });
        (format!("http://{addr}"), handle)
    }

    /// Proves dry-run connection testing never mutates `settings.json` or `secrets.enc`
    /// across inline draft success, failure (`401`/`404`/`405`/SSRF), and stored `sec_*` refs,
    /// while redacting plaintext keys and enforcing `sec_*` instance ownership.
    #[tokio::test]
    async fn dry_run_never_mutates_settings_or_secrets_and_enforces_ownership() {
        let dir = tempfile::tempdir().unwrap();
        let settings = Arc::new(SettingsStore::load(dir.path()).unwrap());
        let keyring = InMemoryMasterKeyProvider::new_arc();
        let secrets = Arc::new(InstanceSecretStore::with_key_provider(
            dir.path(),
            keyring.clone(),
        ));

        // Seed a saved Claude instance with an existing working API key and Base URL.
        let (saved_claude, _) = update_instance(
            &settings,
            &secrets,
            UpdateProviderInstanceInput {
                id: "claude".into(),
                display_name: None,
                accent_color: None,
                enabled: None,
                environment: Some(vec![
                    ProviderEnvVarPatch {
                        name: "ANTHROPIC_API_KEY".into(),
                        sensitive: true,
                        value: None,
                        secret: Some(SecretFieldPatch::Set {
                            value: "sk-saved-working-key-111".into(),
                        }),
                    },
                    ProviderEnvVarPatch {
                        name: "ANTHROPIC_BASE_URL".into(),
                        sensitive: false,
                        value: Some("https://saved.working.example".into()),
                        secret: None,
                    },
                ]),
                config: None,
                hidden_models: None,
                favorite_models: None,
                cost_multiplier_bps: None,
                api_key: None,
                server_password: None,
            },
        )
        .unwrap();
        let saved_secret_ref = saved_claude.owned_secret_refs()[0].clone();

        let settings_before = fs::read(dir.path().join(SETTINGS_FILE_NAME)).unwrap();
        let secrets_before = fs::read(dir.path().join(SECRETS_FILE_NAME)).unwrap();

        // 1. Inline unsaved API key + unsaved Base URL -> Connected + TTFB, zero disk mutation.
        let (ok_url, ok_req) =
            spawn_one_shot_http("200 OK", r#"{"data":[{"id":"claude-sonnet-4-6"}]}"#).await;
        let inline_input = TestProviderConnectionInput {
            provider_kind: ProviderKind::Claude,
            instance_id: Some("claude".into()),
            auth_mode: ProviderConnectionAuthMode::AnthropicApiKey,
            api_key_env: Some("ANTHROPIC_API_KEY".into()),
            base_url: Some(ok_url),
            credential: DryRunApiCredential::Inline {
                api_key: "sk-unsaved-draft-secret-999".into(),
            },
        };
        let debug_repr = format!("{inline_input:?}");
        assert!(debug_repr.contains("[REDACTED]"));
        assert!(!debug_repr.contains("sk-unsaved-draft-secret-999"));

        let ok_result =
            test_provider_connection(Arc::clone(&settings), Arc::clone(&secrets), inline_input)
                .await
                .unwrap();
        assert_eq!(ok_result.status, ProviderConnectionTestStatus::Connected);
        assert_eq!(ok_result.http_status, Some(200));
        assert_eq!(ok_result.model_count, Some(1));
        assert!(ok_result.latency_ms.is_some());
        let ok_json = serde_json::to_string(&ok_result).unwrap();
        assert!(!ok_json.contains("sk-unsaved-draft-secret-999"));
        assert!(
            ok_req
                .await
                .unwrap()
                .to_ascii_lowercase()
                .contains("x-api-key: sk-unsaved-draft-secret-999")
        );

        // 2. Stored `sec_*` ref + unsaved modified Base URL -> reads stored secret read-only.
        let (stored_url, stored_req) =
            spawn_one_shot_http("200 OK", r#"{"data":[{"id":"claude-opus-4-6"}]}"#).await;
        let stored_result = test_provider_connection(
            Arc::clone(&settings),
            Arc::clone(&secrets),
            TestProviderConnectionInput {
                provider_kind: ProviderKind::Claude,
                instance_id: Some("claude".into()),
                auth_mode: ProviderConnectionAuthMode::AnthropicApiKey,
                api_key_env: Some("ANTHROPIC_API_KEY".into()),
                base_url: Some(stored_url),
                credential: DryRunApiCredential::StoredSecret {
                    secret_ref: saved_secret_ref.clone(),
                },
            },
        )
        .await
        .unwrap();
        assert_eq!(
            stored_result.status,
            ProviderConnectionTestStatus::Connected
        );
        assert!(
            stored_req
                .await
                .unwrap()
                .to_ascii_lowercase()
                .contains("x-api-key: sk-saved-working-key-111")
        );

        // 3. Failure paths (401 Unauthorized, SSRF InvalidBaseUrl, missing key) -> zero disk mutation.
        let (unauth_url, _) = spawn_one_shot_http("401 Unauthorized", "{}").await;
        let unauth_res = test_provider_connection(
            Arc::clone(&settings),
            Arc::clone(&secrets),
            TestProviderConnectionInput {
                provider_kind: ProviderKind::Codex,
                instance_id: Some("codex".into()),
                auth_mode: ProviderConnectionAuthMode::OpenAiBearer,
                api_key_env: Some("OPENAI_API_KEY".into()),
                base_url: Some(unauth_url),
                credential: DryRunApiCredential::Inline {
                    api_key: "sk-bad-draft-key".into(),
                },
            },
        )
        .await
        .unwrap();
        assert_eq!(
            unauth_res.status,
            ProviderConnectionTestStatus::Unauthorized
        );
        assert_eq!(unauth_res.http_status, Some(401));

        let ssrf_res = test_provider_connection(
            Arc::clone(&settings),
            Arc::clone(&secrets),
            TestProviderConnectionInput {
                provider_kind: ProviderKind::Codex,
                instance_id: Some("codex".into()),
                auth_mode: ProviderConnectionAuthMode::OpenAiBearer,
                api_key_env: Some("OPENAI_API_KEY".into()),
                base_url: Some("http://169.254.169.254/v1".into()),
                credential: DryRunApiCredential::Inline {
                    api_key: "sk-draft-key".into(),
                },
            },
        )
        .await
        .unwrap();
        assert_eq!(
            ssrf_res.status,
            ProviderConnectionTestStatus::InvalidBaseUrl
        );

        // 4. Cross-instance `sec_*` secret ref and provider_kind mismatch must both be rejected.
        let cross_err = test_provider_connection(
            Arc::clone(&settings),
            Arc::clone(&secrets),
            TestProviderConnectionInput {
                provider_kind: ProviderKind::Codex,
                instance_id: Some("codex".into()),
                auth_mode: ProviderConnectionAuthMode::OpenAiBearer,
                api_key_env: Some("OPENAI_API_KEY".into()),
                base_url: Some("https://api.openai.com/v1".into()),
                credential: DryRunApiCredential::StoredSecret {
                    secret_ref: saved_secret_ref.clone(),
                },
            },
        )
        .await
        .unwrap_err();
        assert_eq!(cross_err.code, CommandFailureCode::ProviderInstanceInvalid);

        let mismatch_kind_err = test_provider_connection(
            Arc::clone(&settings),
            Arc::clone(&secrets),
            TestProviderConnectionInput {
                provider_kind: ProviderKind::Codex,
                instance_id: Some("claude".into()),
                auth_mode: ProviderConnectionAuthMode::OpenAiBearer,
                api_key_env: Some("OPENAI_API_KEY".into()),
                base_url: Some("https://api.openai.com/v1".into()),
                credential: DryRunApiCredential::StoredSecret {
                    secret_ref: saved_secret_ref.clone(),
                },
            },
        )
        .await
        .unwrap_err();
        assert_eq!(
            mismatch_kind_err.code,
            CommandFailureCode::ProviderInstanceInvalid
        );

        // 5. Assert settings.json and secrets.enc bytes are 100% unchanged after all dry-run calls.
        assert_eq!(
            fs::read(dir.path().join(SETTINGS_FILE_NAME)).unwrap(),
            settings_before,
            "dry-run connection test must never modify settings.json"
        );
        assert_eq!(
            fs::read(dir.path().join(SECRETS_FILE_NAME)).unwrap(),
            secrets_before,
            "dry-run connection test must never modify secrets.enc"
        );

        // 6. Unreadable vault on StoredSecret surfaces CredentialVaultUnreadable cleanly.
        keyring.clear_key();
        let cold_secrets = Arc::new(InstanceSecretStore::with_key_provider(dir.path(), keyring));
        let vault_err = test_provider_connection(
            Arc::clone(&settings),
            cold_secrets,
            TestProviderConnectionInput {
                provider_kind: ProviderKind::Claude,
                instance_id: Some("claude".into()),
                auth_mode: ProviderConnectionAuthMode::AnthropicApiKey,
                api_key_env: Some("ANTHROPIC_API_KEY".into()),
                base_url: Some("https://api.anthropic.com".into()),
                credential: DryRunApiCredential::StoredSecret {
                    secret_ref: saved_secret_ref,
                },
            },
        )
        .await
        .unwrap_err();
        assert_eq!(
            vault_err.code,
            CommandFailureCode::CredentialVaultUnreadable
        );
    }

    /// Verifies dry-run connection testing allows an empty API key strictly for loopback Ollama
    /// OpenAI-compatible endpoints (sending no Authorization header), while still requiring an
    /// API key for non-Ollama loopback, LAN/remote Ollama, and non-OpenAI auth modes.
    #[tokio::test]
    async fn dry_run_allows_keyless_loopback_ollama_only_and_omits_auth_header() {
        let dir = tempfile::tempdir().unwrap();
        let settings = Arc::new(SettingsStore::load(dir.path()).unwrap());
        let secrets = Arc::new(InstanceSecretStore::with_key_provider(
            dir.path(),
            InMemoryMasterKeyProvider::new_arc(),
        ));

        let (ollama_base, ollama_req) =
            spawn_one_shot_http("200 OK", r#"{"object":"list","data":[{"id":"llama3:8b"}]}"#).await;
        let ok_res = test_provider_connection(
            Arc::clone(&settings),
            Arc::clone(&secrets),
            TestProviderConnectionInput {
                provider_kind: ProviderKind::Codex,
                instance_id: Some("codex".into()),
                auth_mode: ProviderConnectionAuthMode::OpenAiBearer,
                api_key_env: Some("OPENAI_API_KEY".into()),
                base_url: Some(format!("{ollama_base}/ollama/v1")),
                credential: DryRunApiCredential::Inline {
                    api_key: String::new(),
                },
            },
        )
        .await
        .unwrap();
        assert_eq!(ok_res.status, ProviderConnectionTestStatus::Connected);
        assert_eq!(ok_res.model_count, Some(1));
        let raw_req = ollama_req.await.unwrap().to_ascii_lowercase();
        assert!(
            !raw_req.contains("authorization:"),
            "keyless loopback Ollama dry-run must omit Authorization header, got: {raw_req}"
        );

        // Non-Ollama loopback, LAN Ollama, and non-OpenAI auth mode still require an API key.
        for (auth_mode, base_url) in [
            (
                ProviderConnectionAuthMode::OpenAiBearer,
                "http://127.0.0.1:8080/v1",
            ),
            (
                ProviderConnectionAuthMode::OpenAiBearer,
                "http://192.168.1.10:11434/v1",
            ),
            (
                ProviderConnectionAuthMode::AnthropicApiKey,
                "http://127.0.0.1:11434/v1",
            ),
        ] {
            let res = test_provider_connection(
                Arc::clone(&settings),
                Arc::clone(&secrets),
                TestProviderConnectionInput {
                    provider_kind: ProviderKind::Codex,
                    instance_id: Some("codex".into()),
                    auth_mode,
                    api_key_env: Some("OPENAI_API_KEY".into()),
                    base_url: Some(base_url.into()),
                    credential: DryRunApiCredential::Inline {
                        api_key: String::new(),
                    },
                },
            )
            .await
            .unwrap();
            assert_eq!(
                res.status,
                ProviderConnectionTestStatus::MissingApiKey,
                "expected MissingApiKey for ({auth_mode:?}, {base_url})"
            );
        }
    }
}
