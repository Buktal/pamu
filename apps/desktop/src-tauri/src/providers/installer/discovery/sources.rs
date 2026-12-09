//! Pure, filesystem-independent 5-class installation source classifier and read-only
//! external package manager fallback guidance builders.

use pamu_agent_runtime::host_contracts::{
    BuiltinDriver, InstallSourceKind, ManualUpdateGuidance, RecommendedInstallAction,
};

use super::{
    super::channels::{
        CommandSpec, TargetPlatform, build_bun_global_upgrade_command,
        build_codex_standalone_upgrade_command, build_homebrew_upgrade_command,
        build_install_command, build_npm_global_install_command, build_pnpm_global_upgrade_command,
        parent_dir_str,
    },
    ClassifiedInstallation, strip_verbatim_prefix,
};

/// Pure, filesystem-independent installation source classifier and upgrade command builder.
/// Evaluates both the launcher `bin_path` and its canonical `real_target` in strict confidence order.
pub fn classify_installation(
    driver: BuiltinDriver,
    bin_path: &str,
    real_target: &str,
    platform: TargetPlatform,
    pnpm_home: Option<&str>,
) -> ClassifiedInstallation {
    let norm_bin = normalize_for_match(bin_path);
    let norm_real = normalize_for_match(real_target);
    let bin_dir = parent_dir_str(bin_path);

    // 1. Read-only / external system package managers: degrade honestly without installing duplicates.
    if let Some(guidance) = detect_read_only_manager(driver, &norm_bin, &norm_real) {
        return manual_only(guidance);
    }

    // 2. macOS Homebrew (Formula in Cellar / Cask in Caskroom).
    if platform == TargetPlatform::MacOs {
        if let Some((prefix, formula)) = extract_brew_prefix_and_token(real_target, "Cellar") {
            let brew = format!("{prefix}/bin/brew");
            return ClassifiedInstallation {
                source: InstallSourceKind::HomebrewFormula,
                recommended_action: RecommendedInstallAction::Upgrade,
                upgrade_command: Some(build_homebrew_upgrade_command(&brew, &formula, false)),
                manual_guidance: None,
                requires_node_version_check: false,
                anchor_bin_dir: Some(format!("{prefix}/bin")),
            };
        }
        if let Some((prefix, cask)) = extract_brew_prefix_and_token(real_target, "Caskroom") {
            let brew = format!("{prefix}/bin/brew");
            return ClassifiedInstallation {
                source: InstallSourceKind::HomebrewCask,
                recommended_action: RecommendedInstallAction::Upgrade,
                upgrade_command: Some(build_homebrew_upgrade_command(&brew, &cask, true)),
                manual_guidance: None,
                requires_node_version_check: false,
                anchor_bin_dir: Some(format!("{prefix}/bin")),
            };
        }
    }

    // 3. Bun global installation (`~/.bun/...`).
    if is_bun_path(&norm_bin, &norm_real)
        && let Some(pkg) = driver.npm_package()
    {
        return ClassifiedInstallation {
            source: InstallSourceKind::BunGlobal,
            recommended_action: RecommendedInstallAction::Upgrade,
            upgrade_command: Some(build_bun_global_upgrade_command(pkg, platform, None)),
            manual_guidance: None,
            requires_node_version_check: false,
            anchor_bin_dir: (!bin_dir.is_empty()).then_some(bin_dir),
        };
    }

    // 4. pnpm global installation (`PNPM_HOME`, `/pnpm/global/`, platform pnpm dirs).
    if is_pnpm_path(&norm_bin, &norm_real, pnpm_home)
        && let Some(pkg) = driver.npm_package()
    {
        return ClassifiedInstallation {
            source: InstallSourceKind::PnpmGlobal,
            recommended_action: RecommendedInstallAction::Upgrade,
            upgrade_command: Some(build_pnpm_global_upgrade_command(pkg, platform, None)),
            manual_guidance: None,
            requires_node_version_check: true,
            anchor_bin_dir: (!bin_dir.is_empty()).then_some(bin_dir),
        };
    }

    // 5. npm global installation (`.../node_modules/<pkg>/...` or npm global prefix).
    if is_npm_global_path(driver, &norm_bin, &norm_real)
        && let Some(pkg) = driver.npm_package()
    {
        return ClassifiedInstallation {
            source: InstallSourceKind::NpmGlobal,
            recommended_action: RecommendedInstallAction::Upgrade,
            upgrade_command: Some(build_npm_global_install_command(
                pkg,
                platform,
                None,
                format!("Upgrade {} via npm global", driver.display_name()),
            )),
            manual_guidance: None,
            requires_node_version_check: true,
            anchor_bin_dir: (!bin_dir.is_empty()).then_some(bin_dir),
        };
    }

    // 6. CLI native self-update (or standalone Codex official installer re-run).
    if let Some(self_update) = classify_native_self_update(
        driver,
        bin_path,
        real_target,
        &norm_bin,
        &norm_real,
        platform,
    ) {
        return self_update;
    }

    // 7. Unknown native/external binary path: honestly instruct manual upgrade instead of duplicating.
    manual_only(ManualUpdateGuidance {
        manager: "Manual".into(),
        command: suggested_manual_command(driver, bin_path),
        reason: format!(
            "检测到 {} 安装在非受管路径（{}）。为避免重复安装冲突副本，请使用原安装方式手动更新。",
            driver.display_name(),
            bin_path
        ),
    })
}

/// Detects read-only or external system package managers by arbitrary display/binary/WinGet names.
/// Shared by built-in installer classification and universal Agent Marketplace discovery.
pub(crate) fn detect_read_only_manager_by_name(
    display_name: &str,
    binary_name: &str,
    winget_id: &str,
    norm_bin: &str,
    norm_real: &str,
) -> Option<ManualUpdateGuidance> {
    let any = |pred: &dyn Fn(&str) -> bool| pred(norm_bin) || pred(norm_real);

    if any(&|p| p.contains("/nix/store/")) {
        return Some(ManualUpdateGuidance {
            manager: "Nix".into(),
            command: format!("nix profile upgrade '{binary_name}'"),
            reason: format!("{display_name} 由 Nix 只读存储管理，无法原地写入，请通过 Nix 升级。"),
        });
    }

    if any(&|p| p.contains("/scoop/shims/") || p.contains("/scoop/apps/")) {
        return Some(ManualUpdateGuidance {
            manager: "Scoop".into(),
            command: format!("scoop update {binary_name}"),
            reason: format!(
                "{display_name} 由 Scoop 管理，请使用 Scoop 原地升级以避免产生冲突副本。"
            ),
        });
    }

    if any(&|p| p.contains("/winget/packages/") || p.contains("/microsoft/winget/")) {
        return Some(ManualUpdateGuidance {
            manager: "WinGet".into(),
            command: format!("winget upgrade {winget_id}"),
            reason: format!(
                "{display_name} 由 Windows Winget 管理，请使用 Winget 原地升级以避免冲突副本。"
            ),
        });
    }

    if any(&|p| p.contains("/programdata/chocolatey/")) {
        return Some(ManualUpdateGuidance {
            manager: "Chocolatey".into(),
            command: format!("choco upgrade {binary_name}"),
            reason: format!("{display_name} 由 Chocolatey 管理，请使用 Chocolatey 原地升级。"),
        });
    }

    if any(&|p| p.starts_with("/opt/local/")) {
        return Some(ManualUpdateGuidance {
            manager: "MacPorts".into(),
            command: format!("sudo port upgrade {binary_name}"),
            reason: format!("{display_name} 由 MacPorts 管理，请使用 port 命令原地升级。"),
        });
    }

    None
}

/// Detects read-only or external package managers that must never be overwritten by Pamu.
pub(super) fn detect_read_only_manager(
    driver: BuiltinDriver,
    norm_bin: &str,
    norm_real: &str,
) -> Option<ManualUpdateGuidance> {
    let winget_id = match driver {
        BuiltinDriver::Claude => "Anthropic.ClaudeCode",
        BuiltinDriver::Codex => "OpenAI.Codex",
        BuiltinDriver::Antigravity => "Google.Antigravity",
        BuiltinDriver::OpenCode => "SST.opencode",
        BuiltinDriver::Pi => "pi",
    };
    if let Some(guidance) = detect_read_only_manager_by_name(
        driver.display_name(),
        driver.binary_name(),
        winget_id,
        norm_bin,
        norm_real,
    ) {
        return Some(guidance);
    }

    let any = |pred: &dyn Fn(&str) -> bool| pred(norm_bin) || pred(norm_real);
    if driver == BuiltinDriver::OpenCode
        && any(&|p| {
            p.contains("/applications/opencode.app/")
                || p.contains("/opencode desktop/")
                || p.ends_with("/resources/opencode-cli.exe")
        })
    {
        return Some(ManualUpdateGuidance {
            manager: "OpenCode Desktop".into(),
            command: "Open OpenCode Desktop → Check for Updates".into(),
            reason: "OpenCode CLI 随 OpenCode Desktop 桌面端打包分发，请在 OpenCode Desktop 应用内更新。".into(),
        });
    }

    None
}

/// Classifies native CLI installations that support in-place self-update (or Codex standalone installer re-run).
fn classify_native_self_update(
    driver: BuiltinDriver,
    bin_path: &str,
    real_target: &str,
    norm_bin: &str,
    norm_real: &str,
    platform: TargetPlatform,
) -> Option<ClassifiedInstallation> {
    let bin_dir = parent_dir_str(bin_path);
    let prepend_path_dir = (!bin_dir.is_empty()).then_some(bin_dir);

    match driver {
        BuiltinDriver::Claude => {
            let is_native = [norm_bin, norm_real].iter().any(|p| {
                p.contains("/.local/share/claude/")
                    || p.contains("/claude/versions/")
                    || p.contains("/.claude/local/")
                    || p.contains("/programs/claude/")
                    || p.contains("/.local/bin/claude")
            });
            if !is_native {
                return None;
            }
            Some(ClassifiedInstallation {
                source: InstallSourceKind::CliSelfUpdate,
                recommended_action: RecommendedInstallAction::Upgrade,
                upgrade_command: Some(CommandSpec {
                    program: bin_path.to_string(),
                    args: vec!["update".into()],
                    env: Vec::new(),
                    prepend_path_dir,
                    display_summary: "Upgrade Claude Code via `claude update`".into(),
                    requires_node_npm: false,
                }),
                manual_guidance: None,
                requires_node_version_check: false,
                anchor_bin_dir: None,
            })
        }
        BuiltinDriver::Antigravity => {
            let is_native = [norm_bin, norm_real].iter().any(|p| {
                p.contains("/.local/bin/agy")
                    || p.contains("/agy/bin/")
                    || p.contains("/antigravity/")
                    || p.ends_with("/agy")
                    || p.ends_with("/agy.exe")
            });
            if !is_native {
                return None;
            }
            let is_managed_native = [norm_bin, norm_real].iter().any(|p| {
                p.contains("/.local/bin/")
                    || p.contains("/agy/bin/")
                    || p.contains("/antigravity/")
                    || p.contains("/appdata/local/agy/")
            });
            if !is_managed_native {
                return None;
            }
            Some(ClassifiedInstallation {
                source: InstallSourceKind::CliSelfUpdate,
                recommended_action: RecommendedInstallAction::Upgrade,
                upgrade_command: Some(CommandSpec {
                    program: bin_path.to_string(),
                    args: vec!["update".into()],
                    env: Vec::new(),
                    prepend_path_dir,
                    display_summary: "Upgrade Google Antigravity via `agy update`".into(),
                    requires_node_npm: false,
                }),
                manual_guidance: None,
                requires_node_version_check: false,
                anchor_bin_dir: None,
            })
        }
        BuiltinDriver::Codex => {
            let standalone = detect_codex_standalone(bin_path, real_target)?;
            let cmd = build_codex_standalone_upgrade_command(
                &standalone.install_dir,
                standalone.codex_home.as_deref(),
                platform,
            );
            Some(ClassifiedInstallation {
                source: InstallSourceKind::CliSelfUpdate,
                recommended_action: RecommendedInstallAction::Upgrade,
                upgrade_command: Some(cmd),
                manual_guidance: None,
                requires_node_version_check: false,
                anchor_bin_dir: None,
            })
        }
        BuiltinDriver::OpenCode => {
            let is_native = [norm_bin, norm_real].iter().any(|p| {
                p.contains("/.opencode/bin/")
                    || p.contains("/.local/bin/opencode")
                    || p.contains("/appdata/local/opencode/")
            });
            if !is_native {
                return None;
            }
            let upgrade_command = match platform {
                TargetPlatform::Windows => {
                    build_install_command(BuiltinDriver::OpenCode, TargetPlatform::Windows)
                }
                TargetPlatform::MacOs | TargetPlatform::Linux => CommandSpec {
                    program: bin_path.to_string(),
                    args: vec!["upgrade".into()],
                    env: Vec::new(),
                    prepend_path_dir,
                    display_summary: "Upgrade OpenCode via `opencode upgrade`".into(),
                    requires_node_npm: false,
                },
            };
            Some(ClassifiedInstallation {
                source: InstallSourceKind::CliSelfUpdate,
                recommended_action: RecommendedInstallAction::Upgrade,
                upgrade_command: Some(upgrade_command),
                manual_guidance: None,
                requires_node_version_check: false,
                anchor_bin_dir: None,
            })
        }
        BuiltinDriver::Pi => {
            let is_native = [norm_bin, norm_real]
                .iter()
                .any(|p| p.contains("/.local/bin/pi") || p.contains("/.pi/bin/pi"));
            if !is_native {
                return None;
            }
            Some(ClassifiedInstallation {
                source: InstallSourceKind::CliSelfUpdate,
                recommended_action: RecommendedInstallAction::Upgrade,
                upgrade_command: Some(CommandSpec {
                    program: bin_path.to_string(),
                    args: vec!["update".into()],
                    env: Vec::new(),
                    prepend_path_dir,
                    display_summary: "Upgrade Pi via `pi update`".into(),
                    requires_node_npm: false,
                }),
                manual_guidance: None,
                requires_node_version_check: false,
                anchor_bin_dir: None,
            })
        }
    }
}

/// Coordinates extracted from an official standalone Codex installation.
struct CodexStandaloneLayout {
    install_dir: String,
    codex_home: Option<String>,
}

/// Detects official standalone Codex layouts (`<CODEX_HOME>/packages/standalone/...` or Windows default).
fn detect_codex_standalone(bin_path: &str, real_target: &str) -> Option<CodexStandaloneLayout> {
    let install_dir = parent_dir_str(bin_path);
    if install_dir.is_empty() {
        return None;
    }
    let clean_real = strip_verbatim_prefix(real_target);
    let norm_real = clean_real.replace('\\', "/").to_ascii_lowercase();
    if let Some(idx) = norm_real.find("/packages/standalone/") {
        let home = &clean_real[..idx];
        if !home.is_empty() {
            return Some(CodexStandaloneLayout {
                install_dir,
                codex_home: Some(home.to_string()),
            });
        }
    }
    let norm_bin = normalize_for_match(bin_path);
    if norm_bin.contains("/programs/openai/codex/bin/") {
        return Some(CodexStandaloneLayout {
            install_dir,
            codex_home: None,
        });
    }
    None
}

/// Extracts `(brew_prefix, token)` from a Homebrew `Cellar` or `Caskroom` real path.
pub(crate) fn extract_brew_prefix_and_token(
    real_target: &str,
    marker: &str,
) -> Option<(String, String)> {
    let normalized = real_target.replace('\\', "/");
    let segments: Vec<&str> = normalized.split('/').collect();
    for (index, segment) in segments.iter().enumerate() {
        if segment.eq_ignore_ascii_case(marker) {
            let token = segments.get(index + 1).copied().filter(|s| !s.is_empty())?;
            let prefix = segments[..index].join("/");
            if prefix.is_empty() {
                return None;
            }
            return Some((prefix, token.to_string()));
        }
    }
    None
}

/// Returns whether either launcher or resolved path belongs to Bun's global directory.
pub(crate) fn is_bun_path(norm_bin: &str, norm_real: &str) -> bool {
    norm_bin.contains("/.bun/") || norm_real.contains("/.bun/")
}

/// Returns whether either launcher or resolved path belongs to `uv tool` managed directories.
pub(crate) fn is_uv_tool_path(norm_bin: &str, norm_real: &str) -> bool {
    [norm_bin, norm_real].iter().any(|p| {
        p.contains("/uv/tools/")
            || p.contains("/.local/share/uv/tools/")
            || p.contains("/appdata/roaming/uv/tools/")
    })
}

/// Returns whether either launcher or resolved path belongs to pnpm's global directory.
pub(crate) fn is_pnpm_path(norm_bin: &str, norm_real: &str, pnpm_home: Option<&str>) -> bool {
    if let Some(home) = pnpm_home.map(str::trim).filter(|s| !s.is_empty()) {
        let norm_home = format!("{}/", normalize_for_match(home).trim_end_matches('/'));
        if norm_bin.starts_with(&norm_home) || norm_real.starts_with(&norm_home) {
            return true;
        }
    }
    [norm_bin, norm_real].iter().any(|p| {
        p.contains("/pnpm/global/")
            || p.contains("/library/pnpm/")
            || p.contains("/.local/share/pnpm/")
            || p.contains("/appdata/local/pnpm/")
    })
}

/// Returns whether the installation lives in an npm global `node_modules` tree.
fn is_npm_global_path(driver: BuiltinDriver, norm_bin: &str, norm_real: &str) -> bool {
    let Some(pkg) = driver.npm_package() else {
        return false;
    };
    let pkg_marker = format!("/node_modules/{}/", pkg.to_ascii_lowercase());
    if norm_real.contains(&pkg_marker) || norm_bin.contains(&pkg_marker) {
        return true;
    }
    norm_real.contains("/node_modules/")
        || norm_bin.contains("/appdata/roaming/npm/")
        || norm_bin.contains("/.npm-global/bin/")
}

/// Wraps `ManualUpdateGuidance` into a `ManualOnly` `ClassifiedInstallation`.
fn manual_only(guidance: ManualUpdateGuidance) -> ClassifiedInstallation {
    ClassifiedInstallation {
        source: InstallSourceKind::ManualExternal,
        recommended_action: RecommendedInstallAction::ManualOnly,
        upgrade_command: None,
        manual_guidance: Some(guidance),
        requires_node_version_check: false,
        anchor_bin_dir: None,
    }
}

/// Produces a conservative manual command hint for unknown binary locations.
fn suggested_manual_command(driver: BuiltinDriver, bin_path: &str) -> String {
    match driver {
        BuiltinDriver::Claude => format!("{bin_path} update"),
        BuiltinDriver::Antigravity => format!("{bin_path} update"),
        BuiltinDriver::OpenCode => format!("{bin_path} upgrade"),
        BuiltinDriver::Codex => "npm install -g @openai/codex@latest".into(),
        BuiltinDriver::Pi => "npm install -g @earendil-works/pi-coding-agent@latest".into(),
    }
}

/// Normalizes a path string to forward slashes and ASCII lowercase for cross-platform matching.
pub(crate) fn normalize_for_match(path: &str) -> String {
    strip_verbatim_prefix(path)
        .replace('\\', "/")
        .to_ascii_lowercase()
}
