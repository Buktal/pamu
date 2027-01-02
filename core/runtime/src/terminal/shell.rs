//! Default terminal shell 3-tier resolution, validation, and clean PTY environment construction.
//! Precedence: `PAMU_TERMINAL_SHELL` env > desktop settings `terminalShell` > platform auto-detection
//! (Windows: `pwsh` -> `powershell.exe` -> `cmd.exe`; Unix: `$SHELL` -> `/bin/zsh` -> `/bin/bash`).

use std::env;

pub use pamu_platform::process::strip_outer_quotes;
use pamu_platform::process::{find_bare_executable_in_abs_path_with, native_entry};

use super::model::{
    MAX_TERMINAL_SHELL_CHARS, TERMINAL_SHELL_ENV_VAR, TerminalShellInfo, TerminalShellSource,
};

/// Returns whether a stored `terminalShell` setting value satisfies all persistence invariants:
/// trimmed non-empty, <= 1,024 chars, and containing no NUL, CR, or LF characters.
pub fn is_valid_terminal_shell(value: &str) -> bool {
    !value.is_empty()
        && value == value.trim()
        && value.chars().count() <= MAX_TERMINAL_SHELL_CHARS
        && !value.contains(['\0', '\r', '\n'])
}

/// Normalizes an optional user-supplied terminal shell string (trimming outer whitespace and one
/// matching pair of outer quotes) while strictly rejecting NUL/CR/LF or strings exceeding 1,024 chars.
/// Empty or whitespace-only input normalizes to `Ok(None)` (meaning restore platform auto-detection).
pub fn normalize_terminal_shell_input(raw: Option<&str>) -> Result<Option<String>, &'static str> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    if raw.contains(['\0', '\r', '\n']) {
        return Err("终端 Shell 路径不能包含空字符或换行符");
    }
    let unquoted = strip_outer_quotes(raw);
    if unquoted.is_empty() {
        return Ok(None);
    }
    if unquoted.chars().count() > MAX_TERMINAL_SHELL_CHARS {
        return Err("终端 Shell 路径长度不能超过 1024 个字符");
    }
    Ok(Some(unquoted.to_string()))
}

/// Resolves `candidate` to a verified absolute native executable satisfying `accept` without
/// probing bare relative names against the host cwd (or `.cmd`/`.bat` shims on Windows).
pub(super) fn resolve_executable_path_with(
    candidate: &str,
    accept: impl Fn(&std::path::Path) -> bool,
) -> Option<std::path::PathBuf> {
    let filter = |entry: &std::path::Path| native_entry(entry).filter(|p| accept(p));
    let path = std::path::Path::new(candidate);
    if path.is_absolute() {
        filter(path)
    } else {
        find_bare_executable_in_abs_path_with(candidate, filter)
    }
}

/// Resolves `candidate` to a verified absolute native executable without probing bare relative
/// names against the host process's current working directory (or `.cmd`/`.bat` shims on Windows).
pub(super) fn resolve_executable_path(candidate: &str) -> Option<std::path::PathBuf> {
    resolve_executable_path_with(candidate, |_| true)
}

/// Returns whether `candidate` points to an existing absolute file or resolves on `PATH`
/// without probing bare relative names against the host process's current working directory.
pub(super) fn executable_exists(candidate: &str) -> bool {
    resolve_executable_path(candidate).is_some()
}

/// Resolves the effective terminal shell using the live process environment, optional `settings.json`
/// `terminalShell` value, and platform auto-detection.
pub fn resolve_terminal_shell(configured_shell: Option<&str>) -> TerminalShellInfo {
    resolve_terminal_shell_with(
        configured_shell,
        |key| env::var(key).ok(),
        executable_exists,
        cfg!(windows),
    )
}

/// Deterministic shell resolution core used by both production resolution and cross-platform unit tests.
pub fn resolve_terminal_shell_with<FEnv, FExists>(
    configured_shell: Option<&str>,
    get_env: FEnv,
    executable_exists: FExists,
    is_windows: bool,
) -> TerminalShellInfo
where
    FEnv: Fn(&str) -> Option<String>,
    FExists: Fn(&str) -> bool,
{
    let env_override = get_env(TERMINAL_SHELL_ENV_VAR)
        .as_deref()
        .and_then(|raw| normalize_terminal_shell_input(Some(raw)).ok().flatten());
    let configured =
        configured_shell.and_then(|raw| normalize_terminal_shell_input(Some(raw)).ok().flatten());
    let auto_detected = auto_detect_shell(&get_env, &executable_exists, is_windows);

    let (effective_shell, source) = if let Some(override_shell) = &env_override {
        (override_shell.clone(), TerminalShellSource::EnvOverride)
    } else if let Some(setting_shell) = &configured {
        (setting_shell.clone(), TerminalShellSource::Settings)
    } else {
        (auto_detected.clone(), TerminalShellSource::AutoDetected)
    };

    TerminalShellInfo {
        effective_shell,
        source,
        env_override,
        configured_shell: configured,
        auto_detected_shell: auto_detected,
    }
}

/// Resolves the platform default shell following ADR 0008 precedence.
fn auto_detect_shell<FEnv, FExists>(
    get_env: &FEnv,
    executable_exists: &FExists,
    is_windows: bool,
) -> String
where
    FEnv: Fn(&str) -> Option<String>,
    FExists: Fn(&str) -> bool,
{
    if is_windows {
        for candidate in ["pwsh", "powershell.exe", "cmd.exe"] {
            if executable_exists(candidate) {
                return candidate.to_string();
            }
        }
        return "cmd.exe".to_string();
    }

    if let Some(env_shell) = get_env("SHELL")
        .as_deref()
        .and_then(|raw| normalize_terminal_shell_input(Some(raw)).ok().flatten())
        && executable_exists(&env_shell)
    {
        return env_shell;
    }
    for candidate in ["/bin/zsh", "/bin/bash", "/bin/sh"] {
        if executable_exists(candidate) {
            return candidate.to_string();
        }
    }
    "/bin/sh".to_string()
}

/// Applies clean interactive terminal environment defaults and the global outbound proxy policy
/// to a `portable-pty` command while preserving the user's inherited `PATH`.
pub(crate) fn apply_clean_terminal_env(cmd: &mut portable_pty::CommandBuilder) {
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");

    for (key, value) in pamu_platform::login_shell_env::child_env_overrides() {
        cmd.env(key, value);
    }

    for (key, value) in pamu_platform::http::current_outbound_proxy_child_env_overrides() {
        match value {
            Some(val) => cmd.env(key, val),
            None => cmd.env_remove(key),
        }
    }

    #[cfg(unix)]
    {
        let lang_missing = env::var("LANG")
            .map(|value| value.trim().is_empty())
            .unwrap_or(true);
        if lang_missing {
            cmd.env("LANG", "en_US.UTF-8");
        }
    }
    #[cfg(target_os = "macos")]
    {
        let lc_ctype_missing = env::var("LC_CTYPE")
            .map(|value| value.trim().is_empty())
            .unwrap_or(true);
        if lc_ctype_missing {
            cmd.env("LC_CTYPE", "UTF-8");
        }
    }
}
