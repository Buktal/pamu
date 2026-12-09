//! Standalone ACP v1 native session forking (`session/fork` via `ForkSessionRequest`).
//! Strictly honors `ADR-0002` capability honesty: executes `session/fork` only when the
//! peer's live `initialize` handshake advertises `sessionCapabilities.fork`, and rejects
//! turn-level fork requests (`up_to_turn_ordinal` / `up_to_native_ref`) as `Unsupported`.

use std::time::Duration;

use agent_client_protocol::{
    Client,
    schema::ProtocolVersion,
    v1::schema::{ForkSessionRequest, InitializeRequest},
};
use tokio::time::timeout;

use pamu_adapter_support::process;
use pamu_provider_api::{
    ForkNativeSessionRequest, ForkNativeSessionResult, NativeSessionOpError, ProviderSettings,
};

use crate::{
    HANDSHAKE,
    catalog::authenticate_if_configured,
    flavor::{AcpFlavor, build_spawn_command},
    transport,
};

/// Bounded time budget for one standalone ACP `session/fork` handshake and RPC.
const ACP_FORK_TIMEOUT: Duration = Duration::from_secs(30);

/// Executes one standalone ACP `session/fork` request when advertised by the peer's live handshake.
pub(crate) async fn run_fork_native_session(
    flavor: &dyn AcpFlavor,
    request: ForkNativeSessionRequest,
    settings: ProviderSettings,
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

    let source_id = request.source_native_session.trim().to_string();
    if source_id.is_empty() {
        return Err(NativeSessionOpError::NotFound(
            "源线程缺少有效的 ACP 原生会话标识".into(),
        ));
    }

    let resolved = flavor
        .resolve_command(&settings)
        .map_err(|err| NativeSessionOpError::Io(err.message))?;
    let _temp_guard = resolved.temp_guard.clone();
    let target_workspace = request
        .target_workspace
        .as_deref()
        .unwrap_or(&request.workspace);
    let command =
        build_spawn_command(&resolved, Some(target_workspace)).map_err(NativeSessionOpError::Io)?;
    let (mut child, stdin, stdout) =
        process::spawn_piped(command).map_err(NativeSessionOpError::Io)?;
    let peer = transport::bridge(stdin, stdout);

    let outcome = timeout(ACP_FORK_TIMEOUT, async {
        Client
            .v1()
            .name("Pamu")
            .connect_with(peer, async |cx| {
                let initialize = timeout(HANDSHAKE, async {
                    cx.send_request(InitializeRequest::new(ProtocolVersion::V1))
                        .block_task()
                        .await
                })
                .await
                .map_err(|_| agent_client_protocol::Error::internal_error())??;

                authenticate_if_configured(&cx, &settings).await?;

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
                                "ACP `session/fork` 未返回独立的新会话标识".into(),
                            )))
                        } else {
                            Ok(Ok(ForkNativeSessionResult {
                                native_session: new_id,
                                continuation_identity: None,
                                title: request.title.clone(),
                            }))
                        }
                    }
                    Err(error) => Ok(Err(classify_acp_fork_error(error))),
                }
            })
            .await
    })
    .await;

    if timeout(Duration::from_secs(2), child.wait()).await.is_err() {
        let _ = child.kill_tree().await;
    }

    match outcome {
        Ok(Ok(inner)) => inner,
        Ok(Err(proto_error)) => Err(classify_acp_fork_error(proto_error)),
        Err(_) => Err(NativeSessionOpError::Timeout("ACP 原生会话分叉超时".into())),
    }
}

/// Maps ACP JSON-RPC errors onto typed `NativeSessionOpError` variants.
fn classify_acp_fork_error(error: agent_client_protocol::Error) -> NativeSessionOpError {
    let message = error.to_string();
    let lower = message.to_ascii_lowercase();
    if lower.contains("method not found")
        || lower.contains("-32601")
        || lower.contains("unsupported")
    {
        NativeSessionOpError::Unsupported
    } else if lower.contains("not found") || lower.contains("unknown session") {
        NativeSessionOpError::NotFound(message)
    } else {
        NativeSessionOpError::Protocol(message)
    }
}
