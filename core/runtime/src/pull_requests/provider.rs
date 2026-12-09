//! Hosting-platform abstraction (`PullRequestProvider`), Git remote URL parser,
//! non-GitHub compare URL builder, and credential-safe URL redaction.

use std::{future::Future, pin::Pin};

use crate::RuntimeError;

use super::types::{PullRequestForgeKind, PullRequestSnapshot};

/// Boxed `Send` future alias keeping `PullRequestProvider` object-safe without extra proc-macro deps.
pub type PullRequestProviderFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Normalized hosting coordinates extracted from a Git remote URL.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedRemoteRepository {
    pub host: String,
    pub repository_key: String,
    pub forge_kind: PullRequestForgeKind,
}

impl ParsedRemoteRepository {
    /// Builds a borrowed `(host, repository_key, head_branch)` coordinate for provider lookups.
    pub fn branch_ref<'a>(&'a self, head_branch: &'a str) -> PullRequestBranchRef<'a> {
        PullRequestBranchRef::new(&self.host, &self.repository_key, head_branch)
    }
}

/// Borrowed `(host, repository_key, head_branch)` coordinate shared across provider PR lookups.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PullRequestBranchRef<'a> {
    pub host: &'a str,
    pub repository_key: &'a str,
    pub head_branch: &'a str,
}

impl<'a> PullRequestBranchRef<'a> {
    /// Creates a borrowed pull-request branch reference.
    pub const fn new(host: &'a str, repository_key: &'a str, head_branch: &'a str) -> Self {
        Self {
            host,
            repository_key,
            head_branch,
        }
    }
}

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

/// Parses an HTTPS, HTTP, SSH, `git://`, or SCP-style Git remote URL into `(host, repository_key, forge_kind)`.
/// Returns `None` for local filesystem paths, Windows drive paths, or malformed URLs without `owner/repo`.
pub fn parse_remote_repository(raw_url: &str) -> Option<ParsedRemoteRepository> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return None;
    }

    let (raw_host, raw_path, is_ssh) =
        parse_scheme_remote_url(trimmed).or_else(|| parse_scp_remote_url(trimmed))?;

    let host = normalize_remote_host(&raw_host, is_ssh)?;
    let repository_key = normalize_repository_path(&raw_path)?;
    let forge_kind = infer_forge_kind(&host);
    Some(ParsedRemoteRepository {
        host,
        repository_key,
        forge_kind,
    })
}

/// Builds a browser compare / new-PR URL for `repo` so users on non-GitHub hosts (or without `gh`)
/// can still open a pull/merge request through Pamu's controlled external link opener.
pub fn build_compare_url(
    repo: &ParsedRemoteRepository,
    base_branch: Option<&str>,
    head_branch: &str,
) -> Option<String> {
    let head = head_branch.trim();
    if head.is_empty() || repo.host.is_empty() || repo.repository_key.is_empty() {
        return None;
    }
    let encoded_head = percent_encode_branch(head);
    let encoded_base = base_branch
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(percent_encode_branch);

    let url = match repo.forge_kind {
        PullRequestForgeKind::GitHub | PullRequestForgeKind::GitHubEnterprise => match encoded_base
        {
            Some(base) => format!(
                "https://{}/{}/compare/{}...{}?expand=1",
                repo.host, repo.repository_key, base, encoded_head
            ),
            None => format!(
                "https://{}/{}/compare/{}?expand=1",
                repo.host, repo.repository_key, encoded_head
            ),
        },
        PullRequestForgeKind::GitLab => match encoded_base {
            Some(base) => format!(
                "https://{}/{}/-/merge_requests/new?merge_request%5Bsource_branch%5D={}&merge_request%5Btarget_branch%5D={}",
                repo.host, repo.repository_key, encoded_head, base
            ),
            None => format!(
                "https://{}/{}/-/merge_requests/new?merge_request%5Bsource_branch%5D={}",
                repo.host, repo.repository_key, encoded_head
            ),
        },
        PullRequestForgeKind::Gitea => match encoded_base {
            Some(base) => format!(
                "https://{}/{}/compare/{}...{}",
                repo.host, repo.repository_key, base, encoded_head
            ),
            None => format!(
                "https://{}/{}/compare/{}",
                repo.host, repo.repository_key, encoded_head
            ),
        },
        PullRequestForgeKind::Bitbucket => match encoded_base {
            Some(base) => format!(
                "https://{}/{}/pull-requests/new?source={}&dest={}",
                repo.host, repo.repository_key, encoded_head, base
            ),
            None => format!(
                "https://{}/{}/pull-requests/new?source={}",
                repo.host, repo.repository_key, encoded_head
            ),
        },
        PullRequestForgeKind::Unknown => match encoded_base {
            Some(base) => format!(
                "https://{}/{}/compare/{}...{}",
                repo.host, repo.repository_key, base, encoded_head
            ),
            None => format!(
                "https://{}/{}/compare/{}",
                repo.host, repo.repository_key, encoded_head
            ),
        },
    };
    Some(url)
}

/// Redacts embedded URL credentials (`https://token@host`, `https://user:pass@host`, `ssh://user:pass@host`)
/// anywhere inside a single remote URL or multi-line Git/SSH diagnostic text.
pub fn redact_remote_url_credentials(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0usize;

    while let Some((rel_pos, scheme_len, is_http_like)) = find_next_scheme(&input[cursor..]) {
        let start = cursor + rel_pos;
        out.push_str(&input[cursor..start]);

        let scheme_end = start + scheme_len;
        let rest = &input[scheme_end..];
        let token_end = rest
            .find(|ch: char| {
                ch.is_whitespace() || matches!(ch, '\'' | '"' | '`' | '<' | '>' | ')' | ']' | ',')
            })
            .unwrap_or(rest.len());
        let after_scheme = &rest[..token_end];
        let authority_end = after_scheme
            .find(['/', '?', '#'])
            .unwrap_or(after_scheme.len());
        let authority = &after_scheme[..authority_end];

        out.push_str(&input[start..scheme_end]);
        if let Some(at_pos) = authority.rfind('@') {
            let userinfo = &authority[..at_pos];
            let host_part = &authority[at_pos + 1..];
            if should_redact_userinfo(userinfo, is_http_like) {
                out.push_str("[REDACTED]@");
                out.push_str(host_part);
            } else {
                out.push_str(authority);
            }
            out.push_str(&after_scheme[authority_end..]);
        } else {
            out.push_str(after_scheme);
        }

        cursor = scheme_end + token_end;
    }

    out.push_str(&input[cursor..]);
    out
}

/// Parses scheme-prefixed remote URLs (`https://`, `http://`, `ssh://`, `git://`).
fn parse_scheme_remote_url(raw: &str) -> Option<(String, String, bool)> {
    let (scheme, rest) = raw.split_once("://")?;
    let scheme_lower = scheme.to_ascii_lowercase();
    let is_ssh = match scheme_lower.as_str() {
        "http" | "https" | "git" => false,
        "ssh" => true,
        _ => return None,
    };

    let (authority, path_with_query) = rest.split_once('/')?;
    let host_and_port = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host)| host);
    let host = strip_optional_port(host_and_port)?;
    let path = path_with_query
        .split(['?', '#'])
        .next()
        .unwrap_or(path_with_query);
    Some((host, path.to_string(), is_ssh))
}

/// Parses SCP-style Git SSH URLs (`git@github.com:owner/repo.git` or `host:owner/repo.git`).
fn parse_scp_remote_url(raw: &str) -> Option<(String, String, bool)> {
    if raw.contains("://") || raw.starts_with('/') || raw.starts_with('.') {
        return None;
    }
    let colon = raw.find(':')?;
    // Reject Windows drive-letter local paths such as `C:\repo` or `D:/repo`.
    if colon == 1 && raw.as_bytes()[0].is_ascii_alphabetic() {
        return None;
    }
    let left = &raw[..colon];
    let right = &raw[colon + 1..];
    if left.contains('/') || left.contains('\\') || right.is_empty() {
        return None;
    }
    let host_raw = left.rsplit_once('@').map_or(left, |(_, host)| host);
    let host = strip_optional_port(host_raw)?;
    Some((host, right.to_string(), true))
}

/// Strips a trailing `:port` (or bracketed IPv6 `[::1]:port`) from a URL host authority.
fn strip_optional_port(host_and_port: &str) -> Option<String> {
    let trimmed = host_and_port.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix('[') {
        let close = rest.find(']')?;
        let host = &rest[..close];
        return (!host.is_empty()).then(|| host.to_ascii_lowercase());
    }
    let host = trimmed
        .split_once(':')
        .map_or(trimmed, |(host, _port)| host);
    (!host.is_empty()).then(|| host.to_ascii_lowercase())
}

/// Normalizes a remote host, folding single-segment `github.com-<alias>` SSH host aliases back to `github.com`.
fn normalize_remote_host(raw_host: &str, is_ssh: bool) -> Option<String> {
    let lower = raw_host.trim().to_ascii_lowercase();
    if lower.is_empty() || lower.contains(char::is_whitespace) {
        return None;
    }
    if is_ssh
        && let Some(suffix) = lower.strip_prefix("github.com-")
        && !suffix.is_empty()
        && suffix
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    {
        return Some("github.com".to_string());
    }
    Some(lower)
}

/// Normalizes a repository path by removing leading/trailing slashes and optional `.git` suffix.
fn normalize_repository_path(raw_path: &str) -> Option<String> {
    let mut path = raw_path.trim().trim_matches('/').to_string();
    if path.to_ascii_lowercase().ends_with(".git") {
        let new_len = path.len() - 4;
        path.truncate(new_len);
        path = path.trim_end_matches('/').to_string();
    }
    let segments: Vec<&str> = path.split('/').filter(|seg| !seg.is_empty()).collect();
    if segments.len() < 2 || segments.iter().any(|seg| *seg == "." || *seg == "..") {
        return None;
    }
    Some(segments.join("/"))
}

/// Infers the hosting platform kind from a normalized lowercase hostname.
pub fn infer_forge_kind(host: &str) -> PullRequestForgeKind {
    let lower = host.trim().to_ascii_lowercase();
    if lower == "github.com" {
        return PullRequestForgeKind::GitHub;
    }
    if lower == "gitlab.com" || lower.starts_with("gitlab.") || lower.contains(".gitlab.") {
        return PullRequestForgeKind::GitLab;
    }
    if lower == "bitbucket.org" || lower.starts_with("bitbucket.") {
        return PullRequestForgeKind::Bitbucket;
    }
    if lower == "codeberg.org" || lower.starts_with("gitea.") || lower.starts_with("forgejo.") {
        return PullRequestForgeKind::Gitea;
    }
    PullRequestForgeKind::Unknown
}

/// Finds the earliest `http://`, `https://`, `ssh://`, or `git://` scheme occurrence in `text`.
fn find_next_scheme(text: &str) -> Option<(usize, usize, bool)> {
    let lower = text.to_ascii_lowercase();
    let candidates = [
        ("https://", true),
        ("http://", true),
        ("ssh://", false),
        ("git://", false),
    ];
    let mut best: Option<(usize, usize, bool)> = None;
    for (needle, is_http_like) in candidates {
        if let Some(pos) = lower.find(needle) {
            let replace = match best {
                None => true,
                Some((best_pos, _, _)) => pos < best_pos,
            };
            if replace {
                best = Some((pos, needle.len(), is_http_like));
            }
        }
    }
    best
}

/// Returns whether a URL's userinfo section may carry credentials and must be redacted.
fn should_redact_userinfo(userinfo: &str, is_http_like: bool) -> bool {
    if userinfo.is_empty() {
        return false;
    }
    // HTTP(S) URLs routinely embed personal access tokens directly as username (`https://<token>@host`).
    is_http_like || userinfo.contains(':')
}

/// Percent-encodes a Git branch name for safe inclusion inside URL path or query parameters.
fn percent_encode_branch(branch: &str) -> String {
    let mut encoded = String::with_capacity(branch.len());
    for byte in branch.bytes() {
        let safe = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~');
        if safe {
            encoded.push(byte as char);
        } else {
            use std::fmt::Write as _;
            let _ = write!(encoded, "%{byte:02X}");
        }
    }
    encoded
}
