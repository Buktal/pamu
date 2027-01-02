//! Controlled public skills directory search (`skills.sh`) with `PAMU_SKILLS_REGISTRY_URL`
//! override, 15 s request timeout, 2 MiB response body cap, and <= 50 validated result cap.

use std::{collections::HashSet, time::Duration};

use pamu_platform::http::is_loopback_url;
use pamu_provider_api::MAX_SKILL_DESCRIPTION_CHARS;
use serde_json::Value;
use url::Url;

use crate::{
    ExtensionsError,
    extensions::{RemoteSkillCatalogItem, SearchRemoteSkillsRequest, SearchRemoteSkillsResult},
    marketplace::validate_https_url,
};

use super::{
    DEFAULT_SKILLS_REGISTRY_URL, SKILLS_REGISTRY_MAX_RESPONSE_BYTES, SKILLS_REGISTRY_MAX_RESULTS,
    SKILLS_REGISTRY_SEARCH_TIMEOUT_MS, SKILLS_REGISTRY_URL_ENV_VAR,
    http::{
        RedirectScope, RemoteErrorKind, RemoteHttpTransport, fetch_bounded_bytes_with_redirects,
        is_blocked_hostname, is_ssrf_blocked_ip,
    },
    source::{
        extract_literal_ip, parse_remote_skill_source, validate_skill_id_hint, validate_subpath,
    },
};

/// Maximum character length permitted for a remote directory search keyword.
const MAX_REGISTRY_SEARCH_QUERY_CHARS: usize = 200;
/// Maximum display name length retained for one catalog entry.
const MAX_CATALOG_NAME_CHARS: usize = 128;

/// Resolved, SSRF-validated skills directory search URL and matching redirect policy.
pub(super) struct ResolvedRegistryEndpoint {
    pub(super) url: Url,
    pub(super) redirect_scope: RedirectScope,
}

/// Resolves the effective directory search endpoint from `override_url` (or `PAMU_SKILLS_REGISTRY_URL`)
/// and constructs the bounded query URL (`?q=...&limit=...`).
pub(super) fn resolve_registry_endpoint(
    raw_override: Option<&str>,
    query: &str,
    limit: usize,
) -> Result<ResolvedRegistryEndpoint, ExtensionsError> {
    let trimmed_override = raw_override.map(str::trim).filter(|s| !s.is_empty());
    let (raw_base, is_overridden) = match trimmed_override {
        Some(url) => (url, true),
        None => (DEFAULT_SKILLS_REGISTRY_URL, false),
    };
    if raw_base
        .chars()
        .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return Err(ExtensionsError::SkillRegistryUnavailable(
            "Skills registry URL contains invalid control or whitespace characters".into(),
        ));
    }
    let mut url = Url::parse(raw_base).map_err(|_| {
        ExtensionsError::SkillRegistryUnavailable("Skills registry URL is invalid".into())
    })?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(ExtensionsError::SkillRemoteTargetBlocked(
            "Skills registry URL must not embed credentials".into(),
        ));
    }
    let host = url
        .host_str()
        .map(|h| h.trim_end_matches('.').to_ascii_lowercase())
        .filter(|h| !h.is_empty())
        .ok_or_else(|| {
            ExtensionsError::SkillRegistryUnavailable(
                "Skills registry URL is missing a host".into(),
            )
        })?;

    let is_loopback = is_loopback_url(&url);
    let allow_loopback_http = is_overridden && is_loopback;
    if allow_loopback_http {
        if !matches!(url.scheme(), "http" | "https") {
            return Err(ExtensionsError::SkillRemoteTargetBlocked(
                "Skills registry URL must use http:// or https://".into(),
            ));
        }
    } else {
        if url.scheme() != "https" {
            return Err(ExtensionsError::SkillRemoteTargetBlocked(
                "Skills registry URL must use https://".into(),
            ));
        }
        if is_blocked_hostname(&host, false) {
            return Err(ExtensionsError::SkillRemoteTargetBlocked(
                "Skills registry hostname is blocked by SSRF policy".into(),
            ));
        }
        if let Some(ip) = extract_literal_ip(&url)
            && is_ssrf_blocked_ip(ip)
        {
            return Err(ExtensionsError::SkillRemoteTargetBlocked(
                "Private or loopback IP address is blocked by SSRF policy".into(),
            ));
        }
    }

    if url.path().is_empty() || url.path() == "/" {
        url.set_path("/api/search");
    }
    url.query_pairs_mut()
        .append_pair("q", query)
        .append_pair("limit", &limit.to_string());

    let port = url.port_or_known_default().unwrap_or(443);
    let redirect_scope = RedirectScope::RegistrySearch {
        scheme: url.scheme().to_string(),
        host,
        port,
        allow_loopback_http,
    };
    Ok(ResolvedRegistryEndpoint {
        url,
        redirect_scope,
    })
}

/// Executes a bounded public skills directory search against `skills.sh` or `PAMU_SKILLS_REGISTRY_URL`.
pub(super) async fn search_skills_directory(
    request: &SearchRemoteSkillsRequest,
    registry_url_override: Option<&str>,
    transport: &dyn RemoteHttpTransport,
) -> Result<SearchRemoteSkillsResult, ExtensionsError> {
    search_skills_directory_with_env(
        request,
        registry_url_override,
        |key| std::env::var(key).ok(),
        transport,
    )
    .await
}

/// Executes a bounded directory search with an injectable environment lookup closure.
pub(super) async fn search_skills_directory_with_env(
    request: &SearchRemoteSkillsRequest,
    registry_url_override: Option<&str>,
    env_lookup: impl FnOnce(&str) -> Option<String>,
    transport: &dyn RemoteHttpTransport,
) -> Result<SearchRemoteSkillsResult, ExtensionsError> {
    let query = request.query.trim();
    if query.is_empty() {
        return Ok(SearchRemoteSkillsResult::default());
    }
    if query.chars().count() > MAX_REGISTRY_SEARCH_QUERY_CHARS
        || query.chars().any(char::is_control)
    {
        return Err(ExtensionsError::SkillRemoteSourceInvalid(
            "Search query is too long or contains control characters".into(),
        ));
    }

    let limit = request
        .limit
        .map(|val| (val as usize).clamp(1, SKILLS_REGISTRY_MAX_RESULTS))
        .unwrap_or(SKILLS_REGISTRY_MAX_RESULTS);
    let env_url = if registry_url_override.is_none() {
        env_lookup(SKILLS_REGISTRY_URL_ENV_VAR)
    } else {
        None
    };
    let resolved =
        resolve_registry_endpoint(registry_url_override.or(env_url.as_deref()), query, limit)?;

    let body = fetch_bounded_bytes_with_redirects(
        resolved.url,
        &resolved.redirect_scope,
        "application/json",
        SKILLS_REGISTRY_MAX_RESPONSE_BYTES,
        Duration::from_millis(SKILLS_REGISTRY_SEARCH_TIMEOUT_MS),
        transport,
        RemoteErrorKind::Registry,
    )
    .await?;

    parse_registry_search_response(query, &body, limit)
}

/// Parses and validates a `skills.sh` JSON search payload under the strict `<= 50` result cap.
pub(super) fn parse_registry_search_response(
    query: &str,
    raw_bytes: &[u8],
    limit: usize,
) -> Result<SearchRemoteSkillsResult, ExtensionsError> {
    if raw_bytes.len() > SKILLS_REGISTRY_MAX_RESPONSE_BYTES {
        return Err(ExtensionsError::SkillRegistryUnavailable(
            "Skills directory response exceeded 2 MiB size cap".into(),
        ));
    }
    let root: Value = serde_json::from_slice(raw_bytes).map_err(|err| {
        ExtensionsError::SkillRegistryUnavailable(format!(
            "Skills directory returned invalid JSON: {err}"
        ))
    })?;
    let raw_items = root
        .get("skills")
        .and_then(Value::as_array)
        .or_else(|| root.get("data").and_then(Value::as_array))
        .or_else(|| root.get("items").and_then(Value::as_array))
        .or_else(|| root.as_array())
        .ok_or_else(|| {
            ExtensionsError::SkillRegistryUnavailable(
                "Skills directory response is missing a results array".into(),
            )
        })?;

    let effective_cap = limit.min(SKILLS_REGISTRY_MAX_RESULTS);
    let mut items = Vec::with_capacity(raw_items.len().min(effective_cap));
    let mut seen = HashSet::new();
    let mut truncated = false;

    for raw in raw_items {
        let Some(item) = parse_catalog_item(raw) else {
            continue;
        };
        let dedup_key = (
            item.source.to_ascii_lowercase(),
            item.skill_id.to_ascii_lowercase(),
            item.subpath
                .as_deref()
                .map(str::to_ascii_lowercase)
                .unwrap_or_default(),
        );
        if !seen.insert(dedup_key) {
            continue;
        }
        if items.len() >= effective_cap {
            truncated = true;
            break;
        }
        items.push(item);
    }

    Ok(SearchRemoteSkillsResult {
        query: query.to_string(),
        items,
        truncated,
    })
}

/// Validates and normalizes one `skills.sh` catalog entry, returning `None` for malformed entries.
fn parse_catalog_item(raw: &Value) -> Option<RemoteSkillCatalogItem> {
    let obj = raw.as_object()?;
    let raw_source = first_non_empty_str(obj, &["source", "installUrl", "repository", "repo"])?;
    let parsed_source = parse_remote_skill_source(raw_source, None, None, None).ok()?;
    let canonical_source = parsed_source.canonical_source();

    let raw_id = first_non_empty_str(obj, &["id"]);
    let raw_skill_id = first_non_empty_str(obj, &["skillId", "slug"])
        .or_else(|| raw_id.and_then(extract_skill_id_from_compound_id))
        .or_else(|| first_non_empty_str(obj, &["name"]))?;
    let skill_id = validate_skill_id_hint(raw_skill_id).ok()?;

    let name = first_non_empty_str(obj, &["name"])
        .map(|s| sanitize_bounded_text(s, MAX_CATALOG_NAME_CHARS))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| skill_id.clone());
    let description = first_non_empty_str(obj, &["description"])
        .map(|s| sanitize_bounded_text(s, MAX_SKILL_DESCRIPTION_CHARS))
        .filter(|s| !s.is_empty());

    let raw_subpath = first_non_empty_str(obj, &["subpath", "path"]);
    let subpath = match raw_subpath {
        Some(path) => validate_subpath(path).ok()?.map(|parts| parts.join("/")),
        None => parsed_source.subpath.map(|parts| parts.join("/")),
    };
    let installs = obj.get("installs").and_then(Value::as_u64);
    let url = first_non_empty_str(obj, &["url"]).and_then(validate_https_url);
    let id = raw_id
        .map(|s| sanitize_bounded_text(s, 256))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("{canonical_source}/{skill_id}"));

    Some(RemoteSkillCatalogItem {
        id,
        skill_id,
        name,
        description,
        source: canonical_source,
        subpath,
        installs,
        url,
    })
}

/// Returns the first trimmed non-empty string field present on `obj` among `keys`.
fn first_non_empty_str<'a>(
    obj: &'a serde_json::Map<String, Value>,
    keys: &[&str],
) -> Option<&'a str> {
    keys.iter()
        .find_map(|key| obj.get(*key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// Extracts the trailing skill identifier from a compound `owner/repo/skill-id` identifier.
fn extract_skill_id_from_compound_id(raw_id: &str) -> Option<&str> {
    let mut parts = raw_id.split('/').filter(|s| !s.is_empty());
    let _owner = parts.next()?;
    let _repo = parts.next()?;
    parts.next_back()
}

/// Strips control characters and caps Unicode scalar count for safe UI display.
fn sanitize_bounded_text(raw: &str, max_chars: usize) -> String {
    raw.trim()
        .chars()
        .filter(|ch| !ch.is_control() || *ch == ' ')
        .take(max_chars)
        .collect::<String>()
        .trim()
        .to_string()
}
