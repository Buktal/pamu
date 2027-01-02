//! Strict parsing and validation of public GitHub/GitLab repository sources, optional Git refs,
//! optional relative subpaths, and `skills.sh` skill identifiers to prevent URL/path traversal.

use std::net::IpAddr;

use url::{Host, Url};

use crate::ExtensionsError;

use super::http::is_ssrf_blocked_ip;
use crate::extensions::skills::MAX_SKILL_DIRECTORY_DEPTH;

/// Maximum raw character length permitted for a remote skill source input.
const MAX_REMOTE_SOURCE_LEN: usize = 1024;
/// Maximum character length permitted for a repository owner, group, or repo segment.
const MAX_REPO_SEGMENT_LEN: usize = 100;
/// Maximum character length permitted for a Git branch, tag, or commit ref.
const MAX_GIT_REF_LEN: usize = 128;
/// Maximum character length permitted for a relative skill subpath.
const MAX_SUBPATH_LEN: usize = 256;
/// Maximum character length permitted for a `skills.sh` skill identifier hint.
const MAX_SKILL_ID_LEN: usize = 128;
/// Maximum nested GitLab namespace group segments permitted before the repository name.
const MAX_GITLAB_NAMESPACE_SEGMENTS: usize = 5;

/// Supported public Git hosting platforms for archive downloads.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RemoteSkillHost {
    GitHub,
    GitLab,
}

impl RemoteSkillHost {
    /// Returns the canonical lowercase hostname for this hosting provider.
    pub const fn host_str(self) -> &'static str {
        match self {
            Self::GitHub => "github.com",
            Self::GitLab => "gitlab.com",
        }
    }
}

/// Strictly validated remote skill repository coordinates ready for bounded archive download.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedRemoteSkillSource {
    pub host: RemoteSkillHost,
    pub namespace: Vec<String>,
    pub repo: String,
    pub git_ref: Option<String>,
    pub subpath: Option<Vec<String>>,
    pub skill_id: Option<String>,
}

impl ParsedRemoteSkillSource {
    /// Returns a clean canonical source string (`owner/repo` for GitHub, HTTPS URL for GitLab).
    pub fn canonical_source(&self) -> String {
        let path = format!("{}/{}", self.namespace.join("/"), self.repo);
        match self.host {
            RemoteSkillHost::GitHub => path,
            RemoteSkillHost::GitLab => format!("https://gitlab.com/{path}"),
        }
    }

    /// Builds the canonical HTTPS archive download URL targeting `git_ref` or default `HEAD`.
    pub fn build_archive_url(&self) -> Result<Url, ExtensionsError> {
        let ref_part = self.git_ref.as_deref().unwrap_or("HEAD");
        let raw = match self.host {
            RemoteSkillHost::GitHub => format!(
                "https://github.com/{}/{}/archive/{ref_part}.zip",
                self.namespace.join("/"),
                self.repo,
            ),
            RemoteSkillHost::GitLab => {
                let ref_slug = ref_part.replace('/', "-");
                format!(
                    "https://gitlab.com/{}/{}/-/archive/{ref_part}/{}-{ref_slug}.zip",
                    self.namespace.join("/"),
                    self.repo,
                    self.repo,
                )
            }
        };
        Url::parse(&raw).map_err(|err| {
            ExtensionsError::SkillRemoteSourceInvalid(format!(
                "Failed to build repository archive URL: {err}"
            ))
        })
    }
}

/// Parses and validates `owner/repo` shorthand or a public GitHub/GitLab HTTPS URL along with
/// optional explicit `git_ref`, `subpath`, and `skill_id` overrides.
pub fn parse_remote_skill_source(
    raw_source: &str,
    explicit_ref: Option<&str>,
    explicit_subpath: Option<&str>,
    explicit_skill_id: Option<&str>,
) -> Result<ParsedRemoteSkillSource, ExtensionsError> {
    let trimmed = raw_source.trim();
    reject_unsafe_raw_input("repository source", trimmed, MAX_REMOTE_SOURCE_LEN)?;

    let mut parsed = if trimmed.contains("://") {
        parse_repository_url(trimmed)?
    } else {
        parse_github_shorthand(trimmed)?
    };

    if let Some(raw_ref) = explicit_ref.map(str::trim).filter(|s| !s.is_empty()) {
        parsed.git_ref = Some(validate_git_ref(raw_ref)?);
    }
    if let Some(raw_subpath) = explicit_subpath.map(str::trim).filter(|s| !s.is_empty()) {
        parsed.subpath = validate_subpath(raw_subpath)?;
    }
    if let Some(raw_skill_id) = explicit_skill_id.map(str::trim).filter(|s| !s.is_empty()) {
        parsed.skill_id = Some(validate_skill_id_hint(raw_skill_id)?);
    }
    Ok(parsed)
}

/// Parses `owner/repo` shorthand targeting `github.com`.
fn parse_github_shorthand(raw: &str) -> Result<ParsedRemoteSkillSource, ExtensionsError> {
    if raw.starts_with('/')
        || raw.ends_with('/')
        || raw.contains([':', '?', '#', '@'])
        || raw.contains("..")
    {
        return Err(ExtensionsError::SkillRemoteSourceInvalid(
            "Use 'owner/repo' or a full https://github.com or https://gitlab.com URL".into(),
        ));
    }
    let parts: Vec<&str> = raw.split('/').collect();
    if parts.len() != 2 {
        return Err(ExtensionsError::SkillRemoteSourceInvalid(
            "Shorthand source must use 'owner/repo' format".into(),
        ));
    }
    let owner = validate_namespace_segment(parts[0])?;
    let repo = validate_repo_name(parts[1])?;
    Ok(ParsedRemoteSkillSource {
        host: RemoteSkillHost::GitHub,
        namespace: vec![owner],
        repo,
        git_ref: None,
        subpath: None,
        skill_id: None,
    })
}

/// Parses a full public GitHub or GitLab HTTPS URL (with optional `/tree/<ref>[/<subpath>]`).
fn parse_repository_url(raw: &str) -> Result<ParsedRemoteSkillSource, ExtensionsError> {
    let url = Url::parse(raw).map_err(|_| {
        ExtensionsError::SkillRemoteSourceInvalid("Repository URL is not valid".into())
    })?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(ExtensionsError::SkillRemoteSourceInvalid(
            "Repository URL must not embed credentials".into(),
        ));
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err(ExtensionsError::SkillRemoteSourceInvalid(
            "Repository URL must not include query parameters or fragments".into(),
        ));
    }
    if let Some(ip) = extract_literal_ip(&url)
        && is_ssrf_blocked_ip(ip)
    {
        return Err(ExtensionsError::SkillRemoteTargetBlocked(
            "Private or loopback IP addresses are not permitted for remote skill sources".into(),
        ));
    }
    if url.scheme() != "https" {
        return Err(ExtensionsError::SkillRemoteSourceInvalid(
            "Remote skill repository URL must use https://".into(),
        ));
    }
    if url.port().is_some() {
        return Err(ExtensionsError::SkillRemoteSourceInvalid(
            "Non-standard ports are not supported for GitHub/GitLab URLs".into(),
        ));
    }
    let host = classify_supported_host(url.host_str())?;
    let segments = extract_raw_url_path_segments(&url)?;
    match host {
        RemoteSkillHost::GitHub => parse_github_path(&segments),
        RemoteSkillHost::GitLab => parse_gitlab_path(&segments),
    }
}

/// Maps a URL hostname onto `RemoteSkillHost::GitHub` or `RemoteSkillHost::GitLab`.
fn classify_supported_host(raw_host: Option<&str>) -> Result<RemoteSkillHost, ExtensionsError> {
    let normalized = raw_host
        .map(|h| h.trim_end_matches('.').to_ascii_lowercase())
        .unwrap_or_default();
    match normalized.as_str() {
        "github.com" | "www.github.com" => Ok(RemoteSkillHost::GitHub),
        "gitlab.com" | "www.gitlab.com" => Ok(RemoteSkillHost::GitLab),
        _ => Err(ExtensionsError::SkillRemoteSourceInvalid(
            "Only public github.com and gitlab.com repositories are supported".into(),
        )),
    }
}

/// Extracts non-empty path segments while rejecting raw traversal or encoded path delimiters.
fn extract_raw_url_path_segments(url: &Url) -> Result<Vec<String>, ExtensionsError> {
    let path = url.path();
    let trimmed = path.trim_matches('/');
    if trimmed.is_empty() {
        return Err(ExtensionsError::SkillRemoteSourceInvalid(
            "Repository URL is missing owner and repository name".into(),
        ));
    }
    let mut segments = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." || seg.contains("..") {
            return Err(ExtensionsError::SkillRemoteSourceInvalid(
                "Repository URL path contains invalid or traversal segments".into(),
            ));
        }
        segments.push(seg.to_string());
    }
    Ok(segments)
}

/// Parses GitHub URL path segments: `[owner, repo]` or `[owner, repo, tree|blob, ref, subpath...]`.
fn parse_github_path(segments: &[String]) -> Result<ParsedRemoteSkillSource, ExtensionsError> {
    if segments.len() < 2 {
        return Err(ExtensionsError::SkillRemoteSourceInvalid(
            "GitHub URL must include owner and repository name".into(),
        ));
    }
    let owner = validate_namespace_segment(&segments[0])?;
    let repo = validate_repo_name(&segments[1])?;
    let (git_ref, subpath) = parse_tree_or_blob_tail(&segments[2..])?;
    Ok(ParsedRemoteSkillSource {
        host: RemoteSkillHost::GitHub,
        namespace: vec![owner],
        repo,
        git_ref,
        subpath,
        skill_id: None,
    })
}

/// Parses GitLab URL path segments supporting nested groups and `/-/tree/<ref>[/<subpath>]`.
fn parse_gitlab_path(segments: &[String]) -> Result<ParsedRemoteSkillSource, ExtensionsError> {
    let (repo_parts, tail) = if let Some(dash_idx) = segments.iter().position(|s| s == "-") {
        (&segments[..dash_idx], &segments[dash_idx + 1..])
    } else if segments.len() >= 4 && matches!(segments[2].as_str(), "tree" | "blob") {
        (&segments[..2], &segments[2..])
    } else {
        (segments, &[][..])
    };

    if repo_parts.len() < 2 || repo_parts.len() > MAX_GITLAB_NAMESPACE_SEGMENTS + 1 {
        return Err(ExtensionsError::SkillRemoteSourceInvalid(
            "GitLab URL must include namespace and repository name".into(),
        ));
    }
    let mut namespace = Vec::with_capacity(repo_parts.len() - 1);
    for seg in &repo_parts[..repo_parts.len() - 1] {
        namespace.push(validate_namespace_segment(seg)?);
    }
    let repo = validate_repo_name(&repo_parts[repo_parts.len() - 1])?;
    let (git_ref, subpath) = parse_tree_or_blob_tail(tail)?;
    Ok(ParsedRemoteSkillSource {
        host: RemoteSkillHost::GitLab,
        namespace,
        repo,
        git_ref,
        subpath,
        skill_id: None,
    })
}

/// Parses an optional `tree/<ref>[/<subpath...>]` or `blob/<ref>/<subpath...>/SKILL.md` URL tail.
fn parse_tree_or_blob_tail(
    tail: &[String],
) -> Result<(Option<String>, Option<Vec<String>>), ExtensionsError> {
    if tail.is_empty() {
        return Ok((None, None));
    }
    match tail[0].as_str() {
        "tree" if tail.len() >= 2 => {
            let git_ref = validate_git_ref(&tail[1])?;
            let subpath = if tail.len() > 2 {
                validate_subpath(&tail[2..].join("/"))?
            } else {
                None
            };
            Ok((Some(git_ref), subpath))
        }
        "blob" if tail.len() >= 3 => {
            let git_ref = validate_git_ref(&tail[1])?;
            let raw_path = &tail[2..];
            if !raw_path
                .last()
                .is_some_and(|last| last.eq_ignore_ascii_case("SKILL.md"))
            {
                return Err(ExtensionsError::SkillRemoteSourceInvalid(
                    "Blob URL must point to a SKILL.md file".into(),
                ));
            }
            let dir_parts = &raw_path[..raw_path.len() - 1];
            let subpath = if dir_parts.is_empty() {
                None
            } else {
                validate_subpath(&dir_parts.join("/"))?
            };
            Ok((Some(git_ref), subpath))
        }
        _ => Err(ExtensionsError::SkillRemoteSourceInvalid(
            "Unsupported repository URL path; link the repository root or a /tree/<ref>/<subpath> directory".into(),
        )),
    }
}

/// Validates a GitHub owner or GitLab namespace segment (`[A-Za-z0-9._-]`, no traversal).
pub fn validate_namespace_segment(raw: &str) -> Result<String, ExtensionsError> {
    reject_unsafe_raw_input("repository owner", raw, MAX_REPO_SEGMENT_LEN)?;
    let bytes = raw.as_bytes();
    let valid = !raw.contains("..")
        && bytes[0].is_ascii_alphanumeric()
        && bytes[bytes.len() - 1].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
    if !valid {
        return Err(ExtensionsError::SkillRemoteSourceInvalid(
            "Repository owner contains invalid characters".into(),
        ));
    }
    Ok(raw.to_string())
}

/// Validates a repository name (stripping one optional trailing `.git` suffix).
pub fn validate_repo_name(raw: &str) -> Result<String, ExtensionsError> {
    let trimmed = raw.strip_suffix(".git").unwrap_or(raw);
    reject_unsafe_raw_input("repository name", trimmed, MAX_REPO_SEGMENT_LEN)?;
    let bytes = trimmed.as_bytes();
    let valid = !trimmed.contains("..")
        && !trimmed.ends_with('.')
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
    if !valid {
        return Err(ExtensionsError::SkillRemoteSourceInvalid(
            "Repository name contains invalid characters".into(),
        ));
    }
    Ok(trimmed.to_string())
}

/// Validates an optional Git branch, tag, or commit ref while blocking traversal and ref injection.
pub fn validate_git_ref(raw: &str) -> Result<String, ExtensionsError> {
    let trimmed = raw.trim();
    reject_unsafe_raw_input("git ref", trimmed, MAX_GIT_REF_LEN)?;
    if trimmed.contains("..")
        || trimmed.contains("//")
        || trimmed.contains("@{")
        || trimmed.starts_with('/')
        || trimmed.ends_with('/')
        || trimmed.starts_with('-')
    {
        return Err(ExtensionsError::SkillRemoteSourceInvalid(
            "Git ref contains traversal or unsafe characters".into(),
        ));
    }
    for segment in trimmed.split('/') {
        let bytes = segment.as_bytes();
        let valid = !segment.is_empty()
            && segment != "."
            && segment != ".."
            && !segment.starts_with('.')
            && !segment.starts_with('-')
            && !segment.ends_with('.')
            && !segment.ends_with(".lock")
            && bytes
                .iter()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
        if !valid {
            return Err(ExtensionsError::SkillRemoteSourceInvalid(
                "Git ref contains an invalid segment".into(),
            ));
        }
    }
    Ok(trimmed.to_string())
}

/// Validates a relative repository subpath into clean directory segments, blocking any traversal.
pub fn validate_subpath(raw: &str) -> Result<Option<Vec<String>>, ExtensionsError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    reject_unsafe_raw_input("subpath", trimmed, MAX_SUBPATH_LEN)?;
    if trimmed.starts_with('/') || trimmed.contains(['\\', ':', '?', '#']) || trimmed.contains("..")
    {
        return Err(ExtensionsError::SkillRemoteSourceInvalid(
            "Skill subpath must be a safe relative path without '..' or drive prefixes".into(),
        ));
    }
    let normalized = trimmed.trim_end_matches('/');
    if normalized.is_empty() {
        return Ok(None);
    }
    let mut parts: Vec<String> = Vec::new();
    for seg in normalized.split('/') {
        if seg.is_empty()
            || seg == "."
            || seg == ".."
            || seg.contains("..")
            || seg.chars().any(char::is_control)
        {
            return Err(ExtensionsError::SkillRemoteSourceInvalid(
                "Skill subpath contains an unsafe or traversal segment".into(),
            ));
        }
        parts.push(seg.to_string());
    }
    if parts
        .last()
        .is_some_and(|last| last.eq_ignore_ascii_case("SKILL.md"))
    {
        parts.pop();
    }
    if parts.is_empty() {
        return Ok(None);
    }
    if parts.len() > MAX_SKILL_DIRECTORY_DEPTH {
        return Err(ExtensionsError::SkillRemoteSourceInvalid(
            "Skill subpath exceeds maximum directory depth".into(),
        ));
    }
    Ok(Some(parts))
}

/// Validates a `skills.sh` skill identifier hint as a single traversal-free identifier.
pub fn validate_skill_id_hint(raw: &str) -> Result<String, ExtensionsError> {
    let trimmed = raw.trim();
    reject_unsafe_raw_input("skill identifier", trimmed, MAX_SKILL_ID_LEN)?;
    if trimmed == "."
        || trimmed == ".."
        || trimmed.contains("..")
        || trimmed.contains(['/', '\\', ':', '?', '#'])
    {
        return Err(ExtensionsError::SkillRemoteSourceInvalid(
            "Skill identifier contains invalid path characters".into(),
        ));
    }
    Ok(trimmed.to_string())
}

/// Rejects empty strings, oversized inputs, control characters, whitespace, backslashes, and
/// percent-encoded traversal sequences (`%2e`, `%2f`, `%5c`, `%00`).
fn reject_unsafe_raw_input(
    field: &str,
    value: &str,
    max_len: usize,
) -> Result<(), ExtensionsError> {
    if value.is_empty() || value.len() > max_len {
        return Err(ExtensionsError::SkillRemoteSourceInvalid(format!(
            "Invalid {field} length"
        )));
    }
    if value
        .chars()
        .any(|ch| ch.is_control() || ch.is_whitespace() || ch == '\\')
    {
        return Err(ExtensionsError::SkillRemoteSourceInvalid(format!(
            "Invalid characters in {field}"
        )));
    }
    let lower = value.to_ascii_lowercase();
    if ["%2e", "%2f", "%5c", "%00"]
        .iter()
        .any(|needle| lower.contains(needle))
    {
        return Err(ExtensionsError::SkillRemoteSourceInvalid(format!(
            "Encoded path traversal is not permitted in {field}"
        )));
    }
    Ok(())
}

/// Extracts a literal `IpAddr` when `url`'s host is an IPv4 or IPv6 address literal.
pub(super) fn extract_literal_ip(url: &Url) -> Option<IpAddr> {
    match url.host()? {
        Host::Ipv4(v4) => Some(IpAddr::V4(v4)),
        Host::Ipv6(v6) => Some(IpAddr::V6(v6)),
        Host::Domain(_) => None,
    }
}
