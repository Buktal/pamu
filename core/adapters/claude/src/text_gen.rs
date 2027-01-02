//! Stateless auxiliary text generation via direct `claude -p --output-format json`.
//! Disables tools, slash commands, hooks, MCP, and session persistence inside an empty
//! temporary directory so generated commit messages and PR drafts leave zero artifacts.

use std::time::Duration;

use serde_json::Value;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    time::timeout,
};

use pamu_adapter_support::{stdio::spawn_piped, text_gen::truncate_utf8_bytes};
use pamu_platform::{fs_atomic::create_ephemeral_temp_dir, process};
use pamu_provider_api::{
    ProviderError, ResolvedProviderLaunch, TEXT_GENERATION_MAX_OUTPUT_BYTES, TextGenerationRequest,
    TextGenerationResult,
};

use crate::{env, resolve_claude_binary};

/// Upper bound on raw JSON envelope bytes read from `claude -p --output-format json` stdout.
const MAX_CLAUDE_JSON_STDOUT_BYTES: usize = 256 * 1024;

/// Grace period before force-killing an ephemeral `claude -p` process tree after timeout.
const CHILD_REAP_GRACE: Duration = Duration::from_secs(2);

/// Builds CLI arguments for a stateless, tool-free `claude -p` invocation.
pub(crate) fn build_claude_text_gen_args(
    request: &TextGenerationRequest,
    include_no_session_persistence: bool,
) -> Vec<String> {
    let mut args = vec![
        "-p".into(),
        "--output-format".into(),
        "json".into(),
        "--tools".into(),
        String::new(),
        "--disable-slash-commands".into(),
        "--strict-mcp-config".into(),
        "--permission-mode".into(),
        "dontAsk".into(),
        "--settings".into(),
        r#"{"disableAllHooks":true}"#.into(),
    ];
    if include_no_session_persistence {
        args.push("--no-session-persistence".into());
    }
    if let Some(model) = request
        .model_id
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty())
    {
        args.push("--model".into());
        args.push(model.to_string());
    }
    if !request.system_prompt.trim().is_empty() {
        args.push("--system-prompt".into());
        args.push(request.system_prompt.trim().to_string());
    }
    if let Some(schema) = request
        .json_schema
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        args.push("--json-schema".into());
        args.push(schema.to_string());
    }
    args
}

/// Extracts generated text from a `claude -p --output-format json` stdout envelope.
pub(crate) fn extract_claude_json_output(raw_stdout: &str) -> Result<String, String> {
    let trimmed = raw_stdout.trim();
    if trimmed.is_empty() {
        return Err("Claude returned empty text generation output".into());
    }
    let parsed: Value = serde_json::from_str(trimmed)
        .map_err(|err| format!("Invalid JSON envelope from Claude text generation: {err}"))?;
    if parsed.get("is_error").and_then(Value::as_bool) == Some(true) {
        let msg = parsed
            .get("result")
            .and_then(Value::as_str)
            .unwrap_or("Claude text generation failed");
        return Err(msg.to_string());
    }
    if let Some(structured) = parsed.get("structured_output").filter(|v| !v.is_null()) {
        return serde_json::to_string(structured)
            .map_err(|err| format!("Failed to serialize structured output: {err}"));
    }
    if let Some(result) = parsed.get("result").and_then(Value::as_str)
        && !result.trim().is_empty()
    {
        return Ok(result.trim().to_string());
    }
    Err("Claude text generation returned no result content".into())
}

/// Runs one `claude -p` attempt and returns `(exit_ok, stdout, redacted_stderr)`.
async fn run_claude_print_once(
    claude_path: &std::path::Path,
    cwd: &std::path::Path,
    args: &[String],
    user_prompt: &str,
    timeout_budget: Duration,
    launch: &ResolvedProviderLaunch,
) -> Result<(bool, String, String), ProviderError> {
    let instance_path = launch
        .runtime
        .env_value_non_empty("PATH")
        .map(std::ffi::OsStr::new);
    let mut command = process::cli_command_with_path(claude_path, instance_path)
        .map_err(ProviderError::ConnectionFailed)?;
    command.args(args).current_dir(cwd);
    env::apply_claude_env(&mut command, launch);

    let (mut child, mut stdin, mut stdout, stderr) =
        spawn_piped(command).map_err(ProviderError::ConnectionFailed)?;

    let io_and_wait = async {
        let stdin_fut = async move {
            let res = async {
                stdin.write_all(user_prompt.as_bytes()).await?;
                stdin.shutdown().await
            }
            .await;
            drop(stdin);
            match res {
                Err(err) if err.kind() == std::io::ErrorKind::BrokenPipe => Ok(()),
                other => other,
            }
        };
        let stdout_fut = async {
            let mut buf = Vec::new();
            (&mut stdout)
                .take((MAX_CLAUDE_JSON_STDOUT_BYTES + 1) as u64)
                .read_to_end(&mut buf)
                .await?;
            let mut sink = tokio::io::sink();
            let _ = tokio::io::copy(&mut stdout, &mut sink).await;
            Ok::<_, std::io::Error>(buf)
        };
        let (write_res, read_res, status_res) = tokio::join!(stdin_fut, stdout_fut, child.wait());
        write_res?;
        let buf = read_res?;
        let status = status_res?;
        Ok::<_, std::io::Error>((status, buf))
    };

    let (status, buf) = match timeout(timeout_budget, io_and_wait).await {
        Ok(Ok(pair)) => pair,
        Ok(Err(err)) => {
            let _ = child.kill_tree().await;
            return Err(ProviderError::ConnectionFailed(format!(
                "Claude text generation failed: {err}"
            )));
        }
        Err(_) => {
            let _ = timeout(CHILD_REAP_GRACE, child.kill_tree()).await;
            return Err(ProviderError::Protocol(
                stderr
                    .format_error(
                        "Claude text generation timed out",
                        &launch.runtime.secret_values,
                    )
                    .await,
            ));
        }
    };
    let stdout_text = String::from_utf8_lossy(&buf).into_owned();
    let stderr_msg = stderr
        .format_error(
            format!("Claude text generation exited with {status}"),
            &launch.runtime.secret_values,
        )
        .await;
    Ok((status.success(), stdout_text, stderr_msg))
}

/// Executes a stateless `claude -p` generation call bounded by `request.timeout` and output cap.
pub(crate) async fn run_generate_text(
    request: TextGenerationRequest,
    launch: ResolvedProviderLaunch,
) -> Result<TextGenerationResult, ProviderError> {
    let claude_path = resolve_claude_binary(&launch)?;
    let temp_dir = create_ephemeral_temp_dir("pamu-textgen-").map_err(|err| {
        ProviderError::ConnectionFailed(format!("Failed to create temp directory: {err}"))
    })?;

    let args = build_claude_text_gen_args(&request, true);
    let (ok, stdout, stderr_msg) = run_claude_print_once(
        &claude_path,
        temp_dir.path(),
        &args,
        &request.user_prompt,
        request.timeout,
        &launch,
    )
    .await?;

    let final_stdout = if ok {
        stdout
    } else if stderr_msg.contains("no-session-persistence") {
        let fallback_args = build_claude_text_gen_args(&request, false);
        let (ok2, stdout2, stderr2) = run_claude_print_once(
            &claude_path,
            temp_dir.path(),
            &fallback_args,
            &request.user_prompt,
            request.timeout,
            &launch,
        )
        .await?;
        if !ok2 {
            return Err(ProviderError::Protocol(stderr2));
        }
        stdout2
    } else {
        return Err(ProviderError::Protocol(stderr_msg));
    };

    let extracted = extract_claude_json_output(&final_stdout).map_err(ProviderError::Protocol)?;
    Ok(TextGenerationResult {
        text: truncate_utf8_bytes(&extracted, TEXT_GENERATION_MAX_OUTPUT_BYTES),
    })
}
