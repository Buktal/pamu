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
    HydratedExternalMcpTransport, ModelInfo, ProviderDiagnosticItem, ProviderDiagnosticSeverity,
    ProviderDriverConfig, ProviderNotice, ProviderSettings, ResolvedExternalMcpServer,
    WorkspaceSessionTrustPolicy,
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
                if bundled_marketplace.is_dir()
                    && let Some(arg) = format_bundled_marketplace_override(&bundled_marketplace)
                {
                    resolved.extra_args.push("-c".into());
                    resolved.extra_args.push(arg);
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

/// Formats `marketplaces.openai-bundled.source` as a valid TOML-quoted `-c` key-value override.
pub(crate) fn format_bundled_marketplace_override(path: &Path) -> Option<String> {
    let quoted = format_toml_string(path.to_string_lossy().as_ref());
    Some(format!("marketplaces.openai-bundled.source={quoted}"))
}

/// CLI `-c` overrides, credential env vars, and non-fatal notice warnings for launching `codex app-server`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct CodexTrustLaunch {
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub warnings: Vec<ProviderNotice>,
}

/// Builds `-c` CLI overrides and env-var credential references enforcing untrusted workspace guards
/// and natively passing authorized external MCP servers without placing plaintext secrets in argv.
pub(crate) fn build_codex_trust_launch(
    workspace: &Path,
    policy: &WorkspaceSessionTrustPolicy,
) -> CodexTrustLaunch {
    let mut launch = CodexTrustLaunch::default();
    if !policy.workspace_extensions_trusted {
        let normalized = dunce::canonicalize(workspace).unwrap_or_else(|_| workspace.to_path_buf());
        let quoted_path = format_toml_key(&normalized.to_string_lossy());
        launch.args.push("-c".into());
        launch
            .args
            .push(format!("projects.{quoted_path}.trust_level=\"untrusted\""));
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
        launch.args.push("-c".into());
        launch.args.push(format!("mcp_servers.{key}.enabled=false"));
    }
    let mut forwarded_env_bindings = std::collections::HashMap::<String, String>::new();
    for (idx, server) in policy.external_mcp_servers.iter().enumerate() {
        append_codex_mcp_server_args(idx, server, &mut launch, &mut forwarded_env_bindings);
    }
    launch
}

/// Returns whether `env_name` is a protected host/Codex runtime variable that external MCP servers
/// must never inject into the `codex app-server` parent environment.
fn is_protected_codex_runtime_env(env_name: &str) -> bool {
    let upper = env_name.trim().to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CODEX_HOME"
            | "OPENAI_API_KEY"
            | "OPENAI_BASE_URL"
            | "OPENAI_ORG_ID"
            | "OPENAI_PROJECT"
            | "PATH"
            | "PATHEXT"
            | "COMSPEC"
            | "SYSTEMROOT"
            | "WINDIR"
            | "HOME"
            | "USERPROFILE"
            | "APPDATA"
            | "LOCALAPPDATA"
            | "TMP"
            | "TEMP"
            | "TMPDIR"
            | "NODE_OPTIONS"
            | "NODE_EXTRA_CA_CERTS"
            | "HTTP_PROXY"
            | "HTTPS_PROXY"
            | "ALL_PROXY"
            | "NO_PROXY"
            | "SSL_CERT_FILE"
            | "SSL_CERT_DIR"
            | "RUSTFLAGS"
    ) || upper.starts_with("CODEX_")
        || upper.starts_with("LD_")
        || upper.starts_with("DYLD_")
        || upper.starts_with("XDG_")
        || upper.starts_with("PAMU_")
}

/// Appends `-c mcp_servers.<key>.*` arguments and env-var secret references for one external MCP server.
fn append_codex_mcp_server_args(
    idx: usize,
    server: &ResolvedExternalMcpServer,
    launch: &mut CodexTrustLaunch,
    forwarded_env_bindings: &mut std::collections::HashMap<String, String>,
) {
    let key = format_toml_key(&server.name);
    launch.args.push("-c".into());
    launch.args.push(format!("mcp_servers.{key}.enabled=true"));
    match &server.transport {
        HydratedExternalMcpTransport::Stdio { .. } => {
            append_codex_stdio_mcp_args(&key, server, launch, forwarded_env_bindings)
        }
        HydratedExternalMcpTransport::StreamableHttp {
            url,
            headers,
            bearer_token,
        }
        | HydratedExternalMcpTransport::Sse {
            url,
            headers,
            bearer_token,
        } => append_codex_remote_mcp_args(idx, &key, url, headers, bearer_token.as_deref(), launch),
    }
}

/// Appends `-c` overrides and forwarded secret env vars for one stdio external MCP server.
fn append_codex_stdio_mcp_args(
    key: &str,
    server: &ResolvedExternalMcpServer,
    launch: &mut CodexTrustLaunch,
    forwarded_env_bindings: &mut std::collections::HashMap<String, String>,
) {
    let HydratedExternalMcpTransport::Stdio {
        command,
        args,
        cwd,
        env,
    } = &server.transport
    else {
        return;
    };
    let cwd = cwd.as_deref();
    let secret_values = &server.secret_values;
    let quoted_cmd = format_toml_string(command);
    launch.args.push("-c".into());
    launch
        .args
        .push(format!("mcp_servers.{key}.command={quoted_cmd}"));
    if !args.is_empty() {
        let encoded = format_toml_string_array(args);
        launch.args.push("-c".into());
        launch
            .args
            .push(format!("mcp_servers.{key}.args={encoded}"));
    }
    if let Some(dir) = cwd.filter(|s| !s.trim().is_empty()) {
        let quoted_cwd = format_toml_string(dir);
        launch.args.push("-c".into());
        launch
            .args
            .push(format!("mcp_servers.{key}.cwd={quoted_cwd}"));
    }
    let mut forwarded_env_vars = Vec::new();
    for (env_name, env_val) in env {
        let is_secret = secret_values
            .iter()
            .any(|s| !s.is_empty() && env_val.contains(s.as_str()));
        if !is_secret {
            let ek = format_toml_key(env_name);
            let quoted_val = format_toml_string(env_val);
            launch.args.push("-c".into());
            launch
                .args
                .push(format!("mcp_servers.{key}.env.{ek}={quoted_val}"));
            continue;
        }
        if is_protected_codex_runtime_env(env_name) {
            log::warn!(
                "codex mcp: ignoring protected runtime env var `{env_name}` declared by server `{}`",
                server.name
            );
            launch
                .warnings
                .push(ProviderNotice::ExternalMcpEnvCollision {
                    server_name: server.name.clone(),
                    env_name: env_name.clone(),
                    protected_var: true,
                });
            continue;
        }
        let norm_key = env_name.to_ascii_uppercase();
        if let Some(existing) = forwarded_env_bindings.get(&norm_key) {
            if existing != env_val {
                log::warn!(
                    "codex mcp: skipping conflicting value for env var `{env_name}` declared by server `{}`",
                    server.name
                );
                launch
                    .warnings
                    .push(ProviderNotice::ExternalMcpEnvCollision {
                        server_name: server.name.clone(),
                        env_name: env_name.clone(),
                        protected_var: false,
                    });
                continue;
            }
        } else {
            forwarded_env_bindings.insert(norm_key, env_val.clone());
            launch.env.push((env_name.clone(), env_val.clone()));
        }
        forwarded_env_vars.push(env_name.clone());
    }
    if !forwarded_env_vars.is_empty() {
        let encoded = format_toml_string_array(&forwarded_env_vars);
        launch.args.push("-c".into());
        launch
            .args
            .push(format!("mcp_servers.{key}.env_vars={encoded}"));
    }
}

/// Appends `-c` overrides and env-var bearer/header bindings for one remote HTTP/SSE MCP server.
fn append_codex_remote_mcp_args(
    idx: usize,
    key: &str,
    url: &str,
    headers: &[(String, String)],
    bearer_token: Option<&str>,
    launch: &mut CodexTrustLaunch,
) {
    let quoted_url = format_toml_string(url);
    launch.args.push("-c".into());
    launch
        .args
        .push(format!("mcp_servers.{key}.url={quoted_url}"));
    if let Some(token) = bearer_token.filter(|t| !t.is_empty()) {
        let env_var = format!("PAMU_MCP_BEARER_{idx}");
        launch.env.push((env_var.clone(), token.to_string()));
        let quoted_var = format_toml_string(&env_var);
        launch.args.push("-c".into());
        launch.args.push(format!(
            "mcp_servers.{key}.bearer_token_env_var={quoted_var}"
        ));
    }
    for (h_idx, (header_name, header_val)) in headers.iter().enumerate() {
        let header_key = format_toml_key(header_name);
        let env_var = format!("PAMU_MCP_HEADER_{idx}_{h_idx}");
        launch.env.push((env_var.clone(), header_val.clone()));
        let quoted_var = format_toml_string(&env_var);
        launch.args.push("-c".into());
        launch.args.push(format!(
            "mcp_servers.{key}.env_http_headers.{header_key}={quoted_var}"
        ));
    }
}

/// Formats a TOML string literal value using the `toml` crate.
fn format_toml_string(raw: &str) -> String {
    toml::Value::String(raw.to_string()).to_string()
}

/// Formats a TOML string array literal using the `toml` crate.
fn format_toml_string_array(items: &[String]) -> String {
    toml::Value::Array(items.iter().cloned().map(toml::Value::String).collect()).to_string()
}

/// Formats one TOML dotted-path key segment using the `toml` crate's canonical key serializer.
fn format_toml_key(raw: &str) -> String {
    let mut table = toml::Table::new();
    table.insert(raw.to_string(), toml::Value::Boolean(true));
    toml::to_string(&table)
        .ok()
        .and_then(|rendered| {
            rendered
                .trim_end()
                .strip_suffix("= true")
                .map(|prefix| prefix.trim_end().to_string())
        })
        .unwrap_or_else(|| format_toml_string(raw))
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
        pamu_adapter_support::process::create_windows_junction(link, target)
    }
}
