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

/// Returns default interactive launch arguments for `shell` on the given OS family.
/// Only allowlisted POSIX shells on Unix receive `-l` so GUI-launched sessions load login profiles
/// without breaking Windows shells (including Git Bash `cwd`) or non-POSIX/custom executables.
pub(crate) fn interactive_shell_args(shell: &str, is_windows: bool) -> Vec<String> {
    if is_windows {
        return Vec::new();
    }
    let file_name = shell
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(shell)
        .to_ascii_lowercase();
    let stem = file_name.strip_suffix(".exe").unwrap_or(&file_name);
    match stem {
        "sh" | "bash" | "zsh" | "dash" | "ksh" => vec!["-l".to_string()],
        _ => Vec::new(),
    }
}

/// Returns whether a locale environment value already selects a UTF-8 encoding.
fn is_utf8_locale(value: &str) -> bool {
    let lower = value.trim().to_ascii_lowercase();
    lower.contains("utf-8") || lower.contains("utf8")
}

/// Returns whether a locale environment value is unset, blank, or bare `C`/`POSIX`.
fn is_missing_or_posix_c_locale(value: Option<&str>) -> bool {
    match value.map(str::trim) {
        None | Some("") => true,
        Some(v) => v.eq_ignore_ascii_case("c") || v.eq_ignore_ascii_case("posix"),
    }
}

/// Returns whether a locale environment value is explicitly bare `C` or `POSIX`.
fn is_explicit_posix_c_locale(value: Option<&str>) -> bool {
    value
        .map(str::trim)
        .is_some_and(|v| v.eq_ignore_ascii_case("c") || v.eq_ignore_ascii_case("posix"))
}

/// Safely injects UTF-8 locale defaults for Unix PTYs without clobbering existing UTF-8 or custom locales.
pub(crate) fn apply_utf8_terminal_env_with<FEnv>(
    cmd: &mut portable_pty::CommandBuilder,
    get_env: FEnv,
    target_os: &str,
) where
    FEnv: Fn(&str) -> Option<String>,
{
    if target_os == "windows" {
        return;
    }
    let lc_all = get_env("LC_ALL");
    if let Some(value) = lc_all.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
        if is_utf8_locale(value) {
            return;
        }
        if is_explicit_posix_c_locale(Some(value)) {
            cmd.env_remove("LC_ALL");
        } else {
            return;
        }
    }
    let lang = get_env("LANG");
    let lc_ctype = get_env("LC_CTYPE");
    if target_os == "macos" {
        if is_missing_or_posix_c_locale(lang.as_deref()) {
            cmd.env("LANG", "en_US.UTF-8");
        }
        if is_missing_or_posix_c_locale(lc_ctype.as_deref()) {
            cmd.env("LC_CTYPE", "UTF-8");
        }
    } else {
        if is_missing_or_posix_c_locale(lang.as_deref()) {
            cmd.env("LANG", "C.UTF-8");
        }
        if is_explicit_posix_c_locale(lc_ctype.as_deref()) {
            cmd.env("LC_CTYPE", "C.UTF-8");
        }
    }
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

    apply_utf8_terminal_env_with(cmd, |key| env::var(key).ok(), std::env::consts::OS);
}
