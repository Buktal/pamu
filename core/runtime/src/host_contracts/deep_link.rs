//! Host-independent OS deep-link contracts, strict 3-route URL parser, pre-stat path/bidi/control
//! security validators, diagnostic query/fragment redactor, and canonical MCP thread link builder.

use std::path::Path;

use pamu_platform::paths::is_network_path;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use url::Url;
use uuid::Uuid;

/// Tauri push event channel notifying the main window whenever a validated deep link is enqueued.
pub const DEEP_LINK_RECEIVED_EVENT: &str = "pamu://deep-link-received";

/// Production OS URL scheme registered in `tauri.conf.json`.
pub const DEEP_LINK_RELEASE_SCHEME: &str = "pamu";

/// Isolated development OS URL scheme registered in `tauri.dev.conf.json`.
pub const DEEP_LINK_DEV_SCHEME: &str = "pamu-dev";

/// Active OS URL scheme compiled into the current build profile (`pamu-dev` in debug, `pamu` in release).
pub const ACTIVE_DEEP_LINK_SCHEME: &str = deep_link_scheme_for_build(cfg!(debug_assertions));

/// Maximum UTF-8 byte length accepted for `pamu://new-thread?prompt=...` (8 KiB).
pub const MAX_DEEP_LINK_PROMPT_BYTES: usize = 8 * 1024;

/// Maximum raw URL byte length accepted prior to percent-decoding (accommodates percent-encoded 8 KiB prompts).
pub const MAX_DEEP_LINK_RAW_URL_BYTES: usize = 32 * 1024;

/// Bounded FIFO queue capacity for unacknowledged host deep links (drops oldest on overflow).
pub const MAX_PENDING_DEEP_LINKS: usize = 16;

/// Maximum character count displayed in the `new-thread` confirmation prompt preview.
pub const DEEP_LINK_PREVIEW_MAX_CHARS: usize = 240;

/// Maximum line count displayed in the `new-thread` confirmation prompt preview.
pub const DEEP_LINK_PREVIEW_MAX_LINES: usize = 4;

/// Maximum characters preserved when redacting a malformed deep link for diagnostic logs.
const MAX_REDACTED_DEEP_LINK_LOG_CHARS: usize = 128;

/// Returns the isolated deep-link scheme for a debug (`pamu-dev`) or release (`pamu`) build.
pub const fn deep_link_scheme_for_build(debug_build: bool) -> &'static str {
    if debug_build {
        DEEP_LINK_DEV_SCHEME
    } else {
        DEEP_LINK_RELEASE_SCHEME
    }
}

/// Formats a canonical `pamu://thread/<uuid>` return link for local MCP task responses.
pub fn format_thread_deep_link(thread_id: Uuid) -> String {
    format!("{DEEP_LINK_RELEASE_SCHEME}://thread/{thread_id}")
}

/// Validated workspace selector carried by a `new-thread` deep link.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DeepLinkWorkspaceTarget {
    #[serde(rename_all = "camelCase")]
    WorkspaceId { workspace_id: Uuid },
    #[serde(rename_all = "camelCase")]
    LocalPath { path: String },
}

/// Strictly allowlisted deep-link route accepted by the Pamu desktop host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DeepLinkRoute {
    #[serde(rename_all = "camelCase")]
    WorkspaceOpen { path: String },
    #[serde(rename_all = "camelCase")]
    Thread { thread_id: Uuid },
    #[serde(rename_all = "camelCase")]
    NewThread {
        workspace: DeepLinkWorkspaceTarget,
        prompt: String,
    },
}

/// Monotonically sequenced pending deep-link item handed off via `peek`/`ack` and push wakeup.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PendingDeepLinkEvent {
    pub seq: u64,
    pub route: DeepLinkRoute,
}

/// Typed validation error returned when rejecting an unsafe or unsupported deep-link URL.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum DeepLinkParseError {
    #[error("Deep link URL is empty")]
    EmptyUrl,
    #[error("Deep link URL exceeds the maximum permitted length")]
    UrlTooLong,
    #[error("Deep link contains forbidden control characters")]
    InvalidCharacters,
    #[error("Deep link contains forbidden Unicode bidirectional control characters")]
    UnicodeBidiNotAllowed,
    #[error("Deep link URL syntax is invalid")]
    InvalidUrl,
    #[error("Deep link scheme does not match this Pamu build")]
    UnsupportedScheme,
    #[error("Deep link route or query parameters are not supported")]
    UnknownRoute,
    #[error("Deep link thread identifier must be a valid UUID")]
    InvalidThreadId,
    #[error("Deep link path parameter is missing or empty")]
    MissingPath,
    #[error("Deep link path must be an absolute local path")]
    NotAbsolutePath,
    #[error("Network, UNC, SMB, device, or automounter paths are forbidden in deep links")]
    NetworkPath,
    #[error("Relative '..' path traversal segments are forbidden in deep links")]
    RelativeTraversal,
    #[error("Deep link prompt exceeds the 8 KiB maximum limit")]
    PromptTooLarge,
}

/// Returns whether `ch` is a Unicode bidirectional formatting/spoofing control character
/// (`U+061C`, `U+200E`, `U+200F`, `U+202A..=U+202E`, `U+2066..=U+2069`).
pub const fn is_unicode_bidi_char(ch: char) -> bool {
    matches!(
        ch,
        '\u{061C}' | '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'
    )
}

/// Returns whether `text` contains any Unicode bidirectional control character.
pub fn contains_unicode_bidi_char(text: &str) -> bool {
    text.chars().any(is_unicode_bidi_char)
}

/// Removes all Unicode bidirectional control characters from `text`.
pub fn strip_unicode_bidi_chars(text: &str) -> String {
    text.chars()
        .filter(|ch| !is_unicode_bidi_char(*ch))
        .collect()
}

/// Returns whether `raw` targets a UNC/SMB share, Windows device/verbatim namespace, or Unix
/// automounter `/net` path (ASCII case-insensitive for case-insensitive macOS APFS) before `stat`.
pub fn is_pre_stat_network_path(raw: &str) -> bool {
    if raw.starts_with("\\\\")
        || raw.starts_with("//")
        || raw.starts_with("\\/")
        || raw.starts_with("/\\")
    {
        return true;
    }
    if let Some(rest) = raw
        .as_bytes()
        .get(..4)
        .filter(|prefix| prefix.eq_ignore_ascii_case(b"/net"))
        .map(|_| &raw[4..])
        && (rest.is_empty() || rest.starts_with('/') || rest.starts_with('\\'))
    {
        return true;
    }
    is_network_path(Path::new(raw))
}

/// Returns whether `raw` targets a UNC/SMB share, Windows device/verbatim namespace, or Unix `/net`.
pub fn is_deep_link_network_path(raw: &str) -> bool {
    is_pre_stat_network_path(raw)
}

/// Returns whether `raw` uses valid POSIX (`/abs/...`) or Windows drive (`C:\...` / `C:/...`) syntax.
fn is_supported_absolute_local_path(raw: &str) -> bool {
    if raw.starts_with('/') {
        return true;
    }
    let bytes = raw.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
}

/// Validates a deep-link local filesystem path BEFORE performing any filesystem `stat` syscall.
/// Strictly blocks empty strings, control chars, Unicode bidi chars, UNC/SMB/device/`/net/` paths,
/// `..` relative traversal segments, and non-absolute paths.
pub fn validate_deep_link_local_path_pre_stat(raw: &str) -> Result<String, DeepLinkParseError> {
    if raw.trim().is_empty() {
        return Err(DeepLinkParseError::MissingPath);
    }
    if raw.chars().any(char::is_control) {
        return Err(DeepLinkParseError::InvalidCharacters);
    }
    if contains_unicode_bidi_char(raw) {
        return Err(DeepLinkParseError::UnicodeBidiNotAllowed);
    }
    if is_pre_stat_network_path(raw) {
        return Err(DeepLinkParseError::NetworkPath);
    }
    if raw.split(['/', '\\']).any(|segment| segment == "..") {
        return Err(DeepLinkParseError::RelativeTraversal);
    }
    if !is_supported_absolute_local_path(raw) {
        return Err(DeepLinkParseError::NotAbsolutePath);
    }
    Ok(raw.to_string())
}

/// Parses and validates an incoming OS deep-link URL against `expected_scheme`, enforcing all
/// pre-stat path/bidi/control/prompt bounds and restricting routes strictly to `workspace/open`,
/// `thread/<uuid>`, and `new-thread`.
pub fn parse_deep_link_url(
    raw_url: &str,
    expected_scheme: &str,
) -> Result<DeepLinkRoute, DeepLinkParseError> {
    if raw_url.is_empty() {
        return Err(DeepLinkParseError::EmptyUrl);
    }
    if raw_url.len() > MAX_DEEP_LINK_RAW_URL_BYTES {
        return Err(DeepLinkParseError::UrlTooLong);
    }
    if raw_url.chars().any(char::is_control) {
        return Err(DeepLinkParseError::InvalidCharacters);
    }

    let parsed = Url::parse(raw_url).map_err(|_| DeepLinkParseError::InvalidUrl)?;
    if !parsed.scheme().eq_ignore_ascii_case(expected_scheme) {
        return Err(DeepLinkParseError::UnsupportedScheme);
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.port().is_some() {
        return Err(DeepLinkParseError::UnknownRoute);
    }

    let host = parsed.host_str().map(str::to_ascii_lowercase);
    match (host.as_deref(), parsed.path()) {
        (Some("workspace"), "/open") => parse_workspace_open_route(&parsed),
        (Some("thread"), path) => parse_thread_route(&parsed, path),
        (Some("new-thread"), "" | "/") => parse_new_thread_route(&parsed),
        _ => Err(DeepLinkParseError::UnknownRoute),
    }
}

/// Parses `pamu://workspace/open?path=<local_abs_path>` with strict query allowlist and pre-stat checks.
fn parse_workspace_open_route(parsed: &Url) -> Result<DeepLinkRoute, DeepLinkParseError> {
    let mut path_param: Option<String> = None;
    for (key, value) in parsed.query_pairs() {
        if key != "path" || path_param.is_some() {
            return Err(DeepLinkParseError::UnknownRoute);
        }
        path_param = Some(value.into_owned());
    }
    let raw_path = path_param.ok_or(DeepLinkParseError::MissingPath)?;
    let validated_path = validate_deep_link_local_path_pre_stat(&raw_path)?;
    Ok(DeepLinkRoute::WorkspaceOpen {
        path: validated_path,
    })
}

/// Parses `pamu://thread/<uuid>` rejecting extra path segments, query parameters, and invalid UUIDs.
fn parse_thread_route(parsed: &Url, raw_path: &str) -> Result<DeepLinkRoute, DeepLinkParseError> {
    if parsed.query().is_some() {
        return Err(DeepLinkParseError::UnknownRoute);
    }
    let segment = raw_path
        .strip_prefix('/')
        .ok_or(DeepLinkParseError::UnknownRoute)?;
    if segment.is_empty() || segment.contains('/') {
        return Err(DeepLinkParseError::UnknownRoute);
    }
    if segment.chars().any(char::is_control) {
        return Err(DeepLinkParseError::InvalidCharacters);
    }
    if contains_unicode_bidi_char(segment) {
        return Err(DeepLinkParseError::UnicodeBidiNotAllowed);
    }
    let thread_id = Uuid::parse_str(segment).map_err(|_| DeepLinkParseError::InvalidThreadId)?;
    Ok(DeepLinkRoute::Thread { thread_id })
}

/// Parses `pamu://new-thread?workspace=<uuid_or_abs_path>&prompt=<text>`, enforcing `<= 8 KiB`
/// prompt limits, pre-stat workspace path validation, and Unicode bidi stripping on the prompt.
fn parse_new_thread_route(parsed: &Url) -> Result<DeepLinkRoute, DeepLinkParseError> {
    let mut workspace_param: Option<String> = None;
    let mut prompt_param: Option<String> = None;
    for (key, value) in parsed.query_pairs() {
        match key.as_ref() {
            "workspace" if workspace_param.is_none() => {
                workspace_param = Some(value.into_owned());
            }
            "prompt" if prompt_param.is_none() => {
                prompt_param = Some(value.into_owned());
            }
            _ => return Err(DeepLinkParseError::UnknownRoute),
        }
    }

    let raw_workspace = workspace_param.ok_or(DeepLinkParseError::MissingPath)?;
    let workspace = parse_workspace_target(&raw_workspace)?;

    let raw_prompt = prompt_param.unwrap_or_default();
    if raw_prompt.len() > MAX_DEEP_LINK_PROMPT_BYTES {
        return Err(DeepLinkParseError::PromptTooLarge);
    }
    if raw_prompt
        .chars()
        .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\r' | '\t'))
    {
        return Err(DeepLinkParseError::InvalidCharacters);
    }
    let normalized_newlines = raw_prompt.replace("\r\n", "\n").replace('\r', "\n");
    let sanitized_prompt = strip_unicode_bidi_chars(&normalized_newlines);
    Ok(DeepLinkRoute::NewThread {
        workspace,
        prompt: sanitized_prompt,
    })
}

/// Validates a `new-thread` `workspace` query value as either a workspace UUID or pre-stat-safe local path.
fn parse_workspace_target(raw: &str) -> Result<DeepLinkWorkspaceTarget, DeepLinkParseError> {
    if raw.trim().is_empty() {
        return Err(DeepLinkParseError::MissingPath);
    }
    if raw.chars().any(char::is_control) {
        return Err(DeepLinkParseError::InvalidCharacters);
    }
    if contains_unicode_bidi_char(raw) {
        return Err(DeepLinkParseError::UnicodeBidiNotAllowed);
    }
    if let Ok(workspace_id) = Uuid::parse_str(raw) {
        return Ok(DeepLinkWorkspaceTarget::WorkspaceId { workspace_id });
    }
    let path = validate_deep_link_local_path_pre_stat(raw)?;
    Ok(DeepLinkWorkspaceTarget::LocalPath { path })
}

/// Strips `?query`, `#fragment`, userinfo, and control/bidi characters from a raw deep-link URL so
/// diagnostic logs record strictly scheme + route path and never user prompts or local paths.
pub fn redact_deep_link_for_log(raw: &str) -> String {
    if let Ok(parsed) = Url::parse(raw) {
        let mut out = format!("{}://", parsed.scheme());
        if let Some(host) = parsed.host_str() {
            out.push_str(host);
        }
        let path = parsed.path();
        if path != "/" {
            out.push_str(path);
        }
        return sanitize_log_fragment(&out);
    }
    let stripped = raw.split(['?', '#']).next().unwrap_or("");
    sanitize_log_fragment(stripped)
}

/// Strips control/bidi chars, scrubs registered secrets, and bounds a redacted deep-link log string.
fn sanitize_log_fragment(value: &str) -> String {
    let cleaned: String = value
        .chars()
        .filter(|ch| !ch.is_control() && !is_unicode_bidi_char(*ch))
        .take(MAX_REDACTED_DEEP_LINK_LOG_CHARS)
        .collect();
    crate::redaction::redact_secrets(&cleaned)
}

/// Builds a bidi-stripped confirmation preview bounded to `<= 240` chars and `<= 4` lines,
/// returning `(preview_text, was_truncated)`.
pub fn build_deep_link_prompt_preview(prompt: &str) -> (String, bool) {
    let normalized = strip_unicode_bidi_chars(&prompt.replace("\r\n", "\n").replace('\r', "\n"));
    let mut lines = Vec::new();
    let mut line_truncated = false;
    for (idx, line) in normalized.split('\n').enumerate() {
        if idx >= DEEP_LINK_PREVIEW_MAX_LINES {
            line_truncated = true;
            break;
        }
        lines.push(line);
    }
    let joined = lines.join("\n");
    let char_count = joined.chars().count();
    if char_count > DEEP_LINK_PREVIEW_MAX_CHARS {
        let clipped: String = joined.chars().take(DEEP_LINK_PREVIEW_MAX_CHARS).collect();
        return (clipped, true);
    }
    (joined, line_truncated)
}
