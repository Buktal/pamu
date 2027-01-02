//! SSRF-hardened bounded HTTP transport with explicit allowlisted redirect following,
//! per-hop auth-header stripping, pinned-DNS IP validation, and strict byte/timeout caps.

use std::{
    future::Future,
    net::SocketAddr,
    path::Path,
    pin::Pin,
    sync::Arc,
    time::{Duration, Instant},
};

pub use pamu_platform::http::is_blocked_ssrf_ip as is_ssrf_blocked_ip;
use pamu_platform::http::{
    BoundedHttpError, build_no_redirect_http_client_with_dns_resolver, read_bounded_response,
};
use tokio::io::AsyncWriteExt as _;
use url::Url;

use crate::ExtensionsError;

use super::{SKILLS_REMOTE_MAX_REDIRECTS, source::extract_literal_ip};

/// DNS resolution timeout applied per redirect hop.
const DNS_RESOLVE_TIMEOUT: Duration = Duration::from_secs(5);

/// Boxed future alias for the `RemoteHttpTransport` seam.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Error classification distinguishing directory search vs archive download failures.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum RemoteErrorKind {
    Registry,
    Archive,
}

/// Explicit per-flow redirect allowlist governing permitted target hosts, scheme, and port.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RedirectScope {
    /// Allows `github.com` -> `codeload.github.com` / `objects.githubusercontent.com` over HTTPS.
    GitHubArchive,
    /// Allows strictly same-host redirects on `gitlab.com` over HTTPS.
    GitLabArchive,
    /// Allows same-host redirects for skills directory search (plus `skills.sh` <-> `www.skills.sh`).
    RegistrySearch {
        scheme: String,
        host: String,
        port: u16,
        allow_loopback_http: bool,
    },
}

impl RedirectScope {
    /// Returns whether `self` permits loopback HTTP/HTTPS (strictly for explicit loopback registry override).
    pub(super) fn allows_loopback(&self) -> bool {
        matches!(
            self,
            Self::RegistrySearch {
                allow_loopback_http: true,
                ..
            }
        )
    }

    /// Validates whether `url` satisfies this scope's scheme, port, and host allowlist rules.
    pub fn allows_url(&self, url: &Url) -> Result<(), ExtensionsError> {
        if !url.username().is_empty() || url.password().is_some() {
            return Err(ExtensionsError::SkillRemoteTargetBlocked(
                "Redirect or target URL must not embed credentials".into(),
            ));
        }
        let host = url
            .host_str()
            .map(|h| h.trim_end_matches('.').to_ascii_lowercase())
            .filter(|h| !h.is_empty())
            .ok_or_else(|| {
                ExtensionsError::SkillRemoteTargetBlocked("Target URL is missing a host".into())
            })?;
        let port = url.port_or_known_default().unwrap_or(0);

        match self {
            Self::GitHubArchive => {
                if url.scheme() != "https" || port != 443 {
                    return Err(ExtensionsError::SkillRemoteTargetBlocked(
                        "GitHub archive download requires HTTPS on port 443".into(),
                    ));
                }
                if !matches!(
                    host.as_str(),
                    "github.com" | "codeload.github.com" | "objects.githubusercontent.com"
                ) {
                    return Err(ExtensionsError::SkillRemoteTargetBlocked(format!(
                        "Blocked non-allowlisted GitHub redirect host '{host}'"
                    )));
                }
                Ok(())
            }
            Self::GitLabArchive => {
                if url.scheme() != "https" || port != 443 {
                    return Err(ExtensionsError::SkillRemoteTargetBlocked(
                        "GitLab archive download requires HTTPS on port 443".into(),
                    ));
                }
                if host != "gitlab.com" {
                    return Err(ExtensionsError::SkillRemoteTargetBlocked(format!(
                        "Blocked cross-origin GitLab redirect host '{host}'"
                    )));
                }
                Ok(())
            }
            Self::RegistrySearch {
                scheme,
                host: origin_host,
                port: origin_port,
                allow_loopback_http,
            } => {
                if *allow_loopback_http {
                    if !url.scheme().eq_ignore_ascii_case(scheme)
                        || host != *origin_host
                        || port != *origin_port
                    {
                        return Err(ExtensionsError::SkillRemoteTargetBlocked(
                            "Loopback registry override cannot redirect cross-origin".into(),
                        ));
                    }
                    return Ok(());
                }
                if url.scheme() != "https" || port != *origin_port {
                    return Err(ExtensionsError::SkillRemoteTargetBlocked(
                        "Skills directory requires HTTPS on the configured port".into(),
                    ));
                }
                let allowed_skills_alias =
                    matches!(origin_host.as_str(), "skills.sh" | "www.skills.sh")
                        && matches!(host.as_str(), "skills.sh" | "www.skills.sh");
                if host != *origin_host && !allowed_skills_alias {
                    return Err(ExtensionsError::SkillRemoteTargetBlocked(format!(
                        "Blocked cross-origin skills directory redirect to '{host}'"
                    )));
                }
                Ok(())
            }
        }
    }
}

/// Transport seam abstracting DNS resolution and single-hop no-redirect HTTP execution so
/// production uses pinned-DNS `reqwest` and tests can wire deterministic loopback HTTP servers.
pub trait RemoteHttpTransport: Send + Sync {
    /// Resolves `host:port` to candidate socket addresses prior to SSRF IP filtering.
    fn resolve_host<'a>(
        &'a self,
        host: &'a str,
        port: u16,
    ) -> BoxFuture<'a, Result<Vec<SocketAddr>, ExtensionsError>>;

    /// Sends a single auth-header-free, no-redirect HTTP GET request pinned to `resolved_addrs`.
    fn send_no_redirect<'a>(
        &'a self,
        url: &'a Url,
        resolved_addrs: Vec<SocketAddr>,
        accept: &'static str,
        loopback: bool,
        timeout: Duration,
    ) -> BoxFuture<'a, Result<reqwest::Response, ExtensionsError>>;
}

/// DNS resolver pinning `reqwest` strictly to pre-validated target IPs for the current hop
/// while resolving any distinct outbound proxy hostname normally via Tokio DNS lookup.
pub(super) struct PinnedDnsResolver {
    target_host: String,
    target_addrs: Vec<SocketAddr>,
}

impl PinnedDnsResolver {
    /// Creates a pinned DNS resolver bound strictly to `target_host` and its validated `target_addrs`.
    pub(super) fn new(target_host: &str, target_addrs: Vec<SocketAddr>) -> Self {
        Self {
            target_host: target_host.trim_end_matches('.').to_ascii_lowercase(),
            target_addrs,
        }
    }

    /// Resolves `hostname`: returns pinned `target_addrs` for `target_host` (ASCII case-insensitive,
    /// ignoring trailing dot) and delegates distinct hostnames (such as an outbound proxy) to `lookup_host`.
    pub(super) fn resolve_host_name(&self, hostname: &str) -> reqwest::dns::Resolving {
        if hostname
            .trim_end_matches('.')
            .eq_ignore_ascii_case(&self.target_host)
        {
            let addrs = self.target_addrs.clone();
            return Box::pin(async move {
                let iter: reqwest::dns::Addrs = Box::new(addrs.into_iter());
                Ok(iter)
            });
        }
        let host = hostname.to_string();
        Box::pin(async move {
            let addrs: Vec<SocketAddr> = tokio::time::timeout(
                DNS_RESOLVE_TIMEOUT,
                tokio::net::lookup_host((host.as_str(), 0)),
            )
            .await
            .map_err(|_| -> Box<dyn std::error::Error + Send + Sync> {
                Box::new(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "Proxy DNS resolution timed out",
                ))
            })?
            .map_err(|err| -> Box<dyn std::error::Error + Send + Sync> { Box::new(err) })?
            .collect();
            if addrs.is_empty() {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "Proxy DNS resolution returned no addresses",
                ))
                    as Box<dyn std::error::Error + Send + Sync>);
            }
            let iter: reqwest::dns::Addrs = Box::new(addrs.into_iter());
            Ok(iter)
        })
    }
}

impl reqwest::dns::Resolve for PinnedDnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        self.resolve_host_name(name.as_str())
    }
}

/// Production `RemoteHttpTransport` backed by Tokio DNS resolution and `pamu_platform::http`.
#[derive(Clone, Copy, Debug, Default)]
pub struct ReqwestRemoteTransport;

impl RemoteHttpTransport for ReqwestRemoteTransport {
    fn resolve_host<'a>(
        &'a self,
        host: &'a str,
        port: u16,
    ) -> BoxFuture<'a, Result<Vec<SocketAddr>, ExtensionsError>> {
        let host = host.to_string();
        Box::pin(async move {
            let resolved = tokio::time::timeout(
                DNS_RESOLVE_TIMEOUT,
                tokio::net::lookup_host((host.as_str(), port)),
            )
            .await
            .map_err(|_| {
                ExtensionsError::SkillRemoteDownloadFailed("DNS resolution timed out".into())
            })?
            .map_err(|err| {
                ExtensionsError::SkillRemoteDownloadFailed(format!("DNS resolution failed: {err}"))
            })?
            .collect::<Vec<_>>();
            if resolved.is_empty() {
                return Err(ExtensionsError::SkillRemoteDownloadFailed(
                    "DNS resolution returned no addresses".into(),
                ));
            }
            Ok(resolved)
        })
    }

    fn send_no_redirect<'a>(
        &'a self,
        url: &'a Url,
        resolved_addrs: Vec<SocketAddr>,
        accept: &'static str,
        loopback: bool,
        timeout: Duration,
    ) -> BoxFuture<'a, Result<reqwest::Response, ExtensionsError>> {
        let url = url.clone();
        Box::pin(async move {
            let target_host = url.host_str().ok_or_else(|| {
                ExtensionsError::SkillRemoteTargetBlocked("Target URL is missing a host".into())
            })?;
            let client = build_no_redirect_http_client_with_dns_resolver(
                loopback,
                timeout,
                Arc::new(PinnedDnsResolver::new(target_host, resolved_addrs)),
            )
            .map_err(ExtensionsError::SkillRemoteDownloadFailed)?;
            let req = client
                .get(url)
                .header(reqwest::header::ACCEPT, accept)
                .timeout(timeout);
            tokio::time::timeout(timeout, req.send())
                .await
                .map_err(|_| {
                    ExtensionsError::SkillRemoteDownloadFailed("HTTP request timed out".into())
                })?
                .map_err(|err| {
                    ExtensionsError::SkillRemoteDownloadFailed(format!(
                        "HTTP request failed: {err}"
                    ))
                })
        })
    }
}

/// Checks whether a domain hostname is a blocked metadata or local-loopback alias.
pub(super) fn is_blocked_hostname(host: &str, allow_loopback: bool) -> bool {
    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "metadata.google.internal" | "metadata.goog" | "metadata.azure.internal" | "instance-data"
    ) {
        return true;
    }
    !allow_loopback && (lower == "localhost" || lower.ends_with(".localhost"))
}

/// Resolves and validates every target IP for one hop against the SSRF blocklist.
async fn resolve_and_validate_hop(
    url: &Url,
    scope: &RedirectScope,
    transport: &dyn RemoteHttpTransport,
    error_kind: RemoteErrorKind,
) -> Result<Vec<SocketAddr>, ExtensionsError> {
    scope.allows_url(url)?;
    let allow_loopback = scope.allows_loopback();
    let host = url.host_str().ok_or_else(|| {
        ExtensionsError::SkillRemoteTargetBlocked("Target URL is missing a host".into())
    })?;
    if is_blocked_hostname(host, allow_loopback) {
        return Err(ExtensionsError::SkillRemoteTargetBlocked(format!(
            "Target hostname '{host}' is blocked by SSRF policy"
        )));
    }
    let port = url.port_or_known_default().unwrap_or(443);
    let addrs = if let Some(ip) = extract_literal_ip(url) {
        vec![SocketAddr::new(ip, port)]
    } else {
        transport
            .resolve_host(host, port)
            .await
            .map_err(|err| remap_transport_error(err, error_kind))?
    };
    if addrs.is_empty() {
        return Err(map_kind_error(
            error_kind,
            "Host resolved to zero socket addresses",
        ));
    }
    for addr in &addrs {
        let allowed_loopback = allow_loopback && addr.ip().is_loopback();
        if !allowed_loopback && is_ssrf_blocked_ip(addr.ip()) {
            return Err(ExtensionsError::SkillRemoteTargetBlocked(
                "Resolved private, loopback, or metadata IP address blocked by SSRF policy".into(),
            ));
        }
    }
    Ok(addrs)
}

/// Executes an auth-header-free GET request following up to `SKILLS_REMOTE_MAX_REDIRECTS`
/// allowlisted hops while re-validating HTTPS, allowlist, and SSRF IPs on every hop.
async fn send_with_allowlisted_redirects(
    initial_url: Url,
    scope: &RedirectScope,
    accept: &'static str,
    timeout: Duration,
    transport: &dyn RemoteHttpTransport,
    error_kind: RemoteErrorKind,
) -> Result<(reqwest::Response, Instant), ExtensionsError> {
    let deadline = Instant::now() + timeout;
    let mut current_url = initial_url;
    let mut redirects_followed = 0usize;

    loop {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .filter(|d| !d.is_zero())
            .ok_or_else(|| map_kind_error(error_kind, "Request timed out"))?;
        let addrs = resolve_and_validate_hop(&current_url, scope, transport, error_kind).await?;
        let response = transport
            .send_no_redirect(
                &current_url,
                addrs,
                accept,
                scope.allows_loopback(),
                remaining,
            )
            .await
            .map_err(|err| remap_transport_error(err, error_kind))?;

        let status = response.status();
        if status.is_redirection() {
            if redirects_followed >= SKILLS_REMOTE_MAX_REDIRECTS {
                return Err(ExtensionsError::SkillRemoteTargetBlocked(format!(
                    "Exceeded maximum of {SKILLS_REMOTE_MAX_REDIRECTS} HTTP redirects"
                )));
            }
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|val| val.to_str().ok())
                .map(str::trim)
                .filter(|val| !val.is_empty())
                .ok_or_else(|| {
                    ExtensionsError::SkillRemoteTargetBlocked(
                        "Redirect response is missing a valid Location header".into(),
                    )
                })?;
            current_url = current_url.join(location).map_err(|_| {
                ExtensionsError::SkillRemoteTargetBlocked(
                    "Redirect Location header is not a valid URL".into(),
                )
            })?;
            redirects_followed += 1;
            continue;
        }
        if !status.is_success() {
            return Err(map_kind_error(
                error_kind,
                format!("Remote server returned HTTP {}", status.as_u16()),
            ));
        }
        return Ok((response, deadline));
    }
}

/// Fetches a bounded response payload into memory under `timeout` and `max_bytes`.
pub(super) async fn fetch_bounded_bytes_with_redirects(
    initial_url: Url,
    scope: &RedirectScope,
    accept: &'static str,
    max_bytes: usize,
    timeout: Duration,
    transport: &dyn RemoteHttpTransport,
    error_kind: RemoteErrorKind,
) -> Result<Vec<u8>, ExtensionsError> {
    let (response, deadline) =
        send_with_allowlisted_redirects(initial_url, scope, accept, timeout, transport, error_kind)
            .await?;
    let remaining = deadline
        .checked_duration_since(Instant::now())
        .filter(|d| !d.is_zero())
        .ok_or_else(|| map_kind_error(error_kind, "Request timed out"))?;
    tokio::time::timeout(remaining, read_bounded_response(response, max_bytes))
        .await
        .map_err(|_| map_kind_error(error_kind, "Response read timed out"))?
        .map_err(|err| match err {
            BoundedHttpError::TooLarge { .. } => map_kind_error(
                error_kind,
                format!("Response exceeded {max_bytes}-byte size cap"),
            ),
            BoundedHttpError::Timeout => map_kind_error(error_kind, "Response read timed out"),
            BoundedHttpError::HttpStatus(code) => {
                map_kind_error(error_kind, format!("Remote server returned HTTP {code}"))
            }
            BoundedHttpError::Request(e) | BoundedHttpError::Stream(e) => {
                map_kind_error(error_kind, format!("Failed reading response stream: {e}"))
            }
        })
}

/// Streams a remote archive directly to `dest_path` while strictly enforcing `max_bytes` (`32 MiB`).
pub(super) async fn download_bounded_file_with_redirects(
    initial_url: Url,
    scope: &RedirectScope,
    dest_path: &Path,
    max_bytes: u64,
    timeout: Duration,
    transport: &dyn RemoteHttpTransport,
) -> Result<u64, ExtensionsError> {
    let (mut response, deadline) = send_with_allowlisted_redirects(
        initial_url,
        scope,
        "application/zip, application/octet-stream",
        timeout,
        transport,
        RemoteErrorKind::Archive,
    )
    .await?;
    if let Some(declared) = response.content_length()
        && declared > max_bytes
    {
        return Err(ExtensionsError::SkillArchiveTooLarge);
    }

    let mut file = tokio::fs::File::create(dest_path).await.map_err(|err| {
        ExtensionsError::SkillRemoteDownloadFailed(format!(
            "Cannot create archive temp file: {err}"
        ))
    })?;
    let mut written = 0u64;
    loop {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .filter(|d| !d.is_zero())
            .ok_or_else(|| {
                ExtensionsError::SkillRemoteDownloadFailed("Archive download timed out".into())
            })?;
        let chunk = tokio::time::timeout(remaining, response.chunk())
            .await
            .map_err(|_| {
                ExtensionsError::SkillRemoteDownloadFailed("Archive download timed out".into())
            })?
            .map_err(|err| {
                ExtensionsError::SkillRemoteDownloadFailed(format!(
                    "Archive download stream failed: {err}"
                ))
            })?;
        let Some(bytes) = chunk else {
            break;
        };
        written = written.saturating_add(bytes.len() as u64);
        if written > max_bytes {
            return Err(ExtensionsError::SkillArchiveTooLarge);
        }
        file.write_all(&bytes).await.map_err(|err| {
            ExtensionsError::SkillRemoteDownloadFailed(format!(
                "Failed writing downloaded archive: {err}"
            ))
        })?;
    }
    file.flush().await.map_err(|err| {
        ExtensionsError::SkillRemoteDownloadFailed(format!("Failed flushing archive file: {err}"))
    })?;
    Ok(written)
}

/// Maps a generic message into either `SkillRegistryUnavailable` or `SkillRemoteDownloadFailed`.
fn map_kind_error(kind: RemoteErrorKind, msg: impl Into<String>) -> ExtensionsError {
    match kind {
        RemoteErrorKind::Registry => ExtensionsError::SkillRegistryUnavailable(msg.into()),
        RemoteErrorKind::Archive => ExtensionsError::SkillRemoteDownloadFailed(msg.into()),
    }
}

/// Remaps transport errors to preserve `SkillRemoteTargetBlocked` while normalizing network failures.
fn remap_transport_error(err: ExtensionsError, kind: RemoteErrorKind) -> ExtensionsError {
    match err {
        ExtensionsError::SkillRemoteTargetBlocked(msg) => {
            ExtensionsError::SkillRemoteTargetBlocked(msg)
        }
        ExtensionsError::SkillRemoteDownloadFailed(msg) if kind == RemoteErrorKind::Registry => {
            ExtensionsError::SkillRegistryUnavailable(msg)
        }
        other => other,
    }
}
