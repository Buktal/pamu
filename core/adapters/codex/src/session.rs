//! Active Codex app-server session loop: per-turn policy/input assembly, JSON-RPC dispatch,
//! streaming text/reasoning/tool/plan reconciliation, and reverse-request approvals.

use std::{collections::HashMap, path::PathBuf};

use serde_json::{Value, json};
use tokio::sync::mpsc;
use uuid::Uuid;

use pamu_adapter_support::{
    failure::build_provider_failure,
    session,
    turn::{NativeOutcome, ToolCallStart, TurnDriver},
};
use pamu_provider_api::{
    ContextUsage, InteractionReply, PermissionMode, ProviderCommand, ProviderEvent,
    ProviderFailure, ToolKind, TurnInput,
};

use crate::{
    Peer, events,
    interaction::{self, PendingRequest},
    subagents::{self, CodexSubagentTracker},
    turn_input::{build_codex_turn_input, codex_turn_policy},
    unpack,
};

/// Discriminates summary vs. content reasoning delta streams per item to prevent duplicate interleaving.
#[derive(Clone, Copy, PartialEq, Eq)]
enum ReasoningChannel {
    Summary,
    Content,
}

/// Per-turn streaming and protocol-specific bookkeeping inside a live Codex session.
pub(super) struct Turn {
    pub(super) driver: TurnDriver<PendingRequest>,
    pub(super) start_request: u64,
    pub(super) native: Option<String>,
    pub(super) interrupt_request: Option<u64>,
    pub(super) is_compaction: bool,
    pub(super) compaction_started: bool,
    pub(super) compaction_settled: bool,
    pub(super) compaction_active: bool,
    pub(super) last_context_usage: Option<ContextUsage>,
    pub(super) observed_model_id: Option<String>,
    pub(super) accumulated_usage: events::CodexTokenBreakdown,
    reasoning_channel: HashMap<String, ReasoningChannel>,
    last_failure: Option<ProviderFailure>,
}

impl Turn {
    /// Creates a fresh per-turn tracking container for a standard or compaction turn.
    pub(super) fn new(
        driver: TurnDriver<PendingRequest>,
        start_request: u64,
        is_compaction: bool,
        model_id: Option<String>,
    ) -> Self {
        Self {
            driver,
            start_request,
            native: None,
            interrupt_request: None,
            is_compaction,
            compaction_started: false,
            compaction_settled: false,
            compaction_active: false,
            last_context_usage: None,
            observed_model_id: model_id,
            accumulated_usage: events::CodexTokenBreakdown::default(),
            reasoning_channel: HashMap::new(),
            last_failure: None,
        }
    }
}

/// Stateful JSON-RPC session multiplexing Pamu commands against `codex app-server` notifications.
pub(crate) struct Session {
    pub(crate) peer: Peer,
    workspace: PathBuf,
    pub(super) native_session: String,
    last_permission_mode: Option<PermissionMode>,
    last_model_id: Option<String>,
    last_reasoning_effort: Option<String>,
    pub(super) turn: Option<Turn>,
    last_native_turn: Option<String>,
    pub(super) last_total_usage: Option<events::CodexTokenBreakdown>,
    subagents: CodexSubagentTracker,
    events: mpsc::Sender<ProviderEvent>,
}

impl Session {
    /// Creates an active Codex session bound to `native_session` and `workspace`.
    pub(crate) fn new(
        peer: Peer,
        workspace: PathBuf,
        native_session: String,
        events: mpsc::Sender<ProviderEvent>,
    ) -> Self {
        Self {
            peer,
            workspace,
            native_session,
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
    pub(crate) async fn run(
        &mut self,
        mut input: mpsc::Receiver<ProviderCommand>,
    ) -> Result<(), String> {
        loop {
            tokio::select! {
                command = input.recv() => match command {
                    Some(ProviderCommand::Start { turn_id, input }) => self.start(turn_id, input).await?,
                    Some(ProviderCommand::Interrupt { turn_id }) => self.interrupt(turn_id).await?,
                    Some(ProviderCommand::Respond { request_id, reply }) => self.respond(request_id, reply).await?,
                    Some(ProviderCommand::Compact { turn_id, .. }) => self.compact(turn_id).await?,
                    Some(ProviderCommand::CancelSubagent { native_subagent_id }) => {
                        self.cancel_subagent(&native_subagent_id).await?;
                    }
                    Some(ProviderCommand::Shutdown) | None => return Ok(()),
                },
                frame = self.peer.next_frame() => match frame {
                    Ok(Some(frame)) => self.receive(frame).await?,
                    Ok(None) => return Err(self.peer.format_error("Codex process exited").await),
                    Err(error) => return Err(self.peer.format_error(&error).await),
                },
            }
        }
    }

    /// Starts one turn on the bound Codex thread, refreshing session approvals when permission mode changes.
    async fn start(&mut self, turn_id: Uuid, input: TurnInput) -> Result<(), String> {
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
        if should_resume {
            self.peer
                .call(
                    "thread/resume",
                    json!({
                        "threadId": self.native_session,
                        "cwd": self.workspace,
                    }),
                )
                .await?;
        }
        self.last_permission_mode = Some(input.permission_mode);
        self.last_model_id = requested_model.clone();
        self.last_reasoning_effort = requested_effort.clone();
        self.emit(ProviderEvent::SessionBound {
            turn_id,
            native_session: self.native_session.clone(),
        })
        .await?;
        let (approval_policy, sandbox_policy) = codex_turn_policy(input.permission_mode);
        let codex_input = build_codex_turn_input(&input).await;
        let mut params = json!({
            "threadId": self.native_session,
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
            false,
            requested_model,
        ));
        Ok(())
    }

    /// Marks the active turn stopping and dispatches `turn/interrupt` once its native turn ID is known.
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

    /// Sends `turn/interrupt` once for the active turn when its native turn ID is known and not yet interrupted.
    async fn send_turn_interrupt(&mut self) -> Result<(), String> {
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
                    "threadId": self.native_session,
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
                || params["threadId"].as_str() == Some(&self.native_session)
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
            let is_compaction = turn.is_compaction;
            let turn_id = turn.driver.id();
            match unpack(frame) {
                Ok(response) => self.started(&response["turn"]).await?,
                Err(error) => {
                    if is_compaction {
                        let _ = self
                            .emit(ProviderEvent::CompactionFailed {
                                turn_id,
                                message: error.clone(),
                            })
                            .await;
                    }
                    let failure = build_provider_failure(None, None, error.clone(), None);
                    self.finish(NativeOutcome::Failed(error), Some(failure))
                        .await?
                }
            }
        } else if request_id.is_some() && request_id == turn.interrupt_request {
            // Codex may finish the turn concurrently before handling `turn/interrupt`; ignore late RPC errors.
            let _ = unpack(frame);
        }
        Ok(())
    }

    /// Translates an incoming Codex server reverse request (parent or tracked child thread) into `InteractionOpened`.
    async fn request(&mut self, id: &Value, method: &str, params: &Value) -> Result<(), String> {
        let target_thread = params["threadId"].as_str();
        let is_parent = target_thread == Some(self.native_session.as_str());
        let child_thread =
            target_thread.filter(|id| !is_parent && self.subagents.contains_child_thread(id));
        if !is_parent && child_thread.is_none() {
            return self.peer.reject(id).await;
        }
        let Some(turn_id) = self.turn.as_ref().and_then(|turn| {
            let turn_matches =
                child_thread.is_some() || params["turnId"].as_str() == turn.native.as_deref();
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
        };
        if let Some(turn) = self.turn.as_mut() {
            turn.driver.open_request(request.id, pending);
        }
        self.emit(ProviderEvent::InteractionOpened { request })
            .await
    }

    /// Handles Codex thread notifications (turn lifecycle, streaming text/reasoning, tools, plans, errors).
    async fn notification(&mut self, method: &str, params: &Value) -> Result<(), String> {
        match method {
            "turn/started" => self.started(&params["turn"]).await,
            "turn/completed" if self.matches_turn(params["turn"]["id"].as_str()) => {
                self.handle_turn_completed(&params["turn"]).await
            }
            "thread/tokenUsage/updated" => self.handle_token_usage_updated(params).await,
            "account/rateLimits/updated" => {
                let windows = events::parse_codex_rate_limits(params);
                if !windows.is_empty() {
                    self.emit(ProviderEvent::QuotaWindowsUpdated { windows })
                        .await?;
                }
                Ok(())
            }
            "thread/compacted" => self.complete_compaction_item(params).await,
            "turn/plan/updated" if self.matches_turn(params["turnId"].as_str()) => {
                if let Some(turn_id) = self.turn.as_ref().map(|t| t.driver.id())
                    && let Some(event) = events::parse_plan_update(turn_id, params)
                {
                    self.emit(event).await?;
                }
                Ok(())
            }
            "item/started" if self.matches_turn(params["turnId"].as_str()) => {
                self.start_item(&params["item"]).await
            }
            "item/reasoning/summaryTextDelta"
            | "item/reasoning/textDelta"
            | "item/commandExecution/outputDelta"
            | "item/fileChange/outputDelta"
            | "item/agentMessage/delta"
                if self.matches_turn(params["turnId"].as_str()) =>
            {
                if let (Some(item), Some(text)) =
                    (params["itemId"].as_str(), params["delta"].as_str())
                {
                    self.handle_item_delta(method, item, text).await?;
                }
                Ok(())
            }
            "item/completed" if self.matches_turn(params["turnId"].as_str()) => {
                self.complete_item(&params["item"]).await
            }
            "error" => {
                // Retain the latest structured turn error so `turn/completed` inherits code/HTTP info.
                let matches = params["turnId"]
                    .as_str()
                    .is_none_or(|id| self.matches_turn(Some(id)));
                if matches && let Some(turn) = self.turn.as_mut() {
                    turn.last_failure = Some(events::parse_codex_failure(
                        &params["error"],
                        "Codex execution failed",
                    ));
                }
                Ok(())
            }
            "serverRequest/resolved" => self.handle_server_request_resolved(params).await,
            _ => Ok(()),
        }
    }

    /// Routes a streaming Codex item delta notification to reasoning, tool output, or message sinks.
    async fn handle_item_delta(
        &mut self,
        method: &str,
        item: &str,
        text: &str,
    ) -> Result<(), String> {
        match method {
            "item/reasoning/summaryTextDelta" => {
                self.push_reasoning(item, text, true, Some(ReasoningChannel::Summary))
                    .await
            }
            "item/reasoning/textDelta" => {
                self.push_reasoning(item, text, true, Some(ReasoningChannel::Content))
                    .await
            }
            "item/commandExecution/outputDelta" => {
                self.push_tool_output(item, text, ToolKind::Command, "commandExecution")
                    .await
            }
            "item/fileChange/outputDelta" => {
                self.push_tool_output(item, text, ToolKind::FileChange, "fileChange")
                    .await
            }
            _ => self.push(item, text, true).await,
        }
    }

    /// Closes an active host interaction when Codex resolves a server request externally.
    async fn handle_server_request_resolved(&mut self, params: &Value) -> Result<(), String> {
        let resolved = self.turn.as_mut().and_then(|turn| {
            let id = turn
                .driver
                .find_request_where(|request| request.native_id == params["requestId"])?;
            turn.driver.take_request(id).map(|_| (turn.driver.id(), id))
        });
        if let Some((turn_id, request_id)) = resolved {
            if let Some(ev) = self.subagents.end_child_interaction(turn_id, request_id) {
                self.emit(ev).await?;
            }
            self.emit(ProviderEvent::InteractionClosed { request_id })
                .await?;
        }
        Ok(())
    }

    /// Reconciles final turn items and settles the active Codex turn on `turn/completed`.
    async fn handle_turn_completed(&mut self, turn: &Value) -> Result<(), String> {
        if let Some(items) = turn["items"].as_array() {
            for item in items {
                self.complete_item(item).await?;
            }
        }
        match turn["status"].as_str() {
            Some("completed") => {
                if self
                    .turn
                    .as_ref()
                    .is_some_and(|t| t.is_compaction && !t.compaction_settled)
                {
                    self.complete_compaction_item(&Value::Null).await?;
                }
                self.finish(NativeOutcome::Completed, None).await
            }
            Some("interrupted") => self.finish(NativeOutcome::Interrupted, None).await,
            _ => {
                let fallback_failure = self.turn.as_mut().and_then(|t| t.last_failure.take());
                let failure = if !turn["error"].is_null() {
                    events::parse_codex_failure(
                        &turn["error"],
                        "Codex failed to complete this turn",
                    )
                } else if let Some(captured) = fallback_failure {
                    captured
                } else {
                    build_provider_failure(None, None, "Codex failed to complete this turn", None)
                };
                let summary = failure.summary.clone();
                if let Some((turn_id, should_fail)) = self
                    .turn
                    .as_mut()
                    .map(|t| (t.driver.id(), t.is_compaction && !t.compaction_settled))
                    && should_fail
                {
                    if let Some(active) = self.turn.as_mut() {
                        active.compaction_settled = true;
                    }
                    self.emit(ProviderEvent::CompactionFailed {
                        turn_id,
                        message: summary.clone(),
                    })
                    .await?;
                }
                self.finish(NativeOutcome::Failed(summary), Some(failure))
                    .await
            }
        }
    }

    /// Records the native turn identifier once Codex confirms turn start and forwards queued interrupts.
    async fn started(&mut self, value: &Value) -> Result<(), String> {
        let Some(native) = value["id"].as_str() else {
            return Ok(());
        };
        let Some(turn) = self.turn.as_mut().filter(|turn| turn.native.is_none()) else {
            return Ok(());
        };
        if Some(native) == self.last_native_turn.as_deref() {
            return Ok(());
        }
        turn.native = Some(native.into());
        let started = turn.driver.mark_started();
        let stopping = turn.driver.is_stopping();
        if let Some(started) = started {
            self.emit(started).await?;
        }
        if stopping {
            self.send_turn_interrupt().await?;
        }
        Ok(())
    }

    /// Returns whether `native` matches the currently active Codex turn ID.
    fn matches_turn(&self, native: Option<&str>) -> bool {
        native.is_some()
            && self
                .turn
                .as_ref()
                .is_some_and(|turn| turn.native.as_deref() == native)
    }

    /// Handles an `item/started` notification for compaction, reasoning, and tool items.
    async fn start_item(&mut self, item: &Value) -> Result<(), String> {
        let Some(item_type) = item["type"].as_str() else {
            return Ok(());
        };
        if item_type == "contextCompaction" {
            return self.start_compaction_item().await;
        }
        if subagents::is_collab_item_type(item_type) {
            if let Some(turn_id) = self.turn.as_ref().map(|t| t.driver.id()) {
                for ev in self
                    .subagents
                    .handle_parent_collab_item(turn_id, item, false)
                {
                    self.emit(ev).await?;
                }
            }
            return Ok(());
        }
        if item_type == "reasoning" {
            if let Some(id) = item["id"].as_str() {
                let prefer_content = self.turn.as_ref().is_some_and(|t| {
                    t.reasoning_channel.get(id) == Some(&ReasoningChannel::Content)
                });
                let text = events::extract_reasoning_text(item, prefer_content);
                if !text.is_empty() {
                    self.push_reasoning(id, &text, false, None).await?;
                }
            }
            return Ok(());
        }
        if let Some(started) = events::parse_started_tool(item) {
            self.emit_tool_started(started).await?;
        }
        Ok(())
    }

    /// Reconciles compaction items, assistant text, reasoning blocks, and tool calls on `item/completed`.
    async fn complete_item(&mut self, item: &Value) -> Result<(), String> {
        let Some(item_type) = item["type"].as_str() else {
            return Ok(());
        };
        if item_type == "contextCompaction" {
            return self.complete_compaction_item(item).await;
        }
        if subagents::is_collab_item_type(item_type) {
            if let Some(turn_id) = self.turn.as_ref().map(|t| t.driver.id()) {
                for ev in self
                    .subagents
                    .handle_parent_collab_item(turn_id, item, true)
                {
                    self.emit(ev).await?;
                }
            }
            return Ok(());
        }
        if item_type == "agentMessage" {
            if self.turn.as_ref().is_some_and(|t| t.is_compaction) {
                return Ok(());
            }
            if let (Some(id), Some(text)) = (item["id"].as_str(), item["text"].as_str()) {
                self.push(id, text, false).await?;
            }
            return Ok(());
        }
        if item_type == "reasoning" {
            if let Some(id) = item["id"].as_str() {
                let prefer_content = self.turn.as_ref().is_some_and(|t| {
                    t.reasoning_channel.get(id) == Some(&ReasoningChannel::Content)
                });
                let text = events::extract_reasoning_text(item, prefer_content);
                if !text.is_empty() {
                    self.push_reasoning(id, &text, false, None).await?;
                }
                self.complete_reasoning(id).await?;
            }
            return Ok(());
        }
        if events::is_tool_item_type(item_type) {
            if let Some(started) = events::parse_started_tool(item) {
                self.emit_tool_started(started).await?;
            }
            if let Some(completed) = events::parse_completed_tool(item) {
                let event = self
                    .turn
                    .as_mut()
                    .and_then(|turn| turn.driver.complete_tool(completed));
                if let Some(event) = event {
                    self.emit(event).await?;
                }
            }
        }
        Ok(())
    }

    /// Emits `ToolCallStarted` once per call ID so late or repeated items never duplicate rows.
    async fn emit_tool_started(&mut self, started: ToolCallStart) -> Result<(), String> {
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.start_tool(started));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Appends or reconciles reasoning text for an item, keeping summary/content streams separated.
    async fn push_reasoning(
        &mut self,
        key: &str,
        text: &str,
        delta: bool,
        channel: Option<ReasoningChannel>,
    ) -> Result<(), String> {
        let event = self.turn.as_mut().and_then(|turn| {
            if let Some(incoming) = channel {
                match turn.reasoning_channel.get(key).copied() {
                    Some(existing) if existing != incoming => return None,
                    None => {
                        turn.reasoning_channel.insert(key.to_string(), incoming);
                    }
                    _ => {}
                }
            }
            turn.driver.push_reasoning(key, text, delta)
        });
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Emits `ReasoningCompleted` once for a reasoning item that received text.
    async fn complete_reasoning(&mut self, key: &str) -> Result<(), String> {
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.complete_reasoning(key));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Forwards a streaming tool output chunk, starting the tool call first if no `item/started` arrived.
    async fn push_tool_output(
        &mut self,
        call_id: &str,
        chunk: &str,
        fallback_kind: ToolKind,
        fallback_name: &str,
    ) -> Result<(), String> {
        if chunk.is_empty() {
            return Ok(());
        }
        self.emit_tool_started(ToolCallStart {
            call_id: call_id.to_string(),
            kind: fallback_kind,
            tool_name: fallback_name.to_string(),
            title: fallback_name.to_string(),
            command: None,
            input: None,
        })
        .await?;
        if let Some(event) = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.push_tool_output_delta(call_id, chunk))
        {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Appends to or reconciles an assistant text block, forwarding any resulting `TextDelta`.
    async fn push(&mut self, key: &str, text: &str, delta: bool) -> Result<(), String> {
        if self.turn.as_ref().is_some_and(|t| t.is_compaction) {
            return Ok(());
        }
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.push_text(key, text, delta));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Finishes the active turn, emits accumulated per-turn usage if observed, saves its native ID,
    /// and emits `TurnFinished` by the terminal-state rule.
    async fn finish(
        &mut self,
        outcome: NativeOutcome,
        failure: Option<ProviderFailure>,
    ) -> Result<(), String> {
        if let Some(turn) = self.turn.take() {
            let turn_id = turn.driver.id();
            if let Some(usage) = turn
                .accumulated_usage
                .into_report(turn.observed_model_id.clone())
            {
                self.emit(ProviderEvent::TurnUsageRecorded { turn_id, usage })
                    .await?;
            }
            self.subagents.clear_turn_interactions();
            self.last_native_turn = turn.native;
            let event = turn.driver.finish_with_failure(outcome, failure);
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Forwards one `ProviderEvent` to the runtime channel.
    pub(super) async fn emit(&self, event: ProviderEvent) -> Result<(), String> {
        session::emit(&self.events, "Codex", event).await
    }
}
