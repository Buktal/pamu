//! `rmcp::transport::auth::OAuthHttpClient` adapter routed strictly through Pamu's process-wide
//! `SharedHttpPool` (`pamu_platform::http`), honoring outbound proxy policies, `NO_PROXY`,
//! `OAuthAddressPolicy` SSRF guards, redirect policies, and 1 MiB response caps.

use std::time::Duration;

use pamu_platform::http::{
    is_loopback_url, read_bounded_response, shared_loopback_http_client,
    shared_loopback_same_origin_redirect_http_client, shared_no_redirect_http_client,
    shared_same_origin_redirect_http_client,
};
use rmcp::transport::auth::{
    OAuthAddressPolicy, OAuthHttpClient, OAuthHttpClientError, OAuthHttpClientFuture,
    OAuthHttpRedirectPolicy, OAuthHttpRequest,
};

/// Maximum OAuth discovery/registration/token HTTP response size accepted into memory (1 MiB).
const MAX_OAUTH_RESPONSE_BYTES: usize = 1024 * 1024;

/// Default timeout applied to outbound OAuth HTTP requests when the SDK omits one.
const DEFAULT_OAUTH_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// `OAuthHttpClient` implementation backed by Pamu's shared `reqwest::Client` pool.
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
    /// Executes one OAuth discovery, registration, or token request via Pamu's shared HTTP pool.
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
            if !policy.allows_url(reqwest_req.url()) {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    format!(
                        "OAuth request to '{}' blocked by address policy",
                        reqwest_req.url()
                    ),
                )) as OAuthHttpClientError);
            }
            let loopback = is_loopback_url(reqwest_req.url());
            let client = match (loopback, redirect_policy) {
                (true, OAuthHttpRedirectPolicy::Stop) => shared_loopback_http_client(),
                (true, OAuthHttpRedirectPolicy::Follow) => {
                    shared_loopback_same_origin_redirect_http_client()
                }
                (false, OAuthHttpRedirectPolicy::Stop) => shared_no_redirect_http_client(),
                (false, OAuthHttpRedirectPolicy::Follow) => {
                    shared_same_origin_redirect_http_client()
                }
                (true, _) => shared_loopback_http_client(),
                (false, _) => shared_no_redirect_http_client(),
            };
            let request_timeout = timeout.unwrap_or(DEFAULT_OAUTH_REQUEST_TIMEOUT);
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
