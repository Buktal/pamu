//! Bounded, cached async `ssh -G` host alias resolution for SSH Git remote URLs.
//! Evaluates local OpenSSH client configuration without opening network sockets,
//! enforcing a 1-second hard timeout (`SSH_CONFIG_RESOLVE_TIMEOUT_MS`) under `ManagedChild`
//! process-tree supervision and a 64-entry LRU cache that never caches transient failures.

use std::{
    future::Future,
    num::NonZeroUsize,
    path::Path,
    sync::{Mutex as StdMutex, OnceLock},
    time::Duration,
};

use lru::LruCache;
use pamu_platform::process::{find_executable_in_path, probe_command, read_bounded_output_within};

/// Hard timeout (1 second) for local `ssh -G` host alias configuration resolution.
pub const SSH_CONFIG_RESOLVE_TIMEOUT_MS: u64 = 1_000;

/// Maximum number of resolved SSH host alias lookups retained in the in-memory LRU cache.
pub const SSH_HOST_ALIAS_CACHE_MAX_ENTRIES: usize = 64;

/// Maximum stdout bytes read from `ssh -G` (64 KiB is well above typical OpenSSH config output).
const SSH_G_MAX_STDOUT_BYTES: u64 = 64 * 1024;

/// Distinguishes definitive `ssh -G` outcomes from transient spawn, exit, or timeout failures
/// so transient errors never poison the process-wide alias cache.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum SshAliasProbeOutcome {
    /// `ssh -G` exited cleanly and resolved the alias to a canonical hostname.
    Resolved(String),
    /// `ssh -G` exited cleanly without aliasing the host.
    Unaliased,
    /// Spawn failure, non-zero exit, or wall-clock timeout: transient and must not be cached.
    TransientFailure,
}

/// Bounded in-memory LRU cache mapping lowercase SSH host aliases to definitive resolutions.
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

/// Runs a local command asynchronously under `ManagedChild` process-tree ownership with bounded
/// stdout capture and a strict wall-clock timeout, distinguishing definitive output from failures.
pub(crate) async fn run_ssh_g_probe(
    binary: &Path,
    args: &[&str],
    timeout: Duration,
) -> SshAliasProbeOutcome {
    let mut cmd = probe_command(binary);
    cmd.args(args);
    let Ok((stdout_bytes, _stderr_bytes, status)) =
        read_bounded_output_within(cmd, "ssh", timeout, SSH_G_MAX_STDOUT_BYTES, false).await
    else {
        return SshAliasProbeOutcome::TransientFailure;
    };
    if !status.success() {
        return SshAliasProbeOutcome::TransientFailure;
    }
    let stdout = String::from_utf8_lossy(&stdout_bytes);
    match parse_ssh_g_hostname(&stdout) {
        Some(hostname) => SshAliasProbeOutcome::Resolved(hostname),
        None => SshAliasProbeOutcome::Unaliased,
    }
}

/// Returns an already-cached resolved hostname for `alias` purely from memory (zero subprocess I/O).
pub(crate) fn lookup_cached_ssh_alias_hostname(alias: &str) -> Option<String> {
    let lower = alias.trim().to_ascii_lowercase();
    if !is_safe_ssh_host_alias(&lower) {
        return None;
    }
    global_ssh_alias_cache()
        .lock()
        .expect("lock poisoned")
        .get(&lower)
        .flatten()
}

/// Resolves an SSH host alias against `cache`, invoking `probe` outside the cache mutex on miss
/// and caching only definitive `Resolved` / `Unaliased` results (never `TransientFailure`).
pub(crate) async fn resolve_ssh_alias_with_probe<F, Fut>(
    cache: &StdMutex<SshHostAliasCache>,
    alias: &str,
    probe: F,
) -> Option<String>
where
    F: FnOnce(String) -> Fut,
    Fut: Future<Output = SshAliasProbeOutcome>,
{
    let lower = alias.trim().to_ascii_lowercase();
    if !is_safe_ssh_host_alias(&lower) {
        return None;
    }
    if let Some(cached) = cache.lock().expect("lock poisoned").get(&lower) {
        return cached;
    }

    match probe(lower.clone()).await {
        SshAliasProbeOutcome::Resolved(resolved) => {
            cache
                .lock()
                .expect("lock poisoned")
                .put(&lower, Some(resolved.clone()));
            Some(resolved)
        }
        SshAliasProbeOutcome::Unaliased => {
            cache.lock().expect("lock poisoned").put(&lower, None);
            None
        }
        SshAliasProbeOutcome::TransientFailure => None,
    }
}

/// Resolves an SSH host alias asynchronously via cached `ssh -G -- <alias>` with a 1-second timeout.
/// Releases the cache mutex while probing so concurrent lookups never serialize on I/O, and leaves
/// transient timeouts/errors uncached so future lookups recover automatically.
pub async fn resolve_ssh_alias_hostname(alias: &str) -> Option<String> {
    resolve_ssh_alias_with_probe(global_ssh_alias_cache(), alias, |host| async move {
        probe_system_ssh_alias(&host).await
    })
    .await
}

/// Invokes the host `ssh` binary (`ssh -G -- <alias>`) within `SSH_CONFIG_RESOLVE_TIMEOUT_MS`.
async fn probe_system_ssh_alias(alias: &str) -> SshAliasProbeOutcome {
    let binary_name = if cfg!(windows) { "ssh.exe" } else { "ssh" };
    let Some(ssh_binary) = find_executable_in_path(binary_name) else {
        return SshAliasProbeOutcome::TransientFailure;
    };
    match run_ssh_g_probe(
        &ssh_binary,
        &["-G", "--", alias],
        Duration::from_millis(SSH_CONFIG_RESOLVE_TIMEOUT_MS),
    )
    .await
    {
        SshAliasProbeOutcome::Resolved(raw_hostname) => {
            let folded = fold_canonical_ssh_hostname(&raw_hostname);
            if folded != alias {
                SshAliasProbeOutcome::Resolved(folded)
            } else {
                SshAliasProbeOutcome::Unaliased
            }
        }
        other => other,
    }
}
