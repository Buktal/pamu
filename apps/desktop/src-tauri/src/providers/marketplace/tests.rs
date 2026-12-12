//! Unit tests for marketplace primary CLI discovery, official-channel command guidance,
//! and conservative semver comparison (ADR 0001).

use std::{collections::BTreeMap, env, fs};

use pamu_agent_runtime::host_contracts::{
    AcpRegistryBinaryDist, AcpRegistryDistribution, AcpRegistryEntry, AcpRegistryNpxDist,
    AcpRegistryUvxDist, BuiltinDriver, CliGuidanceAction, MarketplaceVersionState,
};
use pamu_provider_api::AcpDistributionKind;
use tempfile::tempdir;

use super::{
    discovery::{DiscoveryTarget, discover_primary_binary_in},
    guidance::{
        TargetPlatform, build_builtin_guidance, build_registry_guidance, registry_has_cli_command,
    },
    version::{
        LocalVersionProbe, evaluate_version_state, extract_version_token, parse_comparable_semver,
    },
};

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
    create_executable(&alias_dir.join("claude.exe"));
    create_executable(&real_dir.join("claude.exe"));

    let path_env = env::join_paths([&alias_dir, &real_dir]).unwrap();
    let target = DiscoveryTarget {
        builtin: Some(BuiltinDriver::Claude),
        binary_names: vec!["claude".into()],
    };
    let found = discover_primary_binary_in(
        &target,
        None,
        Some(path_env.as_os_str()),
        &[],
        TargetPlatform::Windows,
    );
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
    let explicit = tmp.path().join("custom").join("opencode.exe");
    let path_dir = tmp.path().join("path-bin");
    create_executable(&explicit);
    create_executable(&path_dir.join("opencode.exe"));

    let path_env = env::join_paths([&path_dir]).unwrap();
    let target = DiscoveryTarget {
        builtin: Some(BuiltinDriver::OpenCode),
        binary_names: vec!["opencode".into()],
    };
    let found = discover_primary_binary_in(
        &target,
        Some(&explicit),
        Some(path_env.as_os_str()),
        &[],
        TargetPlatform::Windows,
    );
    assert_eq!(
        found.binary_path.as_deref(),
        Some(explicit.to_string_lossy().as_ref())
    );
}

/// Verifies all 5 built-in providers produce official-channel install & upgrade commands across OSes.
#[test]
fn builtin_guidance_returns_official_commands_for_all_five_drivers() {
    for driver in [
        BuiltinDriver::Claude,
        BuiltinDriver::Codex,
        BuiltinDriver::Antigravity,
        BuiltinDriver::OpenCode,
        BuiltinDriver::Pi,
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
    }

    let opencode_upgrade = build_builtin_guidance(
        BuiltinDriver::OpenCode,
        CliGuidanceAction::Upgrade,
        TargetPlatform::Linux,
    );
    assert_eq!(
        opencode_upgrade.command.as_deref(),
        Some("opencode upgrade")
    );

    let agy_uninstall = build_builtin_guidance(
        BuiltinDriver::Antigravity,
        CliGuidanceAction::Uninstall,
        TargetPlatform::Windows,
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
            npx: Some(AcpRegistryNpxDist {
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
    assert_eq!(
        npx_install.command.as_deref(),
        Some("npm install -g @block/goose-acp")
    );

    let uvx_entry = sample_registry_entry(
        "aider-acp",
        Some(AcpDistributionKind::Uvx),
        AcpRegistryDistribution {
            uvx: Some(AcpRegistryUvxDist {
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
    assert!(bin_install.command.is_none());
    assert_eq!(
        bin_install.docs_url.as_deref(),
        Some("https://example.com/agent")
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
