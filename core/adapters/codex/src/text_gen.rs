//! Stateless auxiliary text generation via `codex exec --ephemeral -s read-only`.
//! Runs inside an empty temporary directory with hooks, plugins, connectors, and apps disabled
//! so generated commit messages and PR drafts leave zero workspace or session artifacts.

use std::{fs, path::Path, time::Duration};

use pamu_adapter_support::{
    stdio::spawn_piped,
    text_gen::{combine_text_gen_prompt, truncate_utf8_bytes},
};
use pamu_platform::{fs_atomic::create_ephemeral_temp_dir, process};
use pamu_provider_api::{
    ProviderError, ResolvedProviderLaunch, TEXT_GENERATION_MAX_OUTPUT_BYTES, TextGenerationRequest,
    TextGenerationResult,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    time::timeout,
};

use crate::{home, rpc_client::locate_for_launch};

/// Grace period before force-killing an ephemeral `codex exec` process tree after stdout/exit.
const CHILD_REAP_GRACE: Duration = Duration::from_secs(2);

/// Builds CLI arguments for an isolated, non-persisted, read-only `codex exec` text generation run.
pub(crate) fn build_codex_exec_args(
    home_args: &[String],
    model_id: Option<&str>,
    reasoning_effort: Option<&str>,
    schema_path: Option<&Path>,
    output_path: &Path,
) -> Vec<String> {
    let mut args = Vec::with_capacity(30);
    args.extend(home_args.iter().cloned());
    args.extend([
        "exec".into(),
        "--ephemeral".into(),
        "--skip-git-repo-check".into(),
        "-s".into(),
        "read-only".into(),
        "-c".into(),
        "features.hooks=false".into(),
        "-c".into(),
        "features.codex_hooks=false".into(),
        "-c".into(),
        "features.plugins=false".into(),
        "-c".into(),
        "features.connectors=false".into(),
        "-c".into(),
        "features.apps=false".into(),
    ]);
    if let Some(model) = model_id.map(str::trim).filter(|m| !m.is_empty()) {
        args.push("--model".into());
        args.push(model.to_string());
    }
    if let Some(effort) = reasoning_effort.map(str::trim).filter(|e| !e.is_empty()) {
        args.push("-c".into());
        args.push(format!("model_reasoning_effort=\"{effort}\""));
    }
    if let Some(schema) = schema_path {
        args.push("--output-schema".into());
        args.push(schema.to_string_lossy().into_owned());
    }
    args.push("--output-last-message".into());
    args.push(output_path.to_string_lossy().into_owned());
    args.push("-".into());
    args
}

/// Spawns the `codex exec` child, streams `prompt` into stdin, and awaits completion under `timeout`.
async fn execute_codex_child(
    command: tokio::process::Command,
    prompt: &str,
    timeout_duration: Duration,
    secret_values: &[String],
) -> Result<(), ProviderError> {
    let (mut child, mut stdin, mut stdout, stderr) =
        spawn_piped(command).map_err(ProviderError::ConnectionFailed)?;
    let io_and_wait = async {
        let stdin_fut = async move {
            let res = async {
                stdin.write_all(prompt.as_bytes()).await?;
                stdin.shutdown().await
            }
            .await;
            drop(stdin);
            match res {
                Err(err) if err.kind() == std::io::ErrorKind::BrokenPipe => Ok(()),
                other => other,
            }
        };
        let drain_fut = async {
            let mut sink = tokio::io::sink();
            let _ = tokio::io::copy(&mut stdout, &mut sink).await;
        };
        let (write_res, (), status_res) = tokio::join!(stdin_fut, drain_fut, child.wait());
        write_res?;
        status_res
    };
    let status = match timeout(timeout_duration, io_and_wait).await {
        Ok(Ok(status)) => status,
        Ok(Err(err)) => {
            let _ = child.kill_tree().await;
            return Err(ProviderError::ConnectionFailed(format!(
                "Codex text generation process failed: {err}"
            )));
        }
        Err(_) => {
            let _ = timeout(CHILD_REAP_GRACE, child.kill_tree()).await;
            return Err(ProviderError::Protocol(
                stderr
                    .format_error("Codex text generation timed out", secret_values)
                    .await,
            ));
        }
    };
    if !status.success() {
        return Err(ProviderError::Protocol(
            stderr
                .format_error(
                    format!("Codex text generation exited with {status}"),
                    secret_values,
                )
                .await,
        ));
    }
    Ok(())
}

/// Executes a stateless `codex exec` generation call bounded by `request.timeout` and output cap.
pub(crate) async fn run_generate_text(
    request: TextGenerationRequest,
    launch: ResolvedProviderLaunch,
) -> Result<TextGenerationResult, ProviderError> {
    let path = locate_for_launch(&launch)?;
    let spec_for_home = launch.spec.clone();
    let resolved_home =
        tokio::task::spawn_blocking(move || home::prepare_codex_home(&spec_for_home))
            .await
            .map_err(|err| {
                ProviderError::ConnectionFailed(format!("prepare codex home failed: {err}"))
            })?;
    let temp_dir = create_ephemeral_temp_dir("pamu-textgen-").map_err(|err| {
        ProviderError::ConnectionFailed(format!("Failed to create temp directory: {err}"))
    })?;
    let output_path = temp_dir.path().join("last-message.txt");
    let schema_path = if let Some(schema) = &request.json_schema {
        let path = temp_dir.path().join("schema.json");
        fs::write(&path, schema.as_bytes()).map_err(|err| {
            ProviderError::ConnectionFailed(format!("Failed to write schema file: {err}"))
        })?;
        Some(path)
    } else {
        None
    };

    let instance_path = launch
        .runtime
        .env_value_non_empty("PATH")
        .map(std::ffi::OsStr::new);
    let mut command = process::cli_command_with_path(&path, instance_path)
        .map_err(ProviderError::ConnectionFailed)?;
    let args = build_codex_exec_args(
        &resolved_home.extra_args,
        request.model_id.as_deref(),
        request.reasoning_effort.as_deref(),
        schema_path.as_deref(),
        &output_path,
    );
    command.args(&args).current_dir(temp_dir.path());
    home::apply_codex_env(&mut command, &launch, &resolved_home);

    let combined_prompt = combine_text_gen_prompt(&request.system_prompt, &request.user_prompt);
    execute_codex_child(
        command,
        &combined_prompt,
        request.timeout,
        &launch.runtime.secret_values,
    )
    .await?;

    let file = tokio::fs::File::open(&output_path).await.map_err(|err| {
        ProviderError::Protocol(format!("Codex did not produce output message: {err}"))
    })?;
    let mut raw_buf = Vec::new();
    file.take((TEXT_GENERATION_MAX_OUTPUT_BYTES + 1) as u64)
        .read_to_end(&mut raw_buf)
        .await
        .map_err(|err| {
            ProviderError::Protocol(format!("Failed to read Codex output message: {err}"))
        })?;
    let raw = String::from_utf8_lossy(&raw_buf);
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ProviderError::Protocol(
            "Codex returned empty text generation output".into(),
        ));
    }
    Ok(TextGenerationResult {
        text: truncate_utf8_bytes(trimmed, TEXT_GENERATION_MAX_OUTPUT_BYTES),
    })
}
