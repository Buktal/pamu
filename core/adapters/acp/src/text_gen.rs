//! Stateless auxiliary text generation over an ephemeral ACP v1 session.
//! Shared by both generic ACP agents and vendor ACP flavors inside an empty temporary directory,
//! rejecting all permission and elicitation requests and capping collected text output.

use std::time::Duration;

use agent_client_protocol::v1::{
    self,
    schema::{
        ContentBlock, CreateElicitationRequest, CreateElicitationResponse,
        RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse,
        SessionConfigOptionValue, SessionUpdate, SetSessionConfigOptionRequest,
    },
};
use tokio::time::timeout;

use pamu_adapter_support::text_gen::{combine_text_gen_prompt, truncate_utf8_bytes};
use pamu_platform::fs_atomic::create_ephemeral_temp_dir;
use pamu_provider_api::{
    ProviderError, ResolvedProviderLaunch, TEXT_GENERATION_MAX_OUTPUT_BYTES, TextGenerationRequest,
    TextGenerationResult,
};

use crate::{
    catalog::extract_catalog_from_config_options,
    elicitation::cancelled_elicitation_response,
    ephemeral::{AcpEphemeralClient, AcpEphemeralError},
    flavor::{AcpFlavor, build_initialize_request},
    session::runner::decode_session_notification,
};

/// Extracts plain text from an ACP `ContentBlock`, ignoring non-text blocks.
fn content_block_text(block: &ContentBlock) -> Option<&str> {
    match block {
        ContentBlock::Text(text) => Some(text.text.as_str()),
        _ => None,
    }
}

/// Applies optional model selection onto an ephemeral ACP session when advertised.
async fn apply_optional_model(
    cx: &v1::ConnectionTo<agent_client_protocol::Agent>,
    session_id: &v1::schema::SessionId,
    config_options: Option<&[v1::schema::SessionConfigOption]>,
    model_id: Option<&str>,
    budget: Duration,
) {
    let Some(desired) = model_id.map(str::trim).filter(|m| !m.is_empty()) else {
        return;
    };
    let catalog = extract_catalog_from_config_options(config_options, false);
    let Some(model_config_id) = catalog.model_config_id else {
        return;
    };
    if catalog.current_model_id.as_deref() == Some(desired) {
        return;
    }
    let req = SetSessionConfigOptionRequest::new(
        session_id.clone(),
        model_config_id,
        SessionConfigOptionValue::value_id(desired.to_string()),
    );
    let _ = timeout(
        budget.min(Duration::from_secs(5)),
        cx.send_request(req).block_task(),
    )
    .await;
}

/// Drains one ephemeral ACP prompt turn, rejecting all permission/elicitation prompts and collecting text.
async fn collect_acp_prompt_text(
    active: &mut v1::ActiveSession<'_, agent_client_protocol::Agent>,
) -> Result<String, agent_client_protocol::Error> {
    let mut output = String::new();
    loop {
        match active.read_update().await? {
            v1::SessionMessage::PromptResponse(res) => {
                res?;
                return Ok(output);
            }
            v1::SessionMessage::Message(dispatch) => {
                let raw = match decode_session_notification(dispatch) {
                    Ok(Some(SessionUpdate::AgentMessageChunk(chunk))) => {
                        if let Some(text) = content_block_text(&chunk.content)
                            && output.len() < TEXT_GENERATION_MAX_OUTPUT_BYTES
                        {
                            output.push_str(text);
                        }
                        continue;
                    }
                    Ok(_) => continue,
                    Err(other) => *other,
                };
                agent_client_protocol::util::MatchDispatch::new(raw)
                    .if_request(
                        async |_req: RequestPermissionRequest,
                               responder: agent_client_protocol::Responder<
                            RequestPermissionResponse,
                        >| {
                            let _ = responder.respond(RequestPermissionResponse::new(
                                RequestPermissionOutcome::Cancelled,
                            ));
                            Ok(())
                        },
                    )
                    .await
                    .if_request(
                        async |_req: CreateElicitationRequest,
                               responder: agent_client_protocol::Responder<
                            CreateElicitationResponse,
                        >| {
                            let _ = responder.respond(cancelled_elicitation_response());
                            Ok(())
                        },
                    )
                    .await
                    .otherwise_ignore()?;
            }
            _ => {}
        }
    }
}

/// Runs one stateless ACP text generation call inside an empty temporary directory.
pub(crate) async fn run_generate_text(
    flavor: &dyn AcpFlavor,
    request: TextGenerationRequest,
    launch: ResolvedProviderLaunch,
) -> Result<TextGenerationResult, ProviderError> {
    let resolved = flavor.resolve_command(&launch)?;
    let temp_dir = create_ephemeral_temp_dir("pamu-textgen-").map_err(|err| {
        ProviderError::ConnectionFailed(format!("Failed to create temp directory: {err}"))
    })?;
    let handshake_budget = flavor.handshake_timeout();
    let total_budget = request.timeout.max(handshake_budget);
    let client = AcpEphemeralClient::new(
        &resolved,
        Some(temp_dir.path()),
        total_budget,
        &launch.runtime.secret_values,
    );

    let combined_prompt = combine_text_gen_prompt(&request.system_prompt, &request.user_prompt);
    let cwd = temp_dir.path().to_path_buf();
    let model_id = request.model_id.clone();

    let raw = client
        .run(
            "ACP text generation failed",
            "ACP text generation timed out",
            async |cx| {
                let _init = timeout(handshake_budget, async {
                    cx.send_request(build_initialize_request())
                        .block_task()
                        .await
                })
                .await
                .map_err(|_| agent_client_protocol::Error::internal_error())??;

                let setup = timeout(handshake_budget, async {
                    cx.build_session(&cwd).block_task().start_session().await
                })
                .await
                .map_err(|_| agent_client_protocol::Error::internal_error())??;
                let mut active = setup.session;
                apply_optional_model(
                    &cx,
                    active.session_id(),
                    setup.response.config_options.as_deref(),
                    model_id.as_deref(),
                    handshake_budget,
                )
                .await;
                active.send_prompt_blocks(vec![ContentBlock::from(combined_prompt)])?;
                collect_acp_prompt_text(&mut active).await
            },
        )
        .await
        .map_err(|err| match err {
            AcpEphemeralError::Spawn(msg) => ProviderError::ConnectionFailed(msg),
            AcpEphemeralError::Protocol(msg) | AcpEphemeralError::TimedOut(msg) => {
                ProviderError::Protocol(msg)
            }
        })?;

    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ProviderError::Protocol(
            "ACP agent returned empty text generation output".into(),
        ));
    }
    Ok(TextGenerationResult {
        text: truncate_utf8_bytes(trimmed, TEXT_GENERATION_MAX_OUTPUT_BYTES),
    })
}
