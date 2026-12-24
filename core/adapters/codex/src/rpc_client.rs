//! Short-lived `codex app-server` JSON-RPC client shared across probe, catalog, fork, and
//! native session operations. Always spawns with `JsonProcess::spawn_with_secrets` so every
//! crash, EOF, or protocol error automatically redacts `launch.runtime.secret_values`.

use std::{path::Path, time::Duration};

use serde_json::json;
use tokio::time::timeout;

use pamu_adapter_support::{failure::CliProbeError, stdio::JsonProcess};
use pamu_platform::process;
use pamu_provider_api::{ResolvedProviderLaunch, WorkspaceSessionTrustPolicy};

use crate::{Peer, home, locate};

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
