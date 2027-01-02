//! Live Codex app-server session runner: subprocess launch, `initialize`/`thread/*` handshake,
//! per-turn dispatch, reverse-request approval handling, and bounded per-turn reasoning tracking.

use std::{
    collections::{HashMap, VecDeque},
    num::NonZeroUsize,
    path::PathBuf,
};

use lru::LruCache;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use uuid::Uuid;

use pamu_adapter_support::{
    failure::build_provider_failure,
    session as support_session,
    stdio::JsonProcess,
    turn::{MAX_TRACKED_REASONING_ITEMS, NativeOutcome, TurnDriver},
};
use pamu_platform::process;
use pamu_provider_api::{
    INLINE_CODE_COMMENT_INSTRUCTIONS, InteractionReply, PermissionMode, ProviderCommand,
    ProviderError, ProviderEvent, ProviderFailure, ProviderNotice, ProviderSession, SessionContext,
    TurnInput, TurnStatus,
};

use crate::{
    events, home,
    interaction::{self, PendingRequest},
    rpc_client::{Peer, locate_for_launch, unpack},
    subagents::CodexSubagentTracker,
    turn_input::{build_codex_turn_input, codex_turn_policy},
};

/// Discriminates summary vs. content reasoning delta streams per item to prevent duplicate interleaving.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ReasoningChannel {
    Summary,
    Content,
}

/// Per-turn streaming and protocol-specific bookkeeping inside a live Codex session.
pub(crate) struct Turn {
    pub(super) driver: TurnDriver<PendingRequest>,
    pub(super) start_request: u64,
    pub(super) native: Option<String>,
    pub(super) interrupt_request: Option<u64>,
    pub(super) steer_requests: HashMap<u64, Uuid>,
    pub(super) observed_model_id: Option<String>,
    pub(super) accumulated_usage: events::CodexTokenBreakdown,
    pub(crate) reasoning_channel: LruCache<String, ReasoningChannel>,
    pub(super) last_failure: Option<ProviderFailure>,
}

impl Turn {
    /// Creates a fresh per-turn tracking container for a standard or compaction turn.
    pub(crate) fn new(
        driver: TurnDriver<PendingRequest>,
        start_request: u64,
        model_id: Option<String>,
    ) -> Self {
        Self {
            driver,
            start_request,
            native: None,
            interrupt_request: None,
            steer_requests: HashMap::new(),
            observed_model_id: model_id,
            accumulated_usage: events::CodexTokenBreakdown::default(),
            reasoning_channel: LruCache::new(
                NonZeroUsize::new(MAX_TRACKED_REASONING_ITEMS)
                    .expect("MAX_TRACKED_REASONING_ITEMS must be non-zero"),
            ),
            last_failure: None,
        }
    }

    /// Checks and binds `incoming` as the streaming channel for reasoning `key`; returns `false`
    /// if `key` is already bound to the opposite channel.
    pub(crate) fn accept_reasoning_channel(
        &mut self,
        key: &str,
        incoming: ReasoningChannel,
    ) -> bool {
        match self.reasoning_channel.get(key).copied() {
            Some(existing) if existing != incoming => false,
            None => {
                self.reasoning_channel.put(key.to_string(), incoming);
                true
            }
            _ => true,
        }
    }

    /// Releases the tracked reasoning channel entry once a reasoning item completes.
    pub(crate) fn clear_reasoning_channel(&mut self, key: &str) {
        self.reasoning_channel.pop(key);
    }
}

/// Spawns `codex app-server` with trust-policy flags and launches the live session supervision loop.
pub(crate) async fn connect(context: SessionContext) -> Result<ProviderSession, ProviderError> {
    let path = locate_for_launch(&context.launch)?;
    let spec_for_home = context.launch.spec.clone();
    let resolved_home =
        tokio::task::spawn_blocking(move || home::prepare_codex_home(&spec_for_home))
            .await
            .map_err(|err| {
                ProviderError::ConnectionFailed(format!("prepare codex home task failed: {err}"))
            })?;
    let trust_launch = home::build_codex_mcp_launch(&context.workspace_trust);
    let instance_path = context
        .launch
        .runtime
        .env_value_non_empty("PATH")
        .map(std::ffi::OsStr::new);
    let mut command = process::cli_command_with_path(&path, instance_path)
        .map_err(ProviderError::ConnectionFailed)?;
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
    let process =
        JsonProcess::spawn_with_secrets(command, context.launch.runtime.secret_values.clone())
            .map_err(ProviderError::ConnectionFailed)?;
    let (session, input, output) = support_session::session_channels();
    tokio::spawn(run(process, context, trust_launch.warnings, input, output));
    Ok(session)
}

/// Opens a Codex thread (cancellable on `Interrupt`/`Shutdown`), runs the active session loop,
/// closes the subprocess, and emits `Disconnected`.
async fn run(
    process: JsonProcess,
    context: SessionContext,
    startup_notices: Vec<ProviderNotice>,
    mut input: mpsc::Receiver<ProviderCommand>,
    events: mpsc::Sender<ProviderEvent>,
) {
    let mut peer = Peer::new(process);
    let workspace = context.workspace.clone();
    let mut buffered = VecDeque::new();
    let result = {
        let mut open_fut = std::pin::pin!(open(&mut peer, context));
        loop {
            tokio::select! {
                biased;
                command = input.recv() => match command {
                    Some(ProviderCommand::Shutdown) | None => {
                        break Err("Codex session closed".to_string());
                    }
                    Some(ProviderCommand::Interrupt { turn_id }) => {
                        let _ = events
                            .send(ProviderEvent::TurnFinished {
                                turn_id,
                                status: TurnStatus::Interrupted,
                                error: None,
                                failure: None,
                            })
                            .await;
                        break Err("Codex connection interrupted".to_string());
                    }
                    Some(other) => buffered.push_back(other),
                },
                res = &mut open_fut => break res,
            }
        }
    };
    let reason = match result {
        Ok(native_session_id) => {
            let mut session = Session::new(peer, workspace, native_session_id, events.clone());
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
            let result = session.run(input, buffered).await;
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
    let result = match context.native_session_id.as_ref() {
        Some(id) => {
            peer.call(
                "thread/resume",
                json!({
                    "threadId": id,
                    "cwd": cwd,
                    "developerInstructions": INLINE_CODE_COMMENT_INSTRUCTIONS,
                }),
            )
            .await?
        }
        None => {
            peer.call(
                "thread/start",
                json!({
                    "cwd": cwd,
                    "developerInstructions": INLINE_CODE_COMMENT_INSTRUCTIONS,
                }),
            )
            .await?
        }
    };
    let native_session_id = result["thread"]["id"]
        .as_str()
        .ok_or("Codex did not return a native thread ID")?;
    if context
        .native_session_id
        .is_some_and(|id| native_session_id != id)
    {
        return Err("Codex returned an unbound thread".into());
    }
    Ok(native_session_id.into())
}

/// Stateful JSON-RPC session multiplexing Pamu commands against `codex app-server` notifications.
pub(super) struct Session {
    pub(super) peer: Peer,
    workspace: PathBuf,
    pub(super) native_session_id: String,
    last_permission_mode: Option<PermissionMode>,
    last_model_id: Option<String>,
    last_reasoning_effort: Option<String>,
    pub(super) turn: Option<Turn>,
    pub(super) last_native_turn: Option<String>,
    pub(super) last_total_usage: Option<events::CodexTokenBreakdown>,
    pub(super) subagents: CodexSubagentTracker,
    events: mpsc::Sender<ProviderEvent>,
}

impl Session {
    /// Creates an active Codex session bound to `native_session` and `workspace`.
    fn new(
        peer: Peer,
        workspace: PathBuf,
        native_session_id: String,
        events: mpsc::Sender<ProviderEvent>,
    ) -> Self {
        Self {
            peer,
            workspace,
            native_session_id,
            last_permission_mode: None,
            last_model_id: None,
            last_reasoning_effort: None,
            turn: None,
            last_native_turn: None,
            last_total_usage: None,
            subagents: CodexSubagentTracker::default(),
            events,
        }
    }

    /// Drives the bidirectional command/event loop until `Shutdown` or subprocess termination.
    async fn run(
        &mut self,
        mut input: mpsc::Receiver<ProviderCommand>,
        mut buffered: VecDeque<ProviderCommand>,
    ) -> Result<(), String> {
        loop {
            while let Some(command) = buffered.pop_front() {
                if !self
                    .dispatch_command(command, &mut input, &mut buffered)
                    .await?
                {
                    return Ok(());
                }
            }
            tokio::select! {
                command = input.recv() => match command {
                    Some(cmd) => {
                        if !self.dispatch_command(cmd, &mut input, &mut buffered).await? {
                            return Ok(());
                        }
                    }
                    None => return Ok(()),
                },
                frame = self.peer.next_frame() => match frame {
                    Ok(Some(frame)) => self.receive(frame).await?,
                    Ok(None) => return Err(self.peer.format_error("Codex process exited").await),
                    Err(error) => return Err(self.peer.format_error(&error).await),
                },
            }
        }
    }

    /// Dispatches one runtime command; returns `false` when `Shutdown` should end the session loop.
    async fn dispatch_command(
        &mut self,
        command: ProviderCommand,
        input: &mut mpsc::Receiver<ProviderCommand>,
        buffered: &mut VecDeque<ProviderCommand>,
    ) -> Result<bool, String> {
        match command {
            ProviderCommand::Start {
                turn_id,
                input: turn_input,
            } => return self.start(turn_id, turn_input, input, buffered).await,
            ProviderCommand::Interrupt { turn_id } => self.interrupt(turn_id).await?,
            ProviderCommand::Steer {
                turn_id,
                steer_id,
                input: steer_input,
            } => {
                self.steer(turn_id, steer_id, steer_input).await?;
            }
            ProviderCommand::Respond { request_id, reply } => {
                self.respond(request_id, reply).await?
            }
            ProviderCommand::Compact { turn_id, .. } => self.compact(turn_id).await?,
            ProviderCommand::CancelSubagent { native_subagent_id } => {
                self.cancel_subagent(&native_subagent_id).await?;
            }
            ProviderCommand::Shutdown => return Ok(false),
        }
        Ok(true)
    }

    /// Executes `thread/resume` while staying cancellable on `Interrupt` for `turn_id` or `Shutdown`.
    async fn resume_thread_cancellable(
        &mut self,
        turn_id: Uuid,
        input: &mut mpsc::Receiver<ProviderCommand>,
        buffered: &mut VecDeque<ProviderCommand>,
    ) -> Result<bool, String> {
        let params = json!({
            "threadId": self.native_session_id,
            "cwd": self.workspace,
            "developerInstructions": INLINE_CODE_COMMENT_INSTRUCTIONS,
        });
        enum ResumeOutcome {
            Resumed,
            Shutdown,
            Interrupted,
        }
        let outcome = {
            let mut resume_fut = std::pin::pin!(self.peer.call("thread/resume", params));
            loop {
                tokio::select! {
                    biased;
                    command = input.recv() => match command {
                        Some(ProviderCommand::Shutdown) | None => break Ok(ResumeOutcome::Shutdown),
                        Some(ProviderCommand::Interrupt { turn_id: id }) if id == turn_id => {
                            break Ok(ResumeOutcome::Interrupted);
                        }
                        Some(other) => buffered.push_back(other),
                    },
                    res = &mut resume_fut => break res.map(|_| ResumeOutcome::Resumed),
                }
            }
        }?;
        match outcome {
            ResumeOutcome::Resumed => Ok(true),
            ResumeOutcome::Shutdown => Ok(false),
            ResumeOutcome::Interrupted => {
                self.emit(ProviderEvent::TurnFinished {
                    turn_id,
                    status: TurnStatus::Interrupted,
                    error: None,
                    failure: None,
                })
                .await?;
                Err("Codex thread resume interrupted".into())
            }
        }
    }

    /// Starts one turn on the bound Codex thread, refreshing session approvals when permission mode changes.
    async fn start(
        &mut self,
        turn_id: Uuid,
        input: TurnInput,
        commands: &mut mpsc::Receiver<ProviderCommand>,
        buffered: &mut VecDeque<ProviderCommand>,
    ) -> Result<bool, String> {
        if self.turn.is_some() {
            return Err("Codex already has an active turn".into());
        }
        let requested_model = input
            .model_id
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .map(str::to_string);
        let requested_effort = input
            .reasoning_effort
            .as_deref()
            .map(str::trim)
            .filter(|e| !e.is_empty())
            .map(str::to_string);
        // Invalidate session approvals and sticky model/effort overrides whenever permissions change
        // or when explicit model/reasoning overrides reset back to default (`None`).
        let should_resume = self
            .last_permission_mode
            .is_some_and(|prev| prev != input.permission_mode)
            || (self.last_model_id.is_some() && requested_model.is_none())
            || (self.last_reasoning_effort.is_some() && requested_effort.is_none());
        if should_resume
            && !self
                .resume_thread_cancellable(turn_id, commands, buffered)
                .await?
        {
            return Ok(false);
        }
        self.last_permission_mode = Some(input.permission_mode);
        self.last_model_id = requested_model.clone();
        self.last_reasoning_effort = requested_effort.clone();
        self.emit(ProviderEvent::SessionBound {
            turn_id,
            native_session_id: self.native_session_id.clone(),
        })
        .await?;
        let (approval_policy, sandbox_policy) = codex_turn_policy(input.permission_mode);
        let codex_input = build_codex_turn_input(&input).await;
        let mut params = json!({
            "threadId": self.native_session_id,
            "input": codex_input,
            "approvalPolicy": approval_policy,
            "sandboxPolicy": sandbox_policy,
        });
        if let Some(model_id) = requested_model.as_deref() {
            params["model"] = json!(model_id);
        }
        if let Some(effort) = requested_effort.as_deref() {
            params["effort"] = json!(effort);
        }
        let start_request = self.peer.send("turn/start", params).await?;
        self.turn = Some(Turn::new(
            TurnDriver::new(turn_id),
            start_request,
            requested_model,
        ));
        Ok(true)
    }

    /// Stops the active Codex turn, sending `turn/interrupt` immediately if native ID is known.
    async fn interrupt(&mut self, id: Uuid) -> Result<(), String> {
        let Some(turn) = self.turn.as_mut().filter(|turn| turn.driver.id() == id) else {
            return Ok(());
        };
        if !turn.driver.mark_stopping() {
            return Ok(());
        }
        self.send_turn_interrupt().await
    }

    /// Injects mid-turn guidance into the active Codex turn via `turn/steer` without interrupting it.
    async fn steer(
        &mut self,
        turn_id: Uuid,
        steer_id: Uuid,
        input: TurnInput,
    ) -> Result<(), String> {
        let native_turn = match self.turn.as_ref() {
            Some(turn)
                if turn.driver.id() == turn_id
                    && !turn.driver.is_stopping()
                    && !turn.driver.is_manual_compaction()
                    && input.skills.is_empty() =>
            {
                turn.native.clone()
            }
            _ => None,
        };
        let Some(expected_turn_id) = native_turn else {
            let reason = if !input.skills.is_empty() {
                "Codex mid-turn steering does not support skill invocations"
            } else {
                "Active Codex turn is not steerable"
            };
            self.emit(ProviderEvent::SteerRejected {
                turn_id,
                steer_id,
                reason: reason.into(),
            })
            .await?;
            return Ok(());
        };
        let codex_input = build_codex_turn_input(&input).await;
        let req_id = self
            .peer
            .send(
                "turn/steer",
                json!({
                    "threadId": self.native_session_id,
                    "expectedTurnId": expected_turn_id,
                    "input": codex_input,
                    "clientUserMessageId": steer_id.to_string(),
                }),
            )
            .await?;
        if let Some(turn) = self.turn.as_mut().filter(|t| t.driver.id() == turn_id) {
            turn.steer_requests.insert(req_id, steer_id);
        }
        Ok(())
    }

    /// Sends `turn/interrupt` once for the active turn when its native turn ID is known and not yet interrupted.
    pub(super) async fn send_turn_interrupt(&mut self) -> Result<(), String> {
        let Some(native) = self
            .turn
            .as_ref()
            .filter(|turn| turn.interrupt_request.is_none())
            .and_then(|turn| turn.native.clone())
        else {
            return Ok(());
        };
        let request_id = self
            .peer
            .send(
                "turn/interrupt",
                json!({
                    "threadId": self.native_session_id,
                    "turnId": native,
                }),
            )
            .await?;
        if let Some(turn) = self.turn.as_mut() {
            turn.interrupt_request = Some(request_id);
        }
        Ok(())
    }

    /// Sends the user's approval or question reply back to Codex for a pending reverse request.
    async fn respond(&mut self, request_id: Uuid, reply: InteractionReply) -> Result<(), String> {
        let Some((turn_id, request)) = self.turn.as_mut().and_then(|turn| {
            turn.driver
                .take_request(request_id)
                .map(|req| (turn.driver.id(), req))
        }) else {
            return Ok(());
        };
        if let Some(ev) = self.subagents.end_child_interaction(turn_id, request_id) {
            self.emit(ev).await?;
        }
        let Some(result) = request.result(reply) else {
            return self.peer.reject(&request.native_id).await;
        };
        self.peer
            .send_frame(&json!({ "id": request.native_id, "result": result }))
            .await
    }

    /// Dispatches `turn/interrupt` to cancel one tracked collaborative child thread.
    async fn cancel_subagent(&mut self, native_subagent_id: &str) -> Result<(), String> {
        let Some((child_thread_id, active_turn_id)) =
            self.subagents.cancel_target(native_subagent_id)
        else {
            return Ok(());
        };
        let mut params = json!({ "threadId": child_thread_id });
        if let Some(turn_id) = active_turn_id {
            params["turnId"] = json!(turn_id);
        }
        let _ = self.peer.send("turn/interrupt", params).await?;
        Ok(())
    }

    /// Routes one incoming JSON-RPC frame from `codex app-server`.
    async fn receive(&mut self, frame: Value) -> Result<(), String> {
        if let Some(method) = frame["method"].as_str() {
            let params = &frame["params"];
            if let Some(id) = frame.get("id") {
                return self.request(id, method, params).await;
            }
            if method == "account/rateLimits/updated"
                || params["threadId"].as_str() == Some(&self.native_session_id)
            {
                self.notification(method, params).await?;
            } else if let Some(child_id) = params["threadId"].as_str()
                && self.subagents.contains_child_thread(child_id)
                && let Some(turn_id) = self.turn.as_ref().map(|t| t.driver.id())
            {
                let events = self
                    .subagents
                    .handle_child_notification(turn_id, child_id, method, params);
                for ev in events {
                    self.emit(ev).await?;
                }
            }
            return Ok(());
        }
        let Some(turn) = self.turn.as_ref() else {
            return Ok(());
        };
        let request_id = frame["id"].as_u64();
        if request_id == Some(turn.start_request) {
            match unpack(frame) {
                Ok(response) => self.started(&response["turn"]).await?,
                Err(error) => {
                    let failure = build_provider_failure(None, None, error.clone(), None);
                    self.finish(NativeOutcome::Failed(error), Some(failure))
                        .await?
                }
            }
        } else if request_id.is_some() && request_id == turn.interrupt_request {
            // Codex may finish the turn concurrently before handling `turn/interrupt`; ignore late RPC errors.
            let _ = unpack(frame);
        } else if let Some(req_id) = request_id
            && let Some((turn_id, steer_id)) = self.turn.as_mut().and_then(|t| {
                t.steer_requests
                    .remove(&req_id)
                    .map(|sid| (t.driver.id(), sid))
            })
        {
            let event = match unpack(frame) {
                Ok(_) => ProviderEvent::SteerAccepted { turn_id, steer_id },
                Err(reason) => ProviderEvent::SteerRejected {
                    turn_id,
                    steer_id,
                    reason,
                },
            };
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Translates an incoming Codex server reverse request (parent or tracked child thread) into `InteractionOpened`.
    async fn request(&mut self, id: &Value, method: &str, params: &Value) -> Result<(), String> {
        let target_thread = params["threadId"].as_str();
        let is_parent = target_thread == Some(self.native_session_id.as_str());
        let child_thread =
            target_thread.filter(|id| !is_parent && self.subagents.contains_child_thread(id));
        if !is_parent && child_thread.is_none() {
            return self.peer.reject(id).await;
        }
        let Some(turn_id) = self.turn.as_ref().and_then(|turn| {
            let is_thread_scoped_elicitation =
                method == "mcpServer/elicitation/request" && params["turnId"].is_null();
            let turn_matches = child_thread.is_some()
                || is_thread_scoped_elicitation
                || params["turnId"].as_str() == turn.native.as_deref();
            (turn_matches && !turn.driver.is_stopping()).then(|| turn.driver.id())
        }) else {
            return self.peer.reject(id).await;
        };
        let Some((interaction, pending)) = interaction::decode(id.clone(), method, params) else {
            return self.peer.reject(id).await;
        };
        let request_id = Uuid::new_v4();
        let (subagent_origin, waiting_event) = match child_thread {
            Some(child_id) => match self
                .subagents
                .begin_child_interaction(turn_id, child_id, request_id)
            {
                Some((origin, ev)) => (Some(origin), Some(ev)),
                None => (None, None),
            },
            None => (None, None),
        };
        if let Some(ev) = waiting_event {
            self.emit(ev).await?;
        }
        let request = pamu_provider_api::InteractionRequest {
            id: request_id,
            turn_id,
            interaction,
            subagent_origin,
            generation_id: None,
            action_id: None,
        };
        if let Some(turn) = self.turn.as_mut() {
            turn.driver.open_request(request.id, pending);
        }
        self.emit(ProviderEvent::InteractionOpened { request })
            .await
    }

    /// Finishes the active turn, emits accumulated per-turn usage if observed, saves its native ID,
    /// and emits `TurnFinished` by the terminal-state rule.
    pub(super) async fn finish(
        &mut self,
        outcome: NativeOutcome,
        failure: Option<ProviderFailure>,
    ) -> Result<(), String> {
        if let Some(turn) = self.turn.take() {
            let usage = turn
                .accumulated_usage
                .into_report(turn.observed_model_id.clone());
            self.subagents.clear_turn_interactions();
            self.last_native_turn = turn.native;
            for event in turn.driver.finish_events(outcome, failure, usage) {
                self.emit(event).await?;
            }
        }
        Ok(())
    }

    /// Forwards one `ProviderEvent` to the runtime channel.
    pub(super) async fn emit(&self, event: ProviderEvent) -> Result<(), String> {
        support_session::emit(&self.events, "Codex", event).await
    }
}
