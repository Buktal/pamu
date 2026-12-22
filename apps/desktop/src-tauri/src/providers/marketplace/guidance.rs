//! Pure official-channel CLI command guidance builders for Pamu's 5 first-class providers
//! and validated official ACP Registry entries (ADR 0001). Never spawns background installers.

use pamu_agent_runtime::host_contracts::{
    AcpRegistryEntry, BuiltinDriver, CliCommandGuidance, CliGuidanceAction,
};
use pamu_provider_api::AcpDistributionKind;

/// Target operating system class for deterministic cross-platform command rendering.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[allow(dead_code)]
pub enum TargetPlatform {
    Windows,
    MacOs,
    Linux,
}

impl TargetPlatform {
    /// Returns the host compilation target platform.
    pub const fn current() -> Self {
        #[cfg(target_os = "windows")]
        {
            Self::Windows
        }
        #[cfg(target_os = "macos")]
        {
            Self::MacOs
        }
        #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
        {
            Self::Linux
        }
    }
}

/// Single source of truth for official provider documentation URLs shared by shell links and marketplace.
pub(crate) const fn builtin_provider_docs_url(driver: BuiltinDriver) -> &'static str {
    match driver {
        BuiltinDriver::Claude => "https://docs.anthropic.com/en/docs/claude-code/overview",
        BuiltinDriver::Codex => "https://developers.openai.com/codex/cli",
        BuiltinDriver::Antigravity => "https://antigravity.google/docs/cli/acp",
        BuiltinDriver::OpenCode => "https://opencode.ai/docs",
        BuiltinDriver::Pi => "https://github.com/badlogic/pi-mono",
    }
}

/// Resolves the allowlisted official documentation URL for a provider identifier, or `None` if unknown.
pub(crate) fn allowlisted_provider_docs_url(provider_id: &str) -> Option<&'static str> {
    BuiltinDriver::parse(provider_id)
        .ok()
        .map(builtin_provider_docs_url)
}

/// Returns the static description and official documentation URL for each built-in first-class provider.
pub fn builtin_marketplace_metadata(driver: BuiltinDriver) -> (&'static str, &'static str) {
    let description = match driver {
        BuiltinDriver::Claude => "Anthropic 官方编程智能体 CLI，支持原生 SDK 桥接与完整会话操作。",
        BuiltinDriver::Codex => {
            "OpenAI 官方编程智能体 CLI，支持 app-server 协议、多账号目录隔离与上下文注入。"
        }
        BuiltinDriver::Antigravity => {
            "Google Antigravity 专属 ACP 集成，支持隔离账号与多方式应用内认证。"
        }
        BuiltinDriver::OpenCode => "OpenCode 2.x 原生 HTTP/SSE 集成，支持本机托管与远端服务连接。",
        BuiltinDriver::Pi => "Pi 编程智能体 RPC 集成，内置权限审批扩展与原生会话恢复。",
    };
    (description, builtin_provider_docs_url(driver))
}

/// Builds read-only official-channel command guidance for one of the 5 built-in providers.
pub fn build_builtin_guidance(
    driver: BuiltinDriver,
    action: CliGuidanceAction,
    platform: TargetPlatform,
) -> CliCommandGuidance {
    let (_, docs_url) = builtin_marketplace_metadata(driver);
    let (channel_label, command, note) = match (driver, action, platform) {
        (BuiltinDriver::Claude, CliGuidanceAction::Install, TargetPlatform::Windows) => (
            "Official PowerShell Installer",
            Some("irm https://claude.ai/install.ps1 | iex".into()),
            "在用户终端执行官方 PowerShell 安装脚本，安装后系统终端与 Pamu 共用同一 claude CLI。",
        ),
        (BuiltinDriver::Claude, CliGuidanceAction::Install, _) => (
            "Official Shell Installer",
            Some("curl -fsSL https://claude.ai/install.sh | bash".into()),
            "在用户终端执行官方 Shell 安装脚本，安装后系统终端与 Pamu 共用同一 claude CLI。",
        ),
        (BuiltinDriver::Claude, CliGuidanceAction::Upgrade, _) => (
            "CLI Self-Update",
            Some("claude update".into()),
            "调用 Claude Code 官方自更新命令升级本机 CLI；如由外部包管理器安装请使用原包管理器升级。",
        ),
        (BuiltinDriver::Claude, CliGuidanceAction::Uninstall, _) => (
            "Official Documentation",
            Some("npm uninstall -g @anthropic-ai/claude-code".into()),
            "若通过 npm 全局安装可直接运行此命令卸载；若通过官方脚本或 Homebrew 安装请参照官方文档移除。",
        ),
        (BuiltinDriver::Codex, CliGuidanceAction::Install, _) => (
            "npm global",
            Some("npm install -g @openai/codex".into()),
            "通过 npm 全局安装官方 Codex CLI，安装后系统终端与 Pamu 共用同一入口。",
        ),
        (BuiltinDriver::Codex, CliGuidanceAction::Upgrade, _) => (
            "npm global",
            Some("npm install -g @openai/codex@latest".into()),
            "通过 npm 升级全局 Codex CLI 至最新版本；如通过 Homebrew 安装请使用 brew upgrade codex。",
        ),
        (BuiltinDriver::Codex, CliGuidanceAction::Uninstall, _) => (
            "npm global",
            Some("npm uninstall -g @openai/codex".into()),
            "在用户终端运行以卸载全局 npm 版 Codex CLI，此操作不会删除 Pamu 历史线程记录。",
        ),
        (
            BuiltinDriver::Antigravity,
            CliGuidanceAction::Install | CliGuidanceAction::Upgrade,
            TargetPlatform::Windows,
        ) => (
            "Official PowerShell Installer",
            Some("irm https://antigravity.google/cli/install.ps1 | iex".into()),
            "执行 Google Antigravity 官方 PowerShell 安装/更新脚本。",
        ),
        (
            BuiltinDriver::Antigravity,
            CliGuidanceAction::Install | CliGuidanceAction::Upgrade,
            _,
        ) => (
            "Official Shell Installer",
            Some("curl -fsSL https://antigravity.google/cli/install.sh | bash".into()),
            "执行 Google Antigravity 官方 Shell 安装/更新脚本。",
        ),
        (BuiltinDriver::Antigravity, CliGuidanceAction::Uninstall, _) => (
            "Official Documentation",
            None,
            "请参照 Google Antigravity 官方文档执行本机卸载；从 Pamu 移除实例不会卸载本机 CLI。",
        ),
        (BuiltinDriver::OpenCode | BuiltinDriver::Pi, _, _) => {
            return build_opencode_pi_guidance(driver, action, platform, docs_url);
        }
    };

    CliCommandGuidance {
        target_id: driver.as_str().to_string(),
        display_name: driver.display_name().to_string(),
        action,
        channel_label: channel_label.to_string(),
        command,
        docs_url: Some(docs_url.to_string()),
        note: note.to_string(),
    }
}

/// Builds read-only official-channel command guidance for OpenCode 2.x and Pi drivers.
fn build_opencode_pi_guidance(
    driver: BuiltinDriver,
    action: CliGuidanceAction,
    platform: TargetPlatform,
    docs_url: &str,
) -> CliCommandGuidance {
    let (channel_label, command, note) = match (driver, action, platform) {
        (BuiltinDriver::OpenCode, CliGuidanceAction::Install, TargetPlatform::Windows) => (
            "Official PowerShell Installer",
            Some("irm https://opencode.ai/install.ps1 | iex".into()),
            "通过官方 PowerShell 渠道安装 OpenCode 2.x CLI（也可使用 npm install -g opencode-ai@latest）。",
        ),
        (BuiltinDriver::OpenCode, CliGuidanceAction::Install, _) => (
            "Official Shell Installer",
            Some("curl -fsSL https://opencode.ai/install | bash".into()),
            "通过官方 Shell 渠道安装 OpenCode 2.x CLI（也可使用 npm install -g opencode-ai@latest）。",
        ),
        (BuiltinDriver::OpenCode, CliGuidanceAction::Upgrade, _) => (
            "OpenCode CLI",
            Some("opencode upgrade".into()),
            "使用 OpenCode 2.x 官方自更新命令升级；若当前仍为 1.x，请重新运行官方安装命令或 npm install -g opencode-ai@latest。",
        ),
        (BuiltinDriver::OpenCode, CliGuidanceAction::Uninstall, _) => (
            "npm global",
            Some("npm uninstall -g opencode-ai".into()),
            "若通过 npm 安装可运行此命令卸载；若通过官方脚本或 Homebrew 安装请参照官方文档移除。",
        ),
        (BuiltinDriver::Pi, CliGuidanceAction::Install, _) => (
            "npm global",
            Some("npm install -g @earendil-works/pi-coding-agent".into()),
            "通过 npm 全局安装官方 Pi CLI，安装后即可在 Pamu 中直接复用。",
        ),
        (BuiltinDriver::Pi, CliGuidanceAction::Upgrade, _) => (
            "npm global",
            Some("npm install -g @earendil-works/pi-coding-agent@latest".into()),
            "通过 npm 升级全局 Pi CLI 至最新版本。",
        ),
        (BuiltinDriver::Pi, CliGuidanceAction::Uninstall, _) => (
            "npm global",
            Some("npm uninstall -g @earendil-works/pi-coding-agent".into()),
            "在用户终端运行以卸载全局 npm 版 Pi CLI，此操作不会影响 Pamu 已保存的历史线程。",
        ),
        _ => unreachable!("only OpenCode and Pi route into build_opencode_pi_guidance"),
    };

    CliCommandGuidance {
        target_id: driver.as_str().to_string(),
        display_name: driver.display_name().to_string(),
        action,
        channel_label: channel_label.to_string(),
        command,
        docs_url: Some(docs_url.to_string()),
        note: note.to_string(),
    }
}

/// Strips any pinned `@version` or `@tag` suffix from an npm package spec, preserving `@scope/`.
fn strip_npm_package_version(spec: &str) -> &str {
    let trimmed = spec.trim();
    let after_scope = trimmed.strip_prefix('@').map_or(trimmed, |rest| {
        rest.split_once('/').map_or(rest, |(_, pkg)| pkg)
    });
    if let Some((pkg_part, _)) = after_scope.split_once('@')
        && !pkg_part.is_empty()
    {
        let cut = trimmed.len() - after_scope.len() + pkg_part.len();
        return &trimmed[..cut];
    }
    trimmed
}

/// Strips any PEP 508 version specifier or direct `@` reference suffix from a uv package spec.
fn strip_uv_package_version(spec: &str) -> &str {
    let trimmed = spec.trim();
    trimmed
        .find(['=', '>', '<', '~', '!', '@', ';'])
        .filter(|&idx| idx > 0)
        .map_or(trimmed, |idx| trimmed[..idx].trim_end())
}

/// Builds read-only official-channel command guidance for one validated official ACP Registry entry.
pub fn build_registry_guidance(
    entry: &AcpRegistryEntry,
    action: CliGuidanceAction,
) -> CliCommandGuidance {
    let docs_url = entry.website.clone().or_else(|| entry.repository.clone());
    match entry.preferred_distribution {
        Some(AcpDistributionKind::Npx) => {
            if let Some(npx) = &entry.distribution.npx {
                let pkg = npx.package.trim();
                let base_pkg = strip_npm_package_version(pkg);
                let (command, note) = match action {
                    CliGuidanceAction::Install => (
                        format!("npm install -g {pkg}"),
                        "通过 npm 全局安装官方 ACP Registry 发布的 Node.js 套件，安装后可一键加入 Pamu。",
                    ),
                    CliGuidanceAction::Upgrade => (
                        format!("npm install -g {base_pkg}@latest"),
                        "通过 npm 将该 ACP Agent 升级至最新版本。",
                    ),
                    CliGuidanceAction::Uninstall => (
                        format!("npm uninstall -g {base_pkg}"),
                        "在用户终端卸载全局 npm 套件；仅移除 Pamu 实例配置不会卸载本机 CLI。",
                    ),
                };
                return CliCommandGuidance {
                    target_id: entry.id.clone(),
                    display_name: entry.name.clone(),
                    action,
                    channel_label: "npm / npx".into(),
                    command: Some(command),
                    docs_url,
                    note: note.into(),
                };
            }
        }
        Some(AcpDistributionKind::Uvx) => {
            if let Some(uvx) = &entry.distribution.uvx {
                let pkg = uvx.package.trim();
                let base_pkg = strip_uv_package_version(pkg);
                let (command, note) = match action {
                    CliGuidanceAction::Install => (
                        format!("uv tool install {pkg}"),
                        "通过 uv tool 安装官方 ACP Registry 发布的 Python 工具，安装后系统终端与 Pamu 共享。",
                    ),
                    CliGuidanceAction::Upgrade => (
                        format!("uv tool upgrade {base_pkg}"),
                        "通过 uv tool 将该 ACP Agent 升级至最新版本。",
                    ),
                    CliGuidanceAction::Uninstall => (
                        format!("uv tool uninstall {base_pkg}"),
                        "在用户终端通过 uv tool 卸载本机 CLI；仅移除 Pamu 实例配置不会卸载本机 CLI。",
                    ),
                };
                return CliCommandGuidance {
                    target_id: entry.id.clone(),
                    display_name: entry.name.clone(),
                    action,
                    channel_label: "uv tool".into(),
                    command: Some(command),
                    docs_url,
                    note: note.into(),
                };
            }
        }
        Some(AcpDistributionKind::Binary) | None => {}
    }

    CliCommandGuidance {
        target_id: entry.id.clone(),
        display_name: entry.name.clone(),
        action,
        channel_label: "Official Website".into(),
        command: None,
        docs_url,
        note: "该智能体仅提供官方独立二进制分发，请前往官网安装、升级或卸载后点击重新检测。".into(),
    }
}

/// Reports whether an ACP Registry entry exposes an official CLI install command matching
/// [`build_registry_guidance`]'s preferred distribution branch (vs website-only binary).
pub fn registry_has_cli_command(entry: &AcpRegistryEntry) -> bool {
    match entry.preferred_distribution {
        Some(AcpDistributionKind::Npx) => entry.distribution.npx.is_some(),
        Some(AcpDistributionKind::Uvx) => entry.distribution.uvx.is_some(),
        Some(AcpDistributionKind::Binary) | None => false,
    }
}
