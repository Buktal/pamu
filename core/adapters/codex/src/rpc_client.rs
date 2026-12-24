//! Codex CLI discovery, JSON-RPC peer framing (`Peer`), and short-lived `codex app-server`
//! client shared across probe, catalog, fork, native session ops, and live sessions. Always spawns
//! with `JsonProcess::spawn_with_secrets` so every crash, EOF, or protocol error redacts secrets.

use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use serde_json::{Value, json};
use tokio::time::timeout;

use pamu_adapter_support::{
    failure::CliProbeError,
    session::{CorrelationAction, NdjsonChannel},
    stdio::JsonProcess,
};
use pamu_platform::{paths as platform_paths, process};
use pamu_provider_api::{ProviderLaunchSpec, ResolvedProviderLaunch, WorkspaceSessionTrustPolicy};

use crate::home;

/// Resolves the Codex CLI executable from launch spec override, PATH, or standard install directories.
pub(crate) fn locate(spec: &ProviderLaunchSpec) -> Result<PathBuf, CliProbeError> {
    let configured = home::configured_binary_path(spec);
    let mut fallbacks = Vec::new();
    if let Some(dir) = platform_paths::local_app_data_dir() {
        fallbacks.push(
            dir.join("Programs")
                .join("OpenAI")
                .join("Codex")
                .join("bin"),
        );
    }
    if let Some(dir) = platform_paths::local_bin_dir() {
        fallbacks.push(dir);
    }
    process::resolve_executable_with_fallbacks("codex", configured.as_deref(), &fallbacks, |path| {
        process::npm_entry(path, &["@openai/codex/bin/codex.js"])
    })
    .map_err(CliProbeError::from)
}

/// Thin JSON-RPC request/response framing wrapper over a spawned `codex app-server` process,
/// buffering interleaved notifications in FIFO order while awaiting synchronous control RPCs.
pub(crate) struct Peer {
    channel: NdjsonChannel<JsonProcess>,
    next_request: u64,
}

impl Peer {
    /// Creates a new JSON-RPC peer wrapping an active `codex app-server` process.
    pub(crate) fn new(process: JsonProcess) -> Self {
        Self {
            channel: NdjsonChannel::new(process),
            next_request: 0,
        }
    }

    /// Sends one raw JSON-RPC frame (notification or server-request reply) to Codex stdin.
    pub(crate) async fn send_frame(&mut self, frame: &Value) -> Result<(), String> {
        self.channel.send_json(frame).await
    }

    /// Receives the next buffered interleaved frame or reads the next live frame from Codex stdout.
    pub(crate) async fn next_frame(&mut self) -> Result<Option<Value>, String> {
        self.channel.next_frame().await
    }

    /// Sends one JSON-RPC request frame and returns its monotonically allocated request ID.
    pub(crate) async fn send(&mut self, method: &str, params: Value) -> Result<u64, String> {
        self.next_request += 1;
        let id = self.next_request;
        self.channel
            .send_json(&json!({ "id": id, "method": method, "params": params }))
            .await?;
        Ok(id)
    }

    /// Sends a JSON-RPC request and awaits its matching response within the default 20-second deadline.
    pub(crate) async fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.call_within(method, params, Duration::from_secs(20))
            .await
    }

    /// Sends a JSON-RPC request and awaits its matching response within a caller-supplied deadline,
    /// returning the raw JSON-RPC response frame so callers can distinguish explicit RPC errors from
    /// transport disconnects or timeouts.
    pub(crate) async fn call_raw_within(
        &mut self,
        method: &str,
        params: Value,
        deadline: Duration,
    ) -> Result<Value, String> {
        self.next_request += 1;
        let id = self.next_request;
        let request = json!({ "id": id, "method": method, "params": params });
        let timeout_message = format!("Codex {method} request timed out");
        self.channel
            .request_within(
                &request,
                deadline,
                "Codex process exited",
                &timeout_message,
                |frame| {
                    if frame.get("method").is_none() && frame["id"].as_u64() == Some(id) {
                        CorrelationAction::Matched(Ok(frame.clone()))
                    } else if let Some(req_id) =
                        frame.get("id").filter(|_| frame.get("method").is_some())
                    {
                        CorrelationAction::ReplyAndDiscard(reject_frame(req_id))
                    } else {
                        CorrelationAction::Buffer
                    }
                },
            )
            .await
    }

    /// Sends a JSON-RPC request and awaits its matching response within a caller-supplied deadline,
    /// preserving any interleaved notifications in bounded FIFO order for the session loop.
    pub(crate) async fn call_within(
        &mut self,
        method: &str,
        params: Value,
        deadline: Duration,
    ) -> Result<Value, String> {
        let frame = self.call_raw_within(method, params, deadline).await?;
        unpack(frame)
    }

    /// Rejects an unsupported or out-of-turn server reverse request with JSON-RPC `-32601`.
    pub(crate) async fn reject(&mut self, id: &Value) -> Result<(), String> {
        self.channel.send_json(&reject_frame(id)).await
    }

    /// Appends captured redacted stderr tail to an unexpected EOF diagnostic message.
    pub(crate) async fn format_error(&self, message: &str) -> String {
        self.channel.format_error(message).await
    }

    /// Gracefully closes the underlying Codex subprocess.
    pub(crate) async fn close(self) {
        self.channel.close().await;
    }
}

/// Builds a JSON-RPC `-32601` error frame rejecting an out-of-turn server reverse request.
fn reject_frame(id: &Value) -> Value {
    json!({
        "id": id,
        "error": { "code": -32601, "message": "This interaction is unavailable" },
    })
}

/// Extracts a JSON-RPC response `result` or returns its error message.
pub(crate) fn unpack(frame: Value) -> Result<Value, String> {
    if let Some(error) = frame.get("error") {
        return Err(error["message"]
            .as_str()
            .unwrap_or("Codex request failed")
            .into());
    }
    Ok(frame.get("result").cloned().unwrap_or(Value::Null))
}

/// Structured error returned by [`CodexRpcClient::run`].
#[derive(Debug)]
pub(crate) enum CodexRpcError<E> {
    /// Failed to resolve the Codex CLI executable.
    Locate(CliProbeError),
    /// Failed to construct or spawn the `codex app-server` subprocess.
    Spawn(String),
    /// Failed during the initial `initialize` / `initialized` JSON-RPC handshake.
    Handshake(String),
    /// The caller-supplied RPC callback returned its own typed error.
    Inner(E),
    /// The bounded RPC budget elapsed before completion.
    TimedOut,
}

/// Short-lived `codex app-server` RPC runner enforcing secret-redacted stdio spawning and cleanup.
pub(crate) struct CodexRpcClient;

impl CodexRpcClient {
    /// Spawns one isolated `codex app-server` using `JsonProcess::spawn_with_secrets`, completes the
    /// `initialize` + `initialized` handshake, executes `operation` within `budget`, and closes the peer.
    pub(crate) async fn run<T, E, F>(
        launch: &ResolvedProviderLaunch,
        executable_override: Option<&Path>,
        resolved_home_override: Option<&home::ResolvedCodexHome>,
        workspace: Option<&Path>,
        budget: Duration,
        operation: F,
    ) -> Result<T, CodexRpcError<E>>
    where
        F: AsyncFnOnce(&mut Peer) -> Result<T, E>,
    {
        let owned_path;
        let executable = match executable_override {
            Some(path) => path,
            None => {
                owned_path = locate(&launch.spec).map_err(CodexRpcError::Locate)?;
                &owned_path
            }
        };
        let owned_home;
        let resolved_home = match resolved_home_override {
            Some(existing) => existing,
            None => {
                let spec_for_home = launch.spec.clone();
                owned_home =
                    tokio::task::spawn_blocking(move || home::prepare_codex_home(&spec_for_home))
                        .await
                        .map_err(|err| {
                            CodexRpcError::Spawn(format!("Codex home prep failed: {err}"))
                        })?;
                &owned_home
            }
        };

        let mut command = process::cli_command(executable).map_err(CodexRpcError::Spawn)?;
        command.args(&resolved_home.extra_args);
        if let Some(dir) = workspace.filter(|p| p.is_dir()) {
            let trust_launch =
                home::build_codex_trust_launch(dir, &WorkspaceSessionTrustPolicy::default());
            command.args(&trust_launch.args);
            command.arg("app-server");
            command.current_dir(dir);
        } else {
            command.arg("app-server");
        }
        home::apply_codex_env(&mut command, launch, resolved_home);

        let process =
            JsonProcess::spawn_with_secrets(command, launch.runtime.secret_values.clone())
                .map_err(CodexRpcError::Spawn)?;
        let mut peer = Peer::new(process);

        let outcome = timeout(budget, async {
            peer.call_within(
                "initialize",
                json!({
                    "clientInfo": {
                        "name": "pamu",
                        "title": "Pamu",
                        "version": env!("CARGO_PKG_VERSION"),
                    },
                    "capabilities": { "experimentalApi": true },
                }),
                budget,
            )
            .await
            .map_err(CodexRpcError::Handshake)?;
            peer.send_frame(&json!({ "method": "initialized" }))
                .await
                .map_err(CodexRpcError::Handshake)?;
            operation(&mut peer).await.map_err(CodexRpcError::Inner)
        })
        .await;

        peer.close().await;

        match outcome {
            Ok(inner) => inner,
            Err(_) => Err(CodexRpcError::TimedOut),
        }
    }
}
