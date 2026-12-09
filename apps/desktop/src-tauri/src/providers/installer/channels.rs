//! Official per-platform primary install channels and PowerShell/POSIX command builders
//! for all five built-in providers (`claude`, `codex`, `antigravity`, `opencode`, `pi`).
//!
//! Unix script channels always download to a `mktemp` file before executing (avoiding silent
//! `curl | sh` failures), and Windows PowerShell channels always use UTF-16LE `-EncodedCommand`.

use pamu_provider_api::util::encode_base64;

use pamu_agent_runtime::host_contracts::BuiltinDriver;

/// Target operating system class used for deterministic cross-platform command construction.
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

/// Concrete command specification ready for controlled execution by `installer::process`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CommandSpec {
    pub program: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub prepend_path_dir: Option<String>,
    pub display_summary: String,
    pub requires_node_npm: bool,
}

/// Official install script URLs per built-in provider.
const CLAUDE_INSTALL_SH: &str = "https://claude.ai/install.sh";
const CLAUDE_INSTALL_PS1: &str = "https://claude.ai/install.ps1";
const ANTIGRAVITY_INSTALL_SH: &str = "https://antigravity.google/cli/install.sh";
const ANTIGRAVITY_INSTALL_PS1: &str = "https://antigravity.google/cli/install.ps1";
const CODEX_INSTALL_SH: &str = "https://chatgpt.com/codex/install.sh";
const CODEX_INSTALL_PS1: &str = "https://chatgpt.com/codex/install.ps1";
const OPENCODE_INSTALL_SH: &str = "https://opencode.ai/install";
const OPENCODE_INSTALL_PS1: &str = "https://opencode.ai/install.ps1";

/// Encodes a PowerShell script as UTF-16LE Base64 for `-EncodedCommand`.
pub fn powershell_encoded_command(script: &str) -> String {
    let mut bytes = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    encode_base64(&bytes)
}

/// Wraps a PowerShell script in a non-interactive, profile-free `-EncodedCommand` invocation.
pub fn build_powershell_script_command(
    script: &str,
    env: Vec<(String, String)>,
    display_summary: impl Into<String>,
) -> CommandSpec {
    CommandSpec {
        program: "powershell.exe".into(),
        args: vec![
            "-NoProfile".into(),
            "-NonInteractive".into(),
            "-ExecutionPolicy".into(),
            "Bypass".into(),
            "-EncodedCommand".into(),
            powershell_encoded_command(script),
        ],
        env,
        prepend_path_dir: None,
        display_summary: display_summary.into(),
        requires_node_npm: false,
    }
}

/// Downloads an official Unix install script to a temporary file via `curl -fsSL`, executes it
/// with `interpreter` (`bash` or `sh`), cleans up the temp file, and preserves its exit status.
pub fn build_unix_temp_script_command(
    url: &str,
    interpreter: &str,
    env: Vec<(String, String)>,
    display_summary: impl Into<String>,
) -> CommandSpec {
    let script = format!(
        "tmp=$(mktemp) && curl -fsSL {url} -o \"$tmp\" && {interpreter} \"$tmp\"; status=$?; rm -f \"$tmp\"; exit $status"
    );
    CommandSpec {
        program: "bash".into(),
        args: vec!["-c".into(), script],
        env,
        prepend_path_dir: None,
        display_summary: display_summary.into(),
        requires_node_npm: false,
    }
}

/// Returns the human-readable primary installation channel label for UI inspection plans.
pub fn install_channel_label(driver: BuiltinDriver, platform: TargetPlatform) -> &'static str {
    match (driver, platform) {
        (BuiltinDriver::Pi, _) => "npm global",
        (BuiltinDriver::Claude, TargetPlatform::Windows) => "Official PowerShell Installer",
        (BuiltinDriver::Claude, _) => "Official Shell Installer",
        (BuiltinDriver::Antigravity, TargetPlatform::Windows) => "Official PowerShell Installer",
        (BuiltinDriver::Antigravity, _) => "Official Shell Installer",
        (BuiltinDriver::Codex, TargetPlatform::Windows) => "Official PowerShell Installer",
        (BuiltinDriver::Codex, _) => "Official Shell Installer",
        (BuiltinDriver::OpenCode, TargetPlatform::Windows) => "Official PowerShell Installer",
        (BuiltinDriver::OpenCode, _) => "Official Shell Installer",
    }
}

/// Builds the official primary installation command for `driver` on `platform`.
pub fn build_install_command(driver: BuiltinDriver, platform: TargetPlatform) -> CommandSpec {
    match driver {
        BuiltinDriver::Claude => match platform {
            TargetPlatform::Windows => build_powershell_script_command(
                &format!("irm {CLAUDE_INSTALL_PS1} | iex"),
                Vec::new(),
                "Install Claude Code via official PowerShell installer",
            ),
            TargetPlatform::MacOs | TargetPlatform::Linux => build_unix_temp_script_command(
                CLAUDE_INSTALL_SH,
                "bash",
                Vec::new(),
                "Install Claude Code via official shell installer",
            ),
        },
        BuiltinDriver::Antigravity => match platform {
            TargetPlatform::Windows => build_powershell_script_command(
                &format!("irm {ANTIGRAVITY_INSTALL_PS1} | iex"),
                Vec::new(),
                "Install Google Antigravity via official PowerShell installer",
            ),
            TargetPlatform::MacOs | TargetPlatform::Linux => build_unix_temp_script_command(
                ANTIGRAVITY_INSTALL_SH,
                "bash",
                Vec::new(),
                "Install Google Antigravity via official shell installer",
            ),
        },
        BuiltinDriver::Codex => match platform {
            TargetPlatform::Windows => build_powershell_script_command(
                &format!("$env:CODEX_NON_INTERACTIVE = '1'; irm {CODEX_INSTALL_PS1} | iex"),
                vec![("CODEX_NON_INTERACTIVE".into(), "1".into())],
                "Install Codex via official PowerShell installer",
            ),
            TargetPlatform::MacOs | TargetPlatform::Linux => build_unix_temp_script_command(
                CODEX_INSTALL_SH,
                "sh",
                vec![("CODEX_NON_INTERACTIVE".into(), "1".into())],
                "Install Codex via official shell installer",
            ),
        },
        BuiltinDriver::OpenCode => match platform {
            TargetPlatform::Windows => build_powershell_script_command(
                &format!("irm {OPENCODE_INSTALL_PS1} | iex"),
                Vec::new(),
                "Install OpenCode via official PowerShell installer",
            ),
            TargetPlatform::MacOs | TargetPlatform::Linux => build_unix_temp_script_command(
                OPENCODE_INSTALL_SH,
                "bash",
                Vec::new(),
                "Install OpenCode via official shell installer",
            ),
        },
        BuiltinDriver::Pi => build_npm_global_install_command(
            "@earendil-works/pi-coding-agent",
            platform,
            None,
            "Install Pi via npm global",
        ),
    }
}

/// Builds a Codex standalone in-place upgrade command by re-running the official installer anchored
/// to `install_dir` (and optional `codex_home`), avoiding the silent-success bug in `codex update`.
pub fn build_codex_standalone_upgrade_command(
    install_dir: &str,
    codex_home: Option<&str>,
    platform: TargetPlatform,
) -> CommandSpec {
    let mut env = vec![
        ("CODEX_NON_INTERACTIVE".into(), "1".into()),
        ("CODEX_INSTALL_DIR".into(), install_dir.to_string()),
    ];
    if let Some(home) = codex_home {
        env.push(("CODEX_HOME".into(), home.to_string()));
    }
    match platform {
        TargetPlatform::Windows => {
            let quote = |value: &str| value.replace('\'', "''");
            let mut script = format!(
                "$env:CODEX_NON_INTERACTIVE = '1'; $env:CODEX_INSTALL_DIR = '{}'; ",
                quote(install_dir)
            );
            if let Some(home) = codex_home {
                script.push_str(&format!("$env:CODEX_HOME = '{}'; ", quote(home)));
            }
            script.push_str(&format!("irm {CODEX_INSTALL_PS1} | iex"));
            build_powershell_script_command(
                &script,
                env,
                "Upgrade Codex standalone installation via official installer",
            )
        }
        TargetPlatform::MacOs | TargetPlatform::Linux => build_unix_temp_script_command(
            CODEX_INSTALL_SH,
            "sh",
            env,
            "Upgrade Codex standalone installation via official installer",
        ),
    }
}

/// Builds an npm global install/upgrade command anchored to an explicit `npm` path when available.
pub fn build_npm_global_install_command(
    package: &str,
    platform: TargetPlatform,
    npm_executable: Option<&str>,
    display_summary: impl Into<String>,
) -> CommandSpec {
    let program = npm_executable
        .map(str::to_string)
        .unwrap_or_else(|| match platform {
            TargetPlatform::Windows => "npm.cmd".into(),
            TargetPlatform::MacOs | TargetPlatform::Linux => "npm".into(),
        });
    let prepend_path_dir = npm_executable.and_then(|exe| {
        let dir = parent_dir_str(exe);
        (!dir.is_empty()).then_some(dir)
    });
    CommandSpec {
        program,
        args: vec!["install".into(), "-g".into(), format!("{package}@latest")],
        env: Vec::new(),
        prepend_path_dir,
        display_summary: display_summary.into(),
        requires_node_npm: true,
    }
}

/// Builds a pnpm global upgrade command anchored to an explicit `pnpm` path when available.
pub fn build_pnpm_global_upgrade_command(
    package: &str,
    platform: TargetPlatform,
    pnpm_executable: Option<&str>,
) -> CommandSpec {
    let program = pnpm_executable
        .map(str::to_string)
        .unwrap_or_else(|| match platform {
            TargetPlatform::Windows => "pnpm.cmd".into(),
            TargetPlatform::MacOs | TargetPlatform::Linux => "pnpm".into(),
        });
    let prepend_path_dir = pnpm_executable.and_then(|exe| {
        let dir = parent_dir_str(exe);
        (!dir.is_empty()).then_some(dir)
    });
    CommandSpec {
        program,
        args: vec!["add".into(), "-g".into(), format!("{package}@latest")],
        env: Vec::new(),
        prepend_path_dir,
        display_summary: format!("Upgrade {package} via pnpm global"),
        requires_node_npm: true,
    }
}

/// Builds a bun global upgrade command anchored to an explicit `bun` path when available.
pub fn build_bun_global_upgrade_command(
    package: &str,
    platform: TargetPlatform,
    bun_executable: Option<&str>,
) -> CommandSpec {
    let program = bun_executable
        .map(str::to_string)
        .unwrap_or_else(|| match platform {
            TargetPlatform::Windows => "bun.exe".into(),
            TargetPlatform::MacOs | TargetPlatform::Linux => "bun".into(),
        });
    let prepend_path_dir = bun_executable.and_then(|exe| {
        let dir = parent_dir_str(exe);
        (!dir.is_empty()).then_some(dir)
    });
    CommandSpec {
        program,
        args: vec!["add".into(), "-g".into(), format!("{package}@latest")],
        env: Vec::new(),
        prepend_path_dir,
        display_summary: format!("Upgrade {package} via bun global"),
        requires_node_npm: false,
    }
}

/// Builds a macOS Homebrew formula or cask upgrade command anchored to `<prefix>/bin/brew`.
pub fn build_homebrew_upgrade_command(
    brew_executable: &str,
    token: &str,
    is_cask: bool,
) -> CommandSpec {
    let prepend_path_dir = {
        let dir = parent_dir_str(brew_executable);
        (!dir.is_empty()).then_some(dir)
    };
    let args = if is_cask {
        vec!["upgrade".into(), "--cask".into(), token.to_string()]
    } else {
        vec!["upgrade".into(), token.to_string()]
    };
    CommandSpec {
        program: brew_executable.to_string(),
        args,
        env: Vec::new(),
        prepend_path_dir,
        display_summary: if is_cask {
            format!("Upgrade {token} via Homebrew Cask")
        } else {
            format!("Upgrade {token} via Homebrew Formula")
        },
        requires_node_npm: false,
    }
}

/// Builds a `uv tool install <package>` command targeting the user's global uv tool environment.
pub fn build_uv_tool_install_command(
    package: &str,
    platform: TargetPlatform,
    uv_executable: Option<&str>,
) -> CommandSpec {
    let program = uv_executable
        .map(str::to_string)
        .unwrap_or_else(|| match platform {
            TargetPlatform::Windows => "uv.exe".into(),
            TargetPlatform::MacOs | TargetPlatform::Linux => "uv".into(),
        });
    let prepend_path_dir = uv_executable.and_then(|exe| {
        let dir = parent_dir_str(exe);
        (!dir.is_empty()).then_some(dir)
    });
    CommandSpec {
        program,
        args: vec!["tool".into(), "install".into(), package.to_string()],
        env: Vec::new(),
        prepend_path_dir,
        display_summary: format!("Install {package} via uv tool"),
        requires_node_npm: false,
    }
}

/// Builds a `uv tool upgrade <package>` command for in-place upgrades of uv-managed CLIs.
pub fn build_uv_tool_upgrade_command(
    package: &str,
    platform: TargetPlatform,
    uv_executable: Option<&str>,
) -> CommandSpec {
    let program = uv_executable
        .map(str::to_string)
        .unwrap_or_else(|| match platform {
            TargetPlatform::Windows => "uv.exe".into(),
            TargetPlatform::MacOs | TargetPlatform::Linux => "uv".into(),
        });
    let prepend_path_dir = uv_executable.and_then(|exe| {
        let dir = parent_dir_str(exe);
        (!dir.is_empty()).then_some(dir)
    });
    CommandSpec {
        program,
        args: vec!["tool".into(), "upgrade".into(), package.to_string()],
        env: Vec::new(),
        prepend_path_dir,
        display_summary: format!("Upgrade {package} via uv tool"),
        requires_node_npm: false,
    }
}

/// Builds an `npm uninstall -g <package>` command preserving user configuration files.
pub fn build_npm_global_uninstall_command(
    package: &str,
    platform: TargetPlatform,
    npm_executable: Option<&str>,
) -> CommandSpec {
    let program = npm_executable
        .map(str::to_string)
        .unwrap_or_else(|| match platform {
            TargetPlatform::Windows => "npm.cmd".into(),
            TargetPlatform::MacOs | TargetPlatform::Linux => "npm".into(),
        });
    let prepend_path_dir = npm_executable.and_then(|exe| {
        let dir = parent_dir_str(exe);
        (!dir.is_empty()).then_some(dir)
    });
    CommandSpec {
        program,
        args: vec!["uninstall".into(), "-g".into(), package.to_string()],
        env: Vec::new(),
        prepend_path_dir,
        display_summary: format!("Uninstall {package} via npm global"),
        requires_node_npm: true,
    }
}

/// Builds a `pnpm remove -g <package>` command preserving user configuration files.
pub fn build_pnpm_global_uninstall_command(
    package: &str,
    platform: TargetPlatform,
    pnpm_executable: Option<&str>,
) -> CommandSpec {
    let program = pnpm_executable
        .map(str::to_string)
        .unwrap_or_else(|| match platform {
            TargetPlatform::Windows => "pnpm.cmd".into(),
            TargetPlatform::MacOs | TargetPlatform::Linux => "pnpm".into(),
        });
    let prepend_path_dir = pnpm_executable.and_then(|exe| {
        let dir = parent_dir_str(exe);
        (!dir.is_empty()).then_some(dir)
    });
    CommandSpec {
        program,
        args: vec!["remove".into(), "-g".into(), package.to_string()],
        env: Vec::new(),
        prepend_path_dir,
        display_summary: format!("Uninstall {package} via pnpm global"),
        requires_node_npm: false,
    }
}

/// Builds a `bun remove -g <package>` command preserving user configuration files.
pub fn build_bun_global_uninstall_command(
    package: &str,
    platform: TargetPlatform,
    bun_executable: Option<&str>,
) -> CommandSpec {
    let program = bun_executable
        .map(str::to_string)
        .unwrap_or_else(|| match platform {
            TargetPlatform::Windows => "bun.exe".into(),
            TargetPlatform::MacOs | TargetPlatform::Linux => "bun".into(),
        });
    let prepend_path_dir = bun_executable.and_then(|exe| {
        let dir = parent_dir_str(exe);
        (!dir.is_empty()).then_some(dir)
    });
    CommandSpec {
        program,
        args: vec!["remove".into(), "-g".into(), package.to_string()],
        env: Vec::new(),
        prepend_path_dir,
        display_summary: format!("Uninstall {package} via bun global"),
        requires_node_npm: false,
    }
}

/// Builds a `brew uninstall [--cask] <token>` command preserving user configuration files.
pub fn build_homebrew_uninstall_command(
    brew_executable: &str,
    token: &str,
    is_cask: bool,
) -> CommandSpec {
    let prepend_path_dir = {
        let dir = parent_dir_str(brew_executable);
        (!dir.is_empty()).then_some(dir)
    };
    let args = if is_cask {
        vec!["uninstall".into(), "--cask".into(), token.to_string()]
    } else {
        vec!["uninstall".into(), token.to_string()]
    };
    CommandSpec {
        program: brew_executable.to_string(),
        args,
        env: Vec::new(),
        prepend_path_dir,
        display_summary: format!("Uninstall {token} via Homebrew"),
        requires_node_npm: false,
    }
}

/// Builds a `uv tool uninstall <package>` command preserving user configuration files.
pub fn build_uv_tool_uninstall_command(
    package: &str,
    platform: TargetPlatform,
    uv_executable: Option<&str>,
) -> CommandSpec {
    let program = uv_executable
        .map(str::to_string)
        .unwrap_or_else(|| match platform {
            TargetPlatform::Windows => "uv.exe".into(),
            TargetPlatform::MacOs | TargetPlatform::Linux => "uv".into(),
        });
    let prepend_path_dir = uv_executable.and_then(|exe| {
        let dir = parent_dir_str(exe);
        (!dir.is_empty()).then_some(dir)
    });
    CommandSpec {
        program,
        args: vec!["tool".into(), "uninstall".into(), package.to_string()],
        env: Vec::new(),
        prepend_path_dir,
        display_summary: format!("Uninstall {package} via uv tool"),
        requires_node_npm: false,
    }
}

/// Renders a readable, human-verifiable preview string for a `CommandSpec`.
pub fn format_command_preview(spec: &CommandSpec) -> String {
    if spec.program.eq_ignore_ascii_case("powershell.exe")
        && spec.args.iter().any(|a| a == "-EncodedCommand")
    {
        return spec.display_summary.clone();
    }
    if spec.args.is_empty() {
        return spec.program.clone();
    }
    format!("{} {}", spec.program, spec.args.join(" "))
}

/// Extracts the parent directory from a POSIX or Windows path string without filesystem calls.
pub(crate) fn parent_dir_str(path: &str) -> String {
    match path.rfind('\\').max(path.rfind('/')) {
        Some(idx) if idx > 0 => path[..idx].to_string(),
        _ => String::new(),
    }
}
