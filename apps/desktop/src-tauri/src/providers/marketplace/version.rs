//! Conservative semver version comparison, 6-concurrency bounded local `--version` probing
//! (with Antigravity fingerprint cache reuse), 10-second remote built-in version checks,
//! and 10-minute session caching for the Agent Marketplace.

use std::{
    cmp::Ordering,
    collections::HashMap,
    path::Path,
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};

use pamu_adapter_support::process;
use pamu_agent_runtime::{
    current_epoch_ms,
    host_contracts::{
        BuiltinDriver, MARKETPLACE_CACHE_TTL_MS, MARKETPLACE_LOCAL_PROBE_TIMEOUT_MS,
        MARKETPLACE_PROBE_MAX_CONCURRENCY, MARKETPLACE_REMOTE_VERSION_TIMEOUT_MS,
        MarketplaceVersionState,
    },
};
use serde::Deserialize;
use tokio::{sync::Semaphore, time::timeout};

/// Parsed conservative 3-part `u64` semantic version with optional prerelease identifiers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Semver {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub prerelease: Vec<PrereleaseIdent>,
}

/// One dot-separated prerelease identifier compared per SemVer 2.0.0 rules.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PrereleaseIdent {
    Numeric(u64),
    Alpha(String),
}

impl Ord for PrereleaseIdent {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self, other) {
            (Self::Numeric(a), Self::Numeric(b)) => a.cmp(b),
            (Self::Numeric(_), Self::Alpha(_)) => Ordering::Less,
            (Self::Alpha(_), Self::Numeric(_)) => Ordering::Greater,
            (Self::Alpha(a), Self::Alpha(b)) => a.cmp(b),
        }
    }
}

impl PartialOrd for PrereleaseIdent {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Semver {
    fn cmp(&self, other: &Self) -> Ordering {
        self.major
            .cmp(&other.major)
            .then_with(|| self.minor.cmp(&other.minor))
            .then_with(|| self.patch.cmp(&other.patch))
            .then_with(
                || match (self.prerelease.is_empty(), other.prerelease.is_empty()) {
                    (true, true) => Ordering::Equal,
                    (true, false) => Ordering::Greater,
                    (false, true) => Ordering::Less,
                    (false, false) => self.prerelease.cmp(&other.prerelease),
                },
            )
    }
}

impl PartialOrd for Semver {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// Local `--version` probe result honestly distinguishing semver, unknown-version, and broken binaries.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LocalVersionProbe {
    NotInstalled,
    FoundSemver(String),
    FoundNonSemver(String),
    InstalledButBroken(String),
}

/// Parses a conservative comparable semver token; rejects dev/git-describe/dirty suffixes
/// so Pamu never falsely flags a local development build as outdated.
pub fn parse_comparable_semver(raw: &str) -> Option<Semver> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    let without_build = trimmed.split('+').next().unwrap_or(trimmed);
    if without_build.is_empty() {
        return None;
    }
    let (core, pre_opt) = match without_build.split_once('-') {
        Some((core, pre)) => (core, Some(pre)),
        None => (without_build, None),
    };

    let mut nums = core.split('.');
    let major = nums.next()?.parse::<u64>().ok()?;
    let minor = nums.next()?.parse::<u64>().ok()?;
    let patch = nums.next()?.parse::<u64>().ok()?;
    if nums.next().is_some() {
        return None;
    }

    let mut prerelease = Vec::new();
    if let Some(pre) = pre_opt {
        if pre.is_empty() || is_non_comparable_dev_suffix(pre) {
            return None;
        }
        for segment in pre.split('.') {
            if segment.is_empty()
                || !segment
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            {
                return None;
            }
            if let Ok(n) = segment.parse::<u64>() {
                prerelease.push(PrereleaseIdent::Numeric(n));
            } else {
                prerelease.push(PrereleaseIdent::Alpha(segment.to_ascii_lowercase()));
            }
        }
    }

    Some(Semver {
        major,
        minor,
        patch,
        prerelease,
    })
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

/// Runs a bounded read-only `--version` probe (5-second timeout) for `executable`.
/// For Antigravity, checks the `canonical_path + size + mtime` fingerprint cache first to guarantee
/// zero repeated PyInstaller extraction.
pub async fn probe_local_cli_version(
    executable: &Path,
    builtin: Option<BuiltinDriver>,
    data_dir: Option<&Path>,
) -> LocalVersionProbe {
    if builtin == Some(BuiltinDriver::Antigravity)
        && let Some(dir) = data_dir
        && let Some(cached) =
            pamu_adapters::antigravity::version_cache::lookup_cached_version(dir, executable)
    {
        return classify_version_stdout(&cached);
    }

    let mut cmd = process::command(executable);
    cmd.arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let output = match timeout(
        Duration::from_millis(MARKETPLACE_LOCAL_PROBE_TIMEOUT_MS),
        cmd.output(),
    )
    .await
    {
        Ok(Ok(out)) => out,
        Ok(Err(err)) => {
            return LocalVersionProbe::InstalledButBroken(format!("无法启动可执行文件：{err}"));
        }
        Err(_) => {
            return LocalVersionProbe::InstalledButBroken(
                "执行 --version 超时（超过 5 秒）".into(),
            );
        }
    };

    if !output.status.success() {
        let code = output
            .status
            .code()
            .map(|c| format!("退出码 {c}"))
            .unwrap_or_else(|| "异常退出".into());
        return LocalVersionProbe::InstalledButBroken(format!("CLI 执行失败（{code}）"));
    }

    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let result = classify_version_stdout(&combined);

    if builtin == Some(BuiltinDriver::Antigravity)
        && let Some(dir) = data_dir
        && let LocalVersionProbe::FoundSemver(ref ver) = result
    {
        let _ =
            pamu_adapters::antigravity::version_cache::store_cached_version(dir, executable, ver);
    }
    result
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
    driver: BuiltinDriver,
) -> Option<String> {
    let pkg = driver.npm_package()?;
    let encoded = pkg.replace('/', "%2f");
    let url = format!("https://registry.npmjs.org/{encoded}/latest");
    let body = timeout(
        Duration::from_millis(MARKETPLACE_REMOTE_VERSION_TIMEOUT_MS),
        async {
            let mut response = client.get(&url).send().await.ok()?;
            if !response.status().is_success() {
                return None;
            }
            if response
                .content_length()
                .is_some_and(|len| len > MAX_NPM_METADATA_BYTES as u64)
            {
                return None;
            }
            let mut buf = Vec::new();
            while let Some(chunk) = response.chunk().await.ok()? {
                if buf.len().saturating_add(chunk.len()) > MAX_NPM_METADATA_BYTES {
                    return None;
                }
                buf.extend_from_slice(&chunk);
            }
            Some(buf)
        },
    )
    .await
    .ok()??;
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

/// Thread-safe 10-minute session cache plus 6-permit global probe concurrency semaphore.
#[derive(Clone)]
pub struct MarketplaceProbeCoordinator {
    ttl_ms: u64,
    semaphore: Arc<Semaphore>,
    cache: Arc<Mutex<HashMap<String, CachedAgentProbe>>>,
}

impl Default for MarketplaceProbeCoordinator {
    fn default() -> Self {
        Self::new(MARKETPLACE_CACHE_TTL_MS, MARKETPLACE_PROBE_MAX_CONCURRENCY)
    }
}

impl MarketplaceProbeCoordinator {
    /// Creates a probe coordinator with explicit TTL and concurrency ceiling (injectable for tests).
    pub fn new(ttl_ms: u64, max_concurrency: usize) -> Self {
        Self {
            ttl_ms,
            semaphore: Arc::new(Semaphore::new(max_concurrency.max(1))),
            cache: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Returns a fresh cached probe when present within TTL, matching `binary_path`, and not forced.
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
        let guard = self.cache.lock().expect("lock poisoned");
        guard
            .get(agent_id)
            .filter(|entry| {
                entry.binary_path.as_deref() == binary_path
                    && now_ms.saturating_sub(entry.probed_at_ms) < self.ttl_ms
            })
            .cloned()
    }

    /// Stores a freshly computed probe outcome into the bounded session cache.
    pub fn insert(&self, agent_id: String, probe: CachedAgentProbe) {
        let mut guard = self.cache.lock().expect("lock poisoned");
        if !guard.contains_key(&agent_id)
            && guard.len() >= MAX_MARKETPLACE_PROBE_CACHE_ENTRIES
            && let Some(oldest_key) = guard
                .iter()
                .min_by_key(|(_, entry)| entry.probed_at_ms)
                .map(|(k, _)| k.clone())
        {
            guard.remove(&oldest_key);
        }
        guard.insert(agent_id, probe);
    }

    /// Invalidates one agent's cached probe (or all entries when `agent_id` is `None`).
    pub fn invalidate(&self, agent_id: Option<&str>) {
        let mut guard = self.cache.lock().expect("lock poisoned");
        match agent_id {
            Some(id) => {
                guard.remove(id);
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
