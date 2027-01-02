//! Strict parser for GitHub Pull Request and GitLab Merge Request references accepted by
//! PR/MR checkout: `#123` (GitHub/GHE), `!45` (GitLab), plain positive integers (inferred from
//! the workspace repository forge), and full HTTP/HTTPS PR or MR URLs (including self-hosted
//! domains, explicit HTTP/HTTPS ports, and nested GitLab subgroups).

use crate::PullRequestError;

/// Maximum accepted character length for a user-entered PR/MR reference or URL.
pub const MAX_PR_REFERENCE_CHARS: usize = 2_048;

/// Platform hint conveyed syntactically by a PR/MR reference (`#` / `/pull/` vs `!` / `/merge_requests/`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PullRequestRefForgeHint {
    GitHub,
    GitLab,
    Auto,
}

/// Validated, normalized Pull Request / Merge Request reference parsed from user input.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ParsedPullRequestRef {
    Number {
        number: u64,
        forge_hint: PullRequestRefForgeHint,
    },
    Url {
        host: String,
        repository_key: String,
        number: u64,
        forge_hint: PullRequestRefForgeHint,
    },
}

impl ParsedPullRequestRef {
    /// Returns the positive PR/MR numeric identifier carried by this reference.
    pub const fn number(&self) -> u64 {
        match self {
            Self::Number { number, .. } | Self::Url { number, .. } => *number,
        }
    }

    /// Returns the syntactic forge hint extracted from the shorthand prefix or URL structure.
    pub const fn forge_hint(&self) -> PullRequestRefForgeHint {
        match self {
            Self::Number { forge_hint, .. } | Self::Url { forge_hint, .. } => *forge_hint,
        }
    }
}

/// Parses a PR/MR shorthand (`#123`, `!45`, `123`) or full HTTP/HTTPS GitHub PR / GitLab MR URL.
pub fn parse_pull_request_reference(raw: &str) -> Result<ParsedPullRequestRef, PullRequestError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_PR_REFERENCE_CHARS
        || trimmed
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return Err(PullRequestError::InvalidReference);
    }

    if let Some(rest) = trimmed.strip_prefix('#') {
        let number = parse_positive_pr_number(rest)?;
        return Ok(ParsedPullRequestRef::Number {
            number,
            forge_hint: PullRequestRefForgeHint::GitHub,
        });
    }
    if let Some(rest) = trimmed.strip_prefix('!') {
        let number = parse_positive_pr_number(rest)?;
        return Ok(ParsedPullRequestRef::Number {
            number,
            forge_hint: PullRequestRefForgeHint::GitLab,
        });
    }
    if trimmed.bytes().all(|b| b.is_ascii_digit()) {
        let number = parse_positive_pr_number(trimmed)?;
        return Ok(ParsedPullRequestRef::Number {
            number,
            forge_hint: PullRequestRefForgeHint::Auto,
        });
    }

    parse_pull_request_url(trimmed)
}

/// Parses a strictly positive ASCII decimal PR/MR number.
fn parse_positive_pr_number(raw: &str) -> Result<u64, PullRequestError> {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(PullRequestError::InvalidReference);
    }
    let number = raw
        .parse::<u64>()
        .map_err(|_| PullRequestError::InvalidReference)?;
    if number == 0 {
        return Err(PullRequestError::InvalidReference);
    }
    Ok(number)
}

/// Parses a full HTTP/HTTPS GitHub PR or GitLab MR URL (supporting ported hosts and nested subgroups).
fn parse_pull_request_url(raw: &str) -> Result<ParsedPullRequestRef, PullRequestError> {
    let parsed = url::Url::parse(raw).map_err(|_| PullRequestError::InvalidReference)?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(PullRequestError::InvalidReference);
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(PullRequestError::InvalidReference);
    }

    let raw_host = parsed
        .host_str()
        .ok_or(PullRequestError::InvalidReference)?
        .to_ascii_lowercase();
    let bare_host = raw_host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    if bare_host.is_empty() {
        return Err(PullRequestError::InvalidReference);
    }
    let host = match parsed.port() {
        Some(port) => {
            if raw_host.starts_with('[') && raw_host.ends_with(']') {
                format!("{raw_host}:{port}")
            } else {
                format!("{bare_host}:{port}")
            }
        }
        None => bare_host,
    };

    let segments: Vec<&str> = parsed
        .path()
        .split('/')
        .filter(|seg| !seg.is_empty())
        .collect();
    if segments.iter().any(|seg| *seg == "." || *seg == "..") {
        return Err(PullRequestError::InvalidReference);
    }

    // Modern GitLab MR URL: `/<group>[/<subgroup>...]/<project>/-/merge_requests/<iid>[/...]`
    if let Some(dash_idx) = segments.iter().position(|seg| *seg == "-") {
        if dash_idx >= 2
            && segments.get(dash_idx + 1) == Some(&"merge_requests")
            && let Some(num_seg) = segments.get(dash_idx + 2)
        {
            let number = parse_positive_pr_number(num_seg)?;
            let repository_key = validate_repo_segments(&segments[..dash_idx])?;
            return Ok(ParsedPullRequestRef::Url {
                host,
                repository_key,
                number,
                forge_hint: PullRequestRefForgeHint::GitLab,
            });
        }
        return Err(PullRequestError::InvalidReference);
    }

    // GitHub / GitHub Enterprise PR URL: `/<owner>/<repo>/pull/<num>[/...]`
    if segments.len() >= 4 && segments[2] == "pull" {
        let number = parse_positive_pr_number(segments[3])?;
        let repository_key = validate_repo_segments(&segments[..2])?;
        return Ok(ParsedPullRequestRef::Url {
            host,
            repository_key,
            number,
            forge_hint: PullRequestRefForgeHint::GitHub,
        });
    }

    // Legacy GitLab MR URL without `/-/`: `/<group>[/<subgroup>...]/<project>/merge_requests/<iid>[/...]`
    if let Some(mr_idx) = segments.iter().position(|seg| *seg == "merge_requests")
        && mr_idx >= 2
        && let Some(num_seg) = segments.get(mr_idx + 1)
    {
        let number = parse_positive_pr_number(num_seg)?;
        let repository_key = validate_repo_segments(&segments[..mr_idx])?;
        return Ok(ParsedPullRequestRef::Url {
            host,
            repository_key,
            number,
            forge_hint: PullRequestRefForgeHint::GitLab,
        });
    }

    Err(PullRequestError::InvalidReference)
}

/// Validates and joins repository owner/group/project path segments, stripping an optional `.git` suffix.
fn validate_repo_segments(segments: &[&str]) -> Result<String, PullRequestError> {
    if segments.len() < 2 {
        return Err(PullRequestError::InvalidReference);
    }
    let mut normalized = Vec::with_capacity(segments.len());
    for (idx, seg) in segments.iter().enumerate() {
        let mut clean = *seg;
        if idx + 1 == segments.len()
            && clean.len() > 4
            && clean[clean.len() - 4..].eq_ignore_ascii_case(".git")
        {
            clean = &clean[..clean.len() - 4];
        }
        if clean.is_empty()
            || clean == "."
            || clean == ".."
            || clean.starts_with('-')
            || !clean
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        {
            return Err(PullRequestError::InvalidReference);
        }
        normalized.push(clean);
    }
    Ok(normalized.join("/"))
}
