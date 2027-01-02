//! Bounded, cached `ssh -G` host alias resolution for SSH Git remote URLs.
//! Evaluates local OpenSSH client configuration without opening network sockets,
//! enforcing a 1-second hard timeout (`SSH_CONFIG_RESOLVE_TIMEOUT_MS`) and a 64-entry LRU cache.

use std::{
    io::Read,
    num::NonZeroUsize,
    path::Path,
    process::Stdio,
    sync::{Mutex as StdMutex, OnceLock},
    time::{Duration, Instant},
};

use lru::LruCache;
use pamu_platform::process::{find_executable_in_path, std_command};

/// Hard timeout (1 second) for local `ssh -G` host alias configuration resolution.
pub const SSH_CONFIG_RESOLVE_TIMEOUT_MS: u64 = 1_000;

/// Maximum number of resolved SSH host alias lookups retained in the in-memory LRU cache.
pub const SSH_HOST_ALIAS_CACHE_MAX_ENTRIES: usize = 64;

/// Maximum stdout bytes read from `ssh -G` (64 KiB is well above typical OpenSSH config output).
const SSH_G_MAX_STDOUT_BYTES: u64 = 64 * 1024;

/// Poll interval while waiting for local `ssh -G` completion within the 1-second deadline.
const SSH_WAIT_POLL_INTERVAL: Duration = Duration::from_millis(10);

/// Bounded in-memory LRU cache mapping lowercase SSH host aliases to resolved hostnames.
#[derive(Debug)]
pub(crate) struct SshHostAliasCache {
    entries: LruCache<String, Option<String>>,
}

impl SshHostAliasCache {
    /// Creates a bounded SSH host alias cache holding at most `max_entries` entries.
    pub(crate) fn new(max_entries: usize) -> Self {
        let cap = NonZeroUsize::new(max_entries.max(1)).expect("cache capacity must be non-zero");
        Self {
            entries: LruCache::new(cap),
        }
    }

    /// Returns a cached resolution if present, refreshing LRU recency.
    pub(crate) fn get(&mut self, alias: &str) -> Option<Option<String>> {
        let key = alias.trim().to_ascii_lowercase();
        self.entries.get(&key).cloned()
    }

    /// Inserts or updates a resolution for `alias`, evicting the least-recently-used entry past cap.
    pub(crate) fn put(&mut self, alias: &str, resolved: Option<String>) {
        let key = alias.trim().to_ascii_lowercase();
        self.entries.put(key, resolved);
    }
}

/// Process-wide bounded cache shared across SSH remote URL normalizations.
fn global_ssh_alias_cache() -> &'static StdMutex<SshHostAliasCache> {
    static CACHE: OnceLock<StdMutex<SshHostAliasCache>> = OnceLock::new();
    CACHE.get_or_init(|| StdMutex::new(SshHostAliasCache::new(SSH_HOST_ALIAS_CACHE_MAX_ENTRIES)))
}

/// Validates an SSH host alias before passing it to `ssh -G -- <alias>`.
pub(crate) fn is_safe_ssh_host_alias(alias: &str) -> bool {
    !alias.is_empty()
        && !alias.starts_with('-')
        && !alias
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
}

/// Extracts the normalized lowercase `hostname` value from `ssh -G` output.
pub(crate) fn parse_ssh_g_hostname(stdout: &str) -> Option<String> {
    for line in stdout.lines() {
        let mut parts = line.split_whitespace();
        let Some(key) = parts.next() else {
            continue;
        };
        if !key.eq_ignore_ascii_case("hostname") {
            continue;
        }
        let Some(value) = parts.next() else {
            continue;
        };
        let normalized = value.trim().to_ascii_lowercase();
        if !normalized.is_empty() && !normalized.chars().any(char::is_control) {
            return Some(normalized);
        }
    }
    None
}

/// Folds GitHub's port-443 SSH endpoint (`ssh.github.com`) back to canonical `github.com`.
pub(crate) fn fold_canonical_ssh_hostname(host: &str) -> String {
    let lower = host.trim().to_ascii_lowercase();
    if lower == "ssh.github.com" {
        "github.com".to_string()
    } else {
        lower
    }
}

/// Runs a local command with bounded stdout capture and a strict wall-clock timeout,
/// returning the parsed `hostname` on zero exit or `None` on error/timeout.
pub(crate) fn run_ssh_g_probe(binary: &Path, args: &[&str], timeout: Duration) -> Option<String> {
    let mut cmd = std_command(binary);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = cmd.spawn().ok()?;
    let mut stdout_pipe = child.stdout.take()?;

    let reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout_pipe
            .by_ref()
            .take(SSH_G_MAX_STDOUT_BYTES)
            .read_to_end(&mut buf);
        buf
    });

    let deadline = Instant::now() + timeout;
    let exited_ok = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Ok(None) => {
                let now = Instant::now();
                if now >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break false;
                }
                let remaining = deadline.saturating_duration_since(now);
                std::thread::sleep(remaining.min(SSH_WAIT_POLL_INTERVAL));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break false;
            }
        }
    };

    if !exited_ok {
        return None;
    }
    let bytes = reader.join().ok()?;
    let stdout = String::from_utf8_lossy(&bytes);
    parse_ssh_g_hostname(&stdout)
}

/// Resolves an SSH host alias via cached `ssh -G -- <alias>` with a 1-second timeout.
/// Releases the cache mutex while spawning `ssh` so concurrent lookups never serialize on I/O.
pub(super) fn resolve_ssh_host_alias_cached(alias: &str) -> Option<String> {
    let lower = alias.trim().to_ascii_lowercase();
    if !is_safe_ssh_host_alias(&lower) {
        return None;
    }
    if let Some(cached) = global_ssh_alias_cache()
        .lock()
        .expect("lock poisoned")
        .get(&lower)
    {
        return cached;
    }

    let resolved = probe_system_ssh_alias(&lower);
    global_ssh_alias_cache()
        .lock()
        .expect("lock poisoned")
        .put(&lower, resolved.clone());
    resolved
}

/// Invokes the host `ssh` binary (`ssh -G -- <alias>`) within `SSH_CONFIG_RESOLVE_TIMEOUT_MS`.
fn probe_system_ssh_alias(alias: &str) -> Option<String> {
    let binary_name = if cfg!(windows) { "ssh.exe" } else { "ssh" };
    let ssh_binary = find_executable_in_path(binary_name)?;
    let raw_hostname = run_ssh_g_probe(
        &ssh_binary,
        &["-G", "--", alias],
        Duration::from_millis(SSH_CONFIG_RESOLVE_TIMEOUT_MS),
    )?;
    let folded = fold_canonical_ssh_hostname(&raw_hostname);
    (folded != alias).then_some(folded)
}
