//! Stateless auxiliary text generation via ephemeral `pi --mode rpc --no-session --no-extensions --no-tools`.
//! Runs in an empty temporary directory so generated commit messages and PR drafts leave zero session files.

use serde_json::{Value, json};
use tokio::time::timeout;
use uuid::Uuid;

use pamu_adapter_support::{
    session::NdjsonChannel,
    stdio::JsonProcess,
    text_gen::{combine_text_gen_prompt, truncate_utf8_bytes},
};
use pamu_platform::{fs_atomic::create_ephemeral_temp_dir, process};
use pamu_provider_api::{
    ProviderError, ResolvedProviderLaunch, TEXT_GENERATION_MAX_OUTPUT_BYTES, TextGenerationRequest,
    TextGenerationResult,
};

use crate::{
    catalog::is_valid_thinking_level,
    events::extract_content_text,
    launch_args::{apply_instance_environment, resolve_settings_launch_args},
    locate_for_launch,
};

/// Builds CLI arguments for an isolated ephemeral Pi RPC text generation call.
pub(crate) fn build_pi_text_gen_args(launch_args: &[String]) -> Vec<String> {
    let mut args = vec![
        "--mode".into(),
        "rpc".into(),
        "--no-session".into(),
        "--no-extensions".into(),
        "--no-tools".into(),
    ];
    args.extend(launch_args.iter().cloned());
    args
}

/// Extracts a readable error string from a failed Pi RPC response frame.
fn rpc_error_message(frame: &Value) -> String {
    frame["error"]
        .as_str()
        .or_else(|| frame["error"]["message"].as_str())
        .unwrap_or("Pi text generation failed")
        .to_string()
}

/// Applies optional model and thinking overrides before prompting the ephemeral Pi process.
async fn apply_optional_overrides(
    channel: &mut NdjsonChannel<JsonProcess>,
    model_id: Option<&str>,
    reasoning_effort: Option<&str>,
) -> Result<(), String> {
    if let Some(raw) = model_id.map(str::trim).filter(|m| !m.is_empty())
        && let Some((provider, id)) = raw.split_once('/')
    {
        let req_id = Uuid::new_v4().to_string();
        channel
            .send_json(&json!({
                "type": "set_model",
                "id": req_id,
                "provider": provider,
                "modelId": id,
            }))
            .await?;
    }
    if let Some(effort) = reasoning_effort
        .map(str::trim)
        .filter(|e| is_valid_thinking_level(e))
    {
        let req_id = Uuid::new_v4().to_string();
        channel
            .send_json(&json!({
                "type": "set_thinking_level",
                "id": req_id,
                "level": effort,
            }))
            .await?;
    }
    Ok(())
}

/// Outcome of applying one Pi RPC frame during stateless text generation.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum PiTextGenStep {
    Continue,
    Finished(String),
}

/// Applies a single Pi RPC frame to generation buffers, surfacing model errors and `message_end` text.
pub(crate) fn apply_pi_text_gen_frame(
    frame: &Value,
    prompt_id: &str,
    accumulated: &mut String,
    final_message_text: &mut String,
) -> Result<PiTextGenStep, String> {
    let kind = frame["type"].as_str().unwrap_or_default();
    match kind {
        "response" if frame["id"].as_str() == Some(prompt_id) => {
            if frame["success"] != true {
                return Err(rpc_error_message(frame));
            }
        }
        "message_update" => {
            let delta = &frame["assistantMessageEvent"];
            if delta["type"] == "text_delta"
                && let Some(chunk) = delta["delta"].as_str()
                && accumulated.len() < TEXT_GENERATION_MAX_OUTPUT_BYTES
            {
                accumulated.push_str(chunk);
            }
        }
        "message_end" if frame["message"]["role"] == "assistant" => {
            if frame["message"]["stopReason"].as_str() == Some("error") {
                return Err(frame["message"]["errorMessage"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("Pi text generation failed")
                    .to_string());
            }
            let content = extract_content_text(&frame["message"]["content"]);
            if !content.trim().is_empty() {
                *final_message_text = content;
            }
        }
        "auto_retry_end" if frame["success"] != true => {
            return Err(frame["finalError"]
                .as_str()
                .unwrap_or("Pi auto-retry failed")
                .to_string());
        }
        "agent_settled" => {
            let chosen = if !final_message_text.trim().is_empty() {
                std::mem::take(final_message_text)
            } else {
                std::mem::take(accumulated)
            };
            return Ok(PiTextGenStep::Finished(chosen));
        }
        _ => {}
    }
    Ok(PiTextGenStep::Continue)
}

/// Reads Pi RPC frames until `agent_settled` and returns the final assistant text.
async fn collect_pi_generation_text(
    channel: &mut NdjsonChannel<JsonProcess>,
    prompt_id: &str,
) -> Result<String, String> {
    let mut accumulated = String::new();
    let mut final_message_text = String::new();
    while let Some(frame) = channel.next_frame().await? {
        if let PiTextGenStep::Finished(text) =
            apply_pi_text_gen_frame(&frame, prompt_id, &mut accumulated, &mut final_message_text)?
        {
            return Ok(text);
        }
    }
    Err(channel
        .format_error("Pi process exited before completing generation")
        .await)
}

/// Executes a stateless Pi RPC text generation call bounded by `request.timeout` and output cap.
pub(crate) async fn run_generate_text(
    request: TextGenerationRequest,
    launch: ResolvedProviderLaunch,
) -> Result<TextGenerationResult, ProviderError> {
    let launch_args =
        resolve_settings_launch_args(&launch.spec).map_err(ProviderError::InvalidConfig)?;
    let path = locate_for_launch(&launch)?;
    let temp_dir = create_ephemeral_temp_dir("pamu-textgen-").map_err(|err| {
        ProviderError::ConnectionFailed(format!("Failed to create temp directory: {err}"))
    })?;

    let instance_path = launch
        .runtime
        .env_value_non_empty("PATH")
        .map(std::ffi::OsStr::new);
    let mut command = process::cli_command_with_path(&path, instance_path)
        .map_err(ProviderError::ConnectionFailed)?;
    let args = build_pi_text_gen_args(&launch_args);
    command.args(&args).current_dir(temp_dir.path());
    apply_instance_environment(&mut command, &launch);

    let mut channel = NdjsonChannel::new(
        JsonProcess::spawn_with_secrets(command, launch.runtime.secret_values.clone())
            .map_err(ProviderError::ConnectionFailed)?,
    );

    let combined_prompt = combine_text_gen_prompt(&request.system_prompt, &request.user_prompt);
    let prompt_id = Uuid::new_v4().to_string();
    let result = timeout(request.timeout, async {
        apply_optional_overrides(
            &mut channel,
            request.model_id.as_deref(),
            request.reasoning_effort.as_deref(),
        )
        .await?;
        channel
            .send_json(&json!({
                "type": "prompt",
                "id": prompt_id,
                "message": combined_prompt,
            }))
            .await?;
        collect_pi_generation_text(&mut channel, &prompt_id).await
    })
    .await;

    channel.close().await;
    let raw = match result {
        Ok(Ok(text)) => text,
        Ok(Err(err)) => return Err(ProviderError::Protocol(err)),
        Err(_) => {
            return Err(ProviderError::Protocol(
                "Pi text generation timed out".into(),
            ));
        }
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ProviderError::Protocol(
            "Pi returned empty text generation output".into(),
        ));
    }
    Ok(TextGenerationResult {
        text: truncate_utf8_bytes(trimmed, TEXT_GENERATION_MAX_OUTPUT_BYTES),
    })
}
