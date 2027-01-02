//! Standalone Pi native session forking via isolated file copy and short-lived Pi RPC
//! (`get_entries` + `fork(entryId)`). Guarantees the source session file is never mutated
//! and cleans up any staging copy if the RPC fails or times out.

use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

use serde_json::{Value, json};
use tokio::time::timeout;
use uuid::Uuid;

use pamu_adapter_support::{session::NdjsonChannel, stdio::JsonProcess};
use pamu_platform::process;
use pamu_provider_api::{
    ForkNativeSessionRequest, ForkNativeSessionResult, NativeSessionOpError, PermissionMode,
    ResolvedProviderLaunch,
};

use crate::{
    PERMISSION_MODE_ENV, WORKSPACE_ROOT_ENV,
    catalog::rpc_request,
    launch_args::{apply_instance_environment, resolve_settings_launch_args},
    locate_for_launch, materialize_extension,
};

/// Bounded timeout for standalone Pi session fork RPC execution.
const PI_FORK_TIMEOUT: Duration = Duration::from_secs(30);

/// Returns a deterministic native session store identity key for a Pi instance.
pub(crate) fn continuation_identity(launch: &ResolvedProviderLaunch) -> String {
    let custom_dir = launch
        .runtime
        .env_value_non_empty("PI_SESSION_DIR")
        .map(|value| format!("PI_SESSION_DIR={value}"))
        .or_else(|| {
            launch
                .runtime
                .env_value_non_empty("PI_CODING_AGENT_DIR")
                .map(|value| format!("PI_CODING_AGENT_DIR={value}"))
        });
    match custom_dir {
        Some(dir) => format!("pi:dir:{dir}"),
        None => "pi:default".to_string(),
    }
}

/// Forks a Pi native session file by copying it into a sibling file and running a short-lived
/// `pi --mode rpc` `get_entries` + `fork(entryId)` sequence, ensuring zero mutation to the source.
pub(crate) async fn run_fork_native_session(
    request: ForkNativeSessionRequest,
    launch: ResolvedProviderLaunch,
) -> Result<ForkNativeSessionResult, NativeSessionOpError> {
    let source_raw = request.source_native_session_id.trim();
    if source_raw.is_empty() {
        return Err(NativeSessionOpError::NotFound(
            "Source thread is missing a valid Pi native session file path".into(),
        ));
    }
    let source_path = PathBuf::from(source_raw);
    if !source_path.is_file() {
        return Err(NativeSessionOpError::NotFound(format!(
            "Pi source native session file does not exist or is inaccessible: {}",
            source_path.display()
        )));
    }

    let launch_args =
        resolve_settings_launch_args(&launch.spec).map_err(NativeSessionOpError::Protocol)?;
    let cli_path =
        locate_for_launch(&launch).map_err(|err| NativeSessionOpError::Io(err.message))?;

    // Copy the source session file to an independent sibling path off the async worker first so the original is never mutated.
    let copied_path = build_fork_copy_path(&source_path);
    let src_for_copy = source_path.clone();
    let dst_for_copy = copied_path.clone();
    let extension = tokio::task::spawn_blocking(move || {
        let ext = materialize_extension().map_err(NativeSessionOpError::Io)?;
        fs::copy(&src_for_copy, &dst_for_copy).map_err(|error| {
            NativeSessionOpError::Io(format!("Failed to copy Pi session file: {error}"))
        })?;
        Ok::<_, NativeSessionOpError>(ext)
    })
    .await
    .map_err(|err| NativeSessionOpError::Io(format!("Pi fork prep failed: {err}")))??;

    let target_workspace = request
        .target_workspace
        .as_deref()
        .unwrap_or(&request.workspace);
    let outcome = execute_pi_fork_rpc(
        &cli_path,
        &extension,
        &launch_args,
        &copied_path,
        target_workspace,
        &request,
        &launch,
    )
    .await;

    match outcome {
        Ok(final_path) => {
            let canonical_source =
                dunce::canonicalize(&source_path).unwrap_or_else(|_| source_path.clone());
            let canonical_final =
                dunce::canonicalize(&final_path).unwrap_or_else(|_| final_path.clone());
            let canonical_copy =
                dunce::canonicalize(&copied_path).unwrap_or_else(|_| copied_path.clone());
            if canonical_final == canonical_source {
                let _ = fs::remove_file(&copied_path);
                return Err(NativeSessionOpError::Protocol(
                    "Pi fork did not create a separate session file".into(),
                ));
            }
            // If Pi allocated its own distinct session file during `fork`, clean up our staging copy.
            if canonical_final != canonical_copy {
                let _ = fs::remove_file(&copied_path);
            }
            let native_session_id =
                canonical_final
                    .into_os_string()
                    .into_string()
                    .map_err(|_| {
                        NativeSessionOpError::Io("Forked Pi session path is not valid UTF-8".into())
                    })?;
            Ok(ForkNativeSessionResult {
                native_session_id,
                continuation_identity: Some(continuation_identity(&launch)),
                title: request.title,
            })
        }
        Err(error) => {
            let _ = fs::remove_file(&copied_path);
            Err(error)
        }
    }
}

/// Runs the short-lived Pi RPC session against `copied_path` to invoke `get_entries` and `fork`.
async fn execute_pi_fork_rpc(
    cli_path: &Path,
    extension: &Path,
    launch_args: &[String],
    copied_path: &Path,
    target_workspace: &Path,
    request: &ForkNativeSessionRequest,
    launch: &ResolvedProviderLaunch,
) -> Result<PathBuf, NativeSessionOpError> {
    let instance_path = launch
        .runtime
        .env_value_non_empty("PATH")
        .map(std::ffi::OsStr::new);
    let mut command = process::cli_command_with_path(cli_path, instance_path)
        .map_err(NativeSessionOpError::Io)?;
    command
        .args(["--mode", "rpc"])
        .arg("--session")
        .arg(copied_path)
        .args(launch_args);
    if !launch_args.iter().any(|arg| arg == "--offline") {
        command.arg("--offline");
    }
    // Keep `--no-extensions` strictly for this ephemeral copied-JSONL metadata clone RPC so
    // workspace extension startup hooks cannot trigger side effects while invoking `fork`.
    if !launch_args.iter().any(|arg| arg == "--no-extensions") {
        command.arg("--no-extensions");
    }
    command
        .arg("--extension")
        .arg(extension)
        .current_dir(target_workspace);
    apply_instance_environment(&mut command, launch);
    let canonical_workspace =
        dunce::canonicalize(target_workspace).unwrap_or_else(|_| target_workspace.to_path_buf());
    command
        .env(PERMISSION_MODE_ENV, PermissionMode::ReadOnly.as_str())
        .env(WORKSPACE_ROOT_ENV, canonical_workspace);

    let mut channel = NdjsonChannel::new(
        JsonProcess::spawn_with_secrets(command, launch.runtime.secret_values.clone())
            .map_err(NativeSessionOpError::Io)?,
    );

    let result = timeout(PI_FORK_TIMEOUT, async {
        let entry_id = resolve_pi_entry_id(&mut channel, request).await?;
        let mut final_path = copied_path.to_path_buf();

        if let Some(entry_id) = entry_id {
            let fork_res = rpc_request(
                &mut channel,
                json!({ "type": "fork", "entryId": entry_id }),
                PI_FORK_TIMEOUT,
                "Pi session fork timed out",
            )
            .await
            .map_err(classify_pi_rpc_error)?;

            if let Some(returned_file) = extract_session_file(&fork_res, target_workspace) {
                final_path = returned_file;
            } else if let Ok(state) = rpc_request(
                &mut channel,
                json!({ "type": "get_state" }),
                Duration::from_secs(5),
                "Pi session state lookup after fork timed out",
            )
            .await
                && let Some(state_file) = extract_session_file(&state, target_workspace)
            {
                final_path = state_file;
            }
        }

        if !final_path.is_file() {
            return Err(NativeSessionOpError::Protocol(format!(
                "Forked Pi session file does not exist: {}",
                final_path.display()
            )));
        }
        Ok(final_path)
    })
    .await;

    channel.close().await;

    match result {
        Ok(inner) => inner,
        Err(_) => Err(NativeSessionOpError::Timeout(
            "Pi native session fork timed out".into(),
        )),
    }
}

/// Resolves the Pi tree entry ID for `fork(entryId)` using `up_to_native_ref` or `get_entries`.
async fn resolve_pi_entry_id(
    channel: &mut NdjsonChannel,
    request: &ForkNativeSessionRequest,
) -> Result<Option<String>, NativeSessionOpError> {
    if let Some(explicit) = request
        .up_to_native_ref
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return Ok(Some(explicit.to_string()));
    }

    let entries_payload = rpc_request(
        channel,
        json!({ "type": "get_entries" }),
        PI_FORK_TIMEOUT,
        "Pi session entry lookup timed out",
    )
    .await
    .map_err(classify_pi_rpc_error)?;

    let entries = entries_payload
        .get("entries")
        .and_then(Value::as_array)
        .or_else(|| entries_payload.as_array())
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    if let Some(ordinal) = request.up_to_turn_ordinal {
        return resolve_entry_for_turn_ordinal(entries, ordinal)
            .ok_or_else(|| {
                NativeSessionOpError::NotFound(format!(
                    "Entry for turn {ordinal} was not found in Pi native session"
                ))
            })
            .map(Some);
    }

    // Whole-session fork: select the latest message/entry ID if present; empty sessions keep the copy.
    let last_id = entries.iter().rev().find_map(extract_entry_id);
    Ok(last_id)
}

/// Walks ordered Pi entries to locate the inclusive entry ID for 1-based logical turn `ordinal`.
fn resolve_entry_for_turn_ordinal(entries: &[Value], ordinal: u32) -> Option<String> {
    if ordinal == 0 {
        return None;
    }
    let mut current_turn = 0u32;
    let mut cutoff_id: Option<String> = None;

    for entry in entries {
        let Some(id) = extract_entry_id(entry) else {
            continue;
        };
        let role = entry
            .get("role")
            .or_else(|| entry.get("message").and_then(|m| m.get("role")))
            .and_then(Value::as_str)
            .unwrap_or("");
        if role.eq_ignore_ascii_case("user") {
            current_turn += 1;
            if current_turn > ordinal {
                break;
            }
            if current_turn == ordinal {
                cutoff_id = Some(id);
            }
        } else if role.eq_ignore_ascii_case("assistant") && current_turn == ordinal {
            cutoff_id = Some(id);
        }
    }

    cutoff_id
}

/// Extracts a trimmed entry identifier from one Pi `get_entries` record.
fn extract_entry_id(entry: &Value) -> Option<String> {
    entry
        .get("id")
        .or_else(|| entry.get("entryId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// Extracts a resolved `sessionFile` path from a Pi RPC response payload.
fn extract_session_file(value: &Value, workspace: &Path) -> Option<PathBuf> {
    let raw = value
        .get("sessionFile")
        .or_else(|| value.get("session_file"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let path = PathBuf::from(raw);
    if path.is_absolute() {
        Some(path)
    } else {
        Some(workspace.join(path))
    }
}

/// Builds a collision-free sibling `.jsonl` path for staging an isolated Pi session fork.
fn build_fork_copy_path(source: &Path) -> PathBuf {
    let stem = source
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("pi-session");
    let ext = source
        .extension()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("jsonl");
    let suffix = &Uuid::new_v4().simple().to_string()[..8];
    let filename = format!("{stem}-fork-{suffix}.{ext}");
    match source.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.join(filename),
        _ => PathBuf::from(filename),
    }
}

/// Maps Pi RPC failure strings onto typed `NativeSessionOpError` variants.
fn classify_pi_rpc_error(message: String) -> NativeSessionOpError {
    let lower = message.to_ascii_lowercase();
    if lower.contains("not found") || lower.contains("unknown entry") {
        NativeSessionOpError::NotFound(message)
    } else if lower.contains("unsupported") || lower.contains("unknown command") {
        NativeSessionOpError::Unsupported
    } else if lower.contains("timeout") || lower.contains("timed out") {
        NativeSessionOpError::Timeout(message)
    } else {
        NativeSessionOpError::Protocol(message)
    }
}
