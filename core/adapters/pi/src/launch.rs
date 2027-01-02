//! Pi CLI discovery, pre-flight probing, launch argument assembly, and RPC subprocess spawning.

use std::path::{Path, PathBuf};

use pamu_adapter_support::{
    failure::CliProbeError, session as support_session, stdio::JsonProcess,
};
use pamu_platform::process::{self, KnownCli};
use pamu_provider_api::{
    ProviderDiagnosticCode, ProviderDiagnosticItem, ProviderDiagnosticSeverity, ProviderError,
    ProviderSession, ProviderStatus, ProviderUnavailableKind, ResolvedProviderLaunch,
    SessionContext,
};

use crate::{
    PERMISSION_MODE_ENV, WORKSPACE_ROOT_ENV,
    extension::materialize_extension,
    launch_args::{
        apply_instance_environment, inspect_local_auth, pi_config, resolve_settings_launch_args,
    },
    mcp_config::{MCP_CONFIG_FILE_ENV, materialize_pi_mcp_config},
    session,
};

/// Diagnostic code emitted when user-configured Pi `launch_args` fail pre-flight validation.
const DIAGNOSTIC_INVALID_LAUNCH_ARGS: ProviderDiagnosticCode =
    ProviderDiagnosticCode::PiInvalidLaunchArgs;

/// Probes Pi CLI availability, auth readiness, and validates custom `launch_args` before launching.
pub(crate) async fn run_probe(launch: ResolvedProviderLaunch) -> ProviderStatus {
    let launch_args = match resolve_settings_launch_args(&launch.spec) {
        Ok(args) => args,
        Err(reason) => {
            return ProviderStatus::Unavailable {
                kind: ProviderUnavailableKind::Other,
                reason: reason.clone(),
                diagnostics: Some(vec![ProviderDiagnosticItem {
                    code: DIAGNOSTIC_INVALID_LAUNCH_ARGS,
                    severity: ProviderDiagnosticSeverity::Error,
                    summary: reason,
                    detail: None,
                }]),
            };
        }
    };
    let result: Result<_, CliProbeError> = async {
        let path = locate_for_launch(&launch)?;
        let instance_path = launch
            .runtime
            .env_value_non_empty("PATH")
            .map(std::ffi::OsStr::new);
        let mut command = process::cli_probe_command_with_path(&path, instance_path)?;
        apply_instance_environment(&mut command, &launch);
        let version = process::read_version(command, "Pi").await?;
        Ok((path, version))
    }
    .await;
    match result {
        Ok((executable_path, version)) => {
            let auth = match pamu_adapter_support::auth::resolve_multi_provider_api_endpoints(
                &launch.runtime.environment,
                true,
            ) {
                Ok(endpoints) if !endpoints.is_empty() => {
                    pamu_adapter_support::auth::probe_api_endpoints_auth(
                        &endpoints,
                        &launch.runtime.secret_values,
                    )
                    .await
                }
                Ok(_) => inspect_local_auth(&launch, &launch_args),
                Err(error) => pamu_provider_api::ProviderAuthStatus::Unauthenticated {
                    detail: Some(error.to_string()),
                },
            };
            ProviderStatus::available(version, Some(executable_path), auth)
        }
        Err(error) => ProviderStatus::unavailable_kind(error.kind, error.message),
    }
}

/// Spawns a Pi RPC subprocess with validated launch arguments, instance env, and embedded extension.
pub(crate) async fn run_connect(context: SessionContext) -> Result<ProviderSession, ProviderError> {
    let launch_args =
        resolve_settings_launch_args(&context.launch.spec).map_err(ProviderError::InvalidConfig)?;
    let native_session_id = context.native_session_id.clone();
    let workspace = context.workspace.clone();
    let mcp_policy = context.workspace_trust.clone();
    let instance_path_env = context
        .launch
        .runtime
        .env_value_non_empty("PATH")
        .map(std::ffi::OsString::from);
    let (extension, canonical_workspace, mcp_config_guard) =
        tokio::task::spawn_blocking(move || {
            if let Some(session_path) = native_session_id.as_deref()
                && !Path::new(session_path).is_file()
            {
                return Err(ProviderError::InvalidConfig(format!(
                    "Pi native session file does not exist or is unreadable: {session_path}"
                )));
            }
            let extension = materialize_extension().map_err(ProviderError::ConnectionFailed)?;
            let canonical_workspace =
                dunce::canonicalize(&workspace).unwrap_or_else(|_| workspace.clone());
            let mcp_config_guard =
                materialize_pi_mcp_config(&mcp_policy, instance_path_env.as_deref())
                    .map_err(ProviderError::ConnectionFailed)?;
            Ok((extension, canonical_workspace, mcp_config_guard))
        })
        .await
        .map_err(|err| {
            ProviderError::ConnectionFailed(format!("Pi launch preparation task failed: {err}"))
        })??;
    let path = locate_for_launch(&context.launch)?;
    let instance_path = context
        .launch
        .runtime
        .env_value_non_empty("PATH")
        .map(std::ffi::OsStr::new);
    let mut command = process::cli_command_with_path(&path, instance_path)
        .map_err(ProviderError::ConnectionFailed)?;
    let args = build_pi_connect_args(
        context.native_session_id.as_deref(),
        &launch_args,
        &extension,
    );
    command.args(&args).current_dir(&context.workspace);
    apply_instance_environment(&mut command, &context.launch);
    process::apply_loopback_no_proxy_tokio_env(&mut command);
    command
        .env(PERMISSION_MODE_ENV, context.permission_mode.as_str())
        .env(WORKSPACE_ROOT_ENV, canonical_workspace);
    if let Some(ref guard) = mcp_config_guard {
        command.env(MCP_CONFIG_FILE_ENV, guard.path());
    } else {
        command.env_remove(MCP_CONFIG_FILE_ENV);
    }
    let mut all_secrets = context.launch.runtime.secret_values.clone();
    for server in &context.workspace_trust.external_mcp_servers {
        all_secrets.extend(server.secret_values.iter().cloned());
    }
    let process = JsonProcess::spawn_with_secrets(command, all_secrets)
        .map_err(ProviderError::ConnectionFailed)?;
    let (session, input, output) = support_session::session_channels();
    tokio::spawn(session::run(
        process,
        context,
        mcp_config_guard,
        input,
        output,
    ));
    Ok(session)
}

/// Builds CLI arguments for launching a Pi RPC session while retaining Pamu's own embedded
/// approval extension (`--extension`) and passing through native workspace extensions.
pub(crate) fn build_pi_connect_args(
    native_session_id: Option<&str>,
    launch_args: &[String],
    extension_path: &Path,
) -> Vec<String> {
    let mut args = vec!["--mode".into(), "rpc".into()];
    if let Some(session_path) = native_session_id {
        args.push("--session".into());
        args.push(session_path.to_string());
    }
    let pamu_ext = extension_path.to_string_lossy().into_owned();
    args.extend(launch_args.iter().cloned());
    // Deduplicate if user launch args already referenced the exact same extension path.
    let already_present = args
        .windows(2)
        .any(|pair| (pair[0] == "--extension" || pair[0] == "-e") && pair[1] == pamu_ext);
    if !already_present {
        args.push("--extension".into());
        args.push(pamu_ext);
    }
    args
}

/// Resolves the Pi CLI executable via the platform discovery table, honoring instance `PATH`.
pub(crate) fn locate_for_launch(launch: &ResolvedProviderLaunch) -> Result<PathBuf, CliProbeError> {
    let configured = pi_config(&launch.spec)
        .and_then(|cfg| cfg.binary_path.as_deref())
        .map(Path::new)
        .or(launch.spec.executable_path.as_deref());
    let instance_path = launch
        .runtime
        .env_value_non_empty("PATH")
        .map(std::ffi::OsStr::new);
    process::resolve_known_cli(KnownCli::Pi, configured, instance_path).map_err(CliProbeError::from)
}
