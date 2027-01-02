//! Bounded non-interactive macOS/Linux login-shell environment hydration (`3 s` timeout).
//! Captures allowlisted variables (`PATH`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`,
//! `SSH_AUTH_SOCK`) via sentinel-framed `env -0` (with non-POSIX shell support and graceful fallback)
//! into a lock-free process snapshot so host startup never mutates global `environ` concurrently
//! and never blocks main-window first paint.

use std::{
    collections::HashSet,
    env,
    ffi::{OsStr, OsString},
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
    time::Duration,
};

use arc_swap::ArcSwap;

/// Bounded timeout in milliseconds for macOS/Linux graphical cold-launch login-shell env capture.
pub const LOGIN_SHELL_ENV_TIMEOUT_MS: u64 = 3_000;

/// Bounded timeout duration (`3 s`) for login-shell environment hydration.
pub const LOGIN_SHELL_ENV_TIMEOUT: Duration = Duration::from_millis(LOGIN_SHELL_ENV_TIMEOUT_MS);

/// Maximum stdout bytes captured from a login-shell env probe (`256 KiB`).
pub const MAX_LOGIN_SHELL_ENV_OUTPUT_BYTES: u64 = 256 * 1024;

/// Maximum byte length accepted for a hydrated `PATH` value (`32 KiB`).
const MAX_LOGIN_SHELL_PATH_BYTES: usize = 32 * 1024;

/// Maximum byte length accepted for any single non-`PATH` allowlisted variable (`4 KiB`).
const MAX_LOGIN_SHELL_VAR_BYTES: usize = 4 * 1024;

/// Allowlisted environment variables captured from the user's login shell on macOS/Linux GUI launch.
pub const LOGIN_SHELL_ENV_ALLOWLIST: &[&str] = &[
    "PATH",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
    "SSH_AUTH_SOCK",
];

/// Default opening sentinel framing NUL-delimited `env -0` payload in login-shell stdout.
pub const DEFAULT_LOGIN_ENV_START_SENTINEL: &str = "__PAMU_LOGIN_ENV_START__";

/// Default closing sentinel framing NUL-delimited `env -0` payload in login-shell stdout.
pub const DEFAULT_LOGIN_ENV_END_SENTINEL: &str = "__PAMU_LOGIN_ENV_END__";

/// Allowlisted subset of environment variables captured from a user's login shell.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LoginShellEnvSnapshot {
    pub path: Option<String>,
    pub ssl_cert_file: Option<String>,
    pub ssl_cert_dir: Option<String>,
    pub node_extra_ca_certs: Option<String>,
    pub ssh_auth_sock: Option<String>,
}

impl LoginShellEnvSnapshot {
    /// Returns whether zero allowlisted environment variables were captured.
    pub fn is_empty(&self) -> bool {
        self.path.is_none()
            && self.ssl_cert_file.is_none()
            && self.ssl_cert_dir.is_none()
            && self.node_extra_ca_certs.is_none()
            && self.ssh_auth_sock.is_none()
    }

    /// Returns whether TLS certificate fields (`SSL_CERT_FILE`, `SSL_CERT_DIR`,
    /// `NODE_EXTRA_CA_CERTS`) differ from `other`.
    pub(crate) fn tls_certs_differ(&self, other: &Self) -> bool {
        self.ssl_cert_file != other.ssl_cert_file
            || self.ssl_cert_dir != other.ssl_cert_dir
            || self.node_extra_ca_certs != other.node_extra_ca_certs
    }
}

/// Login shell syntax classification governing invocation flags and sentinel-framed command format.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LoginShellFlavor {
    Zsh,
    Bash,
    PosixSh,
    Fish,
    Nushell,
    FallbackPosix,
}

/// Concrete shell binary and argument vector constructed for login-shell environment capture.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LoginShellInvocation {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub flavor: LoginShellFlavor,
}

static LOGIN_SHELL_ENV: OnceLock<ArcSwap<LoginShellEnvSnapshot>> = OnceLock::new();

/// Returns the lock-free `ArcSwap` slot storing the hydrated login-shell environment snapshot.
fn snapshot_slot() -> &'static ArcSwap<LoginShellEnvSnapshot> {
    LOGIN_SHELL_ENV.get_or_init(|| ArcSwap::from_pointee(LoginShellEnvSnapshot::default()))
}

/// Returns the currently hydrated login-shell environment snapshot (empty until hydration finishes).
pub fn current_login_shell_env() -> LoginShellEnvSnapshot {
    (**snapshot_slot().load()).clone()
}

/// Replaces the process-wide login-shell environment snapshot atomically without touching `environ`,
/// refreshing the shared HTTP client pool only when TLS certificate fields changed and the pool
/// has already been initialized.
pub fn install_login_shell_env(snapshot: LoginShellEnvSnapshot) {
    let next = Arc::new(snapshot);
    let prev = snapshot_slot().swap(Arc::clone(&next));
    if prev.tls_certs_differ(&next) {
        crate::http::refresh_after_login_shell_hydration();
    }
}

/// Classifies a shell executable path into its supported login invocation syntax family.
pub fn classify_login_shell(shell_path: &Path) -> LoginShellFlavor {
    let raw_name = shell_path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let base = raw_name.strip_suffix(".exe").unwrap_or(&raw_name);
    match base {
        "zsh" => LoginShellFlavor::Zsh,
        "bash" => LoginShellFlavor::Bash,
        "sh" | "dash" | "ash" | "ksh" | "mksh" | "yash" => LoginShellFlavor::PosixSh,
        "fish" => LoginShellFlavor::Fish,
        "nu" | "nushell" => LoginShellFlavor::Nushell,
        _ => LoginShellFlavor::FallbackPosix,
    }
}

/// Formats the POSIX login-shell command emitting sentinel-framed `env -0` with a macOS 12 / BusyBox fallback.
fn format_posix_env_script(start_sentinel: &str, end_sentinel: &str) -> String {
    format!(
        "printf '%s' '{start_sentinel}'; \
         /usr/bin/env -0 2>/dev/null || env -0 2>/dev/null || \
         printf 'PATH=%s\\0SSL_CERT_FILE=%s\\0SSL_CERT_DIR=%s\\0NODE_EXTRA_CA_CERTS=%s\\0SSH_AUTH_SOCK=%s\\0' \
         \"${{PATH:-}}\" \"${{SSL_CERT_FILE:-}}\" \"${{SSL_CERT_DIR:-}}\" \"${{NODE_EXTRA_CA_CERTS:-}}\" \"${{SSH_AUTH_SOCK:-}}\"; \
         printf '%s' '{end_sentinel}'"
    )
}

/// Formats the Fish login-shell command emitting sentinel-framed `env -0` with a colon-joined `PATH` fallback.
fn format_fish_env_script(start_sentinel: &str, end_sentinel: &str) -> String {
    format!(
        "printf '%s' '{start_sentinel}'; \
         command env -0 2>/dev/null; or \
         printf 'PATH=%s\\0SSL_CERT_FILE=%s\\0SSL_CERT_DIR=%s\\0NODE_EXTRA_CA_CERTS=%s\\0SSH_AUTH_SOCK=%s\\0' \
         (string join : -- $PATH) \"$SSL_CERT_FILE\" \"$SSL_CERT_DIR\" \"$NODE_EXTRA_CA_CERTS\" \"$SSH_AUTH_SOCK\"; \
         printf '%s' '{end_sentinel}'"
    )
}

/// Formats the Nushell login-shell command emitting sentinel-framed external `^env -0` with an inline fallback.
fn format_nushell_env_script(start_sentinel: &str, end_sentinel: &str) -> String {
    format!(
        "print --no-newline '{start_sentinel}'; \
         try {{ ^env -0 }} catch {{ \
         print --no-newline $\"PATH=($env.PATH? | default [] | str join ':')\\u{{0}}\
         SSL_CERT_FILE=($env.SSL_CERT_FILE? | default '')\\u{{0}}\
         SSL_CERT_DIR=($env.SSL_CERT_DIR? | default '')\\u{{0}}\
         NODE_EXTRA_CA_CERTS=($env.NODE_EXTRA_CA_CERTS? | default '')\\u{{0}}\
         SSH_AUTH_SOCK=($env.SSH_AUTH_SOCK? | default '')\\u{{0}}\" }}; \
         print --no-newline '{end_sentinel}'"
    )
}

/// Builds a non-interactive login-shell invocation for `shell_override` or falls back to a POSIX shell
/// in `fallback_shells` when `shell_override` is missing or an unsupported exotic shell (e.g. `csh`/`elvish`).
pub fn build_login_shell_invocation(
    shell_override: Option<&Path>,
    fallback_shells: &[&Path],
    start_sentinel: &str,
    end_sentinel: &str,
) -> Option<LoginShellInvocation> {
    let candidate = shell_override.filter(|path| !path.as_os_str().is_empty());
    let (program, flavor) = match candidate {
        Some(shell) => {
            let detected = classify_login_shell(shell);
            if detected == LoginShellFlavor::FallbackPosix {
                let fallback = (*fallback_shells.first()?).to_path_buf();
                let fb_flavor = match classify_login_shell(&fallback) {
                    LoginShellFlavor::Zsh => LoginShellFlavor::Zsh,
                    LoginShellFlavor::Bash => LoginShellFlavor::Bash,
                    _ => LoginShellFlavor::PosixSh,
                };
                (fallback, fb_flavor)
            } else {
                (shell.to_path_buf(), detected)
            }
        }
        None => {
            let fallback = (*fallback_shells.first()?).to_path_buf();
            let fb_flavor = match classify_login_shell(&fallback) {
                LoginShellFlavor::Zsh => LoginShellFlavor::Zsh,
                LoginShellFlavor::Bash => LoginShellFlavor::Bash,
                _ => LoginShellFlavor::PosixSh,
            };
            (fallback, fb_flavor)
        }
    };

    let args = match flavor {
        LoginShellFlavor::Zsh | LoginShellFlavor::Bash => vec![
            "-l".to_string(),
            "-i".to_string(),
            "-c".to_string(),
            format_posix_env_script(start_sentinel, end_sentinel),
        ],
        LoginShellFlavor::PosixSh | LoginShellFlavor::FallbackPosix => vec![
            "-l".to_string(),
            "-c".to_string(),
            format_posix_env_script(start_sentinel, end_sentinel),
        ],
        LoginShellFlavor::Fish => vec![
            "-l".to_string(),
            "-c".to_string(),
            format_fish_env_script(start_sentinel, end_sentinel),
        ],
        LoginShellFlavor::Nushell => vec![
            "-l".to_string(),
            "-c".to_string(),
            format_nushell_env_script(start_sentinel, end_sentinel),
        ],
    };

    Some(LoginShellInvocation {
        program,
        args,
        flavor,
    })
}

/// Finds the starting byte offset of `needle` inside `haystack`.
fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|win| win == needle)
}

/// Validates one allowlisted environment variable value against emptiness, control chars, and byte cap.
fn validate_allowlisted_value(raw: &[u8], max_bytes: usize) -> Option<&str> {
    if raw.is_empty() || raw.len() > max_bytes {
        return None;
    }
    let text = std::str::from_utf8(raw).ok()?;
    if text.contains(['\0', '\r', '\n']) {
        return None;
    }
    Some(text)
}

/// Parses sentinel-delimited `env -0` stdout bytes into a `LoginShellEnvSnapshot`, discarding any
/// MOTD banners, ANSI escape sequences, or shell warnings printed before or after the sentinels,
/// and retaining strictly the 5 allowlisted variables (`PATH`, `SSL_CERT_FILE`, `SSL_CERT_DIR`,
/// `NODE_EXTRA_CA_CERTS`, `SSH_AUTH_SOCK`).
pub fn parse_sentinel_env_zero(
    raw: &[u8],
    start_sentinel: &[u8],
    end_sentinel: &[u8],
) -> Option<LoginShellEnvSnapshot> {
    let start_idx = find_subslice(raw, start_sentinel)?;
    let after_start = &raw[start_idx + start_sentinel.len()..];
    let end_idx = find_subslice(after_start, end_sentinel)?;
    let payload = &after_start[..end_idx];

    let mut snapshot = LoginShellEnvSnapshot::default();
    for entry in payload.split(|&byte| byte == 0) {
        if entry.is_empty() {
            continue;
        }
        let Some(eq_pos) = entry.iter().position(|&byte| byte == b'=') else {
            continue;
        };
        let Ok(key) = std::str::from_utf8(&entry[..eq_pos]) else {
            continue;
        };
        let value_bytes = &entry[eq_pos + 1..];
        match key {
            "PATH" => {
                if let Some(val) =
                    validate_allowlisted_value(value_bytes, MAX_LOGIN_SHELL_PATH_BYTES)
                {
                    snapshot.path = Some(val.to_string());
                }
            }
            "SSL_CERT_FILE" => {
                if let Some(val) =
                    validate_allowlisted_value(value_bytes, MAX_LOGIN_SHELL_VAR_BYTES)
                {
                    snapshot.ssl_cert_file = Some(val.to_string());
                }
            }
            "SSL_CERT_DIR" => {
                if let Some(val) =
                    validate_allowlisted_value(value_bytes, MAX_LOGIN_SHELL_VAR_BYTES)
                {
                    snapshot.ssl_cert_dir = Some(val.to_string());
                }
            }
            "NODE_EXTRA_CA_CERTS" => {
                if let Some(val) =
                    validate_allowlisted_value(value_bytes, MAX_LOGIN_SHELL_VAR_BYTES)
                {
                    snapshot.node_extra_ca_certs = Some(val.to_string());
                }
            }
            "SSH_AUTH_SOCK" => {
                if let Some(val) =
                    validate_allowlisted_value(value_bytes, MAX_LOGIN_SHELL_VAR_BYTES)
                {
                    snapshot.ssh_auth_sock = Some(val.to_string());
                }
            }
            _ => {}
        }
    }
    Some(snapshot)
}

/// Returns whether `dir` is one of the minimal Unix system fallback directories emitted by GUI launchers.
fn is_bare_unix_system_dir(dir: &Path) -> bool {
    matches!(
        dir.to_str(),
        Some("/usr/bin" | "/bin" | "/usr/sbin" | "/sbin")
    )
}

/// Merges `process_path` and a hydrated `login_path` into a deduplicated `PATH` value that preserves
/// explicit terminal-launch custom prefixes ahead of login-shell entries while letting login-shell
/// tool directories precede minimal GUI system defaults (`/usr/bin`, `/bin`, `/usr/sbin`, `/sbin`).
pub fn merge_path_entries(
    process_path: Option<&OsStr>,
    login_path: Option<&str>,
) -> Option<OsString> {
    let Some(login_raw) = login_path.filter(|value| !value.is_empty()) else {
        return process_path.map(OsString::from);
    };
    let login_dirs: Vec<PathBuf> = env::split_paths(login_raw)
        .filter(|dir| !dir.as_os_str().is_empty())
        .collect();
    if login_dirs.is_empty() {
        return process_path.map(OsString::from);
    }
    let process_dirs: Vec<PathBuf> = process_path
        .map(env::split_paths)
        .into_iter()
        .flatten()
        .filter(|dir| !dir.as_os_str().is_empty())
        .collect();

    let login_set: HashSet<&PathBuf> = login_dirs.iter().collect();
    let mut merged = Vec::with_capacity(login_dirs.len() + process_dirs.len());
    let mut seen = HashSet::with_capacity(login_dirs.len() + process_dirs.len());

    for dir in &process_dirs {
        if !login_set.contains(dir) && !is_bare_unix_system_dir(dir) && seen.insert(dir.clone()) {
            merged.push(dir.clone());
        }
    }
    for dir in &login_dirs {
        if seen.insert(dir.clone()) {
            merged.push(dir.clone());
        }
    }
    for dir in &process_dirs {
        if seen.insert(dir.clone()) {
            merged.push(dir.clone());
        }
    }
    env::join_paths(&merged).ok()
}

/// Returns the effective host `PATH` combining process `PATH` with any hydrated login-shell `PATH`.
pub fn effective_path_env() -> Option<OsString> {
    let process_path = env::var_os("PATH");
    let snapshot = snapshot_slot().load();
    merge_path_entries(process_path.as_deref(), snapshot.path.as_deref())
}

/// Computes child-process environment overrides from the hydrated login-shell snapshot without
/// overwriting non-empty process variables already present (except merged `PATH`).
pub fn child_env_overrides() -> Vec<(&'static str, OsString)> {
    let snapshot = snapshot_slot().load();
    if snapshot.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(LOGIN_SHELL_ENV_ALLOWLIST.len());
    if let Some(login_path) = snapshot.path.as_deref()
        && let Some(merged) = merge_path_entries(env::var_os("PATH").as_deref(), Some(login_path))
    {
        out.push(("PATH", merged));
    }
    let optional_vars = [
        ("SSL_CERT_FILE", snapshot.ssl_cert_file.as_deref()),
        ("SSL_CERT_DIR", snapshot.ssl_cert_dir.as_deref()),
        (
            "NODE_EXTRA_CA_CERTS",
            snapshot.node_extra_ca_certs.as_deref(),
        ),
        ("SSH_AUTH_SOCK", snapshot.ssh_auth_sock.as_deref()),
    ];
    for (key, value) in optional_vars {
        let already_set = env::var_os(key).is_some_and(|existing| !existing.is_empty());
        if !already_set && let Some(val) = value {
            out.push((key, OsString::from(val)));
        }
    }
    out
}

/// Executes `command` with `/dev/null` stdin, bounded output (`256 KiB`), and `budget` timeout,
/// returning `None` cleanly on spawn error, timeout (after reaping the process tree), or malformed output.
pub async fn capture_login_shell_env_from_command(
    command: tokio::process::Command,
    start_sentinel: &str,
    end_sentinel: &str,
    budget: Duration,
) -> Option<LoginShellEnvSnapshot> {
    let (stdout, _, _) = crate::process::read_bounded_output_within(
        command,
        "login-shell-env",
        budget,
        MAX_LOGIN_SHELL_ENV_OUTPUT_BYTES,
        false,
    )
    .await
    .ok()?;
    parse_sentinel_env_zero(&stdout, start_sentinel.as_bytes(), end_sentinel.as_bytes())
}

/// Hydrates the process-wide login-shell environment snapshot on macOS and Linux within `3 s`
/// without blocking caller UI setup or mutating global `environ`. No-op on Windows.
#[cfg(unix)]
pub async fn hydrate_login_shell_env() -> Option<LoginShellEnvSnapshot> {
    let env_shell = env::var_os("SHELL")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute() && crate::process::native_entry(path).is_some());
    let default_fallbacks = [
        Path::new("/bin/zsh"),
        Path::new("/bin/bash"),
        Path::new("/bin/sh"),
    ];
    let existing_fallbacks: Vec<&Path> = default_fallbacks
        .into_iter()
        .filter(|path| crate::process::native_entry(path).is_some())
        .collect();
    let invocation = build_login_shell_invocation(
        env_shell.as_deref(),
        &existing_fallbacks,
        DEFAULT_LOGIN_ENV_START_SENTINEL,
        DEFAULT_LOGIN_ENV_END_SENTINEL,
    )?;

    let command = build_clean_probe_command(&invocation);
    let snapshot = capture_login_shell_env_from_command(
        command,
        DEFAULT_LOGIN_ENV_START_SENTINEL,
        DEFAULT_LOGIN_ENV_END_SENTINEL,
        LOGIN_SHELL_ENV_TIMEOUT,
    )
    .await?;
    if !snapshot.is_empty() {
        let to_install = snapshot.clone();
        let _ = tokio::task::spawn_blocking(move || install_login_shell_env(to_install)).await;
    }
    Some(snapshot)
}

/// No-op on Windows where GUI processes already inherit the full user/system environment.
#[cfg(not(unix))]
pub async fn hydrate_login_shell_env() -> Option<LoginShellEnvSnapshot> {
    None
}

/// Builds a clean `tokio::process::Command` for login-shell probing without recursively injecting
/// Pamu's own outbound proxy or custom CA child environment overrides.
#[cfg(unix)]
#[expect(
    clippy::disallowed_methods,
    reason = "login-shell probe intentionally avoids recursively injecting Pamu child env overrides"
)]
fn build_clean_probe_command(invocation: &LoginShellInvocation) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(&invocation.program);
    cmd.args(&invocation.args);
    cmd.kill_on_drop(true);
    cmd
}
