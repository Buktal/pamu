//! Shared process-wide `reqwest::Client` pool and outbound proxy configuration.
//!
//! Centralizes HTTP client construction so connection pools, TLS configuration, user agent,
//! and outbound proxy policies (`system`, `direct`, `custom` + `NO_PROXY`) remain consistent
//! across runtime pricing, remote MCP probes, provider transports, and updater checks.

use std::{
    sync::{Arc, OnceLock},
    time::Duration,
};

use arc_swap::{ArcSwap, Guard};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use reqwest::{Client, ClientBuilder, NoProxy, Proxy, Response, Url, redirect::Policy};
use serde::{Deserialize, Serialize};

/// Outbound network proxy policy for Pamu HTTP requests and child CLI environments.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutboundProxyMode {
    #[default]
    System,
    Direct,
    Custom,
}

/// Configured outbound proxy policy and optional custom proxy URL / bypass list.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboundProxyConfig {
    #[serde(default)]
    pub mode: OutboundProxyMode,
    #[serde(default)]
    pub custom_url: Option<String>,
    #[serde(default)]
    pub no_proxy: Option<String>,
}

const PROXY_ENV_KEYS: &[&str] = &[
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
];

/// Runtime credentials hydrated separately from `secrets.enc` so `settings.json` stays plaintext-free.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct OutboundProxyCredentials {
    pub username: String,
    pub password: String,
}

impl std::fmt::Debug for OutboundProxyCredentials {
    /// Formats credentials while redacting the proxy password from logs and diagnostics.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OutboundProxyCredentials")
            .field("username", &self.username)
            .field(
                "password",
                &if self.password.is_empty() {
                    ""
                } else {
                    "[REDACTED]"
                },
            )
            .finish()
    }
}

impl Drop for OutboundProxyCredentials {
    /// Zeroizes proxy credentials in memory when dropped.
    fn drop(&mut self) {
        zeroize::Zeroize::zeroize(&mut self.username);
        zeroize::Zeroize::zeroize(&mut self.password);
    }
}

/// Default loopback bypass entries always appended in `Custom` proxy mode.
const DEFAULT_LOOPBACK_NO_PROXY: &[&str] = &["localhost", "127.0.0.1", "::1"];

/// Maximum same-origin HTTP redirects allowed by [`shared_same_origin_redirect_http_client`].
const MAX_SAME_ORIGIN_REDIRECTS: usize = 3;

/// Returns whether `url` targets a true loopback host (`localhost`, `127.0.0.0/8`, or `::1`)
/// without misclassifying spoofing domains like `127.example.com`.
pub fn is_loopback_url(url: &Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    let unbracketed = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host);
    unbracketed
        .parse::<std::net::IpAddr>()
        .is_ok_and(|ip| ip.is_loopback())
}

/// Normalizes a custom proxy URL, prepending `http://` when no scheme is supplied.
pub fn normalize_custom_proxy_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    }
}

/// Merges `localhost,127.0.0.1,::1` with any caller-supplied `no_proxy` entries (deduplicated).
pub fn merge_loopback_no_proxy(raw: Option<&str>) -> String {
    let mut entries: Vec<String> = DEFAULT_LOOPBACK_NO_PROXY
        .iter()
        .map(|s| (*s).to_string())
        .collect();
    if let Some(list) = raw {
        for item in list.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            if !entries
                .iter()
                .any(|existing| existing.eq_ignore_ascii_case(item))
            {
                entries.push(item.to_string());
            }
        }
    }
    entries.join(",")
}

/// Computes `NO_PROXY`/`no_proxy` environment pairs ensuring loopback addresses always bypass
/// proxies while preserving any existing upper- or lower-case bypass entries.
pub fn loopback_no_proxy_env_overrides(
    existing_upper: Option<&str>,
    existing_lower: Option<&str>,
) -> Vec<(&'static str, String)> {
    let combined = match (existing_upper, existing_lower) {
        (Some(a), Some(b)) => Some(format!("{a},{b}")),
        (Some(a), None) => Some(a.to_string()),
        (None, Some(b)) => Some(b.to_string()),
        (None, None) => None,
    };
    let merged = merge_loopback_no_proxy(combined.as_deref());
    vec![("NO_PROXY", merged.clone()), ("no_proxy", merged)]
}

/// Reports whether any standard HTTP/HTTPS/ALL proxy environment variable is non-empty.
pub fn has_inherited_proxy_env() -> bool {
    PROXY_ENV_KEYS
        .iter()
        .any(|key| std::env::var_os(key).is_some_and(|value| !value.is_empty()))
}

/// RFC 3986 unreserved-only percent-encoding set for proxy credential components.
const PROXY_CRED_ENCODE_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~');

/// Percent-encodes one credential component for use inside a child-process proxy URL.
fn encode_proxy_cred_component(raw: &str) -> String {
    utf8_percent_encode(raw, PROXY_CRED_ENCODE_SET).to_string()
}

impl OutboundProxyConfig {
    /// Validates proxy fields and custom proxy URL syntax, scheme, host, and absence of embedded
    /// credentials without echoing the raw `customUrl` in error diagnostics.
    pub fn validate(&self) -> Result<(), String> {
        if let Some(url) = self.custom_url.as_deref() {
            reject_control_chars("customUrl", url)?;
        }
        if let Some(no_proxy) = self.no_proxy.as_deref() {
            reject_control_chars("noProxy", no_proxy)?;
        }
        if self.mode == OutboundProxyMode::Custom {
            let raw = self
                .custom_url
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .ok_or_else(|| "Custom proxy mode requires a non-empty proxy URL".to_string())?;
            let normalized = normalize_custom_proxy_url(raw);
            let parsed = Url::parse(&normalized)
                .map_err(|err| format!("Invalid custom proxy URL: {err}"))?;
            if !matches!(parsed.scheme(), "http" | "https" | "socks5" | "socks5h") {
                return Err(format!(
                    "Unsupported proxy scheme '{}'; expected http, https, socks5, or socks5h",
                    parsed.scheme()
                ));
            }
            if !parsed.username().is_empty() || parsed.password().is_some() {
                return Err("Custom proxy URL must not embed credentials".to_string());
            }
            if !parsed.has_host() || parsed.host_str().is_none_or(str::is_empty) {
                return Err("Custom proxy URL must include a host".to_string());
            }
        }
        Ok(())
    }

    /// Builds a validated `reqwest::Proxy` for `Custom` mode with optional out-of-band credentials.
    pub fn build_reqwest_proxy_with_credentials(
        &self,
        credentials: Option<&OutboundProxyCredentials>,
    ) -> Result<Option<Proxy>, String> {
        match self.mode {
            OutboundProxyMode::System | OutboundProxyMode::Direct => Ok(None),
            OutboundProxyMode::Custom => {
                self.validate()?;
                let raw = trimmed_non_empty(self.custom_url.as_deref()).ok_or_else(|| {
                    "Custom proxy mode requires a non-empty proxy URL".to_string()
                })?;
                let normalized = normalize_custom_proxy_url(raw);
                let mut proxy = Proxy::all(normalized)
                    .map_err(|_| "Failed to configure custom proxy URL".to_string())?;
                if let Some(creds) = credentials
                    && (!creds.username.is_empty() || !creds.password.is_empty())
                {
                    proxy = proxy.basic_auth(&creds.username, &creds.password);
                }
                proxy = proxy.no_proxy(NoProxy::from_string(&merge_loopback_no_proxy(
                    self.no_proxy.as_deref(),
                )));
                Ok(Some(proxy))
            }
        }
    }

    /// Computes environment variable overrides (`Some` = set, `None` = remove) for child processes.
    pub fn child_env_overrides(&self) -> Vec<(&'static str, Option<String>)> {
        self.child_env_overrides_with_credentials(None)
    }

    /// Computes child-process proxy env overrides including optional hydrated proxy credentials
    /// and automatic `localhost,127.0.0.1,::1` bypass entries.
    pub fn child_env_overrides_with_credentials(
        &self,
        credentials: Option<&OutboundProxyCredentials>,
    ) -> Vec<(&'static str, Option<String>)> {
        match self.mode {
            OutboundProxyMode::System => Vec::new(),
            OutboundProxyMode::Direct => PROXY_ENV_KEYS.iter().map(|&key| (key, None)).collect(),
            OutboundProxyMode::Custom => {
                let Some(raw) = trimmed_non_empty(self.custom_url.as_deref()) else {
                    return Vec::new();
                };
                let normalized = normalize_custom_proxy_url(raw);
                let effective_url = if let Some(creds) = credentials
                    && (!creds.username.is_empty() || !creds.password.is_empty())
                    && let Some((scheme, rest)) = normalized.split_once("://")
                {
                    format!(
                        "{scheme}://{}:{}@{rest}",
                        encode_proxy_cred_component(&creds.username),
                        encode_proxy_cred_component(&creds.password)
                    )
                } else {
                    normalized
                };
                let mut overrides: Vec<(&'static str, Option<String>)> = PROXY_ENV_KEYS
                    .iter()
                    .map(|&key| (key, Some(effective_url.clone())))
                    .collect();
                let no_proxy = merge_loopback_no_proxy(self.no_proxy.as_deref());
                overrides.push(("NO_PROXY", Some(no_proxy.clone())));
                overrides.push(("no_proxy", Some(no_proxy)));
                overrides
            }
        }
    }

    /// Returns normalized proxy hostnames that `reqwest` may resolve locally under this config.
    pub fn proxy_hosts(&self) -> Vec<String> {
        let mut hosts = Vec::new();
        match self.mode {
            OutboundProxyMode::Direct => {}
            OutboundProxyMode::Custom => {
                if let Some(raw) = trimmed_non_empty(self.custom_url.as_deref())
                    && let Some(host) = extract_normalized_proxy_host(raw)
                {
                    hosts.push(host);
                }
            }
            OutboundProxyMode::System => {
                for key in PROXY_ENV_KEYS {
                    if let Ok(raw) = std::env::var(key)
                        && let Some(host) = extract_normalized_proxy_host(&raw)
                        && !hosts.contains(&host)
                    {
                        hosts.push(host);
                    }
                }
            }
        }
        hosts
    }
}

struct SharedHttpPool {
    config: OutboundProxyConfig,
    credentials: Option<OutboundProxyCredentials>,
    outbound: Client,
    outbound_no_redirect: Client,
    outbound_same_origin_redirect: Client,
    loopback_no_redirect: Client,
    loopback_same_origin_redirect: Client,
}

static SHARED_HTTP_POOL: OnceLock<ArcSwap<SharedHttpPool>> = OnceLock::new();

/// Returns the default shared HTTP client honoring the configured outbound proxy policy.
pub fn shared_http_client() -> Client {
    pool_load().outbound.clone()
}

/// Returns a shared HTTP client with redirects disabled that honors the outbound proxy policy.
pub fn shared_no_redirect_http_client() -> Client {
    pool_load().outbound_no_redirect.clone()
}

/// Returns a shared HTTP client allowing up to 3 strictly same-origin redirects (scheme, host, port).
pub fn shared_same_origin_redirect_http_client() -> Client {
    pool_load().outbound_same_origin_redirect.clone()
}

/// Returns a shared HTTP client bypassing proxies with redirects disabled for loopback endpoints.
pub fn shared_loopback_http_client() -> Client {
    pool_load().loopback_no_redirect.clone()
}

/// Returns a shared loopback HTTP client bypassing proxies and allowing up to 3 same-origin redirects.
pub fn shared_loopback_same_origin_redirect_http_client() -> Client {
    pool_load().loopback_same_origin_redirect.clone()
}

/// Returns the active outbound proxy configuration.
pub fn current_outbound_proxy() -> OutboundProxyConfig {
    pool_load().config.clone()
}

/// Returns an atomic snapshot of the active outbound proxy configuration and hydrated credentials.
pub fn current_outbound_proxy_with_credentials()
-> (OutboundProxyConfig, Option<OutboundProxyCredentials>) {
    let pool = pool_load();
    (pool.config.clone(), pool.credentials.clone())
}

/// Computes child-process proxy environment overrides from an atomic snapshot of config and credentials.
pub fn current_outbound_proxy_child_env_overrides() -> Vec<(&'static str, Option<String>)> {
    let pool = pool_load();
    pool.config
        .child_env_overrides_with_credentials(pool.credentials.as_ref())
}

/// Returns normalized proxy hostnames active in the shared HTTP pool so custom DNS filters can
/// exempt the configured proxy host itself.
pub fn active_outbound_proxy_hosts() -> Vec<String> {
    pool_load().config.proxy_hosts()
}

/// Validates and updates the global outbound proxy policy without separate credentials.
pub fn configure_outbound_proxy(config: OutboundProxyConfig) -> Result<(), String> {
    configure_outbound_proxy_with_credentials(config, None)
}

/// Validates and updates the global outbound proxy policy and credentials, rebuilding clients atomically.
pub fn configure_outbound_proxy_with_credentials(
    config: OutboundProxyConfig,
    credentials: Option<OutboundProxyCredentials>,
) -> Result<(), String> {
    let normalized = normalize_config(config);
    normalized.validate()?;
    let effective_credentials = if normalized.mode == OutboundProxyMode::Custom {
        credentials
    } else {
        None
    };
    let next = Arc::new(build_pool(normalized, effective_credentials)?);
    shared_pool_slot().store(next);
    Ok(())
}

/// Returns the initialized lock-free `ArcSwap` slot holding the shared HTTP client pool.
fn shared_pool_slot() -> &'static ArcSwap<SharedHttpPool> {
    SHARED_HTTP_POOL.get_or_init(|| {
        ArcSwap::from_pointee(
            build_pool(OutboundProxyConfig::default(), None)
                .expect("default shared HTTP client pool must build"),
        )
    })
}

/// Loads a lock-free snapshot guard of the active shared HTTP pool.
fn pool_load() -> Guard<Arc<SharedHttpPool>> {
    shared_pool_slot().load()
}

/// Builds a same-origin-only redirect policy allowing up to `MAX_SAME_ORIGIN_REDIRECTS` hops.
fn same_origin_redirect_policy() -> Policy {
    same_origin_redirect_policy_with_filter(|_| true)
}

/// Builds a same-origin redirect policy allowing up to `MAX_SAME_ORIGIN_REDIRECTS` hops while
/// validating every redirect target URL with `allow_url`.
pub fn same_origin_redirect_policy_with_filter<F>(allow_url: F) -> Policy
where
    F: Fn(&Url) -> bool + Send + Sync + 'static,
{
    Policy::custom(move |attempt| {
        if attempt.previous().len() > MAX_SAME_ORIGIN_REDIRECTS {
            return attempt.error("too many same-origin redirects");
        }
        let Some(initial) = attempt.previous().first() else {
            return attempt.stop();
        };
        let next = attempt.url();
        let same_origin = initial.scheme().eq_ignore_ascii_case(next.scheme())
            && initial.host_str().map(str::to_ascii_lowercase)
                == next.host_str().map(str::to_ascii_lowercase)
            && initial.port_or_known_default() == next.port_or_known_default();
        if !same_origin {
            return attempt.error("cross-origin redirect blocked");
        }
        if !allow_url(next) {
            return attempt.error("redirect target blocked by address policy");
        }
        attempt.follow()
    })
}

/// Builds an HTTP client with caller-supplied redirect policy, DNS resolver, and active proxy policy.
pub fn build_http_client_with_dns_resolver(
    loopback: bool,
    connect_timeout: Duration,
    redirect_policy: Policy,
    resolver: Arc<dyn reqwest::dns::Resolve>,
) -> Result<Client, String> {
    let mut builder = Client::builder()
        .user_agent(user_agent())
        .connect_timeout(connect_timeout)
        .redirect(redirect_policy)
        .dns_resolver(resolver);
    if loopback {
        builder = builder.no_proxy();
    } else {
        let pool = pool_load();
        builder = apply_proxy(builder, &pool.config, pool.credentials.as_ref())?;
    }
    builder
        .build()
        .map_err(|err| format!("Failed to build pinned-DNS HTTP client: {err}"))
}

/// Builds a no-redirect HTTP client using a caller-supplied DNS resolver and active proxy policy.
pub fn build_no_redirect_http_client_with_dns_resolver(
    loopback: bool,
    connect_timeout: Duration,
    resolver: Arc<dyn reqwest::dns::Resolve>,
) -> Result<Client, String> {
    build_http_client_with_dns_resolver(loopback, connect_timeout, Policy::none(), resolver)
}

/// Builds all shared `reqwest::Client` instances for the given normalized proxy config and credentials.
fn build_pool(
    config: OutboundProxyConfig,
    credentials: Option<OutboundProxyCredentials>,
) -> Result<SharedHttpPool, String> {
    let creds = credentials.as_ref();
    let outbound =
        build_outbound_client(&config, creds, Duration::from_secs(15), Policy::default())?;
    let outbound_no_redirect =
        build_outbound_client(&config, creds, Duration::from_secs(3), Policy::none())?;
    let outbound_same_origin_redirect = build_outbound_client(
        &config,
        creds,
        Duration::from_secs(10),
        same_origin_redirect_policy(),
    )?;
    let loopback_no_redirect = Client::builder()
        .user_agent(user_agent())
        .connect_timeout(Duration::from_secs(3))
        .redirect(Policy::none())
        .no_proxy()
        .build()
        .map_err(|err| format!("Failed to build loopback HTTP client: {err}"))?;
    let loopback_same_origin_redirect = Client::builder()
        .user_agent(user_agent())
        .connect_timeout(Duration::from_secs(10))
        .redirect(same_origin_redirect_policy())
        .no_proxy()
        .build()
        .map_err(|err| format!("Failed to build loopback same-origin HTTP client: {err}"))?;
    Ok(SharedHttpPool {
        config,
        credentials,
        outbound,
        outbound_no_redirect,
        outbound_same_origin_redirect,
        loopback_no_redirect,
        loopback_same_origin_redirect,
    })
}

/// Builds an outbound client with explicit connect timeout, redirect policy, and proxy config.
fn build_outbound_client(
    config: &OutboundProxyConfig,
    credentials: Option<&OutboundProxyCredentials>,
    connect_timeout: Duration,
    redirect_policy: Policy,
) -> Result<Client, String> {
    let mut builder = Client::builder()
        .user_agent(user_agent())
        .connect_timeout(connect_timeout)
        .redirect(redirect_policy);
    builder = apply_proxy(builder, config, credentials)?;
    builder
        .build()
        .map_err(|err| format!("Failed to build shared HTTP client: {err}"))
}

/// Applies the `OutboundProxyConfig` onto a `reqwest::ClientBuilder` without echoing raw proxy URLs.
fn apply_proxy(
    builder: ClientBuilder,
    config: &OutboundProxyConfig,
    credentials: Option<&OutboundProxyCredentials>,
) -> Result<ClientBuilder, String> {
    if config.mode == OutboundProxyMode::Direct {
        return Ok(builder.no_proxy());
    }
    match config.build_reqwest_proxy_with_credentials(credentials)? {
        Some(proxy) => Ok(builder.proxy(proxy)),
        None => Ok(builder),
    }
}

/// Normalizes optional string fields in `OutboundProxyConfig` by trimming empty values to `None`.
fn normalize_config(config: OutboundProxyConfig) -> OutboundProxyConfig {
    OutboundProxyConfig {
        mode: config.mode,
        custom_url: trimmed_non_empty(config.custom_url.as_deref()).map(str::to_string),
        no_proxy: trimmed_non_empty(config.no_proxy.as_deref()).map(str::to_string),
    }
}

/// Extracts a normalized lowercase hostname (without IPv6 brackets or trailing dot) from a proxy URL.
fn extract_normalized_proxy_host(raw: &str) -> Option<String> {
    let normalized = normalize_custom_proxy_url(raw);
    if normalized.is_empty() {
        return None;
    }
    let parsed = Url::parse(&normalized).ok()?;
    let host = parsed.host_str()?;
    let unbracketed = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host);
    let cleaned = unbracketed.trim_end_matches('.').to_ascii_lowercase();
    (!cleaned.is_empty()).then_some(cleaned)
}

/// Returns the trimmed slice when non-empty.
fn trimmed_non_empty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|s| !s.is_empty())
}

/// Rejects ASCII control characters (`\r`, `\n`, `\0`) to prevent header/env injection.
fn reject_control_chars(field: &str, value: &str) -> Result<(), String> {
    if value.chars().any(|ch| matches!(ch, '\r' | '\n' | '\0')) {
        return Err(format!("{field} must not contain control characters"));
    }
    Ok(())
}

/// Returns the uniform Pamu User-Agent header string.
fn user_agent() -> &'static str {
    concat!("Pamu/", env!("CARGO_PKG_VERSION"))
}

/// Typed failure returned by [`get_bounded_bytes`] and [`read_bounded_response`].
#[derive(Debug, thiserror::Error)]
pub enum BoundedHttpError {
    #[error("HTTP request timed out")]
    Timeout,
    #[error("HTTP request failed: {0}")]
    Request(#[source] reqwest::Error),
    #[error("HTTP status {0}")]
    HttpStatus(u16),
    #[error("HTTP response stream failed: {0}")]
    Stream(#[source] reqwest::Error),
    #[error("HTTP response exceeded {max_bytes}-byte limit")]
    TooLarge {
        declared: Option<u64>,
        max_bytes: usize,
    },
}

/// Reads an HTTP response body into memory while enforcing a strict `max_bytes` upper bound
/// via both upfront `Content-Length` pre-check and streaming chunk accumulation.
pub async fn read_bounded_response(
    mut response: Response,
    max_bytes: usize,
) -> Result<Vec<u8>, BoundedHttpError> {
    if let Some(len) = response.content_length()
        && len > max_bytes as u64
    {
        return Err(BoundedHttpError::TooLarge {
            declared: Some(len),
            max_bytes,
        });
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(BoundedHttpError::Stream)? {
        if body.len().saturating_add(chunk.len()) > max_bytes {
            return Err(BoundedHttpError::TooLarge {
                declared: None,
                max_bytes,
            });
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

/// Performs an HTTP GET against `url` under a total `timeout` and strict `max_bytes` body cap.
pub async fn get_bounded_bytes(
    client: &Client,
    url: &str,
    max_bytes: usize,
    timeout: Duration,
) -> Result<Vec<u8>, BoundedHttpError> {
    tokio::time::timeout(timeout, async {
        let response = client
            .get(url)
            .timeout(timeout)
            .send()
            .await
            .map_err(BoundedHttpError::Request)?;
        if !response.status().is_success() {
            return Err(BoundedHttpError::HttpStatus(response.status().as_u16()));
        }
        read_bounded_response(response, max_bytes).await
    })
    .await
    .map_err(|_| BoundedHttpError::Timeout)?
}
