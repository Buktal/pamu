//! Resolves and validates the desktop auto-updater manifest and artifact endpoints.
//! Enforces HTTPS everywhere except explicit loopback HTTP (`127.0.0.1`, `localhost`, `::1`) overrides.

use pamu_agent_runtime::DEFAULT_UPDATE_ENDPOINT;
use tauri::Url;

/// Environment variable overriding the default GitHub Releases `latest.json` endpoint.
pub const UPDATE_ENDPOINT_ENV_VAR: &str = "PAMU_UPDATE_ENDPOINT";

/// Environment variable explicitly disabling auto-updates on the current host.
pub const DISABLE_AUTO_UPDATE_ENV_VAR: &str = "PAMU_DISABLE_AUTO_UPDATE";

/// Validated update manifest endpoint alongside override and transport classification flags.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedEndpoint {
    pub url: Url,
    pub overridden: bool,
    pub is_loopback: bool,
}

/// Controlled validation error returned when an update manifest or artifact URL violates transport rules.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EndpointValidationError {
    MalformedUrl,
    EmbeddedCredentials,
    InsecureOrUnsupportedScheme,
}

impl EndpointValidationError {
    /// Returns a controlled user-facing summary without echoing potentially sensitive URLs.
    pub fn summary(self) -> &'static str {
        match self {
            Self::MalformedUrl => "更新源地址格式无效",
            Self::EmbeddedCredentials => "更新源地址不允许包含内嵌凭据",
            Self::InsecureOrUnsupportedScheme => {
                "PAMU_UPDATE_ENDPOINT 仅允许 https:// 或本机回环 http:// 地址"
            }
        }
    }
}

/// Returns whether auto-updates have been explicitly disabled through `PAMU_DISABLE_AUTO_UPDATE`.
pub fn is_auto_update_disabled_by_env() -> bool {
    is_disabled_env_value(std::env::var(DISABLE_AUTO_UPDATE_ENV_VAR).ok().as_deref())
}

/// Evaluates whether a raw disable-flag value explicitly disables auto-updates.
pub fn is_disabled_env_value(raw: Option<&str>) -> bool {
    raw.map(str::trim).is_some_and(|value| {
        value == "1" || value.eq_ignore_ascii_case("true") || value.eq_ignore_ascii_case("yes")
    })
}

/// Resolves the active updater manifest endpoint from `PAMU_UPDATE_ENDPOINT` or the default GitHub Releases URL.
pub fn resolve_endpoint() -> Result<ResolvedEndpoint, EndpointValidationError> {
    let raw = std::env::var(UPDATE_ENDPOINT_ENV_VAR).ok();
    resolve_endpoint_from_raw(raw.as_deref())
}

/// Validates an optional raw endpoint override or falls back to `DEFAULT_UPDATE_ENDPOINT`.
pub fn resolve_endpoint_from_raw(
    raw: Option<&str>,
) -> Result<ResolvedEndpoint, EndpointValidationError> {
    let Some(trimmed) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        let url = Url::parse(DEFAULT_UPDATE_ENDPOINT)
            .map_err(|_| EndpointValidationError::MalformedUrl)?;
        return Ok(ResolvedEndpoint {
            url,
            overridden: false,
            is_loopback: false,
        });
    };

    let (url, is_loopback) = validate_endpoint_url(trimmed)?;
    Ok(ResolvedEndpoint {
        url,
        overridden: true,
        is_loopback,
    })
}

/// Validates a manifest endpoint URL, permitting only `https://` or loopback `http://` without credentials.
pub fn validate_endpoint_url(raw: &str) -> Result<(Url, bool), EndpointValidationError> {
    let url = Url::parse(raw.trim()).map_err(|_| EndpointValidationError::MalformedUrl)?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(EndpointValidationError::EmbeddedCredentials);
    }

    match url.scheme() {
        "https" => {
            if url.host().is_none() {
                return Err(EndpointValidationError::MalformedUrl);
            }
            Ok((url, false))
        }
        "http" => {
            if is_loopback_host(&url) {
                Ok((url, true))
            } else {
                Err(EndpointValidationError::InsecureOrUnsupportedScheme)
            }
        }
        _ => Err(EndpointValidationError::InsecureOrUnsupportedScheme),
    }
}

/// Validates an artifact download URL announced inside a manifest against the endpoint's transport policy.
pub fn validate_download_url(
    url: &Url,
    allow_loopback_http: bool,
) -> Result<(), EndpointValidationError> {
    if !url.username().is_empty() || url.password().is_some() {
        return Err(EndpointValidationError::EmbeddedCredentials);
    }

    match url.scheme() {
        "https" => {
            if url.host().is_none() {
                return Err(EndpointValidationError::MalformedUrl);
            }
            Ok(())
        }
        "http" if allow_loopback_http && is_loopback_host(url) => Ok(()),
        _ => Err(EndpointValidationError::InsecureOrUnsupportedScheme),
    }
}

/// Returns whether a parsed URL targets the local loopback interface (`localhost`, `127.0.0.0/8`, or `::1`).
fn is_loopback_host(url: &Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    let trimmed = host.trim_start_matches('[').trim_end_matches(']');
    trimmed
        .parse::<std::net::IpAddr>()
        .is_ok_and(|ip| ip.is_loopback())
}
