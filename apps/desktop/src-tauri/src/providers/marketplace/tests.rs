//! Unit tests for marketplace primary CLI discovery, official-channel command guidance,
//! and conservative semver comparison (ADR 0001).

#![expect(
    clippy::too_many_lines,
    reason = "test suites and Tauri IPC builder assemble long declarative fixtures or registrations"
)]

use std::{collections::BTreeMap, env, fs};

use pamu_agent_runtime::host_contracts::{
    AcpRegistryBinaryDist, AcpRegistryDistribution, AcpRegistryEntry, AcpRegistryPackageDist,
    BuiltinProvider, CliGuidanceAction, CliGuidanceChannelKind, CliGuidanceTemplateKind,
    MARKETPLACE_LOCAL_PROBE_TIMEOUT_MS, MarketplaceVersionState,
};
use pamu_provider_api::AcpDistributionKind;
use tempfile::tempdir;

use super::{
    discovery::{DiscoveryTarget, discover_primary_binary_in},
    guidance::{
        TargetPlatform, build_builtin_guidance, build_registry_guidance, registry_has_cli_command,
    },
    service::builtin_discovery_target,
    terminal_auth::validate_terminal_auth_argv,
    version::{
        CachedAgentProbe, LocalVersionProbe, MARKETPLACE_BROKEN_PROBE_CACHE_TTL_MS,
        MarketplaceProbeCoordinator, evaluate_version_state, extract_version_token,
        parse_comparable_semver, probe_local_cli_version, probe_local_cli_version_within,
    },
};

fn test_binary_filename(stem: &str) -> String {
    #[cfg(windows)]
    {
        format!("{stem}.exe")
    }
    #[cfg(not(windows))]
    {
        stem.to_string()
    }
}

fn create_executable(path: &std::path::Path) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, b"#!/bin/sh\necho 1.0.0\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = fs::metadata(path).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(path, perms).unwrap();
    }
}

fn sample_registry_entry(
    id: &str,
    preferred: Option<AcpDistributionKind>,
    distribution: AcpRegistryDistribution,
) -> AcpRegistryEntry {
    AcpRegistryEntry {
        id: id.into(),
        name: "Sample Agent".into(),
        version: "1.2.3".into(),
        description: "Test ACP agent".into(),
        authors: vec!["Test Author".into()],
        license: Some("MIT".into()),
        website: Some("https://example.com/agent".into()),
        repository: Some("https://github.com/example/agent".into()),
        icon: None,
        distribution,
        preferred_distribution: preferred,
    }
}

/// Verifies PATH-first discovery skips Windows `Microsoft\WindowsApps` aliases and resolves the real binary.
#[test]
fn discovery_skips_windows_apps_alias_and_prefers_real_path_entry() {
    let tmp = tempdir().unwrap();
    let alias_dir = tmp
        .path()
        .join("AppData")
        .join("Local")
        .join("Microsoft")
        .join("WindowsApps");
    let real_dir = tmp.path().join("bin");
    let claude_bin = test_binary_filename("claude");
    create_executable(&alias_dir.join(&claude_bin));
    create_executable(&real_dir.join(&claude_bin));

    let path_env = env::join_paths([&alias_dir, &real_dir]).unwrap();
    let target = DiscoveryTarget {
        builtin: Some(BuiltinProvider::Claude),
        binary_names: vec!["claude".into()],
    };
    let found = discover_primary_binary_in(&target, None, Some(path_env.as_os_str()), &[]);
    let bin = found.binary_path.expect("must find real binary");
    assert!(
        bin.to_ascii_lowercase().contains("bin"),
        "must skip WindowsApps alias, got {bin}"
    );
    assert!(found.resolved_path.is_some());
}

/// Verifies explicit configured binary path overrides PATH discovery.
#[test]
fn discovery_prefers_explicit_configured_binary_over_path() {
    let tmp = tempdir().unwrap();
    let opencode_bin = test_binary_filename("opencode");
    let explicit = tmp.path().join("custom").join(&opencode_bin);
    let path_dir = tmp.path().join("path-bin");
    create_executable(&explicit);
    create_executable(&path_dir.join(&opencode_bin));

    let path_env = env::join_paths([&path_dir]).unwrap();
    let target = DiscoveryTarget {
        builtin: Some(BuiltinProvider::OpenCode),
        binary_names: vec!["opencode".into()],
    };
    let found =
        discover_primary_binary_in(&target, Some(&explicit), Some(path_env.as_os_str()), &[]);
    assert_eq!(
        found.binary_path.as_deref(),
        Some(explicit.to_string_lossy().as_ref())
    );
}

/// Verifies all 5 built-in providers produce official-channel install & upgrade commands across OSes.
#[test]
fn builtin_guidance_returns_official_commands_for_all_five_drivers() {
    for driver in [
        BuiltinProvider::Claude,
        BuiltinProvider::Codex,
        BuiltinProvider::Antigravity,
        BuiltinProvider::OpenCode,
        BuiltinProvider::Pi,
    ] {
        for platform in [
            TargetPlatform::Windows,
            TargetPlatform::MacOs,
            TargetPlatform::Linux,
        ] {
            let install = build_builtin_guidance(driver, CliGuidanceAction::Install, platform);
            assert!(
                install.command.as_deref().is_some_and(|c| !c.is_empty()),
                "{driver:?} install command missing on {platform:?}"
            );
            assert!(install.docs_url.is_some());

            let upgrade = build_builtin_guidance(driver, CliGuidanceAction::Upgrade, platform);
            assert!(
                upgrade.command.as_deref().is_some_and(|c| !c.is_empty()),
                "{driver:?} upgrade command missing on {platform:?}"
            );
        }
        let (desc, _) = super::guidance::builtin_marketplace_metadata(driver);
        assert!(
            !desc
                .chars()
                .any(|ch| ('\u{4e00}'..='\u{9fff}').contains(&ch)),
            "builtin marketplace description must not hardcode CJK prose: {desc}"
        );
    }

    let opencode_upgrade = build_builtin_guidance(
        BuiltinProvider::OpenCode,
        CliGuidanceAction::Upgrade,
        TargetPlatform::Linux,
    );
    assert_eq!(
        opencode_upgrade.channel_kind,
        CliGuidanceChannelKind::OpenCodeCli
    );
    assert_eq!(
        opencode_upgrade.template_kind,
        CliGuidanceTemplateKind::OpenCodeUpgrade
    );
    assert_eq!(
        opencode_upgrade.command.as_deref(),
        Some("opencode upgrade")
    );

    let agy_uninstall = build_builtin_guidance(
        BuiltinProvider::Antigravity,
        CliGuidanceAction::Uninstall,
        TargetPlatform::Windows,
    );
    assert_eq!(
        agy_uninstall.channel_kind,
        CliGuidanceChannelKind::OfficialDocs
    );
    assert_eq!(
        agy_uninstall.template_kind,
        CliGuidanceTemplateKind::AntigravityUninstall
    );
    assert!(agy_uninstall.command.is_none());
    assert!(agy_uninstall.docs_url.is_some());
}

/// Verifies official ACP Registry npx/uvx entries emit copyable CLI commands while binary entries point to website.
#[test]
fn registry_guidance_handles_npx_uvx_and_website_only_binary() {
    let npx_entry = sample_registry_entry(
        "goose",
        Some(AcpDistributionKind::Npx),
        AcpRegistryDistribution {
            npx: Some(AcpRegistryPackageDist {
                package: "@block/goose-acp".into(),
                version: None,
                args: Vec::new(),
                env: BTreeMap::new(),
            }),
            ..AcpRegistryDistribution::default()
        },
    );
    assert!(registry_has_cli_command(&npx_entry));
    let npx_install = build_registry_guidance(&npx_entry, CliGuidanceAction::Install);
    assert_eq!(npx_install.channel_kind, CliGuidanceChannelKind::NpmNpx);
    assert_eq!(
        npx_install.template_kind,
        CliGuidanceTemplateKind::RegistryNpxInstall
    );
    assert_eq!(npx_install.prerequisite_tool.as_deref(), Some("npm"));
    assert_eq!(
        npx_install.command.as_deref(),
        Some("npm install -g @block/goose-acp")
    );

    let uvx_entry = sample_registry_entry(
        "aider-acp",
        Some(AcpDistributionKind::Uvx),
        AcpRegistryDistribution {
            uvx: Some(AcpRegistryPackageDist {
                package: "aider-acp".into(),
                version: None,
                args: Vec::new(),
                env: BTreeMap::new(),
            }),
            ..AcpRegistryDistribution::default()
        },
    );
    assert!(registry_has_cli_command(&uvx_entry));
    let uvx_upgrade = build_registry_guidance(&uvx_entry, CliGuidanceAction::Upgrade);
    assert_eq!(uvx_upgrade.channel_kind, CliGuidanceChannelKind::UvTool);
    assert_eq!(
        uvx_upgrade.template_kind,
        CliGuidanceTemplateKind::RegistryUvxUpgrade
    );
    assert_eq!(uvx_upgrade.prerequisite_tool.as_deref(), Some("uv"));
    assert_eq!(
        uvx_upgrade.command.as_deref(),
        Some("uv tool upgrade aider-acp")
    );

    let binary_entry = sample_registry_entry(
        "custom-bin",
        Some(AcpDistributionKind::Binary),
        AcpRegistryDistribution {
            binary: Some(AcpRegistryBinaryDist {
                cmd: "custom-bin".into(),
                args: Vec::new(),
                env: BTreeMap::new(),
                platform: "windows-x86_64".into(),
            }),
            ..AcpRegistryDistribution::default()
        },
    );
    assert!(!registry_has_cli_command(&binary_entry));
    let bin_install = build_registry_guidance(&binary_entry, CliGuidanceAction::Install);
    assert_eq!(
        bin_install.channel_kind,
        CliGuidanceChannelKind::OfficialWebsite
    );
    assert_eq!(
        bin_install.template_kind,
        CliGuidanceTemplateKind::RegistryBinaryWebsite
    );
    assert!(bin_install.command.is_none());
    assert_eq!(
        bin_install.docs_url.as_deref(),
        Some("https://example.com/agent")
    );

    // Mismatched preferred distribution (`Npx` preferred while only `uvx` exists) must agree
    // between `registry_has_cli_command` and `build_registry_guidance` (both report no CLI command).
    let mismatched_npx = sample_registry_entry(
        "mismatched-npx",
        Some(AcpDistributionKind::Npx),
        AcpRegistryDistribution {
            uvx: Some(AcpRegistryPackageDist {
                package: "aider-acp".into(),
                version: None,
                args: Vec::new(),
                env: BTreeMap::new(),
            }),
            ..AcpRegistryDistribution::default()
        },
    );
    assert!(!registry_has_cli_command(&mismatched_npx));
    assert!(
        build_registry_guidance(&mismatched_npx, CliGuidanceAction::Install)
            .command
            .is_none()
    );
}

/// Verifies conservative semver comparison rejects dev/dirty versions and classifies update states honestly.
#[test]
fn version_comparison_classifies_semver_states_honestly() {
    assert!(parse_comparable_semver("1.2.3-dev.4").is_none());
    assert_eq!(
        extract_version_token("claude v2.1.15 (Claude Code)").as_deref(),
        Some("2.1.15")
    );

    let (state, local, reason) = evaluate_version_state(
        &LocalVersionProbe::FoundSemver("1.0.0".into()),
        Some("1.2.0"),
    );
    assert_eq!(state, MarketplaceVersionState::UpdateAvailable);
    assert_eq!(local.as_deref(), Some("1.0.0"));
    assert!(reason.is_none());

    let (state, _, _) = evaluate_version_state(
        &LocalVersionProbe::FoundSemver("1.2.0".into()),
        Some("1.2.0"),
    );
    assert_eq!(state, MarketplaceVersionState::UpToDate);
}

/// Verifies `MarketplaceProbeCoordinator` invalidates cache hits when `binary_path` changes
/// and enforces the 256-entry upper bound by evicting the oldest entry.
#[test]
fn probe_cache_keys_on_binary_path_and_enforces_entry_cap() {
    let coordinator = MarketplaceProbeCoordinator::with_broken_ttl(60_000, 10_000, 6);
    coordinator.insert(
        "claude".into(),
        CachedAgentProbe {
            probed_at_ms: 1_000,
            binary_path: None,
            local_probe: LocalVersionProbe::NotInstalled,
            latest_version: Some("2.1.0".into()),
        },
    );

    assert!(
        coordinator
            .get_fresh("claude", None, false, 2_000)
            .is_some()
    );
    assert!(
        coordinator
            .get_fresh("claude", Some("/usr/local/bin/claude"), false, 2_000)
            .is_none(),
        "installing binary after NotInstalled probe must immediately miss cache"
    );

    // Fill 256+ entries cleanly to verify bounded eviction evicts oldest (`agent-0`).
    for idx in 0..=260u64 {
        coordinator.insert(
            format!("agent-{idx}"),
            CachedAgentProbe {
                probed_at_ms: 10_000 + idx,
                binary_path: Some(format!("/bin/agent-{idx}")),
                local_probe: LocalVersionProbe::FoundSemver("1.0.0".into()),
                latest_version: None,
            },
        );
    }
    assert!(
        coordinator
            .get_fresh("agent-0", Some("/bin/agent-0"), false, 10_500)
            .is_none(),
        "oldest entry must be evicted once cache reaches 256-entry limit"
    );
    assert!(
        coordinator
            .get_fresh("agent-260", Some("/bin/agent-260"), false, 10_500)
            .is_some()
    );
}

/// Verifies pinned npm and PEP 508 uv package versions are stripped for Upgrade/Uninstall guidance.
#[test]
fn build_registry_guidance_strips_pinned_npm_and_uv_versions() {
    let pinned_npm = sample_registry_entry(
        "claude-acp",
        Some(AcpDistributionKind::Npx),
        AcpRegistryDistribution {
            npx: Some(AcpRegistryPackageDist {
                package: "@zed-industries/claude-code-acp@0.12.0".into(),
                version: None,
                args: Vec::new(),
                env: BTreeMap::new(),
            }),
            ..AcpRegistryDistribution::default()
        },
    );
    assert_eq!(
        build_registry_guidance(&pinned_npm, CliGuidanceAction::Install)
            .command
            .as_deref(),
        Some("npm install -g @zed-industries/claude-code-acp@0.12.0")
    );
    assert_eq!(
        build_registry_guidance(&pinned_npm, CliGuidanceAction::Upgrade)
            .command
            .as_deref(),
        Some("npm install -g @zed-industries/claude-code-acp@latest")
    );
    assert_eq!(
        build_registry_guidance(&pinned_npm, CliGuidanceAction::Uninstall)
            .command
            .as_deref(),
        Some("npm uninstall -g @zed-industries/claude-code-acp")
    );

    let pinned_uv = sample_registry_entry(
        "uv-acp",
        Some(AcpDistributionKind::Uvx),
        AcpRegistryDistribution {
            uvx: Some(AcpRegistryPackageDist {
                package: "my-mcp-agent==1.4.0".into(),
                version: None,
                args: Vec::new(),
                env: BTreeMap::new(),
            }),
            ..AcpRegistryDistribution::default()
        },
    );
    assert_eq!(
        build_registry_guidance(&pinned_uv, CliGuidanceAction::Install)
            .command
            .as_deref(),
        Some("uv tool install my-mcp-agent==1.4.0")
    );
    assert_eq!(
        build_registry_guidance(&pinned_uv, CliGuidanceAction::Upgrade)
            .command
            .as_deref(),
        Some("uv tool upgrade my-mcp-agent")
    );
    assert_eq!(
        build_registry_guidance(&pinned_uv, CliGuidanceAction::Uninstall)
            .command
            .as_deref(),
        Some("uv tool uninstall my-mcp-agent")
    );
}

/// Writes a temporary platform wrapper script invoking `node` on `script_body`.
fn write_node_wrapper_cli(
    dir: &std::path::Path,
    stem: &str,
    script_body: &str,
) -> std::path::PathBuf {
    let node = pamu_platform::process::resolve_executable(
        "node",
        None,
        pamu_platform::process::native_entry,
    )
    .expect("node executable required for process-tree test");
    let js_path = dir.join(format!("{stem}.cjs"));
    fs::write(&js_path, script_body).unwrap();
    if cfg!(windows) {
        let cmd_path = dir.join(format!("{stem}.cmd"));
        let content = format!(
            "@echo off\r\n\"{}\" \"%~dp0{stem}.cjs\" %*\r\n",
            node.display()
        );
        fs::write(&cmd_path, content).unwrap();
        cmd_path
    } else {
        let sh_path = dir.join(format!("{stem}.sh"));
        let content = format!(
            "#!/bin/sh\nexec \"{}\" \"$(dirname \"$0\")/{stem}.cjs\" \"$@\"\n",
            node.display()
        );
        fs::write(&sh_path, content).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(&sh_path).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&sh_path, perms).unwrap();
        }
        sh_path
    }
}

/// Verifies `probe_local_cli_version` bounds >64 KiB output and reaps hanging child+grandchild trees.
#[tokio::test]
async fn probe_local_cli_version_reaps_timed_out_tree_and_bounds_output() {
    let Ok(node_path) = pamu_platform::process::resolve_executable(
        "node",
        None,
        pamu_platform::process::native_entry,
    ) else {
        return;
    };
    let dir = tempdir().unwrap();

    // 1. Bounded >64 KiB stdout + >64 KiB stderr must still parse the early semver cleanly.
    let loud_cli = write_node_wrapper_cli(
        dir.path(),
        "loud-version",
        r#"
process.stdout.write("cli v2.4.6\n");
process.stdout.write("x".repeat(96 * 1024));
process.stderr.write("y".repeat(96 * 1024));
"#,
    );
    #[cfg(windows)]
    {
        let unwrapped = pamu_platform::process::cmd_shim_entry(&loud_cli);
        assert_eq!(
            unwrapped.as_deref().and_then(|p| p.extension()),
            Some(std::ffi::OsStr::new("cjs")),
            "expected cmd_shim_entry to unwrap {} to loud-version.cjs, got {unwrapped:?}",
            loud_cli.display()
        );
    }
    let loud_started = std::time::Instant::now();
    let loud_res = probe_local_cli_version(&loud_cli, None, None, None).await;
    assert_eq!(
        loud_res,
        LocalVersionProbe::FoundSemver("2.4.6".into()),
        "loud probe failed after {:?} (node={}, cli={})",
        loud_started.elapsed(),
        node_path.display(),
        loud_cli.display()
    );

    // 2. Hanging probe must register in global process table while live and kill child+grandchild on timeout.
    let child_pid_path = dir.path().join("child.pid");
    let grand_pid_path = dir.path().join("grand.pid");
    let child_pid_json = serde_json::to_string(&child_pid_path).unwrap();
    let grand_pid_json = serde_json::to_string(&grand_pid_path).unwrap();
    let hang_script = format!(
        r#"
const fs = require("node:fs");
const {{ spawn }} = require("node:child_process");
function writeAtomic(target, value) {{
  const tmp = target + ".tmp";
  fs.writeFileSync(tmp, String(value));
  fs.renameSync(tmp, target);
}}
const grand = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 20000);"], {{ stdio: "ignore" }});
writeAtomic({child_pid_json}, process.pid);
writeAtomic({grand_pid_json}, grand.pid);
setTimeout(() => process.exit(0), 20000);
"#
    );
    let hang_cli = write_node_wrapper_cli(dir.path(), "hang-version", &hang_script);
    let probe_timeout = std::time::Duration::from_secs(3);
    let probe_task = tokio::spawn(async move {
        probe_local_cli_version_within(&hang_cli, None, None, None, probe_timeout).await
    });

    let wait_pids = tokio::time::Instant::now() + probe_timeout;
    while (!child_pid_path.exists() || !grand_pid_path.exists())
        && !probe_task.is_finished()
        && tokio::time::Instant::now() < wait_pids
    {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    let child_exists = child_pid_path.exists();
    let grand_exists = grand_pid_path.exists();
    let finished = probe_task.is_finished();
    let child_pid: u32 = fs::read_to_string(&child_pid_path)
        .unwrap_or_else(|e| {
            panic!(
                "missing child.pid (child_exists={child_exists}, grand_exists={grand_exists}, finished={finished}, node={}): {e}",
                node_path.display()
            )
        })
        .trim()
        .parse()
        .unwrap();
    let grand_pid: u32 = fs::read_to_string(&grand_pid_path)
        .unwrap_or_else(|e| {
            panic!(
                "missing grand.pid (child_exists={child_exists}, grand_exists={grand_exists}, finished={finished}, node={}): {e}",
                node_path.display()
            )
        })
        .trim()
        .parse()
        .unwrap();
    let owned_while_live = pamu_platform::process::is_pamu_owned_pid(child_pid);

    let hang_res = probe_task.await.unwrap();
    assert!(
        matches!(hang_res, LocalVersionProbe::InstalledButBroken(_)),
        "expected timeout failure, got: {hang_res:?}"
    );
    assert!(
        owned_while_live,
        "version probe child {child_pid} must be registered in Pamu's managed process table"
    );

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
    while (pamu_platform::process::is_process_alive(child_pid)
        || pamu_platform::process::is_process_alive(grand_pid))
        && tokio::time::Instant::now() < deadline
    {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(
        !pamu_platform::process::is_process_alive(child_pid),
        "version probe child {child_pid} must be terminated on timeout"
    );
    assert!(
        !pamu_platform::process::is_process_alive(grand_pid),
        "version probe grandchild {grand_pid} must be terminated on timeout"
    );
}

/// Verifies ACP terminal auth validation rejects control chars everywhere and shell metacharacters on Windows.
#[test]
fn validate_terminal_auth_argv_blocks_windows_shell_metacharacters_and_controls() {
    let args = vec!["auth".to_string(), "login".to_string()];
    assert!(validate_terminal_auth_argv(
        r"C:\Program Files (x86)\agent.exe",
        &args,
        true
    ));
    assert!(!validate_terminal_auth_argv(
        "agent",
        &["login\n".to_string()],
        false
    ));
    for payload in [
        "%TEMP%", "\"&calc", "$(calc)", "`id`", "foo;bar", "a|b", "a'b", "!VAR!", "a^b", "a<b",
        "a>b",
    ] {
        assert!(
            !validate_terminal_auth_argv("agent", &[payload.to_string()], true),
            "expected Windows rejection for {payload:?}"
        );
    }
    assert!(validate_terminal_auth_argv(
        "agent",
        &["--note=a$b".to_string()],
        false
    ));
}

/// Verifies host-resolved setup commands cover Install/Upgrade/Login for all built-in providers,
/// match official guidance, reject Antigravity CLI login, and flag PowerShell scripts on Windows.
#[test]
fn resolve_builtin_setup_command_matches_official_guidance_and_login_rules() {
    use pamu_agent_runtime::terminal::{SetupShellKind, SetupTerminalAction};

    use super::guidance::resolve_builtin_setup_command;

    for platform in [
        TargetPlatform::Windows,
        TargetPlatform::MacOs,
        TargetPlatform::Linux,
    ] {
        for provider in [
            BuiltinProvider::Claude,
            BuiltinProvider::Codex,
            BuiltinProvider::Antigravity,
            BuiltinProvider::OpenCode,
            BuiltinProvider::Pi,
        ] {
            let install =
                resolve_builtin_setup_command(provider, SetupTerminalAction::Install, platform)
                    .expect("all built-in providers must resolve an install command");
            let install_guidance =
                build_builtin_guidance(provider, CliGuidanceAction::Install, platform);
            assert_eq!(
                Some(install.command.as_str()),
                install_guidance.command.as_deref()
            );

            let upgrade =
                resolve_builtin_setup_command(provider, SetupTerminalAction::Upgrade, platform)
                    .expect("all built-in providers must resolve an upgrade command");
            let upgrade_guidance =
                build_builtin_guidance(provider, CliGuidanceAction::Upgrade, platform);
            assert_eq!(
                Some(upgrade.command.as_str()),
                upgrade_guidance.command.as_deref()
            );
        }

        assert_eq!(
            resolve_builtin_setup_command(
                BuiltinProvider::Claude,
                SetupTerminalAction::Login,
                platform,
            )
            .unwrap()
            .command,
            "claude auth login"
        );
        assert_eq!(
            resolve_builtin_setup_command(
                BuiltinProvider::Codex,
                SetupTerminalAction::Login,
                platform,
            )
            .unwrap()
            .command,
            "codex login"
        );
        assert_eq!(
            resolve_builtin_setup_command(
                BuiltinProvider::OpenCode,
                SetupTerminalAction::Login,
                platform,
            )
            .unwrap()
            .command,
            "opencode auth login"
        );
        assert_eq!(
            resolve_builtin_setup_command(
                BuiltinProvider::Pi,
                SetupTerminalAction::Login,
                platform,
            )
            .unwrap()
            .command,
            "pi"
        );
        assert_eq!(
            resolve_builtin_setup_command(
                BuiltinProvider::Antigravity,
                SetupTerminalAction::Login,
                platform,
            )
            .unwrap()
            .command,
            "agy acp --login"
        );
    }

    let win_claude_install = resolve_builtin_setup_command(
        BuiltinProvider::Claude,
        SetupTerminalAction::Install,
        TargetPlatform::Windows,
    )
    .unwrap();
    assert_eq!(win_claude_install.shell_kind, SetupShellKind::PowerShell);

    let linux_claude_install = resolve_builtin_setup_command(
        BuiltinProvider::Claude,
        SetupTerminalAction::Install,
        TargetPlatform::Linux,
    )
    .unwrap();
    assert_eq!(linux_claude_install.shell_kind, SetupShellKind::PosixSh);
}

/// Verifies broken probe entries expire after the short broken TTL instead of the 10-minute healthy
/// cache, built-in discovery targets match the platform CLI table, and `probe_local_cli_version`
/// injects `MISE_OFFLINE=1` with a 15-second default timeout.
#[tokio::test]
async fn broken_probe_uses_short_ttl_and_local_probe_sets_mise_offline() {
    assert_eq!(MARKETPLACE_LOCAL_PROBE_TIMEOUT_MS, 15_000);
    assert_eq!(MARKETPLACE_BROKEN_PROBE_CACHE_TTL_MS, 10_000);

    let agy_target = builtin_discovery_target(BuiltinProvider::Antigravity);
    assert_eq!(agy_target.binary_names, vec!["agy", "antigravity"]);

    let coordinator = MarketplaceProbeCoordinator::with_broken_ttl(600_000, 10_000, 6);
    coordinator.insert(
        "broken-cli".into(),
        CachedAgentProbe {
            probed_at_ms: 1_000,
            binary_path: Some("/bin/broken-cli".into()),
            local_probe: LocalVersionProbe::InstalledButBroken("timeout".into()),
            latest_version: Some("1.0.0".into()),
        },
    );
    coordinator.insert(
        "healthy-cli".into(),
        CachedAgentProbe {
            probed_at_ms: 1_000,
            binary_path: Some("/bin/healthy-cli".into()),
            local_probe: LocalVersionProbe::FoundSemver("1.0.0".into()),
            latest_version: Some("1.0.0".into()),
        },
    );

    // Within 10s broken TTL -> still cached.
    assert!(
        coordinator
            .get_fresh("broken-cli", Some("/bin/broken-cli"), false, 9_999)
            .is_some()
    );
    // Past 10s broken TTL -> expired even though healthy entry stays cached for 10 min.
    assert!(
        coordinator
            .get_fresh("broken-cli", Some("/bin/broken-cli"), false, 11_000)
            .is_none(),
        "InstalledButBroken must expire after short TTL instead of 10-minute cache"
    );
    assert!(
        coordinator
            .get_fresh("healthy-cli", Some("/bin/healthy-cli"), false, 11_000)
            .is_some()
    );

    // Verify `probe_local_cli_version` sets `MISE_OFFLINE=1` when running the CLI probe.
    if pamu_platform::process::resolve_executable(
        "node",
        None,
        pamu_platform::process::native_entry,
    )
    .is_ok()
    {
        let dir = tempdir().unwrap();
        let cli = write_node_wrapper_cli(
            dir.path(),
            "check-mise-offline",
            r#"
if (process.env.MISE_OFFLINE !== "1") {
  process.stderr.write("missing MISE_OFFLINE=1\n");
  process.exit(2);
}
process.stdout.write("cli v3.1.4\n");
"#,
        );
        let probed = probe_local_cli_version(&cli, None, None, None).await;
        assert_eq!(probed, LocalVersionProbe::FoundSemver("3.1.4".into()));
    }
}
