//! SSRF URL validation, DNS-rebinding protection, no-redirect HTTP client construction,
//! bounded response reading, and credential-redacted transport error classification.

use std::{
    error::Error as _,
    fmt,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    sync::Arc,
    time::Duration,
};

use pamu_platform::http::{
    BoundedHttpError, build_no_redirect_http_client_with_dns_resolver, is_loopback_url,
    read_bounded_response,
};
use pamu_provider_api::redaction::redact_secrets_with_values;
use reqwest::{Client, Response};
use url::{Host, Url};

use super::resolve::ApiEndpointError;

/// Bounded timeout for one API-key endpoint connection or model-list probe.
pub(super) const API_ENDPOINT_PROBE_TIMEOUT: Duration = Duration::from_secs(10);

/// Maximum response body size read from any model-discovery endpoint (2 MiB).
pub(super) const API_ENDPOINT_MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;

/// Returns true when `ip` is link-local, unspecified, or a cloud-metadata SSRF target,
/// while keeping loopback and RFC 1918 private LAN addresses allowed for local inference servers.
pub(super) fn is_blocked_api_ip(ip: IpAddr) -> bool {
    const ALIBABA_IMDS_V4: Ipv4Addr = Ipv4Addr::new(100, 100, 100, 200);
    const AZURE_WIRESERVER_V4: Ipv4Addr = Ipv4Addr::new(168, 63, 129, 16);
    const AWS_IMDS_V6: Ipv6Addr = Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254);

    match ip {
        IpAddr::V4(v4) => {
            v4.octets()[0] == 0
                || v4.is_link_local()
                || v4 == ALIBABA_IMDS_V4
                || v4 == AZURE_WIRESERVER_V4
        }
        IpAddr::V6(v6) => {
            if v6.is_unspecified() || v6.is_unicast_link_local() || v6 == AWS_IMDS_V6 {
                return true;
            }
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_blocked_api_ip(IpAddr::V4(mapped));
            }
            if !v6.is_loopback()
                && let Some(compat) = v6.to_ipv4()
            {
                return is_blocked_api_ip(IpAddr::V4(compat));
            }
            is_blocked_embedded_ipv6(v6)
        }
    }
}

/// Checks IPv4-embedding IPv6 transition prefixes (RFC 2765, NAT64, 6to4, Teredo) against SSRF rules.
fn is_blocked_embedded_ipv6(v6: Ipv6Addr) -> bool {
    let segs = v6.segments();
    // RFC 2765 IPv4-translated IPv6 prefix (`::ffff:0:0:0/96`).
    if segs[0..4] == [0, 0, 0, 0] && segs[4] == 0xffff && segs[5] == 0 {
        let embedded = Ipv4Addr::from(((segs[6] as u32) << 16) | (segs[7] as u32));
        return is_blocked_api_ip(IpAddr::V4(embedded));
    }
    // RFC 6052 well-known NAT64 prefix (`64:ff9b::/96`).
    if segs[0] == 0x0064
        && segs[1] == 0xff9b
        && segs[2] == 0
        && segs[3] == 0
        && segs[4] == 0
        && segs[5] == 0
    {
        let embedded = Ipv4Addr::from(((segs[6] as u32) << 16) | (segs[7] as u32));
        return is_blocked_api_ip(IpAddr::V4(embedded));
    }
    // RFC 8215 local-use NAT64 prefix (`64:ff9b:1::/48`).
    if segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2] == 0x0001 {
        return true;
    }
    // 6to4 prefix (`2002::/16`) embeds an IPv4 address in segments 1..=2.
    if segs[0] == 0x2002 {
        let embedded = Ipv4Addr::from(((segs[1] as u32) << 16) | (segs[2] as u32));
        return is_blocked_api_ip(IpAddr::V4(embedded));
    }
    // Teredo prefix (`2001:0000::/32`) embeds server IPv4 in 2..=3 and inverted client IPv4 in 6..=7.
    if segs[0] == 0x2001 && segs[1] == 0x0000 {
        let server = Ipv4Addr::from(((segs[2] as u32) << 16) | (segs[3] as u32));
        let client = Ipv4Addr::from(!(((segs[6] as u32) << 16) | (segs[7] as u32)));
        return is_blocked_api_ip(IpAddr::V4(server)) || is_blocked_api_ip(IpAddr::V4(client));
    }
    false
}

/// Validates an API Base URL (http/https only, non-empty host, no control chars, userinfo, query,
/// fragment, unspecified/link-local/IMDS IPs, or well-known cloud metadata hostnames).
pub fn validate_api_base_url(raw: &str) -> Result<Url, ApiEndpointError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed
            .chars()
            .any(|ch| ch.is_ascii_control() || ch.is_whitespace())
    {
        return Err(ApiEndpointError::InvalidBaseUrl);
    }
    let parsed = Url::parse(trimmed).map_err(|_| ApiEndpointError::InvalidBaseUrl)?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(ApiEndpointError::InvalidBaseUrl);
    }
    if !parsed.has_host() || parsed.host_str().is_none_or(str::is_empty) {
        return Err(ApiEndpointError::InvalidBaseUrl);
    }
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(ApiEndpointError::InvalidBaseUrl);
    }
    match parsed.host() {
        Some(Host::Ipv4(v4)) if is_blocked_api_ip(IpAddr::V4(v4)) => {
            return Err(ApiEndpointError::InvalidBaseUrl);
        }
        Some(Host::Ipv6(v6)) if is_blocked_api_ip(IpAddr::V6(v6)) => {
            return Err(ApiEndpointError::InvalidBaseUrl);
        }
        Some(Host::Domain(domain)) => {
            let lower = domain.trim_end_matches('.').to_ascii_lowercase();
            if matches!(
                lower.as_str(),
                "metadata.google.internal" | "metadata.goog" | "metadata.azure.internal"
            ) {
                return Err(ApiEndpointError::InvalidBaseUrl);
            }
        }
        _ => {}
    }
    Ok(parsed)
}

/// Sentinel error surfaced by `SafeApiEndpointDnsResolver` when DNS returns a blocked SSRF address.
#[derive(Debug)]
struct BlockedApiEndpointIpError;

impl fmt::Display for BlockedApiEndpointIpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("resolved endpoint IP address is blocked")
    }
}

impl std::error::Error for BlockedApiEndpointIpError {}

/// DNS resolver validating every resolved IP against `is_blocked_api_ip` at connect time to prevent
/// DNS rebinding TOCTOU. Note: when a user-configured HTTP/SOCKS proxy resolves DNS remotely,
/// `validate_api_base_url` still guards literal IPs and known cloud metadata hostnames.
struct SafeApiEndpointDnsResolver;

impl reqwest::dns::Resolve for SafeApiEndpointDnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_string();
        Box::pin(async move {
            let addrs: Vec<SocketAddr> = tokio::time::timeout(
                Duration::from_secs(2),
                tokio::net::lookup_host((host.as_str(), 0)),
            )
            .await
            .map_err(|_| -> Box<dyn std::error::Error + Send + Sync> {
                Box::new(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "DNS resolution timed out",
                ))
            })?
            .map_err(|err| -> Box<dyn std::error::Error + Send + Sync> { Box::new(err) })?
            .collect();
            if addrs.is_empty() {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "DNS resolution returned no addresses",
                ))
                    as Box<dyn std::error::Error + Send + Sync>);
            }
            if addrs.iter().any(|addr| is_blocked_api_ip(addr.ip())) {
                return Err(
                    Box::new(BlockedApiEndpointIpError) as Box<dyn std::error::Error + Send + Sync>
                );
            }
            let iter: reqwest::dns::Addrs = Box::new(addrs.into_iter());
            Ok(iter)
        })
    }
}

/// Builds a no-redirect probe HTTP client with Pamu's standard `User-Agent` and SSRF-safe DNS.
pub(super) fn build_probe_http_client(
    target_url: &Url,
    connect_timeout: Duration,
) -> Result<Client, ApiEndpointError> {
    build_no_redirect_http_client_with_dns_resolver(
        is_loopback_url(target_url),
        connect_timeout,
        Arc::new(SafeApiEndpointDnsResolver),
    )
    .map_err(|_| ApiEndpointError::ConnectFailed)
}

/// Reads an HTTP response body within `remaining` timeout and the 2 MiB hard response size cap.
pub(super) async fn read_bounded_probe_body(
    response: Response,
    remaining: Duration,
) -> Result<Vec<u8>, ApiEndpointError> {
    tokio::time::timeout(
        remaining,
        read_bounded_response(response, API_ENDPOINT_MAX_RESPONSE_BYTES),
    )
    .await
    .map_err(|_| ApiEndpointError::Timeout)?
    .map_err(|err| match err {
        BoundedHttpError::Timeout => ApiEndpointError::Timeout,
        BoundedHttpError::TooLarge { .. } => ApiEndpointError::ResponseTooLarge,
        BoundedHttpError::HttpStatus(code) => ApiEndpointError::HttpStatus(code),
        BoundedHttpError::Request(_) | BoundedHttpError::Stream(_) => {
            ApiEndpointError::ConnectFailed
        }
    })
}

/// Classifies a `reqwest::Error` into a secret-free `ApiEndpointError`, logging a redacted diagnostic.
pub(super) fn classify_reqwest_error(
    error: &reqwest::Error,
    api_key: &str,
    secret_values: &[String],
) -> ApiEndpointError {
    let mut source = error.source();
    while let Some(err) = source {
        if err.is::<BlockedApiEndpointIpError>() {
            return ApiEndpointError::InvalidBaseUrl;
        }
        source = err.source();
    }
    let mut secrets = secret_values.to_vec();
    if !api_key.is_empty() {
        secrets.push(api_key.to_string());
    }
    let scrubbed = redact_secrets_with_values(&error.to_string(), &secrets);
    log::debug!("api endpoint probe failed: {scrubbed}");
    if error.is_timeout() {
        ApiEndpointError::Timeout
    } else {
        ApiEndpointError::ConnectFailed
    }
}
