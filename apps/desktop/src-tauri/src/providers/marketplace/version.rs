//! Conservative semver version comparison, 6-concurrency bounded local `--version` probing
//! (with Antigravity fingerprint cache reuse, `MISE_OFFLINE=1`, and 15-second default timeout),
//! 10-second remote built-in version checks, 10-minute healthy caching, and short 10-second
//! caching for broken probes so CLI repairs become visible promptly.

use std::{
    ffi::OsStr,
    num::NonZeroUsize,
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};

use lru::LruCache;
use pamu_agent_runtime::{
    current_epoch_ms,
    host_contracts::{
        BuiltinProvider, MARKETPLACE_CACHE_TTL_MS, MARKETPLACE_LOCAL_PROBE_TIMEOUT_MS,
        MARKETPLACE_PROBE_MAX_CONCURRENCY, MARKETPLACE_REMOTE_VERSION_TIMEOUT_MS,
        MarketplaceVersionState,
    },
};
use pamu_platform::{http::get_bounded_bytes, process};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use serde::Deserialize;
use tokio::sync::Semaphore;

/// Path-safe encoding set leaving npm package characters intact while encoding `/`.
const NPM_PACKAGE_ENCODE_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'@')
    .remove(b'-')
    .remove(b'_')
    .remove(b'.');

/// Local `--version` probe result honestly distinguishing semver, unknown-version, and broken binaries.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LocalVersionProbe {
    NotInstalled,
    FoundSemver(String),
    FoundNonSemver(String),
    InstalledButBroken(String),
}

/// Parses a conservative comparable semver token (`semver::Version`); rejects dev/git-describe/dirty
/// suffixes so Pamu never falsely flags a local development build as outdated.
pub fn parse_comparable_semver(raw: &str) -> Option<semver::Version> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    let without_build = trimmed.split('+').next().unwrap_or(trimmed);
    if without_build.is_empty() {
        return None;
    }
    let normalized = match without_build.split_once('-') {
        Some((core, pre)) => {
            if pre.is_empty() || is_non_comparable_dev_suffix(pre) {
                return None;
            }
            format!("{core}-{}", pre.to_ascii_lowercase())
        }
        None => without_build.to_string(),
    };
    semver::Version::parse(&normalized).ok()
}

/// Returns `true` when a prerelease suffix represents a local dev, nightly, dirty, or git-describe build.
fn is_non_comparable_dev_suffix(pre: &str) -> bool {
    let lower = pre.to_ascii_lowercase();
    lower.contains("dev")
        || lower.contains("dirty")
        || lower.contains("nightly")
        || lower.contains("snapshot")
        || lower.contains("canary")
        || lower.split('.').any(|seg| {
            seg.len() >= 8
                && seg.starts_with('g')
                && seg[1..].bytes().all(|b| b.is_ascii_hexdigit())
        })
}

/// Extracts the first semver-like token from arbitrary `--version` command output.
pub fn extract_version_token(output: &str) -> Option<String> {
    for raw_token in output.split_whitespace() {
        let token = raw_token
            .trim_matches(|ch: char| matches!(ch, ',' | ';' | '(' | ')' | '[' | ']' | '"' | '\''));
        if parse_comparable_semver(token).is_some() {
            return Some(token.trim_start_matches(['v', 'V']).to_string());
        }
    }
    None
}

/// Computes the honest `MarketplaceVersionState` from a `LocalVersionProbe` and optional remote `latest`.
pub fn evaluate_version_state(
    probe: &LocalVersionProbe,
    latest_version: Option<&str>,
) -> (MarketplaceVersionState, Option<String>, Option<String>) {
    match probe {
        LocalVersionProbe::NotInstalled => (MarketplaceVersionState::NotInstalled, None, None),
        LocalVersionProbe::InstalledButBroken(reason) => (
            MarketplaceVersionState::InstalledButBroken,
            None,
            Some(reason.clone()),
        ),
        LocalVersionProbe::FoundNonSemver(_) => {
            (MarketplaceVersionState::InstalledUnknownVersion, None, None)
        }
        LocalVersionProbe::FoundSemver(local) => {
            let Some(local_sv) = parse_comparable_semver(local) else {
                return (MarketplaceVersionState::InstalledUnknownVersion, None, None);
            };
            let state = match latest_version.and_then(parse_comparable_semver) {
                Some(latest_sv) if local_sv < latest_sv => MarketplaceVersionState::UpdateAvailable,
                _ => MarketplaceVersionState::UpToDate,
            };
            (state, Some(local.clone()), None)
        }
    }
}

/// Short cache TTL (ms) for `InstalledButBroken` probe outcomes (10 s) so CLI repairs are not
/// masked by the 10-minute healthy cache window.
pub const MARKETPLACE_BROKEN_PROBE_CACHE_TTL_MS: u64 = 10_000;

/// Runs a bounded read-only `--version` probe (15 s default, env-overridable via
/// `PAMU_PROBE_VERSION_TIMEOUT_SECS`) with `MISE_OFFLINE=1` and graceful `.cmd` fallback.
/// For Antigravity, checks the `canonical_path + size + mtime` fingerprint cache first to guarantee
/// zero repeated PyInstaller extraction.
pub async fn probe_local_cli_version(
    executable: &Path,
    builtin: Option<BuiltinProvider>,
    data_dir: Option<&Path>,
    instance_path_env: Option<&OsStr>,
) -> LocalVersionProbe {
    let deadline = process::bounded_timeout_from_env(
        "PAMU_PROBE_VERSION_TIMEOUT_SECS",
        Duration::from_millis(MARKETPLACE_LOCAL_PROBE_TIMEOUT_MS),
        Duration::from_secs(process::MAX_PROBE_TIMEOUT_SECS),
    );
    probe_local_cli_version_within(executable, builtin, data_dir, instance_path_env, deadline).await
}

/// Runs a bounded read-only `--version` probe with an explicit timeout deadline.
pub async fn probe_local_cli_version_within(
    executable: &Path,
    builtin: Option<BuiltinProvider>,
    data_dir: Option<&Path>,
    instance_path_env: Option<&OsStr>,
    deadline: Duration,
) -> LocalVersionProbe {
    if builtin == Some(BuiltinProvider::Antigravity) {
        return match pamu_adapters::antigravity::probe_antigravity_executable_version(
            executable,
            data_dir,
            instance_path_env,
        )
        .await
        {
            Ok(ver) => classify_version_stdout(&ver),
            Err(err) => LocalVersionProbe::InstalledButBroken(err.message),
        };
    }

    let exe_owned = executable.to_path_buf();
    let launch_target = tokio::task::spawn_blocking(move || {
        process::cmd_shim_entry(&exe_owned).unwrap_or(exe_owned)
    })
    .await
    .unwrap_or_else(|_| executable.to_path_buf());

    let mut command = match process::cli_probe_command_with_path(&launch_target, instance_path_env)
    {
        Ok(cmd) => cmd,
        Err(err) => return LocalVersionProbe::InstalledButBroken(err),
    };
    if let Some(path_env) = instance_path_env {
        command.env("PATH", path_env);
    }
    let combined = match process::read_version_combined_within(command, "CLI", deadline).await {
        Ok(output) => output,
        Err(err) => return LocalVersionProbe::InstalledButBroken(err.message),
    };
    classify_version_stdout(&combined)
}

/// Classifies stdout/stderr from a zero-exit `--version` run into semver or non-semver unknown version.
pub fn classify_version_stdout(output: &str) -> LocalVersionProbe {
    if let Some(ver) = extract_version_token(output) {
        LocalVersionProbe::FoundSemver(ver)
    } else {
        LocalVersionProbe::FoundNonSemver(output.trim().chars().take(120).collect())
    }
}

#[derive(Deserialize)]
struct NpmLatestVersion {
    version: Option<String>,
}

/// Maximum cached marketplace probe entries retained in memory.
const MAX_MARKETPLACE_PROBE_CACHE_ENTRIES: usize = 256;

/// Maximum npm registry metadata payload read when resolving latest built-in CLI version (512 KiB).
const MAX_NPM_METADATA_BYTES: usize = 512 * 1024;

/// Queries the official lightweight npm registry metadata for a built-in provider's latest version
/// under a strict 10-second total budget and 512 KiB response ceiling; degrades to `None` on error.
pub async fn fetch_builtin_latest_version(
    client: &reqwest::Client,
    driver: BuiltinProvider,
) -> Option<String> {
    let pkg = driver.npm_package()?;
    let encoded = utf8_percent_encode(pkg, NPM_PACKAGE_ENCODE_SET);
    let url = format!("https://registry.npmjs.org/{encoded}/latest");
    let body = get_bounded_bytes(
        client,
        &url,
        MAX_NPM_METADATA_BYTES,
        Duration::from_millis(MARKETPLACE_REMOTE_VERSION_TIMEOUT_MS),
    )
    .await
    .ok()?;
    let meta: NpmLatestVersion = serde_json::from_slice(&body).ok()?;
    let ver = meta.version?.trim().to_string();
    parse_comparable_semver(&ver).map(|_| ver)
}

/// Cached probe record stored per agent inside the 10-minute marketplace session cache.
#[derive(Clone, Debug)]
pub struct CachedAgentProbe {
    pub probed_at_ms: u64,
    pub binary_path: Option<String>,
    pub local_probe: LocalVersionProbe,
    pub latest_version: Option<String>,
}

/// Thread-safe LRU session cache (10 min healthy / 10 s broken) plus 6-permit global concurrency semaphore.
#[derive(Clone)]
pub struct MarketplaceProbeCoordinator {
    ttl_ms: u64,
    broken_ttl_ms: u64,
    semaphore: Arc<Semaphore>,
    cache: Arc<Mutex<LruCache<String, CachedAgentProbe>>>,
}

impl Default for MarketplaceProbeCoordinator {
    fn default() -> Self {
        Self::with_broken_ttl(
            MARKETPLACE_CACHE_TTL_MS,
            MARKETPLACE_BROKEN_PROBE_CACHE_TTL_MS,
            MARKETPLACE_PROBE_MAX_CONCURRENCY,
        )
    }
}

impl MarketplaceProbeCoordinator {
    /// Creates a probe coordinator with explicit healthy and broken probe TTLs.
    pub fn with_broken_ttl(ttl_ms: u64, broken_ttl_ms: u64, max_concurrency: usize) -> Self {
        let cap = NonZeroUsize::new(MAX_MARKETPLACE_PROBE_CACHE_ENTRIES)
            .expect("marketplace probe cache capacity must be non-zero");
        Self {
            ttl_ms,
            broken_ttl_ms: broken_ttl_ms.min(ttl_ms),
            semaphore: Arc::new(Semaphore::new(max_concurrency.max(1))),
            cache: Arc::new(Mutex::new(LruCache::new(cap))),
        }
    }

    /// Returns a fresh cached probe when present within TTL (short TTL for broken probes),
    /// matching `binary_path`, and not forced.
    pub fn get_fresh(
        &self,
        agent_id: &str,
        binary_path: Option<&str>,
        force_refresh: bool,
        now_ms: u64,
    ) -> Option<CachedAgentProbe> {
        if force_refresh {
            return None;
        }
        let mut guard = self.cache.lock().expect("lock poisoned");
        let is_fresh = guard.peek(agent_id).is_some_and(|entry| {
            let effective_ttl = match entry.local_probe {
                LocalVersionProbe::InstalledButBroken(_) => self.broken_ttl_ms,
                _ => self.ttl_ms,
            };
            entry.binary_path.as_deref() == binary_path
                && now_ms.saturating_sub(entry.probed_at_ms) < effective_ttl
        });
        if !is_fresh {
            return None;
        }
        guard.get(agent_id).cloned()
    }

    /// Stores a freshly computed probe outcome into the bounded LRU session cache.
    pub fn insert(&self, agent_id: String, probe: CachedAgentProbe) {
        let mut guard = self.cache.lock().expect("lock poisoned");
        guard.put(agent_id, probe);
    }

    /// Invalidates one agent's cached probe (or all entries when `agent_id` is `None`).
    pub fn invalidate(&self, agent_id: Option<&str>) {
        let mut guard = self.cache.lock().expect("lock poisoned");
        match agent_id {
            Some(id) => {
                guard.pop(id);
            }
            None => guard.clear(),
        }
    }

    /// Runs an async probe future gated by the 6-concurrency semaphore.
    pub async fn run_bounded<F, T>(&self, fut: F) -> T
    where
        F: std::future::Future<Output = T>,
    {
        let _permit = self
            .semaphore
            .acquire()
            .await
            .expect("marketplace semaphore is never closed");
        fut.await
    }

    /// Returns current epoch ms helper.
    pub fn now_ms() -> u64 {
        current_epoch_ms()
    }
}
