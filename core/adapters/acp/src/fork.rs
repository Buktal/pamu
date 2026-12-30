//! Standalone ACP v1 native session forking (`session/fork` via `ForkSessionRequest`).
//! Strictly honors `ADR-0002` capability honesty: executes `session/fork` only when the
//! peer's live `initialize` handshake advertises `sessionCapabilities.fork`, and rejects
//! turn-level fork requests (`up_to_turn_ordinal` / `up_to_native_ref`) as `Unsupported`.

use std::time::Duration;

use agent_client_protocol::v1::schema::ForkSessionRequest;
use tokio::time::timeout;

use pamu_provider_api::{
    ForkNativeSessionRequest, ForkNativeSessionResult, NativeSessionOpError, ResolvedProviderLaunch,
};

use crate::{
    catalog::authenticate_if_configured,
    ephemeral::AcpEphemeralClient,
    flavor::{AcpFlavor, build_initialize_request},
    sessions::classify_acp_session_op_error,
};

/// Bounded time budget for one standalone ACP `session/fork` handshake and RPC.
const ACP_FORK_TIMEOUT: Duration = Duration::from_secs(30);

/// Executes one standalone ACP `session/fork` request when advertised by the peer's live handshake.
pub(crate) async fn run_fork_native_session(
    flavor: &dyn AcpFlavor,
    request: ForkNativeSessionRequest,
    launch: ResolvedProviderLaunch,
) -> Result<ForkNativeSessionResult, NativeSessionOpError> {
    // ACP v1 `session/fork` only supports whole-session forking; never fabricate turn-level truncation.
    if request.up_to_turn_ordinal.is_some()
        || request
            .up_to_native_ref
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
    {
        return Err(NativeSessionOpError::Unsupported);
    }

    let source_id = request.source_native_session_id.trim().to_string();
    if source_id.is_empty() {
        return Err(NativeSessionOpError::NotFound(
            "Source thread is missing a valid ACP native session ID".into(),
        ));
    }

    let resolved = flavor
        .resolve_command(&launch)
        .map_err(|err| NativeSessionOpError::Io(err.message))?;
    let target_workspace = request
        .target_workspace
        .as_deref()
        .unwrap_or(&request.workspace);
    let handshake_budget = flavor.handshake_timeout();
    let client = AcpEphemeralClient::new(
        &resolved,
        Some(target_workspace),
        ACP_FORK_TIMEOUT.max(handshake_budget),
        &launch.runtime.secret_values,
    );

    client
        .run_session_op("ACP native session fork timed out", async |cx| {
            let initialize = timeout(handshake_budget, async {
                cx.send_request(build_initialize_request())
                    .block_task()
                    .await
            })
            .await
            .map_err(|_| agent_client_protocol::Error::internal_error())??;

            authenticate_if_configured(&cx, &launch.spec, handshake_budget).await?;

            // Honest capability check: only invoke `session/fork` if advertised by the peer.
            if initialize
                .agent_capabilities
                .session_capabilities
                .fork
                .is_none()
            {
                return Ok(Err(NativeSessionOpError::Unsupported));
            }

            let target_cwd = dunce::canonicalize(target_workspace)
                .unwrap_or_else(|_| target_workspace.to_path_buf());
            let fork_response = cx
                .send_request(ForkSessionRequest::new(source_id.clone(), target_cwd))
                .block_task()
                .await;
            match fork_response {
                Ok(response) => {
                    let new_id = response.session_id.to_string();
                    if new_id.trim().is_empty() || new_id == source_id {
                        Ok(Err(NativeSessionOpError::Protocol(
                            "ACP `session/fork` did not return a distinct session ID".into(),
                        )))
                    } else {
                        Ok(Ok(ForkNativeSessionResult {
                            native_session_id: new_id,
                            continuation_identity: None,
                            title: request.title.clone(),
                        }))
                    }
                }
                Err(error) => Ok(Err(classify_acp_session_op_error(error))),
            }
        })
        .await
}
