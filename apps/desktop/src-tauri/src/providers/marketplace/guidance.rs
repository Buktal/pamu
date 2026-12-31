//! Pure official-channel CLI command guidance builders for Pamu's 5 first-class providers
//! and validated official ACP Registry entries (ADR 0001). Never spawns background installers.

use pamu_agent_runtime::{
    host_contracts::{
        AcpRegistryEntry, BuiltinProvider, CliCommandGuidance, CliGuidanceAction,
        CliGuidanceChannelKind, CliGuidanceTemplateKind,
    },
    terminal::{SetupCommandSpec, SetupShellKind, SetupTerminalAction, validate_setup_command},
};
use pamu_provider_api::AcpDistributionKind;

/// Single source of truth for built-in CLI interactive login commands mirroring
/// `apps/desktop/ui/features/providers/providerDescriptorUi.ts`.
pub const fn builtin_login_command(provider: BuiltinProvider) -> &'static str {
    match provider {
        BuiltinProvider::Claude => "claude auth login",
        BuiltinProvider::Codex => "codex login",
        BuiltinProvider::Antigravity => "agy acp --login",
        BuiltinProvider::OpenCode => "opencode auth login",
        BuiltinProvider::Pi => "pi",
    }
}

/// Resolves and validates the official-channel install, upgrade, or login command for a built-in provider.
pub fn resolve_builtin_setup_command(
    provider: BuiltinProvider,
    action: SetupTerminalAction,
    platform: TargetPlatform,
) -> Result<SetupCommandSpec, String> {
    let default_shell_kind = if platform == TargetPlatform::Windows {
        SetupShellKind::PowerShell
    } else {
        SetupShellKind::PosixSh
    };
    let (command, shell_kind) = match action {
        SetupTerminalAction::Install => {
            let guidance = build_builtin_guidance(provider, CliGuidanceAction::Install, platform);
            let cmd = guidance.command.ok_or_else(|| {
                format!(
                    "No official install command available for {}",
                    provider.display_name()
                )
            })?;
            let kind = if guidance.channel_kind == CliGuidanceChannelKind::OfficialPowerShell {
                SetupShellKind::PowerShell
            } else {
                default_shell_kind
            };
            (cmd, kind)
        }
        SetupTerminalAction::Upgrade => {
            let guidance = build_builtin_guidance(provider, CliGuidanceAction::Upgrade, platform);
            let cmd = guidance.command.ok_or_else(|| {
                format!(
                    "No official upgrade command available for {}",
                    provider.display_name()
                )
            })?;
            let kind = if guidance.channel_kind == CliGuidanceChannelKind::OfficialPowerShell {
                SetupShellKind::PowerShell
            } else {
                default_shell_kind
            };
            (cmd, kind)
        }
        SetupTerminalAction::Login => (
            builtin_login_command(provider).to_string(),
            default_shell_kind,
        ),
    };

    if !validate_setup_command(&command) {
        return Err(format!(
            "Resolved setup command for {} contains disallowed control characters",
            provider.display_name()
        ));
    }

    Ok(SetupCommandSpec {
        command,
        shell_kind,
    })
}

/// Target operating system class for deterministic cross-platform command rendering.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TargetPlatform {
    Windows,
    MacOs,
    Linux,
}

impl TargetPlatform {
    /// Resolves a `std::env::consts::OS` identifier to its target platform class.
    pub const fn from_os(os: &str) -> Self {
        match os.as_bytes() {
            b"windows" => Self::Windows,
            b"macos" => Self::MacOs,
            _ => Self::Linux,
        }
    }

    /// Returns the host compilation target platform.
    pub const fn current() -> Self {
        Self::from_os(std::env::consts::OS)
    }
}

/// Single source of truth for official provider documentation URLs shared by shell links and marketplace.
pub(crate) const fn builtin_provider_docs_url(provider: BuiltinProvider) -> &'static str {
    match provider {
        BuiltinProvider::Claude => "https://docs.anthropic.com/en/docs/claude-code/overview",
        BuiltinProvider::Codex => "https://developers.openai.com/codex/cli",
        BuiltinProvider::Antigravity => "https://antigravity.google/docs/cli/acp",
        BuiltinProvider::OpenCode => "https://opencode.ai/docs",
        BuiltinProvider::Pi => "https://github.com/badlogic/pi-mono",
    }
}

/// Resolves the allowlisted official documentation URL for a provider identifier, or `None` if unknown.
pub(crate) fn allowlisted_provider_docs_url(provider_id: &str) -> Option<&'static str> {
    BuiltinProvider::parse(provider_id)
        .ok()
        .map(builtin_provider_docs_url)
}

/// Returns the static English metadata description and official documentation URL for each built-in provider.
pub fn builtin_marketplace_metadata(provider: BuiltinProvider) -> (&'static str, &'static str) {
    let description = match provider {
        BuiltinProvider::Claude => {
            "Anthropic official coding agent CLI with native SDK bridge and full session operations."
        }
        BuiltinProvider::Codex => {
            "OpenAI official coding agent CLI with app-server protocol, isolated profiles, and context injection."
        }
        BuiltinProvider::Antigravity => {
            "Google Antigravity dedicated ACP integration with isolated accounts and in-app authentication."
        }
        BuiltinProvider::OpenCode => {
            "OpenCode 2.x native HTTP/SSE integration supporting managed local and remote servers."
        }
        BuiltinProvider::Pi => {
            "Pi coding agent RPC integration with built-in permission approval and native session resume."
        }
    };
    (description, builtin_provider_docs_url(provider))
}

/// Builds read-only official-channel command guidance for one of the 5 built-in providers.
pub fn build_builtin_guidance(
    provider: BuiltinProvider,
    action: CliGuidanceAction,
    platform: TargetPlatform,
) -> CliCommandGuidance {
    let (_, docs_url) = builtin_marketplace_metadata(provider);
    let (channel_kind, template_kind, prerequisite_tool, command) =
        match (provider, action, platform) {
            (BuiltinProvider::Claude, CliGuidanceAction::Install, TargetPlatform::Windows) => (
                CliGuidanceChannelKind::OfficialPowerShell,
                CliGuidanceTemplateKind::ClaudeInstallPowerShell,
                None,
                Some("irm https://claude.ai/install.ps1 | iex".into()),
            ),
            (BuiltinProvider::Claude, CliGuidanceAction::Install, _) => (
                CliGuidanceChannelKind::OfficialShell,
                CliGuidanceTemplateKind::ClaudeInstallShell,
                None,
                Some("curl -fsSL https://claude.ai/install.sh | bash".into()),
            ),
            (BuiltinProvider::Claude, CliGuidanceAction::Upgrade, _) => (
                CliGuidanceChannelKind::CliSelfUpdate,
                CliGuidanceTemplateKind::ClaudeUpgrade,
                None,
                Some("claude update".into()),
            ),
            (BuiltinProvider::Claude, CliGuidanceAction::Uninstall, _) => (
                CliGuidanceChannelKind::OfficialDocs,
                CliGuidanceTemplateKind::ClaudeUninstall,
                Some("npm".into()),
                Some("npm uninstall -g @anthropic-ai/claude-code".into()),
            ),
            (BuiltinProvider::Codex, CliGuidanceAction::Install, _) => (
                CliGuidanceChannelKind::NpmGlobal,
                CliGuidanceTemplateKind::CodexInstall,
                Some("npm".into()),
                Some("npm install -g @openai/codex".into()),
            ),
            (BuiltinProvider::Codex, CliGuidanceAction::Upgrade, _) => (
                CliGuidanceChannelKind::NpmGlobal,
                CliGuidanceTemplateKind::CodexUpgrade,
                Some("npm".into()),
                Some("npm install -g @openai/codex@latest".into()),
            ),
            (BuiltinProvider::Codex, CliGuidanceAction::Uninstall, _) => (
                CliGuidanceChannelKind::NpmGlobal,
                CliGuidanceTemplateKind::CodexUninstall,
                Some("npm".into()),
                Some("npm uninstall -g @openai/codex".into()),
            ),
            (
                BuiltinProvider::Antigravity,
                CliGuidanceAction::Install | CliGuidanceAction::Upgrade,
                TargetPlatform::Windows,
            ) => (
                CliGuidanceChannelKind::OfficialPowerShell,
                CliGuidanceTemplateKind::AntigravityInstallPowerShell,
                None,
                Some("irm https://antigravity.google/cli/install.ps1 | iex".into()),
            ),
            (
                BuiltinProvider::Antigravity,
                CliGuidanceAction::Install | CliGuidanceAction::Upgrade,
                _,
            ) => (
                CliGuidanceChannelKind::OfficialShell,
                CliGuidanceTemplateKind::AntigravityInstallShell,
                None,
                Some("curl -fsSL https://antigravity.google/cli/install.sh | bash".into()),
            ),
            (BuiltinProvider::Antigravity, CliGuidanceAction::Uninstall, _) => (
                CliGuidanceChannelKind::OfficialDocs,
                CliGuidanceTemplateKind::AntigravityUninstall,
                None,
                None,
            ),
            (BuiltinProvider::OpenCode | BuiltinProvider::Pi, _, _) => {
                return build_opencode_pi_guidance(provider, action, platform, docs_url);
            }
        };

    CliCommandGuidance {
        target_id: provider.as_str().to_string(),
        display_name: provider.display_name().to_string(),
        action,
        channel_kind,
        template_kind,
        prerequisite_tool,
        command,
        docs_url: Some(docs_url.to_string()),
    }
}

/// Builds read-only official-channel command guidance for OpenCode 2.x and Pi providers.
fn build_opencode_pi_guidance(
    provider: BuiltinProvider,
    action: CliGuidanceAction,
    platform: TargetPlatform,
    docs_url: &str,
) -> CliCommandGuidance {
    let (channel_kind, template_kind, prerequisite_tool, command) =
        match (provider, action, platform) {
            (BuiltinProvider::OpenCode, CliGuidanceAction::Install, TargetPlatform::Windows) => (
                CliGuidanceChannelKind::OfficialPowerShell,
                CliGuidanceTemplateKind::OpenCodeInstallPowerShell,
                None,
                Some("irm https://opencode.ai/install.ps1 | iex".into()),
            ),
            (BuiltinProvider::OpenCode, CliGuidanceAction::Install, _) => (
                CliGuidanceChannelKind::OfficialShell,
                CliGuidanceTemplateKind::OpenCodeInstallShell,
                None,
                Some("curl -fsSL https://opencode.ai/install | bash".into()),
            ),
            (BuiltinProvider::OpenCode, CliGuidanceAction::Upgrade, _) => (
                CliGuidanceChannelKind::OpenCodeCli,
                CliGuidanceTemplateKind::OpenCodeUpgrade,
                None,
                Some("opencode upgrade".into()),
            ),
            (BuiltinProvider::OpenCode, CliGuidanceAction::Uninstall, _) => (
                CliGuidanceChannelKind::NpmGlobal,
                CliGuidanceTemplateKind::OpenCodeUninstall,
                Some("npm".into()),
                Some("npm uninstall -g opencode-ai".into()),
            ),
            (BuiltinProvider::Pi, CliGuidanceAction::Install, _) => (
                CliGuidanceChannelKind::NpmGlobal,
                CliGuidanceTemplateKind::PiInstall,
                Some("npm".into()),
                Some("npm install -g @earendil-works/pi-coding-agent".into()),
            ),
            (BuiltinProvider::Pi, CliGuidanceAction::Upgrade, _) => (
                CliGuidanceChannelKind::NpmGlobal,
                CliGuidanceTemplateKind::PiUpgrade,
                Some("npm".into()),
                Some("npm install -g @earendil-works/pi-coding-agent@latest".into()),
            ),
            (BuiltinProvider::Pi, CliGuidanceAction::Uninstall, _) => (
                CliGuidanceChannelKind::NpmGlobal,
                CliGuidanceTemplateKind::PiUninstall,
                Some("npm".into()),
                Some("npm uninstall -g @earendil-works/pi-coding-agent".into()),
            ),
            _ => unreachable!("only OpenCode and Pi route into build_opencode_pi_guidance"),
        };

    CliCommandGuidance {
        target_id: provider.as_str().to_string(),
        display_name: provider.display_name().to_string(),
        action,
        channel_kind,
        template_kind,
        prerequisite_tool,
        command,
        docs_url: Some(docs_url.to_string()),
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
                let (template_kind, command) = match action {
                    CliGuidanceAction::Install => (
                        CliGuidanceTemplateKind::RegistryNpxInstall,
                        format!("npm install -g {pkg}"),
                    ),
                    CliGuidanceAction::Upgrade => (
                        CliGuidanceTemplateKind::RegistryNpxUpgrade,
                        format!("npm install -g {base_pkg}@latest"),
                    ),
                    CliGuidanceAction::Uninstall => (
                        CliGuidanceTemplateKind::RegistryNpxUninstall,
                        format!("npm uninstall -g {base_pkg}"),
                    ),
                };
                return CliCommandGuidance {
                    target_id: entry.id.clone(),
                    display_name: entry.name.clone(),
                    action,
                    channel_kind: CliGuidanceChannelKind::NpmNpx,
                    template_kind,
                    prerequisite_tool: Some("npm".into()),
                    command: Some(command),
                    docs_url,
                };
            }
        }
        Some(AcpDistributionKind::Uvx) => {
            if let Some(uvx) = &entry.distribution.uvx {
                let pkg = uvx.package.trim();
                let base_pkg = strip_uv_package_version(pkg);
                let (template_kind, command) = match action {
                    CliGuidanceAction::Install => (
                        CliGuidanceTemplateKind::RegistryUvxInstall,
                        format!("uv tool install {pkg}"),
                    ),
                    CliGuidanceAction::Upgrade => (
                        CliGuidanceTemplateKind::RegistryUvxUpgrade,
                        format!("uv tool upgrade {base_pkg}"),
                    ),
                    CliGuidanceAction::Uninstall => (
                        CliGuidanceTemplateKind::RegistryUvxUninstall,
                        format!("uv tool uninstall {base_pkg}"),
                    ),
                };
                return CliCommandGuidance {
                    target_id: entry.id.clone(),
                    display_name: entry.name.clone(),
                    action,
                    channel_kind: CliGuidanceChannelKind::UvTool,
                    template_kind,
                    prerequisite_tool: Some("uv".into()),
                    command: Some(command),
                    docs_url,
                };
            }
        }
        Some(AcpDistributionKind::Binary) | None => {}
    }

    CliCommandGuidance {
        target_id: entry.id.clone(),
        display_name: entry.name.clone(),
        action,
        channel_kind: CliGuidanceChannelKind::OfficialWebsite,
        template_kind: CliGuidanceTemplateKind::RegistryBinaryWebsite,
        prerequisite_tool: None,
        command: None,
        docs_url,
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
