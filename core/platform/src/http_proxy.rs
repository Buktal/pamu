//! Dynamic OS system proxy caching (`ArcSwap` + TTL / focus refresh), `socks5://` -> `socks5h://`
//! remote-DNS upgrade, and strict `NO_PROXY` bypass list parsing & validation.

use std::{
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};

use arc_swap::ArcSwap;
use hyper_util::client::proxy::matcher::{
    Intercept as ProxyIntercept, Matcher as SystemProxyMatcher,
};
use reqwest::{Proxy, Url};

use crate::http::{PROXY_ENV_KEYS, normalize_custom_proxy_url};

/// Default loopback bypass entries always appended in `Custom` proxy mode.
const DEFAULT_LOOPBACK_NO_PROXY: &[&str] = &["localhost", "127.0.0.1", "::1"];

/// Maximum age of the cached OS system proxy matcher before lazy refresh in `System` mode.
pub const SYSTEM_PROXY_REFRESH_TTL: Duration = Duration::from_secs(5);

/// Cached system proxy matcher refreshed on window focus or after `SYSTEM_PROXY_REFRESH_TTL`.
struct CachedSystemProxy {
    matcher: Arc<SystemProxyMatcher>,
    refreshed_at: Instant,
}

static SYSTEM_PROXY_CACHE: OnceLock<ArcSwap<CachedSystemProxy>> = OnceLock::new();
static SYSTEM_PROXY_REFRESH_LOCK: Mutex<()> = Mutex::new(());

/// Reads the live OS/environment proxy settings off-worker when called inside multi-thread Tokio.
fn read_system_proxy_matcher() -> SystemProxyMatcher {
    match tokio::runtime::Handle::try_current() {
        Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
            tokio::task::block_in_place(SystemProxyMatcher::from_system)
        }
        _ => SystemProxyMatcher::from_system(),
    }
}

/// Returns the process-wide `ArcSwap` cache holding the latest dynamic system proxy matcher.
fn system_proxy_cache() -> &'static ArcSwap<CachedSystemProxy> {
    SYSTEM_PROXY_CACHE.get_or_init(|| {
        ArcSwap::from_pointee(CachedSystemProxy {
            matcher: Arc::new(read_system_proxy_matcher()),
            refreshed_at: Instant::now(),
        })
    })
}

/// Immediately reloads OS and environment system proxy settings into the lock-free `ArcSwap`
/// cache so active `System`-mode clients observe VPN/proxy toggles without rebuilding pools.
pub fn refresh_system_proxy_cache() {
    let _guard = SYSTEM_PROXY_REFRESH_LOCK
        .lock()
        .expect("system proxy refresh lock poisoned");
    let fresh = Arc::new(CachedSystemProxy {
        matcher: Arc::new(read_system_proxy_matcher()),
        refreshed_at: Instant::now(),
    });
    system_proxy_cache().store(fresh);
}

/// Loads the active system proxy matcher, triggering a single-flight refresh if `SYSTEM_PROXY_REFRESH_TTL` elapsed.
fn load_fresh_system_proxy_matcher() -> Arc<SystemProxyMatcher> {
    let cache = system_proxy_cache();
    let current = cache.load();
    if current.refreshed_at.elapsed() < SYSTEM_PROXY_REFRESH_TTL {
        return Arc::clone(&current.matcher);
    }
    let Ok(_guard) = SYSTEM_PROXY_REFRESH_LOCK.try_lock() else {
        return Arc::clone(&current.matcher);
    };
    let latest = cache.load();
    if latest.refreshed_at.elapsed() < SYSTEM_PROXY_REFRESH_TTL {
        return Arc::clone(&latest.matcher);
    }
    let refreshed = Arc::new(CachedSystemProxy {
        matcher: Arc::new(read_system_proxy_matcher()),
        refreshed_at: Instant::now(),
    });
    let matcher = Arc::clone(&refreshed.matcher);
    cache.store(refreshed);
    matcher
}

/// Transparently upgrades a `socks5://` proxy URL to `socks5h://` so DNS resolves remotely on the proxy.
pub fn upgrade_socks5_to_remote_dns(url: &str) -> String {
    if let Some((scheme, rest)) = url.split_once("://")
        && scheme.eq_ignore_ascii_case("socks5")
    {
        return format!("socks5h://{rest}");
    }
    url.to_string()
}

/// Resolves a target `Url` against `matcher`, upgrading any matched `socks5://` proxy to `socks5h://`.
pub(crate) fn resolve_proxy_with_matcher(matcher: &SystemProxyMatcher, url: &Url) -> Option<Url> {
    let uri: http::Uri = url.as_str().parse().ok()?;
    let intercept = matcher.intercept(&uri)?;
    intercept_to_proxy_url(&intercept)
}

/// Converts a `hyper-util` proxy `Intercept` into a `reqwest`-compatible `Url` preserving auth.
fn intercept_to_proxy_url(intercept: &ProxyIntercept) -> Option<Url> {
    let upgraded = upgrade_socks5_to_remote_dns(&intercept.uri().to_string());
    let mut url = Url::parse(&upgraded).ok()?;
    if let Some((user, pass)) = intercept.raw_auth() {
        let _ = url.set_username(user);
        let _ = url.set_password(Some(pass));
    } else if intercept.basic_auth().is_some()
        && let Some(env_url) = lookup_matching_env_proxy_url(&url)
    {
        return Some(env_url);
    }
    Some(url)
}

/// Preserves embedded HTTP basic-auth credentials from process proxy environment variables when
/// `hyper-util` folded them into an encoded `Proxy-Authorization` header.
fn lookup_matching_env_proxy_url(target: &Url) -> Option<Url> {
    for key in PROXY_ENV_KEYS {
        let Ok(raw) = std::env::var(key) else {
            continue;
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(parsed) = Url::parse(&upgrade_socks5_to_remote_dns(&normalize_custom_proxy_url(
            trimmed,
        ))) else {
            continue;
        };
        if (!parsed.username().is_empty() || parsed.password().is_some())
            && parsed.scheme().eq_ignore_ascii_case(target.scheme())
            && parsed.host_str().map(str::to_ascii_lowercase)
                == target.host_str().map(str::to_ascii_lowercase)
            && parsed.port_or_known_default() == target.port_or_known_default()
        {
            return Some(parsed);
        }
    }
    None
}

/// Resolves the effective OS/environment system proxy URL intercepting `url` using the shared
/// lock-free `ArcSwap` system proxy cache (avoiding blocking OS lookups on Tokio workers and
/// staying synchronized with `build_dynamic_system_proxy`).
pub fn resolve_effective_system_proxy_url(url: &Url) -> Option<Url> {
    let matcher = load_fresh_system_proxy_matcher();
    resolve_proxy_with_matcher(&matcher, url)
}

/// Builds a dynamic `reqwest::Proxy` backed by the `ArcSwap` system proxy cache for `System` mode.
pub(crate) fn build_dynamic_system_proxy() -> Proxy {
    Proxy::custom(resolve_effective_system_proxy_url)
}

/// Merges `localhost,127.0.0.1,::1` with any caller-supplied `no_proxy` entries (accepting both
/// `,` and `;` separators and deduplicating case-insensitively into standard comma-separated output).
pub fn merge_loopback_no_proxy(raw: Option<&str>) -> String {
    let mut entries: Vec<String> = DEFAULT_LOOPBACK_NO_PROXY
        .iter()
        .map(|s| (*s).to_string())
        .collect();
    if let Some(list) = raw {
        for item in list
            .split([',', ';'])
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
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

/// Validates a comma- or semicolon-separated `NO_PROXY` bypass list and returns a concrete
/// diagnostic error when an entry is malformed (whitespace, URL scheme, invalid port, or bad CIDR).
pub fn validate_no_proxy_list(raw: &str) -> Result<(), String> {
    if raw.chars().any(|ch| matches!(ch, '\r' | '\n' | '\0')) {
        return Err("noProxy must not contain control characters".to_string());
    }
    for entry in raw
        .split([',', ';'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        validate_no_proxy_entry(entry)?;
    }
    Ok(())
}

/// Validates a single trimmed `NO_PROXY` host, domain suffix, IP, `[ipv6]:port`, or CIDR entry.
fn validate_no_proxy_entry(entry: &str) -> Result<(), String> {
    if entry == "*" {
        return Ok(());
    }
    if entry.chars().any(char::is_whitespace) {
        return Err(format!(
            "Invalid NO_PROXY entry '{entry}': entries must not contain whitespace"
        ));
    }
    if entry.contains("://") || entry.contains('?') || entry.contains('#') {
        return Err(format!(
            "Invalid NO_PROXY entry '{entry}': omit URL schemes, queries, and fragments"
        ));
    }
    if let Some((ip_part, prefix_part)) = entry.split_once('/') {
        return validate_no_proxy_cidr(entry, ip_part, prefix_part);
    }
    if let Some(rest) = entry.strip_prefix('[') {
        return validate_no_proxy_bracketed_ipv6(entry, rest);
    }
    if entry.parse::<Ipv6Addr>().is_ok() {
        return Ok(());
    }
    let host_part = if let Some((host, port_text)) = entry.rsplit_once(':') {
        parse_no_proxy_port(entry, port_text)?;
        host
    } else {
        entry
    };
    validate_no_proxy_host(entry, host_part)
}

/// Validates a CIDR entry (`ip/prefix`) in a `NO_PROXY` list.
fn validate_no_proxy_cidr(entry: &str, ip_part: &str, prefix_part: &str) -> Result<(), String> {
    let ip = ip_part
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(ip_part)
        .parse::<IpAddr>()
        .map_err(|_| format!("Invalid NO_PROXY CIDR address '{entry}'"))?;
    let prefix = prefix_part
        .parse::<u8>()
        .map_err(|_| format!("Invalid NO_PROXY CIDR prefix '{entry}'"))?;
    let max_prefix = match ip {
        IpAddr::V4(_) => 32,
        IpAddr::V6(_) => 128,
    };
    if prefix > max_prefix {
        return Err(format!(
            "Invalid NO_PROXY CIDR prefix '{entry}': prefix must be <= {max_prefix}"
        ));
    }
    Ok(())
}

/// Validates a bracketed IPv6 entry (`[ipv6]` or `[ipv6]:port`) in a `NO_PROXY` list.
fn validate_no_proxy_bracketed_ipv6(entry: &str, after_open_bracket: &str) -> Result<(), String> {
    let Some((ipv6_text, after)) = after_open_bracket.split_once(']') else {
        return Err(format!("Invalid NO_PROXY IPv6 entry '{entry}'"));
    };
    ipv6_text
        .parse::<Ipv6Addr>()
        .map_err(|_| format!("Invalid NO_PROXY IPv6 address '{entry}'"))?;
    if let Some(port_text) = after.strip_prefix(':') {
        parse_no_proxy_port(entry, port_text)?;
    } else if !after.is_empty() {
        return Err(format!("Invalid NO_PROXY IPv6 entry '{entry}'"));
    }
    Ok(())
}

/// Validates a hostname, domain suffix (`.example.com`, `*.example.com`), or IPv4 literal.
fn validate_no_proxy_host(entry: &str, host_part: &str) -> Result<(), String> {
    let normalized_host = host_part
        .strip_prefix("*.")
        .or_else(|| host_part.strip_prefix('.'))
        .unwrap_or(host_part);
    if normalized_host.is_empty() {
        return Err(format!("Invalid NO_PROXY entry '{entry}': missing host"));
    }
    if normalized_host.parse::<Ipv4Addr>().is_ok() {
        return Ok(());
    }
    if normalized_host.starts_with('.')
        || normalized_host.ends_with('.')
        || normalized_host.contains("..")
        || !normalized_host.split('.').all(|label| {
            !label.is_empty()
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
        })
    {
        return Err(format!("Invalid NO_PROXY host or domain pattern '{entry}'"));
    }
    Ok(())
}

/// Parses a numeric port suffix (`1..=65535`) on a `NO_PROXY` entry.
fn parse_no_proxy_port(entry: &str, port_text: &str) -> Result<u16, String> {
    let port = port_text
        .parse::<u16>()
        .map_err(|_| format!("Invalid NO_PROXY port in '{entry}'"))?;
    if port == 0 {
        return Err(format!(
            "Invalid NO_PROXY port in '{entry}': port must be 1..=65535"
        ));
    }
    Ok(port)
}
