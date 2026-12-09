//! Pre-execution preview builder, prerequisite checks (`node`/`npm`/`uv`), extended
//! install/in-place-upgrade/safe-uninstall command planner, and post-upgrade conflict recheck.

use std::{env, path::PathBuf, process::Stdio, time::Duration};

use pamu_adapter_support::process;
use pamu_agent_runtime::host_contracts::{
    AcpRegistryEntry, BuiltinDriver, InstallAction, InstallExecutionPreview,
    InstallPrerequisiteCheck, InstallSourceKind, InstallationConflictSummary, ManualUpdateGuidance,
    RecommendedInstallAction,
};
use pamu_provider_api::AcpDistributionKind;
use tokio::time::timeout;

use crate::providers::installer::{
    channels::{
        CommandSpec, TargetPlatform, build_bun_global_uninstall_command,
        build_bun_global_upgrade_command, build_homebrew_uninstall_command,
        build_homebrew_upgrade_command, build_install_command, build_npm_global_install_command,
        build_npm_global_uninstall_command, build_pnpm_global_uninstall_command,
        build_pnpm_global_upgrade_command, build_uv_tool_install_command,
        build_uv_tool_uninstall_command, build_uv_tool_upgrade_command, format_command_preview,
        install_channel_label,
    },
    discovery::{
        apply_package_manager_resolution, classify_installation, extract_brew_prefix_and_token,
        normalize_for_match, resolve_package_manager_tool,
    },
};

use super::{
    discovery::{AgentDiscoveryResult, detect_external_manager_guidance},
    version::{LocalVersionProbe, extract_version_token, parse_comparable_semver},
};

const PREREQ_TIMEOUT: Duration = Duration::from_secs(5);

/// Concrete resolved action pairing the user-facing preview with an optional runnable `CommandSpec`.
#[derive(Clone, Debug)]
pub struct PlannedMarketplaceAction {
    pub preview: InstallExecutionPreview,
    pub command: Option<CommandSpec>,
}

/// Checks whether a required runtime tool (`node`, `npm`, `uv`) is available on `PATH` and runnable.
pub async fn check_tool_prerequisite(
    tool: &str,
    min_version: Option<&str>,
    platform: TargetPlatform,
) -> InstallPrerequisiteCheck {
    let path_env = env::var_os("PATH");
    let (resolved, _) = resolve_package_manager_tool(None, tool, platform, path_env.as_deref());
    let mut cmd = process::command(std::path::Path::new(&resolved));
    cmd.arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let output = match timeout(PREREQ_TIMEOUT, cmd.output()).await {
        Ok(Ok(out)) if out.status.success() => out,
        Ok(Ok(_)) => {
            return InstallPrerequisiteCheck {
                tool: tool.to_string(),
                available: false,
                version: None,
                min_version: min_version.map(str::to_string),
                detail: Some(format!("检测到 {tool} 但执行 --version 失败")),
            };
        }
        Ok(Err(_)) => {
            return InstallPrerequisiteCheck {
                tool: tool.to_string(),
                available: false,
                version: None,
                min_version: min_version.map(str::to_string),
                detail: Some(format!("未在 PATH 中检测到 {tool}，请先安装后再执行")),
            };
        }
        Err(_) => {
            return InstallPrerequisiteCheck {
                tool: tool.to_string(),
                available: false,
                version: None,
                min_version: min_version.map(str::to_string),
                detail: Some(format!("探测 {tool} 超时")),
            };
        }
    };

    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let version = extract_version_token(&combined);
    let version_ok = match (version.as_deref(), min_version) {
        (Some(cur), Some(min)) => {
            match (parse_comparable_semver(cur), parse_comparable_semver(min)) {
                (Some(c), Some(m)) => c >= m,
                _ => true,
            }
        }
        _ => true,
    };

    InstallPrerequisiteCheck {
        tool: tool.to_string(),
        available: version_ok,
        version,
        min_version: min_version.map(str::to_string),
        detail: (!version_ok).then(|| {
            format!(
                "当前 {tool} 版本低于最低要求 {}",
                min_version.unwrap_or_default()
            )
        }),
    }
}

/// Returns whether a detected `InstallSourceKind` supports safe automated uninstall.
pub const fn supports_safe_auto_uninstall(source: InstallSourceKind) -> bool {
    matches!(
        source,
        InstallSourceKind::NpmGlobal
            | InstallSourceKind::PnpmGlobal
            | InstallSourceKind::BunGlobal
            | InstallSourceKind::HomebrewFormula
            | InstallSourceKind::HomebrewCask
            | InstallSourceKind::UvTool
    )
}

/// Plans install, in-place upgrade, or safe uninstall for a built-in native provider.
pub fn plan_builtin_action(
    driver: BuiltinDriver,
    action: InstallAction,
    discovery: &AgentDiscoveryResult,
    prerequisites: Vec<InstallPrerequisiteCheck>,
    platform: TargetPlatform,
) -> PlannedMarketplaceAction {
    let target_id = driver.as_str().to_string();
    let display_name = driver.display_name().to_string();
    match action {
        InstallAction::Install => {
            plan_builtin_install(driver, target_id, display_name, prerequisites, platform)
        }
        InstallAction::Upgrade => plan_builtin_upgrade(
            driver,
            target_id,
            display_name,
            discovery,
            prerequisites,
            platform,
        ),
        InstallAction::Uninstall => plan_safe_uninstall(
            target_id,
            display_name,
            discovery,
            driver.npm_package(),
            None,
            platform,
        ),
    }
}

/// Plans official-channel install for one built-in native provider.
fn plan_builtin_install(
    driver: BuiltinDriver,
    target_id: String,
    display_name: String,
    prerequisites: Vec<InstallPrerequisiteCheck>,
    platform: TargetPlatform,
) -> PlannedMarketplaceAction {
    let cmd = build_install_command(driver, platform);
    let prereqs_ok = prerequisites.iter().all(|p| p.available);
    let preview_cmd = format_command_preview(&cmd);
    PlannedMarketplaceAction {
        preview: InstallExecutionPreview {
            target_id,
            display_name,
            action: InstallAction::Install,
            can_execute: prereqs_ok,
            command_preview: Some(preview_cmd),
            channel_label: install_channel_label(driver, platform).to_string(),
            environment_note:
                "Installs into your standard global environment so your terminal and Pamu share the same CLI."
                    .into(),
            prerequisites,
            website_url: None,
            manual_guidance: None,
        },
        command: prereqs_ok.then_some(cmd),
    }
}

/// Plans in-place upgrade for one installed built-in native provider without duplicating managers.
fn plan_builtin_upgrade(
    driver: BuiltinDriver,
    target_id: String,
    display_name: String,
    discovery: &AgentDiscoveryResult,
    prerequisites: Vec<InstallPrerequisiteCheck>,
    platform: TargetPlatform,
) -> PlannedMarketplaceAction {
    let (Some(bin_path), Some(real_target)) = (
        discovery.primary_bin_path.as_deref(),
        discovery.primary_real_target.as_deref(),
    ) else {
        return unavailable_plan(
            target_id,
            display_name,
            InstallAction::Upgrade,
            "CLI is not installed locally; install it first.".into(),
        );
    };
    let pnpm_home = env::var("PNPM_HOME").ok();
    let path_env = env::var_os("PATH");
    let mut classified = classify_installation(
        driver,
        bin_path,
        real_target,
        platform,
        pnpm_home.as_deref(),
    );
    apply_package_manager_resolution(&mut classified, platform, path_env.as_deref());
    if let Some(guidance) = classified.manual_guidance {
        return PlannedMarketplaceAction {
            preview: InstallExecutionPreview {
                target_id,
                display_name,
                action: InstallAction::Upgrade,
                can_execute: false,
                command_preview: Some(guidance.command.clone()),
                channel_label: guidance.manager.clone(),
                environment_note: guidance.reason.clone(),
                prerequisites,
                website_url: None,
                manual_guidance: Some(guidance),
            },
            command: None,
        };
    }
    let cmd = classified.upgrade_command;
    let prereqs_ok = prerequisites.iter().all(|p| p.available);
    let can_execute = cmd.is_some() && prereqs_ok;
    PlannedMarketplaceAction {
        preview: InstallExecutionPreview {
            target_id,
            display_name,
            action: InstallAction::Upgrade,
            can_execute,
            command_preview: cmd.as_ref().map(format_command_preview),
            channel_label: source_label(classified.source).into(),
            environment_note:
                "Upgrades in place via the existing installation source and verifies version and PATH conflicts afterwards."
                    .into(),
            prerequisites,
            website_url: None,
            manual_guidance: None,
        },
        command: can_execute.then_some(cmd).flatten(),
    }
}

/// Plans install, in-place upgrade, or safe uninstall for an official ACP Registry agent.
pub fn plan_registry_action(
    entry: &AcpRegistryEntry,
    action: InstallAction,
    discovery: &AgentDiscoveryResult,
    prerequisites: Vec<InstallPrerequisiteCheck>,
    platform: TargetPlatform,
) -> PlannedMarketplaceAction {
    let npm_pkg = entry.distribution.npx.as_ref().map(|d| d.package.as_str());
    let uv_pkg = entry.distribution.uvx.as_ref().map(|d| d.package.as_str());
    match action {
        InstallAction::Install => {
            plan_registry_install(entry, npm_pkg, uv_pkg, prerequisites, platform)
        }
        InstallAction::Upgrade => plan_registry_upgrade(entry, discovery, prerequisites, platform),
        InstallAction::Uninstall => plan_safe_uninstall(
            entry.id.clone(),
            entry.name.clone(),
            discovery,
            npm_pkg,
            uv_pkg,
            platform,
        ),
    }
}

/// Plans installation (`npm install -g`, `uv tool install`, or website-only guidance) for a registry entry.
fn plan_registry_install(
    entry: &AcpRegistryEntry,
    npm_pkg: Option<&str>,
    uv_pkg: Option<&str>,
    prerequisites: Vec<InstallPrerequisiteCheck>,
    platform: TargetPlatform,
) -> PlannedMarketplaceAction {
    let target_id = entry.id.clone();
    let display_name = entry.name.clone();
    let path_env = env::var_os("PATH");
    let website = entry.website.clone().or_else(|| entry.repository.clone());

    match entry.preferred_distribution {
        Some(AcpDistributionKind::Npx) if npm_pkg.is_some() => {
            let pkg = npm_pkg.expect("checked");
            let (npm_exe, _) =
                resolve_package_manager_tool(None, "npm", platform, path_env.as_deref());
            let cmd = build_npm_global_install_command(
                pkg,
                platform,
                Some(&npm_exe),
                format!("Install {} via npm global", entry.name),
            );
            let prereqs_ok = prerequisites.iter().all(|p| p.available);
            PlannedMarketplaceAction {
                preview: InstallExecutionPreview {
                    target_id,
                    display_name,
                    action: InstallAction::Install,
                    can_execute: prereqs_ok,
                    command_preview: Some(format!("npm install -g {pkg}@latest")),
                    channel_label: "npm global".into(),
                    environment_note:
                        "Installs into your system global npm environment so terminal and Pamu share one CLI."
                            .into(),
                    prerequisites,
                    website_url: website,
                    manual_guidance: None,
                },
                command: prereqs_ok.then_some(cmd),
            }
        }
        Some(AcpDistributionKind::Uvx) if uv_pkg.is_some() => {
            let pkg = uv_pkg.expect("checked");
            let (uv_exe, _) =
                resolve_package_manager_tool(None, "uv", platform, path_env.as_deref());
            let cmd = build_uv_tool_install_command(pkg, platform, Some(&uv_exe));
            let prereqs_ok = prerequisites.iter().all(|p| p.available);
            PlannedMarketplaceAction {
                preview: InstallExecutionPreview {
                    target_id,
                    display_name,
                    action: InstallAction::Install,
                    can_execute: prereqs_ok,
                    command_preview: Some(format!("uv tool install {pkg}")),
                    channel_label: "uv tool".into(),
                    environment_note:
                        "Installs via uv tool into your global environment so terminal and Pamu share one CLI."
                            .into(),
                    prerequisites,
                    website_url: website,
                    manual_guidance: None,
                },
                command: prereqs_ok.then_some(cmd),
            }
        }
        _ => {
            let guidance = ManualUpdateGuidance {
                manager: "Website".into(),
                command: website
                    .clone()
                    .unwrap_or_else(|| "Follow the official website installation guide".into()),
                reason: format!(
                    "{} only distributes standalone binaries; install from the official website and refresh detection.",
                    entry.name
                ),
            };
            PlannedMarketplaceAction {
                preview: InstallExecutionPreview {
                    target_id,
                    display_name,
                    action: InstallAction::Install,
                    can_execute: false,
                    command_preview: None,
                    channel_label: "Website".into(),
                    environment_note: guidance.reason.clone(),
                    prerequisites: Vec::new(),
                    website_url: website,
                    manual_guidance: Some(guidance),
                },
                command: None,
            }
        }
    }
}

/// Plans an in-place upgrade for an installed ACP Registry CLI without ever overwriting unknown managers.
fn plan_registry_upgrade(
    entry: &AcpRegistryEntry,
    discovery: &AgentDiscoveryResult,
    prerequisites: Vec<InstallPrerequisiteCheck>,
    platform: TargetPlatform,
) -> PlannedMarketplaceAction {
    let target_id = entry.id.clone();
    let display_name = entry.name.clone();
    let (Some(bin_path), Some(real_target)) = (
        discovery.primary_bin_path.as_deref(),
        discovery.primary_real_target.as_deref(),
    ) else {
        return unavailable_plan(
            target_id,
            display_name,
            InstallAction::Upgrade,
            "未检测到本机已安装此 CLI，请先安装。".into(),
        );
    };

    let path_env = env::var_os("PATH");
    let npm_pkg = entry.distribution.npx.as_ref().map(|d| d.package.as_str());
    let uv_pkg = entry.distribution.uvx.as_ref().map(|d| d.package.as_str());
    let norm_bin = normalize_for_match(bin_path);
    let norm_real = normalize_for_match(real_target);
    let bin_names = vec![entry.id.clone()];

    if let Some(guidance) =
        detect_external_manager_guidance(&display_name, &bin_names, &norm_bin, &norm_real)
    {
        return manual_plan(target_id, display_name, InstallAction::Upgrade, guidance);
    }

    let cmd_opt = match discovery.primary_source {
        InstallSourceKind::NpmGlobal => npm_pkg.map(|pkg| {
            let (exe, _) = resolve_package_manager_tool(None, "npm", platform, path_env.as_deref());
            build_npm_global_install_command(
                pkg,
                platform,
                Some(&exe),
                format!("Upgrade {display_name} via npm global"),
            )
        }),
        InstallSourceKind::PnpmGlobal => npm_pkg.map(|pkg| {
            let (exe, _) =
                resolve_package_manager_tool(None, "pnpm", platform, path_env.as_deref());
            build_pnpm_global_upgrade_command(pkg, platform, Some(&exe))
        }),
        InstallSourceKind::BunGlobal => npm_pkg.map(|pkg| {
            let (exe, _) = resolve_package_manager_tool(None, "bun", platform, path_env.as_deref());
            build_bun_global_upgrade_command(pkg, platform, Some(&exe))
        }),
        InstallSourceKind::UvTool => uv_pkg.map(|pkg| {
            let (exe, _) = resolve_package_manager_tool(None, "uv", platform, path_env.as_deref());
            build_uv_tool_upgrade_command(pkg, platform, Some(&exe))
        }),
        InstallSourceKind::HomebrewFormula => extract_brew_prefix_and_token(real_target, "Cellar")
            .map(|(prefix, token)| {
                build_homebrew_upgrade_command(&format!("{prefix}/bin/brew"), &token, false)
            }),
        InstallSourceKind::HomebrewCask => extract_brew_prefix_and_token(real_target, "Caskroom")
            .map(|(prefix, token)| {
                build_homebrew_upgrade_command(&format!("{prefix}/bin/brew"), &token, true)
            }),
        _ => None,
    };

    let Some(cmd) = cmd_opt else {
        let guidance = ManualUpdateGuidance {
            manager: "Manual".into(),
            command: entry
                .website
                .clone()
                .or_else(|| entry.repository.clone())
                .unwrap_or_else(|| format!("请通过原安装方式升级 {display_name}（{bin_path}）")),
            reason: format!(
                "检测到 {display_name} 位于外部或手动安装路径（{bin_path}）。为避免覆盖或产生多处副本冲突，请按原渠道手动升级。"
            ),
        };
        return manual_plan(target_id, display_name, InstallAction::Upgrade, guidance);
    };

    let prereqs_ok = prerequisites.iter().all(|p| p.available);
    PlannedMarketplaceAction {
        preview: InstallExecutionPreview {
            target_id,
            display_name,
            action: InstallAction::Upgrade,
            can_execute: prereqs_ok,
            command_preview: Some(format_command_preview(&cmd)),
            channel_label: source_label(discovery.primary_source).into(),
            environment_note: "将在原安装渠道原地升级，升级完成后自动重探版本并复核多处安装冲突。"
                .into(),
            prerequisites,
            website_url: entry.website.clone().or_else(|| entry.repository.clone()),
            manual_guidance: None,
        },
        command: prereqs_ok.then_some(cmd),
    }
}

/// Plans secondary-confirmed safe CLI uninstall: executes ONLY for the 5 high-confidence
/// package managers (`npm`/`pnpm`/`bun`/`Homebrew`/`uv`) and always preserves user config;
/// returns read-only manual instructions for all other sources (never deletes arbitrary files).
pub fn plan_safe_uninstall(
    target_id: String,
    display_name: String,
    discovery: &AgentDiscoveryResult,
    npm_pkg: Option<&str>,
    uv_pkg: Option<&str>,
    platform: TargetPlatform,
) -> PlannedMarketplaceAction {
    let (Some(bin_path), Some(real_target)) = (
        discovery.primary_bin_path.as_deref(),
        discovery.primary_real_target.as_deref(),
    ) else {
        return unavailable_plan(
            target_id,
            display_name,
            InstallAction::Uninstall,
            "未检测到本机已安装此 CLI，无需卸载。".into(),
        );
    };

    let path_env = env::var_os("PATH");
    let cmd_opt = match discovery.primary_source {
        InstallSourceKind::NpmGlobal => npm_pkg.map(|pkg| {
            let (exe, _) = resolve_package_manager_tool(None, "npm", platform, path_env.as_deref());
            build_npm_global_uninstall_command(pkg, platform, Some(&exe))
        }),
        InstallSourceKind::PnpmGlobal => npm_pkg.map(|pkg| {
            let (exe, _) =
                resolve_package_manager_tool(None, "pnpm", platform, path_env.as_deref());
            build_pnpm_global_uninstall_command(pkg, platform, Some(&exe))
        }),
        InstallSourceKind::BunGlobal => npm_pkg.map(|pkg| {
            let (exe, _) = resolve_package_manager_tool(None, "bun", platform, path_env.as_deref());
            build_bun_global_uninstall_command(pkg, platform, Some(&exe))
        }),
        InstallSourceKind::UvTool => uv_pkg.map(|pkg| {
            let (exe, _) = resolve_package_manager_tool(None, "uv", platform, path_env.as_deref());
            build_uv_tool_uninstall_command(pkg, platform, Some(&exe))
        }),
        InstallSourceKind::HomebrewFormula => extract_brew_prefix_and_token(real_target, "Cellar")
            .map(|(prefix, token)| {
                build_homebrew_uninstall_command(&format!("{prefix}/bin/brew"), &token, false)
            }),
        InstallSourceKind::HomebrewCask => extract_brew_prefix_and_token(real_target, "Caskroom")
            .map(|(prefix, token)| {
                build_homebrew_uninstall_command(&format!("{prefix}/bin/brew"), &token, true)
            }),
        _ => None,
    };

    let Some(cmd) = cmd_opt else {
        let manual_cmd = manual_uninstall_command(&target_id, bin_path, real_target);
        let guidance = ManualUpdateGuidance {
            manager: source_label(discovery.primary_source).into(),
            command: manual_cmd,
            reason: format!(
                "{display_name} 的当前安装来源不支持自动卸载（路径：{bin_path}）。为避免误删未知目录文件，请按上述命令在终端手动卸载；你的个人配置数据将被保留。"
            ),
        };
        return manual_plan(target_id, display_name, InstallAction::Uninstall, guidance);
    };

    let preview_cmd = format_command_preview(&cmd);
    PlannedMarketplaceAction {
        preview: InstallExecutionPreview {
            target_id,
            display_name,
            action: InstallAction::Uninstall,
            can_execute: true,
            command_preview: Some(preview_cmd),
            channel_label: source_label(discovery.primary_source).into(),
            environment_note:
                "将通过原包管理器卸载本机 CLI 可执行文件，并保留你的个人配置、登录凭据与历史数据目录。"
                    .into(),
            prerequisites: Vec::new(),
            website_url: None,
            manual_guidance: None,
        },
        command: Some(cmd),
    }
}

/// Evaluates whether an upgrade left the PATH-default version unchanged while multiple
/// installations exist on the machine (installation shadowing conflict).
pub fn evaluate_post_upgrade_conflict(
    before_version: Option<&str>,
    after_probe: &LocalVersionProbe,
    mut conflicts: InstallationConflictSummary,
) -> Option<InstallationConflictSummary> {
    let after_version = match after_probe {
        LocalVersionProbe::FoundSemver(ver) => Some(ver.as_str()),
        _ => None,
    };
    let unchanged = before_version.is_some() && before_version == after_version;
    if unchanged && conflicts.has_conflict {
        conflicts.shadowed_after_upgrade = true;
        return Some(conflicts);
    }
    conflicts.has_conflict.then_some(conflicts)
}

/// Generates a conservative read-only manual uninstall command hint for non-managed paths.
fn manual_uninstall_command(target_id: &str, bin_path: &str, real_target: &str) -> String {
    let norm = normalize_for_match(real_target);
    if norm.contains("/scoop/") {
        return format!("scoop uninstall {target_id}");
    }
    if norm.contains("/winget/") {
        return format!("winget uninstall {target_id}");
    }
    if norm.contains("/chocolatey/") {
        return format!("choco uninstall {target_id}");
    }
    if norm.contains("/nix/store/") {
        return format!("nix profile remove '{target_id}'");
    }
    format!("# 请按原安装说明移除可执行文件：{bin_path}")
}

/// Returns a concise human-readable label for an `InstallSourceKind`.
pub const fn source_label(source: InstallSourceKind) -> &'static str {
    match source {
        InstallSourceKind::NotInstalled => "未安装",
        InstallSourceKind::CliSelfUpdate => "官方原生安装器",
        InstallSourceKind::NpmGlobal => "npm global",
        InstallSourceKind::PnpmGlobal => "pnpm global",
        InstallSourceKind::BunGlobal => "bun global",
        InstallSourceKind::HomebrewFormula => "Homebrew Formula",
        InstallSourceKind::HomebrewCask => "Homebrew Cask",
        InstallSourceKind::UvTool => "uv tool",
        InstallSourceKind::ManualExternal => "外部/手动安装",
    }
}

/// Computes the recommended marketplace action given discovery, distribution, and version state.
pub fn recommended_action_for(
    installed: bool,
    source: InstallSourceKind,
    preferred_dist: Option<AcpDistributionKind>,
    is_builtin: bool,
    has_update: bool,
) -> RecommendedInstallAction {
    if !installed {
        if is_builtin
            || matches!(
                preferred_dist,
                Some(AcpDistributionKind::Npx | AcpDistributionKind::Uvx)
            )
        {
            return RecommendedInstallAction::Install;
        }
        return RecommendedInstallAction::WebsiteOnly;
    }
    if !has_update {
        return RecommendedInstallAction::Upgrade;
    }
    if source == InstallSourceKind::ManualExternal {
        RecommendedInstallAction::ManualOnly
    } else {
        RecommendedInstallAction::Upgrade
    }
}

/// Resolves prerequisite checks required before executing `action` on a built-in or registry target.
pub async fn collect_prerequisites_for_action(
    needs_node_npm: bool,
    needs_uv: bool,
    platform: TargetPlatform,
) -> Vec<InstallPrerequisiteCheck> {
    let mut checks = Vec::new();
    if needs_node_npm {
        checks.push(check_tool_prerequisite("node", Some("18.0.0"), platform).await);
        checks.push(check_tool_prerequisite("npm", None, platform).await);
    }
    if needs_uv {
        checks.push(check_tool_prerequisite("uv", None, platform).await);
    }
    checks
}

/// Helper building a non-executable preview when the CLI is not installed yet.
fn unavailable_plan(
    target_id: String,
    display_name: String,
    action: InstallAction,
    reason: String,
) -> PlannedMarketplaceAction {
    PlannedMarketplaceAction {
        preview: InstallExecutionPreview {
            target_id,
            display_name,
            action,
            can_execute: false,
            command_preview: None,
            channel_label: "不可用".into(),
            environment_note: reason,
            prerequisites: Vec::new(),
            website_url: None,
            manual_guidance: None,
        },
        command: None,
    }
}

/// Helper wrapping a read-only `ManualUpdateGuidance` into a non-executable preview.
fn manual_plan(
    target_id: String,
    display_name: String,
    action: InstallAction,
    guidance: ManualUpdateGuidance,
) -> PlannedMarketplaceAction {
    PlannedMarketplaceAction {
        preview: InstallExecutionPreview {
            target_id,
            display_name,
            action,
            can_execute: false,
            command_preview: Some(guidance.command.clone()),
            channel_label: guidance.manager.clone(),
            environment_note: guidance.reason.clone(),
            prerequisites: Vec::new(),
            website_url: None,
            manual_guidance: Some(guidance),
        },
        command: None,
    }
}

/// Resolves any configured instance binary path override for `instance_id` or default built-in ID.
pub fn resolve_configured_binary_override(
    settings: &pamu_agent_runtime::host_contracts::DesktopSettings,
    builtin: Option<BuiltinDriver>,
    instance_id: Option<&str>,
) -> Option<PathBuf> {
    let lookup_id = instance_id
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .or_else(|| builtin.and_then(|d| d.driver_kind().default_instance_id()))?;
    settings
        .provider_instances
        .get(lookup_id)
        .and_then(|inst| inst.config.binary_or_command_path())
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
}
