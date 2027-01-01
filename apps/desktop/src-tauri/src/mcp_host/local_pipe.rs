//! Same-user local IPC server accepting `LocalIpcStream` connections and serving shared
//! `Arc<McpCore>` sessions directly via `rmcp::serve_server_with_ct` (zero custom RPC framing),
//! plus a degraded responder surfacing controlled headless startup errors when storage fails.

use std::{io, sync::Arc, time::Duration};

use pamu_agent_runtime::{
    diagnostics::{self, stage},
    mcp::{McpCore, McpInvocationScope},
};
use pamu_platform::local_ipc::{LocalIpcEndpoint, LocalIpcListener, LocalIpcStream};
use rmcp::service::serve_server_with_ct;
use serde_json::{Value, json};
use tokio::{
    io::{AsyncWriteExt, BufReader},
    sync::Semaphore,
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

use crate::{
    lifecycle::startup::{HostStartupError, LocalIpcConnectionTracker},
    mcp_host::{bridge::JSONRPC_DISCONNECTED_CODE, framing::read_bounded_ndjson_line},
};

/// Maximum concurrent local IPC client streams served simultaneously by `DesktopHost`.
pub const MAX_LOCAL_IPC_CONNECTIONS: usize = 64;

/// Maximum single NDJSON line length accepted by the degraded startup error responder.
const MAX_DEGRADED_LINE_BYTES: usize = 64 * 1024;

/// Active same-user local IPC server feeding `Arc<McpCore>` via `rmcp::serve_server_with_ct`.
pub struct LocalPipeServer {
    endpoint: LocalIpcEndpoint,
    shutdown: CancellationToken,
    tasks: TaskTracker,
}

impl LocalPipeServer {
    /// Binds `endpoint` and spawns the tracked accept loop feeding `core` over `rmcp`.
    pub fn start(
        endpoint: LocalIpcEndpoint,
        core: Arc<McpCore>,
        tracker: Option<LocalIpcConnectionTracker>,
        parent_shutdown: CancellationToken,
    ) -> io::Result<Self> {
        let listener = LocalIpcListener::bind(&endpoint)?;
        let shutdown = parent_shutdown.child_token();
        let tasks = TaskTracker::new();
        let loop_shutdown = shutdown.clone();
        let loop_tasks = tasks.clone();

        tasks.spawn(async move {
            run_local_pipe_accept_loop(listener, core, tracker, loop_shutdown, loop_tasks).await;
        });

        Ok(Self {
            endpoint,
            shutdown,
            tasks,
        })
    }

    /// Returns the bound local IPC endpoint descriptor.
    pub fn endpoint(&self) -> &LocalIpcEndpoint {
        &self.endpoint
    }

    /// Cancels the accept loop and active pipe sessions and waits up to `budget` to drain.
    pub async fn shutdown(&self, budget: Duration) {
        self.shutdown.cancel();
        self.tasks.close();
        let _ = tokio::time::timeout(budget, self.tasks.wait()).await;
    }
}

/// Accepts local IPC connections up to `MAX_LOCAL_IPC_CONNECTIONS` until `shutdown` cancels.
async fn run_local_pipe_accept_loop(
    mut listener: LocalIpcListener,
    core: Arc<McpCore>,
    tracker: Option<LocalIpcConnectionTracker>,
    shutdown: CancellationToken,
    tasks: TaskTracker,
) {
    let permits = Arc::new(Semaphore::new(MAX_LOCAL_IPC_CONNECTIONS));
    loop {
        tokio::select! {
            biased;
            _ = shutdown.cancelled() => break,
            accepted = listener.accept() => match accepted {
                Ok(stream) => {
                    let Ok(permit) = Arc::clone(&permits).try_acquire_owned() else {
                        diagnostics::failure(stage::HOST, "本地 MCP 管道并发连接数已达上限");
                        drop(stream);
                        continue;
                    };
                    let conn_core = Arc::clone(&core);
                    let controlled_err = tracker
                        .as_ref()
                        .and_then(LocalIpcConnectionTracker::controlled_error);
                    let conn_guard = tracker.as_ref().map(LocalIpcConnectionTracker::acquire_connection);
                    let conn_ct = shutdown.child_token();
                    tasks.spawn(async move {
                        let _permit = permit;
                        let _guard = conn_guard;
                        if let Some(err) = controlled_err {
                            serve_degraded_stream(stream, Arc::new(err), conn_ct).await;
                        } else {
                            serve_local_ipc_stream(conn_core, stream, conn_ct).await;
                        }
                    });
                }
                Err(_) => {
                    if shutdown.is_cancelled() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            }
        }
    }
}

/// Serves one authenticated same-user `LocalIpcStream` directly via `rmcp::serve_server_with_ct`.
async fn serve_local_ipc_stream(
    core: Arc<McpCore>,
    stream: LocalIpcStream,
    shutdown: CancellationToken,
) {
    let session = core.session_for_scope(McpInvocationScope::external(None));
    match serve_server_with_ct(session, stream, shutdown).await {
        Ok(running) => {
            let _ = running.waiting().await;
        }
        Err(err) => {
            log::debug!(
                target: "pamu::mcp",
                "local IPC MCP session ended during handshake: {err}"
            );
        }
    }
}

/// Degraded local IPC responder used in headless `--background` mode when storage failed to open,
/// returning actionable JSON-RPC `-32000` errors instead of popping blocking native dialogs.
pub struct DegradedLocalPipeServer {
    shutdown: CancellationToken,
    tasks: TaskTracker,
}

impl DegradedLocalPipeServer {
    /// Binds `endpoint` and replies to incoming JSON-RPC requests with `error`.
    pub fn start(
        endpoint: LocalIpcEndpoint,
        error: HostStartupError,
        parent_shutdown: CancellationToken,
    ) -> io::Result<Self> {
        let listener = LocalIpcListener::bind(&endpoint)?;
        let shutdown = parent_shutdown.child_token();
        let tasks = TaskTracker::new();
        let loop_shutdown = shutdown.clone();
        let loop_tasks = tasks.clone();
        let shared_error = Arc::new(error);

        tasks.spawn(async move {
            run_degraded_accept_loop(listener, shared_error, loop_shutdown, loop_tasks).await;
        });

        Ok(Self { shutdown, tasks })
    }

    /// Stops the degraded local IPC responder and drains active streams within `budget`.
    pub async fn shutdown(&self, budget: Duration) {
        self.shutdown.cancel();
        self.tasks.close();
        let _ = tokio::time::timeout(budget, self.tasks.wait()).await;
    }
}

/// Accepts local IPC streams in degraded startup mode and replies with controlled JSON-RPC errors.
async fn run_degraded_accept_loop(
    mut listener: LocalIpcListener,
    error: Arc<HostStartupError>,
    shutdown: CancellationToken,
    tasks: TaskTracker,
) {
    let permits = Arc::new(Semaphore::new(MAX_LOCAL_IPC_CONNECTIONS));
    loop {
        tokio::select! {
            biased;
            _ = shutdown.cancelled() => break,
            accepted = listener.accept() => match accepted {
                Ok(stream) => {
                    let Ok(permit) = Arc::clone(&permits).try_acquire_owned() else {
                        drop(stream);
                        continue;
                    };
                    let err_ref = Arc::clone(&error);
                    let conn_ct = shutdown.child_token();
                    tasks.spawn(async move {
                        let _permit = permit;
                        serve_degraded_stream(stream, err_ref, conn_ct).await;
                    });
                }
                Err(_) => {
                    if shutdown.is_cancelled() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            }
        }
    }
}

/// Responds to any NDJSON request on `stream` with a JSON-RPC `-32000` carrying `error`.
async fn serve_degraded_stream(
    stream: LocalIpcStream,
    error: Arc<HostStartupError>,
    shutdown: CancellationToken,
) {
    let (read_half, mut write_half) = tokio::io::split(stream);
    let mut reader = BufReader::new(read_half);
    let mut scratch = Vec::new();

    loop {
        let read_res = tokio::select! {
            biased;
            _ = shutdown.cancelled() => return,
            res = read_bounded_ndjson_line(&mut reader, &mut scratch, MAX_DEGRADED_LINE_BYTES) => res,
        };
        let Ok(Some(text)) = read_res else {
            return;
        };
        let Ok(Value::Object(map)) = serde_json::from_str::<Value>(text.trim()) else {
            continue;
        };
        let Some(id) = map.get("id").filter(|val| !val.is_null()) else {
            continue;
        };
        let reply = json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": JSONRPC_DISCONNECTED_CODE,
                "message": format!("{} (Error ID: {})", error.summary_en, error.error_id),
                "data": {
                    "code": error.code.as_str(),
                    "errorId": error.error_id.to_string(),
                }
            }
        });
        let Ok(mut encoded) = serde_json::to_vec(&reply) else {
            return;
        };
        encoded.push(b'\n');
        if write_half.write_all(&encoded).await.is_err() || write_half.flush().await.is_err() {
            return;
        }
    }
}
