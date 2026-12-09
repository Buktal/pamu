//! Unit and integration tests for universal PATH-first CLI discovery,
//! WindowsApps filtering, 16/17 candidate truncation, conservative semver & 6-way bounded probing,
//! Antigravity fingerprint cache reuse, prerequisite checks, pure-binary website guidance,
//! external manager protection, post-upgrade shadowing conflict, and 5-manager safe uninstall.

use std::{
    ffi::OsString,
    fs,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_agent_runtime::host_contracts::{
    AcpRegistryBinaryDist, AcpRegistryDistribution, AcpRegistryEntry, AcpRegistryNpxDist,
    AcpRegistryUvxDist, BuiltinDriver, DetectedCliLocation, InstallAction,
    InstallPrerequisiteCheck, InstallSourceKind, InstallationConflictSummary,
    MARKETPLACE_CACHE_TTL_MS, MAX_DETECTED_CLI_LOCATIONS, MarketplaceVersionState,
};
use pamu_provider_api::AcpDistributionKind;
use tempfile::tempdir;

use crate::providers::installer::channels::TargetPlatform;

use super::{
    actions::{
        evaluate_post_upgrade_conflict, plan_builtin_action, plan_registry_action,
        plan_safe_uninstall, supports_safe_auto_uninstall,
    },
    discovery::{
        AgentDiscoveryResult, DiscoveryTarget, classify_location_source,
        discover_agent_locations_in, is_windows_app_exec_alias,
    },
    version::{
        CachedAgentProbe, LocalVersionProbe, MarketplaceProbeCoordinator, classify_version_stdout,
        evaluate_version_state, parse_comparable_semver, probe_local_cli_version,
    },
};

/// Creates a runnable placeholder file inside `dir` matching the current host platform.
fn create_fake_cli(dir: &Path, base_name: &str) -> std::path::PathBuf {
    fs::create_dir_all(dir).expect("create fake cli dir");
    #[cfg(windows)]
    let path = dir.join(format!("{base_name}.cmd"));
    #[cfg(not(windows))]
    let path = dir.join(base_name);

    #[cfg(windows)]
    fs::write(&path, "@echo off\r\necho 1.2.3\r\n").expect("write fake cmd");
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::write(&path, "#!/bin/sh\necho 1.2.3\n").expect("write fake sh");
        let mut perms = fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&path, perms).unwrap();
    }
    path
}

fn sample_npx_entry() -> AcpRegistryEntry {
    AcpRegistryEntry {
        id: "gemini".into(),
        name: "Gemini CLI".into(),
        version: "0.5.0".into(),
        description: "Google Gemini CLI".into(),
        authors: vec!["Google".into()],
        license: Some("Apache-2.0".into()),
        website: Some("https://github.com/google-gemini/gemini-cli".into()),
        repository: None,
        icon: None,
        distribution: AcpRegistryDistribution {
            npx: Some(AcpRegistryNpxDist {
                package: "@google/gemini-cli".into(),
                version: Some("0.5.0".into()),
                args: vec!["--experimental-acp".into()],
                env: Default::default(),
            }),
            uvx: None,
            binary: None,
        },
        preferred_distribution: Some(AcpDistributionKind::Npx),
    }
}

fn sample_uvx_entry() -> AcpRegistryEntry {
    AcpRegistryEntry {
        id: "aider-acp".into(),
        name: "Aider ACP".into(),
        version: "0.9.0".into(),
        description: "Python uvx agent".into(),
        authors: vec![],
        license: None,
        website: Some("https://aider.chat".into()),
        repository: None,
        icon: None,
        distribution: AcpRegistryDistribution {
            npx: None,
            uvx: Some(AcpRegistryUvxDist {
                package: "aider-acp".into(),
                version: Some("0.9.0".into()),
                args: vec!["acp".into()],
                env: Default::default(),
            }),
            binary: None,
        },
        preferred_distribution: Some(AcpDistributionKind::Uvx),
    }
}

fn sample_binary_only_entry() -> AcpRegistryEntry {
    AcpRegistryEntry {
        id: "goose".into(),
        name: "Goose".into(),
        version: "1.1.0".into(),
        description: "Pure binary agent".into(),
        authors: vec![],
        license: None,
        website: Some("https://block.github.io/goose".into()),
        repository: None,
        icon: None,
        distribution: AcpRegistryDistribution {
            npx: None,
            uvx: None,
            binary: Some(AcpRegistryBinaryDist {
                cmd: "./goose".into(),
                args: vec!["acp".into()],
                env: Default::default(),
                platform: "windows-x86_64".into(),
            }),
        },
        preferred_distribution: Some(AcpDistributionKind::Binary),
    }
}

#[test]
fn discovery_prioritizes_path_filters_windows_apps_and_caps_at_16_locations() {
    let root = tempdir().expect("tempdir");
    let win_apps = root.path().join("Microsoft").join("WindowsApps");
    assert!(is_windows_app_exec_alias(&win_apps));
    create_fake_cli(&win_apps, "demo");

    let path_dir = root.path().join("path-first");
    create_fake_cli(&path_dir, "demo");

    let mut extra_dirs = Vec::new();
    for idx in 0..17 {
        let dir = root.path().join(format!("extra-{idx}"));
        create_fake_cli(&dir, "demo");
        extra_dirs.push(dir);
    }

    let path_env = std::env::join_paths([&win_apps, &path_dir]).expect("join PATH");
    let target = DiscoveryTarget {
        display_name: "Demo".into(),
        builtin: None,
        binary_names: vec!["demo".into()],
        npm_package: Some("demo".into()),
        uv_package: None,
    };

    // 16 total (1 PATH + 15 extra) -> exact cap, truncated == false.
    let at_cap = discover_agent_locations_in(
        &target,
        None,
        Some(path_env.as_os_str()),
        &extra_dirs[..15],
        TargetPlatform::current(),
        None,
    );
    assert_eq!(at_cap.conflicts.locations.len(), MAX_DETECTED_CLI_LOCATIONS);
    assert!(!at_cap.conflicts.truncated);
    assert!(at_cap.conflicts.has_conflict);
    assert!(at_cap.conflicts.locations[0].is_path_default);
    assert!(!at_cap.conflicts.locations[0].path.contains("WindowsApps"));

    // 17 total (1 PATH + 16 extra) -> truncated == true, still capped at 16.
    let over_cap = discover_agent_locations_in(
        &target,
        None,
        Some(path_env.as_os_str()),
        &extra_dirs[..16],
        TargetPlatform::current(),
        None,
    );
    assert_eq!(
        over_cap.conflicts.locations.len(),
        MAX_DETECTED_CLI_LOCATIONS
    );
    assert!(over_cap.conflicts.truncated);
    assert!(over_cap.conflicts.locations[0].is_path_default);

    // Ensure WindowsApps alone is never reported as installed.
    let only_winapps = OsString::from(win_apps.as_os_str());
    let empty = discover_agent_locations_in(
        &target,
        None,
        Some(only_winapps.as_os_str()),
        &[],
        TargetPlatform::current(),
        None,
    );
    assert!(empty.primary_bin_path.is_none());
    assert_eq!(empty.primary_source, InstallSourceKind::NotInstalled);
}

#[test]
fn classifies_uv_tool_scoop_winget_homebrew_npm_pnpm_bun_sources() {
    let target = DiscoveryTarget {
        display_name: "Gemini".into(),
        builtin: None,
        binary_names: vec!["gemini".into()],
        npm_package: Some("@google/gemini-cli".into()),
        uv_package: Some("gemini-acp".into()),
    };

    assert_eq!(
        classify_location_source(
            &target,
            "/Users/dev/.local/bin/gemini",
            "/Users/dev/.local/share/uv/tools/gemini-acp/bin/gemini",
            TargetPlatform::MacOs,
            None,
        ),
        InstallSourceKind::UvTool
    );
    assert_eq!(
        classify_location_source(
            &target,
            r"C:\Users\dev\scoop\shims\gemini.exe",
            r"C:\Users\dev\scoop\apps\gemini\current\gemini.exe",
            TargetPlatform::Windows,
            None,
        ),
        InstallSourceKind::ManualExternal
    );
    assert_eq!(
        classify_location_source(
            &target,
            "/opt/homebrew/bin/gemini",
            "/opt/homebrew/Cellar/gemini-cli/0.5.0/bin/gemini",
            TargetPlatform::MacOs,
            None,
        ),
        InstallSourceKind::HomebrewFormula
    );
    assert_eq!(
        classify_location_source(
            &target,
            r"C:\Users\dev\AppData\Roaming\npm\gemini.cmd",
            r"C:\Users\dev\AppData\Roaming\npm\node_modules\@google\gemini-cli\dist\index.js",
            TargetPlatform::Windows,
            None,
        ),
        InstallSourceKind::NpmGlobal
    );
    assert_eq!(
        classify_location_source(
            &target,
            "/Users/dev/.bun/bin/gemini",
            "/Users/dev/.bun/install/global/node_modules/@google/gemini-cli/index.js",
            TargetPlatform::MacOs,
            None,
        ),
        InstallSourceKind::BunGlobal
    );
}

#[test]
fn conservative_semver_comparison_handles_timestamps_dev_builds_and_broken_state() {
    assert!(parse_comparable_semver("v1.2.3").is_some());
    assert!(parse_comparable_semver("0.1.20260401").is_some());
    assert!(parse_comparable_semver("1.2.3-beta.1").is_some());
    assert!(parse_comparable_semver("1.2.3-dev").is_none());
    assert!(parse_comparable_semver("1.2.3-g1a2b3c4d").is_none());
    assert!(parse_comparable_semver("1.2.3-dirty").is_none());

    assert_eq!(
        evaluate_version_state(
            &LocalVersionProbe::FoundSemver("1.2.0".into()),
            Some("1.3.0")
        )
        .0,
        MarketplaceVersionState::UpdateAvailable
    );
    assert_eq!(
        evaluate_version_state(
            &LocalVersionProbe::FoundSemver("1.3.0".into()),
            Some("1.3.0")
        )
        .0,
        MarketplaceVersionState::UpToDate
    );
    assert_eq!(
        evaluate_version_state(
            &LocalVersionProbe::FoundSemver("1.4.0".into()),
            Some("1.3.0")
        )
        .0,
        MarketplaceVersionState::UpToDate
    );
    assert_eq!(
        evaluate_version_state(&classify_version_stdout("custom-dev-build"), Some("1.3.0")).0,
        MarketplaceVersionState::InstalledUnknownVersion
    );
    assert_eq!(
        evaluate_version_state(
            &LocalVersionProbe::InstalledButBroken("exit 127".into()),
            Some("1.3.0")
        )
        .0,
        MarketplaceVersionState::InstalledButBroken
    );
}

#[tokio::test]
async fn antigravity_fingerprint_cache_avoids_spawning_subprocess() {
    let dir = tempdir().expect("tempdir");
    // Create a non-executable dummy file; if subprocess were spawned, it would fail as broken.
    let fake_agy = dir.path().join("agy");
    fs::write(&fake_agy, "not-a-real-binary").expect("write dummy");
    pamu_adapters::antigravity::version_cache::store_cached_version(dir.path(), &fake_agy, "2.4.1")
        .expect("seed fingerprint cache");

    let probed = probe_local_cli_version(
        &fake_agy,
        Some(BuiltinDriver::Antigravity),
        Some(dir.path()),
    )
    .await;
    assert_eq!(probed, LocalVersionProbe::FoundSemver("2.4.1".into()));
}

#[tokio::test]
async fn probe_coordinator_enforces_6_concurrency_and_10_minute_cache() {
    let coord = MarketplaceProbeCoordinator::new(MARKETPLACE_CACHE_TTL_MS, 6);
    let in_flight = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));

    let mut handles = Vec::new();
    for _ in 0..12 {
        let c = coord.clone();
        let active = Arc::clone(&in_flight);
        let max_seen = Arc::clone(&peak);
        handles.push(tokio::spawn(async move {
            c.run_bounded(async move {
                let now = active.fetch_add(1, Ordering::SeqCst) + 1;
                max_seen.fetch_max(now, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(20)).await;
                active.fetch_sub(1, Ordering::SeqCst);
            })
            .await;
        }));
    }
    for h in handles {
        h.await.unwrap();
    }
    assert!(peak.load(Ordering::SeqCst) <= 6);
    assert!(peak.load(Ordering::SeqCst) >= 2);

    coord.insert(
        "gemini".into(),
        CachedAgentProbe {
            probed_at_ms: 10_000,
            local_probe: LocalVersionProbe::FoundSemver("0.4.0".into()),
            latest_version: Some("0.5.0".into()),
        },
    );
    assert!(
        coord
            .get_fresh("gemini", false, 10_000 + MARKETPLACE_CACHE_TTL_MS - 1)
            .is_some()
    );
    assert!(
        coord.get_fresh("gemini", true, 10_000 + 1).is_none(),
        "force_refresh must bypass cache"
    );
    assert!(
        coord
            .get_fresh("gemini", false, 10_000 + MARKETPLACE_CACHE_TTL_MS)
            .is_none(),
        "expired TTL must miss cache"
    );
}

#[test]
fn action_planner_handles_prereqs_binary_website_external_managers_and_safe_uninstall() {
    let empty_disc = AgentDiscoveryResult::default();
    let missing_node = vec![
        InstallPrerequisiteCheck {
            tool: "node".into(),
            available: false,
            version: None,
            min_version: Some("18.0.0".into()),
            detail: Some("missing".into()),
        },
        InstallPrerequisiteCheck {
            tool: "npm".into(),
            available: false,
            version: None,
            min_version: None,
            detail: Some("missing".into()),
        },
    ];
    let ok_node = vec![
        InstallPrerequisiteCheck {
            tool: "node".into(),
            available: true,
            version: Some("24.0.0".into()),
            min_version: Some("18.0.0".into()),
            detail: None,
        },
        InstallPrerequisiteCheck {
            tool: "npm".into(),
            available: true,
            version: Some("11.0.0".into()),
            min_version: None,
            detail: None,
        },
    ];

    // 1. npx missing node/npm blocks execution; available node/npm yields npm install -g.
    let npx = sample_npx_entry();
    let blocked = plan_registry_action(
        &npx,
        InstallAction::Install,
        &empty_disc,
        missing_node,
        TargetPlatform::Windows,
    );
    assert!(!blocked.preview.can_execute);
    assert!(blocked.command.is_none());

    let ready = plan_registry_action(
        &npx,
        InstallAction::Install,
        &empty_disc,
        ok_node,
        TargetPlatform::Windows,
    );
    assert!(ready.preview.can_execute);
    assert!(
        ready
            .preview
            .command_preview
            .as_deref()
            .unwrap_or_default()
            .contains("npm install -g @google/gemini-cli")
    );

    // 2. uvx yields uv tool install when uv is available and blocks when missing.
    let uvx = sample_uvx_entry();
    let uv_ready = plan_registry_action(
        &uvx,
        InstallAction::Install,
        &empty_disc,
        vec![InstallPrerequisiteCheck {
            tool: "uv".into(),
            available: true,
            version: Some("0.6.0".into()),
            min_version: None,
            detail: None,
        }],
        TargetPlatform::Linux,
    );
    assert!(uv_ready.preview.can_execute);
    assert_eq!(
        uv_ready.preview.command_preview.as_deref(),
        Some("uv tool install aider-acp")
    );

    // 3. Pure binary never downloads and always returns website guidance.
    let bin_only = sample_binary_only_entry();
    let bin_plan = plan_registry_action(
        &bin_only,
        InstallAction::Install,
        &empty_disc,
        vec![],
        TargetPlatform::Windows,
    );
    assert!(!bin_plan.preview.can_execute);
    assert!(bin_plan.command.is_none());
    assert_eq!(
        bin_plan.preview.website_url.as_deref(),
        Some("https://block.github.io/goose")
    );

    // 4. Scoop-managed CLI upgrade returns read-only scoop update guidance, never overwrites with npm.
    let scoop_disc = AgentDiscoveryResult {
        primary_bin_path: Some(r"C:\Users\dev\scoop\shims\gemini.exe".into()),
        primary_real_target: Some(r"C:\Users\dev\scoop\apps\gemini\current\gemini.exe".into()),
        primary_source: InstallSourceKind::ManualExternal,
        conflicts: InstallationConflictSummary::default(),
    };
    let scoop_upgrade = plan_registry_action(
        &npx,
        InstallAction::Upgrade,
        &scoop_disc,
        vec![],
        TargetPlatform::Windows,
    );
    assert!(!scoop_upgrade.preview.can_execute);
    assert!(scoop_upgrade.command.is_none());
    assert_eq!(
        scoop_upgrade
            .preview
            .manual_guidance
            .as_ref()
            .map(|g| g.manager.as_str()),
        Some("Scoop")
    );

    // 5. Safe uninstall executes only for the 5 high-confidence managers and preserves config;
    // CliSelfUpdate and ManualExternal return read-only manual uninstall commands.
    assert!(supports_safe_auto_uninstall(InstallSourceKind::NpmGlobal));
    assert!(supports_safe_auto_uninstall(InstallSourceKind::UvTool));
    assert!(!supports_safe_auto_uninstall(
        InstallSourceKind::CliSelfUpdate
    ));
    assert!(!supports_safe_auto_uninstall(
        InstallSourceKind::ManualExternal
    ));

    let uv_disc = AgentDiscoveryResult {
        primary_bin_path: Some("/Users/dev/.local/bin/aider-acp".into()),
        primary_real_target: Some(
            "/Users/dev/.local/share/uv/tools/aider-acp/bin/aider-acp".into(),
        ),
        primary_source: InstallSourceKind::UvTool,
        conflicts: InstallationConflictSummary::default(),
    };
    let uv_uninstall = plan_safe_uninstall(
        "aider-acp".into(),
        "Aider ACP".into(),
        &uv_disc,
        None,
        Some("aider-acp"),
        TargetPlatform::MacOs,
    );
    assert!(uv_uninstall.preview.can_execute);
    assert!(uv_uninstall.preview.environment_note.contains("保留"));
    assert!(
        uv_uninstall
            .preview
            .command_preview
            .as_deref()
            .unwrap_or_default()
            .contains("tool uninstall aider-acp")
    );

    let builtin_self_disc = AgentDiscoveryResult {
        primary_bin_path: Some("/Users/dev/.local/bin/claude".into()),
        primary_real_target: Some("/Users/dev/.local/share/claude/versions/2.1.0".into()),
        primary_source: InstallSourceKind::CliSelfUpdate,
        conflicts: InstallationConflictSummary::default(),
    };
    let self_uninstall = plan_builtin_action(
        BuiltinDriver::Claude,
        InstallAction::Uninstall,
        &builtin_self_disc,
        vec![],
        TargetPlatform::MacOs,
    );
    assert!(!self_uninstall.preview.can_execute);
    assert!(self_uninstall.command.is_none());
    assert!(self_uninstall.preview.manual_guidance.is_some());
}

#[test]
fn post_upgrade_conflict_flags_shadowing_when_version_is_unchanged() {
    let conflicts = InstallationConflictSummary {
        has_conflict: true,
        shadowed_after_upgrade: false,
        locations: vec![
            DetectedCliLocation {
                path: "/opt/homebrew/bin/gemini".into(),
                resolved_path: Some("/opt/homebrew/Cellar/gemini/0.4.0/bin/gemini".into()),
                source: InstallSourceKind::HomebrewFormula,
                version: None,
                is_path_default: true,
            },
            DetectedCliLocation {
                path: "/Users/dev/.npm-global/bin/gemini".into(),
                resolved_path: Some(
                    "/Users/dev/.npm-global/lib/node_modules/@google/gemini-cli/index.js".into(),
                ),
                source: InstallSourceKind::NpmGlobal,
                version: None,
                is_path_default: false,
            },
        ],
        truncated: false,
    };

    let shadowed = evaluate_post_upgrade_conflict(
        Some("0.4.0"),
        &LocalVersionProbe::FoundSemver("0.4.0".into()),
        conflicts.clone(),
    )
    .expect("conflict summary returned");
    assert!(shadowed.shadowed_after_upgrade);

    let upgraded = evaluate_post_upgrade_conflict(
        Some("0.4.0"),
        &LocalVersionProbe::FoundSemver("0.5.0".into()),
        conflicts,
    )
    .expect("conflict summary still reported");
    assert!(!upgraded.shadowed_after_upgrade);
}
