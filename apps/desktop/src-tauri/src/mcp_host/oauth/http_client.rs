//! `rmcp::transport::auth::OAuthHttpClient` adapter routed through Pamu's platform HTTP client
//! builder (`pamu_platform::http`), enforcing `OAuthAddressPolicy` at both URL and DNS resolution
//! time alongside outbound proxy policies, `NO_PROXY`, same-origin redirect guards, and 1 MiB
//! response caps.

use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::Arc,
    time::Duration,
};

use pamu_platform::http::{
    active_outbound_proxy_hosts, build_http_client_with_dns_resolver, is_loopback_url,
    read_bounded_response, same_origin_redirect_policy_with_filter,
};
use reqwest::redirect::Policy;
use rmcp::transport::auth::{
    OAuthAddressPolicy, OAuthHttpClient, OAuthHttpClientError, OAuthHttpClientFuture,
    OAuthHttpRedirectPolicy, OAuthHttpRequest,
};

/// Maximum OAuth discovery/registration/token HTTP response size accepted into memory (1 MiB).
const MAX_OAUTH_RESPONSE_BYTES: usize = 1024 * 1024;

/// Default timeout applied to outbound OAuth HTTP requests when the SDK omits one.
const DEFAULT_OAUTH_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Connect timeout for OAuth requests that do not follow redirects.
const OAUTH_NO_REDIRECT_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);

/// Connect timeout for OAuth requests that follow same-origin redirects.
const OAUTH_REDIRECT_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// Upper bound on DNS resolution time before failing closed.
const OAUTH_DNS_LOOKUP_TIMEOUT: Duration = Duration::from_secs(5);

/// Normalizes a hostname for case-insensitive comparison against exempt proxy hosts.
fn normalize_host(host: &str) -> String {
    host.trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase()
}

/// Returns whether `policy` allows connecting to `url` before DNS resolution, rejecting disallowed
/// IP literals and loopback hostnames when loopback is not permitted for the configured `base_url`.
fn allows_oauth_url(policy: OAuthAddressPolicy, url: &reqwest::Url) -> bool {
    if !policy.allows_url(url) {
        return false;
    }
    if is_loopback_url(url) && !policy.allows_resolved_ip(IpAddr::V4(Ipv4Addr::LOCALHOST)) {
        return false;
    }
    true
}

/// DNS resolver enforcing `OAuthAddressPolicy::allows_resolved_ip` at connect time to prevent
/// hostname-based SSRF and DNS rebinding, while exempting only active outbound proxy hostnames.
pub(super) struct OAuthAddressPolicyDnsResolver {
    policy: OAuthAddressPolicy,
    exempt_proxy_hosts: Arc<[String]>,
}

impl OAuthAddressPolicyDnsResolver {
    /// Creates a DNS resolver enforcing `policy` with optional active proxy host exemptions.
    pub(super) fn new(policy: OAuthAddressPolicy, exempt_proxy_hosts: Vec<String>) -> Self {
        Self {
            policy,
            exempt_proxy_hosts: exempt_proxy_hosts.into(),
        }
    }

    /// Validates resolved socket addresses for `host`, failing closed on empty answers or any
    /// disallowed IP unless `host` matches an active outbound proxy host.
    pub(super) fn validate_resolved_addrs(
        host: &str,
        policy: OAuthAddressPolicy,
        exempt_proxy_hosts: &[String],
        addrs: Vec<SocketAddr>,
    ) -> Result<Vec<SocketAddr>, std::io::Error> {
        if addrs.is_empty() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("DNS resolution for '{host}' returned no addresses"),
            ));
        }
        let normalized_host = normalize_host(host);
        if exempt_proxy_hosts
            .iter()
            .any(|proxy_host| proxy_host == &normalized_host)
        {
            return Ok(addrs);
        }
        if addrs
            .iter()
            .any(|addr| !policy.allows_resolved_ip(addr.ip()))
        {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                format!("resolved OAuth address for '{host}' blocked by address policy"),
            ));
        }
        Ok(addrs)
    }
}

impl reqwest::dns::Resolve for OAuthAddressPolicyDnsResolver {
    /// Resolves `name` with a bounded timeout and filters all resolved IPs through `OAuthAddressPolicy`.
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_string();
        let policy = self.policy;
        let exempt_proxy_hosts = Arc::clone(&self.exempt_proxy_hosts);
        Box::pin(async move {
            let addrs: Vec<SocketAddr> = tokio::time::timeout(
                OAUTH_DNS_LOOKUP_TIMEOUT,
                tokio::net::lookup_host((host.as_str(), 0)),
            )
            .await
            .map_err(|_| -> Box<dyn std::error::Error + Send + Sync> {
                Box::new(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "OAuth DNS resolution timed out",
                ))
            })?
            .map_err(|err| -> Box<dyn std::error::Error + Send + Sync> { Box::new(err) })?
            .collect();
            let validated =
                Self::validate_resolved_addrs(&host, policy, &exempt_proxy_hosts, addrs)
                    .map_err(|err| -> Box<dyn std::error::Error + Send + Sync> { Box::new(err) })?;
            let iter: reqwest::dns::Addrs = Box::new(validated.into_iter());
            Ok(iter)
        })
    }
}

/// `OAuthHttpClient` implementation enforcing `OAuthAddressPolicy` via a custom DNS resolver and
/// Pamu's outbound proxy configuration.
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
}

impl OAuthHttpClient for SharedPoolOAuthHttpClient {
    /// Executes one OAuth discovery, registration, or token request with connect-time DNS filtering.
    fn execute(&self, request: OAuthHttpRequest) -> OAuthHttpClientFuture<'_> {
        let policy = self.address_policy;
        Box::pin(async move {
            let OAuthHttpRequest {
                request,
                redirect_policy,
                timeout,
                ..
            } = request;
            let reqwest_req = reqwest::Request::try_from(request)
                .map_err(|err| Box::new(err) as OAuthHttpClientError)?;
            if !allows_oauth_url(policy, reqwest_req.url()) {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    format!(
                        "OAuth request to '{}' blocked by address policy",
                        reqwest_req.url()
                    ),
                )) as OAuthHttpClientError);
            }
            let loopback = is_loopback_url(reqwest_req.url())
                && policy.allows_resolved_ip(IpAddr::V4(Ipv4Addr::LOCALHOST));
            let exempt_proxy_hosts = if loopback {
                Vec::new()
            } else {
                active_outbound_proxy_hosts()
            };
            let request_timeout = timeout.unwrap_or(DEFAULT_OAUTH_REQUEST_TIMEOUT);
            let (connect_timeout, client_redirect_policy) = match redirect_policy {
                OAuthHttpRedirectPolicy::Follow => (
                    OAUTH_REDIRECT_CONNECT_TIMEOUT.min(request_timeout),
                    same_origin_redirect_policy_with_filter(move |url| {
                        allows_oauth_url(policy, url)
                    }),
                ),
                OAuthHttpRedirectPolicy::Stop | _ => (
                    OAUTH_NO_REDIRECT_CONNECT_TIMEOUT.min(request_timeout),
                    Policy::none(),
                ),
            };
            let resolver = Arc::new(OAuthAddressPolicyDnsResolver::new(
                policy,
                exempt_proxy_hosts,
            ));
            let client = build_http_client_with_dns_resolver(
                loopback,
                connect_timeout,
                client_redirect_policy,
                resolver,
            )
            .map_err(|err| Box::new(std::io::Error::other(err)) as OAuthHttpClientError)?;
            let response = tokio::time::timeout(request_timeout, client.execute(reqwest_req))
                .await
                .map_err(|_| {
                    Box::new(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        "OAuth HTTP request timed out",
                    )) as OAuthHttpClientError
                })?
                .map_err(|err| Box::new(err) as OAuthHttpClientError)?;

            let mut builder = http::Response::builder()
                .status(response.status())
                .version(response.version());
            for (name, value) in response.headers() {
                builder = builder.header(name, value);
            }
            let body = read_bounded_response(response, MAX_OAUTH_RESPONSE_BYTES)
                .await
                .map_err(|err| Box::new(err) as OAuthHttpClientError)?;
            builder
                .body(body)
                .map_err(|err| Box::new(err) as OAuthHttpClientError)
        })
    }
}
