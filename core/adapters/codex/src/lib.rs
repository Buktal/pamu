//! Codex adapter: connects to `codex app-server` over stdio with version-negotiated JSON-RPC,
//! covering multi-thread reuse, structured reasoning/tool/plan events, approval reverse requests,
//! and native session resume.

mod catalog;
mod compaction;
mod events;
mod fork;
pub mod home;
mod interaction;
mod probe;
mod rpc_client;
mod session;
mod sessions;
mod subagents;
mod turn_input;

#[cfg(test)]
mod tests;
pub use home::{AuthFileFingerprint, fingerprint_auth_file, resolve_codex_auth_file_path};

use std::{path::PathBuf, time::Duration};

use serde_json::{Value, json};
use tokio::sync::mpsc;

use pamu_adapter_support::{
    failure::CliProbeError,
    session::{self as support_session, CorrelationAction, NdjsonChannel},
    stdio::JsonProcess,
};
use pamu_platform::{paths as platform_paths, process};
use pamu_provider_api::{
    ForkNativeSessionRequest, ForkNativeSessionResult, NativeSessionHistory, NativeSessionListPage,
    NativeSessionListRequest, NativeSessionOpError, ProviderAdapter, ProviderCatalog,
    ProviderCommand, ProviderDescription, ProviderError, ProviderEvent, ProviderFuture,
    ProviderKind, ProviderNotice, ProviderSession, ProviderStatus, ResolvedProviderLaunch,
    SessionContext,
};

use self::session::Session;

/// Protocol adapter driving OpenAI Codex CLI (`codex app-server`).
pub struct CodexAdapter;

impl ProviderAdapter for CodexAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "codex",
            name: "Codex",
            supports_server_url: false,
            capabilities: ProviderKind::Codex.baseline_capabilities(),
        }
    }

    fn probe(&self, launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
        Box::pin(probe::run_probe(launch))
    }

    fn list_catalog(
        &self,
        workspace: PathBuf,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ProviderCatalog, ProviderError>> {
        Box::pin(catalog::run_list_catalog(workspace, launch))
    }

    fn fork_native_session(
        &self,
        request: ForkNativeSessionRequest,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ForkNativeSessionResult, NativeSessionOpError>> {
        Box::pin(fork::run_fork_native_session(request, launch))
    }

    /// Lists top-level Codex native threads via `thread/list`, excluding subagent and ephemeral threads.
    fn list_native_sessions(
        &self,
        request: NativeSessionListRequest,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<NativeSessionListPage, NativeSessionOpError>> {
        Box::pin(sessions::run_list_native_sessions(request, launch))
    }

    /// Reads normalized read-only turn history for one Codex native thread via `thread/read`.
    fn read_native_session_history(
        &self,
        native_session: String,
        workspace: Option<PathBuf>,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<NativeSessionHistory, NativeSessionOpError>> {
        Box::pin(sessions::run_read_native_session_history(
            native_session,
            workspace,
            launch,
        ))
    }

    fn continuation_identity(&self, launch: &ResolvedProviderLaunch) -> Option<String> {
        Some(home::continuation_identity(launch))
    }

    fn overrides_native_mcp_by_name(&self) -> bool {
        true
    }

    fn connect(
        &self,
        context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
        Box::pin(async move {
            let path = locate(&context.launch.spec)?;
            let spec_for_home = context.launch.spec.clone();
            let resolved_home =
                tokio::task::spawn_blocking(move || home::prepare_codex_home(&spec_for_home))
                    .await
                    .map_err(|err| {
                        ProviderError::ConnectionFailed(format!(
                            "prepare codex home task failed: {err}"
                        ))
                    })?;
            let trust_launch =
                home::build_codex_trust_launch(&context.workspace, &context.workspace_trust);
            let mut command =
                process::cli_command(&path).map_err(ProviderError::ConnectionFailed)?;
            command
                .args(&resolved_home.extra_args)
                .args(&trust_launch.args)
                .arg("app-server")
                .current_dir(&context.workspace);
            // Apply MCP forwarded env vars before Pamu's own Codex runtime env so host credentials and CODEX_HOME always win.
            for (key, value) in &trust_launch.env {
                command.env(key, value);
            }
            home::apply_codex_env(&mut command, &context.launch, &resolved_home);
            let process = JsonProcess::spawn_with_secrets(
                command,
                context.launch.runtime.secret_values.clone(),
            )
            .map_err(ProviderError::ConnectionFailed)?;
            let (session, input, output) = support_session::session_channels();
            tokio::spawn(run(process, context, trust_launch.warnings, input, output));
            Ok(session)
        })
    }
}

/// Resolves the Codex CLI executable from launch spec override, PATH, or standard install directories.
pub(crate) fn locate(
    spec: &pamu_provider_api::ProviderLaunchSpec,
) -> Result<PathBuf, CliProbeError> {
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

/// Opens a Codex thread, runs the active session loop, closes the subprocess, and emits `Disconnected`.
async fn run(
    process: JsonProcess,
    context: SessionContext,
    startup_notices: Vec<ProviderNotice>,
    input: mpsc::Receiver<ProviderCommand>,
    events: mpsc::Sender<ProviderEvent>,
) {
    let mut peer = Peer::new(process);
    let workspace = context.workspace.clone();
    let result = open(&mut peer, context).await;
    let reason = match result {
        Ok(native_session) => {
            let mut session = Session::new(peer, workspace, native_session, events.clone());
            for notice in startup_notices {
                if events
                    .send(ProviderEvent::Notice {
                        turn_id: None,
                        notice,
                    })
                    .await
                    .is_err()
                {
                    session.peer.close().await;
                    return;
                }
            }
            let result = session.run(input).await;
            session.peer.close().await;
            result
                .err()
                .unwrap_or_else(|| "Codex session closed".into())
        }
        Err(error) => {
            peer.close().await;
            error
        }
    };
    let _ = events.send(ProviderEvent::Disconnected { reason }).await;
}

/// Performs the Codex `initialize` handshake and starts or resumes the bound native thread.
async fn open(peer: &mut Peer, context: SessionContext) -> Result<String, String> {
    peer.call(
        "initialize",
        json!({
            "clientInfo": { "name": "pamu", "title": "Pamu", "version": env!("CARGO_PKG_VERSION") },
            "capabilities": { "experimentalApi": true },
        }),
    )
    .await?;
    peer.send_frame(&json!({ "method": "initialized" })).await?;
    let cwd = context.workspace;
    let result = match context.native_session.as_ref() {
        Some(id) => {
            peer.call("thread/resume", json!({ "threadId": id, "cwd": cwd }))
                .await?
        }
        None => peer.call("thread/start", json!({ "cwd": cwd })).await?,
    };
    let native_session = result["thread"]["id"]
        .as_str()
        .ok_or("Codex did not return a native thread ID")?;
    if context
        .native_session
        .is_some_and(|id| native_session != id)
    {
        return Err("Codex returned an unbound thread".into());
    }
    Ok(native_session.into())
}
