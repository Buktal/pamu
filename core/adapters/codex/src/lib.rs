//! Codex adapter: connects to `codex app-server` over stdio with version-negotiated JSON-RPC,
//! covering multi-thread reuse, structured reasoning/tool/plan events, approval reverse requests,
//! and native session resume.

mod catalog;
mod compaction;
mod events;
mod fork;
mod handoff;
pub mod home;
mod interaction;
mod probe;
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
    process::{self, CliProbeError, JsonProcess},
    session::{self as support_session, CorrelationAction, NdjsonChannel},
};
use pamu_provider_api::{
    ForkNativeSessionRequest, ForkNativeSessionResult, NativeSessionHistory, NativeSessionListPage,
    NativeSessionListRequest, NativeSessionOpError, ProviderAdapter, ProviderCapabilities,
    ProviderCatalog, ProviderCommand, ProviderDescription, ProviderEvent, ProviderFuture,
    ProviderSession, ProviderSettings, ProviderStatus, SessionContext,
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
            capabilities: ProviderCapabilities {
                text_streaming: true,
                tool_progress: true,
                interrupt: true,
                approval: true,
                question: true,
                resume: true,
                image_inline: true,
                pdf_inline: false,
                max_inline_attachment_bytes: Some(20 * 1024 * 1024),
                max_inline_total_bytes: Some(50 * 1024 * 1024),
                model_catalog: true,
                slash_commands: false,
                hot_switch_model: true,
                hot_switch_permission: true,
                compact: true,
                compact_custom_instructions: false,
                fork_session: true,
                fork_at_turn: true,
                list_native_sessions: true,
                subagents: true,
                subagent_cancel: true,
                inject_history: true,
                context_usage: true,
                dynamic_capabilities: false,
            },
        }
    }

    fn probe(&self, settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        Box::pin(probe::run_probe(settings))
    }

    fn list_catalog(
        &self,
        workspace: PathBuf,
        settings: ProviderSettings,
    ) -> ProviderFuture<Result<ProviderCatalog, String>> {
        Box::pin(catalog::run_list_catalog(workspace, settings))
    }

    fn fork_native_session(
        &self,
        request: ForkNativeSessionRequest,
        settings: ProviderSettings,
    ) -> ProviderFuture<Result<ForkNativeSessionResult, NativeSessionOpError>> {
        Box::pin(fork::run_fork_native_session(request, settings))
    }

    /// Lists top-level Codex native threads via `thread/list`, excluding subagent and ephemeral threads.
    fn list_native_sessions(
        &self,
        request: NativeSessionListRequest,
        settings: ProviderSettings,
    ) -> ProviderFuture<Result<NativeSessionListPage, NativeSessionOpError>> {
        Box::pin(sessions::run_list_native_sessions(request, settings))
    }

    /// Reads normalized read-only turn history for one Codex native thread via `thread/read`.
    fn read_native_session_history(
        &self,
        native_session: String,
        workspace: Option<PathBuf>,
        settings: ProviderSettings,
    ) -> ProviderFuture<Result<NativeSessionHistory, NativeSessionOpError>> {
        Box::pin(sessions::run_read_native_session_history(
            native_session,
            workspace,
            settings,
        ))
    }

    fn continuation_identity(&self, settings: &ProviderSettings) -> Option<String> {
        Some(home::continuation_identity(settings))
    }

    fn connect(&self, context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        Box::pin(async move {
            let path = locate(&context.settings)?;
            let resolved_home = home::prepare_codex_home(&context.settings);
            let trust_args =
                home::build_codex_trust_args(&context.workspace, &context.workspace_trust);
            let mut command = process::cli_command(&path)?;
            command
                .args(&resolved_home.extra_args)
                .args(&trust_args)
                .arg("app-server")
                .current_dir(&context.workspace);
            home::apply_codex_env(&mut command, &context.settings, &resolved_home);
            if let Some(ref endpoint) = context.workspace_trust.injected_mcp_endpoint {
                command.env("PAMU_MCP_ROUTER_TOKEN", &endpoint.bearer_token);
            } else {
                command.env_remove("PAMU_MCP_ROUTER_TOKEN");
            }
            let process = JsonProcess::spawn(command)?;
            let (session, input, output) = support_session::session_channels();
            tokio::spawn(run(process, context, input, output));
            Ok(session)
        })
    }
}

/// Resolves the Codex CLI executable from settings override, PATH, or standard install directories.
pub(crate) fn locate(settings: &ProviderSettings) -> Result<PathBuf, CliProbeError> {
    let configured = home::configured_binary_path(settings);
    let mut fallbacks = Vec::new();
    if let Some(dir) = process::local_app_data_dir() {
        fallbacks.push(
            dir.join("Programs")
                .join("OpenAI")
                .join("Codex")
                .join("bin"),
        );
    }
    if let Some(dir) = process::local_bin_dir() {
        fallbacks.push(dir);
    }
    process::resolve_executable_with_fallbacks("codex", configured.as_deref(), &fallbacks, |path| {
        process::npm_entry(path, &["@openai/codex/bin/codex.js"])
    })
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
        let timeout_message = format!("Codex 的 {method} 请求超时");
        self.channel
            .request_within(
                &request,
                deadline,
                "Codex 进程已退出",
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
        return Err(error["message"].as_str().unwrap_or("Codex 请求失败").into());
    }
    Ok(frame.get("result").cloned().unwrap_or(Value::Null))
}

/// Opens a Codex thread, runs the active session loop, closes the subprocess, and emits `Disconnected`.
async fn run(
    process: JsonProcess,
    context: SessionContext,
    input: mpsc::Receiver<ProviderCommand>,
    events: mpsc::Sender<ProviderEvent>,
) {
    let mut peer = Peer::new(process);
    let workspace = context.workspace.clone();
    let result = open(&mut peer, context).await;
    let reason = match result {
        Ok(native_session) => {
            let mut session = Session::new(peer, workspace, native_session, events.clone());
            let result = session.run(input).await;
            session.peer.close().await;
            result.err().unwrap_or_else(|| "Codex 会话已关闭".into())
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
        .ok_or("Codex 未返回原生线程 ID")?;
    if context
        .native_session
        .is_some_and(|id| native_session != id)
    {
        return Err("Codex 返回了未绑定的线程".into());
    }
    Ok(native_session.into())
}
