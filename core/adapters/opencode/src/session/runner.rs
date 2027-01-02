//! Active OpenCode 2.x session lifecycle: connecting to remote or shared local servers,
//! hot-switching models and 4-tier permission rules, and driving the command/SSE loop.

use std::{collections::VecDeque, sync::Arc, time::Duration};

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
    turn::{NativeOutcome, TurnDriver, build_compaction_rejection_events},
};
use pamu_provider_api::{
    CompactionTrigger, InteractionReply, ProviderCommand, ProviderEvent, ProviderFailure,
    SessionContext, TurnInput, TurnStatus,
};

use super::dispatch::apply_session_model;
use super::open::{fetch_default_model_ref, normalize_model_ref, open};
use super::state::{Session, Turn};
use crate::{
    RemoteMcpRegistry, catalog,
    interaction::{self, PendingRequest},
    local_server::LocalServers,
};

/// Runs one OpenCode 2.x session connection task: stays responsive to `Interrupt` and `Shutdown`
/// while `open()` connects/bootstraps, replays buffered commands once open, and emits `Disconnected`.
pub(crate) async fn run_connection(
    context: SessionContext,
    mut input: mpsc::Receiver<ProviderCommand>,
    output: mpsc::Sender<ProviderEvent>,
    servers: Arc<LocalServers>,
    remote_mcp_registry: Arc<RemoteMcpRegistry>,
) {
    let mut buffered = VecDeque::new();
    let open_result = {
        let mut open_fut = std::pin::pin!(open(
            context,
            output.clone(),
            &servers,
            &remote_mcp_registry,
        ));
        loop {
            tokio::select! {
                biased;
                command = input.recv() => match command {
                    Some(ProviderCommand::Shutdown) | None => {
                        break Err("OpenCode session closed".to_string());
                    }
                    Some(ProviderCommand::Interrupt { turn_id }) => {
                        let _ = output
                            .send(ProviderEvent::TurnFinished {
                                turn_id,
                                status: TurnStatus::Interrupted,
                                error: None,
                                failure: None,
                            })
                            .await;
                        break Err("OpenCode connection interrupted".to_string());
                    }
                    Some(other) => buffered.push_back(other),
                },
                res = &mut open_fut => break res,
            }
        }
    };

    let reason = match open_result {
        Ok((mut session, _server)) => session
            .run(input, buffered)
            .await
            .err()
            .unwrap_or_else(|| "OpenCode session closed".into()),
        Err(reason) => reason,
    };
    let _ = output.send(ProviderEvent::Disconnected { reason }).await;
}

/// Outcome returned after waiting out idle SSE backoff and attempting to re-subscribe.
enum IdleReconnectOutcome {
    Reconnected,
    Command(Box<ProviderCommand>),
    Shutdown,
}

impl Session {
    /// Drives the bidirectional command and SSE loop until `Shutdown` or unrecoverable disconnect.
    pub(crate) async fn run(
        &mut self,
        mut input: mpsc::Receiver<ProviderCommand>,
        mut buffered: VecDeque<ProviderCommand>,
    ) -> Result<(), String> {
        while let Some(cmd) = buffered.pop_front() {
            if !self.handle_command(cmd).await? {
                return Ok(());
            }
        }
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
                            if !self.handle_command(*cmd).await? {
                                return Ok(());
                            }
                        }
                        IdleReconnectOutcome::Shutdown => return Ok(()),
                    },
                    None => {
                        return Err(
                            "OpenCode event stream disconnected. You can continue from the saved session."
                                .into(),
                        );
                    }
                },
            }
        }
    }

    /// Dispatches one runtime command; returns `false` when `Shutdown` should end the session loop.
    async fn handle_command(&mut self, command: ProviderCommand) -> Result<bool, String> {
        match command {
            ProviderCommand::Start { turn_id, input } => self.start(turn_id, input).await?,
            ProviderCommand::Interrupt { turn_id } => self.interrupt(turn_id).await?,
            ProviderCommand::Steer {
                turn_id,
                steer_id,
                input,
            } => self.steer(turn_id, steer_id, input).await?,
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
            Some(cmd) => IdleReconnectOutcome::Command(Box::new(cmd)),
            None => IdleReconnectOutcome::Reconnected,
        })
    }

    /// Starts one turn, hot-switching permission rules and model selection when changed, then sends prompt or command.
    async fn start(&mut self, turn_id: Uuid, input: TurnInput) -> Result<(), String> {
        if self.turn.is_some() {
            return Err("OpenCode already has an active turn".into());
        }
        self.emit(ProviderEvent::SessionBound {
            turn_id,
            native_session_id: self.id.clone(),
        })
        .await?;

        // Hot-switch session permission rules whenever the thread's permission mode changes.
        if input.permission_mode != self.active_permission_mode {
            let rules = interaction::session_permission_rules(input.permission_mode);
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
        if desired_model != self.active_model {
            if let Some(model_id) = desired_model.0.as_deref() {
                let model_ref = match catalog::parse_model_ref(model_id, desired_model.1.as_deref())
                {
                    Ok(value) => value,
                    Err(error) => {
                        let failure = build_provider_failure(
                            Some("invalid_request".into()),
                            None,
                            error.clone(),
                            None,
                        );
                        let driver = TurnDriver::<PendingRequest>::new(turn_id);
                        for event in
                            driver.finish_events(NativeOutcome::Failed(error), Some(failure), None)
                        {
                            self.emit(event).await?;
                        }
                        return Ok(());
                    }
                };
                apply_session_model(&self.api, &self.id, &model_ref).await?;
                self.active_model = desired_model;
            } else {
                if let Some(default_ref) = self
                    .resolve_default_model_ref(desired_model.1.as_deref())
                    .await
                {
                    apply_session_model(&self.api, &self.id, &default_ref).await?;
                } else {
                    log::warn!(
                        "OpenCode: could not resolve server default model ref; keeping active session model without sending null"
                    );
                }
                self.active_model = desired_model;
            }
        }

        self.turn = Some(Turn::new(turn_id, false));

        if let Err(err) = self.dispatch_turn_input(&input).await {
            let failure = build_provider_failure(None, err.status, err.message.clone(), None);
            self.finish(NativeOutcome::Failed(err.message), Some(failure))
                .await?;
        }
        Ok(())
    }

    /// Resolves and caches a valid server default `ModelRef`, optionally applying `variant`.
    async fn resolve_default_model_ref(
        &mut self,
        variant: Option<&str>,
    ) -> Option<serde_json::Value> {
        if self.default_model_ref.is_none() {
            self.default_model_ref = fetch_default_model_ref(&self.api, &self.directory).await;
        }
        self.default_model_ref
            .as_ref()
            .and_then(|base| normalize_model_ref(base, variant))
    }

    /// Triggers native OpenCode 2.x context compaction via `POST /api/session/{id}/compact`.
    async fn compact(&mut self, turn_id: Uuid) -> Result<(), String> {
        if self.turn.is_some() {
            for event in build_compaction_rejection_events(
                turn_id,
                "OpenCode already has an active turn; cannot compact context concurrently",
            ) {
                let _ = self.emit(event).await;
            }
            return Ok(());
        }
        self.emit(ProviderEvent::SessionBound {
            turn_id,
            native_session_id: self.id.clone(),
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
            let usage = (!turn.usage_accum.is_empty()).then_some(turn.usage_accum);
            self.subagents.clear_turn_interactions();
            for event in turn.driver.finish_events(outcome, failure, usage) {
                self.emit(event).await?;
            }
        }
        Ok(())
    }

    /// Sends one `ProviderEvent` to the runtime channel without holding `&self` across `.await`.
    pub(super) fn emit(
        &self,
        event: ProviderEvent,
    ) -> impl std::future::Future<Output = Result<(), String>> + Send + 'static {
        let events = self.events.clone();
        async move { session::emit(&events, "OpenCode", event).await }
    }
}
