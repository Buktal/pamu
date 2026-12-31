//! Workspace-free setup terminal helpers: home-directory resolution, control-character command
//! validation, and ephemeral `0600` temp-script construction shared with worktree setup runners.

use std::{
    io::Write,
    path::{Path, PathBuf},
};

use crate::{RuntimeError, error::TerminalError};

use super::live_pty::PtyLaunchCommand;

/// Synthetic execution root key isolating workspace-free setup PTY sessions from workspace tabs.
pub const SETUP_TERMINAL_EXECUTION_ROOT_KEY: &str = "__pamu_setup__";

/// PowerShell `-File` trailer preserving native command `$LASTEXITCODE` and cmdlet failure status.
const POWERSHELL_EXIT_TRAILER: &str = "\nif ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\nif (-not $?) { exit 1 }\n";

/// Function pointer building shell-specific script launch arguments from a temp script path.
type ScriptArgsBuilder = fn(&str) -> Vec<String>;

/// Shell dialect required to execute a host-resolved setup command safely.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SetupShellKind {
    PowerShell,
    PosixSh,
}

/// Typed host-resolved setup command pairing validated script text with its required shell dialect.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SetupCommandSpec {
    pub command: String,
    pub shell_kind: SetupShellKind,
}

/// Validates that a host-resolved setup command is non-empty and contains no control characters.
pub fn validate_setup_command(command: &str) -> bool {
    let trimmed = command.trim();
    !trimmed.is_empty() && !trimmed.chars().any(char::is_control)
}

/// Resolves a shell guaranteed to match `shell_kind`, ignoring incompatible user or env overrides.
pub(super) fn resolve_setup_shell(
    shell_kind: SetupShellKind,
    configured_shell: Option<&str>,
) -> Result<String, RuntimeError> {
    let env_shell = std::env::var(super::model::TERMINAL_SHELL_ENV_VAR).ok();
    resolve_setup_shell_with(shell_kind, configured_shell, env_shell.as_deref(), |cand| {
        let resolved = super::shell::resolve_executable_path_with(cand, |path| {
            // On Windows, skip WSL's System32/Sysnative bash.exe shims during PATH traversal.
            !(cfg!(windows)
                && shell_kind == SetupShellKind::PosixSh
                && is_windows_wsl_bash_shim(&path.to_string_lossy()))
        })?;
        Some(resolved.to_string_lossy().into_owned())
    })
}

/// Returns whether a Windows executable path points to WSL's `System32`/`Sysnative` `bash.exe` launcher.
pub(super) fn is_windows_wsl_bash_shim(path: &str) -> bool {
    let normalized = path.replace('/', "\\").to_ascii_lowercase();
    normalized.ends_with("\\system32\\bash.exe") || normalized.ends_with("\\sysnative\\bash.exe")
}

/// Pure shell dialect resolver enforcing `env > settings > auto-detect` among installed compatible shells.
pub(super) fn resolve_setup_shell_with<FResolve>(
    shell_kind: SetupShellKind,
    configured_shell: Option<&str>,
    env_shell: Option<&str>,
    resolve_executable: FResolve,
) -> Result<String, RuntimeError>
where
    FResolve: Fn(&str) -> Option<String>,
{
    let base_matches = |shell: &str| {
        let stem = normalized_shell_basename(shell);
        match shell_kind {
            SetupShellKind::PowerShell => matches!(stem.as_str(), "pwsh" | "powershell"),
            SetupShellKind::PosixSh => {
                matches!(stem.as_str(), "sh" | "bash" | "zsh" | "dash" | "ksh")
            }
        }
    };
    if let Some(env_candidate) = env_shell.and_then(|raw| {
        super::shell::normalize_terminal_shell_input(Some(raw))
            .ok()
            .flatten()
    }) && base_matches(&env_candidate)
        && let Some(resolved) = resolve_executable(&env_candidate)
        && base_matches(&resolved)
    {
        return Ok(resolved);
    }
    if let Some(candidate) = configured_shell.and_then(|raw| {
        super::shell::normalize_terminal_shell_input(Some(raw))
            .ok()
            .flatten()
    }) && base_matches(&candidate)
        && let Some(resolved) = resolve_executable(&candidate)
        && base_matches(&resolved)
    {
        return Ok(resolved);
    }
    match shell_kind {
        SetupShellKind::PowerShell => {
            let candidates: &[&str] = if cfg!(windows) {
                &["pwsh.exe", "pwsh", "powershell.exe"]
            } else {
                &["pwsh", "powershell.exe"]
            };
            for candidate in candidates {
                if let Some(resolved) = resolve_executable(candidate)
                    && base_matches(&resolved)
                {
                    return Ok(resolved);
                }
            }
            Err(RuntimeError::Terminal(TerminalError::SpawnFailed(
                "PowerShell (pwsh or powershell.exe) is required to run this setup command".into(),
            )))
        }
        SetupShellKind::PosixSh => {
            for candidate in ["/bin/bash", "/bin/sh", "bash", "sh"] {
                if let Some(resolved) = resolve_executable(candidate)
                    && base_matches(&resolved)
                {
                    return Ok(resolved);
                }
            }
            Err(RuntimeError::Terminal(TerminalError::SpawnFailed(
                "A POSIX shell (bash or sh) is required to run this setup command".into(),
            )))
        }
    }
}

/// Validates `command`, resolves the user's home directory, and writes the ephemeral setup script.
pub(super) async fn prepare_setup_session_launch(
    command: &str,
    effective_shell: String,
) -> Result<(PathBuf, PtyLaunchCommand), RuntimeError> {
    if !validate_setup_command(command) {
        return Err(RuntimeError::Terminal(TerminalError::SpawnFailed(
            "Setup command contains disallowed control characters or is empty".into(),
        )));
    }
    let command_owned = command.trim().to_string();
    tokio::task::spawn_blocking(move || {
        let cwd = resolve_setup_home_dir()?;
        let launch =
            write_temp_setup_script(&effective_shell, &command_owned, "pamu-provider-setup-")?;
        Ok::<_, RuntimeError>((cwd, launch))
    })
    .await
    .map_err(|_| {
        RuntimeError::Terminal(TerminalError::SpawnFailed(
            "Setup terminal preparation aborted".into(),
        ))
    })?
}

/// Resolves and canonicalizes the current user's home directory for workspace-free setup PTYs.
pub(super) fn resolve_setup_home_dir() -> Result<PathBuf, RuntimeError> {
    let home = pamu_platform::paths::user_home_dir().ok_or_else(|| {
        RuntimeError::Terminal(TerminalError::SpawnFailed(
            "Unable to resolve user home directory".into(),
        ))
    })?;
    let canonical = dunce::canonicalize(&home).map_err(|error| {
        RuntimeError::Terminal(TerminalError::SpawnFailed(format!(
            "Unable to access user home directory: {error}"
        )))
    })?;
    if !canonical.is_dir() {
        return Err(RuntimeError::Terminal(TerminalError::SpawnFailed(
            "User home path is not a directory".into(),
        )));
    }
    Ok(canonical)
}

/// Writes `script` to an ephemeral `0600` temp file tailored for `effective_shell`, closes the
/// write handle before spawning (required on Windows), and returns its `PtyLaunchCommand`.
pub(crate) fn write_temp_setup_script(
    effective_shell: &str,
    script: &str,
    prefix: &str,
) -> Result<PtyLaunchCommand, RuntimeError> {
    let base_name = normalized_shell_basename(effective_shell);
    let (suffix, content, make_args): (&str, String, ScriptArgsBuilder) = match base_name.as_str() {
        "pwsh" | "powershell" => {
            let mut body = String::new();
            if cfg!(windows) {
                body.push('\u{FEFF}');
            }
            body.push_str(script);
            body.push_str(POWERSHELL_EXIT_TRAILER);
            (".ps1", body, powershell_script_args)
        }
        "cmd" => {
            let crlf_body = script.replace("\r\n", "\n").replace('\n', "\r\n");
            let body = format!("@echo off\r\n{crlf_body}\r\n");
            (".cmd", body, cmd_script_args)
        }
        _ => {
            let body = format!("{}\n", script.replace("\r\n", "\n"));
            (".sh", body, posix_script_args)
        }
    };

    let mut temp_file = tempfile::Builder::new()
        .prefix(prefix)
        .suffix(suffix)
        .tempfile()
        .map_err(|err| RuntimeError::Terminal(TerminalError::SpawnFailed(err.to_string())))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = std::fs::Permissions::from_mode(0o600);
        let _ = std::fs::set_permissions(temp_file.path(), perms);
    }
    temp_file
        .write_all(content.as_bytes())
        .map_err(|err| RuntimeError::Terminal(TerminalError::SpawnFailed(err.to_string())))?;
    temp_file
        .flush()
        .map_err(|err| RuntimeError::Terminal(TerminalError::SpawnFailed(err.to_string())))?;

    // Close the OS write handle before launching the shell so Windows never hits sharing violations.
    let temp_path = temp_file.into_temp_path();
    let script_path = temp_path.to_string_lossy().into_owned();
    let args = make_args(&script_path);
    Ok(PtyLaunchCommand {
        program: effective_shell.to_string(),
        args,
        temp_script: Some(temp_path),
    })
}

/// Extracts the lowercase shell executable stem without trailing `.exe`.
fn normalized_shell_basename(effective_shell: &str) -> String {
    let file_name = Path::new(effective_shell)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(effective_shell)
        .to_ascii_lowercase();
    file_name
        .strip_suffix(".exe")
        .unwrap_or(&file_name)
        .to_string()
}

/// Builds non-interactive PowerShell `-File` launch arguments.
fn powershell_script_args(script_path: &str) -> Vec<String> {
    if cfg!(windows) {
        vec![
            "-NoProfile".to_string(),
            "-ExecutionPolicy".to_string(),
            "Bypass".to_string(),
            "-File".to_string(),
            script_path.to_string(),
        ]
    } else {
        vec![
            "-NoProfile".to_string(),
            "-File".to_string(),
            script_path.to_string(),
        ]
    }
}

/// Builds `cmd.exe /d /c <script>` launch arguments.
fn cmd_script_args(script_path: &str) -> Vec<String> {
    vec!["/d".to_string(), "/c".to_string(), script_path.to_string()]
}

/// Builds POSIX/shell script invocation arguments (`<shell> <script>`).
fn posix_script_args(script_path: &str) -> Vec<String> {
    vec![script_path.to_string()]
}
