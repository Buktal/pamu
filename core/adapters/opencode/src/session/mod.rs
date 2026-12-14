//! Active OpenCode 2.x session lifecycle: connecting to remote or shared local servers,
//! hot-switching models and 4-tier permission rules, and driving the command/SSE loop.
//! Turn input dispatch and SSE event translation live in `session/dispatch.rs`.

pub(crate) mod dispatch;
mod handlers;

use std::{collections::HashSet, path::PathBuf, sync::Arc, time::Duration};

use reqwest::Method;
use serde_json::json;
use tokio::{sync::mpsc, time::timeout};
use uuid::Uuid;

use pamu_adapter_support::{
    failure::build_provider_failure,
    session,
    turn::{NativeOutcome, TurnDriver},
};
use pamu_provider_api::{
    CompactionTrigger, ContextUsage, HydratedExternalMcpTransport, InteractionReply,
    PermissionMode, ProviderCommand, ProviderEvent, ProviderFailure, ResolvedExternalMcpServer,
    SessionContext, TurnInput, TurnStatus,
};

use self::dispatch::apply_session_model;
use crate::{
    catalog,
    http::{self, Endpoint},
    interaction::{self, PendingRequest},
    local_server::{self, LocalServer, LocalServers},
    policy,
    sse::Sse,
    subagents::OpenCodeSubagentTracker,
};

/// Builds a native OpenCode 2.x `POST /api/mcp` registration payload preserving `server.name`.
pub(crate) fn build_opencode_mcp_payload(server: &ResolvedExternalMcpServer) -> serde_json::Value {
    match &server.transport {
        HydratedExternalMcpTransport::Stdio {
            command, args, env, ..
        } => {
            let mut cmd = Vec::with_capacity(1 + args.len());
            cmd.push(command.clone());
            cmd.extend(args.iter().cloned());
            let mut config = serde_json::Map::new();
            config.insert("type".into(), json!("local"));
            config.insert("command".into(), json!(cmd));
            config.insert("enabled".into(), json!(true));
            if !env.is_empty() {
                let env_map: serde_json::Map<String, serde_json::Value> = env
                    .iter()
                    .map(|(k, v)| (k.clone(), serde_json::Value::String(v.clone())))
                    .collect();
                config.insert("environment".into(), serde_json::Value::Object(env_map));
            }
            json!({
                "name": server.name,
                "config": serde_json::Value::Object(config),
            })
        }
        HydratedExternalMcpTransport::StreamableHttp {
            url,
            headers,
            bearer_token,
        }
        | HydratedExternalMcpTransport::Sse {
            url,
            headers,
            bearer_token,
        } => {
            let mut config = serde_json::Map::new();
            config.insert("type".into(), json!("remote"));
            config.insert("url".into(), json!(url));
            config.insert("enabled".into(), json!(true));
            let mut header_map: serde_json::Map<String, serde_json::Value> = headers
                .iter()
                .map(|(k, v)| (k.clone(), serde_json::Value::String(v.clone())))
                .collect();
            if let Some(token) = bearer_token.as_deref().filter(|t| !t.is_empty()) {
                header_map.insert(
                    "Authorization".into(),
                    serde_json::Value::String(format!("Bearer {token}")),
                );
            }
            if !header_map.is_empty() {
                config.insert("headers".into(), serde_json::Value::Object(header_map));
            }
            json!({
                "name": server.name,
                "config": serde_json::Value::Object(config),
            })
        }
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

/// Opens or resumes an OpenCode 2.x session against a remote server or shared local server.
pub(crate) async fn open(
    context: SessionContext,
    events: mpsc::Sender<ProviderEvent>,
    servers: &LocalServers,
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
        let _ = api
            .call(
                Method::PATCH,
                &["api", "session", id],
                Some(json!({ "permissions": permissions })),
            )
            .await;
        if let Some(ref model_ref) = initial_model_ref {
            let _ = apply_session_model(&api, id, model_ref).await;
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

    for mcp_server in &context.workspace_trust.external_mcp_servers {
        let payload = build_opencode_mcp_payload(mcp_server);
        let _ = api.call(Method::POST, &["api", "mcp"], Some(payload)).await;
    }

    let session = Session {
        api,
        stream,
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
                    Some(ProviderCommand::Start { turn_id, input }) => self.start(turn_id, input).await?,
                    Some(ProviderCommand::Interrupt { turn_id }) => self.interrupt(turn_id).await?,
                    Some(ProviderCommand::Respond { request_id, reply }) => self.respond(request_id, reply).await?,
                    Some(ProviderCommand::Compact { turn_id, .. }) => self.compact(turn_id).await?,
                    Some(ProviderCommand::CancelSubagent { native_subagent_id }) => {
                        self.cancel_subagent(&native_subagent_id).await;
                    }
                    Some(ProviderCommand::Shutdown) | None => {
                        if let Some(id) = self.turn.as_ref().map(|turn| turn.driver.id()) {
                            let _ = timeout(Duration::from_secs(2), self.interrupt(id)).await;
                        }
                        return Ok(());
                    }
                },
                frame = self.stream.next() => match frame? {
                    Some(event) => self.receive(event).await?,
                    None if self.turn.is_none() => self.stream = self.api.events().await?,
                    None => return Err("OpenCode 事件流断开。可从已保存会话继续。".into()),
                },
            }
        }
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
