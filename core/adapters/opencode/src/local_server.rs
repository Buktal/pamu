//! Shared local OpenCode 2.x server process pool keyed by `(instance_id, executable, env_fingerprint)`,
//! local CLI resolution and probing, and startup stderr redaction.

use std::{
    collections::HashMap,
    net::{Ipv4Addr, TcpListener},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Weak},
    time::Duration,
};

use reqwest::Url;
use tokio::{
    sync::Mutex,
    time::{Instant, sleep},
};
use uuid::Uuid;

use pamu_adapter_support::{
    auth::inspect_local_api_or_auth_json,
    process::{self, ManagedChild},
    stdio::StderrCapture,
};
use pamu_provider_api::{ProviderAuthStatus, ProviderSettings};

use crate::http::{
    Endpoint, LEGACY_V1_DIAGNOSTIC_CODE, ProbeError, effective_binary_path, validate_v2_semver,
};

/// Startup readiness deadline for a locally spawned `opencode serve` process.
const LOCAL_STARTUP_TIMEOUT: Duration = Duration::from_secs(15);

/// Pool of shared local OpenCode 2.x servers keyed by instance identity, binary, and env fingerprint.
pub(crate) type LocalServers = Mutex<HashMap<ServerKey, Weak<LocalServer>>>;

/// Removes expired `Weak<LocalServer>` buckets from the shared pool before cache lookup or insert.
pub(crate) fn prune_expired_servers(pool: &mut HashMap<ServerKey, Weak<LocalServer>>) {
    pool.retain(|_, weak| weak.strong_count() > 0);
}

/// Composite pool key isolating local OpenCode 2.x servers by instance, binary, canonical workspace
/// path, custom env, authorized external MCP fingerprint (`workspace_mcp_hash`), and trust state.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct ServerKey {
    instance_id: String,
    executable: PathBuf,
    workspace: PathBuf,
    env_fingerprint: String,
    workspace_mcp_hash: String,
    project_trusted: bool,
}

/// Builds the deterministic local server pool key isolating distinct workspaces, MCP sets, and trust states.
pub(crate) fn build_server_key(
    settings: &ProviderSettings,
    executable: PathBuf,
    workspace: &Path,
    workspace_mcp_hash: &str,
    project_trusted: bool,
) -> ServerKey {
    let canonical_workspace =
        dunce::canonicalize(workspace).unwrap_or_else(|_| workspace.to_path_buf());
    ServerKey {
        instance_id: settings.effective_instance_id().to_string(),
        executable,
        workspace: canonical_workspace,
        env_fingerprint: compute_env_fingerprint(&settings.runtime.environment),
        workspace_mcp_hash: workspace_mcp_hash.to_string(),
        project_trusted,
    }
}

/// Owned local OpenCode 2.x server process shared across concurrent threads of the same instance.
pub(crate) struct LocalServer {
    pub(crate) endpoint: Endpoint,
    child: Mutex<ManagedChild>,
    stderr: StderrCapture,
}

/// Resolves the OpenCode CLI executable from instance overrides, `PATH`, or standard install locations.
pub(crate) fn locate(settings: &ProviderSettings) -> Result<PathBuf, process::CliProbeError> {
    let configured = effective_binary_path(settings);
    let mut fallbacks = Vec::new();
    if let Some(dir) = opencode_native_bin_dir() {
        fallbacks.push(dir);
    }
    if let Some(dir) = process::local_bin_dir() {
        fallbacks.push(dir);
    }
    process::resolve_executable_with_fallbacks(
        "opencode",
        configured.as_deref(),
        &fallbacks,
        |path| {
            process::npm_entry(
                path,
                &[
                    "@opencode/cli/bin/opencode.exe",
                    "@opencode/cli/bin/opencode",
                    "opencode-ai/bin/opencode.exe",
                ],
            )
        },
    )
}

/// Probes the local OpenCode CLI binary version with custom instance environment variables applied.
pub(crate) async fn probe_local_cli(
    settings: &ProviderSettings,
) -> Result<(PathBuf, String), ProbeError> {
    let path = locate(settings).map_err(ProbeError::from_cli_error)?;
    let mut command = process::cli_command(&path).map_err(ProbeError::message)?;
    apply_instance_env(&mut command, &settings.runtime.environment);
    let version = process::read_version(command, "OpenCode")
        .await
        .map_err(ProbeError::from_cli_error)?;
    let validated = validate_v2_semver(&version, false)?;
    Ok((path, validated))
}

/// Acquires a shared local OpenCode 2.x server isolated by `(settings, workspace_mcp_hash,
/// project_trusted)`, spawning on demand when absent or exited. Untrusted workspaces run with
/// `OPENCODE_DISABLE_PROJECT_CONFIG=1`, and distinct MCP server sets never share server state.
pub(crate) async fn acquire_local_server(
    servers: &LocalServers,
    settings: &ProviderSettings,
    workspace: &Path,
    workspace_mcp_hash: &str,
    project_trusted: bool,
) -> Result<Arc<LocalServer>, ProbeError> {
    let path = locate(settings).map_err(ProbeError::message)?;
    let key = build_server_key(
        settings,
        path.clone(),
        workspace,
        workspace_mcp_hash,
        project_trusted,
    );

    // Hold the pool lock across lookup and cold startup so concurrent threads share one process.
    let mut guard = servers.lock().await;
    prune_expired_servers(&mut guard);
    if let Some(existing) = guard.get(&key).and_then(Weak::upgrade) {
        let wait_result = existing.child.lock().await.try_wait();
        match wait_result {
            Ok(None) => return Ok(existing),
            Ok(Some(status)) => {
                if let Some(tail) = existing
                    .stderr
                    .redacted_snippet(&settings.runtime.secret_values)
                    .await
                {
                    log::warn!("Shared local OpenCode server exited ({status}); stderr: {tail}");
                }
            }
            Err(_) => {}
        }
    }

    let (endpoint, child, stderr) =
        launch_local_v2_server(&path, workspace, settings, project_trusted).await?;
    let server = Arc::new(LocalServer {
        endpoint,
        child: Mutex::new(child),
        stderr,
    });
    guard.insert(key, Arc::downgrade(&server));
    Ok(server)
}

/// Spawns a local OpenCode 2.x server with generated `OPENCODE_PASSWORD` and verifies `GET /api/info`.
async fn launch_local_v2_server(
    executable: &Path,
    workspace: &Path,
    settings: &ProviderSettings,
    project_trusted: bool,
) -> Result<(Endpoint, ManagedChild, StderrCapture), ProbeError> {
    let mut version_cmd = process::cli_command(executable).map_err(ProbeError::message)?;
    apply_instance_env(&mut version_cmd, &settings.runtime.environment);
    let cli_version = process::read_version(version_cmd, "OpenCode")
        .await
        .map_err(ProbeError::message)?;
    validate_v2_semver(&cli_version, false)?;

    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .map_err(|e| ProbeError::message(e.to_string()))?;
    let port = listener
        .local_addr()
        .map_err(|e| ProbeError::message(e.to_string()))?
        .port();
    let password = generate_local_password();
    let url = Url::parse(&format!("http://127.0.0.1:{port}"))
        .map_err(|e| ProbeError::message(e.to_string()))?;
    let api = Endpoint::new(url, Some(&password), false).map_err(ProbeError::message)?;

    let mut command = process::cli_command(executable).map_err(ProbeError::message)?;
    // Strip inherited 1.x password variables so only the managed 2.x `OPENCODE_PASSWORD` takes effect.
    command
        .env_remove("OPENCODE_SERVER_PASSWORD")
        .env_remove("OPENCODE_SERVER_USERNAME");
    apply_instance_env(&mut command, &settings.runtime.environment);
    command
        .args(["serve", "--hostname=127.0.0.1"])
        .arg(format!("--port={port}"))
        .env("OPENCODE_PASSWORD", &password)
        .env("OPENCODE_DISABLE_AUTOUPDATE", "1")
        .current_dir(workspace)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    apply_project_trust_env(&mut command, project_trusted);

    drop(listener);
    let mut child = ManagedChild::spawn(command)
        .map_err(|error| ProbeError::message(format!("无法启动 OpenCode：{error}")))?;
    let stderr_capture = child
        .take_stderr()
        .map(StderrCapture::spawn)
        .unwrap_or_default();
    let mut extra_secrets = Vec::with_capacity(1 + settings.runtime.secret_values.len());
    extra_secrets.push(password);
    extra_secrets.extend(settings.runtime.secret_values.iter().cloned());

    let deadline = Instant::now() + LOCAL_STARTUP_TIMEOUT;
    loop {
        if let Some(status) = child
            .try_wait()
            .map_err(|error| ProbeError::message(error.to_string()))?
        {
            let snippet = stderr_capture.redacted_snippet(&extra_secrets).await;
            let detail = match snippet {
                Some(text) => format!("OpenCode 服务启动失败（{status}）：{text}"),
                None => format!("OpenCode 服务启动失败（{status}）"),
            };
            return Err(ProbeError::message(detail));
        }
        match api.probe_v2_version().await {
            Ok(_) => return Ok((api, child, stderr_capture)),
            Err(error)
                if error.diagnostics.as_ref().is_some_and(|items| {
                    items
                        .iter()
                        .any(|item| item.code == LEGACY_V1_DIAGNOSTIC_CODE)
                }) =>
            {
                return Err(error);
            }
            Err(_) => {}
        }
        if Instant::now() >= deadline {
            let snippet = stderr_capture.redacted_snippet(&extra_secrets).await;
            let detail = match snippet {
                Some(text) => format!("OpenCode 服务启动超时：{text}"),
                None => "OpenCode 服务启动超时".into(),
            };
            return Err(ProbeError::message(detail));
        }
        sleep(Duration::from_millis(100)).await;
    }
}

/// Generates a random 32-byte lowercase hex password for a locally managed OpenCode 2.x server.
fn generate_local_password() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

/// Enforces `OPENCODE_DISABLE_PROJECT_CONFIG=1` on untrusted local OpenCode 2.x servers.
pub(crate) fn apply_project_trust_env(
    command: &mut tokio::process::Command,
    project_trusted: bool,
) {
    if !project_trusted {
        command.env("OPENCODE_DISABLE_PROJECT_CONFIG", "1");
    }
}

/// Applies custom instance environment entries while refusing to reintroduce legacy password vars.
fn apply_instance_env(command: &mut tokio::process::Command, entries: &[(String, String)]) {
    for (name, value) in entries {
        if name.eq_ignore_ascii_case("OPENCODE_SERVER_PASSWORD")
            || name.eq_ignore_ascii_case("OPENCODE_SERVER_USERNAME")
            || name.eq_ignore_ascii_case("OPENCODE_PASSWORD")
        {
            continue;
        }
        command.env(name, value);
    }
}

/// Computes a deterministic non-secret FNV-1a hex fingerprint for custom environment variables.
fn compute_env_fingerprint(entries: &[(String, String)]) -> String {
    let mut sorted: Vec<(&str, &str)> = entries
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    sorted.sort_unstable();
    let mut hash: u64 = 0xcbf29ce484222325;
    for (k, v) in sorted {
        for byte in k
            .as_bytes()
            .iter()
            .chain([&0u8])
            .chain(v.as_bytes())
            .chain([&0xffu8])
        {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x100000001b3);
        }
    }
    format!("{hash:016x}")
}

/// Returns `$HOME/.opencode/bin` or `%USERPROFILE%\.opencode\bin` where OpenCode's native installer places binaries.
fn opencode_native_bin_dir() -> Option<PathBuf> {
    let home = if cfg!(windows) {
        std::env::var_os("USERPROFILE")
    } else {
        std::env::var_os("HOME")
    }?;
    let path = PathBuf::from(home).join(".opencode").join("bin");
    path.is_absolute().then_some(path)
}

/// Resolves candidate local OpenCode `auth.json` credential paths from XDG/platform data directories.
pub(crate) fn opencode_auth_json_candidates(settings: &ProviderSettings) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some((_, xdg)) = settings
        .runtime
        .environment
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("XDG_DATA_HOME"))
    {
        let trimmed = xdg.trim();
        if !trimmed.is_empty() {
            paths.push(PathBuf::from(trimmed).join("opencode").join("auth.json"));
        }
    }
    if let Some(xdg) = std::env::var_os("XDG_DATA_HOME")
        && !xdg.is_empty()
    {
        paths.push(PathBuf::from(xdg).join("opencode").join("auth.json"));
    }
    let home = if cfg!(windows) {
        std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))
    } else {
        std::env::var_os("HOME")
    };
    if let Some(home_dir) = home {
        paths.push(
            PathBuf::from(home_dir)
                .join(".local")
                .join("share")
                .join("opencode")
                .join("auth.json"),
        );
    }
    if cfg!(windows)
        && let Some(local_app_data) = std::env::var_os("LOCALAPPDATA")
        && !local_app_data.is_empty()
    {
        paths.push(
            PathBuf::from(local_app_data)
                .join("opencode")
                .join("auth.json"),
        );
    }
    paths
}

/// Inspects local OpenCode 2.x authentication readiness from instance env, `auth.json`, and ambient env.
pub(crate) fn inspect_local_auth(settings: &ProviderSettings) -> ProviderAuthStatus {
    let candidates = opencode_auth_json_candidates(settings);
    inspect_local_api_or_auth_json(&settings.runtime.environment, &candidates, true)
}
