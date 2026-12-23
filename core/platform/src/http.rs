//! Shared process-wide `reqwest::Client` pool and outbound proxy configuration.
//!
//! Centralizes HTTP client construction so connection pools, TLS configuration, user agent,
//! and outbound proxy policies (`system`, `direct`, `custom` + `NO_PROXY`) remain consistent
//! across runtime pricing, remote MCP probes, provider transports, and updater checks.

use std::{
    sync::{OnceLock, RwLock},
    time::Duration,
};

use reqwest::{Client, ClientBuilder, NoProxy, Proxy, Url, redirect::Policy};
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
            let parsed =
                Url::parse(raw).map_err(|err| format!("Invalid custom proxy URL: {err}"))?;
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

    /// Builds a validated `reqwest::Proxy` for `Custom` mode, returning `None` for `System` or `Direct`.
    pub fn build_reqwest_proxy(&self) -> Result<Option<Proxy>, String> {
        match self.mode {
            OutboundProxyMode::System | OutboundProxyMode::Direct => Ok(None),
            OutboundProxyMode::Custom => {
                self.validate()?;
                let url = trimmed_non_empty(self.custom_url.as_deref()).ok_or_else(|| {
                    "Custom proxy mode requires a non-empty proxy URL".to_string()
                })?;
                let mut proxy = Proxy::all(url)
                    .map_err(|_| "Failed to configure custom proxy URL".to_string())?;
                if let Some(no_proxy) = trimmed_non_empty(self.no_proxy.as_deref()) {
                    proxy = proxy.no_proxy(NoProxy::from_string(no_proxy));
                }
                Ok(Some(proxy))
            }
        }
    }

    /// Computes environment variable overrides (`Some` = set, `None` = remove) for child processes.
    pub fn child_env_overrides(&self) -> Vec<(&'static str, Option<String>)> {
        match self.mode {
            OutboundProxyMode::System => Vec::new(),
            OutboundProxyMode::Direct => PROXY_ENV_KEYS.iter().map(|&key| (key, None)).collect(),
            OutboundProxyMode::Custom => {
                let Some(url) = trimmed_non_empty(self.custom_url.as_deref()) else {
                    return Vec::new();
                };
                let mut overrides: Vec<(&'static str, Option<String>)> = PROXY_ENV_KEYS
                    .iter()
                    .map(|&key| (key, Some(url.to_string())))
                    .collect();
                let no_proxy = trimmed_non_empty(self.no_proxy.as_deref()).map(str::to_string);
                overrides.push(("NO_PROXY", no_proxy.clone()));
                overrides.push(("no_proxy", no_proxy));
                overrides
            }
        }
    }
}

struct SharedHttpPool {
    config: OutboundProxyConfig,
    outbound: Client,
    outbound_no_redirect: Client,
    loopback_no_redirect: Client,
}

static SHARED_HTTP_POOL: OnceLock<RwLock<SharedHttpPool>> = OnceLock::new();

/// Returns the default shared HTTP client honoring the configured outbound proxy policy.
pub fn shared_http_client() -> Client {
    pool_read().outbound.clone()
}

/// Returns a shared HTTP client with redirects disabled that honors the outbound proxy policy.
pub fn shared_no_redirect_http_client() -> Client {
    pool_read().outbound_no_redirect.clone()
}

/// Returns a shared HTTP client bypassing proxies with redirects disabled for loopback endpoints.
pub fn shared_loopback_http_client() -> Client {
    pool_read().loopback_no_redirect.clone()
}

/// Returns the active outbound proxy configuration.
pub fn current_outbound_proxy() -> OutboundProxyConfig {
    pool_read().config.clone()
}

/// Validates and updates the global outbound proxy policy, rebuilding shared clients atomically.
pub fn configure_outbound_proxy(config: OutboundProxyConfig) -> Result<(), String> {
    let normalized = normalize_config(config);
    normalized.validate()?;
    let next = build_pool(normalized)?;
    let mut guard = SHARED_HTTP_POOL
        .get_or_init(|| {
            RwLock::new(
                build_pool(OutboundProxyConfig::default())
                    .expect("default shared HTTP client pool must build"),
            )
        })
        .write()
        .expect("http client pool lock poisoned");
    *guard = next;
    Ok(())
}

/// Acquires a read lock on the initialized shared HTTP pool.
fn pool_read() -> std::sync::RwLockReadGuard<'static, SharedHttpPool> {
    SHARED_HTTP_POOL
        .get_or_init(|| {
            RwLock::new(
                build_pool(OutboundProxyConfig::default())
                    .expect("default shared HTTP client pool must build"),
            )
        })
        .read()
        .expect("http client pool lock poisoned")
}

/// Builds all three shared `reqwest::Client` instances for the given normalized proxy config.
fn build_pool(config: OutboundProxyConfig) -> Result<SharedHttpPool, String> {
    let outbound = build_outbound_client(&config, Duration::from_secs(15), false)?;
    let outbound_no_redirect = build_outbound_client(&config, Duration::from_secs(3), true)?;
    let loopback_no_redirect = Client::builder()
        .user_agent(user_agent())
        .connect_timeout(Duration::from_secs(3))
        .redirect(Policy::none())
        .no_proxy()
        .build()
        .map_err(|err| format!("Failed to build loopback HTTP client: {err}"))?;
    Ok(SharedHttpPool {
        config,
        outbound,
        outbound_no_redirect,
        loopback_no_redirect,
    })
}

/// Builds an outbound client with explicit connect timeout, optional redirect block, and proxy.
fn build_outbound_client(
    config: &OutboundProxyConfig,
    connect_timeout: Duration,
    disable_redirects: bool,
) -> Result<Client, String> {
    let mut builder = Client::builder()
        .user_agent(user_agent())
        .connect_timeout(connect_timeout);
    if disable_redirects {
        builder = builder.redirect(Policy::none());
    }
    builder = apply_proxy(builder, config)?;
    builder
        .build()
        .map_err(|err| format!("Failed to build shared HTTP client: {err}"))
}

/// Applies the `OutboundProxyConfig` onto a `reqwest::ClientBuilder` without echoing raw proxy URLs.
fn apply_proxy(
    builder: ClientBuilder,
    config: &OutboundProxyConfig,
) -> Result<ClientBuilder, String> {
    if config.mode == OutboundProxyMode::Direct {
        return Ok(builder.no_proxy());
    }
    match config.build_reqwest_proxy()? {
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
