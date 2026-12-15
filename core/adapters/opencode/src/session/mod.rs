//! Active OpenCode 2.x session lifecycle: connecting to remote or shared local servers,
//! hot-switching models and 4-tier permission rules, and driving the command/SSE loop.
//! Turn input dispatch and SSE event translation live in `session/dispatch.rs`.

pub(crate) mod dispatch;
mod handlers;
pub(crate) mod mcp;

use std::{collections::HashSet, path::PathBuf, sync::Arc, time::Duration};

use reqwest::Method;
use serde_json::json;
use tokio::{
    sync::mpsc,
    time::{Instant, sleep, timeout},
};
use uuid::Uuid;

use pamu_adapter_support::{
    failure::build_provider_failure,
    session,
    turn::{NativeOutcome, TurnDriver},
};
use pamu_provider_api::{
    CompactionTrigger, ContextUsage, InteractionReply, PermissionMode, ProviderCommand,
    ProviderEvent, ProviderFailure, SessionContext, TurnInput, TurnStatus,
};

use self::dispatch::apply_session_model;
use self::mcp::sync_external_mcp_servers;
use crate::{
    RemoteMcpRegistry, catalog,
    http::{self, Endpoint},
    interaction::{self, PendingRequest},
    local_server::{self, LocalServer, LocalServers},
    policy,
    sse::Sse,
    subagents::OpenCodeSubagentTracker,
};

/// Initial delay before reconnecting an idle OpenCode SSE stream that closed at clean EOF.
pub(crate) const IDLE_SSE_BACKOFF_INITIAL: Duration = Duration::from_millis(250);

/// Maximum delay between consecutive idle OpenCode SSE reconnect attempts.
pub(crate) const IDLE_SSE_BACKOFF_MAX: Duration = Duration::from_secs(16);

/// Minimum SSE connection lifetime considered healthy before resetting short-EOF failure streak.
pub(crate) const IDLE_SSE_SHORT_CONN_THRESHOLD: Duration = Duration::from_secs(5);

/// Consecutive short-lived idle SSE EOFs permitted before tripping the reconnect circuit breaker.
pub(crate) const IDLE_SSE_MAX_CONSECUTIVE_SHORT_EOFS: u32 = 5;

/// Exponential backoff and consecutive short-connection circuit breaker for idle SSE reconnects.
#[derive(Clone, Debug)]
pub(crate) struct SseReconnectPolicy {
    initial_delay: Duration,
    max_delay: Duration,
    short_connection_threshold: Duration,
    max_consecutive_short_eofs: u32,
    consecutive_short_eofs: u32,
}

impl Default for SseReconnectPolicy {
    /// Builds the production OpenCode SSE reconnect backoff and circuit-breaker policy.
    fn default() -> Self {
        Self::new(
            IDLE_SSE_BACKOFF_INITIAL,
            IDLE_SSE_BACKOFF_MAX,
            IDLE_SSE_SHORT_CONN_THRESHOLD,
            IDLE_SSE_MAX_CONSECUTIVE_SHORT_EOFS,
        )
    }
}

impl SseReconnectPolicy {
    /// Creates an SSE reconnect policy with explicit backoff bounds and circuit-breaker limits.
    pub(crate) fn new(
        initial_delay: Duration,
        max_delay: Duration,
        short_connection_threshold: Duration,
        max_consecutive_short_eofs: u32,
    ) -> Self {
        Self {
            initial_delay,
            max_delay,
            short_connection_threshold,
            max_consecutive_short_eofs,
            consecutive_short_eofs: 0,
        }
    }

    /// Computes the next backoff delay after an idle SSE EOF or trips the circuit breaker.
    pub(crate) fn on_idle_eof(
        &mut self,
        connection_lifetime: Duration,
    ) -> Result<Duration, String> {
        if connection_lifetime < self.short_connection_threshold {
            self.consecutive_short_eofs = self.consecutive_short_eofs.saturating_add(1);
            if self.consecutive_short_eofs >= self.max_consecutive_short_eofs {
                return Err(
                    "OpenCode 事件流连续短时断开，已触发重连断路保护，请检查服务状态后重试".into(),
                );
            }
            let shift = self.consecutive_short_eofs.saturating_sub(1).min(16);
            return Ok(self
                .initial_delay
                .saturating_mul(1u32 << shift)
                .min(self.max_delay));
        }
        self.consecutive_short_eofs = 0;
        Ok(self.initial_delay)
    }
}

/// Active per-turn state delegating text, bounded reasoning, tool lifecycle, and pending
/// interaction tracking to `TurnDriver`, plus structured compaction bookkeeping.
pub(super) struct Turn {
    pub(super) driver: TurnDriver<PendingRequest>,
    pub(super) is_compaction: bool,
    pub(super) compaction_started: bool,
    pub(super) compaction_settled: bool,
    pub(super) compaction_summary: String,
    pub(super) last_context_usage: Option<ContextUsage>,
    pub(super) usage_accum: pamu_provider_api::TurnUsageReport,
    pub(super) last_retry_reset_at_ms: Option<i64>,
    pub(super) last_retry_after_ms: Option<u64>,
}

impl Turn {
    /// Creates a new OpenCode turn container, optionally marking it as a native compaction turn.
    pub(super) fn new(turn_id: Uuid, is_compaction: bool) -> Self {
        Self {
            driver: TurnDriver::new(turn_id),
            is_compaction,
            compaction_started: false,
            compaction_settled: false,
            compaction_summary: String::new(),
            last_context_usage: None,
            usage_accum: pamu_provider_api::TurnUsageReport::default(),
            last_retry_reset_at_ms: None,
            last_retry_after_ms: None,
        }
    }

    /// Accumulates one `session.step.ended` report into this turn's totals.
    pub(super) fn add_step_usage(&mut self, step: pamu_provider_api::TurnUsageReport) {
        self.usage_accum.input_tokens = self
            .usage_accum
            .input_tokens
            .saturating_add(step.input_tokens);
        self.usage_accum.output_tokens = self
            .usage_accum
            .output_tokens
            .saturating_add(step.output_tokens);
        self.usage_accum.cache_read_tokens = self
            .usage_accum
            .cache_read_tokens
            .saturating_add(step.cache_read_tokens);
        self.usage_accum.cache_write_tokens = self
            .usage_accum
            .cache_write_tokens
            .saturating_add(step.cache_write_tokens);
        self.usage_accum.reasoning_tokens = self
            .usage_accum
            .reasoning_tokens
            .saturating_add(step.reasoning_tokens);
        if let Some(model) = step.model_id {
            self.usage_accum.model_id = Some(model);
        }
        if let Some(cost) = step.provider_reported_cost_usd {
            let prev = self.usage_accum.provider_reported_cost_usd.unwrap_or(0.0);
            self.usage_accum.provider_reported_cost_usd = Some(prev + cost);
        }
    }
}

/// Stateful OpenCode 2.x session multiplexing Pamu commands against `/api/event` SSE frames.
pub(crate) struct Session {
    pub(super) api: Endpoint,
    stream: Sse,
    stream_opened_at: Instant,
    sse_reconnect: SseReconnectPolicy,
    pub(super) id: String,
    pub(super) workspace: PathBuf,
    pub(super) directory: String,
    pub(super) active_permission_mode: PermissionMode,
    active_model: (Option<String>, Option<String>),
    pub(super) known_commands: Option<HashSet<String>>,
    pub(super) subagents: OpenCodeSubagentTracker,
    events: mpsc::Sender<ProviderEvent>,
    pub(super) turn: Option<Turn>,
}

/// Outcome returned after waiting out idle SSE backoff and attempting to re-subscribe.
enum IdleReconnectOutcome {
    Reconnected,
    Command(ProviderCommand),
    Shutdown,
}

/// Opens or resumes an OpenCode 2.x session against a remote server or shared local server.
pub(crate) async fn open(
    context: SessionContext,
    events: mpsc::Sender<ProviderEvent>,
    servers: &LocalServers,
    remote_mcp_registry: &RemoteMcpRegistry,
) -> Result<(Session, Option<Arc<LocalServer>>), String> {
    let (api, server) = if let Some(url) = http::effective_server_url(&context.settings) {
        let api = Endpoint::external(url, context.settings.runtime.server_password.as_deref())?;
        api.probe_v2_version()
            .await
            .map_err(|error| error.message)?;
        (api, None)
    } else {
        let server = local_server::acquire_local_server(
            servers,
            &context.settings,
            &context.workspace,
            &context.workspace_trust.external_mcp_fingerprint,
            context.workspace_trust.workspace_extensions_trusted,
        )
        .await
        .map_err(|error| error.message)?;
        (server.endpoint.clone(), Some(server))
    };

    let directory = context
        .workspace
        .to_str()
        .ok_or("工作目录无法用 UTF-8 表示")?
        .to_string();
    let stream = api.events().await?;
    let stream_opened_at = Instant::now();

    let initial_model_ref = context
        .model_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|model_id| catalog::parse_model_ref(model_id, context.reasoning_effort.as_deref()))
        .transpose()?;

    let permissions = policy::session_permission_rules(context.permission_mode);
    let response = if let Some(id) = context.native_session.as_deref() {
        let existing = api.call(Method::GET, &["api", "session", id], None).await?;
        api.call(
            Method::PATCH,
            &["api", "session", id],
            Some(json!({ "permissions": permissions })),
        )
        .await
        .map_err(|err| format!("恢复 OpenCode 会话权限配置失败：{err}"))?;
        if let Some(ref model_ref) = initial_model_ref {
            apply_session_model(&api, id, model_ref)
                .await
                .map_err(|err| format!("恢复 OpenCode 会话模型配置失败：{err}"))?;
        }
        existing
    } else {
        let mut body = json!({
            "location": { "directory": directory },
            "permissions": permissions,
        });
        if let Some(model_ref) = initial_model_ref {
            body["model"] = model_ref;
        }
        api.call(Method::POST, &["api", "session"], Some(body))
            .await?
    };

    let id = response["id"]
        .as_str()
        .ok_or("OpenCode 未返回原生会话 ID")?;
    if context
        .native_session
        .as_deref()
        .is_some_and(|expected| expected != id)
    {
        return Err("OpenCode 返回了未绑定的会话".into());
    }

    sync_external_mcp_servers(&api, &context, &events, remote_mcp_registry).await?;

    let session = Session {
        api,
        stream,
        stream_opened_at,
        sse_reconnect: SseReconnectPolicy::default(),
        id: id.into(),
        workspace: context.workspace,
        directory,
        active_permission_mode: context.permission_mode,
        active_model: (context.model_id, context.reasoning_effort),
        known_commands: None,
        subagents: OpenCodeSubagentTracker::default(),
        events,
        turn: None,
    };
    Ok((session, server))
}

impl Session {
    /// Drives the bidirectional command and SSE loop until `Shutdown` or unrecoverable disconnect.
    pub(crate) async fn run(
        &mut self,
        mut input: mpsc::Receiver<ProviderCommand>,
    ) -> Result<(), String> {
        loop {
            tokio::select! {
                command = input.recv() => match command {
                    Some(cmd) => {
                        if !self.handle_command(cmd).await? {
                            return Ok(());
                        }
                    }
                    None => {
                        self.interrupt_on_shutdown().await;
                        return Ok(());
                    }
                },
                frame = self.stream.next() => match frame? {
                    Some(event) => self.receive(event).await?,
                    None if self.turn.is_none() => match self.reconnect_idle_stream(&mut input).await? {
                        IdleReconnectOutcome::Reconnected => {}
                        IdleReconnectOutcome::Command(cmd) => {
                            if !self.handle_command(cmd).await? {
                                return Ok(());
                            }
                        }
                        IdleReconnectOutcome::Shutdown => return Ok(()),
                    },
                    None => return Err("OpenCode 事件流断开。可从已保存会话继续。".into()),
                },
            }
        }
    }

    /// Dispatches one runtime command; returns `false` when `Shutdown` should end the session loop.
    async fn handle_command(&mut self, command: ProviderCommand) -> Result<bool, String> {
        match command {
            ProviderCommand::Start { turn_id, input } => self.start(turn_id, input).await?,
            ProviderCommand::Interrupt { turn_id } => self.interrupt(turn_id).await?,
            ProviderCommand::Respond { request_id, reply } => {
                self.respond(request_id, reply).await?
            }
            ProviderCommand::Compact { turn_id, .. } => self.compact(turn_id).await?,
            ProviderCommand::CancelSubagent { native_subagent_id } => {
                self.cancel_subagent(&native_subagent_id).await;
            }
            ProviderCommand::Shutdown => {
                self.interrupt_on_shutdown().await;
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// Sends a best-effort bounded interrupt if a turn is active during session shutdown.
    async fn interrupt_on_shutdown(&mut self) {
        if let Some(id) = self.turn.as_ref().map(|turn| turn.driver.id()) {
            let _ = timeout(Duration::from_secs(2), self.interrupt(id)).await;
        }
    }

    /// Re-subscribes to `/api/event` after an idle EOF using exponential backoff and circuit breaking.
    async fn reconnect_idle_stream(
        &mut self,
        input: &mut mpsc::Receiver<ProviderCommand>,
    ) -> Result<IdleReconnectOutcome, String> {
        let lifetime = self.stream_opened_at.elapsed();
        let delay = self.sse_reconnect.on_idle_eof(lifetime)?;
        log::warn!(
            "OpenCode idle SSE closed after {}ms; reconnecting in {}ms",
            lifetime.as_millis(),
            delay.as_millis()
        );
        let timer = sleep(delay);
        tokio::pin!(timer);
        let pending_cmd = tokio::select! {
            () = &mut timer => None,
            cmd = input.recv() => match cmd {
                Some(ProviderCommand::Shutdown) | None => {
                    self.interrupt_on_shutdown().await;
                    return Ok(IdleReconnectOutcome::Shutdown);
                }
                Some(other) => Some(other),
            }
        };
        self.stream = self.api.events().await?;
        self.stream_opened_at = Instant::now();
        Ok(match pending_cmd {
            Some(cmd) => IdleReconnectOutcome::Command(cmd),
            None => IdleReconnectOutcome::Reconnected,
        })
    }

    /// Starts one turn, hot-switching permission rules and model selection when changed, then sends prompt or command.
    async fn start(&mut self, turn_id: Uuid, input: TurnInput) -> Result<(), String> {
        if self.turn.is_some() {
            return Err("OpenCode 已有正在执行的轮次".into());
        }
        self.emit(ProviderEvent::SessionBound {
            turn_id,
            native_session: self.id.clone(),
        })
        .await?;

        // Hot-switch session permission rules whenever the thread's permission mode changes.
        if input.permission_mode != self.active_permission_mode {
            let rules = policy::session_permission_rules(input.permission_mode);
            self.api
                .call(
                    Method::PATCH,
                    &["api", "session", &self.id],
                    Some(json!({ "permissions": rules })),
                )
                .await?;
            self.active_permission_mode = input.permission_mode;
        }

        // Hot-switch model and reasoning effort whenever requested settings differ from the active session.
        let desired_model = (
            input
                .model_id
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(ToOwned::to_owned),
            input
                .reasoning_effort
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(ToOwned::to_owned),
        );
        if desired_model.0.is_some() && desired_model != self.active_model {
            let model_ref = match catalog::parse_model_ref(
                desired_model.0.as_deref().unwrap_or_default(),
                desired_model.1.as_deref(),
            ) {
                Ok(value) => value,
                Err(error) => {
                    let failure = build_provider_failure(
                        Some("invalid_request".into()),
                        None,
                        error.clone(),
                        None,
                    );
                    let driver = TurnDriver::<PendingRequest>::new(turn_id);
                    self.emit(
                        driver.finish_with_failure(NativeOutcome::Failed(error), Some(failure)),
                    )
                    .await?;
                    return Ok(());
                }
            };
            apply_session_model(&self.api, &self.id, &model_ref).await?;
            self.active_model = desired_model;
        }

        self.turn = Some(Turn::new(turn_id, false));

        if let Err(err) = self.dispatch_turn_input(&input).await {
            let failure = build_provider_failure(None, err.status, err.message.clone(), None);
            if self
                .turn
                .as_ref()
                .is_some_and(|t| t.is_compaction && !t.compaction_settled)
            {
                if let Some(active) = self.turn.as_mut() {
                    active.compaction_settled = true;
                }
                let _ = self
                    .emit(ProviderEvent::CompactionFailed {
                        turn_id,
                        message: err.message.clone(),
                    })
                    .await;
            }
            self.finish(NativeOutcome::Failed(err.message), Some(failure))
                .await?;
        }
        Ok(())
    }

    /// Triggers native OpenCode 2.x context compaction via `POST /api/session/{id}/compact`.
    async fn compact(&mut self, turn_id: Uuid) -> Result<(), String> {
        if self.turn.is_some() {
            let message = "OpenCode 已有正在执行的轮次，无法并发压缩上下文".to_string();
            let failure = build_provider_failure(None, None, message.clone(), None);
            let _ = self
                .emit(ProviderEvent::CompactionFailed {
                    turn_id,
                    message: message.clone(),
                })
                .await;
            let _ = self
                .emit(ProviderEvent::TurnFinished {
                    turn_id,
                    status: TurnStatus::Failed,
                    error: Some(message),
                    failure: Some(failure),
                })
                .await;
            return Ok(());
        }
        self.emit(ProviderEvent::SessionBound {
            turn_id,
            native_session: self.id.clone(),
        })
        .await?;
        self.turn = Some(Turn::new(turn_id, true));
        self.started().await?;
        self.mark_compaction_started(CompactionTrigger::Manual)
            .await?;

        if let Err(err) = self
            .api
            .call_raw(
                Method::POST,
                &["api", "session", &self.id, "compact"],
                &[],
                Some(json!({})),
                Duration::from_secs(15),
            )
            .await
        {
            if let Some(active) = self.turn.as_mut() {
                active.compaction_settled = true;
            }
            let _ = self
                .emit(ProviderEvent::CompactionFailed {
                    turn_id,
                    message: err.message.clone(),
                })
                .await;
            let failure = build_provider_failure(None, err.status, err.message.clone(), None);
            self.finish(NativeOutcome::Failed(err.message), Some(failure))
                .await?;
        }
        Ok(())
    }

    /// Sends an OpenCode 2.x interrupt request for the active turn and settles immediately if already idle.
    async fn interrupt(&mut self, turn_id: Uuid) -> Result<(), String> {
        let Some(turn) = self
            .turn
            .as_mut()
            .filter(|turn| turn.driver.id() == turn_id && !turn.driver.is_stopping())
        else {
            return Ok(());
        };
        turn.driver.mark_stopping();
        let response = self
            .api
            .call(
                Method::POST,
                &["api", "session", &self.id, "interrupt"],
                None,
            )
            .await?;
        if response["interrupted"] == false || response == false {
            self.finish(NativeOutcome::Interrupted, None).await?;
        }
        Ok(())
    }

    /// Aborts a running OpenCode 2.x child session when cancelling one subagent.
    async fn cancel_subagent(&mut self, child_session_id: &str) {
        if !self.subagents.contains_child(child_session_id) {
            return;
        }
        let _ = self
            .api
            .call(
                Method::POST,
                &["api", "session", child_session_id, "interrupt"],
                None,
            )
            .await;
    }

    /// Forwards a user interaction reply to the matching OpenCode 2.x permission or form endpoint.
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
        let target_session = request.target_session_id.clone();
        interaction::reply(&self.api, &target_session, request, reply).await
    }

    /// Emits `TurnStarted` once on the first meaningful event of the active turn.
    pub(super) async fn started(&mut self) -> Result<(), String> {
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.mark_started());
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Settles the active turn using the single terminal-state rule, emitting accumulated
    /// per-turn usage if observed, and attaches optional failure detail.
    pub(super) async fn finish(
        &mut self,
        outcome: NativeOutcome,
        failure: Option<ProviderFailure>,
    ) -> Result<(), String> {
        if let Some(turn) = self.turn.take() {
            let turn_id = turn.driver.id();
            if !turn.usage_accum.is_empty() {
                self.emit(ProviderEvent::TurnUsageRecorded {
                    turn_id,
                    usage: turn.usage_accum,
                })
                .await?;
            }
            self.subagents.clear_turn_interactions();
            let event = turn.driver.finish_with_failure(outcome, failure);
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Sends one `ProviderEvent` to the runtime channel.
    pub(super) async fn emit(&self, event: ProviderEvent) -> Result<(), String> {
        session::emit(&self.events, "OpenCode", event).await
    }
}
