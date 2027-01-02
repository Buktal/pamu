//! Unit tests for desktop host persistent storage (`settings` and `secrets`).

#![expect(
    clippy::too_many_lines,
    reason = "test suites and Tauri IPC builder assemble long declarative fixtures or registrations"
)]

use std::{path::Path, sync::Arc};

use super::{
    external_mcp::DesktopExternalMcpResolver,
    secrets::InstanceSecretStore,
    settings::{PendingSettings, SettingsError, SettingsStore},
};

impl SettingsStore {
    /// Inspects and commits `settings.json` in one step for crate-internal unit tests.
    pub(crate) fn load(data_directory: &Path) -> Result<Self, SettingsError> {
        let (store, commit) = PendingSettings::inspect(data_directory)?.into_uncommitted_store();
        commit.commit()?;
        Ok(store)
    }
}

impl DesktopExternalMcpResolver {
    /// Creates a ready resolver backed directly by `settings` and `secrets` for unit tests.
    pub(crate) fn new_ready(
        settings: Arc<SettingsStore>,
        secrets: Arc<InstanceSecretStore>,
    ) -> Self {
        Self::new(settings, secrets)
    }
}

mod data_reset_tests {
    use std::fs;

    use super::super::data_reset::reset_local_data;

    /// Deletes owned history while retaining settings, credentials, caches, logs, and workspace files.
    #[test]
    fn reset_preserves_data_outside_owned_history() {
        let root = tempfile::tempdir().unwrap();
        let removed = [
            "agent.sqlite3",
            "agent.sqlite3-wal",
            "agent.sqlite3-shm",
            "agent.sqlite3-journal",
            "agent.sqlite3.corrupt-20261211-abc",
            "agent.sqlite3.corrupt-20261211-abc-wal",
            ".pamu-backup-restore-1234.tmp",
            ".pamu-backup-restore-1234.tmp-wal",
            "running",
            "attachments/thread/file.txt",
            "backups/restore.sqlite3",
        ];
        let retained = [
            "settings.json",
            "settings.json.corrupt-20261211",
            "secrets.enc",
            "cache/registry.json",
            "logs/pamu.log",
            "worktrees/repo/source.txt",
            "workspace/source.txt",
            "external-cli/settings.json",
            "agent.sqlite3-not-owned",
        ];
        for name in removed.iter().chain(&retained) {
            let path = root.path().join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, name).unwrap();
        }

        reset_local_data(root.path()).unwrap();
        reset_local_data(root.path()).unwrap();

        for name in removed {
            assert!(!root.path().join(name).exists(), "history remains: {name}");
        }
        for name in retained {
            assert_eq!(fs::read_to_string(root.path().join(name)).unwrap(), name);
        }
    }

    /// Unlinks owned directory links without traversing into an external workspace.
    #[test]
    fn reset_never_traverses_directory_links() {
        let root = tempfile::tempdir().unwrap();
        let data = root.path().join("data");
        let external = root.path().join("external workspace");
        fs::create_dir_all(data.join("attachments")).unwrap();
        fs::create_dir_all(&external).unwrap();
        fs::write(external.join("source.txt"), "protected source").unwrap();
        for link in [
            data.join("backups"),
            data.join("attachments").join("linked"),
        ] {
            create_directory_link(&external, &link);
        }

        reset_local_data(&data).unwrap();

        assert!(!data.join("backups").exists());
        assert!(!data.join("attachments").exists());
        assert_eq!(
            fs::read_to_string(external.join("source.txt")).unwrap(),
            "protected source",
        );
    }

    // Creates an actual OS directory link for the no-follow ownership acceptance case.
    fn create_directory_link(target: &std::path::Path, link: &std::path::Path) {
        #[cfg(windows)]
        {
            pamu_platform::process::create_windows_junction(link, target)
                .expect("junction creation failed");
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
    }

    /// Reports a Windows file lock instead of claiming a completed reset or deleting protected data.
    #[cfg(windows)]
    #[test]
    fn reset_reports_locked_database_failures() {
        use std::os::windows::fs::OpenOptionsExt;

        let root = tempfile::tempdir().unwrap();
        let database = root.path().join("agent.sqlite3");
        fs::write(&database, b"retained database").unwrap();
        let locked = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&database)
            .unwrap();
        let result = reset_local_data(root.path());
        drop(locked);
        assert!(
            result.is_err(),
            "a locked database must prevent successful reset"
        );
        assert_eq!(fs::read(&database).unwrap(), b"retained database");
    }
}

mod settings_tests {
    use std::fs;

    use pamu_agent_runtime::host_contracts::{OutboundProxyMode, OutboundProxySettings};
    use pamu_provider_api::{
        AcpInstanceConfig, AcpSourceKind, ClaudeInstanceConfig, MAX_PROVIDER_INSTANCES,
        ProviderAccentColor, ProviderConfig, ProviderInstanceConfig, ProviderKind,
    };

    use super::super::settings::*;

    /// Verifies missing settings return defaults with 5 built-in instances (no `acp`) without writing disk.
    #[test]
    fn loads_defaults_with_five_builtins_and_no_acp_when_file_is_missing() {
        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();
        let current = store.current();
        assert_eq!(current, DesktopSettings::default());
        assert_eq!(current.version, CURRENT_SETTINGS_VERSION);
        assert_eq!(current.provider_instances.len(), 5);
        assert!(!current.provider_instances.contains_key("acp"));
        assert!(!dir.path().join(SETTINGS_FILE_NAME).exists());
    }

    /// Verifies current settings persist atomically and reload cleanly without temporary leftovers.
    #[test]
    fn persists_and_reloads_current_settings_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();
        let updated = store
            .update(|settings| {
                settings.theme = ThemePreference::Dark;
                settings.language = LanguagePreference::EnUs;
                settings.auto_check_updates = false;
                settings.window = Some(WindowState {
                    width: 1280,
                    height: 800,
                    x: 120,
                    y: 80,
                    maximized: true,
                });
                settings.provider_instances.insert(
                    "claude-work".into(),
                    ProviderInstanceConfig {
                        id: "claude-work".into(),
                        provider_kind: ProviderKind::Claude,
                        display_name: "Claude Work".into(),
                        accent_color: Some(ProviderAccentColor::Cyan),
                        enabled: true,
                        builtin_default: false,
                        environment: Vec::new(),
                        config: ProviderConfig::Claude(ClaudeInstanceConfig {
                            binary_path: Some(r"C:\Tools\claude.exe".into()),
                            home_path: Some(r"C:\Users\dev\.claude-work".into()),
                            custom_models: vec![pamu_provider_api::CustomModelConfig {
                                id: "claude-opus-4-6".into(),
                                ..Default::default()
                            }],
                        }),
                        hidden_models: Vec::new(),
                        favorite_models: Vec::new(),
                        cost_multiplier_bps: None,
                        last_permission_mode: None,
                        last_model_id: None,
                        last_reasoning_effort: None,
                    },
                );
                settings.provider_instances.insert(
                    "acp-custom".into(),
                    ProviderInstanceConfig {
                        id: "acp-custom".into(),
                        provider_kind: ProviderKind::Acp,
                        display_name: "Custom Local ACP".into(),
                        accent_color: Some(ProviderAccentColor::Slate),
                        enabled: true,
                        builtin_default: false,
                        environment: Vec::new(),
                        config: ProviderConfig::Acp(AcpInstanceConfig {
                            source: AcpSourceKind::Local,
                            agent_id: None,
                            command_path: Some("my-acp".into()),
                            command_args: vec!["--acp".into(), "--flag with space".into()],
                            auth_method_id: None,
                            distribution: None,
                            custom_models: Vec::new(),
                        }),
                        hidden_models: Vec::new(),
                        favorite_models: Vec::new(),
                        cost_multiplier_bps: None,
                        last_permission_mode: None,
                        last_model_id: None,
                        last_reasoning_effort: None,
                    },
                );
                settings.default_provider_instance_id = Some("claude-work".into());
                settings.onboarding_dismissed = true;
            })
            .unwrap();

        let reloaded = SettingsStore::load(dir.path()).unwrap();
        assert_eq!(reloaded.current(), updated);
        let leftovers: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty());
    }

    /// Verifies exact 64-instance cap succeeds and adding a 65th instance is cleanly rejected.
    #[test]
    fn enforces_max_64_provider_instances_bound() {
        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();

        // Starts with 5 built-in defaults; add 59 more to hit exact cap of 64.
        store
            .update(|settings| {
                for index in 0..(MAX_PROVIDER_INSTANCES - 5) {
                    let id = format!("acp-local-{index}");
                    settings.provider_instances.insert(
                        id.clone(),
                        ProviderInstanceConfig {
                            id,
                            provider_kind: ProviderKind::Acp,
                            display_name: format!("ACP {index}"),
                            accent_color: Some(ProviderAccentColor::Blue),
                            enabled: true,
                            builtin_default: false,
                            environment: Vec::new(),
                            config: ProviderConfig::Acp(AcpInstanceConfig {
                                source: AcpSourceKind::Local,
                                command_path: Some("/usr/local/bin/my-acp".into()),
                                ..AcpInstanceConfig::default()
                            }),
                            hidden_models: Vec::new(),
                            favorite_models: Vec::new(),
                            cost_multiplier_bps: None,
                            last_permission_mode: None,
                            last_model_id: None,
                            last_reasoning_effort: None,
                        },
                    );
                }
            })
            .unwrap();
        assert_eq!(store.current().provider_instances.len(), 64);

        // 65th instance must be rejected with `InstanceLimitReached` without mutating state.
        let err = store
            .update(|settings| {
                settings.provider_instances.insert(
                    "acp-overflow-65".into(),
                    ProviderInstanceConfig {
                        id: "acp-overflow-65".into(),
                        provider_kind: ProviderKind::Acp,
                        display_name: "Overflow 65".into(),
                        accent_color: None,
                        enabled: true,
                        builtin_default: false,
                        environment: Vec::new(),
                        config: ProviderConfig::Acp(AcpInstanceConfig::default()),
                        hidden_models: Vec::new(),
                        favorite_models: Vec::new(),
                        cost_multiplier_bps: None,
                        last_permission_mode: None,
                        last_model_id: None,
                        last_reasoning_effort: None,
                    },
                );
            })
            .unwrap_err();
        assert_eq!(err, SettingsError::InstanceLimitReached);
        assert_eq!(store.current().provider_instances.len(), 64);
    }

    /// Verifies newer settings versions are rejected before typed decoding and never modified.
    #[test]
    fn rejects_newer_settings_version_even_with_breaking_schema() {
        for version in [99, u64::from(u32::MAX) + 1, u64::MAX] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join(SETTINGS_FILE_NAME);
            let raw = serde_json::json!({
                "version": version,
                "theme": { "mode": "midnight" },
                "unknown": true,
            })
            .to_string();
            fs::write(&path, &raw).unwrap();

            let error = match SettingsStore::load(dir.path()) {
                Ok(_) => panic!("expected newer settings version to be rejected"),
                Err(error) => error,
            };
            assert_eq!(error, SettingsError::UnsupportedVersion);
            assert_eq!(fs::read_to_string(&path).unwrap(), raw);
            assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        }
    }

    /// Rejects every higher settings version (including retired pre-1.0 v5 files) without modifying originals.
    #[test]
    fn rejects_higher_settings_versions_without_modifying_originals() {
        for version in [2u32, 5, 99] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join(SETTINGS_FILE_NAME);
            let settings = DesktopSettings {
                version,
                ..DesktopSettings::default()
            };
            let original = serde_json::to_vec(&settings).unwrap();
            fs::write(&path, &original).unwrap();

            let error = match SettingsStore::load(dir.path()) {
                Ok(_) => panic!("unsupported settings version {version} must be rejected"),
                Err(error) => error,
            };
            assert_eq!(error, SettingsError::UnsupportedVersion);
            assert_eq!(
                error.code(),
                pamu_agent_runtime::CommandFailureCode::UnsupportedDataVersion
            );
            assert_eq!(fs::read(&path).unwrap(), original);
            assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        }
    }

    /// Verifies malformed settings files are quarantined aside and replaced in memory by defaults.
    #[test]
    fn quarantines_corrupt_settings_and_falls_back_to_defaults() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE_NAME);
        fs::write(&path, "{ not valid json").unwrap();

        let store = SettingsStore::load(dir.path()).unwrap();
        assert_eq!(store.current(), DesktopSettings::default());
        assert!(!path.exists());

        let quarantined: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(CORRUPT_PREFIX)
            })
            .collect();
        assert_eq!(quarantined.len(), 1);
    }

    /// Verifies oversized settings (> 1 MiB) are quarantined while valid files within 1 MiB load.
    #[test]
    fn enforces_max_settings_size_bound() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE_NAME);
        let base = serde_json::to_string(&DesktopSettings::default()).unwrap();
        let oversized = format!(
            "{base}{}",
            " ".repeat((MAX_SETTINGS_BYTES as usize).saturating_sub(base.len()) + 1)
        );
        fs::write(&path, oversized).unwrap();

        let store = SettingsStore::load(dir.path()).unwrap();
        assert_eq!(store.current(), DesktopSettings::default());
        assert!(!path.exists());
    }

    /// Verifies the nullable terminal shell is optional within the current settings version.
    #[test]
    fn loads_current_settings_with_an_omitted_nullable_terminal_shell() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE_NAME);
        let mut raw_value = serde_json::to_value(DesktopSettings::default()).unwrap();
        raw_value.as_object_mut().unwrap().remove("terminalShell");
        fs::write(&path, serde_json::to_string_pretty(&raw_value).unwrap()).unwrap();

        let store = SettingsStore::load(dir.path()).unwrap();
        assert_eq!(store.current().version, CURRENT_SETTINGS_VERSION);
        assert_eq!(store.current().terminal_shell, None);
        assert!(store.current().auto_check_updates);
        assert!(!store.current().auto_download_updates);
        assert!(!store.current().auto_archive_enabled);
        assert_eq!(store.current().auto_archive_after_days, 30);
        assert!(path.exists());
    }

    /// Tolerantly fills missing fields from defaults while preserving valid user preferences.
    #[test]
    fn fills_missing_fields_from_defaults_without_quarantining() {
        for field in [
            "autoCheckUpdates",
            "autoDownloadUpdates",
            "autoArchiveEnabled",
            "autoArchiveAfterDays",
            "previousWorktreesDirectories",
            "externalMcpServers",
            "closeToTray",
            "launchAtLogin",
            "startMinimizedToTray",
            "uiZoomPercent",
            "uiFontSize",
            "uiFontFamily",
            "codeFontSize",
            "codeFontFamily",
            "codeWordWrap",
            "terminalFontSize",
            "terminalFontFamily",
            "outboundProxy",
            "disabledUserSkills",
            "workspaceReasoningEfforts",
        ] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join(SETTINGS_FILE_NAME);
            let mut raw_value = serde_json::to_value(DesktopSettings::default()).unwrap();
            raw_value.as_object_mut().unwrap().remove(field);
            raw_value["theme"] = serde_json::json!("dark");
            fs::write(&path, serde_json::to_vec(&raw_value).unwrap()).unwrap();

            let store = SettingsStore::load(dir.path()).unwrap();
            assert_eq!(store.current().theme, ThemePreference::Dark);
            assert!(store.recovery_notice().is_none());
            assert!(path.exists());
        }
    }

    /// Verifies auto-archive defaults, allowed retention presets, and rejection of non-preset values.
    #[test]
    fn validates_auto_archive_retention_days() {
        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();
        assert!(!store.current().auto_archive_enabled);
        assert_eq!(store.current().auto_archive_after_days, 30);

        for days in [3_u16, 7, 14, 30, 60, 90] {
            let updated = store
                .update(|s| {
                    s.auto_archive_enabled = false;
                    s.auto_archive_after_days = days;
                })
                .unwrap();
            assert_eq!(updated.auto_archive_after_days, days);
            assert!(!updated.auto_archive_enabled);
        }

        for invalid in [0_u16, 1, 20, 45, 365, 366, 1000] {
            let err = store
                .update(|s| s.auto_archive_after_days = invalid)
                .unwrap_err();
            assert_eq!(err, SettingsError::InvalidSettings);
        }
        assert_eq!(store.current().auto_archive_after_days, 90);
    }

    /// Verifies non-preset `autoArchiveAfterDays` values repair to default with a recovery notice.
    #[test]
    fn repairs_non_preset_auto_archive_retention_days_on_load() {
        for invalid_days in [0_u16, 1, 20, 45, 365, 500] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join(SETTINGS_FILE_NAME);
            let mut raw = serde_json::to_value(DesktopSettings::default()).unwrap();
            raw["autoArchiveAfterDays"] = serde_json::json!(invalid_days);
            fs::write(&path, serde_json::to_vec_pretty(&raw).unwrap()).unwrap();

            let store = SettingsStore::load(dir.path()).unwrap();
            assert_eq!(
                store.current().auto_archive_after_days,
                pamu_agent_runtime::host_contracts::DEFAULT_AUTO_ARCHIVE_AFTER_DAYS
            );
            let notice = store.recovery_notice().expect("must emit recovery notice");
            assert!(
                notice
                    .dropped_keys
                    .contains(&"autoArchiveAfterDays".to_string())
            );

            // Subsequent unrelated updates must succeed against preset validation.
            let updated = store.update(|s| s.theme = ThemePreference::Dark).unwrap();
            assert_eq!(
                updated.auto_archive_after_days,
                pamu_agent_runtime::host_contracts::DEFAULT_AUTO_ARCHIVE_AFTER_DAYS
            );
            assert_eq!(updated.theme, ThemePreference::Dark);
        }
    }

    /// Verifies `terminalShell` persistence and validation bounds (exact 1,024 ok; 1,025 / NUL / newline / blank rejected).
    #[test]
    fn validates_and_persists_terminal_shell_setting() {
        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();

        let exact = "a".repeat(pamu_agent_runtime::MAX_TERMINAL_SHELL_CHARS);
        let saved = store
            .update(|settings| {
                settings.terminal_shell = Some(exact.clone());
            })
            .unwrap();
        assert_eq!(saved.terminal_shell.as_deref(), Some(exact.as_str()));

        let reloaded = SettingsStore::load(dir.path()).unwrap();
        assert_eq!(
            reloaded.current().terminal_shell.as_deref(),
            Some(exact.as_str())
        );

        for invalid in [
            "".to_string(),
            "  pwsh  ".to_string(),
            "pwsh\0.exe".to_string(),
            "pwsh\n.exe".to_string(),
            "pwsh\r.exe".to_string(),
            "a".repeat(pamu_agent_runtime::MAX_TERMINAL_SHELL_CHARS + 1),
        ] {
            let err = store
                .update(|settings| {
                    settings.terminal_shell = Some(invalid);
                })
                .unwrap_err();
            assert_eq!(err, SettingsError::InvalidSettings);
        }
    }

    /// Verifies `worktreesDirectory` validation, automatic deduplicated archiving into
    /// `previousWorktreesDirectories` (capped at 16), reset to default, and `managed_worktree_roots_info`.
    #[test]
    fn validates_and_archives_custom_worktrees_directory_with_16_entry_cap() {
        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();

        let initial_info = store.managed_worktree_roots_info();
        assert_eq!(initial_info.configured_directory, None);
        assert!(
            std::path::Path::new(&initial_info.default_directory)
                .ends_with(std::path::Path::new(".pamu").join("worktrees"))
        );
        assert_eq!(
            initial_info.effective_directory,
            initial_info.default_directory
        );
        assert!(initial_info.previous_directories.is_empty());

        // Reject invalid worktree directories with stable InvalidWorktreeDirectory code.
        for bad in [
            "relative/path",
            "dir\0bad",
            "dir\nbad",
            #[cfg(windows)]
            r"C:\",
            #[cfg(windows)]
            "C:/",
            #[cfg(not(windows))]
            "/",
        ] {
            let err = store
                .try_update::<(), SettingsError>(|settings| {
                    apply_worktrees_directory_update(settings, Some(bad), None)
                })
                .unwrap_err();
            assert_eq!(err, SettingsError::InvalidWorktreeDirectory);
            assert_eq!(
                err.code(),
                pamu_agent_runtime::CommandFailureCode::InvalidWorktreeDirectory
            );
        }

        // Rotate through 18 distinct custom directories; previous history stays bounded at 16 most recent.
        let mut dirs = Vec::new();
        for idx in 0..18 {
            let custom = dir.path().join(format!("wt-root-{idx}"));
            let custom_str = custom.to_string_lossy().into_owned();
            store
                .try_update::<(), SettingsError>(|settings| {
                    apply_worktrees_directory_update(settings, Some(&custom_str), None)
                })
                .unwrap();
            dirs.push(custom_str);
        }

        let current = store.current();
        assert_eq!(
            current.worktrees_directory.as_deref(),
            Some(dirs[17].as_str())
        );
        assert_eq!(
            current.previous_worktrees_directories.len(),
            pamu_agent_runtime::MAX_PREVIOUS_WORKTREE_DIRS
        );
        // Oldest directory (`dirs[0]`) was evicted; `dirs[1..17]` remain in chronological order.
        assert_eq!(current.previous_worktrees_directories[0], dirs[1]);
        assert_eq!(current.previous_worktrees_directories[15], dirs[16]);

        // Clearing back to default (`None`) preserves the previously active custom directory (`dirs[17]`).
        let cleared = store
            .try_update::<(), SettingsError>(|settings| {
                apply_worktrees_directory_update(settings, None, None)
            })
            .unwrap()
            .0;
        assert_eq!(cleared.worktrees_directory, None);
        assert_eq!(
            cleared.previous_worktrees_directories.len(),
            pamu_agent_runtime::MAX_PREVIOUS_WORKTREE_DIRS
        );
        assert_eq!(cleared.previous_worktrees_directories[15], dirs[17]);

        // Reloading from disk preserves everything and exposes the full managed roots union.
        let reloaded = SettingsStore::load(dir.path()).unwrap();
        assert_eq!(reloaded.current().worktrees_directory, None);
        assert_eq!(
            reloaded.current().previous_worktrees_directories,
            cleared.previous_worktrees_directories
        );
        let union = reloaded.managed_worktree_roots();
        // Default root + 16 historical roots = 17 distinct roots.
        assert_eq!(union.len(), 17);

        // Selecting a path ending with `.pamu/worktrees` strips the suffix; selecting the default base normalizes to `None`.
        let mut norm_settings = DesktopSettings::default();
        let default_base = dir.path().join("home");
        let suffixed_custom = dir
            .path()
            .join("custom-base")
            .join(".pamu")
            .join("worktrees");
        apply_worktrees_directory_update(
            &mut norm_settings,
            Some(&suffixed_custom.to_string_lossy()),
            Some(&default_base),
        )
        .unwrap();
        assert_eq!(
            norm_settings.worktrees_directory.as_deref(),
            Some(dir.path().join("custom-base").to_string_lossy().as_ref())
        );

        let suffixed_default = default_base.join(".pamu").join("worktrees");
        apply_worktrees_directory_update(
            &mut norm_settings,
            Some(&suffixed_default.to_string_lossy()),
            Some(&default_base),
        )
        .unwrap();
        assert_eq!(norm_settings.worktrees_directory, None);
    }

    /// Rejects serialized settings updates exceeding `MAX_SETTINGS_BYTES` before writing disk.
    #[test]
    fn rejects_serialized_settings_exceeding_one_mib_without_corrupting_file() {
        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();
        store
            .update(|settings| {
                settings.theme = ThemePreference::Dark;
            })
            .unwrap();
        let before = fs::read_to_string(dir.path().join(SETTINGS_FILE_NAME)).unwrap();

        let err = store
            .update(|settings| {
                // Create 50 valid ACP instances with large argument lists to exceed 1 MiB JSON.
                let arg = "x".repeat(25_000);
                for index in 0..50 {
                    let id = format!("acp-big-{index}");
                    settings.provider_instances.insert(
                        id.clone(),
                        ProviderInstanceConfig {
                            id,
                            provider_kind: ProviderKind::Acp,
                            display_name: format!("ACP {index}"),
                            accent_color: None,
                            enabled: true,
                            builtin_default: false,
                            environment: Vec::new(),
                            config: ProviderConfig::Acp(AcpInstanceConfig {
                                source: AcpSourceKind::Local,
                                command_path: Some("/usr/local/bin/acp".into()),
                                command_args: vec![arg.clone()],
                                ..AcpInstanceConfig::default()
                            }),
                            hidden_models: Vec::new(),
                            favorite_models: Vec::new(),
                            cost_multiplier_bps: None,
                            last_permission_mode: None,
                            last_model_id: None,
                            last_reasoning_effort: None,
                        },
                    );
                }
            })
            .unwrap_err();
        assert_eq!(err, SettingsError::InvalidSettings);
        assert_eq!(
            fs::read_to_string(dir.path().join(SETTINGS_FILE_NAME)).unwrap(),
            before
        );
        assert_eq!(store.current().theme, ThemePreference::Dark);
    }

    /// Verifies persistence and validation bounds for `uiZoomPercent`, `closeToTray`,
    /// `preferredExternalEditor`, `outboundProxy`, and `disabledUserSkills`.
    #[test]
    fn validates_and_persists_desktop_p0_settings_extensions() {
        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();

        let saved = store
            .update(|settings| {
                settings.close_to_tray = true;
                settings.launch_at_login = true;
                settings.start_minimized_to_tray = true;
                settings.ui_zoom_percent = MAX_UI_ZOOM_PERCENT;
                settings.preferred_external_editor = Some("code".into());
                settings.outbound_proxy = OutboundProxySettings {
                    mode: OutboundProxyMode::Custom,
                    custom_url: Some("http://127.0.0.1:7890".into()),
                    no_proxy: Some("localhost,127.0.0.1".into()),
                    username: None,
                    password_secret_ref: None,
                    custom_ca_cert_path: None,
                };
                settings.disabled_user_skills = (0..MAX_DISABLED_USER_SKILLS)
                    .map(|i| format!("skill-{i}"))
                    .collect();
            })
            .unwrap();
        assert!(saved.close_to_tray);
        assert!(saved.launch_at_login);
        assert!(saved.start_minimized_to_tray);
        assert_eq!(saved.ui_zoom_percent, MAX_UI_ZOOM_PERCENT);
        assert_eq!(saved.preferred_external_editor.as_deref(), Some("code"));
        assert_eq!(saved.outbound_proxy.mode, OutboundProxyMode::Custom);
        assert_eq!(saved.disabled_user_skills.len(), MAX_DISABLED_USER_SKILLS);

        let reloaded = SettingsStore::load(dir.path()).unwrap();
        assert_eq!(reloaded.current(), saved);

        // Zoom out of range (below 50 or above 250) is rejected.
        for bad_zoom in [MIN_UI_ZOOM_PERCENT - 1, MAX_UI_ZOOM_PERCENT + 1] {
            let err = store
                .update(|settings| settings.ui_zoom_percent = bad_zoom)
                .unwrap_err();
            assert_eq!(err, SettingsError::InvalidSettings);
        }

        // UI, code, and terminal font sizes persist independently within 10–36px and reject out-of-range values.
        let sized = store
            .update(|settings| {
                settings.ui_font_size = MIN_UI_FONT_SIZE;
                settings.code_font_size = MAX_CODE_FONT_SIZE;
                settings.terminal_font_size = 18;
                settings.ui_font_family = Some("Inter, 微软雅黑".to_string());
                settings.code_font_family = Some("Fira Code".to_string());
                settings.terminal_font_family = Some("JetBrainsMono Nerd Font".to_string());
                settings.code_word_wrap = true;
            })
            .unwrap();
        assert_eq!(sized.ui_font_size, MIN_UI_FONT_SIZE);
        assert_eq!(sized.code_font_size, MAX_CODE_FONT_SIZE);
        assert_eq!(sized.terminal_font_size, 18);
        assert_eq!(sized.ui_font_family.as_deref(), Some("Inter, 微软雅黑"));
        assert_eq!(sized.code_font_family.as_deref(), Some("Fira Code"));
        assert_eq!(
            sized.terminal_font_family.as_deref(),
            Some("JetBrainsMono Nerd Font")
        );
        assert!(sized.code_word_wrap);
        assert_eq!(sized.ui_zoom_percent, MAX_UI_ZOOM_PERCENT);
        let reloaded_sizes = SettingsStore::load(dir.path()).unwrap();
        assert_eq!(reloaded_sizes.current().ui_font_size, MIN_UI_FONT_SIZE);
        assert_eq!(reloaded_sizes.current().code_font_size, MAX_CODE_FONT_SIZE);
        assert_eq!(reloaded_sizes.current().terminal_font_size, 18);
        assert_eq!(
            reloaded_sizes.current().terminal_font_family.as_deref(),
            Some("JetBrainsMono Nerd Font")
        );
        assert!(reloaded_sizes.current().code_word_wrap);

        for bad_ui_font in [MIN_UI_FONT_SIZE - 1, MAX_UI_FONT_SIZE + 1] {
            let err = store
                .update(|settings| settings.ui_font_size = bad_ui_font)
                .unwrap_err();
            assert_eq!(err, SettingsError::InvalidSettings);
        }
        for bad_code_font in [MIN_CODE_FONT_SIZE - 1, MAX_CODE_FONT_SIZE + 1] {
            let err = store
                .update(|settings| settings.code_font_size = bad_code_font)
                .unwrap_err();
            assert_eq!(err, SettingsError::InvalidSettings);
        }
        for bad_terminal_font in [
            pamu_agent_runtime::host_contracts::MIN_TERMINAL_FONT_SIZE - 1,
            pamu_agent_runtime::host_contracts::MAX_TERMINAL_FONT_SIZE + 1,
        ] {
            let err = store
                .update(|settings| settings.terminal_font_size = bad_terminal_font)
                .unwrap_err();
            assert_eq!(err, SettingsError::InvalidSettings);
        }
        for bad_family in [
            "",
            "   ",
            "Inter'; alert(1);",
            "Mono</script>",
            "Font\nBad",
            &"A".repeat(pamu_agent_runtime::host_contracts::MAX_FONT_FAMILY_CHARS + 1),
        ] {
            let err = store
                .update(|settings| settings.terminal_font_family = Some(bad_family.to_string()))
                .unwrap_err();
            assert_eq!(err, SettingsError::InvalidSettings);
        }

        // Custom proxy with missing or non-proxy URL is rejected.
        for bad_url in [None, Some("ftp://127.0.0.1:7890".into())] {
            let err = store
                .update(|settings| {
                    settings.outbound_proxy = OutboundProxySettings {
                        mode: OutboundProxyMode::Custom,
                        custom_url: bad_url,
                        no_proxy: None,
                        username: None,
                        password_secret_ref: None,
                        custom_ca_cert_path: None,
                    };
                })
                .unwrap_err();
            assert_eq!(err, SettingsError::InvalidSettings);
        }

        // Disabled user skills exceeding MAX_DISABLED_USER_SKILLS is rejected.
        let err = store
            .update(|settings| {
                settings.disabled_user_skills = (0..=MAX_DISABLED_USER_SKILLS)
                    .map(|i| format!("skill-{i}"))
                    .collect();
            })
            .unwrap_err();
        assert_eq!(err, SettingsError::InvalidSettings);

        // External editor exceeding MAX_EXTERNAL_EDITOR_CHARS is rejected.
        let err = store
            .update(|settings| {
                settings.preferred_external_editor =
                    Some("e".repeat(MAX_EXTERNAL_EDITOR_CHARS + 1));
            })
            .unwrap_err();
        assert_eq!(err, SettingsError::InvalidSettings);
    }

    #[test]
    fn round13_settings_load_rejects_non_regular_settings_path() {
        let dir = tempfile::tempdir().unwrap();
        let settings_path = dir.path().join("settings.json");
        std::fs::create_dir_all(&settings_path).unwrap();
        let err = SettingsStore::load(dir.path())
            .err()
            .expect("directory settings.json must fail");
        assert_eq!(
            err,
            SettingsError::Io,
            "expected SettingsError::Io for directory settings.json, got {err:?}"
        );
    }
}

mod secrets_tests {
    use std::{
        fs,
        sync::{Arc, Mutex},
    };

    use pamu_provider_api::is_valid_secret_ref;

    use super::super::secrets::*;

    /// In-memory `MasterKeyProvider` seam for deterministic vault tests without touching OS keyrings.
    #[derive(Default)]
    pub(crate) struct InMemoryMasterKeyProvider {
        key: Mutex<Option<[u8; 32]>>,
        unavailable: Mutex<bool>,
    }

    impl InMemoryMasterKeyProvider {
        pub(crate) fn new_arc() -> Arc<Self> {
            Arc::new(Self::default())
        }

        pub(crate) fn clear_key(&self) {
            *self.key.lock().expect("test keyring lock poisoned") = None;
        }

        pub(crate) fn set_unavailable(&self, unavailable: bool) {
            *self
                .unavailable
                .lock()
                .expect("test unavailable lock poisoned") = unavailable;
        }
    }

    /// Test-only counting wrapper over `InMemoryMasterKeyProvider` recording keyring calls.
    pub(crate) struct CountingMasterKeyProvider {
        inner: Arc<InMemoryMasterKeyProvider>,
        loads: std::sync::atomic::AtomicUsize,
        stores: std::sync::atomic::AtomicUsize,
    }

    impl CountingMasterKeyProvider {
        pub(crate) fn wrapping(inner: Arc<InMemoryMasterKeyProvider>) -> Arc<Self> {
            Arc::new(Self {
                inner,
                loads: std::sync::atomic::AtomicUsize::new(0),
                stores: std::sync::atomic::AtomicUsize::new(0),
            })
        }

        pub(crate) fn load_count(&self) -> usize {
            self.loads.load(std::sync::atomic::Ordering::SeqCst)
        }

        pub(crate) fn store_count(&self) -> usize {
            self.stores.load(std::sync::atomic::Ordering::SeqCst)
        }
    }

    impl MasterKeyProvider for CountingMasterKeyProvider {
        fn load_key(&self) -> Result<Option<[u8; 32]>, SecretStoreError> {
            self.loads.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.inner.load_key()
        }

        fn store_key(&self, key: &[u8; 32]) -> Result<(), SecretStoreError> {
            self.stores
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.inner.store_key(key)
        }

        fn delete_key(&self) -> Result<(), SecretStoreError> {
            self.inner.delete_key()
        }
    }

    impl InstanceSecretStore {
        /// Returns the exact number of atomic `secrets.enc` disk writes executed by this handle.
        pub(crate) fn vault_write_count(&self) -> u64 {
            self.vault_writes.load(std::sync::atomic::Ordering::Acquire)
        }

        /// Test convenience wrapper allocating a fresh `sec_*` ref via `apply_batch`.
        pub(crate) fn put_new(&self, value: &str) -> Result<String, SecretStoreError> {
            let mut batch = SecretBatchPatch::default();
            let secret_ref = batch.stage_put(value)?;
            self.apply_batch(batch)?;
            Ok(secret_ref)
        }

        /// Test convenience wrapper overwriting a validated `sec_*` ref via `apply_batch`.
        pub(crate) fn put_ref(
            &self,
            secret_ref: &str,
            value: &str,
        ) -> Result<(), SecretStoreError> {
            if !is_valid_secret_ref(secret_ref) {
                return Err(SecretStoreError::InvalidRef);
            }
            if value.len() > MAX_SECRET_VALUE_BYTES {
                return Err(SecretStoreError::ValueTooLarge);
            }
            let mut batch = SecretBatchPatch::default();
            batch.puts.push((
                secret_ref.to_string(),
                zeroize::Zeroizing::new(value.to_string()),
            ));
            self.apply_batch(batch)?;
            Ok(())
        }

        /// Test convenience wrapper decrypting a single `sec_*` ref via `get_many`.
        pub(crate) fn get(&self, secret_ref: &str) -> Result<Option<String>, SecretStoreError> {
            let map = self.get_many(&[secret_ref.to_string()])?;
            Ok(map.get(secret_ref).map(|v| (**v).clone()))
        }

        /// Test convenience wrapper collecting decrypted secrets when the vault is readable.
        pub(crate) fn collect_all_secret_values(&self) -> Vec<String> {
            self.try_collect_all_secret_values().unwrap_or_default()
        }
    }

    impl MasterKeyProvider for InMemoryMasterKeyProvider {
        fn load_key(&self) -> Result<Option<[u8; 32]>, SecretStoreError> {
            if *self
                .unavailable
                .lock()
                .expect("test unavailable lock poisoned")
            {
                return Err(SecretStoreError::KeyringUnavailable);
            }
            Ok(*self.key.lock().expect("test keyring lock poisoned"))
        }

        fn store_key(&self, key: &[u8; 32]) -> Result<(), SecretStoreError> {
            if *self
                .unavailable
                .lock()
                .expect("test unavailable lock poisoned")
            {
                return Err(SecretStoreError::KeyringUnavailable);
            }
            *self.key.lock().expect("test keyring lock poisoned") = Some(*key);
            Ok(())
        }

        fn delete_key(&self) -> Result<(), SecretStoreError> {
            if *self
                .unavailable
                .lock()
                .expect("test unavailable lock poisoned")
            {
                return Err(SecretStoreError::KeyringUnavailable);
            }
            *self.key.lock().expect("test keyring lock poisoned") = None;
            Ok(())
        }
    }

    /// Verifies atomic encrypted write, read, overwrite, fresh nonces, delete cleanup, and zero `.tmp` residue.
    #[test]
    fn round_trips_and_cleans_up_secrets_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let vault_path = dir.path().join(SECRETS_FILE_NAME);
        let store = InstanceSecretStore::with_key_provider(
            dir.path(),
            InMemoryMasterKeyProvider::new_arc(),
        );

        let secret_val = "  p@ssw0rd-\u{4e2d}\u{6587}\nline2  ";
        let secret_ref = store.put_new(secret_val).unwrap();
        assert!(is_valid_secret_ref(&secret_ref));
        assert_eq!(store.collect_all_secret_values().len(), 1);
        assert_eq!(store.get(&secret_ref).unwrap().as_deref(), Some(secret_val));

        let first_cipher = fs::read(&vault_path).unwrap();
        assert!(first_cipher.starts_with(b"PMSEC\x01"));
        let raw_text = String::from_utf8_lossy(&first_cipher);
        assert!(!raw_text.contains(secret_val));
        assert!(!raw_text.contains(&secret_ref));

        // Overwriting the same ref updates atomically with a fresh 192-bit nonce.
        store.put_ref(&secret_ref, "rotated-value").unwrap();
        assert_eq!(
            store.get(&secret_ref).unwrap().as_deref(),
            Some("rotated-value")
        );
        let second_cipher = fs::read(&vault_path).unwrap();
        assert_ne!(&first_cipher[6..30], &second_cipher[6..30]);
        store.put_ref(&secret_ref, "rotated-value").unwrap();
        let third_cipher = fs::read(&vault_path).unwrap();
        assert_ne!(second_cipher, third_cipher);

        // No temporary files remain inside `<data_dir>`.
        let leftovers: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty());

        // Debug representation never exposes secret values or paths.
        let debug = format!("{store:?}");
        assert!(!debug.contains("rotated-value"));

        // Deletion removes the entry and subsequent reads return None.
        store
            .delete_many(std::slice::from_ref(&secret_ref))
            .unwrap();
        assert_eq!(store.collect_all_secret_values().len(), 0);
        assert_eq!(store.get(&secret_ref).unwrap(), None);
        // Deleting an already-absent ref is idempotent.
        store.delete_many(&[secret_ref]).unwrap();
    }

    /// Verifies invalid or traversal-attempting secret references and oversized payloads are rejected.
    #[test]
    fn rejects_invalid_refs_and_oversized_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let store = InstanceSecretStore::with_key_provider(
            dir.path(),
            InMemoryMasterKeyProvider::new_arc(),
        );

        for bad_ref in [
            "",
            "sec_short",
            "../escape",
            "sec_../escape",
            "sec_UPPER1234",
        ] {
            assert_eq!(
                store.put_ref(bad_ref, "val"),
                Err(SecretStoreError::InvalidRef)
            );
            assert_eq!(store.get(bad_ref), Err(SecretStoreError::InvalidRef));
            assert_eq!(
                store.delete_many(&[bad_ref.to_string()]),
                Err(SecretStoreError::InvalidRef)
            );
        }

        let oversized = "x".repeat(MAX_SECRET_VALUE_BYTES + 1);
        assert_eq!(
            store.put_new(&oversized),
            Err(SecretStoreError::ValueTooLarge)
        );
    }

    /// Verifies transient secret collection reads stored secrets and deduplicates values.
    #[test]
    fn collects_transient_secret_values_without_touching_unrelated_files() {
        let dir = tempfile::tempdir().unwrap();
        let store = InstanceSecretStore::with_key_provider(
            dir.path(),
            InMemoryMasterKeyProvider::new_arc(),
        );
        let _ref_a = store.put_new("secret-alpha-1234").unwrap();
        let _ref_b = store.put_new("secret-beta-5678").unwrap();
        let _ref_dup = store.put_new("secret-alpha-1234").unwrap();
        fs::write(dir.path().join("notes.txt"), "ignore-me").unwrap();

        let collected = store.collect_all_secret_values();
        assert_eq!(collected.len(), 2);
        assert!(collected.iter().any(|v| v == "secret-alpha-1234"));
        assert!(collected.iter().any(|v| v == "secret-beta-5678"));
    }

    /// Verifies tampering with header or ciphertext fails AEAD authentication cleanly.
    #[test]
    fn rejects_tampered_vault_header_or_ciphertext() {
        let dir = tempfile::tempdir().unwrap();
        let vault_path = dir.path().join(SECRETS_FILE_NAME);
        let store = InstanceSecretStore::with_key_provider(
            dir.path(),
            InMemoryMasterKeyProvider::new_arc(),
        );
        let secret_ref = store.put_new("tamper-proof-secret").unwrap();

        let mut bytes = fs::read(&vault_path).unwrap();
        let last_idx = bytes.len() - 1;
        bytes[last_idx] ^= 0xff;
        fs::write(&vault_path, &bytes).unwrap();
        assert_eq!(
            store.get(&secret_ref),
            Err(SecretStoreError::DecryptionFailed)
        );

        bytes[0] = b'X';
        fs::write(&vault_path, &bytes).unwrap();
        assert_eq!(
            store.get(&secret_ref),
            Err(SecretStoreError::DecryptionFailed)
        );
    }

    /// Verifies missing master key and unavailable keyring fail closed without overwriting `secrets.enc`.
    #[test]
    fn fails_closed_on_missing_master_key_or_unavailable_keyring() {
        let unavailable_dir = tempfile::tempdir().unwrap();
        let unavailable_keyring = InMemoryMasterKeyProvider::new_arc();
        unavailable_keyring.set_unavailable(true);
        let unavailable_store =
            InstanceSecretStore::with_key_provider(unavailable_dir.path(), unavailable_keyring);
        assert_eq!(
            unavailable_store.put_new("should-never-hit-disk"),
            Err(SecretStoreError::KeyringUnavailable)
        );
        assert!(!unavailable_dir.path().join(SECRETS_FILE_NAME).exists());

        let dir = tempfile::tempdir().unwrap();
        let vault_path = dir.path().join(SECRETS_FILE_NAME);
        let keyring = InMemoryMasterKeyProvider::new_arc();
        let store = InstanceSecretStore::with_key_provider(dir.path(), keyring.clone());
        let secret_ref = store.put_new("keep-me-locked").unwrap();
        let original_bytes = fs::read(&vault_path).unwrap();

        keyring.clear_key();
        // A reopened cold store (process restart) must fail closed when the master key is absent.
        let reopened = InstanceSecretStore::with_key_provider(dir.path(), keyring.clone());
        assert_eq!(
            reopened.get(&secret_ref),
            Err(SecretStoreError::MissingMasterKey)
        );
        assert_eq!(
            reopened.put_ref(&secret_ref, "overwrite-attempt"),
            Err(SecretStoreError::MissingMasterKey)
        );
        assert_eq!(fs::read(&vault_path).unwrap(), original_bytes);

        let settings = crate::host_store::settings::SettingsStore::load(dir.path()).unwrap();
        // Attempting to write an external MCP secret against an unreadable vault surfaces
        // `CredentialVaultUnreadable` so the frontend renders vault-reset recovery guidance.
        let mcp_err = crate::host_store::external_mcp::create_user_external_mcp_server(
            &settings,
            &reopened,
            pamu_provider_api::CreateExternalMcpServerInput {
                id: Some("locked-mcp".into()),
                name: "Locked MCP".into(),
                enabled: true,
                transport: pamu_provider_api::ExternalMcpTransportInput::StreamableHttp(
                    pamu_provider_api::ExternalMcpRemoteTransportInput {
                        url: "https://mcp.example.com".into(),
                        headers: Vec::new(),
                        auth: pamu_provider_api::ExternalMcpAuthPatch::Bearer {
                            token: pamu_provider_api::SecretFieldPatch::Set {
                                value: "tok-cannot-write".into(),
                            },
                        },
                    },
                ),
            },
        )
        .unwrap_err();
        assert_eq!(
            mcp_err.code,
            pamu_agent_runtime::CommandFailureCode::CredentialVaultUnreadable
        );

        // Explicit confirmed vault reset removes `secrets.enc`, clears dangling `sec_*` refs in
        // `settings.json`, and allows fresh secrets to be written with a newly generated master key.
        settings
            .update(|cfg| {
                if let Some(instance) = cfg.provider_instances.get_mut("claude") {
                    instance
                        .environment
                        .push(pamu_provider_api::ProviderEnvVarEntry {
                            name: "ANTHROPIC_API_KEY".to_string(),
                            sensitive: true,
                            value: None,
                            secret_ref: Some(secret_ref.clone()),
                        });
                }
                cfg.external_mcp_servers.insert(
                    "docs".to_string(),
                    pamu_provider_api::ExternalMcpServerConfig {
                        id: "docs".to_string(),
                        name: "Docs".to_string(),
                        enabled: true,
                        transport: pamu_provider_api::ExternalMcpTransportConfig::StreamableHttp(
                            pamu_provider_api::ExternalMcpRemoteTransportConfig {
                                url: "https://mcp.example.com".to_string(),
                                headers: Vec::new(),
                                auth: pamu_provider_api::ExternalMcpAuthConfig::Bearer {
                                    token_secret_ref: Some(
                                        "sec_0123456789abcdef0123456789abcdef".to_string(),
                                    ),
                                },
                            },
                        ),
                    },
                );
            })
            .unwrap();

        struct NoopHook;
        impl crate::host_store::data_reset::VaultResetTeardownHook for NoopHook {
            fn on_vault_reset(&self) {}
        }
        let outcome = crate::host_store::data_reset::reset_credentials_vault_with_hook(
            &settings, &store, &NoopHook,
        )
        .expect("vault reset should succeed even when master key is missing");
        assert!(outcome.result.removed_vault_file);
        assert_eq!(outcome.result.cleared_secret_refs, 2);
        assert_eq!(
            outcome.effects,
            crate::host_store::transaction::HostConfigEffects::default()
                .with_codex_watcher()
                .invalidate_all_catalogs()
                .disconnect_local_mcp_and_oauth()
                .notify_external_mcp("docs")
        );
        assert!(!vault_path.exists());

        let after_settings = settings.current();
        assert!(
            after_settings.provider_instances["claude"]
                .owned_secret_refs()
                .is_empty()
        );
        assert!(
            after_settings.external_mcp_servers["docs"]
                .owned_secret_refs()
                .is_empty()
        );

        // Re-running reset when already clean is idempotent.
        let second = crate::host_store::data_reset::reset_credentials_vault_with_hook(
            &settings, &store, &NoopHook,
        )
        .unwrap();
        assert!(!second.result.removed_vault_file);
        assert_eq!(second.result.cleared_secret_refs, 0);
        assert_eq!(
            second.effects,
            crate::host_store::transaction::HostConfigEffects::default()
                .with_codex_watcher()
                .invalidate_all_catalogs()
                .disconnect_local_mcp_and_oauth()
        );

        // Writing a new secret after reset generates a fresh master key and round-trips cleanly.
        let fresh_ref = store.put_new("fresh-recovered-secret").unwrap();
        assert_eq!(
            store.get(&fresh_ref).unwrap().as_deref(),
            Some("fresh-recovered-secret")
        );
    }

    /// Verifies Unix `0600` owner-only file permissions on `secrets.enc`.
    #[cfg(unix)]
    #[test]
    fn enforces_owner_only_permissions_on_vault_file() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let store = InstanceSecretStore::with_key_provider(
            dir.path(),
            InMemoryMasterKeyProvider::new_arc(),
        );
        store.put_new("strict-acl-secret").unwrap();
        let file_mode = fs::metadata(dir.path().join(SECRETS_FILE_NAME))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(file_mode, 0o600);
    }

    /// Verifies `InstanceSecretStore::get_many` reads the keyring master key once per batch.
    #[test]
    fn get_many_loads_master_key_once_for_multiple_refs() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct CountingKeyProvider {
            inner: Arc<InMemoryMasterKeyProvider>,
            loads: AtomicUsize,
        }

        impl MasterKeyProvider for CountingKeyProvider {
            fn load_key(&self) -> Result<Option<[u8; 32]>, SecretStoreError> {
                self.loads.fetch_add(1, Ordering::SeqCst);
                self.inner.load_key()
            }

            fn store_key(&self, key: &[u8; 32]) -> Result<(), SecretStoreError> {
                self.inner.store_key(key)
            }

            fn delete_key(&self) -> Result<(), SecretStoreError> {
                self.inner.delete_key()
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let keyring = InMemoryMasterKeyProvider::new_arc();
        let writer = InstanceSecretStore::with_key_provider(
            dir.path(),
            keyring.clone() as Arc<dyn MasterKeyProvider>,
        );
        let r1 = writer.put_new("secret-alpha").unwrap();
        let r2 = writer.put_new("secret-beta").unwrap();
        let r3 = writer.put_new("secret-gamma").unwrap();

        let counting = Arc::new(CountingKeyProvider {
            inner: keyring,
            loads: AtomicUsize::new(0),
        });
        let reader = InstanceSecretStore::with_key_provider(
            dir.path(),
            counting.clone() as Arc<dyn MasterKeyProvider>,
        );

        assert_eq!(
            reader.get_many(&["invalid-ref".into()]),
            Err(SecretStoreError::InvalidRef)
        );
        assert_eq!(counting.loads.load(Ordering::SeqCst), 0);

        let batch = reader
            .get_many(&[r1.clone(), r2.clone(), r3.clone()])
            .unwrap();
        assert_eq!(batch.len(), 3);
        assert_eq!(batch[&r1].as_str(), "secret-alpha");
        assert_eq!(batch[&r2].as_str(), "secret-beta");
        assert_eq!(batch[&r3].as_str(), "secret-gamma");
        assert_eq!(
            counting.loads.load(Ordering::SeqCst),
            1,
            "batch secret hydration must hit master key + decrypt once"
        );
    }

    /// Verifies hex master key encoding/decoding via `hex` supports upper/lower case and rejects invalid keys.
    #[test]
    fn hex_key_encoding_round_trips_and_rejects_malformed_inputs() {
        let key: [u8; 32] = core::array::from_fn(|i| (i * 7 + 3) as u8);
        let encoded = super::super::secrets::encode_hex_key(&key);
        assert_eq!(encoded.len(), 64);
        assert_eq!(
            *super::super::secrets::decode_hex_key(&encoded).unwrap(),
            key
        );
        assert_eq!(
            *super::super::secrets::decode_hex_key(&encoded.to_ascii_uppercase()).unwrap(),
            key
        );

        for invalid in [
            "",
            "abcd",
            "z".repeat(64).as_str(),
            "a".repeat(63).as_str(),
            "a".repeat(66).as_str(),
        ] {
            assert_eq!(
                super::super::secrets::decode_hex_key(invalid),
                Err(SecretStoreError::DecryptionFailed)
            );
        }
    }

    /// Verifies `resolve_master_key(true)` fails closed with `MissingMasterKey` when `reset_vault()`
    /// bumps cache generation concurrently with a cold keyring key-generation/store, preventing
    /// `secrets.enc` from being written with an orphaned key that `reset_vault()` just deleted.
    #[test]
    fn resolve_master_key_fails_closed_when_reset_vault_races_cold_init_write() {
        use std::sync::mpsc;

        struct RacingStoreProvider {
            inner: Arc<InMemoryMasterKeyProvider>,
            store_entered: Mutex<Option<mpsc::Sender<()>>>,
            allow_store_finish: Mutex<Option<mpsc::Receiver<()>>>,
        }

        impl MasterKeyProvider for RacingStoreProvider {
            fn load_key(&self) -> Result<Option<[u8; 32]>, SecretStoreError> {
                self.inner.load_key()
            }

            fn store_key(&self, key: &[u8; 32]) -> Result<(), SecretStoreError> {
                self.inner.store_key(key)?;
                if let Some(tx) = self.store_entered.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = self.allow_store_finish.lock().unwrap().take() {
                    let _ = rx.recv();
                }
                Ok(())
            }

            fn delete_key(&self) -> Result<(), SecretStoreError> {
                self.inner.delete_key()
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let inner = InMemoryMasterKeyProvider::new_arc();
        let (entered_tx, entered_rx) = mpsc::channel();
        let (resume_tx, resume_rx) = mpsc::channel();
        let provider: Arc<dyn MasterKeyProvider> = Arc::new(RacingStoreProvider {
            inner: Arc::clone(&inner),
            store_entered: Mutex::new(Some(entered_tx)),
            allow_store_finish: Mutex::new(Some(resume_rx)),
        });
        let store = Arc::new(InstanceSecretStore::with_key_provider(dir.path(), provider));

        let writer_store = Arc::clone(&store);
        let writer = std::thread::spawn(move || {
            let mut batch = SecretBatchPatch::default();
            let minted = batch.stage_put("should-not-orphan").unwrap();
            writer_store.apply_batch(batch).map(|_| minted)
        });

        entered_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("writer must enter store_key");
        store
            .reset_vault()
            .expect("reset_vault must succeed concurrently while keyring store is in flight");
        resume_tx.send(()).unwrap();

        let write_result = writer.join().expect("writer thread joined");
        assert_eq!(
            write_result,
            Err(SecretStoreError::MissingMasterKey),
            "cold init write racing reset_vault must fail closed instead of returning orphaned key"
        );
        assert!(
            !dir.path().join("secrets.enc").exists(),
            "orphaned secrets.enc must not be written after concurrent reset_vault"
        );
        assert!(
            inner.load_key().unwrap().is_none(),
            "reset_vault must have cleared the keyring entry"
        );
    }
}

pub(crate) use self::secrets_tests::{CountingMasterKeyProvider, InMemoryMasterKeyProvider};

mod external_mcp_store_tests {
    use std::{fs, sync::Arc};

    use pamu_agent_runtime::{
        CommandFailureCode, MAX_USER_EXTERNAL_MCP_SERVERS,
        extensions::scrub_text_with_external_mcp_resolver,
    };
    use pamu_provider_api::{
        CreateExternalMcpServerInput, ExternalMcpAuthConfig, ExternalMcpAuthPatch,
        ExternalMcpHeaderPatch, ExternalMcpRemoteTransportInput, ExternalMcpResolver,
        ExternalMcpTransportConfig, ExternalMcpTransportInput, HydratedExternalMcpTransport,
        ProviderEnvVarPatch, SecretFieldPatch, UpdateExternalMcpServerInput,
    };

    use super::super::{
        external_mcp::{
            DesktopExternalMcpResolver, clone_user_external_mcp_server,
            create_user_external_mcp_server, delete_user_external_mcp_server,
            list_user_external_mcp_servers, update_user_external_mcp_server,
        },
        secrets::InstanceSecretStore,
        settings::{SETTINGS_FILE_NAME, SettingsStore},
    };
    use super::InMemoryMasterKeyProvider;

    /// Counts distinct secret values currently stored inside `<data_dir>/secrets.enc`.
    fn count_secret_entries(secrets: &InstanceSecretStore) -> usize {
        secrets.collect_all_secret_values().len()
    }

    /// Verifies user external MCP 64/65 cap enforcement with transactional rollback of newly written secrets.
    #[test]
    fn enforces_64_user_external_mcp_cap_and_rolls_back_secrets_on_65th() {
        let dir = tempfile::tempdir().unwrap();
        let settings = SettingsStore::load(dir.path()).unwrap();
        let secrets = InstanceSecretStore::with_key_provider(
            dir.path(),
            InMemoryMasterKeyProvider::new_arc(),
        );

        for idx in 0..MAX_USER_EXTERNAL_MCP_SERVERS {
            let (created, _) = create_user_external_mcp_server(
                &settings,
                &secrets,
                CreateExternalMcpServerInput {
                    id: Some(format!("srv-{idx}")),
                    name: format!("Server {idx}"),
                    enabled: true,
                    transport: ExternalMcpTransportInput::Stdio {
                        command: "node".into(),
                        args: vec!["server.js".into()],
                        env: vec![],
                    },
                },
            )
            .unwrap();
            assert_eq!(created.id, format!("srv-{idx}"));
        }
        assert_eq!(list_user_external_mcp_servers(&settings).len(), 64);
        assert_eq!(count_secret_entries(&secrets), 0);

        // 65th server carrying sensitive credentials must fail with ExternalMcpLimitReached
        // AND roll back all newly written `sec_*` entries cleanly.
        let err = create_user_external_mcp_server(
            &settings,
            &secrets,
            CreateExternalMcpServerInput {
                id: Some("srv-overflow-65".into()),
                name: "Overflow 65".into(),
                enabled: true,
                transport: ExternalMcpTransportInput::StreamableHttp(
                    ExternalMcpRemoteTransportInput {
                        url: "https://mcp.example.com/overflow".into(),
                        headers: vec![ExternalMcpHeaderPatch {
                            name: "X-Overflow-Secret".into(),
                            sensitive: true,
                            value: None,
                            secret: Some(SecretFieldPatch::Set {
                                value: "overflow-header-secret-value".into(),
                            }),
                        }],
                        auth: ExternalMcpAuthPatch::Bearer {
                            token: SecretFieldPatch::Set {
                                value: "overflow-bearer-secret-value".into(),
                            },
                        },
                    },
                ),
            },
        )
        .unwrap_err();
        assert_eq!(err.code, CommandFailureCode::ExternalMcpLimitReached);
        assert_eq!(list_user_external_mcp_servers(&settings).len(), 64);
        assert_eq!(
            count_secret_entries(&secrets),
            0,
            "newly written secret entries must be rolled back on 65th cap rejection"
        );
    }

    /// Verifies create/update/clone/delete secret isolation, 1:1 ownership, disk zero-plaintext, and resolver redaction.
    #[test]
    fn isolates_secrets_across_crud_clone_delete_and_resolver_hydration() {
        let dir = tempfile::tempdir().unwrap();
        let settings = Arc::new(SettingsStore::load(dir.path()).unwrap());
        let secrets = Arc::new(InstanceSecretStore::with_key_provider(
            dir.path(),
            InMemoryMasterKeyProvider::new_arc(),
        ));

        let (created, create_effects) = create_user_external_mcp_server(
            &settings,
            &secrets,
            CreateExternalMcpServerInput {
                id: Some("corp-remote".into()),
                name: "Corp Remote".into(),
                enabled: true,
                transport: ExternalMcpTransportInput::StreamableHttp(
                    ExternalMcpRemoteTransportInput {
                        url: "https://mcp.corp.local/v1".into(),
                        headers: vec![
                            ExternalMcpHeaderPatch {
                                name: "X-Api-Key".into(),
                                sensitive: true,
                                value: None,
                                secret: Some(SecretFieldPatch::Set {
                                    value: "secret-header-alpha-9911".into(),
                                }),
                            },
                            ExternalMcpHeaderPatch {
                                name: "X-Env".into(),
                                sensitive: false,
                                value: Some("prod".into()),
                                secret: Some(SecretFieldPatch::Keep),
                            },
                        ],
                        auth: ExternalMcpAuthPatch::Bearer {
                            token: SecretFieldPatch::Set {
                                value: "secret-bearer-beta-8822".into(),
                            },
                        },
                    },
                ),
            },
        )
        .unwrap();
        assert_eq!(created.owned_secret_refs().len(), 2);
        assert_eq!(
            create_effects.changed_external_mcp_ids,
            vec!["corp-remote".to_string()]
        );
        assert_eq!(count_secret_entries(&secrets), 2);

        // Verify raw settings.json bytes contain zero plaintext secrets.
        let raw_settings = fs::read_to_string(dir.path().join(SETTINGS_FILE_NAME)).unwrap();
        assert!(!raw_settings.contains("secret-header-alpha-9911"));
        assert!(!raw_settings.contains("secret-bearer-beta-8822"));
        assert!(raw_settings.contains("sec_"));

        // Verify DesktopExternalMcpResolver hydrates in memory and feeds global redaction.
        let resolver = DesktopExternalMcpResolver::new_ready(settings.clone(), secrets.clone());
        let resolved = resolver.resolve_for_connection("corp-remote").unwrap();
        match &resolved.transport {
            HydratedExternalMcpTransport::StreamableHttp(remote) => {
                assert_eq!(
                    remote.bearer_token.as_deref(),
                    Some("secret-bearer-beta-8822")
                );
                assert!(
                    remote
                        .headers
                        .iter()
                        .any(|(k, v)| k == "X-Api-Key" && v == "secret-header-alpha-9911")
                );
            }
            other => panic!("unexpected transport: {other:?}"),
        }
        let scrubbed = scrub_text_with_external_mcp_resolver(
            "failed with secret-bearer-beta-8822 and secret-header-alpha-9911",
            &resolver,
        );
        assert_eq!(scrubbed, "failed with [REDACTED] and [REDACTED]");

        // Clone must allocate brand-new 1:1 sec_* refs with identical secret values.
        let (cloned, clone_effects) = clone_user_external_mcp_server(
            &settings,
            &secrets,
            "corp-remote",
            Some("Corp Remote Staging".into()),
        )
        .unwrap();
        assert_eq!(
            clone_effects.changed_external_mcp_ids,
            vec![cloned.id.clone()]
        );
        assert_ne!(cloned.id, created.id);
        assert_eq!(cloned.owned_secret_refs().len(), 2);
        for orig_ref in created.owned_secret_refs() {
            assert!(!cloned.owned_secret_refs().contains(&orig_ref));
            assert!(secrets.get(&orig_ref).unwrap().is_some());
        }
        for cloned_ref in cloned.owned_secret_refs() {
            assert!(secrets.get(&cloned_ref).unwrap().is_some());
        }

        // Update original server to stdio with a sensitive env var -> retires old remote secret refs.
        let (updated, update_effects) = update_user_external_mcp_server(
            &settings,
            &secrets,
            UpdateExternalMcpServerInput {
                id: "corp-remote".into(),
                name: None,
                enabled: Some(false),
                transport: Some(ExternalMcpTransportInput::Stdio {
                    command: "npx".into(),
                    args: vec!["-y".into(), "demo-mcp".into()],
                    env: vec![ProviderEnvVarPatch {
                        name: "MCP_TOKEN".into(),
                        sensitive: true,
                        value: None,
                        secret: Some(SecretFieldPatch::Set {
                            value: "secret-stdio-gamma-7733".into(),
                        }),
                    }],
                }),
            },
            |_| {},
        )
        .unwrap();
        assert!(!updated.enabled);
        assert_eq!(
            update_effects.changed_external_mcp_ids,
            vec!["corp-remote".to_string()]
        );
        assert!(matches!(
            updated.transport,
            ExternalMcpTransportConfig::Stdio { .. }
        ));
        for retired_ref in created.owned_secret_refs() {
            assert_eq!(secrets.get(&retired_ref).unwrap(), None);
        }
        assert_eq!(count_secret_entries(&secrets), 3);

        // Delete both servers -> zero secret entries remain in vault.
        delete_user_external_mcp_server(&settings, &secrets, "corp-remote", |_| {}).unwrap();
        delete_user_external_mcp_server(&settings, &secrets, &cloned.id, |_| {}).unwrap();
        assert_eq!(count_secret_entries(&secrets), 0);

        // Verify cloned auth config retained Bearer shape before deletion.
        assert!(matches!(
            cloned.transport,
            ExternalMcpTransportConfig::StreamableHttp(ref remote)
                if matches!(
                    remote.auth,
                    ExternalMcpAuthConfig::Bearer {
                        token_secret_ref: Some(_)
                    }
                )
        ));

        // OAuth2 variant is intentionally removed from `ExternalMcpAuthPatch` and rejected at
        // deserialization boundaries rather than accepted and silently dropped.
        assert!(
            serde_json::from_str::<ExternalMcpAuthPatch>(r#"{"kind":"oauth2"}"#).is_err(),
            "retired oauth2 external MCP auth kind must be rejected at deserialization"
        );
    }

    /// Verifies `DesktopExternalMcpResolver` fails closed when `secrets.enc` or a `sec_*` ref is missing.
    #[test]
    fn fails_closed_when_external_mcp_secret_is_missing() {
        let dir = tempfile::tempdir().unwrap();
        let settings = Arc::new(SettingsStore::load(dir.path()).unwrap());
        let secrets = Arc::new(InstanceSecretStore::with_key_provider(
            dir.path(),
            InMemoryMasterKeyProvider::new_arc(),
        ));

        let (http, _) = create_user_external_mcp_server(
            &settings,
            &secrets,
            CreateExternalMcpServerInput {
                id: Some("broken-http".into()),
                name: "Broken HTTP".into(),
                enabled: true,
                transport: ExternalMcpTransportInput::StreamableHttp(
                    ExternalMcpRemoteTransportInput {
                        url: "https://mcp.example.com/v1".into(),
                        headers: vec![ExternalMcpHeaderPatch {
                            name: "X-Api-Key".into(),
                            sensitive: true,
                            value: None,
                            secret: Some(SecretFieldPatch::Set {
                                value: "http-hdr-secret-999".into(),
                            }),
                        }],
                        auth: ExternalMcpAuthPatch::Bearer {
                            token: SecretFieldPatch::Set {
                                value: "http-bearer-secret-888".into(),
                            },
                        },
                    },
                ),
            },
        )
        .unwrap();

        let (stdio, _) = create_user_external_mcp_server(
            &settings,
            &secrets,
            CreateExternalMcpServerInput {
                id: Some("broken-stdio".into()),
                name: "Broken Stdio".into(),
                enabled: true,
                transport: ExternalMcpTransportInput::Stdio {
                    command: "npx".into(),
                    args: vec!["demo-mcp".into()],
                    env: vec![ProviderEnvVarPatch {
                        name: "MCP_ENV_SECRET".into(),
                        sensitive: true,
                        value: None,
                        secret: Some(SecretFieldPatch::Set {
                            value: "stdio-env-secret-777".into(),
                        }),
                    }],
                },
            },
        )
        .unwrap();

        let resolver = DesktopExternalMcpResolver::new_ready(settings.clone(), secrets.clone());

        // 1. Delete one stdio secret entry -> resolve_for_connection must fail closed naming the env var.
        secrets.delete_many(&stdio.owned_secret_refs()).unwrap();
        let err_stdio = resolver.resolve_for_connection("broken-stdio").unwrap_err();
        assert!(matches!(
            &err_stdio,
            pamu_provider_api::ExternalMcpResolveError::MissingCredentials { missing_fields, message }
                if missing_fields == &vec!["MCP_ENV_SECRET".to_string()]
                    && !message.contains("stdio-env-secret-777")
        ));

        // 2. Delete only header secret from HTTP MCP -> fail closed naming header.
        let hdr_ref = match &http.transport {
            ExternalMcpTransportConfig::StreamableHttp(remote) => {
                remote.headers[0].secret_ref.clone().unwrap()
            }
            _ => unreachable!(),
        };
        secrets.delete_many(&[hdr_ref]).unwrap();
        let err_hdr = resolver.resolve_for_connection("broken-http").unwrap_err();
        assert!(matches!(
            &err_hdr,
            pamu_provider_api::ExternalMcpResolveError::MissingCredentials { missing_fields, message }
                if missing_fields == &vec!["X-Api-Key".to_string()]
                    && !message.contains("http-hdr-secret-999")
        ));

        // 3. Delete entire `secrets.enc` -> fail closed naming both header and Bearer Token.
        fs::remove_file(dir.path().join("secrets.enc")).unwrap();
        let err_vault = resolver.resolve_for_connection("broken-http").unwrap_err();
        assert!(matches!(
            &err_vault,
            pamu_provider_api::ExternalMcpResolveError::MissingCredentials { missing_fields, message }
                if missing_fields == &vec!["X-Api-Key".to_string(), "Bearer Token".to_string()]
                    && !message.contains("http-bearer-secret-888")
        ));
    }

    /// Verifies `import_user_external_mcp_server` handles clean creation, `FailOnConflict`,
    /// rename coexistence, and `OverwriteExisting` with atomic 1:1 `sec_*` rotation & cleanup.
    #[test]
    fn native_mcp_import_enforces_conflict_policy_and_rotates_encrypted_secrets() {
        use pamu_agent_runtime::{CommandFailureCode, extensions::NativeMcpImportConflictStrategy};
        use pamu_provider_api::{
            CreateExternalMcpServerInput, ExternalMcpTransportConfig, ExternalMcpTransportInput,
            ProviderEnvVarPatch, SecretFieldPatch,
        };

        use super::super::external_mcp::import_user_external_mcp_server;

        let dir = tempfile::tempdir().unwrap();
        let settings = SettingsStore::load(dir.path()).unwrap();
        let secrets = InstanceSecretStore::with_key_provider(
            dir.path(),
            InMemoryMasterKeyProvider::new_arc(),
        );

        let make_input = |name: &str, secret_val: &str| CreateExternalMcpServerInput {
            id: None,
            name: name.into(),
            enabled: true,
            transport: ExternalMcpTransportInput::Stdio {
                command: "npx".into(),
                args: vec!["-y".into(), "@mcp/demo".into()],
                env: vec![
                    ProviderEnvVarPatch {
                        name: "ENV_REF".into(),
                        sensitive: false,
                        value: Some("${env:HOST_REF}".into()),
                        secret: None,
                    },
                    ProviderEnvVarPatch {
                        name: "API_SECRET".into(),
                        sensitive: true,
                        value: None,
                        secret: Some(SecretFieldPatch::Set {
                            value: secret_val.into(),
                        }),
                    },
                ],
            },
        };

        // 1. Clean import creates server and encrypts filled secret behind 1:1 `sec_*`.
        let (created, overwritten, import_effects) = import_user_external_mcp_server(
            &settings,
            &secrets,
            make_input("github", "secret-v1"),
            NativeMcpImportConflictStrategy::FailOnConflict,
            |_| {},
        )
        .unwrap();
        assert!(!overwritten);
        assert_eq!(
            import_effects.changed_external_mcp_ids,
            vec![created.id.clone()]
        );
        assert_eq!(created.name, "github");
        let old_refs = created.owned_secret_refs();
        assert_eq!(old_refs.len(), 1);
        assert_eq!(
            secrets.get(&old_refs[0]).unwrap().as_deref(),
            Some("secret-v1")
        );

        // 2. Same-name conflict with `FailOnConflict` rejects cleanly without overwriting.
        let conflict_err = import_user_external_mcp_server(
            &settings,
            &secrets,
            make_input("GitHub", "secret-should-not-stick"),
            NativeMcpImportConflictStrategy::FailOnConflict,
            |_| {},
        )
        .unwrap_err();
        assert_eq!(
            conflict_err.code,
            CommandFailureCode::ExternalMcpInvalidConfig
        );
        assert_eq!(
            secrets.get(&old_refs[0]).unwrap().as_deref(),
            Some("secret-v1")
        );

        // 3. Same-name conflict with `OverwriteExisting` updates in place and cleans old `sec_*`.
        let (updated, was_overwritten, _) = import_user_external_mcp_server(
            &settings,
            &secrets,
            make_input("github", "secret-v2"),
            NativeMcpImportConflictStrategy::OverwriteExisting,
            |_| {},
        )
        .unwrap();
        assert!(was_overwritten);
        assert_eq!(updated.id, created.id);
        let new_refs = updated.owned_secret_refs();
        assert_eq!(new_refs.len(), 1);
        assert_ne!(new_refs[0], old_refs[0]);
        assert_eq!(secrets.get(&old_refs[0]).unwrap(), None);
        assert_eq!(
            secrets.get(&new_refs[0]).unwrap().as_deref(),
            Some("secret-v2")
        );

        // 4. Renamed import succeeds alongside the existing server.
        let (renamed, renamed_overwritten, _) = import_user_external_mcp_server(
            &settings,
            &secrets,
            make_input("github-imported", "secret-v3"),
            NativeMcpImportConflictStrategy::FailOnConflict,
            |_| {},
        )
        .unwrap();
        assert!(!renamed_overwritten);
        assert_ne!(renamed.id, created.id);
        match &renamed.transport {
            ExternalMcpTransportConfig::Stdio { env, .. } => {
                assert_eq!(env[0].value.as_deref(), Some("${env:HOST_REF}"));
                assert_eq!(env[1].value, None);
                assert!(env[1].secret_ref.is_some());
            }
            _ => panic!("expected stdio transport"),
        }
        let raw_settings = fs::read_to_string(dir.path().join("settings.json")).unwrap();
        assert!(!raw_settings.contains("secret-v2"));
        assert!(!raw_settings.contains("secret-v3"));
    }

    /// Verifies creating and cloning a 5-secret external MCP server each hit `MasterKeyProvider::load_key`
    /// and `secrets.enc` atomic write strictly once, `reset_vault` evicts the cached key, and a simulated
    /// `settings.json` persistence failure rolls back all 5 newly minted `sec_*` entries cleanly.
    #[test]
    fn batch_create_clone_and_rollback_with_five_secrets_hit_keyring_and_vault_once() {
        let dir = tempfile::tempdir().unwrap();
        let settings = SettingsStore::load(dir.path()).unwrap();
        let keyring = InMemoryMasterKeyProvider::new_arc();
        let create_counter = super::CountingMasterKeyProvider::wrapping(keyring.clone());
        let create_secrets = InstanceSecretStore::with_key_provider(
            dir.path(),
            create_counter.clone() as Arc<dyn super::super::secrets::MasterKeyProvider>,
        );

        let five_slot_input = |id: &str, name: &str, prefix: &str| CreateExternalMcpServerInput {
            id: Some(id.into()),
            name: name.into(),
            enabled: true,
            transport: ExternalMcpTransportInput::StreamableHttp(ExternalMcpRemoteTransportInput {
                url: "https://mcp.example.com/v1".into(),
                headers: (1..=4)
                    .map(|idx| ExternalMcpHeaderPatch {
                        name: format!("X-Secret-{idx}"),
                        sensitive: true,
                        value: None,
                        secret: Some(SecretFieldPatch::Set {
                            value: format!("{prefix}-hdr-secret-val-{idx}"),
                        }),
                    })
                    .collect(),
                auth: ExternalMcpAuthPatch::Bearer {
                    token: SecretFieldPatch::Set {
                        value: format!("{prefix}-bearer-secret-val-5"),
                    },
                },
            }),
        };

        // 1. Create with 5 sensitive slots -> strictly 1 load_key, 1 store_key, 1 secrets.enc write.
        let (created, _) = create_user_external_mcp_server(
            &settings,
            &create_secrets,
            five_slot_input("five-slot-mcp", "Five Slot MCP", "orig"),
        )
        .unwrap();
        assert_eq!(created.owned_secret_refs().len(), 5);
        assert_eq!(create_counter.load_count(), 1);
        assert_eq!(create_counter.store_count(), 1);
        assert_eq!(create_secrets.vault_write_count(), 1);
        assert_eq!(count_secret_entries(&create_secrets), 5);

        // Subsequent reads reuse the in-memory cached master key without touching keyring again.
        assert_eq!(create_counter.load_count(), 1);

        // 2. Clone on a fresh cold InstanceSecretStore -> strictly 1 load_key, 0 store_key, 1 secrets.enc write.
        let clone_counter = super::CountingMasterKeyProvider::wrapping(keyring.clone());
        let clone_secrets = InstanceSecretStore::with_key_provider(
            dir.path(),
            clone_counter.clone() as Arc<dyn super::super::secrets::MasterKeyProvider>,
        );
        let (cloned, _) = clone_user_external_mcp_server(
            &settings,
            &clone_secrets,
            &created.id,
            Some("Five Slot Cloned".into()),
        )
        .unwrap();
        assert_eq!(cloned.owned_secret_refs().len(), 5);
        assert_eq!(clone_counter.load_count(), 1);
        assert_eq!(clone_counter.store_count(), 0);
        assert_eq!(clone_secrets.vault_write_count(), 1);
        // `collect_all_secret_values` deduplicates identical secret strings, while all 10 refs are distinct.
        let all_ten_refs: Vec<String> = created
            .owned_secret_refs()
            .into_iter()
            .chain(cloned.owned_secret_refs())
            .collect();
        assert_eq!(clone_secrets.get_many(&all_ten_refs).unwrap().len(), 10);
        assert_eq!(count_secret_entries(&clone_secrets), 5);
        for (orig_ref, cloned_ref) in created
            .owned_secret_refs()
            .iter()
            .zip(cloned.owned_secret_refs().iter())
        {
            assert_ne!(orig_ref, cloned_ref);
            assert_eq!(
                clone_secrets.get(orig_ref).unwrap(),
                clone_secrets.get(cloned_ref).unwrap()
            );
        }

        // 3. Simulate settings.json write failure by replacing settings.json with a directory.
        let settings_path = dir.path().join("settings.json");
        fs::remove_file(&settings_path).unwrap();
        fs::create_dir(&settings_path).unwrap();
        let failed = create_user_external_mcp_server(
            &settings,
            &clone_secrets,
            five_slot_input("must-rollback", "Must Rollback", "rollback"),
        );
        assert!(failed.is_err());
        assert_eq!(
            count_secret_entries(&clone_secrets),
            5,
            "all 5 minted sec_* refs must be rolled back on settings.json write failure"
        );
        fs::remove_dir(&settings_path).unwrap();

        // 4. reset_vault must clear the in-memory cached master key so next write generates & stores a new key.
        assert!(clone_secrets.reset_vault().unwrap());
        let after_reset_ref = clone_secrets.put_new("post-reset-secret").unwrap();
        assert_eq!(clone_counter.load_count(), 2);
        assert_eq!(clone_counter.store_count(), 1);
        assert_eq!(
            clone_secrets.get(&after_reset_ref).unwrap().as_deref(),
            Some("post-reset-secret")
        );
    }

    /// Verifies `workspaceReasoningEfforts` accepts exactly `MAX_WORKSPACE_REASONING_EFFORT_ENTRIES`,
    /// rejects `MAX + 1` in direct `SettingsStore::update`, and evicts on patch overflow.
    #[test]
    fn enforces_workspace_reasoning_effort_bounds_and_patch_eviction() {
        use super::super::settings::{MAX_WORKSPACE_REASONING_EFFORT_ENTRIES, SettingsError};

        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();

        let saved = store
            .update(|settings| {
                settings.workspace_reasoning_efforts = (0..MAX_WORKSPACE_REASONING_EFFORT_ENTRIES)
                    .map(|idx| (format!("ws-{idx:03}:codex"), "high".into()))
                    .collect();
            })
            .unwrap();
        assert_eq!(
            saved.workspace_reasoning_efforts.len(),
            MAX_WORKSPACE_REASONING_EFFORT_ENTRIES
        );
        let reloaded = SettingsStore::load(dir.path()).unwrap();
        assert_eq!(
            reloaded.current().workspace_reasoning_efforts.len(),
            MAX_WORKSPACE_REASONING_EFFORT_ENTRIES
        );

        let err = store
            .update(|settings| {
                settings
                    .workspace_reasoning_efforts
                    .insert("ws-overflow:codex".into(), "medium".into());
            })
            .unwrap_err();
        assert_eq!(err, SettingsError::InvalidSettings);

        let mut patched = saved;
        super::super::settings_patch::apply_desktop_settings_patch(
            &mut patched,
            pamu_agent_runtime::host_contracts::DesktopSettingsPatch {
                workspace_reasoning_effort: Some(
                    pamu_agent_runtime::host_contracts::WorkspaceReasoningEffortPatch {
                        scope_key: "ws-new:codex".into(),
                        reasoning_effort: Some("low".into()),
                    },
                ),
                ..Default::default()
            },
            None,
            None,
        )
        .unwrap();
        assert_eq!(
            patched.workspace_reasoning_efforts.len(),
            MAX_WORKSPACE_REASONING_EFFORT_ENTRIES
        );
        assert_eq!(
            patched
                .workspace_reasoning_efforts
                .get("ws-new:codex")
                .map(String::as_str),
            Some("low")
        );
        assert!(
            !patched
                .workspace_reasoning_efforts
                .contains_key("ws-000:codex")
        );
    }

    /// Verifies `execute_two_store_mutation` rolls back newly minted secrets on settings failure
    /// while preserving existing entries, and `HostConfigEffects` deduplicates and subsumes catalogs.
    #[test]
    fn two_store_transaction_rollback_and_effects_subsumption() {
        use super::super::{
            data_reset::{VaultResetTeardownHook, reset_credentials_vault_with_hook},
            external_mcp::ExternalMcpStoreError,
            secrets::SecretBatchPatch,
            settings::SettingsError,
            transaction::{HostConfigEffects, execute_two_store_mutation},
        };
        struct NoopHook;
        impl VaultResetTeardownHook for NoopHook {
            fn on_vault_reset(&self) {}
        }

        let dir = tempfile::tempdir().unwrap();
        let settings = SettingsStore::load(dir.path()).unwrap();
        let secrets = InstanceSecretStore::with_key_provider(
            dir.path(),
            InMemoryMasterKeyProvider::new_arc(),
        );
        let existing_ref = secrets.put_new("existing-keep-value").unwrap();

        let mut minted_ref = String::new();
        let err = execute_two_store_mutation::<(), (), ExternalMcpStoreError>(
            &settings,
            &secrets,
            |_snapshot| {
                let mut batch = SecretBatchPatch::default();
                minted_ref = batch.stage_put("new-rollback-value").unwrap();
                Ok((batch, vec![existing_ref.clone()], ()))
            },
            |_cfg, _commit, ()| Err(SettingsError::InvalidSettings.into()),
        )
        .unwrap_err();

        assert_eq!(err.code, CommandFailureCode::InvalidSettings);
        assert_eq!(secrets.get(&minted_ref).unwrap(), None);
        assert_eq!(
            secrets.get(&existing_ref).unwrap().as_deref(),
            Some("existing-keep-value")
        );

        let reset_outcome =
            reset_credentials_vault_with_hook(&settings, &secrets, &NoopHook).unwrap();
        assert!(reset_outcome.effects.refresh_codex_auth_watcher);
        assert_eq!(reset_outcome.effects.catalog_invalidations, vec![None]);

        let effects = HostConfigEffects::default()
            .with_codex_watcher()
            .invalidate_instance("claude")
            .invalidate_instance("claude")
            .invalidate_all_catalogs()
            .invalidate_instance("codex")
            .notify_external_mcp("docs")
            .notify_external_mcp("docs");
        assert!(effects.refresh_codex_auth_watcher);
        assert_eq!(effects.catalog_invalidations, vec![None]);
        assert_eq!(effects.changed_external_mcp_ids, vec!["docs".to_string()]);
    }

    /// Verifies tolerant startup recovery repairs broken keys/entries, clamps numeric bounds,
    /// backs up the original file, and records a `SettingsRecoveryNotice` while keeping
    /// `version > CURRENT` fail-closed and runtime `try_update` strict.
    #[test]
    fn tolerant_loader_repairs_partial_settings_and_preserves_higher_version_fail_closed() {
        use super::super::settings::{
            DesktopSettings, MAX_UI_ZOOM_PERCENT, MIN_UI_FONT_SIZE, PendingSettings,
            SETTINGS_FILE_NAME, SettingsError, SettingsRecoveryKind, ThemePreference,
        };

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE_NAME);
        let mut raw = serde_json::to_value(DesktopSettings::default()).unwrap();
        raw["theme"] = serde_json::json!("dark");
        raw["uiZoomPercent"] = serde_json::json!(999);
        raw["uiFontSize"] = serde_json::json!(4);
        raw["autoArchiveAfterDays"] = serde_json::json!(500);
        raw["providerInstances"]["broken"] = serde_json::json!({ "id": "wrong-id" });
        raw["externalMcpServers"]["bad"] = serde_json::json!("not-an-object");
        let original = serde_json::to_vec_pretty(&raw).unwrap();
        fs::write(&path, &original).unwrap();

        let pending = PendingSettings::inspect(dir.path()).unwrap();
        let (store, commit) = pending.into_uncommitted_store();
        commit.commit().unwrap();

        let loaded = store.current();
        assert_eq!(loaded.theme, ThemePreference::Dark);
        assert_eq!(loaded.ui_zoom_percent, MAX_UI_ZOOM_PERCENT);
        assert_eq!(loaded.ui_font_size, MIN_UI_FONT_SIZE);
        assert_eq!(
            loaded.auto_archive_after_days,
            pamu_agent_runtime::host_contracts::DEFAULT_AUTO_ARCHIVE_AFTER_DAYS
        );
        assert!(loaded.provider_instances.contains_key("claude"));
        assert!(!loaded.provider_instances.contains_key("broken"));
        assert!(!loaded.external_mcp_servers.contains_key("bad"));

        let notice = store.recovery_notice().expect("must emit recovery notice");
        assert_eq!(notice.kind, SettingsRecoveryKind::RepairedPartial);
        let backup_name = notice.backup_file.expect("backup file created");
        assert_eq!(fs::read(dir.path().join(backup_name)).unwrap(), original);
        assert!(notice.dropped_keys.contains(&"uiZoomPercent".to_string()));
        assert!(
            notice
                .dropped_entries
                .contains(&"providerInstances.broken".to_string())
        );

        // Runtime writes remain strictly validated.
        assert_eq!(
            store.update(|s| s.ui_zoom_percent = 999).unwrap_err(),
            SettingsError::InvalidSettings
        );
    }

    /// Verifies outbound proxy password persists in `secrets.enc` (never plaintext in `settings.json`),
    /// hydrates on demand, and is wiped during `reset_credentials_vault`.
    #[test]
    fn proxy_credentials_store_in_vault_and_clear_on_vault_reset() {
        use pamu_agent_runtime::host_contracts::{
            DesktopSettingsPatch, OutboundProxyMode, OutboundProxySettingsPatch,
        };

        use super::super::data_reset::{VaultResetTeardownHook, reset_credentials_vault_with_hook};
        struct NoopHook;
        impl VaultResetTeardownHook for NoopHook {
            fn on_vault_reset(&self) {}
        }
        use super::super::settings::{SETTINGS_FILE_NAME, SettingsStore};
        use super::super::settings_patch::{
            commit_desktop_settings_patch_with_proxy, hydrate_outbound_proxy_credentials,
        };
        use super::secrets_tests::InMemoryMasterKeyProvider;

        let dir = tempfile::tempdir().unwrap();
        let settings = Arc::new(SettingsStore::load(dir.path()).unwrap());
        let secrets = Arc::new(InstanceSecretStore::with_key_provider(
            dir.path(),
            Arc::new(InMemoryMasterKeyProvider::default()),
        ));
        let mut seen_creds = None;
        commit_desktop_settings_patch_with_proxy(
            &settings,
            &secrets,
            DesktopSettingsPatch {
                outbound_proxy: Some(OutboundProxySettingsPatch {
                    mode: OutboundProxyMode::Custom,
                    custom_url: Some("127.0.0.1:7890".into()),
                    no_proxy: None,
                    username: Some("corp-user".into()),
                    password: Some(Some("top-secret-pass".into())),
                    custom_ca_cert_path: None,
                }),
                ..DesktopSettingsPatch::default()
            },
            |_, creds| {
                seen_creds = creds;
                Ok(())
            },
        )
        .unwrap();

        let disk_json = fs::read_to_string(dir.path().join(SETTINGS_FILE_NAME)).unwrap();
        assert!(!disk_json.contains("top-secret-pass"));
        assert!(
            settings
                .current()
                .outbound_proxy
                .password_secret_ref
                .is_some()
        );
        let hydrated =
            hydrate_outbound_proxy_credentials(&settings.current().outbound_proxy, &secrets)
                .unwrap()
                .expect("credentials must hydrate");
        assert_eq!(hydrated.username, "corp-user");
        assert_eq!(hydrated.password, "top-secret-pass");
        assert_eq!(seen_creds, Some(hydrated));

        let reset = reset_credentials_vault_with_hook(&settings, &secrets, &NoopHook).unwrap();
        assert_eq!(reset.result.cleared_secret_refs, 1);
        assert!(
            settings
                .current()
                .outbound_proxy
                .password_secret_ref
                .is_none()
        );
        assert!(
            pamu_platform::http::current_outbound_proxy_with_credentials()
                .1
                .is_none()
        );
    }

    /// Verifies recovery drops an entry with duplicate intra-entry `secretRef`, clamps persisted
    /// `full_access` global provider seeds to `Ask`, and switches off `Custom` proxy without touching
    /// the OS keyring or decrypting `secrets.enc`.
    #[test]
    fn settings_recovery_drops_intra_entry_duplicate_secret_ref_and_clamps_full_access_seed() {
        use pamu_agent_runtime::host_contracts::{
            DesktopSettingsPatch, OutboundProxyMode, OutboundProxySettingsPatch,
            ProviderDefaultsPatch,
        };
        use pamu_provider_api::PermissionMode;

        use super::super::secrets::{MasterKeyProvider, SecretStoreError};
        use super::super::settings::{SETTINGS_FILE_NAME, SettingsStore};
        use super::super::settings_patch::{
            commit_desktop_settings_patch_with_proxy, hydrate_outbound_proxy_credentials,
        };

        /// Failing key provider proving off-`Custom` proxy switches and hydration skip the keyring.
        struct FailingMasterKeyProvider;

        impl MasterKeyProvider for FailingMasterKeyProvider {
            fn load_key(&self) -> Result<Option<[u8; 32]>, SecretStoreError> {
                Err(SecretStoreError::KeyringUnavailable)
            }
            fn store_key(&self, _key: &[u8; 32]) -> Result<(), SecretStoreError> {
                Err(SecretStoreError::KeyringUnavailable)
            }
            fn delete_key(&self) -> Result<(), SecretStoreError> {
                Err(SecretStoreError::KeyringUnavailable)
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let bad_json = serde_json::json!({
            "version": 1,
            "outboundProxy": {
                "mode": "custom",
                "customUrl": "http://proxy.local:8080",
                "passwordSecretRef": "sec_proxy_1"
            },
            "providerInstances": {
                "claude": {
                    "id": "claude",
                    "providerKind": "claude",
                    "displayName": "Claude",
                    "enabled": true,
                    "builtinDefault": true,
                    "lastPermissionMode": "full_access",
                    "environment": [],
                    "config": { "providerKind": "claude", "binaryPath": null, "homePath": null, "customModels": [] }
                },
                "claude-dup": {
                    "id": "claude-dup",
                    "providerKind": "claude",
                    "displayName": "Dup Claude",
                    "enabled": true,
                    "builtinDefault": false,
                    "environment": [
                        { "name": "API_A", "value": null, "sensitive": true, "secretRef": "sec_dup_1" },
                        { "name": "API_B", "value": null, "sensitive": true, "secretRef": "sec_dup_1" }
                    ],
                    "config": { "providerKind": "claude", "binaryPath": null, "homePath": null, "customModels": [] }
                }
            }
        });
        fs::write(
            dir.path().join(SETTINGS_FILE_NAME),
            serde_json::to_string_pretty(&bad_json).unwrap(),
        )
        .unwrap();
        let settings = SettingsStore::load(dir.path()).unwrap();
        assert!(settings.recovery_notice().is_some());
        assert_eq!(
            settings
                .current()
                .provider_instances
                .get("claude")
                .expect("claude instance must exist")
                .last_permission_mode,
            Some(PermissionMode::Ask),
            "persisted full_access global provider seed must be clamped to Ask on load"
        );
        assert!(
            !settings
                .current()
                .provider_instances
                .contains_key("claude-dup")
        );

        let secrets =
            InstanceSecretStore::with_key_provider(dir.path(), Arc::new(FailingMasterKeyProvider));
        // Switching proxy off Custom succeeds without decrypting secrets.enc even with a stored ref.
        let mut applied_creds = None;
        let saved = commit_desktop_settings_patch_with_proxy(
            &settings,
            &secrets,
            DesktopSettingsPatch {
                outbound_proxy: Some(OutboundProxySettingsPatch {
                    mode: OutboundProxyMode::Direct,
                    custom_url: None,
                    no_proxy: None,
                    username: Some("proxy-user".into()),
                    password: None,
                    custom_ca_cert_path: None,
                }),
                provider_defaults: Some(ProviderDefaultsPatch {
                    instance_id: "claude".into(),
                    last_permission_mode: Some(Some(PermissionMode::FullAccess)),
                    last_model_id: None,
                    last_reasoning_effort: None,
                }),
                ..DesktopSettingsPatch::default()
            },
            |_, creds| {
                applied_creds = creds;
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(saved.updated.outbound_proxy.mode, OutboundProxyMode::Direct);
        assert!(applied_creds.is_none());
        assert!(
            hydrate_outbound_proxy_credentials(&saved.updated.outbound_proxy, &secrets)
                .unwrap()
                .is_none()
        );
        let claude = saved
            .updated
            .provider_instances
            .get("claude")
            .expect("claude instance must exist");
        assert_eq!(claude.last_permission_mode, Some(PermissionMode::Ask));
    }

    #[test]
    fn settings_patch_validates_and_persists_send_key_and_shortcut_overrides() {
        use std::collections::BTreeMap;

        use pamu_agent_runtime::host_contracts::{
            ComposerSendKey, DesktopSettingsPatch, ShortcutBindingOverride,
        };

        use super::super::{
            settings::SettingsError,
            settings_patch::{SettingsPatchError, apply_desktop_settings_patch},
        };

        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();

        assert_eq!(store.current().composer_send_key, ComposerSendKey::Enter);
        assert!(store.current().shortcut_overrides.is_empty());

        let mut valid_overrides = BTreeMap::new();
        valid_overrides.insert(
            "search-threads".to_string(),
            ShortcutBindingOverride {
                key: "P".to_string(),
                requires_mod: true,
                requires_alt: false,
                requires_shift: true,
            },
        );
        valid_overrides.insert(
            "toggle-terminal".to_string(),
            ShortcutBindingOverride {
                key: "F12".to_string(),
                requires_mod: false,
                requires_alt: false,
                requires_shift: false,
            },
        );
        valid_overrides.insert(
            "previous-thread".to_string(),
            ShortcutBindingOverride {
                key: "ArrowUp".to_string(),
                requires_mod: true,
                requires_alt: true,
                requires_shift: false,
            },
        );
        valid_overrides.insert(
            "reopen-closed-side-pane-tab".to_string(),
            ShortcutBindingOverride {
                key: "r".to_string(),
                requires_mod: true,
                requires_alt: false,
                requires_shift: true,
            },
        );
        let saved = store
            .update(|settings| {
                apply_desktop_settings_patch(
                    settings,
                    DesktopSettingsPatch {
                        composer_send_key: Some(ComposerSendKey::ModEnter),
                        shortcut_overrides: Some(valid_overrides.clone()),
                        ..DesktopSettingsPatch::default()
                    },
                    None,
                    None,
                )
                .unwrap();
            })
            .unwrap();
        assert_eq!(saved.composer_send_key, ComposerSendKey::ModEnter);
        assert_eq!(
            saved.shortcut_overrides.get("search-threads"),
            Some(&ShortcutBindingOverride {
                key: "p".to_string(),
                requires_mod: true,
                requires_alt: false,
                requires_shift: true,
            })
        );
        assert_eq!(
            saved.shortcut_overrides.get("toggle-terminal"),
            Some(&ShortcutBindingOverride {
                key: "F12".to_string(),
                requires_mod: false,
                requires_alt: false,
                requires_shift: false,
            })
        );
        assert_eq!(
            saved.shortcut_overrides.get("previous-thread"),
            Some(&ShortcutBindingOverride {
                key: "ArrowUp".to_string(),
                requires_mod: true,
                requires_alt: true,
                requires_shift: false,
            })
        );

        assert_eq!(
            saved.shortcut_overrides.get("reopen-closed-side-pane-tab"),
            Some(&ShortcutBindingOverride {
                key: "r".to_string(),
                requires_mod: true,
                requires_alt: false,
                requires_shift: true,
            })
        );

        let reloaded = SettingsStore::load(dir.path()).unwrap();
        assert_eq!(
            reloaded.current().composer_send_key,
            ComposerSendKey::ModEnter
        );
        assert_eq!(reloaded.current().shortcut_overrides.len(), 4);

        // Reject locked `close-view`, unknown IDs, bare printable keys, bare Alt chords, and reserved Mod+Q/C/V/X/A/Z/W.
        let invalid_cases = [
            (
                "close-view",
                ShortcutBindingOverride {
                    key: "x".to_string(),
                    requires_mod: true,
                    requires_alt: false,
                    requires_shift: false,
                },
            ),
            (
                "nonexistent-action",
                ShortcutBindingOverride {
                    key: "x".to_string(),
                    requires_mod: true,
                    requires_alt: false,
                    requires_shift: false,
                },
            ),
            (
                "new-thread",
                ShortcutBindingOverride {
                    key: "a".to_string(),
                    requires_mod: false,
                    requires_alt: false,
                    requires_shift: false,
                },
            ),
            (
                "new-thread",
                ShortcutBindingOverride {
                    key: "F4".to_string(),
                    requires_mod: false,
                    requires_alt: true,
                    requires_shift: false,
                },
            ),
            (
                "new-thread",
                ShortcutBindingOverride {
                    key: "q".to_string(),
                    requires_mod: true,
                    requires_alt: false,
                    requires_shift: false,
                },
            ),
            (
                "new-thread",
                ShortcutBindingOverride {
                    key: "c".to_string(),
                    requires_mod: true,
                    requires_alt: false,
                    requires_shift: false,
                },
            ),
            (
                "new-thread",
                ShortcutBindingOverride {
                    key: "v".to_string(),
                    requires_mod: true,
                    requires_alt: false,
                    requires_shift: false,
                },
            ),
            (
                "new-thread",
                ShortcutBindingOverride {
                    key: "x".to_string(),
                    requires_mod: true,
                    requires_alt: false,
                    requires_shift: false,
                },
            ),
            (
                "new-thread",
                ShortcutBindingOverride {
                    key: "a".to_string(),
                    requires_mod: true,
                    requires_alt: false,
                    requires_shift: false,
                },
            ),
            (
                "new-thread",
                ShortcutBindingOverride {
                    key: "z".to_string(),
                    requires_mod: true,
                    requires_alt: false,
                    requires_shift: false,
                },
            ),
            (
                "new-thread",
                ShortcutBindingOverride {
                    key: "w".to_string(),
                    requires_mod: true,
                    requires_alt: false,
                    requires_shift: false,
                },
            ),
            (
                "quit-app",
                ShortcutBindingOverride {
                    key: "w".to_string(),
                    requires_mod: true,
                    requires_alt: false,
                    requires_shift: false,
                },
            ),
        ];
        for (id, binding) in invalid_cases {
            let mut overrides = BTreeMap::new();
            overrides.insert(id.to_string(), binding);
            let mut candidate = store.current();
            let err = apply_desktop_settings_patch(
                &mut candidate,
                DesktopSettingsPatch {
                    shortcut_overrides: Some(overrides),
                    ..DesktopSettingsPatch::default()
                },
                None,
                None,
            )
            .unwrap_err();
            assert!(
                matches!(
                    err,
                    SettingsPatchError::Settings(SettingsError::InvalidSettings)
                ),
                "expected InvalidSettings for {id}, got {err:?}"
            );
        }

        // Reject duplicate bindings between two overrides.
        let mut duplicate_overrides = BTreeMap::new();
        duplicate_overrides.insert(
            "new-thread".to_string(),
            ShortcutBindingOverride {
                key: "p".to_string(),
                requires_mod: true,
                requires_alt: false,
                requires_shift: true,
            },
        );
        duplicate_overrides.insert(
            "search-threads".to_string(),
            ShortcutBindingOverride {
                key: "P".to_string(),
                requires_mod: true,
                requires_alt: false,
                requires_shift: true,
            },
        );
        let mut dup_candidate = store.current();
        assert!(matches!(
            apply_desktop_settings_patch(
                &mut dup_candidate,
                DesktopSettingsPatch {
                    shortcut_overrides: Some(duplicate_overrides),
                    ..DesktopSettingsPatch::default()
                },
                None,
                None,
            ),
            Err(SettingsPatchError::Settings(SettingsError::InvalidSettings))
        ));

        // Reject overriding one shortcut to collide with another un-overridden shortcut's default chord.
        let mut default_collision = BTreeMap::new();
        default_collision.insert(
            "search-threads".to_string(),
            ShortcutBindingOverride {
                key: "b".to_string(),
                requires_mod: true,
                requires_alt: false,
                requires_shift: false,
            },
        );
        let mut col_candidate = store.current();
        assert!(matches!(
            apply_desktop_settings_patch(
                &mut col_candidate,
                DesktopSettingsPatch {
                    shortcut_overrides: Some(default_collision),
                    ..DesktopSettingsPatch::default()
                },
                None,
                None,
            ),
            Err(SettingsPatchError::Settings(SettingsError::InvalidSettings))
        ));

        // Allow an atomic swap between two shortcuts (unique effective chords) and Mod+Shift+C.
        let mut atomic_swap = BTreeMap::new();
        atomic_swap.insert(
            "search-threads".to_string(),
            ShortcutBindingOverride {
                key: "b".to_string(),
                requires_mod: true,
                requires_alt: false,
                requires_shift: false,
            },
        );
        atomic_swap.insert(
            "toggle-sidebar".to_string(),
            ShortcutBindingOverride {
                key: "k".to_string(),
                requires_mod: true,
                requires_alt: false,
                requires_shift: false,
            },
        );
        atomic_swap.insert(
            "new-thread".to_string(),
            ShortcutBindingOverride {
                key: "c".to_string(),
                requires_mod: true,
                requires_alt: false,
                requires_shift: true,
            },
        );
        let mut swap_candidate = store.current();
        apply_desktop_settings_patch(
            &mut swap_candidate,
            DesktopSettingsPatch {
                shortcut_overrides: Some(atomic_swap),
                ..DesktopSettingsPatch::default()
            },
            None,
            None,
        )
        .expect("atomic swap and Mod+Shift+C must be accepted");

        // Normalize `Mod+" "` and `Mod+"Space"` to canonical `"Space"`, rejecting bare Space and multi-space.
        for input_key in [" ", "Space", "space"] {
            let mut space_overrides = BTreeMap::new();
            space_overrides.insert(
                "search-threads".to_string(),
                ShortcutBindingOverride {
                    key: input_key.to_string(),
                    requires_mod: true,
                    requires_alt: false,
                    requires_shift: false,
                },
            );
            let mut space_candidate = store.current();
            apply_desktop_settings_patch(
                &mut space_candidate,
                DesktopSettingsPatch {
                    shortcut_overrides: Some(space_overrides),
                    ..DesktopSettingsPatch::default()
                },
                None,
                None,
            )
            .expect("Mod+Space must be accepted and normalized");
            assert_eq!(
                space_candidate
                    .shortcut_overrides
                    .get("search-threads")
                    .map(|b| b.key.as_str()),
                Some("Space"),
                "expected canonical Space for input '{input_key}'"
            );
        }
        for bad_space in [
            ShortcutBindingOverride {
                key: " ".to_string(),
                requires_mod: false,
                requires_alt: false,
                requires_shift: false,
            },
            ShortcutBindingOverride {
                key: "   ".to_string(),
                requires_mod: true,
                requires_alt: false,
                requires_shift: false,
            },
        ] {
            let mut bad_overrides = BTreeMap::new();
            bad_overrides.insert("search-threads".to_string(), bad_space);
            let mut bad_candidate = store.current();
            assert!(matches!(
                apply_desktop_settings_patch(
                    &mut bad_candidate,
                    DesktopSettingsPatch {
                        shortcut_overrides: Some(bad_overrides),
                        ..DesktopSettingsPatch::default()
                    },
                    None,
                    None,
                ),
                Err(SettingsPatchError::Settings(SettingsError::InvalidSettings))
            ));
        }
    }

    /// Verifies `validate_settings` and startup recovery enforce 1:1 `sec_*` ownership for
    /// `localMcp.httpAuthTokenSecretRef` and reject unauthenticated LAN HTTP exposure.
    #[test]
    fn local_mcp_settings_enforce_unique_secret_ref_ownership_and_tolerant_recovery() {
        use pamu_agent_runtime::host_contracts::{
            LocalMcpHttpBindMode, LocalMcpSettings, OutboundProxyMode, OutboundProxySettings,
        };

        use super::super::settings::{
            DesktopSettings, SETTINGS_FILE_NAME, SettingsError, SettingsStore, validate_settings,
        };

        let shared_ref = "sec_0123456789abcdef0123456789abcdef".to_string();
        let duplicate = DesktopSettings {
            outbound_proxy: OutboundProxySettings {
                mode: OutboundProxyMode::Custom,
                custom_url: Some("http://127.0.0.1:7890".to_string()),
                no_proxy: None,
                username: Some("proxy-user".to_string()),
                password_secret_ref: Some(shared_ref.clone()),
                custom_ca_cert_path: None,
            },
            local_mcp: LocalMcpSettings {
                enabled: true,
                http_enabled: true,
                http_bind_mode: LocalMcpHttpBindMode::Loopback,
                http_port: Some(38421),
                http_auth_token_secret_ref: Some(shared_ref.clone()),
                ..LocalMcpSettings::default()
            },
            ..DesktopSettings::default()
        };
        assert_eq!(
            validate_settings(&duplicate),
            Err(SettingsError::InvalidSettings)
        );

        // Startup tolerant recovery keeps outboundProxy and drops only the conflicting localMcp block.
        let dir = tempfile::tempdir().unwrap();
        let raw = serde_json::to_vec_pretty(&duplicate).unwrap();
        fs::write(dir.path().join(SETTINGS_FILE_NAME), raw).unwrap();
        let recovered = SettingsStore::load(dir.path()).unwrap();
        assert_eq!(
            recovered.current().outbound_proxy.password_secret_ref,
            Some(shared_ref)
        );
        assert_eq!(recovered.current().local_mcp, LocalMcpSettings::default());
        let notice = recovered
            .recovery_notice()
            .expect("conflicting localMcp must emit partial repair notice");
        assert!(notice.dropped_keys.iter().any(|key| key == "localMcp"));
    }

    /// Verifies `reset_credentials_vault_with_hook` clears `localMcp.httpAuthTokenSecretRef`,
    /// disables `localMcp.httpEnabled`, invokes the host teardown hook synchronously, and marks
    /// `HostConfigEffects::disconnect_local_mcp_and_oauth`.
    #[test]
    fn reset_credentials_vault_clears_local_mcp_token_disables_http_and_invokes_teardown_hook() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        use pamu_agent_runtime::host_contracts::{LocalMcpHttpBindMode, LocalMcpSettings};

        use super::super::data_reset::{VaultResetTeardownHook, reset_credentials_vault_with_hook};
        use super::super::secrets::SecretBatchPatch;
        use super::super::settings::SettingsStore;
        use super::secrets_tests::InMemoryMasterKeyProvider;

        struct CountingHook(AtomicUsize);

        impl VaultResetTeardownHook for CountingHook {
            fn on_vault_reset(&self) {
                self.0.fetch_add(1, Ordering::SeqCst);
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let settings = Arc::new(SettingsStore::load(dir.path()).unwrap());
        let secrets = Arc::new(InstanceSecretStore::with_key_provider(
            dir.path(),
            Arc::new(InMemoryMasterKeyProvider::default()),
        ));
        let mut batch = SecretBatchPatch::default();
        let token_ref = batch.stage_put("mcp-lan-bearer-secret").unwrap();
        secrets.apply_batch(batch).unwrap();

        settings
            .update(|cfg| {
                cfg.local_mcp = LocalMcpSettings {
                    enabled: true,
                    http_enabled: true,
                    http_bind_mode: LocalMcpHttpBindMode::Lan,
                    http_port: Some(41234),
                    http_auth_token_secret_ref: Some(token_ref.clone()),
                    ..LocalMcpSettings::default()
                };
            })
            .unwrap();

        let hook = CountingHook(AtomicUsize::new(0));
        let outcome = reset_credentials_vault_with_hook(&settings, &secrets, &hook).unwrap();
        assert_eq!(outcome.result.cleared_secret_refs, 1);
        assert!(outcome.result.removed_vault_file);
        assert_eq!(hook.0.load(Ordering::SeqCst), 1);
        assert!(outcome.effects.disconnect_local_mcp_and_oauth);

        let after = settings.current().local_mcp;
        assert!(after.http_auth_token_secret_ref.is_none());
        assert!(!after.http_enabled);
        assert!(after.enabled, "stdio local MCP enable flag stays intact");
    }

    #[test]
    fn oauth_collect_active_secrets_extracts_tokens_and_client_id_or_scope_edit_clears_creds() {
        use pamu_provider_api::{
            CreateExternalMcpServerInput, ExternalMcpAuthConfig, ExternalMcpAuthPatch,
            ExternalMcpRemoteTransportInput, ExternalMcpResolver, ExternalMcpTransportConfig,
            ExternalMcpTransportInput, SecretFieldPatch, UpdateExternalMcpServerInput,
        };

        use super::super::external_mcp::{
            DesktopExternalMcpResolver, create_user_external_mcp_server,
            update_user_external_mcp_server,
        };
        use super::super::secrets::SecretBatchPatch;
        use super::super::settings::SettingsStore;
        use super::secrets_tests::InMemoryMasterKeyProvider;

        let dir = tempfile::tempdir().unwrap();
        let settings = Arc::new(SettingsStore::load(dir.path()).unwrap());
        let secrets = Arc::new(InstanceSecretStore::with_key_provider(
            dir.path(),
            Arc::new(InMemoryMasterKeyProvider::default()),
        ));
        let (created, _) = create_user_external_mcp_server(
            &settings,
            &secrets,
            CreateExternalMcpServerInput {
                id: Some("oauth-redaction".into()),
                name: "OAuth Redaction".into(),
                enabled: true,
                transport: ExternalMcpTransportInput::StreamableHttp(
                    ExternalMcpRemoteTransportInput {
                        url: "https://mcp.example.com/mcp".into(),
                        headers: Vec::new(),
                        auth: ExternalMcpAuthPatch::OAuth {
                            client_id: Some("cid-a".into()),
                            client_secret: SecretFieldPatch::Keep,
                            scopes: vec!["read".into()],
                        },
                    },
                ),
            },
        )
        .unwrap();

        let mut batch = SecretBatchPatch::default();
        let cred_ref = batch
            .stage_put(
                r#"{"client_id":"cid-a","token_response":{"access_token":"tok_live_access_999","refresh_token":"tok_live_refresh_888"}}"#,
            )
            .unwrap();
        secrets.apply_batch(batch).unwrap();
        settings
            .update(|cfg| {
                if let Some(srv) = cfg.external_mcp_servers.get_mut(&created.id)
                    && let ExternalMcpTransportConfig::StreamableHttp(remote) = &mut srv.transport
                    && let ExternalMcpAuthConfig::OAuth {
                        credentials_secret_ref,
                        ..
                    } = &mut remote.auth
                {
                    *credentials_secret_ref = Some(cred_ref.clone());
                }
            })
            .unwrap();

        let resolver = DesktopExternalMcpResolver::new(Arc::clone(&settings), Arc::clone(&secrets));
        let active = resolver.collect_active_secret_values().unwrap();
        assert!(active.iter().any(|v| v == "tok_live_access_999"));
        assert!(active.iter().any(|v| v == "tok_live_refresh_888"));

        // Unreadable vault must propagate error instead of swallowing to an empty list, and
        // scrubbing must fail closed rather than returning unredacted text.
        let missing_keyring = InMemoryMasterKeyProvider::new_arc();
        let unreadable_secrets = Arc::new(InstanceSecretStore::with_key_provider(
            dir.path(),
            missing_keyring,
        ));
        let unreadable_resolver =
            DesktopExternalMcpResolver::new(Arc::clone(&settings), unreadable_secrets);
        assert!(
            unreadable_resolver.collect_active_secret_values().is_err(),
            "vault read failure must propagate from collect_active_secret_values"
        );
        let fail_closed_scrubbed =
            pamu_agent_runtime::extensions::scrub_text_with_external_mcp_resolver(
                "leaked tok_live_access_999",
                &unreadable_resolver,
            );
        assert_eq!(fail_closed_scrubbed, "[REDACTED]");
        assert!(!fail_closed_scrubbed.contains("tok_live_access_999"));

        // Changing `scopes` on the same URL must clear and obsolete `credentials_secret_ref`.
        let (updated, _) = update_user_external_mcp_server(
            &settings,
            &secrets,
            UpdateExternalMcpServerInput {
                id: created.id.clone(),
                name: None,
                enabled: None,
                transport: Some(ExternalMcpTransportInput::StreamableHttp(
                    ExternalMcpRemoteTransportInput {
                        url: "https://mcp.example.com/mcp".into(),
                        headers: Vec::new(),
                        auth: ExternalMcpAuthPatch::OAuth {
                            client_id: Some("cid-a".into()),
                            client_secret: SecretFieldPatch::Keep,
                            scopes: vec!["read".into(), "write".into()],
                        },
                    },
                )),
            },
            |_| {},
        )
        .unwrap();
        let ExternalMcpTransportConfig::StreamableHttp(remote) = updated.transport else {
            panic!("expected streamable http");
        };
        assert!(matches!(
            remote.auth,
            ExternalMcpAuthConfig::OAuth {
                credentials_secret_ref: None,
                ..
            }
        ));
    }

    /// Verifies typography patches normalize/clear custom fonts, reject malicious inputs, and
    /// tolerant startup recovery clamps `terminalFontSize` and drops invalid font names.
    #[test]
    fn typography_patch_and_tolerant_recovery_enforce_strict_validation() {
        use super::super::{
            settings::{
                DesktopSettings, MAX_TERMINAL_FONT_SIZE, PendingSettings, SETTINGS_FILE_NAME,
                SettingsError, SettingsRecoveryKind, SettingsStore,
            },
            settings_patch::{SettingsPatchError, apply_desktop_settings_patch},
        };
        use pamu_agent_runtime::host_contracts::DesktopSettingsPatch;

        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();

        // Patch normalizes valid custom font families and persists independent terminal size & word wrap.
        let updated = store
            .update(|settings| {
                apply_desktop_settings_patch(
                    settings,
                    DesktopSettingsPatch {
                        ui_font_family: Some(Some("  Inter ,  微软雅黑  ".to_string())),
                        code_font_family: Some(Some("  Fira Code  ".to_string())),
                        code_word_wrap: Some(true),
                        terminal_font_size: Some(17),
                        terminal_font_family: Some(Some("  MesloLGS NF  ".to_string())),
                        ..DesktopSettingsPatch::default()
                    },
                    None,
                    None,
                )
                .unwrap();
            })
            .unwrap();
        assert_eq!(updated.ui_font_family.as_deref(), Some("Inter, 微软雅黑"));
        assert_eq!(updated.code_font_family.as_deref(), Some("Fira Code"));
        assert!(updated.code_word_wrap);
        assert_eq!(updated.terminal_font_size, 17);
        assert_eq!(updated.terminal_font_family.as_deref(), Some("MesloLGS NF"));

        // Blank string or explicit null resets custom font back to default (`None`).
        let cleared = store
            .update(|settings| {
                apply_desktop_settings_patch(
                    settings,
                    DesktopSettingsPatch {
                        ui_font_family: Some(Some("   ".to_string())),
                        terminal_font_family: Some(None),
                        ..DesktopSettingsPatch::default()
                    },
                    None,
                    None,
                )
                .unwrap();
            })
            .unwrap();
        assert_eq!(cleared.ui_font_family, None);
        assert_eq!(cleared.terminal_font_family, None);
        assert_eq!(cleared.code_font_family.as_deref(), Some("Fira Code"));

        // Malicious characters fail patch validation immediately.
        let mut candidate = cleared.clone();
        let patch_err = apply_desktop_settings_patch(
            &mut candidate,
            DesktopSettingsPatch {
                code_font_family: Some(Some("Fira'; alert(1)".to_string())),
                ..DesktopSettingsPatch::default()
            },
            None,
            None,
        )
        .unwrap_err();
        assert!(matches!(
            patch_err,
            SettingsPatchError::Settings(SettingsError::InvalidSettings)
        ));

        // Startup tolerant recovery clamps out-of-range `terminalFontSize` and drops hostile font names.
        let path = dir.path().join(SETTINGS_FILE_NAME);
        let mut raw = serde_json::to_value(DesktopSettings::default()).unwrap();
        raw["terminalFontSize"] = serde_json::json!(99);
        raw["uiFontFamily"] = serde_json::json!("Inter</script>");
        raw["codeFontFamily"] = serde_json::json!("Fira Code");
        raw["terminalFontFamily"] = serde_json::json!("MesloLGS NF; color: red");
        raw["codeWordWrap"] = serde_json::json!(true);
        fs::write(&path, serde_json::to_vec_pretty(&raw).unwrap()).unwrap();

        let pending = PendingSettings::inspect(dir.path()).unwrap();
        let (recovered_store, commit) = pending.into_uncommitted_store();
        commit.commit().unwrap();
        let recovered = recovered_store.current();
        assert_eq!(recovered.terminal_font_size, MAX_TERMINAL_FONT_SIZE);
        assert_eq!(recovered.ui_font_family, None);
        assert_eq!(recovered.code_font_family.as_deref(), Some("Fira Code"));
        assert_eq!(recovered.terminal_font_family, None);
        assert!(recovered.code_word_wrap);
        let notice = recovered_store.recovery_notice().unwrap();
        assert_eq!(notice.kind, SettingsRecoveryKind::RepairedPartial);
        assert!(
            notice
                .dropped_keys
                .contains(&"terminalFontSize".to_string())
        );
        assert!(notice.dropped_keys.contains(&"uiFontFamily".to_string()));
        assert!(
            notice
                .dropped_keys
                .contains(&"terminalFontFamily".to_string())
        );
    }

    /// Verifies `SecretStoreError::KeyringUnavailable` maps to dedicated `CommandFailureCode::KeyringUnavailable`,
    /// cold-start keyring blocking never freezes `reset_vault()`, stale keyring responses never
    /// resurrect evicted keys, and `on_healthy` fires automatically once a subsequent vault op succeeds.
    #[test]
    fn cold_start_keyring_isolation_and_vault_healthy_auto_clear() {
        use std::sync::{
            Arc, Condvar, Mutex,
            atomic::{AtomicBool, AtomicUsize, Ordering},
        };
        use std::time::Duration;

        use pamu_agent_runtime::CommandFailureCode;

        use super::super::secrets::{
            InstanceSecretStore, MasterKeyProvider, SecretBatchPatch, SecretStoreError,
        };

        assert_eq!(
            SecretStoreError::KeyringUnavailable.code(),
            CommandFailureCode::KeyringUnavailable
        );

        struct BlockingColdStartKeyring {
            inner: Arc<InMemoryMasterKeyProvider>,
            entered_load: Arc<(Mutex<bool>, Condvar)>,
            release_load: Arc<(Mutex<bool>, Condvar)>,
            block_next_load: AtomicBool,
        }

        impl MasterKeyProvider for BlockingColdStartKeyring {
            fn load_key(&self) -> Result<Option<[u8; 32]>, SecretStoreError> {
                if self.block_next_load.swap(false, Ordering::AcqRel) {
                    {
                        let (lock, cv) = &*self.entered_load;
                        *lock.lock().unwrap() = true;
                        cv.notify_all();
                    }
                    let (lock, cv) = &*self.release_load;
                    let mut released = lock.lock().unwrap();
                    while !*released {
                        released = cv.wait(released).unwrap();
                    }
                }
                self.inner.load_key()
            }

            fn store_key(&self, key: &[u8; 32]) -> Result<(), SecretStoreError> {
                self.inner.store_key(key)
            }

            fn delete_key(&self) -> Result<(), SecretStoreError> {
                self.inner.delete_key()
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let inner = InMemoryMasterKeyProvider::new_arc();
        let seeder = InstanceSecretStore::with_key_provider(dir.path(), inner.clone());
        let secret_ref = seeder.put_new("seeded-secret-value").unwrap();

        let entered = Arc::new((Mutex::new(false), Condvar::new()));
        let release = Arc::new((Mutex::new(false), Condvar::new()));
        let provider = Arc::new(BlockingColdStartKeyring {
            inner: inner.clone(),
            entered_load: Arc::clone(&entered),
            release_load: Arc::clone(&release),
            block_next_load: AtomicBool::new(true),
        });
        let store = Arc::new(InstanceSecretStore::with_key_provider(dir.path(), provider));
        let healthy_calls = Arc::new(AtomicUsize::new(0));
        let healthy_counter = Arc::clone(&healthy_calls);
        store.attach_on_healthy_hook(Arc::new(move || {
            healthy_counter.fetch_add(1, Ordering::AcqRel);
        }));

        // Start a cold-start read that parks inside `key_provider.load_key()`.
        let reader_store = Arc::clone(&store);
        let reader_ref = secret_ref.clone();
        let reader = std::thread::spawn(move || reader_store.get_many(&[reader_ref]));

        {
            let (lock, cv) = &*entered;
            let mut guard = lock.lock().unwrap();
            while !*guard {
                let (next, timeout) = cv.wait_timeout(guard, Duration::from_secs(5)).unwrap();
                assert!(!timeout.timed_out(), "reader never entered load_key");
                guard = next;
            }
        }

        // `reset_vault()` must complete immediately without waiting on the blocked `load_key()` thread.
        assert!(store.reset_vault().unwrap());
        assert_eq!(healthy_calls.load(Ordering::Acquire), 1);

        // Unblock the stalled cold-start read; because `reset_vault` bumped the cache generation
        // and cleared the key, it must not resurrect the stale key into `key_cache`.
        {
            let (lock, cv) = &*release;
            *lock.lock().unwrap() = true;
            cv.notify_all();
        }
        assert_eq!(
            reader.join().unwrap(),
            Err(SecretStoreError::MissingMasterKey)
        );

        // Subsequent successful write fires `on_healthy` again, proving auto-clear semantics.
        let mut batch = SecretBatchPatch::default();
        let next_ref = batch.stage_put("recovered-secret").unwrap();
        store.apply_batch(batch).unwrap();
        assert!(healthy_calls.load(Ordering::Acquire) >= 2);
        let fetched = store.get_many(std::slice::from_ref(&next_ref)).unwrap();
        assert_eq!(
            fetched.get(&next_ref).map(|v| v.as_str()),
            Some("recovered-secret")
        );
    }

    /// Verifies `run_serialized_host_mutation` serializes concurrent async mutations via
    /// `async_mutation_lock` so two overlapping writes never run concurrently inside the blocking pool.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn serialized_host_mutation_prevents_overlapping_blocking_writes() {
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };
        use std::time::Duration;

        use pamu_agent_runtime::{CommandFailureCode, diagnostics::stage};

        use super::super::settings::SettingsStore;
        use super::super::transaction::run_serialized_host_mutation;

        let dir = tempfile::tempdir().unwrap();
        let settings = Arc::new(SettingsStore::load(dir.path()).unwrap());
        let in_flight = Arc::new(AtomicUsize::new(0));
        let max_in_flight = Arc::new(AtomicUsize::new(0));

        let mut handles = Vec::new();
        for _ in 0..6 {
            let store = Arc::clone(&settings);
            let active = Arc::clone(&in_flight);
            let peak = Arc::clone(&max_in_flight);
            handles.push(tokio::spawn(async move {
                run_serialized_host_mutation(
                    &store,
                    CommandFailureCode::SettingsIoError,
                    stage::STORAGE,
                    "test serialized mutation",
                    move || {
                        let current = active.fetch_add(1, Ordering::AcqRel) + 1;
                        peak.fetch_max(current, Ordering::AcqRel);
                        std::thread::sleep(Duration::from_millis(15));
                        active.fetch_sub(1, Ordering::AcqRel);
                        Ok(())
                    },
                )
                .await
                .unwrap();
            }));
        }
        for handle in handles {
            handle.await.unwrap();
        }
        assert_eq!(
            max_in_flight.load(Ordering::Acquire),
            1,
            "async_mutation_lock must strictly serialize blocking host mutations"
        );
    }
}

mod settings_transfer_tests {
    use std::fs;

    use pamu_agent_runtime::{
        SettingsImportMode,
        host_contracts::{
            CURRENT_SETTINGS_VERSION, ComposerSendKey, LanguagePreference, OutboundProxyMode,
            OutboundProxySettings, ShortcutBindingOverride, ThemePreference, WindowState,
        },
    };
    use pamu_provider_api::{
        ExternalMcpAuthConfig, ExternalMcpHeaderEntry, ExternalMcpRemoteTransportConfig,
        ExternalMcpServerConfig, ExternalMcpTransportConfig, ProviderConfig, ProviderEnvVarEntry,
        ProviderInstanceConfig, ProviderKind,
    };
    use serde_json::{Value, json};

    use super::super::{
        secrets::InstanceSecretStore,
        settings::{
            BACKUP_PREFIX, MAX_SETTINGS_BYTES, SETTINGS_FILE_NAME, SettingsError, SettingsStore,
        },
        settings_transfer::{
            commit_settings_import, export_settings_to_path, preview_settings_import,
        },
    };
    use super::InMemoryMasterKeyProvider;

    /// Builds a valid opaque `sec_*` reference string for unit tests.
    fn make_secret_ref(tag: &str) -> String {
        format!("sec_{tag:0<32}")
    }

    /// Lists all `settings.json.backup-*` files inside `dir`.
    fn list_backup_files(dir: &std::path::Path) -> Vec<String> {
        fs::read_dir(dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with(BACKUP_PREFIX))
            .collect()
    }

    #[test]
    fn ensure_persisted_file_writes_default_settings_on_fresh_install() {
        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();
        let expected_path = dir.path().join(SETTINGS_FILE_NAME);
        assert!(!expected_path.exists());

        let ensured = store.ensure_persisted_file().unwrap();
        assert_eq!(ensured, expected_path);
        assert!(expected_path.exists());

        let parsed: Value =
            serde_json::from_str(&fs::read_to_string(&expected_path).unwrap()).unwrap();
        assert_eq!(parsed["version"], json!(CURRENT_SETTINGS_VERSION));
    }

    #[test]
    fn export_redacts_all_secret_refs_and_omits_machine_local_fields() {
        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();
        let old_worktrees = dir
            .path()
            .join("old-worktrees")
            .to_string_lossy()
            .into_owned();
        store
            .update(|cfg| {
                cfg.theme = ThemePreference::Dark;
                cfg.window = Some(WindowState {
                    width: 1400,
                    height: 900,
                    x: 100,
                    y: 50,
                    maximized: false,
                });
                cfg.previous_worktrees_directories = vec![old_worktrees.clone()];
                cfg.outbound_proxy = OutboundProxySettings {
                    mode: OutboundProxyMode::Custom,
                    custom_url: Some("http://proxy.local:8080".to_string()),
                    no_proxy: None,
                    username: Some("alice".to_string()),
                    password_secret_ref: Some(make_secret_ref("proxy1")),
                    custom_ca_cert_path: None,
                };
                cfg.local_mcp.http_enabled = true;
                cfg.local_mcp.http_auth_token_secret_ref = Some(make_secret_ref("localmcp1"));
                let mut antigravity = ProviderInstanceConfig {
                    id: "ag-custom".to_string(),
                    provider_kind: ProviderKind::Antigravity,
                    display_name: "Custom AG".to_string(),
                    accent_color: None,
                    enabled: true,
                    builtin_default: false,
                    environment: vec![ProviderEnvVarEntry {
                        name: "MY_SECRET_ENV".to_string(),
                        sensitive: true,
                        value: None,
                        secret_ref: Some(make_secret_ref("env1")),
                    }],
                    config: ProviderKind::Antigravity.default_config(),
                    hidden_models: Vec::new(),
                    favorite_models: Vec::new(),
                    last_permission_mode: None,
                    last_model_id: None,
                    last_reasoning_effort: None,
                    cost_multiplier_bps: None,
                };
                if let ProviderConfig::Antigravity(ref mut inner) = antigravity.config {
                    inner.api_key_secret_ref = Some(make_secret_ref("agkey1"));
                }
                cfg.provider_instances
                    .insert(antigravity.id.clone(), antigravity);
                cfg.external_mcp_servers.insert(
                    "srv-remote".to_string(),
                    ExternalMcpServerConfig {
                        id: "srv-remote".to_string(),
                        name: "Remote".to_string(),
                        enabled: true,
                        transport: ExternalMcpTransportConfig::StreamableHttp(
                            ExternalMcpRemoteTransportConfig {
                                url: "https://mcp.example.com".to_string(),
                                headers: vec![ExternalMcpHeaderEntry {
                                    name: "X-Api-Key".to_string(),
                                    sensitive: true,
                                    value: None,
                                    secret_ref: Some(make_secret_ref("hdr1")),
                                }],
                                auth: ExternalMcpAuthConfig::Bearer {
                                    token_secret_ref: Some(make_secret_ref("bearer1")),
                                },
                            },
                        ),
                    },
                );
            })
            .unwrap();

        let export_path = dir.path().join("exported-settings.json");
        let result = export_settings_to_path(&store, &export_path).unwrap();
        assert!(result.saved);
        assert_eq!(result.redacted_secret_refs, 6);
        assert!(result.bytes_written > 0);

        let raw = fs::read_to_string(&export_path).unwrap();
        assert!(
            !raw.contains("sec_"),
            "export must never contain sec_* refs"
        );
        let json_val: Value = serde_json::from_str(&raw).unwrap();
        let obj = json_val.as_object().unwrap();
        assert!(!obj.contains_key("window"));
        assert!(!obj.contains_key("previousWorktreesDirectories"));
        assert_eq!(obj["theme"], json!("dark"));
    }

    #[test]
    fn import_rejects_corrupt_json_oversized_and_higher_version_fail_closed() {
        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();
        let secrets = InstanceSecretStore::with_key_provider(
            dir.path(),
            InMemoryMasterKeyProvider::new_arc(),
        );
        store
            .update(|cfg| {
                cfg.theme = ThemePreference::Light;
            })
            .unwrap();
        let original_bytes = fs::read(dir.path().join(SETTINGS_FILE_NAME)).unwrap();

        let corrupt_path = dir.path().join("corrupt.json");
        fs::write(&corrupt_path, "{ not valid json").unwrap();
        assert_eq!(
            preview_settings_import(&store, &corrupt_path, SettingsImportMode::Merge),
            Err(SettingsError::InvalidSettings)
        );
        assert_eq!(
            commit_settings_import(&store, &secrets, &corrupt_path, SettingsImportMode::Merge)
                .err(),
            Some(SettingsError::InvalidSettings)
        );

        let future_path = dir.path().join("future.json");
        fs::write(
            &future_path,
            serde_json::to_vec(&json!({
                "version": CURRENT_SETTINGS_VERSION + 1,
                "theme": "dark"
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            preview_settings_import(&store, &future_path, SettingsImportMode::Replace),
            Err(SettingsError::UnsupportedVersion)
        );
        assert_eq!(
            commit_settings_import(&store, &secrets, &future_path, SettingsImportMode::Replace)
                .err(),
            Some(SettingsError::UnsupportedVersion)
        );

        let oversized_path = dir.path().join("oversized.json");
        fs::write(
            &oversized_path,
            vec![b' '; (MAX_SETTINGS_BYTES + 16) as usize],
        )
        .unwrap();
        assert_eq!(
            preview_settings_import(&store, &oversized_path, SettingsImportMode::Merge),
            Err(SettingsError::InvalidSettings)
        );

        // Fail-closed: settings.json untouched and zero backup files created.
        assert_eq!(
            fs::read(dir.path().join(SETTINGS_FILE_NAME)).unwrap(),
            original_bytes
        );
        assert!(list_backup_files(dir.path()).is_empty());
    }

    #[test]
    fn merge_vs_replace_preview_and_commit_preserve_local_secrets_and_write_backup() {
        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();
        let secrets = InstanceSecretStore::with_key_provider(
            dir.path(),
            InMemoryMasterKeyProvider::new_arc(),
        );

        let local_ag_ref = make_secret_ref("localag");
        let local_mcp_ref = make_secret_ref("localmcp");
        store
            .update(|cfg| {
                cfg.theme = ThemePreference::Light;
                cfg.language = LanguagePreference::ZhCn;
                cfg.composer_send_key = ComposerSendKey::Enter;
                let mut local_ag = ProviderInstanceConfig {
                    id: "ag-shared".to_string(),
                    provider_kind: ProviderKind::Antigravity,
                    display_name: "Local AG".to_string(),
                    accent_color: None,
                    enabled: true,
                    builtin_default: false,
                    environment: Vec::new(),
                    config: ProviderKind::Antigravity.default_config(),
                    hidden_models: Vec::new(),
                    favorite_models: Vec::new(),
                    last_permission_mode: None,
                    last_model_id: None,
                    last_reasoning_effort: None,
                    cost_multiplier_bps: None,
                };
                if let ProviderConfig::Antigravity(ref mut inner) = local_ag.config {
                    inner.api_key_secret_ref = Some(local_ag_ref.clone());
                }
                cfg.provider_instances.insert(local_ag.id.clone(), local_ag);
                cfg.external_mcp_servers.insert(
                    "mcp-shared".to_string(),
                    ExternalMcpServerConfig {
                        id: "mcp-shared".to_string(),
                        name: "Local MCP".to_string(),
                        enabled: true,
                        transport: ExternalMcpTransportConfig::StreamableHttp(
                            ExternalMcpRemoteTransportConfig {
                                url: "https://mcp.example.com".to_string(),
                                headers: Vec::new(),
                                auth: ExternalMcpAuthConfig::Bearer {
                                    token_secret_ref: Some(local_mcp_ref.clone()),
                                },
                            },
                        ),
                    },
                );
                cfg.shortcut_overrides.insert(
                    "toggle-terminal".to_string(),
                    ShortcutBindingOverride {
                        key: "F12".to_string(),
                        requires_mod: false,
                        requires_alt: false,
                        requires_shift: false,
                    },
                );
            })
            .unwrap();

        let foreign_ag_ref = make_secret_ref("foreignag");
        let foreign_mcp_ref = make_secret_ref("foreignmcp");
        let import_path = dir.path().join("incoming.json");
        fs::write(
            &import_path,
            serde_json::to_vec_pretty(&json!({
                "version": CURRENT_SETTINGS_VERSION,
                "theme": "dark",
                "composerSendKey": "mod_enter",
                "uiZoomPercent": 999,
                "providerInstances": {
                    "ag-shared": {
                        "id": "ag-shared",
                        "providerKind": "antigravity",
                        "displayName": "Imported AG",
                        "enabled": true,
                        "builtinDefault": false,
                        "environment": [],
                        "config": {
                            "providerKind": "antigravity",
                            "apiKeySecretRef": foreign_ag_ref
                        }
                    }
                },
                "externalMcpServers": {
                    "mcp-shared": {
                        "id": "mcp-shared",
                        "name": "Imported MCP",
                        "enabled": true,
                        "transport": {
                            "type": "streamable_http",
                            "url": "https://mcp.example.com",
                            "headers": [],
                            "auth": {
                                "kind": "bearer",
                                "tokenSecretRef": foreign_mcp_ref
                            }
                        }
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        // Preview in Merge mode: preserves local sec_* refs, strips foreign sec_* refs, reports clamped key.
        let merge_preview =
            preview_settings_import(&store, &import_path, SettingsImportMode::Merge).unwrap();
        assert_eq!(merge_preview.mode, SettingsImportMode::Merge);
        assert_eq!(merge_preview.stripped_secret_refs, 2);
        assert_eq!(merge_preview.preserved_local_secret_refs, 2);
        assert_eq!(merge_preview.changed_provider_count, 1);
        assert_eq!(merge_preview.changed_external_mcp_count, 1);
        assert_eq!(merge_preview.changed_shortcut_count, 0);
        assert!(
            merge_preview
                .skipped_keys
                .contains(&"uiZoomPercent".to_string())
        );
        assert!(list_backup_files(dir.path()).is_empty());

        // Preview in Replace mode: drops local-only shortcut override and does not carry over local sec_* refs.
        let replace_preview =
            preview_settings_import(&store, &import_path, SettingsImportMode::Replace).unwrap();
        assert_eq!(replace_preview.preserved_local_secret_refs, 0);
        assert_eq!(replace_preview.changed_shortcut_count, 1);

        // Commit Merge mode: creates pre-import backup, preserves local sec_* refs, updates theme/displayName.
        let merge_outcome =
            commit_settings_import(&store, &secrets, &import_path, SettingsImportMode::Merge)
                .unwrap();
        assert!(merge_outcome.result.imported);
        let backup_name = merge_outcome.result.backup_file.clone().unwrap();
        assert!(backup_name.starts_with(BACKUP_PREFIX));
        assert!(dir.path().join(&backup_name).exists());
        assert_eq!(merge_outcome.updated.theme, ThemePreference::Dark);
        assert_eq!(merge_outcome.updated.language, LanguagePreference::ZhCn);
        assert_eq!(
            merge_outcome.updated.composer_send_key,
            ComposerSendKey::ModEnter
        );
        let merged_ag = &merge_outcome.updated.provider_instances["ag-shared"];
        assert_eq!(merged_ag.display_name, "Imported AG");
        assert_eq!(merged_ag.owned_secret_refs(), vec![local_ag_ref]);
        let merged_mcp = &merge_outcome.updated.external_mcp_servers["mcp-shared"];
        assert_eq!(merged_mcp.name, "Imported MCP");
        assert_eq!(merged_mcp.owned_secret_refs(), vec![local_mcp_ref]);
        assert!(
            merge_outcome
                .effects
                .changed_external_mcp_ids
                .contains(&"mcp-shared".to_string())
        );

        // Commit Replace mode: replaces settings cleanly with zero foreign or local sec_* refs.
        let replace_outcome =
            commit_settings_import(&store, &secrets, &import_path, SettingsImportMode::Replace)
                .unwrap();
        assert!(replace_outcome.result.imported);
        assert!(replace_outcome.updated.shortcut_overrides.is_empty());
        assert!(
            replace_outcome.updated.provider_instances["ag-shared"]
                .owned_secret_refs()
                .is_empty()
        );
        assert!(
            replace_outcome.updated.external_mcp_servers["mcp-shared"]
                .owned_secret_refs()
                .is_empty()
        );
        assert_eq!(list_backup_files(dir.path()).len(), 2);
    }
}
