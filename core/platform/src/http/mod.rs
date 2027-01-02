//! Shared process-wide `reqwest::Client` pool, outbound proxy configuration, and enterprise custom
//! `.pem` root CA management.
//!
//! Centralizes HTTP client construction so connection pools, TLS root trust (`native-tls` +
//! optional custom `.pem` via `tls_certs_merge`), user agent, and outbound proxy policies
//! (`system`, `direct`, `custom` + `NO_PROXY`) remain consistent across runtime pricing, remote
//! MCP probes, endpoint probes, remote skills downloads, provider transports, and updater checks.

mod bounded;
mod ca_certs;
mod ssrf;

use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock, RwLock},
    time::Duration,
};

use arc_swap::{ArcSwap, Guard};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use reqwest::{Certificate, Client, ClientBuilder, NoProxy, Proxy, Url, redirect::Policy};
use serde::{Deserialize, Serialize};

pub use bounded::{BoundedHttpError, get_bounded_bytes, read_bounded_response};
pub use ca_certs::{
    LoadedCustomCaCerts, MAX_CUSTOM_CA_CERT_BYTES, MAX_CUSTOM_CA_CERT_PATH_CHARS,
    MERGED_CA_BUNDLE_FILENAME, build_merged_ca_bundle_pem, encode_der_as_pem,
    load_custom_ca_pem_file, load_system_root_certs_der, normalize_custom_ca_cert_path,
    parse_custom_ca_pem_bytes, validate_custom_ca_cert_path_syntax, write_merged_ca_bundle_atomic,
};
pub use ssrf::{is_blocked_ssrf_ip, is_blocked_ssrf_ip_allowing_local};

use crate::http_proxy::build_dynamic_system_proxy;
pub use crate::http_proxy::{
    SYSTEM_PROXY_REFRESH_TTL, merge_loopback_no_proxy, refresh_system_proxy_cache,
    resolve_effective_system_proxy_url, upgrade_socks5_to_remote_dns, validate_no_proxy_list,
};

/// Typed error distinguishing outbound proxy failures from custom CA certificate failures.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum ProxyConfigError {
    #[error("{0}")]
    Proxy(String),
    #[error("{0}")]
    CustomCa(String),
}

impl ProxyConfigError {
    /// Returns the error diagnostic text without consuming `self`.
    pub fn as_str(&self) -> &str {
        match self {
            Self::Proxy(msg) | Self::CustomCa(msg) => msg,
        }
    }

    /// Consumes `self` and returns the inner error diagnostic string.
    pub fn into_message(self) -> String {
        match self {
            Self::Proxy(msg) | Self::CustomCa(msg) => msg,
        }
    }
}

impl From<ProxyConfigError> for String {
    fn from(error: ProxyConfigError) -> Self {
        error.into_message()
    }
}

impl From<&str> for ProxyConfigError {
    fn from(message: &str) -> Self {
        Self::Proxy(message.to_string())
    }
}

impl From<String> for ProxyConfigError {
    fn from(message: String) -> Self {
        Self::Proxy(message)
    }
}

/// Outbound network proxy policy for Pamu HTTP requests and child CLI environments.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutboundProxyMode {
    #[default]
    System,
    Direct,
    Custom,
}

/// Configured outbound proxy policy, optional custom proxy URL / bypass list, and optional custom `.pem` CA path.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboundProxyConfig {
    #[serde(default)]
    pub mode: OutboundProxyMode,
    #[serde(default)]
    pub custom_url: Option<String>,
    #[serde(default)]
    pub no_proxy: Option<String>,
    #[serde(default)]
    pub custom_ca_cert_path: Option<String>,
}

pub(crate) const PROXY_ENV_KEYS: &[&str] = &[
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
    /// Validates proxy fields, custom proxy URL syntax/scheme/host/credentials, and custom CA path
    /// syntax without echoing the raw `customUrl` in error diagnostics.
    pub fn validate(&self) -> Result<(), ProxyConfigError> {
        if let Some(url) = self.custom_url.as_deref() {
            reject_control_chars("customUrl", url).map_err(ProxyConfigError::Proxy)?;
        }
        if let Some(no_proxy) = self.no_proxy.as_deref() {
            validate_no_proxy_list(no_proxy).map_err(ProxyConfigError::Proxy)?;
        }
        if let Some(ca_path) = self.custom_ca_cert_path.as_deref() {
            validate_custom_ca_cert_path_syntax(ca_path).map_err(ProxyConfigError::CustomCa)?;
        }
        if self.mode == OutboundProxyMode::Custom {
            let raw = self
                .custom_url
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .ok_or_else(|| {
                    ProxyConfigError::Proxy(
                        "Custom proxy mode requires a non-empty proxy URL".to_string(),
                    )
                })?;
            let normalized = normalize_custom_proxy_url(raw);
            let parsed = Url::parse(&normalized).map_err(|err| {
                ProxyConfigError::Proxy(format!("Invalid custom proxy URL: {err}"))
            })?;
            if !matches!(parsed.scheme(), "http" | "https" | "socks5" | "socks5h") {
                return Err(ProxyConfigError::Proxy(format!(
                    "Unsupported proxy scheme '{}'; expected http, https, socks5, or socks5h",
                    parsed.scheme()
                )));
            }
            if !parsed.username().is_empty() || parsed.password().is_some() {
                return Err(ProxyConfigError::Proxy(
                    "Custom proxy URL must not embed credentials".to_string(),
                ));
            }
            if !parsed.has_host() || parsed.host_str().is_none_or(str::is_empty) {
                return Err(ProxyConfigError::Proxy(
                    "Custom proxy URL must include a host".to_string(),
                ));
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
                let proxy_url = upgrade_socks5_to_remote_dns(&normalized);
                let mut proxy = Proxy::all(proxy_url)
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
        self.child_env_overrides_with_credentials_and_ca(None, None)
    }

    /// Computes child-process proxy env overrides including optional hydrated proxy credentials
    /// and automatic `localhost,127.0.0.1,::1` bypass entries.
    pub fn child_env_overrides_with_credentials(
        &self,
        credentials: Option<&OutboundProxyCredentials>,
    ) -> Vec<(&'static str, Option<String>)> {
        self.child_env_overrides_with_credentials_and_ca(credentials, None)
    }

    /// Computes child-process proxy and custom CA env overrides.
    /// When `custom_ca_cert_path` is active, sets `NODE_EXTRA_CA_CERTS` directly to the user `.pem`
    /// and `SSL_CERT_FILE` strictly to the host-merged OS + custom bundle (never the raw `.pem`).
    pub fn child_env_overrides_with_credentials_and_ca(
        &self,
        credentials: Option<&OutboundProxyCredentials>,
        merged_ca_bundle_path: Option<&Path>,
    ) -> Vec<(&'static str, Option<String>)> {
        let mut overrides: Vec<(&'static str, Option<String>)> = match self.mode {
            OutboundProxyMode::System => Vec::new(),
            OutboundProxyMode::Direct => PROXY_ENV_KEYS.iter().map(|&key| (key, None)).collect(),
            OutboundProxyMode::Custom => {
                if let Some(raw) = trimmed_non_empty(self.custom_url.as_deref()) {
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
                    let all_proxy_url = upgrade_socks5_to_remote_dns(&effective_url);
                    let mut list: Vec<(&'static str, Option<String>)> = PROXY_ENV_KEYS
                        .iter()
                        .map(|&key| {
                            let value = if key.eq_ignore_ascii_case("ALL_PROXY") {
                                all_proxy_url.clone()
                            } else {
                                effective_url.clone()
                            };
                            (key, Some(value))
                        })
                        .collect();
                    let no_proxy = merge_loopback_no_proxy(self.no_proxy.as_deref());
                    list.push(("NO_PROXY", Some(no_proxy.clone())));
                    list.push(("no_proxy", Some(no_proxy)));
                    list
                } else {
                    Vec::new()
                }
            }
        };

        if let Some(raw_ca) = normalize_custom_ca_cert_path(self.custom_ca_cert_path.as_deref()) {
            overrides.push(("NODE_EXTRA_CA_CERTS", Some(raw_ca)));
            if let Some(merged_path) = merged_ca_bundle_path {
                overrides.push((
                    "SSL_CERT_FILE",
                    Some(merged_path.to_string_lossy().into_owned()),
                ));
            }
        }
        overrides
    }
}

struct SharedHttpPool {
    config: OutboundProxyConfig,
    credentials: Option<OutboundProxyCredentials>,
    custom_root_certs: Vec<Certificate>,
    merged_ca_bundle_path: Option<PathBuf>,
    outbound: Client,
    outbound_no_redirect: Client,
    outbound_same_origin_redirect: Client,
    loopback_no_redirect: Client,
    loopback_same_origin_redirect: Client,
}

static SHARED_HTTP_POOL: OnceLock<ArcSwap<SharedHttpPool>> = OnceLock::new();
static CA_BUNDLE_CACHE_DIR: OnceLock<RwLock<Option<PathBuf>>> = OnceLock::new();
static HTTP_POOL_RECONFIGURE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

/// Returns the process-wide mutex serializing shared HTTP pool reconfiguration and CA refreshes.
fn pool_reconfigure_lock() -> &'static Mutex<()> {
    HTTP_POOL_RECONFIGURE_LOCK.get_or_init(|| Mutex::new(()))
}

/// Configures the host-owned cache directory (`<data_dir>/cache`) where `ca-bundle.pem` is stored.
pub fn set_ca_bundle_cache_dir(cache_dir: PathBuf) {
    let slot = CA_BUNDLE_CACHE_DIR.get_or_init(|| RwLock::new(None));
    if let Ok(mut guard) = slot.write() {
        *guard = Some(cache_dir);
    }
}

/// Resolves the effective cache directory for `ca-bundle.pem` (explicit override > configured host
/// cache dir > OS cache dir fallback).
fn resolve_ca_bundle_cache_dir(explicit: Option<&Path>) -> Option<PathBuf> {
    if let Some(dir) = explicit {
        return Some(dir.to_path_buf());
    }
    if let Some(slot) = CA_BUNDLE_CACHE_DIR.get()
        && let Ok(guard) = slot.read()
        && let Some(dir) = guard.as_ref()
    {
        return Some(dir.clone());
    }
    dirs::cache_dir().map(|dir| dir.join("pamu"))
}

/// Returns the default shared HTTP client honoring the configured outbound proxy and custom CA policy.
pub fn shared_http_client() -> Client {
    pool_load().outbound.clone()
}

/// Returns a shared HTTP client with redirects disabled that honors the outbound proxy and custom CA policy.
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

/// Returns an atomic snapshot of proxy config, credentials, and effective custom root certificates
/// for external `reqwest::ClientBuilder` consumers (such as `tauri-plugin-updater`).
pub fn current_outbound_proxy_with_credentials_and_certs() -> (
    OutboundProxyConfig,
    Option<OutboundProxyCredentials>,
    Vec<Certificate>,
) {
    let pool = pool_load();
    (
        pool.config.clone(),
        pool.credentials.clone(),
        pool.custom_root_certs.clone(),
    )
}

/// Returns the path of the cached merged OS + custom `.pem` bundle when custom CA is active.
pub fn current_merged_ca_bundle_path() -> Option<PathBuf> {
    pool_load().merged_ca_bundle_path.clone()
}

/// Computes child-process proxy and CA environment overrides from an atomic pool snapshot.
pub fn current_outbound_proxy_child_env_overrides() -> Vec<(&'static str, Option<String>)> {
    let pool = pool_load();
    pool.config.child_env_overrides_with_credentials_and_ca(
        pool.credentials.as_ref(),
        pool.merged_ca_bundle_path.as_deref(),
    )
}

/// Validates and updates the global outbound proxy and custom CA policy without separate credentials.
pub fn configure_outbound_proxy(config: OutboundProxyConfig) -> Result<(), ProxyConfigError> {
    configure_outbound_proxy_with_credentials_and_cache_dir(config, None, None)
}

/// Validates and updates the global outbound proxy policy, credentials, and custom `.pem` root CA,
/// rebuilding clients and cached merged CA bundle atomically without disrupting the existing pool on error.
pub fn configure_outbound_proxy_with_credentials(
    config: OutboundProxyConfig,
    credentials: Option<OutboundProxyCredentials>,
) -> Result<(), ProxyConfigError> {
    configure_outbound_proxy_with_credentials_and_cache_dir(config, credentials, None)
}

/// Validates and updates proxy settings, credentials, custom `.pem` root certificates, and the
/// merged `<cache_dir>/ca-bundle.pem` cache atomically, leaving the prior pool intact on failure.
pub fn configure_outbound_proxy_with_credentials_and_cache_dir(
    config: OutboundProxyConfig,
    credentials: Option<OutboundProxyCredentials>,
    cache_dir: Option<&Path>,
) -> Result<(), ProxyConfigError> {
    let _guard = pool_reconfigure_lock()
        .lock()
        .expect("HTTP pool reconfigure lock poisoned");
    configure_outbound_proxy_locked(config, credentials, cache_dir)
}

/// Rebuilds and atomically swaps the shared HTTP pool while the caller holds `HTTP_POOL_RECONFIGURE_LOCK`.
fn configure_outbound_proxy_locked(
    config: OutboundProxyConfig,
    credentials: Option<OutboundProxyCredentials>,
    cache_dir: Option<&Path>,
) -> Result<(), ProxyConfigError> {
    let normalized = normalize_config(config);
    normalized.validate()?;
    let effective_credentials = if normalized.mode == OutboundProxyMode::Custom {
        credentials
    } else {
        None
    };
    let resolved_cache_dir = resolve_ca_bundle_cache_dir(cache_dir);
    let (custom_certs, custom_pem_bytes) = match normalized.custom_ca_cert_path.as_deref() {
        Some(path) => {
            let loaded =
                load_custom_ca_pem_file(Path::new(path)).map_err(ProxyConfigError::CustomCa)?;
            (loaded.certs, Some(loaded.raw_pem_bytes))
        }
        None => (Vec::new(), None),
    };

    let mut effective_certs = custom_certs;
    effective_certs.extend(ca_certs::load_hydrated_login_shell_extra_certs());

    let merged_ca_bundle_path = match custom_pem_bytes.as_deref() {
        Some(pem_bytes) => {
            let dir = resolved_cache_dir.as_deref().ok_or_else(|| {
                ProxyConfigError::CustomCa(
                    "Could not resolve cache directory for merged CA certificate bundle"
                        .to_string(),
                )
            })?;
            Some(
                write_merged_ca_bundle_atomic(dir, pem_bytes)
                    .map_err(ProxyConfigError::CustomCa)?,
            )
        }
        None => None,
    };

    let next = Arc::new(
        build_pool(
            normalized,
            effective_credentials,
            effective_certs,
            merged_ca_bundle_path,
        )
        .map_err(ProxyConfigError::Proxy)?,
    );
    shared_pool_slot().store(next);
    if custom_pem_bytes.is_none()
        && let Some(dir) = resolved_cache_dir.as_deref()
    {
        ca_certs::remove_merged_ca_bundle(dir);
    }
    Ok(())
}

/// Best-effort rebuilds an already-initialized shared HTTP pool after macOS/Linux login-shell env
/// hydration changes TLS certificate variables; skips eager pool construction when uninitialized.
pub(crate) fn refresh_after_login_shell_hydration() {
    let _guard = pool_reconfigure_lock()
        .lock()
        .expect("HTTP pool reconfigure lock poisoned");
    let Some(slot) = SHARED_HTTP_POOL.get() else {
        return;
    };
    let current = slot.load();
    let _ =
        configure_outbound_proxy_locked(current.config.clone(), current.credentials.clone(), None);
}

/// Returns the initialized lock-free `ArcSwap` slot holding the shared HTTP client pool.
fn shared_pool_slot() -> &'static ArcSwap<SharedHttpPool> {
    SHARED_HTTP_POOL.get_or_init(|| {
        let hydrated_certs = ca_certs::load_hydrated_login_shell_extra_certs();
        ArcSwap::from_pointee(
            build_pool(OutboundProxyConfig::default(), None, hydrated_certs, None)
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
    Policy::custom(|attempt| {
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
        if same_origin {
            attempt.follow()
        } else {
            attempt.error("cross-origin redirect blocked")
        }
    })
}

/// Applies optional custom root CA certificates onto `builder` via `tls_certs_merge`, keeping
/// native OS root trust intact so public HTTPS endpoints continue to validate normally.
pub fn apply_custom_root_certs(builder: ClientBuilder, certs: &[Certificate]) -> ClientBuilder {
    if certs.is_empty() {
        builder
    } else {
        builder.tls_certs_merge(certs.iter().cloned())
    }
}

/// Builds a no-redirect HTTP client using a caller-supplied DNS resolver, active proxy policy,
/// and active custom root CA certificates (preserving system root trust).
pub fn build_no_redirect_http_client_with_dns_resolver(
    loopback: bool,
    connect_timeout: Duration,
    resolver: Arc<dyn reqwest::dns::Resolve>,
) -> Result<Client, String> {
    let pool = pool_load();
    let mut builder = Client::builder()
        .user_agent(user_agent())
        .connect_timeout(connect_timeout)
        .redirect(Policy::none())
        .dns_resolver(resolver);
    builder = apply_custom_root_certs(builder, &pool.custom_root_certs);
    if loopback {
        builder = builder.no_proxy();
    } else {
        builder = apply_proxy(builder, &pool.config, pool.credentials.as_ref())?;
    }
    builder
        .build()
        .map_err(|err| format!("Failed to build pinned-DNS HTTP client: {err}"))
}

/// Builds all shared `reqwest::Client` instances for the given normalized proxy config, credentials,
/// and merged custom root certificates.
fn build_pool(
    config: OutboundProxyConfig,
    credentials: Option<OutboundProxyCredentials>,
    custom_root_certs: Vec<Certificate>,
    merged_ca_bundle_path: Option<PathBuf>,
) -> Result<SharedHttpPool, String> {
    let creds = credentials.as_ref();
    let certs = custom_root_certs.as_slice();
    let outbound = build_outbound_client(
        &config,
        creds,
        certs,
        Duration::from_secs(15),
        Policy::default(),
    )?;
    let outbound_no_redirect = build_outbound_client(
        &config,
        creds,
        certs,
        Duration::from_secs(3),
        Policy::none(),
    )?;
    let outbound_same_origin_redirect = build_outbound_client(
        &config,
        creds,
        certs,
        Duration::from_secs(10),
        same_origin_redirect_policy(),
    )?;
    let loopback_no_redirect = apply_custom_root_certs(
        Client::builder()
            .user_agent(user_agent())
            .connect_timeout(Duration::from_secs(3))
            .redirect(Policy::none())
            .no_proxy(),
        certs,
    )
    .build()
    .map_err(|err| format!("Failed to build loopback HTTP client: {err}"))?;
    let loopback_same_origin_redirect = apply_custom_root_certs(
        Client::builder()
            .user_agent(user_agent())
            .connect_timeout(Duration::from_secs(10))
            .redirect(same_origin_redirect_policy())
            .no_proxy(),
        certs,
    )
    .build()
    .map_err(|err| format!("Failed to build loopback same-origin HTTP client: {err}"))?;
    Ok(SharedHttpPool {
        config,
        credentials,
        custom_root_certs,
        merged_ca_bundle_path,
        outbound,
        outbound_no_redirect,
        outbound_same_origin_redirect,
        loopback_no_redirect,
        loopback_same_origin_redirect,
    })
}

/// Builds an outbound client with explicit connect timeout, redirect policy, proxy, and custom CAs.
fn build_outbound_client(
    config: &OutboundProxyConfig,
    credentials: Option<&OutboundProxyCredentials>,
    custom_root_certs: &[Certificate],
    connect_timeout: Duration,
    redirect_policy: Policy,
) -> Result<Client, String> {
    let mut builder = Client::builder()
        .user_agent(user_agent())
        .connect_timeout(connect_timeout)
        .redirect(redirect_policy);
    builder = apply_custom_root_certs(builder, custom_root_certs);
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
    match config.mode {
        OutboundProxyMode::Direct => Ok(builder.no_proxy()),
        OutboundProxyMode::System => Ok(builder.proxy(build_dynamic_system_proxy())),
        OutboundProxyMode::Custom => {
            match config.build_reqwest_proxy_with_credentials(credentials)? {
                Some(proxy) => Ok(builder.proxy(proxy)),
                None => Ok(builder),
            }
        }
    }
}

/// Normalizes optional string fields in `OutboundProxyConfig` by trimming empty values to `None`.
fn normalize_config(config: OutboundProxyConfig) -> OutboundProxyConfig {
    OutboundProxyConfig {
        mode: config.mode,
        custom_url: trimmed_non_empty(config.custom_url.as_deref()).map(str::to_string),
        no_proxy: trimmed_non_empty(config.no_proxy.as_deref()).map(str::to_string),
        custom_ca_cert_path: normalize_custom_ca_cert_path(config.custom_ca_cert_path.as_deref()),
    }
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
