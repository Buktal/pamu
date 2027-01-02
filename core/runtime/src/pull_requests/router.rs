//! Multi-forge provider router and bounded in-memory host-to-forge LRU cache.
//! Disambiguates custom self-hosted domains between GitHub Enterprise and self-hosted GitLab
//! without altering the `agent.sqlite3` v1 baseline schema.

use std::{
    num::NonZeroUsize,
    sync::{Arc, Mutex as StdMutex},
};

use lru::LruCache;

use crate::{
    PullRequestError, RuntimeError,
    git_delivery::{ParsedRemoteRepository, PullRequestForgeKind, infer_forge_kind},
};

use super::{
    provider::{ProviderAuthProbe, PullRequestProvider, PullRequestProviderRegistry},
    support::{is_host_claimed_by_probe, is_known_unsupported_forge},
    types::PR_CACHE_MAX_ENTRIES,
};

/// Resolved hosting forge, concrete provider handle, and optional probe captured during custom-host discovery.
pub(super) struct ResolvedForgeProvider {
    pub forge_kind: PullRequestForgeKind,
    pub provider: Arc<dyn PullRequestProvider>,
    pub probe: Option<ProviderAuthProbe>,
}

/// Bounded LRU mapping normalized custom self-hosted `host[:port]` strings to their resolved forge.
#[derive(Debug)]
pub(super) struct HostForgeCache {
    entries: LruCache<String, PullRequestForgeKind>,
}

impl Default for HostForgeCache {
    /// Builds a host-forge cache sharing `PR_CACHE_MAX_ENTRIES` (`128`) as its upper bound.
    fn default() -> Self {
        Self::new(PR_CACHE_MAX_ENTRIES)
    }
}

impl HostForgeCache {
    /// Builds a bounded host-forge cache with the given capacity.
    pub(super) fn new(max_entries: usize) -> Self {
        let cap = NonZeroUsize::new(max_entries.max(1)).expect("host cache capacity non-zero");
        Self {
            entries: LruCache::new(cap),
        }
    }

    /// Looks up a previously resolved forge for `host` (case-insensitive).
    pub(super) fn get(&mut self, host: &str) -> Option<PullRequestForgeKind> {
        let key = normalize_host_key(host);
        self.entries.get(&key).copied()
    }

    /// Records a resolved non-`Unknown` forge kind for `host` when static inference cannot determine it.
    pub(super) fn record(&mut self, host: &str, forge_kind: PullRequestForgeKind) {
        if matches!(
            forge_kind,
            PullRequestForgeKind::GitHubEnterprise | PullRequestForgeKind::GitLab
        ) {
            let key = normalize_host_key(host);
            if !key.is_empty() {
                self.entries.put(key, forge_kind);
            }
        }
    }

    /// Removes any cached forge association for `host` (e.g., when a fresh probe no longer claims it).
    pub(super) fn remove(&mut self, host: &str) {
        let key = normalize_host_key(host);
        self.entries.pop(&key);
    }
}

/// Normalizes a `host[:port]` key for case-insensitive LRU lookup.
fn normalize_host_key(host: &str) -> String {
    host.trim().to_ascii_lowercase()
}

/// Returns whether `host` specifies an explicit non-443 TCP port (supported by `glab` via `GITLAB_HOST`, not `gh`).
fn has_custom_non_443_port(host: &str) -> bool {
    let trimmed = host.trim();
    let port_str = if let Some(rest) = trimmed.strip_prefix('[') {
        rest.split_once("]:").map(|(_, port)| port)
    } else {
        trimmed.split_once(':').map(|(_, port)| port)
    };
    port_str.is_some_and(|port| !port.is_empty() && port != "443")
}

/// Resolves the concrete provider for `repo`, probing registered providers when `repo.forge_kind == Unknown`.
/// Updates `host_cache` whenever an `Unknown` host is claimed or loses its claim.
pub(super) async fn resolve_provider_for_repo(
    registry: &PullRequestProviderRegistry,
    host_cache: &StdMutex<HostForgeCache>,
    repo: &ParsedRemoteRepository,
) -> Result<ResolvedForgeProvider, RuntimeError> {
    if is_known_unsupported_forge(repo.forge_kind) {
        return Err(RuntimeError::PullRequest(PullRequestError::UnsupportedHost));
    }

    if repo.forge_kind != PullRequestForgeKind::Unknown {
        let provider = registry
            .provider_for_forge(repo.forge_kind)
            .ok_or(RuntimeError::PullRequest(PullRequestError::UnsupportedHost))?;
        return Ok(ResolvedForgeProvider {
            forge_kind: repo.forge_kind,
            provider,
            probe: None,
        });
    }

    match probe_unknown_host(registry, &repo.host).await? {
        Some(resolved) => {
            host_cache
                .lock()
                .expect("lock poisoned")
                .record(&repo.host, resolved.forge_kind);
            Ok(resolved)
        }
        None => {
            host_cache.lock().expect("lock poisoned").remove(&repo.host);
            Err(RuntimeError::PullRequest(PullRequestError::UnsupportedHost))
        }
    }
}

/// Resolves the provider for on-demand feedback queries (`list_review_threads` / `get_check_log`),
/// prioritizing explicit `forge_kind` -> static host inference -> bounded `host_cache` -> live probe.
pub(super) async fn resolve_provider_for_feedback(
    registry: &PullRequestProviderRegistry,
    host_cache: &StdMutex<HostForgeCache>,
    host: &str,
    explicit_forge_kind: Option<PullRequestForgeKind>,
) -> Result<Arc<dyn PullRequestProvider>, RuntimeError> {
    if let Some(kind) = explicit_forge_kind.filter(|kind| *kind != PullRequestForgeKind::Unknown) {
        let provider = registry
            .provider_for_forge(kind)
            .ok_or(RuntimeError::PullRequest(PullRequestError::UnsupportedHost))?;
        if infer_forge_kind(host) == PullRequestForgeKind::Unknown {
            host_cache.lock().expect("lock poisoned").record(host, kind);
        }
        return Ok(provider);
    }

    let inferred = infer_forge_kind(host);
    if is_known_unsupported_forge(inferred) {
        return Err(RuntimeError::PullRequest(PullRequestError::UnsupportedHost));
    }
    if inferred != PullRequestForgeKind::Unknown {
        return registry
            .provider_for_forge(inferred)
            .ok_or(RuntimeError::PullRequest(PullRequestError::UnsupportedHost));
    }

    let cached_kind = host_cache.lock().expect("lock poisoned").get(host);
    if let Some(kind) = cached_kind
        && let Some(provider) = registry.provider_for_forge(kind)
    {
        return Ok(provider);
    }

    match probe_unknown_host(registry, host).await? {
        Some(resolved) => {
            host_cache
                .lock()
                .expect("lock poisoned")
                .record(host, resolved.forge_kind);
            Ok(resolved.provider)
        }
        None => Err(RuntimeError::PullRequest(PullRequestError::UnsupportedHost)),
    }
}

/// Probes registered providers for a custom `Unknown` host in deterministic order (`gh` -> `glab`),
/// skipping `gh` for custom non-443 ports and returning the claiming provider or first error.
async fn probe_unknown_host(
    registry: &PullRequestProviderRegistry,
    host: &str,
) -> Result<Option<ResolvedForgeProvider>, RuntimeError> {
    let mut first_error: Option<RuntimeError> = None;

    if !has_custom_non_443_port(host)
        && let Some(github) = registry.github()
    {
        match github.probe_auth(host).await {
            Ok(probe) if is_host_claimed_by_probe(&probe, host) => {
                return Ok(Some(ResolvedForgeProvider {
                    forge_kind: PullRequestForgeKind::GitHubEnterprise,
                    provider: Arc::clone(github),
                    probe: Some(probe),
                }));
            }
            Ok(_) => {}
            Err(error) => first_error = Some(error),
        }
    }

    if let Some(gitlab) = registry.gitlab() {
        match gitlab.probe_auth(host).await {
            Ok(probe) if is_host_claimed_by_probe(&probe, host) => {
                return Ok(Some(ResolvedForgeProvider {
                    forge_kind: PullRequestForgeKind::GitLab,
                    provider: Arc::clone(gitlab),
                    probe: Some(probe),
                }));
            }
            Ok(_) => {}
            Err(error) => {
                if first_error.is_none() {
                    first_error = Some(error);
                }
            }
        }
    }

    if let Some(error) = first_error {
        return Err(error);
    }
    Ok(None)
}
