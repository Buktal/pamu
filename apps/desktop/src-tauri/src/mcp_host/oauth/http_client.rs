//! `rmcp::transport::auth::OAuthHttpClient` adapter enforcing connect-time DNS IP validation
//! (`OAuthAddressDnsResolver`), effective outbound proxy host exemption (`Custom` and `System`
//! modes), manual `GET`/`HEAD` redirect handling up to 5 hops with per-hop address policy checks
//! and cross-origin `Authorization`/`Cookie` stripping, and a 1 MiB response body cap.

use std::{io, net::SocketAddr, sync::Arc, time::Duration};

use http::header;
use hyper_util::client::proxy::matcher::Matcher as ProxyMatcher;
use pamu_agent_runtime::extensions::is_same_origin;
use pamu_platform::http::{
    OutboundProxyConfig, OutboundProxyMode, build_no_redirect_http_client_with_dns_resolver,
    current_outbound_proxy, is_loopback_url, merge_loopback_no_proxy, normalize_custom_proxy_url,
    read_bounded_response, resolve_effective_system_proxy_url,
};
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use rmcp::transport::auth::{
    OAuthAddressPolicy, OAuthHttpClient, OAuthHttpClientError, OAuthHttpClientFuture,
    OAuthHttpRedirectPolicy, OAuthHttpRequest,
};

/// Maximum OAuth discovery/registration/token HTTP response size accepted into memory (1 MiB).
const MAX_OAUTH_RESPONSE_BYTES: usize = 1024 * 1024;

/// Default timeout applied to outbound OAuth HTTP requests when the SDK omits one.
const DEFAULT_OAUTH_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Maximum manual `GET`/`HEAD` redirect hops followed for outbound OAuth requests.
pub(crate) const MAX_OAUTH_REDIRECTS: usize = 5;

/// Upper bound on a single connect-time DNS lookup inside `OAuthAddressDnsResolver`.
const OAUTH_DNS_LOOKUP_TIMEOUT: Duration = Duration::from_secs(5);

/// Normalizes a DNS hostname or bracketed IP literal for case-insensitive host comparison.
fn normalize_dns_host(raw: &str) -> String {
    raw.trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase()
}

/// System DNS resolver backed by `tokio::net::lookup_host` under a bounded lookup timeout.
struct SystemDnsLookup;

impl Resolve for SystemDnsLookup {
    /// Resolves `name` via the OS resolver within `OAUTH_DNS_LOOKUP_TIMEOUT`.
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().to_string();
        Box::pin(async move {
            let addrs: Vec<SocketAddr> = tokio::time::timeout(
                OAUTH_DNS_LOOKUP_TIMEOUT,
                tokio::net::lookup_host((host.as_str(), 0)),
            )
            .await
            .map_err(|_| -> Box<dyn std::error::Error + Send + Sync> {
                Box::new(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "OAuth DNS resolution timed out",
                ))
            })?
            .map_err(|err| -> Box<dyn std::error::Error + Send + Sync> { Box::new(err) })?
            .collect();
            let iter: Addrs = Box::new(addrs.into_iter());
            Ok(iter)
        })
    }
}

/// Connect-time DNS resolver validating ALL resolved IPs against `OAuthAddressPolicy` while
/// exempting the effective outbound proxy host(s) for proxied requests.
pub(crate) struct OAuthAddressDnsResolver {
    policy: OAuthAddressPolicy,
    exempt_proxy_hosts: Arc<[String]>,
    lookup: Arc<dyn Resolve>,
}

impl OAuthAddressDnsResolver {
    /// Creates a production DNS resolver using the OS resolver and `exempt_proxy_hosts`.
    pub(crate) fn new(policy: OAuthAddressPolicy, exempt_proxy_hosts: Vec<String>) -> Self {
        Self::with_lookup(policy, exempt_proxy_hosts, Arc::new(SystemDnsLookup))
    }

    /// Creates a DNS resolver backed by an explicit `lookup` seam (for deterministic testing).
    pub(crate) fn with_lookup(
        policy: OAuthAddressPolicy,
        exempt_proxy_hosts: Vec<String>,
        lookup: Arc<dyn Resolve>,
    ) -> Self {
        let normalized: Vec<String> = exempt_proxy_hosts
            .into_iter()
            .map(|h| normalize_dns_host(&h))
            .filter(|h| !h.is_empty())
            .collect();
        Self {
            policy,
            exempt_proxy_hosts: Arc::from(normalized),
            lookup,
        }
    }
}

impl Resolve for OAuthAddressDnsResolver {
    /// Resolves `name`, exempting configured proxy hosts and rejecting if ANY resolved IP violates `policy`.
    fn resolve(&self, name: Name) -> Resolving {
        let policy = self.policy;
        let exempt_proxy_hosts = Arc::clone(&self.exempt_proxy_hosts);
        let lookup = Arc::clone(&self.lookup);
        let host = normalize_dns_host(name.as_str());
        Box::pin(async move {
            let addrs: Vec<SocketAddr> = lookup.resolve(name).await?.collect();
            if addrs.is_empty() {
                return Err(Box::new(io::Error::new(
                    io::ErrorKind::NotFound,
                    format!("OAuth DNS resolution returned no addresses for '{host}'"),
                ))
                    as Box<dyn std::error::Error + Send + Sync>);
            }
            if exempt_proxy_hosts.iter().any(|exempt| exempt == &host) {
                let iter: Addrs = Box::new(addrs.into_iter());
                return Ok(iter);
            }
            if addrs
                .iter()
                .any(|addr| !policy.allows_resolved_ip(addr.ip()))
            {
                return Err(Box::new(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    format!(
                        "OAuth DNS resolution for '{host}' returned an IP address blocked by address policy"
                    ),
                ))
                    as Box<dyn std::error::Error + Send + Sync>);
            }
            let iter: Addrs = Box::new(addrs.into_iter());
            Ok(iter)
        })
    }
}

/// Extracts normalized effective proxy hostnames matching `target_uri` from a `ProxyMatcher`.
pub(crate) fn extract_proxy_hosts_from_matcher(
    matcher: &ProxyMatcher,
    target_uri: &http::Uri,
) -> Vec<String> {
    let Some(intercept) = matcher.intercept(target_uri) else {
        return Vec::new();
    };
    intercept
        .uri()
        .host()
        .map(normalize_dns_host)
        .filter(|host| !host.is_empty())
        .into_iter()
        .collect()
}

/// Resolves the normalized effective outbound proxy hostname(s) intercepting `target_url` under
/// `proxy_config`, covering both `Custom` and cached OS/env `System` proxy modes.
pub(crate) fn resolve_effective_proxy_hosts_for_url(
    target_url: &reqwest::Url,
    proxy_config: &OutboundProxyConfig,
) -> Vec<String> {
    if is_loopback_url(target_url) {
        return Vec::new();
    }
    match proxy_config.mode {
        OutboundProxyMode::Direct => Vec::new(),
        OutboundProxyMode::Custom => {
            let Ok(target_uri) = target_url.as_str().parse::<http::Uri>() else {
                return Vec::new();
            };
            let Some(raw) = proxy_config
                .custom_url
                .as_deref()
                .map(str::trim)
                .filter(|val| !val.is_empty())
            else {
                return Vec::new();
            };
            let normalized = normalize_custom_proxy_url(raw);
            let no_proxy = merge_loopback_no_proxy(proxy_config.no_proxy.as_deref());
            let matcher = ProxyMatcher::builder().all(normalized).no(no_proxy).build();
            extract_proxy_hosts_from_matcher(&matcher, &target_uri)
        }
        OutboundProxyMode::System => resolve_effective_system_proxy_url(target_url)
            .and_then(|proxy_url| proxy_url.host_str().map(normalize_dns_host))
            .filter(|host| !host.is_empty())
            .into_iter()
            .collect(),
    }
}

/// `OAuthHttpClient` implementation enforcing `OAuthAddressPolicy` across literal URLs, connect-time
/// DNS answers, active outbound proxies, and manual bounded `GET`/`HEAD` redirects.
pub struct SharedPoolOAuthHttpClient {
    address_policy: OAuthAddressPolicy,
}

impl SharedPoolOAuthHttpClient {
    /// Creates an OAuth HTTP client enforcing `OAuthAddressPolicy` derived from `base_url`.
    pub fn for_base_url(base_url: &reqwest::Url) -> Self {
        Self {
            address_policy: OAuthAddressPolicy::new(base_url),
        }
    }

    /// Executes one outbound OAuth HTTP request with connect-time DNS validation, effective proxy
    /// host exemption, and manual bounded `GET`/`HEAD` redirects up to `MAX_OAUTH_REDIRECTS` hops.
    pub(crate) async fn execute_request(
        &self,
        request: http::Request<Vec<u8>>,
        redirect_policy: OAuthHttpRedirectPolicy,
        timeout: Option<Duration>,
    ) -> Result<http::Response<Vec<u8>>, OAuthHttpClientError> {
        let policy = self.address_policy;
        let (parts, body_bytes) = request.into_parts();
        let method = parts.method;
        let mut headers = parts.headers;
        let mut current_url = reqwest::Url::parse(&parts.uri.to_string())
            .map_err(|err| Box::new(err) as OAuthHttpClientError)?;
        let total_timeout = timeout.unwrap_or(DEFAULT_OAUTH_REQUEST_TIMEOUT);
        let deadline = tokio::time::Instant::now() + total_timeout;
        let allow_redirects = redirect_policy == OAuthHttpRedirectPolicy::Follow
            && matches!(method, http::Method::GET | http::Method::HEAD);

        for hop in 0..=MAX_OAUTH_REDIRECTS {
            if !policy.allows_url(&current_url) {
                return Err(oauth_io_err(
                    io::ErrorKind::PermissionDenied,
                    format!("OAuth request to '{current_url}' blocked by address policy"),
                ));
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return Err(oauth_io_err(
                    io::ErrorKind::TimedOut,
                    "OAuth HTTP request timed out",
                ));
            }
            let loopback = is_loopback_url(&current_url);
            let exempt_proxies = if loopback {
                Vec::new()
            } else {
                resolve_effective_proxy_hosts_for_url(&current_url, &current_outbound_proxy())
            };
            let resolver = Arc::new(OAuthAddressDnsResolver::new(policy, exempt_proxies));
            let client =
                build_no_redirect_http_client_with_dns_resolver(loopback, remaining, resolver)
                    .map_err(|msg| oauth_io_err(io::ErrorKind::Other, msg))?;

            let mut req_builder = client
                .request(method.clone(), current_url.clone())
                .headers(headers.clone());
            if !body_bytes.is_empty() {
                req_builder = req_builder.body(body_bytes.clone());
            }
            let req = req_builder
                .build()
                .map_err(|err| Box::new(err) as OAuthHttpClientError)?;

            let response = tokio::time::timeout_at(deadline, client.execute(req))
                .await
                .map_err(|_| oauth_io_err(io::ErrorKind::TimedOut, "OAuth HTTP request timed out"))?
                .map_err(|err| Box::new(err) as OAuthHttpClientError)?;

            if allow_redirects && matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308)
            {
                if hop == MAX_OAUTH_REDIRECTS {
                    return Err(oauth_io_err(
                        io::ErrorKind::Other,
                        format!(
                            "OAuth HTTP request exceeded maximum {MAX_OAUTH_REDIRECTS} redirects"
                        ),
                    ));
                }
                let next_url = resolve_next_redirect_url(&current_url, response.headers(), policy)?;
                strip_headers_for_redirect(&mut headers, &current_url, &next_url);
                current_url = next_url;
                continue;
            }

            let mut builder = http::Response::builder()
                .status(response.status())
                .version(response.version());
            for (name, value) in response.headers() {
                builder = builder.header(name, value);
            }
            let body = tokio::time::timeout_at(
                deadline,
                read_bounded_response(response, MAX_OAUTH_RESPONSE_BYTES),
            )
            .await
            .map_err(|_| oauth_io_err(io::ErrorKind::TimedOut, "OAuth HTTP body read timed out"))?
            .map_err(|err| Box::new(err) as OAuthHttpClientError)?;
            return builder
                .body(body)
                .map_err(|err| Box::new(err) as OAuthHttpClientError);
        }

        Err(oauth_io_err(
            io::ErrorKind::Other,
            format!("OAuth HTTP request exceeded maximum {MAX_OAUTH_REDIRECTS} redirects"),
        ))
    }
}

/// Wraps an `io::Error` into `OAuthHttpClientError`.
fn oauth_io_err(kind: io::ErrorKind, message: impl Into<String>) -> OAuthHttpClientError {
    Box::new(io::Error::new(kind, message.into()))
}

/// Extracts and resolves the `Location` redirect target for one hop, checking `policy.allows_url`.
fn resolve_next_redirect_url(
    current_url: &reqwest::Url,
    headers: &reqwest::header::HeaderMap,
    policy: OAuthAddressPolicy,
) -> Result<reqwest::Url, OAuthHttpClientError> {
    let Some(location) = headers
        .get(reqwest::header::LOCATION)
        .and_then(|val| val.to_str().ok())
        .map(str::trim)
        .filter(|val| !val.is_empty())
    else {
        return Err(oauth_io_err(
            io::ErrorKind::InvalidData,
            "OAuth redirect response missing Location header",
        ));
    };
    let next_url = current_url
        .join(location)
        .map_err(|err| Box::new(err) as OAuthHttpClientError)?;
    if !policy.allows_url(&next_url) {
        return Err(oauth_io_err(
            io::ErrorKind::PermissionDenied,
            format!("OAuth redirect to '{next_url}' blocked by address policy"),
        ));
    }
    Ok(next_url)
}

/// Strips sensitive authentication headers when following a cross-origin redirect hop.
fn strip_headers_for_redirect(
    headers: &mut http::HeaderMap,
    current_url: &reqwest::Url,
    next_url: &reqwest::Url,
) {
    if !is_same_origin(current_url.as_str(), next_url.as_str()) {
        headers.remove(header::AUTHORIZATION);
        headers.remove(header::COOKIE);
        headers.remove(header::PROXY_AUTHORIZATION);
    }
    headers.remove(header::HOST);
}

impl OAuthHttpClient for SharedPoolOAuthHttpClient {
    /// Delegates `rmcp` OAuth HTTP requests to [`Self::execute_request`].
    fn execute(&self, request: OAuthHttpRequest) -> OAuthHttpClientFuture<'_> {
        let OAuthHttpRequest {
            request,
            redirect_policy,
            timeout,
            ..
        } = request;
        Box::pin(async move {
            self.execute_request(request, redirect_policy, timeout)
                .await
        })
    }
}

/// Validates an OAuth authorization URL before invoking the OS browser opener.
pub(super) fn validate_oauth_authorization_url(
    raw: &str,
    base_url: &reqwest::Url,
) -> Result<String, super::manager::OAuthManagerError> {
    let fail = |msg: &str| super::manager::OAuthManagerError::AuthFailed(msg.to_string());
    let trimmed = raw.trim();
    if trimmed.is_empty() || raw.chars().any(char::is_control) {
        return Err(fail(
            "OAuth authorization URL is empty or has control chars",
        ));
    }
    let parsed = reqwest::Url::parse(trimmed)
        .map_err(|err| fail(&format!("Invalid OAuth authorization URL: {err}")))?;
    if !parsed.has_host() {
        return Err(fail("OAuth authorization URL must include a valid host"));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(fail("OAuth authorization URL must not contain userinfo"));
    }
    match parsed.scheme() {
        "https" => {}
        "http" if is_loopback_url(&parsed) => {}
        scheme => return Err(fail(&format!("OAuth URL scheme '{scheme}' is not allowed"))),
    }
    if !OAuthAddressPolicy::new(base_url).allows_url(&parsed) {
        return Err(fail("OAuth authorization URL host is blocked by policy"));
    }
    Ok(parsed.into())
}
