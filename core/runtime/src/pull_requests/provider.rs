//! Hosting-platform abstraction (`PullRequestProvider`), multi-forge provider registry,
//! and re-exported Git remote URL helpers.

use std::{future::Future, pin::Pin, sync::Arc};

use crate::RuntimeError;
pub use crate::git_delivery::{
    ParsedRemoteRepository, PullRequestBranchRef, PullRequestForgeKind, build_compare_url,
    build_compare_url_for_head, infer_forge_kind, parse_remote_repository,
};

use super::types::{
    PullRequestCheckLogRequest, PullRequestCheckLogResult, PullRequestCheckLogUnavailableReason,
    PullRequestReviewThreadsResult, PullRequestSnapshot,
};

/// Boxed `Send` future alias keeping `PullRequestProvider` object-safe without extra proc-macro deps.
pub type PullRequestProviderFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Result of probing a pull-request provider's CLI installation and host authentication state.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ProviderAuthProbe {
    pub installed: bool,
    pub version: Option<String>,
    pub authenticated: bool,
    pub account: Option<String>,
    pub claimed_hosts: Vec<String>,
}

/// Parameters required by `PullRequestProvider::create_pull_request`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CreateProviderPullRequestParams {
    pub host: String,
    pub repository_key: String,
    pub head_branch: String,
    pub head_owner: Option<String>,
    pub head_repository_key: Option<String>,
    pub is_cross_repository: bool,
    pub base_branch: String,
    pub title: String,
    pub body: String,
    pub draft: bool,
}

/// Multi-forge registry routing GitHub / GitHub Enterprise and GitLab operations to their
/// respective `PullRequestProvider` implementations without storing tokens.
#[derive(Clone, Default)]
pub struct PullRequestProviderRegistry {
    github: Option<Arc<dyn PullRequestProvider>>,
    gitlab: Option<Arc<dyn PullRequestProvider>>,
}

impl PullRequestProviderRegistry {
    /// Creates an empty provider registry.
    pub fn new() -> Self {
        Self::default()
    }

    /// Creates the default production registry pairing `GitHubCliProvider` (`gh`) and `GitLabCliProvider` (`glab`).
    pub fn default_cli() -> Self {
        Self::new()
            .with_github(Arc::new(super::github::GitHubCliProvider::default()))
            .with_gitlab(Arc::new(super::gitlab::GitLabCliProvider::default()))
    }

    /// Creates a registry containing only a GitHub / GitHub Enterprise provider.
    pub fn single_github(provider: Arc<dyn PullRequestProvider>) -> Self {
        Self::new().with_github(provider)
    }

    /// Creates a registry containing only a GitLab provider.
    pub fn single_gitlab(provider: Arc<dyn PullRequestProvider>) -> Self {
        Self::new().with_gitlab(provider)
    }

    /// Registers or replaces the GitHub / GitHub Enterprise provider.
    pub fn with_github(mut self, provider: Arc<dyn PullRequestProvider>) -> Self {
        self.github = Some(provider);
        self
    }

    /// Registers or replaces the GitLab provider.
    pub fn with_gitlab(mut self, provider: Arc<dyn PullRequestProvider>) -> Self {
        self.gitlab = Some(provider);
        self
    }

    /// Returns the registered GitHub / GitHub Enterprise provider, if present.
    pub fn github(&self) -> Option<&Arc<dyn PullRequestProvider>> {
        self.github.as_ref()
    }

    /// Returns the registered GitLab provider, if present.
    pub fn gitlab(&self) -> Option<&Arc<dyn PullRequestProvider>> {
        self.gitlab.as_ref()
    }

    /// Returns the registered provider handling `forge_kind`, if any.
    pub fn provider_for_forge(
        &self,
        forge_kind: PullRequestForgeKind,
    ) -> Option<Arc<dyn PullRequestProvider>> {
        match forge_kind {
            PullRequestForgeKind::GitHub | PullRequestForgeKind::GitHubEnterprise => {
                self.github.clone()
            }
            PullRequestForgeKind::GitLab => self.gitlab.clone(),
            PullRequestForgeKind::Gitea
            | PullRequestForgeKind::Bitbucket
            | PullRequestForgeKind::Unknown => None,
        }
    }

    /// Returns whether this registry can serve `forge_kind` (including custom `Unknown` hosts when any provider exists).
    pub fn supports_or_can_probe(&self, forge_kind: PullRequestForgeKind) -> bool {
        match forge_kind {
            PullRequestForgeKind::GitHub | PullRequestForgeKind::GitHubEnterprise => {
                self.github.is_some()
            }
            PullRequestForgeKind::GitLab => self.gitlab.is_some(),
            PullRequestForgeKind::Unknown => self.github.is_some() || self.gitlab.is_some(),
            PullRequestForgeKind::Gitea | PullRequestForgeKind::Bitbucket => false,
        }
    }
}

/// Object-safe port abstracting pull-request discovery, inspection, and creation across hosting platforms.
/// Implemented by `GitHubCliProvider` (`gh`) and `GitLabCliProvider` (`glab`).
pub trait PullRequestProvider: Send + Sync {
    /// Probes local CLI availability and authentication status for `host`.
    fn probe_auth<'a>(
        &'a self,
        host: &'a str,
    ) -> PullRequestProviderFuture<'a, Result<ProviderAuthProbe, RuntimeError>>;

    /// Finds an open pull request for `branch`, returning `None` if absent.
    fn find_open_pull_request<'a>(
        &'a self,
        branch: PullRequestBranchRef<'a>,
    ) -> PullRequestProviderFuture<'a, Result<Option<PullRequestSnapshot>, RuntimeError>>;

    /// Finds the most relevant pull request for `branch`, preferring an open PR and falling back
    /// to the most recently updated merged or closed PR.
    fn find_branch_pull_request<'a>(
        &'a self,
        branch: PullRequestBranchRef<'a>,
    ) -> PullRequestProviderFuture<'a, Result<Option<PullRequestSnapshot>, RuntimeError>> {
        self.find_open_pull_request(branch)
    }

    /// Fetches full details, reviews, and deduplicated checks for pull request `#pr_number`.
    fn view_pull_request<'a>(
        &'a self,
        host: &'a str,
        repository_key: &'a str,
        pr_number: u64,
    ) -> PullRequestProviderFuture<'a, Result<PullRequestSnapshot, RuntimeError>>;

    /// Creates a pull request on the hosting platform and returns its freshly fetched snapshot.
    fn create_pull_request<'a>(
        &'a self,
        params: CreateProviderPullRequestParams,
    ) -> PullRequestProviderFuture<'a, Result<PullRequestSnapshot, RuntimeError>>;

    /// Fetches unresolved inline review comment threads for pull request `#pr_number` on demand.
    fn list_review_threads<'a>(
        &'a self,
        _host: &'a str,
        _repository_key: &'a str,
        _pr_number: u64,
    ) -> PullRequestProviderFuture<'a, Result<PullRequestReviewThreadsResult, RuntimeError>> {
        Box::pin(async {
            Ok(PullRequestReviewThreadsResult {
                threads: Vec::new(),
                total_unresolved_count: 0,
                truncated: false,
                fetched_at: 0,
            })
        })
    }

    /// Fetches a bounded tail log excerpt for a failing CI check on demand.
    fn get_check_log<'a>(
        &'a self,
        _request: PullRequestCheckLogRequest,
    ) -> PullRequestProviderFuture<'a, Result<PullRequestCheckLogResult, RuntimeError>> {
        Box::pin(async {
            Ok(PullRequestCheckLogResult {
                available: false,
                unavailable_reason: Some(PullRequestCheckLogUnavailableReason::LogsUnavailable),
                message: Some("In-app CI log retrieval is not supported by this provider.".into()),
                run_id: None,
                job_id: None,
                excerpt: None,
                truncated: false,
                total_lines: Some(0),
                fetched_at: 0,
            })
        })
    }
}
