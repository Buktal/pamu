//! Codex per-instance `CODEX_HOME` and optional `shadowHomePath` isolation layout.
//! Keeps `auth.json`, `auth.lock`, and `models_cache.json` isolated inside `shadowHomePath`
//! while symlinking/junctioning shared state directories from the base home (`homePath` or `~/.codex`).

use std::{
    fs,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use pamu_platform::{paths::user_home_dir, process};
use pamu_provider_api::{
    HydratedExternalMcpTransport, ProviderConfig, ProviderDiagnosticCode, ProviderDiagnosticItem,
    ProviderDiagnosticSeverity, ProviderLaunchSpec, ProviderNotice, ResolvedExternalMcpServer,
    ResolvedProviderLaunch, SessionMcpPolicy,
};

/// Lightweight metadata fingerprint for a Codex `auth.json` file used to detect login/logout changes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AuthFileFingerprint {
    pub exists: bool,
    pub size: u64,
    pub modified_nanos: Option<u128>,
}

/// Resolves the effective `auth.json` path for a Codex instance
/// (`shadowHomePath` > `homePath` > instance env `CODEX_HOME` > process env `CODEX_HOME` > `~/.codex`).
pub fn resolve_codex_auth_file_path(
    spec: &ProviderLaunchSpec,
    instance_env: &[(String, String)],
) -> Option<PathBuf> {
    let dir = configured_shadow_home_path(spec)
        .or_else(|| configured_home_path(spec))
        .or_else(|| configured_env_codex_home(instance_env))
        .or_else(process_env_codex_home)
        .or_else(default_user_codex_home)?;
    Some(dir.join("auth.json"))
}

/// Extracts a non-empty `CODEX_HOME` override from an instance's environment entries (last-wins).
fn configured_env_codex_home(entries: &[(String, String)]) -> Option<PathBuf> {
    pamu_provider_api::lookup_env(entries, "CODEX_HOME")
        .and_then(|value| process::sanitize_configured_path(Some(Path::new(value))))
}

/// Extracts a non-empty `CODEX_HOME` override from the current process environment.
fn process_env_codex_home() -> Option<PathBuf> {
    std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .and_then(|path| process::sanitize_configured_path(Some(&path)))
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

/// Private or isolated Codex home entries excluded when mirroring a base home into a shadow home.
/// Auth files stay isolated per account, and SQLite databases use `CODEX_SQLITE_HOME` instead.
const CODEX_SHADOW_DENYLIST: &[&str] = &["auth.json", "auth.lock", "sqlite", "tmp", ".tmp"];

/// Returns whether a base Codex home entry name must stay isolated per shadow account.
fn is_shadow_excluded_entry(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    CODEX_SHADOW_DENYLIST.iter().any(|denied| lower == *denied)
        || lower.starts_with("models_cache")
        || lower.ends_with(".sqlite")
        || lower.ends_with(".sqlite-wal")
        || lower.ends_with(".sqlite-shm")
        || lower.ends_with(".sqlite3")
        || lower.ends_with(".sqlite3-wal")
        || lower.ends_with(".sqlite3-shm")
}

/// Removes stale `sqlite` link or `*.sqlite*` files left in a shadow home so `CODEX_SQLITE_HOME`
/// owns database state without dual WAL corruption.
fn cleanup_stale_shadow_sqlite(shadow: &Path) {
    let Ok(entries) = fs::read_dir(shadow) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let lower = name.to_string_lossy().to_ascii_lowercase();
        let is_sqlite_artifact = lower == "sqlite"
            || lower.ends_with(".sqlite")
            || lower.ends_with(".sqlite-wal")
            || lower.ends_with(".sqlite-shm")
            || lower.ends_with(".sqlite3")
            || lower.ends_with(".sqlite3-wal")
            || lower.ends_with(".sqlite3-shm");
        if !is_sqlite_artifact {
            continue;
        }
        let path = entry.path();
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if meta.is_dir() && fs::read_link(&path).is_err() {
                continue;
            }
            let _ = fs::remove_file(&path).or_else(|_| fs::remove_dir(&path));
        }
    }
}

/// Resolved Codex home directory, optional CLI override arguments, and non-fatal layout warnings.
#[derive(Clone, Debug, Default)]
pub(crate) struct ResolvedCodexHome {
    pub(crate) codex_home: Option<PathBuf>,
    pub(crate) sqlite_home: Option<PathBuf>,
    pub(crate) extra_args: Vec<String>,
    pub(crate) warnings: Vec<ProviderDiagnosticItem>,
}

/// Returns the configured Codex CLI binary path override from typed config or fallback `executable_path`.
pub(crate) fn configured_binary_path(spec: &ProviderLaunchSpec) -> Option<PathBuf> {
    match &spec.provider_config {
        Some(ProviderConfig::Codex(cfg)) => cfg
            .binary_path
            .as_deref()
            .and_then(|raw| process::sanitize_configured_path(Some(Path::new(raw)))),
        _ => None,
    }
    .or_else(|| process::sanitize_configured_path(spec.executable_path.as_deref()))
}

/// Returns the configured Codex `home_path`, if any.
pub(crate) fn configured_home_path(spec: &ProviderLaunchSpec) -> Option<PathBuf> {
    match &spec.provider_config {
        Some(ProviderConfig::Codex(cfg)) => cfg
            .home_path
            .as_deref()
            .and_then(|raw| process::sanitize_configured_path(Some(Path::new(raw)))),
        _ => None,
    }
}

/// Returns the configured Codex `shadow_home_path`, if any.
pub(crate) fn configured_shadow_home_path(spec: &ProviderLaunchSpec) -> Option<PathBuf> {
    match &spec.provider_config {
        Some(ProviderConfig::Codex(cfg)) => cfg
            .shadow_home_path
            .as_deref()
            .and_then(|raw| process::sanitize_configured_path(Some(Path::new(raw)))),
        _ => None,
    }
}

/// Returns user-configured custom model entries on this Codex instance.
pub(crate) fn custom_models(spec: &ProviderLaunchSpec) -> &[pamu_provider_api::CustomModelConfig] {
    match &spec.provider_config {
        Some(ProviderConfig::Codex(cfg)) => &cfg.custom_models,
        _ => &[],
    }
}

/// Returns the user's default `~/.codex` directory via the shared platform home resolver.
fn default_user_codex_home() -> Option<PathBuf> {
    let path = user_home_dir()?.join(".codex");
    path.is_absolute().then_some(path)
}

/// Returns a deterministic native session store identity key for a Codex instance.
/// Instances sharing the same base `homePath` (even with distinct `shadowHomePath` accounts)
/// share the linked `sessions/` store and therefore yield the same continuation identity.
pub(crate) fn continuation_identity(launch: &ResolvedProviderLaunch) -> String {
    let base = configured_home_path(&launch.spec)
        .or_else(|| configured_env_codex_home(&launch.runtime.environment))
        .or_else(process_env_codex_home)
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
pub(crate) fn prepare_codex_home(spec: &ProviderLaunchSpec) -> ResolvedCodexHome {
    let explicit_home = configured_home_path(spec);
    let shadow_home = configured_shadow_home_path(spec);

    if let Some(shadow) = shadow_home {
        let mut resolved = ResolvedCodexHome {
            codex_home: Some(shadow.clone()),
            sqlite_home: None,
            extra_args: Vec::new(),
            warnings: Vec::new(),
        };
        if let Err(err) = fs::create_dir_all(&shadow) {
            resolved.warnings.push(ProviderDiagnosticItem {
                code: ProviderDiagnosticCode::CodexShadowHome,
                severity: ProviderDiagnosticSeverity::Warning,
                summary: "Could not create Codex shadow home directory".into(),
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
                cleanup_stale_shadow_sqlite(&shadow);
                resolved.sqlite_home = Some(base.clone());
                link_codex_shadow_entries(&base, &shadow, &mut resolved.warnings);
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
            sqlite_home: None,
            extra_args: Vec::new(),
            warnings: Vec::new(),
        };
    }

    ResolvedCodexHome::default()
}

/// Links non-isolated directories and regular files from `base` into `shadow`, ensuring
/// `config.toml`, `AGENTS.md`, `rules/`, and session history stay shared across accounts.
fn link_codex_shadow_entries(
    base: &Path,
    shadow: &Path,
    warnings: &mut Vec<ProviderDiagnosticItem>,
) {
    let Ok(entries) = fs::read_dir(base) else {
        return;
    };
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let name = file_name.to_string_lossy();
        if is_shadow_excluded_entry(&name) {
            continue;
        }
        let target = entry.path();
        let link = shadow.join(&file_name);
        let result = if target.is_dir() {
            ensure_dir_link(&link, &target)
        } else if target.is_file() {
            pamu_platform::paths::ensure_file_link(&link, &target)
        } else {
            continue;
        };
        if let Err(err) = result {
            warnings.push(ProviderDiagnosticItem {
                code: ProviderDiagnosticCode::CodexShadowLink,
                severity: ProviderDiagnosticSeverity::Warning,
                summary: format!("Could not link Codex shared entry: {name}"),
                detail: Some(err),
            });
        }
    }
}

/// Formats `marketplaces.openai-bundled.source` as a valid TOML-quoted `-c` key-value override.
pub(crate) fn format_bundled_marketplace_override(path: &Path) -> Option<String> {
    let quoted = format_toml_string(path.to_string_lossy().as_ref());
    Some(format!("marketplaces.openai-bundled.source={quoted}"))
}

/// CLI `-c` overrides, credential env vars, and non-fatal notice warnings for launching `codex app-server`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct CodexMcpLaunch {
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub warnings: Vec<ProviderNotice>,
}

/// Builds `-c` CLI overrides and env-var credential references disabling explicitly overridden
/// `.mcp.json` servers and natively passing enabled external MCP servers without placing
/// plaintext secrets in argv.
pub(crate) fn build_codex_mcp_launch(policy: &SessionMcpPolicy) -> CodexMcpLaunch {
    let mut launch = CodexMcpLaunch::default();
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
    launch: &mut CodexMcpLaunch,
    forwarded_env_bindings: &mut std::collections::HashMap<String, String>,
) {
    let key = format_toml_key(&server.name);
    launch.args.push("-c".into());
    launch.args.push(format!("mcp_servers.{key}.enabled=true"));
    match &server.transport {
        HydratedExternalMcpTransport::Stdio { .. } => {
            append_codex_stdio_mcp_args(&key, server, launch, forwarded_env_bindings)
        }
        HydratedExternalMcpTransport::StreamableHttp(remote)
        | HydratedExternalMcpTransport::Sse(remote) => {
            append_codex_remote_mcp_args(idx, &key, remote, launch)
        }
    }
}

/// Appends `-c` overrides and forwarded secret env vars for one stdio external MCP server.
fn append_codex_stdio_mcp_args(
    key: &str,
    server: &ResolvedExternalMcpServer,
    launch: &mut CodexMcpLaunch,
    forwarded_env_bindings: &mut std::collections::HashMap<String, String>,
) {
    let HydratedExternalMcpTransport::Stdio { command, args, env } = &server.transport else {
        return;
    };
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
    let mut forwarded_env_vars = Vec::new();
    for entry in env {
        let env_name = &entry.name;
        let env_val = &entry.value;
        if !entry.sensitive {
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
    remote: &pamu_provider_api::HydratedExternalMcpRemoteTransport,
    launch: &mut CodexMcpLaunch,
) {
    let quoted_url = format_toml_string(&remote.url);
    launch.args.push("-c".into());
    launch
        .args
        .push(format!("mcp_servers.{key}.url={quoted_url}"));
    if let Some(token) = remote.effective_bearer_token() {
        let env_var = format!("PAMU_MCP_BEARER_{idx}");
        launch.env.push((env_var.clone(), token.to_string()));
        let quoted_var = format_toml_string(&env_var);
        launch.args.push("-c".into());
        launch.args.push(format!(
            "mcp_servers.{key}.bearer_token_env_var={quoted_var}"
        ));
    }
    for (h_idx, (header_name, header_val)) in remote.effective_custom_headers().enumerate() {
        let header_key = format_toml_key(header_name);
        let env_var = format!("PAMU_MCP_HEADER_{idx}_{h_idx}");
        launch.env.push((env_var.clone(), header_val.to_string()));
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
    launch: &ResolvedProviderLaunch,
    home: &ResolvedCodexHome,
) {
    let has_explicit_sqlite_home = launch
        .runtime
        .env_value_non_empty("CODEX_SQLITE_HOME")
        .is_some();
    for (key, value) in &launch.runtime.environment {
        command.env(key, value);
    }
    if let Some(codex_home) = &home.codex_home {
        command.env("CODEX_HOME", codex_home);
    }
    if !has_explicit_sqlite_home && let Some(sqlite_home) = &home.sqlite_home {
        command.env("CODEX_SQLITE_HOME", sqlite_home);
    }
}

/// Returns whether two directory paths resolve to the same physical location.
fn same_path(a: &Path, b: &Path) -> bool {
    pamu_platform::paths::same_physical_path(a, b)
}

/// Ensures `link` is a directory junction (Windows) or symlink (Unix) pointing to `target`.
/// Never deletes a real non-link directory; updates stale links that point elsewhere.
fn ensure_dir_link(link: &Path, target: &Path) -> Result<(), String> {
    pamu_platform::paths::ensure_dir_link(link, target)
}
