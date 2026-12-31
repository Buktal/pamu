//! Resolved provider configuration directory roots for read-only native MCP, rule, and skill
//! discovery. Derived strictly from `pamu_provider_api` metadata and non-sensitive environment
//! variables without importing adapter crates or scanning auth-isolated `shadow_home_path` dirs.

use std::path::{Path, PathBuf};

use pamu_platform::paths::resolve_local_future_path;
use pamu_provider_api::{ProviderConfig, lookup_env_non_empty};

/// Resolved local configuration directories across supported providers.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ProviderConfigRoots {
    pub home_dir: Option<PathBuf>,
    pub claude_config_dir: Option<PathBuf>,
    pub codex_home: Option<PathBuf>,
    pub opencode_config_dir: Option<PathBuf>,
    pub pi_agent_dir: Option<PathBuf>,
    pub antigravity_profile_dir: Option<PathBuf>,
    pub xdg_config_home: Option<PathBuf>,
    pub app_data_dir: Option<PathBuf>,
}

impl ProviderConfigRoots {
    /// Builds default configuration roots anchored at `home_dir` (respecting ambient `*CONFIG_DIR`
    /// and `CODEX_HOME`/`PI_CODING_AGENT_DIR`/`XDG_CONFIG_HOME` when local and non-network).
    pub fn from_home(home_dir: Option<&Path>) -> Self {
        let env_dir = |key: &str| {
            std::env::var_os(key)
                .map(PathBuf::from)
                .and_then(|p| validate_local_dir(&p))
        };
        let resolved_home = home_dir.and_then(validate_local_dir);
        // Only consult `%APPDATA%` for the real host home dir so tempdir-scoped tests stay isolated.
        #[cfg(target_os = "windows")]
        let app_data_dir = {
            let real_home =
                pamu_platform::paths::user_home_dir().and_then(|p| validate_local_dir(&p));
            if resolved_home.is_some() && resolved_home == real_home {
                env_dir("APPDATA")
            } else {
                None
            }
        };
        #[cfg(not(target_os = "windows"))]
        let app_data_dir = None;
        Self {
            home_dir: resolved_home,
            claude_config_dir: env_dir("CLAUDE_CONFIG_DIR"),
            codex_home: env_dir("CODEX_HOME"),
            opencode_config_dir: env_dir("OPENCODE_CONFIG_DIR"),
            pi_agent_dir: env_dir("PI_CODING_AGENT_DIR"),
            antigravity_profile_dir: None,
            xdg_config_home: env_dir("XDG_CONFIG_HOME"),
            app_data_dir,
        }
    }

    /// Overlays instance-specific `home_path`, non-sensitive instance env overrides, and optional
    /// adapter-reported native config directory onto defaults while ignoring auth-isolated `shadow_home_path`.
    pub fn with_instance(
        mut self,
        provider_id: &str,
        provider_config: Option<&ProviderConfig>,
        non_sensitive_env: &[(String, String)],
        adapter_native_config_dir: Option<&Path>,
    ) -> Self {
        let pick_env = |key: &str| {
            lookup_env_non_empty(non_sensitive_env, key)
                .map(PathBuf::from)
                .and_then(|p| validate_local_dir(&p))
        };
        if let Some(dir) = pick_env("CLAUDE_CONFIG_DIR") {
            self.claude_config_dir = Some(dir);
        }
        if let Some(dir) = pick_env("CODEX_HOME") {
            self.codex_home = Some(dir);
        }
        if let Some(dir) = pick_env("OPENCODE_CONFIG_DIR") {
            self.opencode_config_dir = Some(dir);
        }
        if let Some(dir) = pick_env("PI_CODING_AGENT_DIR") {
            self.pi_agent_dir = Some(dir);
        }
        if let Some(dir) = pick_env("XDG_CONFIG_HOME") {
            self.xdg_config_home = Some(dir);
        }
        if let Some(dir) = adapter_native_config_dir.and_then(validate_local_dir) {
            match provider_id {
                "claude" => self.claude_config_dir = Some(dir),
                "codex" => self.codex_home = Some(dir),
                "opencode" => self.opencode_config_dir = Some(dir),
                "pi" => self.pi_agent_dir = Some(dir),
                "antigravity" => self.antigravity_profile_dir = Some(dir),
                _ => {}
            }
        }
        if let Some(cfg) = provider_config {
            match cfg {
                ProviderConfig::Claude(claude) => {
                    if let Some(path) = claude.home_path.as_deref()
                        && let Some(dir) = validate_local_dir(Path::new(path))
                    {
                        self.claude_config_dir = Some(dir);
                    }
                }
                ProviderConfig::Codex(codex) => {
                    // Use base `home_path` only; never scan auth-isolated `shadow_home_path`.
                    if let Some(path) = codex.home_path.as_deref()
                        && let Some(dir) = validate_local_dir(Path::new(path))
                    {
                        self.codex_home = Some(dir);
                    }
                }
                _ => {}
            }
        }
        self
    }

    /// Returns the effective Claude config directory (`CLAUDE_CONFIG_DIR` / `home_path` / `~/.claude`).
    pub fn effective_claude_dir(&self) -> Option<PathBuf> {
        self.claude_config_dir
            .clone()
            .or_else(|| self.home_dir.as_ref().map(|h| h.join(".claude")))
    }

    /// Returns the effective Codex config directory (`CODEX_HOME` / `home_path` / `~/.codex`).
    pub fn effective_codex_dir(&self) -> Option<PathBuf> {
        self.codex_home
            .clone()
            .or_else(|| self.home_dir.as_ref().map(|h| h.join(".codex")))
    }

    /// Returns the effective OpenCode config directory (`OPENCODE_CONFIG_DIR` / `XDG_CONFIG_HOME/opencode` / `~/.config/opencode`).
    pub fn effective_opencode_dir(&self) -> Option<PathBuf> {
        self.opencode_config_dir
            .clone()
            .or_else(|| self.xdg_config_home.as_ref().map(|x| x.join("opencode")))
            .or_else(|| {
                self.home_dir
                    .as_ref()
                    .map(|h| h.join(".config").join("opencode"))
            })
    }

    /// Returns the effective Pi agent directory (`PI_CODING_AGENT_DIR` / `~/.pi/agent`).
    pub fn effective_pi_agent_dir(&self) -> Option<PathBuf> {
        self.pi_agent_dir
            .clone()
            .or_else(|| self.home_dir.as_ref().map(|h| h.join(".pi").join("agent")))
    }

    /// Returns the OS-standard VS Code user configuration directory under the local home/XDG root.
    pub fn effective_vscode_user_dir(&self) -> Option<PathBuf> {
        #[cfg(target_os = "macos")]
        {
            self.home_dir.as_ref().map(|h| {
                h.join("Library")
                    .join("Application Support")
                    .join("Code")
                    .join("User")
            })
        }
        #[cfg(target_os = "windows")]
        {
            self.app_data_dir
                .clone()
                .or_else(|| {
                    self.home_dir
                        .as_ref()
                        .map(|h| h.join("AppData").join("Roaming"))
                })
                .map(|base| base.join("Code").join("User"))
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            self.xdg_config_home
                .as_ref()
                .map(|x| x.join("Code").join("User"))
                .or_else(|| {
                    self.home_dir
                        .as_ref()
                        .map(|h| h.join(".config").join("Code").join("User"))
                })
        }
    }
}

/// Validates and resolves a local non-network directory path (including not-yet-created
/// isolated config directories), rejecting empty paths, NUL bytes, and UNC/network targets.
fn validate_local_dir(path: &Path) -> Option<PathBuf> {
    let sanitized = pamu_platform::process::sanitize_configured_path(Some(path))?;
    if sanitized.to_string_lossy().contains('\0') {
        return None;
    }
    resolve_local_future_path(&sanitized).ok().map(|(p, _)| p)
}
