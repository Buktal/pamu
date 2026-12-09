//! Codex per-instance `CODEX_HOME` and optional `shadowHomePath` isolation layout.
//! Keeps `auth.json`, `auth.lock`, and `models_cache.json` isolated inside `shadowHomePath`
//! while symlinking/junctioning shared state directories from the base home (`homePath` or `~/.codex`).

use std::{
    env, fs,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use pamu_adapter_support::process;
use pamu_provider_api::{
    ModelInfo, ProviderDiagnosticItem, ProviderDiagnosticSeverity, ProviderDriverConfig,
    ProviderSettings, WorkspaceSessionTrustPolicy,
};

/// Lightweight metadata fingerprint for a Codex `auth.json` file used to detect login/logout changes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AuthFileFingerprint {
    pub exists: bool,
    pub size: u64,
    pub modified_nanos: Option<u128>,
}

/// Resolves the effective `auth.json` path for a Codex instance (`shadowHomePath` > `homePath` > `~/.codex`).
pub fn resolve_codex_auth_file_path(settings: &ProviderSettings) -> Option<PathBuf> {
    let dir = configured_shadow_home_path(settings)
        .or_else(|| configured_home_path(settings))
        .or_else(default_user_codex_home)?;
    Some(dir.join("auth.json"))
}

/// Computes a metadata-only fingerprint of `auth_path` (existence, byte size, and mtime nanos) without reading secrets.
pub fn fingerprint_auth_file(auth_path: &Path) -> AuthFileFingerprint {
    match fs::metadata(auth_path) {
        Ok(meta) if meta.is_file() => {
            let modified_nanos = meta
                .modified()
                .ok()
                .and_then(|ts| ts.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos());
            AuthFileFingerprint {
                exists: true,
                size: meta.len(),
                modified_nanos,
            }
        }
        _ => AuthFileFingerprint {
            exists: false,
            size: 0,
            modified_nanos: None,
        },
    }
}

/// Shared Codex state subdirectories linked from the base home into an auth-isolated shadow home.
/// Auth files (`auth.json`, `auth.lock`, `models_cache.json`) are intentionally excluded so accounts stay isolated.
pub(crate) const CODEX_SHADOW_SHARED_DIRS: &[&str] = &[
    "sessions",
    "archived_sessions",
    "sqlite",
    "shell_snapshots",
    "worktrees",
    "skills",
    "plugins",
    "cache",
    "logs",
    "mcp-oauth-locks",
    "thread-writer-locks",
];

/// Resolved Codex home directory, optional CLI override arguments, and non-fatal layout warnings.
#[derive(Clone, Debug, Default)]
pub(crate) struct ResolvedCodexHome {
    pub(crate) codex_home: Option<PathBuf>,
    pub(crate) extra_args: Vec<String>,
    pub(crate) warnings: Vec<ProviderDiagnosticItem>,
}

/// Returns the configured Codex CLI binary path override from typed config or fallback `executable_path`.
pub(crate) fn configured_binary_path(settings: &ProviderSettings) -> Option<PathBuf> {
    match &settings.driver_config {
        Some(ProviderDriverConfig::Codex(cfg)) => cfg
            .binary_path
            .as_deref()
            .and_then(|raw| process::sanitize_configured_path(Some(Path::new(raw)))),
        _ => None,
    }
    .or_else(|| process::sanitize_configured_path(settings.executable_path.as_deref()))
}

/// Returns the configured Codex `home_path`, if any.
pub(crate) fn configured_home_path(settings: &ProviderSettings) -> Option<PathBuf> {
    match &settings.driver_config {
        Some(ProviderDriverConfig::Codex(cfg)) => cfg
            .home_path
            .as_deref()
            .and_then(|raw| process::sanitize_configured_path(Some(Path::new(raw)))),
        _ => None,
    }
}

/// Returns the configured Codex `shadow_home_path`, if any.
pub(crate) fn configured_shadow_home_path(settings: &ProviderSettings) -> Option<PathBuf> {
    match &settings.driver_config {
        Some(ProviderDriverConfig::Codex(cfg)) => cfg
            .shadow_home_path
            .as_deref()
            .and_then(|raw| process::sanitize_configured_path(Some(Path::new(raw)))),
        _ => None,
    }
}

/// Returns user-configured custom model identifiers on this Codex instance.
pub(crate) fn custom_models(settings: &ProviderSettings) -> &[String] {
    match &settings.driver_config {
        Some(ProviderDriverConfig::Codex(cfg)) => &cfg.custom_models,
        _ => &[],
    }
}

/// Returns the user's default `~/.codex` directory based on `USERPROFILE` (Windows) or `HOME` (Unix).
fn default_user_codex_home() -> Option<PathBuf> {
    let home = if cfg!(windows) {
        env::var_os("USERPROFILE")
    } else {
        env::var_os("HOME")
    }?;
    let path = PathBuf::from(home).join(".codex");
    path.is_absolute().then_some(path)
}

/// Returns a deterministic native session store identity key for a Codex instance.
/// Instances sharing the same base `homePath` (even with distinct `shadowHomePath` accounts)
/// share the linked `sessions/` store and therefore yield the same continuation identity.
pub(crate) fn continuation_identity(settings: &ProviderSettings) -> String {
    let base = configured_home_path(settings)
        .or_else(|| {
            settings
                .runtime
                .environment
                .iter()
                .find(|(key, _)| key.eq_ignore_ascii_case("CODEX_HOME"))
                .map(|(_, value)| PathBuf::from(value))
                .filter(|path| !path.as_os_str().is_empty())
        })
        .or_else(default_user_codex_home);
    match base {
        Some(path) => {
            let normalized = dunce::canonicalize(&path).unwrap_or(path);
            format!("codex:dir:{}", normalized.to_string_lossy())
        }
        None => "codex:default".to_string(),
    }
}

/// Prepares the effective `CODEX_HOME` directory and shadow-home directory links for an instance.
pub(crate) fn prepare_codex_home(settings: &ProviderSettings) -> ResolvedCodexHome {
    let explicit_home = configured_home_path(settings);
    let shadow_home = configured_shadow_home_path(settings);

    if let Some(shadow) = shadow_home {
        let mut resolved = ResolvedCodexHome {
            codex_home: Some(shadow.clone()),
            extra_args: Vec::new(),
            warnings: Vec::new(),
        };
        if let Err(err) = fs::create_dir_all(&shadow) {
            resolved.warnings.push(ProviderDiagnosticItem {
                code: "codex_shadow_home".into(),
                severity: ProviderDiagnosticSeverity::Warning,
                summary: "无法创建 Codex Shadow Home 目录".into(),
                detail: Some(format!("{} ({err})", shadow.display())),
            });
            return resolved;
        }

        let explicit_base = explicit_home.is_some();
        let base_home = explicit_home.or_else(default_user_codex_home);
        if let Some(base) = base_home {
            if explicit_base {
                let _ = fs::create_dir_all(&base);
            }
            if base.is_dir() && !same_path(&base, &shadow) {
                for subdir in CODEX_SHADOW_SHARED_DIRS {
                    let target = base.join(subdir);
                    if explicit_base && !target.exists() {
                        let _ = fs::create_dir_all(&target);
                    }
                    if !target.is_dir() {
                        continue;
                    }
                    let link = shadow.join(subdir);
                    if let Err(err) = ensure_dir_link(&link, &target) {
                        resolved.warnings.push(ProviderDiagnosticItem {
                            code: "codex_shadow_link".into(),
                            severity: ProviderDiagnosticSeverity::Warning,
                            summary: format!("无法链接 Codex 共享目录：{subdir}"),
                            detail: Some(err),
                        });
                    }
                }
                let bundled_marketplace = base.join("marketplaces").join("openai-bundled");
                if bundled_marketplace.is_dir() {
                    resolved.extra_args.push("-c".into());
                    resolved.extra_args.push(format!(
                        "marketplaces.openai-bundled.source={}",
                        bundled_marketplace.display()
                    ));
                }
            }
        }
        return resolved;
    }

    if let Some(home) = explicit_home {
        let _ = fs::create_dir_all(&home);
        return ResolvedCodexHome {
            codex_home: Some(home),
            extra_args: Vec::new(),
            warnings: Vec::new(),
        };
    }

    ResolvedCodexHome::default()
}

/// Builds `-c` CLI overrides enforcing untrusted workspace trust level and disabling
/// unauthorized `.mcp.json` servers when launching `codex app-server`.
pub(crate) fn build_codex_trust_args(
    workspace: &Path,
    policy: &WorkspaceSessionTrustPolicy,
) -> Vec<String> {
    let mut args = Vec::new();
    if !policy.workspace_extensions_trusted {
        let normalized = dunce::canonicalize(workspace).unwrap_or_else(|_| workspace.to_path_buf());
        let quoted_path =
            serde_json::to_string(&normalized.to_string_lossy().into_owned()).unwrap_or_default();
        args.push("-c".into());
        args.push(format!("projects.{quoted_path}.trust_level=\"untrusted\""));
    }
    let mut disabled = policy.disabled_workspace_mcp_names.clone();
    disabled.sort();
    disabled.dedup();
    for name in disabled {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            continue;
        }
        let key = format_toml_key(trimmed);
        args.push("-c".into());
        args.push(format!("mcp_servers.{key}.enabled=false"));
    }
    if let Some(ref endpoint) = policy.injected_mcp_endpoint {
        let key = format_toml_key(&endpoint.server_name);
        let quoted_url = serde_json::to_string(&endpoint.url).unwrap_or_default();
        args.push("-c".into());
        args.push(format!("mcp_servers.{key}.url={quoted_url}"));
        args.push("-c".into());
        args.push(format!(
            "mcp_servers.{key}.bearer_token_env_var=\"PAMU_MCP_ROUTER_TOKEN\""
        ));
    }
    args
}

/// Formats one TOML dotted-path key segment, quoting when it contains non-bare characters.
fn format_toml_key(raw: &str) -> String {
    let is_bare = !raw.is_empty()
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if is_bare {
        raw.to_string()
    } else {
        serde_json::to_string(raw).unwrap_or_else(|_| format!("\"{raw}\""))
    }
}

/// Applies custom instance environment variables and resolved `CODEX_HOME` onto `command`.
pub(crate) fn apply_codex_env(
    command: &mut tokio::process::Command,
    settings: &ProviderSettings,
    home: &ResolvedCodexHome,
) {
    for (key, value) in &settings.runtime.environment {
        command.env(key, value);
    }
    if let Some(codex_home) = &home.codex_home {
        command.env("CODEX_HOME", codex_home);
    }
}

/// Appends user-configured `custom_models` onto discovered catalog models without duplicates.
pub(crate) fn merge_custom_models(models: &mut Vec<ModelInfo>, custom: &[String]) {
    for raw in custom {
        let id = raw.trim();
        if id.is_empty()
            || models
                .iter()
                .any(|existing| existing.id.eq_ignore_ascii_case(id))
        {
            continue;
        }
        models.push(ModelInfo {
            id: id.to_string(),
            display_name: id.to_string(),
            description: None,
            supports_vision: false,
            effort_levels: Vec::new(),
            default_effort: None,
            context_window: None,
        });
    }
}

/// Returns whether two directory paths resolve to the same physical location.
fn same_path(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => a == b,
    }
}

/// Ensures `link` is a directory junction (Windows) or symlink (Unix) pointing to `target`.
/// Never deletes a real non-link directory; updates stale links that point elsewhere.
fn ensure_dir_link(link: &Path, target: &Path) -> Result<(), String> {
    if let Ok(existing_target) = fs::read_link(link) {
        if same_path(&existing_target, target) {
            return Ok(());
        }
        remove_existing_link(link)?;
    } else if fs::symlink_metadata(link).is_ok() {
        // Real directory or file already exists at `link`; preserve user data untouched.
        return Ok(());
    }

    create_dir_link(link, target)
}

/// Removes an existing directory symlink or Windows junction without deleting its target contents.
fn remove_existing_link(link: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        fs::remove_dir(link)
            .or_else(|_| fs::remove_file(link))
            .map_err(|err| format!("无法替换已有链接 {}：{err}", link.display()))
    }
    #[cfg(unix)]
    {
        fs::remove_file(link).map_err(|err| format!("无法替换已有链接 {}：{err}", link.display()))
    }
}

/// Creates a directory symlink on Unix or an NTFS directory junction on Windows (no admin needed).
fn create_dir_link(link: &Path, target: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).map_err(|err| {
            format!(
                "创建符号链接失败 {} -> {}：{err}",
                link.display(),
                target.display()
            )
        })
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let abs_target = std::path::absolute(target).unwrap_or_else(|_| target.to_path_buf());
        let output = std::process::Command::new("cmd")
            .creation_flags(pamu_provider_api::util::WINDOWS_CREATE_NO_WINDOW)
            .args([
                "/C",
                "mklink",
                "/J",
                &link.to_string_lossy(),
                &abs_target.to_string_lossy(),
            ])
            .output()
            .map_err(|err| format!("无法调用 mklink /J：{err}"))?;
        if !output.status.success() {
            return Err(format!("mklink /J 失败（{}）", output.status));
        }
        Ok(())
    }
}
