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
    auth::inspect_local_api_or_auth_json, failure::CliProbeError, stdio::StderrCapture,
};
use pamu_platform::{
    paths as platform_paths,
    process::{self, ManagedChild},
};
use pamu_provider_api::{
    ProviderAuthStatus, ProviderLaunchSpec, ResolvedProviderLaunch, util::sha256_hex,
};

use crate::http::{
    Endpoint, LEGACY_V1_DIAGNOSTIC_CODE, ProbeError, effective_binary_path, effective_server_url,
    validate_v2_semver,
};

/// Startup readiness deadline for a locally spawned `opencode serve` process.
const LOCAL_STARTUP_TIMEOUT: Duration = Duration::from_secs(15);

/// Bounded liveness probe deadline when validating a cached local `opencode serve` process.
const LOCAL_LIVENESS_PROBE_TIMEOUT: Duration = Duration::from_secs(2);

/// Idle TTL keeping recently used local `opencode serve` processes warm for follow-up queries.
const IDLE_LOCAL_SERVER_TTL: Duration = Duration::from_secs(30);

/// Maximum number of idle local `opencode serve` processes pinned concurrently by strong refs.
pub(crate) const MAX_IDLE_LOCAL_SERVERS: usize = 4;

/// Bounded idle retention queue evicting expired entries and oldest deadlines past `cap`.
pub(crate) struct IdleServerPool<T> {
    entries: Vec<(ServerKey, Arc<T>, Instant)>,
    cap: usize,
}

impl<T> IdleServerPool<T> {
    /// Creates an empty idle pool retaining at most `cap` entries.
    pub(crate) fn new(cap: usize) -> Self {
        Self {
            entries: Vec::new(),
            cap,
        }
    }

    /// Removes and returns all entries whose deadline has expired at `now`.
    pub(crate) fn drain_expired(&mut self, now: Instant) -> Vec<(ServerKey, Arc<T>, Instant)> {
        let mut expired = Vec::new();
        self.entries.retain(|entry| {
            if entry.2 > now {
                true
            } else {
                expired.push((entry.0.clone(), Arc::clone(&entry.1), entry.2));
                false
            }
        });
        expired
    }

    /// Inserts or refreshes `server` and returns expired or over-cap entries evicted to drop off-lock.
    pub(crate) fn retain_with_cap(
        &mut self,
        key: &ServerKey,
        server: &Arc<T>,
        now: Instant,
        deadline: Instant,
    ) -> Vec<(ServerKey, Arc<T>, Instant)> {
        let mut evicted = self.drain_expired(now);
        if let Some(existing) = self.entries.iter_mut().find(|(k, _, _)| k == key) {
            existing.1 = Arc::clone(server);
            existing.2 = deadline;
        } else {
            self.entries
                .push((key.clone(), Arc::clone(server), deadline));
            if self.entries.len() > self.cap {
                self.entries.sort_by_key(|(_, _, exp)| *exp);
                let overflow = self.entries.len() - self.cap;
                evicted.extend(self.entries.drain(0..overflow));
            }
        }
        evicted
    }

    /// Removes and returns any idle entries matching both `key` and exact `Arc` pointer identity.
    pub(crate) fn remove_matching(
        &mut self,
        key: &ServerKey,
        target: &Arc<T>,
    ) -> Vec<(ServerKey, Arc<T>, Instant)> {
        let mut removed = Vec::new();
        self.entries.retain(|entry| {
            if &entry.0 == key && Arc::ptr_eq(&entry.1, target) {
                removed.push((entry.0.clone(), Arc::clone(&entry.1), entry.2));
                false
            } else {
                true
            }
        });
        removed
    }

    /// Returns the earliest deadline currently held in the pool, if non-empty.
    pub(crate) fn earliest_deadline(&self) -> Option<Instant> {
        self.entries.iter().map(|(_, _, exp)| *exp).min()
    }

    /// Drains and returns all retained entries.
    pub(crate) fn drain_all(&mut self) -> Vec<(ServerKey, Arc<T>, Instant)> {
        std::mem::take(&mut self.entries)
    }

    /// Returns whether no entries are currently pinned.
    pub(crate) fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

/// Internal state protected by a short-lived synchronous mutex (never held across `.await`).
struct LocalServerPoolState {
    servers: HashMap<ServerKey, Weak<LocalServer>>,
    idle: IdleServerPool<LocalServer>,
    reaper: Option<tokio::task::AbortHandle>,
    starting: HashMap<ServerKey, Arc<Mutex<()>>>,
}

impl Default for LocalServerPoolState {
    /// Creates an empty pool state bounded by `MAX_IDLE_LOCAL_SERVERS`.
    fn default() -> Self {
        Self {
            servers: HashMap::new(),
            idle: IdleServerPool::new(MAX_IDLE_LOCAL_SERVERS),
            reaper: None,
            starting: HashMap::new(),
        }
    }
}

/// Pool of shared local OpenCode 2.x servers with per-key singleflight startup coordination and
/// bounded idle retention so back-to-back auxiliary queries avoid cold-spawning on every call.
#[derive(Default)]
pub(crate) struct LocalServers {
    state: std::sync::Mutex<LocalServerPoolState>,
}

impl Drop for LocalServers {
    /// Immediately aborts the idle reaper and drops all pinned idle servers on pool teardown.
    fn drop(&mut self) {
        self.shutdown();
    }
}

impl LocalServers {
    /// Immediately drains all strongly pinned idle servers and stops the background idle reaper.
    pub(crate) fn shutdown(&self) {
        let (reaper, drained) = {
            let mut guard = self
                .state
                .lock()
                .expect("opencode local servers lock poisoned");
            (guard.reaper.take(), guard.idle.drain_all())
        };
        if let Some(handle) = reaper {
            handle.abort();
        }
        drop(drained);
    }

    /// Pins `server` in the bounded idle pool for `IDLE_LOCAL_SERVER_TTL` so auxiliary queries reuse it.
    fn retain_idle(self: &Arc<Self>, key: &ServerKey, server: &Arc<LocalServer>) {
        let now = Instant::now();
        let deadline = now + IDLE_LOCAL_SERVER_TTL;
        let evicted: Vec<(ServerKey, Arc<LocalServer>, Instant)>;
        let should_spawn_reaper = {
            let mut guard = self
                .state
                .lock()
                .expect("opencode local servers lock poisoned");
            evicted = guard.idle.retain_with_cap(key, server, now, deadline);
            guard.reaper.is_none()
        };
        drop(evicted);
        if should_spawn_reaper && let Ok(rt) = tokio::runtime::Handle::try_current() {
            let weak_pool = Arc::downgrade(self);
            let handle = rt.spawn(async move {
                loop {
                    let next_sleep = {
                        let Some(pool) = weak_pool.upgrade() else {
                            return;
                        };
                        let expired: Vec<(ServerKey, Arc<LocalServer>, Instant)>;
                        let sleep_dur = {
                            let mut guard = pool
                                .state
                                .lock()
                                .expect("opencode local servers lock poisoned");
                            let now = Instant::now();
                            expired = guard.idle.drain_expired(now);
                            match guard.idle.earliest_deadline() {
                                Some(exp) => Some(exp.saturating_duration_since(now)),
                                None => {
                                    guard.reaper = None;
                                    None
                                }
                            }
                        };
                        drop(expired);
                        match sleep_dur {
                            Some(dur) => dur,
                            None => return,
                        }
                    };
                    sleep(next_sleep.max(Duration::from_millis(50))).await;
                }
            });
            let mut guard = self
                .state
                .lock()
                .expect("opencode local servers lock poisoned");
            if guard.reaper.is_none() && !guard.idle.is_empty() {
                guard.reaper = Some(handle.abort_handle());
            } else {
                handle.abort();
            }
        }
    }

    /// Returns a live cached server for `key`, or its per-key singleflight lock when startup is needed.
    fn lookup_or_flight_lock(&self, key: &ServerKey) -> Result<Arc<LocalServer>, Arc<Mutex<()>>> {
        let expired: Vec<(ServerKey, Arc<LocalServer>, Instant)>;
        let result = {
            let mut guard = self
                .state
                .lock()
                .expect("opencode local servers lock poisoned");
            let state = &mut *guard;
            expired = state.idle.drain_expired(Instant::now());
            prune_expired_servers(&mut state.servers);
            state
                .starting
                .retain(|k, lock| state.servers.contains_key(k) || Arc::strong_count(lock) > 1);
            if let Some(existing) = state.servers.get(key).and_then(Weak::upgrade) {
                Ok(existing)
            } else {
                let flight_lock = state
                    .starting
                    .entry(key.clone())
                    .or_insert_with(|| Arc::new(Mutex::new(())))
                    .clone();
                Err(flight_lock)
            }
        };
        drop(expired);
        result
    }

    /// Looks up any live cached server matching `(instance_id, executable, env_fingerprint)`,
    /// preferring an entry whose workspace matches `canonical_workspace` when available.
    pub(crate) fn find_running_for_instance(
        &self,
        instance_id: &str,
        executable: &Path,
        env_fingerprint: &str,
        canonical_workspace: &Path,
    ) -> Vec<Arc<LocalServer>> {
        let mut guard = self
            .state
            .lock()
            .expect("opencode local servers lock poisoned");
        prune_expired_servers(&mut guard.servers);
        let mut preferred = Vec::new();
        let mut fallback = Vec::new();
        for (key, weak) in &guard.servers {
            if key.instance_id != instance_id
                || key.executable != executable
                || key.env_fingerprint != env_fingerprint
            {
                continue;
            }
            let Some(server) = weak.upgrade() else {
                continue;
            };
            if key.workspace == canonical_workspace {
                preferred.push(server);
            } else {
                fallback.push(server);
            }
        }
        preferred.extend(fallback);
        preferred
    }

    /// Inserts a newly started `LocalServer` weak handle into the shared pool.
    fn insert(&self, key: ServerKey, server: &Arc<LocalServer>) {
        let mut guard = self
            .state
            .lock()
            .expect("opencode local servers lock poisoned");
        prune_expired_servers(&mut guard.servers);
        guard.servers.insert(key, Arc::downgrade(server));
    }

    /// Fetches the current live server for `key` if still present in the pool.
    fn get_live(&self, key: &ServerKey) -> Option<Arc<LocalServer>> {
        let mut guard = self
            .state
            .lock()
            .expect("opencode local servers lock poisoned");
        prune_expired_servers(&mut guard.servers);
        guard.servers.get(key).and_then(Weak::upgrade)
    }

    /// Removes `key` from both active weak entries and pinned idle entries after confirming exit.
    fn remove_exited(&self, key: &ServerKey, exited: &Arc<LocalServer>) {
        let evicted = {
            let mut guard = self
                .state
                .lock()
                .expect("opencode local servers lock poisoned");
            if guard
                .servers
                .get(key)
                .and_then(Weak::upgrade)
                .is_some_and(|current| Arc::ptr_eq(&current, exited))
            {
                guard.servers.remove(key);
            }
            guard.idle.remove_matching(key, exited)
        };
        drop(evicted);
    }
}

/// Removes expired `Weak<LocalServer>` buckets from the shared pool before cache lookup or insert.
pub(crate) fn prune_expired_servers(pool: &mut HashMap<ServerKey, Weak<LocalServer>>) {
    pool.retain(|_, weak| weak.strong_count() > 0);
}

/// Composite pool key isolating local OpenCode 2.x servers by instance, binary, canonical workspace
/// path, custom env, and authorized external MCP fingerprint (`workspace_mcp_hash`).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct ServerKey {
    instance_id: String,
    executable: PathBuf,
    workspace: PathBuf,
    env_fingerprint: String,
    workspace_mcp_hash: String,
}

/// Builds the deterministic local server pool key isolating distinct workspaces and MCP sets.
pub(crate) fn build_server_key(
    launch: &ResolvedProviderLaunch,
    executable: PathBuf,
    workspace: &Path,
    workspace_mcp_hash: &str,
) -> ServerKey {
    let canonical_workspace =
        dunce::canonicalize(workspace).unwrap_or_else(|_| workspace.to_path_buf());
    ServerKey {
        instance_id: launch.effective_instance_id().to_string(),
        executable,
        workspace: canonical_workspace,
        env_fingerprint: compute_env_fingerprint(&launch.runtime.environment),
        workspace_mcp_hash: workspace_mcp_hash.to_string(),
    }
}

/// Owned local OpenCode 2.x server process shared across concurrent threads of the same instance.
pub(crate) struct LocalServer {
    pub(crate) endpoint: Endpoint,
    child: Mutex<ManagedChild>,
    stderr: StderrCapture,
}

impl LocalServer {
    /// Checks whether the managed child process is running and its HTTP endpoint responds, logging
    /// a redacted stderr tail if it has exited or stopped accepting connections.
    pub(crate) async fn is_alive(&self, secret_values: &[String]) -> bool {
        match self.child.lock().await.try_wait() {
            Ok(None) => {
                if tokio::time::timeout(
                    LOCAL_LIVENESS_PROBE_TIMEOUT,
                    self.endpoint.probe_v2_version(),
                )
                .await
                .is_ok_and(|res| res.is_ok())
                {
                    return true;
                }
                if let Some(tail) = self.stderr.redacted_snippet(secret_values).await {
                    log::warn!("Shared local OpenCode server became unreachable; stderr: {tail}");
                }
                false
            }
            Ok(Some(status)) => {
                if let Some(tail) = self.stderr.redacted_snippet(secret_values).await {
                    log::warn!("Shared local OpenCode server exited ({status}); stderr: {tail}");
                }
                false
            }
            Err(_) => false,
        }
    }
}

/// Resolves the OpenCode CLI executable from instance overrides, `PATH`, or standard install locations.
pub(crate) fn locate(spec: &ProviderLaunchSpec) -> Result<PathBuf, CliProbeError> {
    let configured = effective_binary_path(spec);
    let mut fallbacks = Vec::new();
    if let Some(dir) = opencode_native_bin_dir() {
        fallbacks.push(dir);
    }
    if let Some(dir) = platform_paths::local_bin_dir() {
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
    .map_err(CliProbeError::from)
}

/// Probes the local OpenCode CLI binary version with custom instance environment variables applied.
pub(crate) async fn probe_local_cli(
    launch: &ResolvedProviderLaunch,
) -> Result<(PathBuf, String), ProbeError> {
    let path = locate(&launch.spec).map_err(ProbeError::from_cli_error)?;
    let mut command = process::cli_probe_command(&path).map_err(ProbeError::message)?;
    apply_instance_env(&mut command, &launch.runtime.environment);
    let version = process::read_version(command, "OpenCode")
        .await
        .map_err(ProbeError::from_cli_error)?;
    let validated = validate_v2_semver(&version, false)?;
    Ok((path, validated))
}

/// Acquires a shared local OpenCode 2.x server isolated by `(launch, workspace_mcp_hash)`,
/// using a per-key singleflight lock so cold startups never block other keys.
pub(crate) async fn acquire_local_server(
    servers: &Arc<LocalServers>,
    launch: &ResolvedProviderLaunch,
    workspace: &Path,
    workspace_mcp_hash: &str,
    disabled_workspace_mcp_names: &[String],
) -> Result<Arc<LocalServer>, ProbeError> {
    let path = locate(&launch.spec).map_err(ProbeError::message)?;
    let key = build_server_key(launch, path.clone(), workspace, workspace_mcp_hash);

    let flight_lock = loop {
        match servers.lookup_or_flight_lock(&key) {
            Ok(existing) => {
                if existing.is_alive(&launch.runtime.secret_values).await {
                    servers.retain_idle(&key, &existing);
                    return Ok(existing);
                }
                servers.remove_exited(&key, &existing);
            }
            Err(lock) => break lock,
        }
    };

    let _flight = flight_lock.lock().await;
    if let Some(existing) = servers.get_live(&key) {
        if existing.is_alive(&launch.runtime.secret_values).await {
            servers.retain_idle(&key, &existing);
            return Ok(existing);
        }
        servers.remove_exited(&key, &existing);
    }

    let (endpoint, child, stderr) =
        launch_local_v2_server(&path, workspace, launch, disabled_workspace_mcp_names).await?;
    let server = Arc::new(LocalServer {
        endpoint,
        child: Mutex::new(child),
        stderr,
    });
    servers.insert(key.clone(), &server);
    servers.retain_idle(&key, &server);
    Ok(server)
}

/// Acquires a verified remote or local endpoint for auxiliary read/fork queries (`catalog`, `fork`,
/// `sessions`), preferring any already-running local `LocalServer` for the same instance before cold-spawning.
pub(crate) async fn acquire_auxiliary_endpoint(
    servers: &Arc<LocalServers>,
    workspace: &Path,
    launch: &ResolvedProviderLaunch,
) -> Result<(Endpoint, Option<Arc<LocalServer>>), ProbeError> {
    if let Some(url) = effective_server_url(&launch.spec) {
        let api = Endpoint::external(
            url,
            launch.runtime.server_password.as_deref(),
            &launch.runtime.secret_values,
        )
        .map_err(ProbeError::message)?;
        api.probe_v2_version().await?;
        return Ok((api, None));
    }

    let executable = locate(&launch.spec).map_err(ProbeError::from_cli_error)?;
    let env_fingerprint = compute_env_fingerprint(&launch.runtime.environment);
    let canonical_workspace =
        dunce::canonicalize(workspace).unwrap_or_else(|_| workspace.to_path_buf());
    for candidate in servers.find_running_for_instance(
        launch.effective_instance_id(),
        &executable,
        &env_fingerprint,
        &canonical_workspace,
    ) {
        if candidate.is_alive(&launch.runtime.secret_values).await {
            return Ok((candidate.endpoint.clone(), Some(candidate)));
        }
    }

    let server = acquire_local_server(servers, launch, workspace, "", &[]).await?;
    Ok((server.endpoint.clone(), Some(server)))
}

/// Deep-merges disabled workspace MCP entries into an optional existing `OPENCODE_CONFIG_CONTENT`
/// JSON payload without discarding user-supplied configuration fields.
pub(crate) fn merge_opencode_config_disabled_mcps(
    existing_json: Option<&str>,
    disabled_names: &[String],
) -> Option<String> {
    if disabled_names.is_empty() {
        return None;
    }
    let mut root = existing_json
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
        .and_then(|val| val.as_object().cloned())
        .unwrap_or_default();
    let mcp_entry = root
        .entry("mcp")
        .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
    if !mcp_entry.is_object() {
        *mcp_entry = serde_json::Value::Object(serde_json::Map::new());
    }
    let mcp_map = mcp_entry.as_object_mut().expect("ensured JSON object");
    for name in disabled_names {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            continue;
        }
        let server_entry = mcp_map
            .entry(trimmed.to_string())
            .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
        if !server_entry.is_object() {
            *server_entry = serde_json::Value::Object(serde_json::Map::new());
        }
        server_entry
            .as_object_mut()
            .expect("ensured JSON object")
            .insert("enabled".into(), serde_json::Value::Bool(false));
    }
    serde_json::to_string(&serde_json::Value::Object(root)).ok()
}

/// Spawns a local OpenCode 2.x server with generated `OPENCODE_PASSWORD` and verifies `GET /api/info`.
pub(crate) async fn launch_local_v2_server(
    executable: &Path,
    workspace: &Path,
    launch: &ResolvedProviderLaunch,
    disabled_workspace_mcp_names: &[String],
) -> Result<(Endpoint, ManagedChild, StderrCapture), ProbeError> {
    let mut version_cmd = process::cli_probe_command(executable).map_err(ProbeError::message)?;
    apply_instance_env(&mut version_cmd, &launch.runtime.environment);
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
    let api = Endpoint::new(url, Some(&password), false, &launch.runtime.secret_values)
        .map_err(ProbeError::message)?;

    let mut command = process::cli_command(executable).map_err(ProbeError::message)?;
    // Strip inherited 1.x password variables so only the managed 2.x `OPENCODE_PASSWORD` takes effect.
    command
        .env_remove("OPENCODE_SERVER_PASSWORD")
        .env_remove("OPENCODE_SERVER_USERNAME");
    apply_instance_env(&mut command, &launch.runtime.environment);
    if let Some(merged_config) = merge_opencode_config_disabled_mcps(
        launch
            .runtime
            .env_value_non_empty("OPENCODE_CONFIG_CONTENT"),
        disabled_workspace_mcp_names,
    ) {
        command.env("OPENCODE_CONFIG_CONTENT", merged_config);
    }
    command
        .args(["serve", "--hostname=127.0.0.1"])
        .arg(format!("--port={port}"))
        .env("OPENCODE_PASSWORD", &password)
        .env("OPENCODE_DISABLE_AUTOUPDATE", "1")
        .current_dir(workspace)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    drop(listener);
    let mut child = ManagedChild::spawn(command)
        .map_err(|error| ProbeError::message(format!("Failed to start OpenCode: {error}")))?;
    let stderr_capture = child
        .take_stderr()
        .map(StderrCapture::spawn)
        .unwrap_or_default();
    let mut extra_secrets = Vec::with_capacity(1 + launch.runtime.secret_values.len());
    extra_secrets.push(password);
    extra_secrets.extend(launch.runtime.secret_values.iter().cloned());

    let deadline = Instant::now() + LOCAL_STARTUP_TIMEOUT;
    loop {
        if let Some(status) = child
            .try_wait()
            .map_err(|error| ProbeError::message(error.to_string()))?
        {
            let snippet = stderr_capture.redacted_snippet(&extra_secrets).await;
            let detail = match snippet {
                Some(text) => format!("OpenCode server failed to start ({status}): {text}"),
                None => format!("OpenCode server failed to start ({status})"),
            };
            return Err(ProbeError::message(detail));
        }
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            return Err(startup_timeout_error(&stderr_capture, &extra_secrets).await);
        };
        match tokio::time::timeout(remaining, api.probe_v2_version()).await {
            Ok(Ok(_)) => return Ok((api, child, stderr_capture)),
            Ok(Err(error))
                if error.diagnostics.as_ref().is_some_and(|items| {
                    items
                        .iter()
                        .any(|item| item.code == LEGACY_V1_DIAGNOSTIC_CODE)
                }) =>
            {
                return Err(error);
            }
            Ok(Err(_)) => {}
            Err(_) => {
                return Err(startup_timeout_error(&stderr_capture, &extra_secrets).await);
            }
        }
        sleep(Duration::from_millis(100)).await;
    }
}

/// Formats a redacted startup-timeout `ProbeError` using any captured OpenCode stderr snippet.
async fn startup_timeout_error(
    stderr_capture: &StderrCapture,
    extra_secrets: &[String],
) -> ProbeError {
    let snippet = stderr_capture.redacted_snippet(extra_secrets).await;
    let detail = match snippet {
        Some(text) => format!("OpenCode server startup timed out: {text}"),
        None => "OpenCode server startup timed out".into(),
    };
    ProbeError::message(detail)
}

/// Generates a random 32-byte lowercase hex password for a locally managed OpenCode 2.x server.
fn generate_local_password() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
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

/// Computes a deterministic SHA-256 hex fingerprint for custom instance environment variables.
pub(crate) fn compute_env_fingerprint(entries: &[(String, String)]) -> String {
    let mut sorted: Vec<(&str, &str)> = entries
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    sorted.sort_unstable();
    let mut material = Vec::new();
    for (k, v) in sorted {
        material.extend_from_slice(&(k.len() as u64).to_le_bytes());
        material.extend_from_slice(k.as_bytes());
        material.extend_from_slice(&(v.len() as u64).to_le_bytes());
        material.extend_from_slice(v.as_bytes());
    }
    sha256_hex(&material)
}

/// Returns `$HOME/.opencode/bin` or `%USERPROFILE%\.opencode\bin` where OpenCode's native installer places binaries.
fn opencode_native_bin_dir() -> Option<PathBuf> {
    let path = platform_paths::user_home_dir()?
        .join(".opencode")
        .join("bin");
    path.is_absolute().then_some(path)
}

/// Resolves candidate local OpenCode `auth.json` credential paths from XDG/platform data directories.
pub(crate) fn opencode_auth_json_candidates(launch: &ResolvedProviderLaunch) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(xdg) = launch.runtime.env_value_non_empty("XDG_DATA_HOME") {
        paths.push(PathBuf::from(xdg).join("opencode").join("auth.json"));
    }
    if let Some(local_data) = platform_paths::local_app_data_dir() {
        paths.push(local_data.join("opencode").join("auth.json"));
    }
    if let Some(home_dir) = platform_paths::user_home_dir() {
        let xdg_default = home_dir
            .join(".local")
            .join("share")
            .join("opencode")
            .join("auth.json");
        if !paths.contains(&xdg_default) {
            paths.push(xdg_default);
        }
    }
    paths
}

/// Inspects local OpenCode 2.x authentication readiness from instance env, `auth.json`, and ambient env.
pub(crate) fn inspect_local_auth(launch: &ResolvedProviderLaunch) -> ProviderAuthStatus {
    let candidates = opencode_auth_json_candidates(launch);
    inspect_local_api_or_auth_json(&launch.runtime.environment, &candidates, true)
}
