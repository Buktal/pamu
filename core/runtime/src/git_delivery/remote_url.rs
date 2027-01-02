//! Git remote URL parsing, hosting forge inference, and browser compare URL construction
//! shared across local Git push planning and pull-request providers.

use super::types::PullRequestForgeKind;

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

    /// Returns the repository owner segment (before the first `/`) when present.
    pub fn owner(&self) -> Option<&str> {
        self.repository_key
            .split('/')
            .next()
            .filter(|seg| !seg.is_empty())
    }
}

/// Borrowed `(host, repository_key, head_branch, head_owner, head_repository_key)` coordinate shared across provider PR lookups.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PullRequestBranchRef<'a> {
    pub host: &'a str,
    pub repository_key: &'a str,
    pub head_branch: &'a str,
    pub head_owner: Option<&'a str>,
    pub head_repository_key: Option<&'a str>,
}

impl<'a> PullRequestBranchRef<'a> {
    /// Creates a borrowed pull-request branch reference.
    pub const fn new(host: &'a str, repository_key: &'a str, head_branch: &'a str) -> Self {
        Self {
            host,
            repository_key,
            head_branch,
            head_owner: None,
            head_repository_key: None,
        }
    }

    /// Attaches an explicit head repository owner for cross-repository fork lookups.
    pub const fn with_head_owner(mut self, head_owner: Option<&'a str>) -> Self {
        self.head_owner = head_owner;
        self
    }

    /// Attaches the full head repository key (supporting nested subgroups on cross-fork MRs).
    pub const fn with_head_repository_key(mut self, head_repository_key: Option<&'a str>) -> Self {
        self.head_repository_key = head_repository_key;
        self
    }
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
    build_compare_url_for_head(repo, base_branch, None, head_branch)
}

/// Builds a browser compare / new-PR URL preserving a literal `owner:branch` separator on
/// GitHub / GitHub Enterprise cross-repository forks.
pub fn build_compare_url_for_head(
    repo: &ParsedRemoteRepository,
    base_branch: Option<&str>,
    head_owner: Option<&str>,
    head_branch: &str,
) -> Option<String> {
    let head = head_branch.trim();
    if head.is_empty() || repo.host.is_empty() || repo.repository_key.is_empty() {
        return None;
    }
    let encoded_head = percent_encode_branch(head);
    let encoded_owner = head_owner
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(percent_encode_branch);
    let github_head = match encoded_owner {
        Some(owner) => format!("{owner}:{encoded_head}"),
        None => encoded_head.clone(),
    };
    let encoded_base = base_branch
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(percent_encode_branch);

    let url = match repo.forge_kind {
        PullRequestForgeKind::GitHub | PullRequestForgeKind::GitHubEnterprise => match encoded_base
        {
            Some(base) => format!(
                "https://{}/{}/compare/{}...{}?expand=1",
                repo.host, repo.repository_key, base, github_head
            ),
            None => format!(
                "https://{}/{}/compare/{}?expand=1",
                repo.host, repo.repository_key, github_head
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

/// Formats a parsed `url::Url` host into normalized lowercase `host` or `host:port`,
/// preserving IPv6 brackets when a port is appended.
pub fn format_url_host_authority(parsed: &url::Url, include_port: bool) -> Option<String> {
    let raw_host = parsed.host_str()?.to_ascii_lowercase();
    let bare_host = raw_host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    if bare_host.is_empty() {
        return None;
    }
    Some(match parsed.port().filter(|_| include_port) {
        Some(port) if raw_host.starts_with('[') && raw_host.ends_with(']') => {
            format!("{raw_host}:{port}")
        }
        Some(port) => format!("{bare_host}:{port}"),
        None => bare_host,
    })
}

/// Splits a host authority (including bracketed IPv6 `[::1]:8443`) into `(bare_host, port)`,
/// stripping IPv6 brackets and returning `("", None)` for malformed unclosed brackets.
pub fn split_host_port(host: &str) -> (&str, Option<&str>) {
    let trimmed = host.trim();
    if let Some(rest) = trimmed.strip_prefix('[') {
        let Some(close) = rest.find(']') else {
            return ("", None);
        };
        let bare = &rest[..close];
        let port = rest[close + 1..]
            .strip_prefix(':')
            .filter(|p| !p.is_empty());
        return (bare, port);
    }
    match trimmed.split_once(':') {
        Some((bare, port)) => (bare, (!port.is_empty()).then_some(port)),
        None => (trimmed, None),
    }
}

/// Parses scheme-prefixed remote URLs (`https://`, `http://`, `ssh://`, `git://`) via `url::Url`.
/// Preserves explicit non-default HTTP/HTTPS ports (`host:port`) for self-hosted web/API instances
/// while stripping SSH transport ports (`ssh://...:2222`).
fn parse_scheme_remote_url(raw: &str) -> Option<(String, String, bool)> {
    let parsed = url::Url::parse(raw).ok()?;
    let is_ssh = match parsed.scheme() {
        "http" | "https" | "git" => false,
        "ssh" => true,
        _ => return None,
    };
    let host = format_url_host_authority(&parsed, matches!(parsed.scheme(), "http" | "https"))?;
    let path = parsed.path().trim_start_matches('/');
    (!path.is_empty()).then(|| (host, path.to_string(), is_ssh))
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
    let (bare, _) = split_host_port(host_and_port);
    (!bare.is_empty()).then(|| bare.to_ascii_lowercase())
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

/// Infers the hosting platform kind from a normalized lowercase hostname (ignoring optional `:port`).
pub fn infer_forge_kind(host: &str) -> PullRequestForgeKind {
    let lower = strip_optional_port(host).unwrap_or_default();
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

const UNRESERVED_BRANCH_ASCII_SET: &percent_encoding::AsciiSet =
    &percent_encoding::NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'~');

/// Percent-encodes a Git branch name for safe inclusion inside URL path or query parameters.
fn percent_encode_branch(branch: &str) -> String {
    percent_encoding::utf8_percent_encode(branch, UNRESERVED_BRANCH_ASCII_SET).to_string()
}
