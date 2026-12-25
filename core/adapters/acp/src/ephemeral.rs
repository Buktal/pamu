//! Short-lived ACP v1 stdio RPC client shared across one-shot probe, auth, catalog, fork,
//! session list, session history replay, and vendor flavor catalog operations.
//! Enforces explicit `secret_values` redaction on every stderr-enriched error path at construction.

use std::{path::Path, time::Duration};

use agent_client_protocol::{Agent, Client, v1};
use pamu_adapter_support::stdio::spawn_piped;
use pamu_provider_api::NativeSessionOpError;
use tokio::time::timeout;

use crate::{
    flavor::{ResolvedAcpCommand, build_spawn_command},
    sessions::classify_acp_session_op_error,
    transport,
};

/// Grace period given to a short-lived ACP child process to exit cleanly before tree-kill.
const CHILD_REAP_GRACE: Duration = Duration::from_secs(2);

/// Structured error returned by [`AcpEphemeralClient::run`], with stderr already redacted.
#[derive(Debug)]
pub enum AcpEphemeralError {
    /// Failed to construct or spawn the ACP subprocess.
    Spawn(String),
    /// The ACP peer returned a protocol error or dropped the connection; message includes redacted stderr.
    Protocol(String),
    /// The bounded RPC budget elapsed; message includes redacted stderr.
    TimedOut(String),
}

/// Short-lived ACP v1 client encapsulating subprocess spawn, bounded timeout, graceful tree reap,
/// and mandatory secret redaction on all stderr-enriched failures.
pub struct AcpEphemeralClient<'a> {
    resolved: &'a ResolvedAcpCommand,
    cwd: Option<&'a Path>,
    budget: Duration,
    secret_values: &'a [String],
}

impl<'a> AcpEphemeralClient<'a> {
    /// Creates an ephemeral ACP client requiring explicit `secret_values` for stderr redaction.
    pub fn new(
        resolved: &'a ResolvedAcpCommand,
        cwd: Option<&'a Path>,
        budget: Duration,
        secret_values: &'a [String],
    ) -> Self {
        Self {
            resolved,
            cwd,
            budget,
            secret_values,
        }
    }

    /// Shared subprocess execution helper for ephemeral ACP operations: spawns, enforces `self.budget`,
    /// reaps the child process tree cleanly, and returns the raw timeout/protocol outcome alongside stderr.
    async fn execute_raw<R, F>(
        &self,
        operation: F,
    ) -> Result<
        (
            Result<Result<R, agent_client_protocol::Error>, tokio::time::error::Elapsed>,
            pamu_adapter_support::stdio::StderrCapture,
        ),
        String,
    >
    where
        F: AsyncFnOnce(v1::ConnectionTo<Agent>) -> Result<R, agent_client_protocol::Error>,
    {
        let temp_guard = self.resolved.temp_guard.clone();
        let command = build_spawn_command(self.resolved, self.cwd)?;
        let (mut child, stdin, stdout, stderr) = spawn_piped(command)?;
        let peer = transport::bridge(stdin, stdout);

        let outcome = timeout(
            self.budget,
            Client.v1().name("Pamu").connect_with(peer, operation),
        )
        .await;

        if timeout(CHILD_REAP_GRACE, child.wait()).await.is_err() {
            let _ = child.kill_tree().await;
        }
        if let Some(guard) = temp_guard {
            let _ = tokio::task::spawn_blocking(move || drop(guard)).await;
        }
        Ok((outcome, stderr))
    }

    /// Executes one bounded ACP v1 connection callback, reaps the child process tree, and formats
    /// any protocol or timeout error with redacted stderr.
    pub async fn run<T, F>(
        &self,
        protocol_error_prefix: &str,
        timeout_message: &str,
        operation: F,
    ) -> Result<T, AcpEphemeralError>
    where
        F: AsyncFnOnce(v1::ConnectionTo<Agent>) -> Result<T, agent_client_protocol::Error>,
    {
        let (outcome, stderr) = self
            .execute_raw(operation)
            .await
            .map_err(AcpEphemeralError::Spawn)?;

        match outcome {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(error)) => Err(AcpEphemeralError::Protocol(
                stderr
                    .format_error(
                        format!("{protocol_error_prefix}: {error}"),
                        self.secret_values,
                    )
                    .await,
            )),
            Err(_) => Err(AcpEphemeralError::TimedOut(
                stderr
                    .format_error(timeout_message, self.secret_values)
                    .await,
            )),
        }
    }

    /// Executes one bounded ACP v1 native session operation (`session/fork`, `session/list`,
    /// `session/load`), preserving typed [`NativeSessionOpError`] variants and redacting stderr.
    pub async fn run_session_op<T, F>(
        &self,
        timeout_message: &str,
        operation: F,
    ) -> Result<T, NativeSessionOpError>
    where
        F: AsyncFnOnce(
            v1::ConnectionTo<Agent>,
        )
            -> Result<Result<T, NativeSessionOpError>, agent_client_protocol::Error>,
    {
        let (outcome, stderr) = self
            .execute_raw(operation)
            .await
            .map_err(NativeSessionOpError::Io)?;

        let err = match outcome {
            Ok(Ok(Ok(value))) => return Ok(value),
            Ok(Ok(Err(inner))) => inner,
            Ok(Err(proto_error)) => classify_acp_session_op_error(proto_error),
            Err(_) => NativeSessionOpError::Timeout(timeout_message.to_string()),
        };
        Err(match err {
            NativeSessionOpError::Protocol(msg) => {
                NativeSessionOpError::Protocol(stderr.format_error(msg, self.secret_values).await)
            }
            NativeSessionOpError::Timeout(msg) => {
                NativeSessionOpError::Timeout(stderr.format_error(msg, self.secret_values).await)
            }
            other => other,
        })
    }
}
