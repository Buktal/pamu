//! Hosting-platform abstraction (`PullRequestProvider`) and re-exported Git remote URL helpers.

use std::{future::Future, pin::Pin};

use crate::RuntimeError;
pub use crate::git_delivery::{
    ParsedRemoteRepository, PullRequestBranchRef, build_compare_url, build_compare_url_for_head,
    infer_forge_kind, parse_remote_repository,
};

use super::types::PullRequestSnapshot;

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
    pub base_branch: String,
    pub title: String,
    pub body: String,
    pub draft: bool,
}

/// Object-safe port abstracting pull-request discovery, inspection, and creation across hosting platforms.
/// Implemented by `GitHubCliProvider`; future providers (`glab`, Forgejo) implement this trait directly.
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
}
