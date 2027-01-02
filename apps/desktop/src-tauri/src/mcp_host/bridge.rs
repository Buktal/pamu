//! Windowless `pamu mcp` NDJSON line-aware reconnect bridge over same-user local IPC.
//! Keeps stdout strictly protocol-only, auto-launches `pamu --background` with bounded exponential
//! backoff (50ms -> 500ms, 15s total), caches the initial handshake, fails in-flight requests with
//! JSON-RPC `-32000` on disconnect without blindly replaying side effects, and replays the cached
//! handshake after reconnecting.

use std::{io, path::PathBuf, process::Stdio, time::Duration};

use pamu_platform::local_ipc::{LocalIpcEndpoint, LocalIpcStream, derive_local_ipc_endpoint};
use serde_json::{Value, json};
use tokio::io::{AsyncBufRead, AsyncRead, AsyncWrite, BufReader};

use crate::{
    lifecycle::cli::BACKGROUND_FLAG,
    mcp_host::framing::{MAX_BRIDGE_LINE_BYTES, read_bounded_ndjson_line, write_ndjson_line},
};

/// Total connection and autostart budget before the stdio bridge gives up.
pub const BRIDGE_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

/// Initial exponential backoff delay while waiting for a freshly launched background host.
pub const BRIDGE_BACKOFF_INITIAL: Duration = Duration::from_millis(50);

/// Maximum per-attempt backoff delay while waiting for the local IPC endpoint.
pub const BRIDGE_BACKOFF_MAX: Duration = Duration::from_millis(500);

/// JSON-RPC server error code returned to fail in-flight requests on host disconnect.
pub const JSONRPC_DISCONNECTED_CODE: i64 = -32000;

/// Maximum in-flight request IDs tracked simultaneously to guard memory.
const MAX_PENDING_REQUESTS: usize = 1024;

/// Connection and exponential-backoff timing configuration for the NDJSON bridge.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BridgeConnectConfig {
    pub connect_timeout: Duration,
    pub backoff_initial: Duration,
    pub backoff_max: Duration,
}

impl Default for BridgeConnectConfig {
    /// Returns the production connection timing defaults (`15s` budget, `50ms -> 500ms` backoff).
    fn default() -> Self {
        Self {
            connect_timeout: BRIDGE_CONNECT_TIMEOUT,
            backoff_initial: BRIDGE_BACKOFF_INITIAL,
            backoff_max: BRIDGE_BACKOFF_MAX,
        }
    }
}

/// Resolves the deterministic local IPC endpoint for `app_identifier` without booting Tauri GUI.
pub fn resolve_default_bridge_endpoint_for(app_identifier: &str) -> io::Result<LocalIpcEndpoint> {
    let home = pamu_platform::paths::user_home_dir().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::NotFound,
            "could not determine user home directory for Pamu data dir",
        )
    })?;
    let sub_dir = if app_identifier.trim().ends_with(".dev") {
        "dev"
    } else {
        "data"
    };
    let data_dir: PathBuf = home.join(".pamu").join(sub_dir);
    derive_local_ipc_endpoint(app_identifier, &data_dir)
}

/// Launches the current `pamu` executable silently with `--background` and loopback `NO_PROXY`.
pub fn spawn_background_desktop_host() -> io::Result<()> {
    let exe = pamu_platform::paths::current_executable_path()?;
    let mut cmd = pamu_platform::process::std_command(exe);
    cmd.arg(BACKGROUND_FLAG)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    pamu_platform::process::apply_loopback_no_proxy_std_env(&mut cmd);
    let child = cmd.spawn()?;
    #[cfg(unix)]
    {
        let mut child = child;
        let _ = std::thread::Builder::new()
            .name("pamu-bg-reaper".to_string())
            .spawn(move || {
                let _ = child.wait();
            });
    }
    #[cfg(not(unix))]
    drop(child);
    Ok(())
}

/// Entrypoint invoked by `pamu mcp` before Tauri setup; drives `stdio_pipes()` to the local IPC bridge.
pub fn run_stdio_bridge(app_identifier: &str) -> i32 {
    let endpoint = match resolve_default_bridge_endpoint_for(app_identifier) {
        Ok(endpoint) => endpoint,
        Err(err) => {
            eprintln!("pamu mcp: failed to resolve local IPC endpoint: {err}");
            return 1;
        }
    };
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(err) => {
            eprintln!("pamu mcp: failed to initialize async runtime: {err}");
            return 1;
        }
    };
    runtime.block_on(async move {
        let (reader, writer) = rmcp::transport::io::stdio_pipes();
        match run_ndjson_bridge(
            reader,
            writer,
            endpoint,
            BridgeConnectConfig::default(),
            spawn_background_desktop_host,
        )
        .await
        {
            Ok(()) => 0,
            Err(err) => {
                eprintln!("pamu mcp: bridge terminated with error: {err}");
                1
            }
        }
    })
}

/// Mutable handshake cache and in-flight JSON-RPC request ID tracker for one stdio bridge session.
#[derive(Default)]
struct BridgeState {
    cached_initialize: Option<(String, String)>,
    initialize_completed: bool,
    cached_initialized: Option<String>,
    pending_ids: Vec<(String, Value)>,
}

impl BridgeState {
    /// Inspects an outbound client NDJSON line, caching initial handshake frames and pending IDs.
    fn on_client_line(&mut self, line: &str) {
        let Ok(Value::Object(map)) = serde_json::from_str::<Value>(line) else {
            return;
        };
        let method = map.get("method").and_then(Value::as_str);
        let id = map.get("id").filter(|val| !val.is_null());
        if let (Some(method), Some(id_val)) = (method, id) {
            let key = canonical_id_key(id_val);
            if method == "initialize" && self.cached_initialize.is_none() {
                self.cached_initialize = Some((key.clone(), line.to_string()));
            }
            if !self
                .pending_ids
                .iter()
                .any(|(existing, _)| existing == &key)
            {
                if self.pending_ids.len() >= MAX_PENDING_REQUESTS {
                    self.pending_ids.remove(0);
                }
                self.pending_ids.push((key, id_val.clone()));
            }
        } else if method == Some("notifications/initialized") && self.cached_initialized.is_none() {
            self.cached_initialized = Some(line.to_string());
        }
    }

    /// Inspects an inbound server NDJSON line, clearing resolved request IDs and marking init done.
    fn on_server_line(&mut self, line: &str) {
        let Ok(Value::Object(map)) = serde_json::from_str::<Value>(line) else {
            return;
        };
        if map.contains_key("method") {
            return;
        }
        let Some(id_val) = map.get("id").filter(|val| !val.is_null()) else {
            return;
        };
        let key = canonical_id_key(id_val);
        if let Some((init_key, _)) = &self.cached_initialize
            && init_key == &key
            && map.contains_key("result")
        {
            self.initialize_completed = true;
        }
        self.pending_ids.retain(|(existing, _)| existing != &key);
    }

    /// Drains all in-flight request IDs after disconnect, clearing an incomplete handshake cache.
    fn take_pending_on_disconnect(&mut self) -> Vec<Value> {
        if let Some((init_key, _)) = &self.cached_initialize
            && self.pending_ids.iter().any(|(key, _)| key == init_key)
        {
            self.cached_initialize = None;
            self.initialize_completed = false;
        }
        self.pending_ids.drain(..).map(|(_, id)| id).collect()
    }
}

/// Runs the NDJSON line-aware reconnect bridge between `reader`/`writer` and `endpoint`.
pub async fn run_ndjson_bridge<R, W, F>(
    reader: R,
    mut writer: W,
    endpoint: LocalIpcEndpoint,
    config: BridgeConnectConfig,
    mut launch_background: F,
) -> io::Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
    F: FnMut() -> io::Result<()>,
{
    let mut client_reader = BufReader::new(reader);
    let mut client_buf = Vec::new();
    let mut state = BridgeState::default();
    let initial_stream = connect_with_autostart(&endpoint, config, &mut launch_background).await?;
    let (initial_read, mut pipe_writer) = tokio::io::split(initial_stream);
    let mut pipe_reader = BufReader::new(initial_read);

    loop {
        let mut pipe_buf = Vec::new();

        let client_eof = pump_connected_session(
            &mut client_reader,
            &mut client_buf,
            &mut writer,
            &mut pipe_reader,
            &mut pipe_buf,
            &mut pipe_writer,
            &mut state,
        )
        .await?;

        if client_eof {
            return Ok(());
        }

        fail_pending_requests(&mut state, &mut writer).await?;
        eprintln!("pamu mcp: desktop host pipe disconnected; reconnecting");

        (pipe_reader, pipe_writer) =
            reconnect_and_replay_handshake(&endpoint, config, &state, &mut launch_background)
                .await?;
    }
}

/// Split buffered reader and writer halves for an active local IPC stream.
type ReconnectedPipe = (
    BufReader<tokio::io::ReadHalf<LocalIpcStream>>,
    tokio::io::WriteHalf<LocalIpcStream>,
);

/// Reconnects to `endpoint` and replays the cached handshake within `config.connect_timeout`,
/// returning the live buffered reader/writer halves without discarding buffered unread bytes.
async fn reconnect_and_replay_handshake<F>(
    endpoint: &LocalIpcEndpoint,
    config: BridgeConnectConfig,
    state: &BridgeState,
    launch_background: &mut F,
) -> io::Result<ReconnectedPipe>
where
    F: FnMut() -> io::Result<()>,
{
    let deadline = tokio::time::Instant::now() + config.connect_timeout;
    let mut backoff = config.backoff_initial.max(Duration::from_millis(5));
    let mut last_err: Option<io::Error> = None;

    loop {
        let Some(remaining) = deadline.checked_duration_since(tokio::time::Instant::now()) else {
            return Err(last_err.unwrap_or_else(|| {
                io::Error::new(
                    io::ErrorKind::TimedOut,
                    "timed out reconnecting and replaying handshake to Pamu desktop host",
                )
            }));
        };
        let attempt_cfg = BridgeConnectConfig {
            connect_timeout: remaining,
            backoff_initial: config.backoff_initial,
            backoff_max: config.backoff_max,
        };
        let stream = connect_with_autostart(endpoint, attempt_cfg, launch_background).await?;
        let (replay_read, mut replay_write) = tokio::io::split(stream);
        let mut replay_reader = BufReader::new(replay_read);
        match replay_handshake(state, &mut replay_reader, &mut replay_write, deadline).await {
            Ok(()) => return Ok((replay_reader, replay_write)),
            Err(err) => {
                last_err = Some(err);
                let Some(rem) = deadline.checked_duration_since(tokio::time::Instant::now()) else {
                    return Err(last_err.expect("recorded reconnect error"));
                };
                tokio::time::sleep(backoff.min(rem)).await;
                backoff = (backoff * 2).min(config.backoff_max);
            }
        }
    }
}

/// Pumps NDJSON frames bidirectionally until client EOF (`Ok(true)`) or pipe disconnect (`Ok(false)`).
async fn pump_connected_session<CR, CW, PR, PW>(
    client_reader: &mut CR,
    client_buf: &mut Vec<u8>,
    client_writer: &mut CW,
    pipe_reader: &mut PR,
    pipe_buf: &mut Vec<u8>,
    pipe_writer: &mut PW,
    state: &mut BridgeState,
) -> io::Result<bool>
where
    CR: AsyncBufRead + Unpin,
    CW: AsyncWrite + Unpin,
    PR: AsyncBufRead + Unpin,
    PW: AsyncWrite + Unpin,
{
    loop {
        tokio::select! {
            client_line = read_bounded_ndjson_line(client_reader, client_buf, MAX_BRIDGE_LINE_BYTES) => {
                match client_line? {
                    None => return Ok(true),
                    Some(line) => {
                        let trimmed = line.trim_end_matches(['\r', '\n']);
                        if trimmed.trim().is_empty() {
                            continue;
                        }
                        state.on_client_line(trimmed);
                        if write_ndjson_line(pipe_writer, trimmed).await.is_err() {
                            return Ok(false);
                        }
                    }
                }
            }
            pipe_line = read_bounded_ndjson_line(pipe_reader, pipe_buf, MAX_BRIDGE_LINE_BYTES) => {
                match pipe_line {
                    Ok(Some(line)) => {
                        let trimmed = line.trim_end_matches(['\r', '\n']);
                        if trimmed.trim().is_empty() {
                            continue;
                        }
                        state.on_server_line(trimmed);
                        write_ndjson_line(client_writer, trimmed).await?;
                    }
                    Ok(None) | Err(_) => return Ok(false),
                }
            }
        }
    }
}

/// Connects to `endpoint`, launching `--background` once on initial failure and retrying with
/// bounded exponential backoff until `config.connect_timeout` elapses.
async fn connect_with_autostart<F>(
    endpoint: &LocalIpcEndpoint,
    config: BridgeConnectConfig,
    launch_background: &mut F,
) -> io::Result<LocalIpcStream>
where
    F: FnMut() -> io::Result<()>,
{
    if let Ok(stream) = LocalIpcStream::connect(endpoint).await {
        return Ok(stream);
    }
    if let Err(err) = launch_background() {
        eprintln!("pamu mcp: failed to launch background desktop host: {err}");
    }
    let deadline = tokio::time::Instant::now() + config.connect_timeout;
    let mut backoff = config.backoff_initial;
    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "timed out waiting for Pamu desktop host local IPC endpoint",
            ));
        }
        let sleep_for = backoff.min(deadline.saturating_duration_since(now));
        tokio::time::sleep(sleep_for).await;
        if let Ok(stream) = LocalIpcStream::connect(endpoint).await {
            return Ok(stream);
        }
        backoff = backoff.saturating_mul(2).min(config.backoff_max);
    }
}

/// Emits JSON-RPC `-32000` errors for every in-flight request ID after a pipe disconnect.
async fn fail_pending_requests<W: AsyncWrite + Unpin>(
    state: &mut BridgeState,
    client_writer: &mut W,
) -> io::Result<()> {
    for id in state.take_pending_on_disconnect() {
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": JSONRPC_DISCONNECTED_CODE,
                "message": "Pamu desktop host disconnected while request was in flight; verify side effects before retrying."
            }
        });
        let encoded = serde_json::to_string(&payload)
            .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
        write_ndjson_line(client_writer, &encoded).await?;
    }
    Ok(())
}

/// Replays the cached `initialize` + `notifications/initialized` handshake on a reconnected pipe
/// within `deadline` and swallows the server's replayed `initialize` response before resuming.
async fn replay_handshake<PR, PW>(
    state: &BridgeState,
    pipe_reader: &mut PR,
    pipe_writer: &mut PW,
    deadline: tokio::time::Instant,
) -> io::Result<()>
where
    PR: AsyncBufRead + Unpin,
    PW: AsyncWrite + Unpin,
{
    if !state.initialize_completed {
        return Ok(());
    }
    let Some((init_id_key, init_line)) = &state.cached_initialize else {
        return Ok(());
    };
    tokio::time::timeout_at(deadline, write_ndjson_line(pipe_writer, init_line))
        .await
        .map_err(|_| {
            io::Error::new(
                io::ErrorKind::TimedOut,
                "timed out replaying initialize handshake within reconnect budget",
            )
        })??;
    let mut scratch = Vec::new();
    loop {
        let Some(line) = tokio::time::timeout_at(
            deadline,
            read_bounded_ndjson_line(pipe_reader, &mut scratch, MAX_BRIDGE_LINE_BYTES),
        )
        .await
        .map_err(|_| {
            io::Error::new(
                io::ErrorKind::TimedOut,
                "timed out replaying initialize handshake within reconnect budget",
            )
        })??
        else {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "desktop host closed pipe during handshake replay",
            ));
        };
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(trimmed)
            && !map.contains_key("method")
            && let Some(id_val) = map.get("id")
            && canonical_id_key(id_val) == *init_id_key
        {
            break;
        }
    }
    if let Some(initialized_line) = &state.cached_initialized {
        tokio::time::timeout_at(deadline, write_ndjson_line(pipe_writer, initialized_line))
            .await
            .map_err(|_| {
                io::Error::new(
                    io::ErrorKind::TimedOut,
                    "timed out replaying initialize handshake within reconnect budget",
                )
            })??;
    }
    Ok(())
}

/// Serializes a JSON-RPC `id` into a canonical comparison key distinguishing `"1"` from `1`.
fn canonical_id_key(id: &Value) -> String {
    serde_json::to_string(id).unwrap_or_default()
}
