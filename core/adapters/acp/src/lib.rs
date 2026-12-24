//! ACP adapter: drives ACP v1 stdio agents through pluggable `AcpFlavor` implementations
//! (generic user-configured `GenericLocalFlavor` and external vendor flavor crates such as
//! `pamu-adapter-antigravity`), with dynamic capability negotiation after `initialize` and session setup.

mod catalog;
mod elicitation;
mod ephemeral;
mod events;
pub mod flavor;
mod fork;
mod policy;
mod session;
mod session_config;
mod sessions;
mod transport;

#[cfg(test)]
mod tests;
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use agent_client_protocol::Client;
use tokio::{sync::mpsc, time::timeout};

use pamu_adapter_support::{
    session as support_session,
    stdio::{StderrCapture, spawn_piped},
};
use pamu_platform::process;
use pamu_provider_api::{
    ForkNativeSessionRequest, ForkNativeSessionResult, NativeSessionHistory, NativeSessionListPage,
    NativeSessionListRequest, NativeSessionOpError, NativeWorkspaceConfigNoticeRule,
    ProviderAdapter, ProviderAuthStatus, ProviderCatalog, ProviderCommand, ProviderDescription,
    ProviderError, ProviderEvent, ProviderFuture, ProviderLaunchSpec, ProviderSession,
    ProviderStatus, ResolvedProviderLaunch, SessionContext,
};

pub use flavor::{
    AcpFlavor, GENERIC_ACP_BASELINE_CAPABILITIES, GenericLocalFlavor, ResolvedAcpCommand,
    build_initialize_request, negotiate_initialize_capabilities,
};

/// Handshake timeout shared across ACP session setup and catalog probes.
pub(crate) const HANDSHAKE: Duration = Duration::from_secs(15);

/// Protocol adapter driving an ACP v1 agent over stdio JSON-RPC via a configured `AcpFlavor`.
pub struct AcpAdapter {
    flavor: Arc<dyn AcpFlavor>,
}

impl AcpAdapter {
    /// Creates an ACP adapter backed by a specific `AcpFlavor` implementation.
    pub fn new(flavor: Arc<dyn AcpFlavor>) -> Self {
        Self { flavor }
    }

    /// Creates the generic ACP adapter supporting arbitrary user-configured local commands.
    pub fn generic() -> Self {
        Self::new(Arc::new(GenericLocalFlavor))
    }
}

impl ProviderAdapter for AcpAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: self.flavor.id(),
            name: self.flavor.name(),
            supports_server_url: false,
            capabilities: self.flavor.baseline_capabilities(),
        }
    }

    fn probe(&self, launch: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
        self.flavor.probe(launch)
    }

    fn authenticate(
        &self,
        method_id: String,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ProviderAuthStatus, ProviderError>> {
        let flavor = self.flavor.clone();
        Box::pin(async move {
            let resolved = flavor.resolve_command(&launch)?;
            flavor::authenticate_via_acp(&resolved, &method_id, &launch.runtime.secret_values).await
        })
    }

    fn list_catalog(
        &self,
        workspace: std::path::PathBuf,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ProviderCatalog, ProviderError>> {
        if let Some(custom) = self.flavor.list_catalog(workspace.clone(), launch.clone()) {
            return custom;
        }
        let flavor = self.flavor.clone();
        Box::pin(async move { catalog::run_list_catalog(flavor.as_ref(), workspace, launch).await })
    }

    fn load_cached_catalog(&self, launch: &ResolvedProviderLaunch) -> Option<ProviderCatalog> {
        self.flavor.load_cached_catalog(launch)
    }

    fn fork_native_session(
        &self,
        request: ForkNativeSessionRequest,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<ForkNativeSessionResult, NativeSessionOpError>> {
        let flavor = self.flavor.clone();
        Box::pin(
            async move { fork::run_fork_native_session(flavor.as_ref(), request, launch).await },
        )
    }

    /// Lists discoverable native ACP sessions when `initialize` advertises `session/list` and restore support.
    fn list_native_sessions(
        &self,
        request: NativeSessionListRequest,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<NativeSessionListPage, NativeSessionOpError>> {
        let flavor = self.flavor.clone();
        Box::pin(async move {
            sessions::run_list_native_sessions(flavor.as_ref(), request, launch).await
        })
    }

    /// Reads replayed read-only history for one ACP session via `session/load` when supported.
    fn read_native_session_history(
        &self,
        native_session: String,
        workspace: Option<std::path::PathBuf>,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Result<NativeSessionHistory, NativeSessionOpError>> {
        let flavor = self.flavor.clone();
        Box::pin(async move {
            sessions::run_read_native_session_history(
                flavor.as_ref(),
                native_session,
                workspace,
                launch,
            )
            .await
        })
    }

    /// Delegates optional on-demand quota window refresh to the active ACP flavor.
    fn refresh_quota_windows(
        &self,
        launch: ResolvedProviderLaunch,
    ) -> ProviderFuture<Option<Vec<pamu_provider_api::QuotaWindowSlot>>> {
        match self.flavor.refresh_quota_windows(launch) {
            Some(fut) => fut,
            None => Box::pin(async { None }),
        }
    }

    fn native_workspace_config_notice_rules(
        &self,
        _spec: &ProviderLaunchSpec,
    ) -> &'static [NativeWorkspaceConfigNoticeRule] {
        self.flavor.native_workspace_config_notice_rules()
    }

    fn connect(
        &self,
        context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
        let flavor = self.flavor.clone();
        Box::pin(async move {
            let resolved = flavor.resolve_command(&context.launch)?;
            let temp_guard = resolved.temp_guard.clone();
            let command = flavor::build_spawn_command(&resolved, Some(&context.workspace))
                .map_err(ProviderError::ConnectionFailed)?;
            let (child, stdin, stdout, stderr) =
                spawn_piped(command).map_err(ProviderError::ConnectionFailed)?;
            let (session, input, output) = support_session::session_channels();
            tokio::spawn(run(
                child, stdin, stdout, stderr, flavor, context, input, output, temp_guard,
            ));
            Ok(session)
        })
    }
}

/// Supervises the ACP subprocess lifetime alongside the protocol loop and emits `Disconnected` on exit.
#[expect(
    clippy::too_many_arguments,
    reason = "internal helper forwards explicit domain fields without an extra throwaway wrapper struct"
)]
async fn run(
    mut child: process::ManagedChild,
    stdin: tokio::process::ChildStdin,
    stdout: tokio::process::ChildStdout,
    stderr: StderrCapture,
    flavor: Arc<dyn AcpFlavor>,
    context: SessionContext,
    input: mpsc::Receiver<ProviderCommand>,
    events: mpsc::Sender<ProviderEvent>,
    temp_guard: Option<Arc<dyn std::any::Any + Send + Sync>>,
) {
    // Flag subprocess exit immediately: the session side uses it to reject new turns and
    // defer failure to the disconnect path, avoiding prompts sent to a dead session and
    // disconnects misreported as protocol errors.
    let dead = Arc::new(AtomicBool::new(false));
    let secret_values = context.launch.runtime.secret_values.clone();
    let peer = transport::bridge_with_eof_flag(stdin, stdout, Some(dead.clone()));
    let session_dead = dead.clone();
    let mut protocol = Box::pin(Client.v1().name("Pamu").connect_with(peer, async |cx| {
        session::conversation(cx, flavor, context, input, events.clone(), session_dead).await
    }));
    enum RunEvent {
        Protocol(Result<(), agent_client_protocol::Error>),
        Exited(std::io::Result<std::process::ExitStatus>),
    }
    let event = {
        let mut exited = Box::pin(async {
            let status = child.wait().await;
            dead.store(true, Ordering::Release);
            status
        });
        // The protocol connection does not terminate on subprocess exit (the outbound side stays
        // open), so it races the process exit; after death, keep a short window for the session
        // side to wind down and for messages already in flight through the pipe (such as
        // approval requests) to still arrive.
        tokio::select! {
            outcome = &mut protocol => RunEvent::Protocol(outcome),
            status = &mut exited => {
                let _ = timeout(Duration::from_secs(1), &mut protocol).await;
                RunEvent::Exited(status)
            }
        }
    };
    let (base_reason, include_stderr) = match event {
        RunEvent::Exited(status) => match status {
            Ok(status) => (format!("ACP process exited: {status}"), true),
            Err(error) => (format!("ACP process status unknown: {error}"), true),
        },
        RunEvent::Protocol(outcome) => {
            let pipe_eof = dead.load(Ordering::Acquire);
            match timeout(Duration::from_secs(4), child.wait()).await {
                Ok(status) if pipe_eof => match status {
                    Ok(status) => (format!("ACP process exited: {status}"), true),
                    Err(error) => (format!("ACP process status unknown: {error}"), true),
                },
                Ok(_) => match outcome {
                    Ok(()) => ("ACP session closed".to_string(), false),
                    Err(error) => (format!("ACP connection lost: {error}"), true),
                },
                Err(_) => {
                    let _ = child.kill_tree().await;
                    match outcome {
                        Ok(()) => ("ACP session closed".to_string(), false),
                        Err(error) => (format!("ACP connection lost: {error}"), true),
                    }
                }
            }
        }
    };
    let reason = if include_stderr {
        stderr.format_error(base_reason, &secret_values).await
    } else {
        base_reason
    };
    drop(temp_guard);

    let _ = events.send(ProviderEvent::Disconnected { reason }).await;
}
