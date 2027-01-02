//! Ephemeral loopback read-only HTTP/1.1 static server for workspace `.html`/`.htm` previews.
//! Isolates local HTML assets on a `127.0.0.1` origin with random 128-bit token scoping, narrowed
//! HTML-directory roots, sensitive dotfile/secret/private-key blocking, strict canonical-root
//! containment, symlink-escape rejection, trailing-slash directory redirects, and a 32 MiB cap.

use std::{
    fs,
    io::ErrorKind,
    num::NonZeroUsize,
    path::{Component, Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use lru::LruCache;
use pamu_agent_runtime::{
    host_contracts::MAX_BROWSER_LOCAL_ASSET_BYTES, workspace_files::parse_safe_relative_path,
};
use pamu_platform::{
    fs_atomic::{
        ContainedFileReadError, has_symlink_or_reparse_ancestor,
        inspect_regular_file_metadata_contained, read_bounded_regular_file_contained,
    },
    paths::{canonicalize_normalized, is_within_canonical_root},
};
use percent_encoding::{AsciiSet, CONTROLS, percent_decode_str, utf8_percent_encode};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::Semaphore,
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const MAX_TOKEN_ROOTS: usize = 32;
const MAX_LOCAL_CONNECTIONS: usize = 32;
const MAX_REQUEST_HEADER_BYTES: usize = 8_192;
const LOCAL_PREVIEW_CSP: &str = "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: https:; style-src 'self' 'unsafe-inline' data: blob: https:; img-src 'self' data: blob: https:; font-src 'self' data: blob: https:; media-src 'self' data: blob: https:; connect-src 'self' data: blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";
const DIRECTORY_INDEX_CANDIDATES: [&str; 2] = ["index.html", "index.htm"];
const BLOCKED_SECRET_EXTENSIONS: [&str; 12] = [
    "env", "pem", "key", "p12", "pfx", "jks", "keystore", "kdbx", "ppk", "pkcs8", "pkcs12", "ovpn",
];
const BLOCKED_SECRET_FILENAMES: [&str; 19] = [
    "id_rsa",
    "id_ed25519",
    "id_ecdsa",
    "id_dsa",
    "id_ecdsa_sk",
    "id_ed25519_sk",
    "authorized_keys",
    "known_hosts",
    "credentials",
    "credentials.json",
    "secrets.json",
    "secrets.yaml",
    "secrets.yml",
    "service-account.json",
    "kubeconfig",
    "_netrc",
    "npmrc",
    "pypirc",
    "htpasswd",
];
const BLOCKED_KEY_PREFIXES: [&str; 6] = [
    "id_rsa.",
    "id_ed25519.",
    "id_ecdsa.",
    "id_dsa.",
    "id_ecdsa_sk.",
    "id_ed25519_sk.",
];
const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(5);
const RESPONSE_WRITE_TIMEOUT: Duration = Duration::from_secs(15);
const SEGMENT_ENCODE_SET: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'%')
    .add(b'<')
    .add(b'>')
    .add(b'?')
    .add(b'`')
    .add(b'{')
    .add(b'}')
    .add(b'/')
    .add(b'\\');

struct RunningServer {
    port: u16,
    shutdown: CancellationToken,
}

/// Manages a lazily started loopback HTTP/1.1 server with bounded LRU workspace-root tokens.
#[derive(Clone)]
pub(crate) struct LocalPreviewServer {
    tokens: Arc<Mutex<LruCache<String, PathBuf>>>,
    running: Arc<tokio::sync::Mutex<Option<RunningServer>>>,
    shutdown_requested: Arc<AtomicBool>,
    shutdown_token: CancellationToken,
}

impl Default for LocalPreviewServer {
    fn default() -> Self {
        Self {
            tokens: Arc::new(Mutex::new(LruCache::new(
                NonZeroUsize::new(MAX_TOKEN_ROOTS).expect("non-zero LRU capacity"),
            ))),
            running: Arc::new(tokio::sync::Mutex::new(None)),
            shutdown_requested: Arc::new(AtomicBool::new(false)),
            shutdown_token: CancellationToken::new(),
        }
    }
}

impl LocalPreviewServer {
    /// Registers a narrowed HTML-directory serve root and returns an isolated loopback preview URL.
    pub(crate) async fn register_workspace_file(
        &self,
        canonical_root: PathBuf,
        relative_path: &Path,
    ) -> Result<String, &'static str> {
        let relative_owned = relative_path.to_path_buf();
        let (serve_root, entry_rel) = tokio::task::spawn_blocking(move || {
            resolve_narrowed_serve_root(&canonical_root, &relative_owned)
        })
        .await
        .map_err(|_| "Failed to resolve local HTML preview directory")??;
        let port = self.ensure_started().await?;
        let token = self.get_or_insert_token(serve_root);
        build_workspace_preview_url(port, &token, &entry_rel)
    }

    /// Stops the accept loop unconditionally (even mid-bind) and clears all workspace tokens.
    pub(crate) fn shutdown(&self) {
        self.shutdown_requested.store(true, Ordering::Release);
        self.shutdown_token.cancel();
        self.tokens
            .lock()
            .expect("preview token cache poisoned")
            .clear();
        if let Ok(mut running) = self.running.try_lock()
            && let Some(server) = running.take()
        {
            server.shutdown.cancel();
        }
    }

    /// Lazily binds `127.0.0.1:0` once and spawns the read-only HTTP accept loop.
    async fn ensure_started(&self) -> Result<u16, &'static str> {
        let mut guard = self.running.lock().await;
        if self.shutdown_requested.load(Ordering::Acquire) {
            return Err("Local HTML preview server is shutting down");
        }
        if let Some(server) = guard.as_ref() {
            return Ok(server.port);
        }
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(|_| "Failed to bind local HTML preview loopback server")?;
        if self.shutdown_requested.load(Ordering::Acquire) {
            return Err("Local HTML preview server is shutting down");
        }
        let port = listener
            .local_addr()
            .map_err(|_| "Failed to read local HTML preview port")?
            .port();
        let shutdown = self.shutdown_token.clone();
        let tokens = Arc::clone(&self.tokens);
        let loop_shutdown = shutdown.clone();
        tokio::spawn(async move {
            run_accept_loop(listener, tokens, loop_shutdown).await;
        });
        *guard = Some(RunningServer { port, shutdown });
        Ok(port)
    }

    /// Reuses an existing token for `canonical_root` or inserts a fresh 128-bit random hex token.
    fn get_or_insert_token(&self, canonical_root: PathBuf) -> String {
        let mut guard = self.tokens.lock().expect("preview token cache poisoned");
        if let Some(existing) = guard
            .iter()
            .find(|(_, root)| *root == &canonical_root)
            .map(|(token, _)| token.clone())
        {
            let _ = guard.get(&existing);
            return existing;
        }
        let token = Uuid::new_v4().simple().to_string();
        guard.put(token.clone(), canonical_root);
        token
    }
}

/// Narrows the serve root to the target HTML file's verified parent directory within `canonical_root`.
fn resolve_narrowed_serve_root(
    canonical_root: &Path,
    relative_path: &Path,
) -> Result<(PathBuf, PathBuf), &'static str> {
    let mut segments = Vec::new();
    for component in relative_path.components() {
        match component {
            Component::Normal(segment) => segments.push(segment.to_os_string()),
            Component::CurDir => {}
            _ => return Err("Preview path must remain relative to the workspace root"),
        }
    }
    if segments.is_empty() {
        return Err("Preview path cannot be empty");
    }
    let normalized_rel: PathBuf = segments.iter().collect();
    if is_blocked_sensitive_path(&normalized_rel) {
        return Err("Preview entry file is blocked by local server security policy");
    }
    let file_name = segments.pop().expect("non-empty preview segments");
    let entry_rel = PathBuf::from(&file_name);
    if segments.is_empty() {
        return Ok((canonical_root.to_path_buf(), entry_rel));
    }
    let parent_rel: PathBuf = segments.iter().collect();
    if has_symlink_or_reparse_ancestor(canonical_root, &parent_rel) {
        return Err("Preview directory must remain strictly contained inside the workspace");
    }
    let candidate_dir = canonical_root.join(&parent_rel);
    let canonical_dir = canonicalize_normalized(&candidate_dir)
        .map_err(|_| "Preview directory could not be resolved")?;
    if !is_within_canonical_root(canonical_root, &canonical_dir) || !canonical_dir.is_dir() {
        return Err("Preview directory must remain strictly contained inside the workspace");
    }
    Ok((canonical_dir, entry_rel))
}

/// Returns `true` when any segment targets dotfiles, dot-directories, private keys, or credentials.
pub(super) fn is_blocked_sensitive_path(relative_path: &Path) -> bool {
    let mut last_name: Option<String> = None;
    for component in relative_path.components() {
        let Component::Normal(part) = component else {
            return true;
        };
        let Some(text) = part.to_str() else {
            return true;
        };
        let base = text.split(':').next().unwrap_or(text);
        let cleaned = base.trim_end_matches(['.', ' ']).to_ascii_lowercase();
        if cleaned.is_empty() || cleaned.starts_with('.') || cleaned == "git~1" {
            return true;
        }
        last_name = Some(cleaned);
    }
    let Some(file_name) = last_name else {
        return true;
    };
    if BLOCKED_SECRET_FILENAMES.contains(&file_name.as_str())
        || BLOCKED_KEY_PREFIXES
            .iter()
            .any(|prefix| file_name.starts_with(prefix))
    {
        return true;
    }
    if let Some((_, ext)) = file_name.rsplit_once('.')
        && BLOCKED_SECRET_EXTENSIONS.contains(&ext)
    {
        return true;
    }
    false
}

/// Encodes a safe relative path into slash-separated URL path segments.
fn encode_relative_url_segments(relative_path: &Path) -> Result<String, &'static str> {
    let mut encoded_segments = Vec::new();
    for component in relative_path.components() {
        match component {
            Component::Normal(segment) => {
                let text = segment
                    .to_str()
                    .ok_or("Preview path contains invalid UTF-8")?;
                encoded_segments.push(utf8_percent_encode(text, SEGMENT_ENCODE_SET).to_string());
            }
            Component::CurDir => {}
            _ => return Err("Preview path must remain relative to the workspace root"),
        }
    }
    if encoded_segments.is_empty() {
        return Err("Preview path cannot be empty");
    }
    Ok(encoded_segments.join("/"))
}

/// Percent-encodes a normalized workspace-relative file path under the loopback server token prefix.
pub(crate) fn build_workspace_preview_url(
    port: u16,
    token: &str,
    relative_path: &Path,
) -> Result<String, &'static str> {
    let encoded = encode_relative_url_segments(relative_path)?;
    Ok(format!("http://127.0.0.1:{port}/{token}/{encoded}"))
}

/// Accepts incoming loopback HTTP connections with bounded concurrency until `shutdown` fires.
async fn run_accept_loop(
    listener: TcpListener,
    tokens: Arc<Mutex<LruCache<String, PathBuf>>>,
    shutdown: CancellationToken,
) {
    let permits = Arc::new(Semaphore::new(MAX_LOCAL_CONNECTIONS));
    loop {
        tokio::select! {
            _ = shutdown.cancelled() => break,
            accepted = listener.accept() => {
                let Ok((stream, _)) = accepted else {
                    break;
                };
                let Ok(permit) = Arc::clone(&permits).try_acquire_owned() else {
                    drop(stream);
                    continue;
                };
                let conn_tokens = Arc::clone(&tokens);
                tokio::spawn(async move {
                    let _permit = permit;
                    let _ = handle_connection(stream, conn_tokens).await;
                });
            }
        }
    }
}

/// Reads a single HTTP/1.1 request head (bounded at 8 KiB / 5s) and writes one static response.
async fn handle_connection(
    mut stream: TcpStream,
    tokens: Arc<Mutex<LruCache<String, PathBuf>>>,
) -> std::io::Result<()> {
    let request_line = match read_request_line(&mut stream).await {
        Ok(Some(line)) => line,
        _ => {
            return write_status_response(&mut stream, 400, "Bad Request", b"Bad Request", false)
                .await;
        }
    };
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or_default();
    let target = parts.next().unwrap_or_default();
    let is_head = match method {
        "GET" => false,
        "HEAD" => true,
        _ => {
            return write_status_response(
                &mut stream,
                405,
                "Method Not Allowed",
                b"Method Not Allowed",
                false,
            )
            .await;
        }
    };
    serve_target(&mut stream, &tokens, target, is_head).await
}

/// Reads until `\r\n\r\n` within the bounded header buffer and returns the request line.
async fn read_request_line(stream: &mut TcpStream) -> std::io::Result<Option<String>> {
    let mut buf = Vec::with_capacity(512);
    let mut chunk = [0u8; 1024];
    let read_result = tokio::time::timeout(HEADER_READ_TIMEOUT, async {
        loop {
            let n = stream.read(&mut chunk).await?;
            if n == 0 {
                return Ok::<_, std::io::Error>(None);
            }
            if buf.len() + n > MAX_REQUEST_HEADER_BYTES {
                return Ok(None);
            }
            buf.extend_from_slice(&chunk[..n]);
            if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                break;
            }
        }
        let text = String::from_utf8_lossy(&buf);
        Ok(text.lines().next().map(str::to_string))
    })
    .await;
    read_result.unwrap_or(Ok(None))
}

/// Splits a request target into `(path_without_leading_slash, optional_query)` while rejecting control bytes.
fn parse_request_target(target: &str) -> Option<(&str, Option<&str>)> {
    let before_hash = target.split('#').next().unwrap_or_default();
    let (raw_path, query) = match before_hash.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (before_hash, None),
    };
    if query.is_some_and(|q| q.bytes().any(|b| b < 0x20 || b == 0x7f)) {
        return None;
    }
    Some((raw_path.strip_prefix('/')?, query))
}

/// Validates token, sensitive-path denylist, containment, directory redirects, and streams bounded assets.
async fn serve_target(
    stream: &mut TcpStream,
    tokens: &Mutex<LruCache<String, PathBuf>>,
    target: &str,
    is_head: bool,
) -> std::io::Result<()> {
    let Some((path_only, query)) = parse_request_target(target) else {
        return write_status_response(stream, 400, "Bad Request", b"Bad Request", is_head).await;
    };
    let (token, maybe_raw_rel) = match path_only.split_once('/') {
        Some((token, rest)) => (token, Some(rest)),
        None => (path_only, None),
    };
    if token.len() != 32 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return write_status_response(stream, 404, "Not Found", b"Not Found", is_head).await;
    }
    let maybe_root = {
        tokens
            .lock()
            .expect("preview token cache poisoned")
            .get(token)
            .cloned()
    };
    let Some(root) = maybe_root else {
        return write_status_response(stream, 404, "Not Found", b"Not Found", is_head).await;
    };
    let Some(raw_rel) = maybe_raw_rel else {
        return write_redirect_response(stream, &format!("/{token}/"), query).await;
    };
    if raw_rel.is_empty() {
        return serve_directory_index(stream, root, PathBuf::new(), is_head).await;
    }
    let has_trailing_slash = raw_rel.ends_with('/');
    let trimmed_rel = raw_rel.strip_suffix('/').unwrap_or(raw_rel);
    let Some(safe_rel) = decode_safe_relative_path(trimmed_rel)
        .and_then(|rel_path| parse_safe_relative_path(&rel_path))
        .filter(|rel| !is_blocked_sensitive_path(rel))
    else {
        return write_status_response(stream, 403, "Forbidden", b"Forbidden", is_head).await;
    };
    if has_trailing_slash {
        return serve_directory_index(stream, root, safe_rel, is_head).await;
    }
    serve_file_or_directory_redirect(stream, root, token, safe_rel, query, is_head).await
}

/// Serves a regular file inside `root` or redirects with a trailing slash when `safe_rel` is a directory.
async fn serve_file_or_directory_redirect(
    stream: &mut TcpStream,
    root: PathBuf,
    token: &str,
    safe_rel: PathBuf,
    query: Option<&str>,
    is_head: bool,
) -> std::io::Result<()> {
    match read_bounded_asset(root.clone(), safe_rel.clone(), is_head).await {
        Ok((content_len, body)) => {
            let content_type = resolve_asset_content_type(&safe_rel);
            write_ok_asset_response(stream, &content_type, content_len, &body, is_head).await
        }
        Err(ContainedFileReadError::NotFound) => {
            write_status_response(stream, 404, "Not Found", b"Not Found", is_head).await
        }
        Err(ContainedFileReadError::TooLarge) => {
            write_status_response(
                stream,
                413,
                "Payload Too Large",
                b"Payload Too Large",
                is_head,
            )
            .await
        }
        Err(ContainedFileReadError::InvalidPath) => {
            write_status_response(stream, 403, "Forbidden", b"Forbidden", is_head).await
        }
        Err(err @ (ContainedFileReadError::NotRegularFile | ContainedFileReadError::Io(_))) => {
            match is_contained_directory(root, safe_rel.clone()).await {
                Ok(true) => match encode_relative_url_segments(&safe_rel) {
                    Ok(encoded) => {
                        write_redirect_response(stream, &format!("/{token}/{encoded}/"), query)
                            .await
                    }
                    Err(_) => {
                        write_status_response(stream, 403, "Forbidden", b"Forbidden", is_head).await
                    }
                },
                Err(ContainedFileReadError::InvalidPath) => {
                    write_status_response(stream, 403, "Forbidden", b"Forbidden", is_head).await
                }
                _ => match err {
                    ContainedFileReadError::NotRegularFile => {
                        write_status_response(stream, 403, "Forbidden", b"Forbidden", is_head).await
                    }
                    _ => {
                        write_status_response(stream, 404, "Not Found", b"Not Found", is_head).await
                    }
                },
            }
        }
    }
}

/// Resolves and serves `index.html` or `index.htm` under a verified directory inside `root`.
async fn serve_directory_index(
    stream: &mut TcpStream,
    root: PathBuf,
    dir_rel: PathBuf,
    is_head: bool,
) -> std::io::Result<()> {
    for index_name in DIRECTORY_INDEX_CANDIDATES {
        let candidate = if dir_rel.as_os_str().is_empty() {
            PathBuf::from(index_name)
        } else {
            dir_rel.join(index_name)
        };
        match read_bounded_asset(root.clone(), candidate.clone(), is_head).await {
            Ok((content_len, body)) => {
                let content_type = resolve_asset_content_type(&candidate);
                return write_ok_asset_response(stream, &content_type, content_len, &body, is_head)
                    .await;
            }
            Err(ContainedFileReadError::NotFound) => continue,
            Err(ContainedFileReadError::TooLarge) => {
                return write_status_response(
                    stream,
                    413,
                    "Payload Too Large",
                    b"Payload Too Large",
                    is_head,
                )
                .await;
            }
            Err(ContainedFileReadError::InvalidPath | ContainedFileReadError::NotRegularFile) => {
                return write_status_response(stream, 403, "Forbidden", b"Forbidden", is_head)
                    .await;
            }
            Err(ContainedFileReadError::Io(_)) => {
                return write_status_response(stream, 404, "Not Found", b"Not Found", is_head)
                    .await;
            }
        }
    }
    write_status_response(stream, 404, "Not Found", b"Not Found", is_head).await
}

/// Returns `Ok(true)` when `safe_rel` is a non-symlink directory strictly contained inside `root`.
async fn is_contained_directory(
    root: PathBuf,
    safe_rel: PathBuf,
) -> Result<bool, ContainedFileReadError> {
    tokio::task::spawn_blocking(move || {
        if has_symlink_or_reparse_ancestor(&root, &safe_rel) {
            return Err(ContainedFileReadError::InvalidPath);
        }
        let candidate = root.join(&safe_rel);
        let meta = match fs::symlink_metadata(&candidate) {
            Ok(meta) => meta,
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(false),
            Err(err) => return Err(ContainedFileReadError::Io(err)),
        };
        if meta.file_type().is_symlink() {
            return Err(ContainedFileReadError::InvalidPath);
        }
        if !meta.is_dir() {
            return Ok(false);
        }
        let canonical = canonicalize_normalized(&candidate).map_err(ContainedFileReadError::Io)?;
        if !is_within_canonical_root(&root, &canonical) {
            return Err(ContainedFileReadError::InvalidPath);
        }
        Ok(true)
    })
    .await
    .map_err(|err| ContainedFileReadError::Io(std::io::Error::other(err)))?
}

/// Writes an HTTP/1.1 200 OK asset response carrying strict security headers and `LOCAL_PREVIEW_CSP`.
async fn write_ok_asset_response(
    stream: &mut TcpStream,
    content_type: &str,
    content_len: u64,
    body: &[u8],
    is_head: bool,
) -> std::io::Result<()> {
    let header = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {content_len}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: {LOCAL_PREVIEW_CSP}\r\nConnection: close\r\n\r\n"
    );
    write_timed_response(stream, header.as_bytes(), if is_head { &[] } else { body }).await
}

/// Writes a 308 Permanent Redirect to add a canonical trailing slash for directory index resolution.
async fn write_redirect_response(
    stream: &mut TcpStream,
    location_path: &str,
    query: Option<&str>,
) -> std::io::Result<()> {
    let location = match query {
        Some(q) => format!("{location_path}?{q}"),
        None => location_path.to_string(),
    };
    let header = format!(
        "HTTP/1.1 308 Permanent Redirect\r\nLocation: {location}\r\nContent-Length: 0\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n"
    );
    write_timed_response(stream, header.as_bytes(), &[]).await
}

/// Reads `safe_rel` inside `root` with pinned ancestor directories and a hard byte cap.
async fn read_bounded_asset(
    root: PathBuf,
    safe_rel: PathBuf,
    is_head: bool,
) -> Result<(u64, Vec<u8>), ContainedFileReadError> {
    tokio::task::spawn_blocking(move || {
        if is_head {
            let meta = inspect_regular_file_metadata_contained(&root, &safe_rel)?;
            if meta.len() > MAX_BROWSER_LOCAL_ASSET_BYTES {
                return Err(ContainedFileReadError::TooLarge);
            }
            return Ok((meta.len(), Vec::new()));
        }
        let bytes =
            read_bounded_regular_file_contained(&root, &safe_rel, MAX_BROWSER_LOCAL_ASSET_BYTES)?;
        Ok((bytes.len() as u64, bytes))
    })
    .await
    .map_err(|err| ContainedFileReadError::Io(std::io::Error::other(err)))?
}

/// Percent-decodes path segments into a POSIX relative path, rejecting traversal, backslashes, NUL bytes, and drives/ADS.
fn decode_safe_relative_path(raw_rel: &str) -> Option<String> {
    let mut segments = Vec::new();
    for encoded in raw_rel.split('/') {
        let decoded = percent_decode_str(encoded).decode_utf8().ok()?;
        if decoded.is_empty()
            || decoded == "."
            || decoded == ".."
            || decoded.contains('\0')
            || decoded.contains('\\')
            || decoded.contains('/')
            || decoded.contains(':')
        {
            return None;
        }
        segments.push(decoded.into_owned());
    }
    if segments.is_empty() {
        return None;
    }
    Some(segments.join("/"))
}

/// Determines a safe `Content-Type` header via `mime_guess`, adding UTF-8 charset for web text types.
fn resolve_asset_content_type(path: &Path) -> String {
    let mime = mime_guess::from_path(path).first_or_octet_stream();
    let essence = mime.essence_str();
    match essence {
        "text/html" | "text/css" | "text/javascript" | "application/javascript" | "text/plain" => {
            format!("{essence}; charset=utf-8")
        }
        _ => essence.to_string(),
    }
}

/// Writes response headers and optional body bytes under `RESPONSE_WRITE_TIMEOUT`.
async fn write_timed_response(
    stream: &mut TcpStream,
    header: &[u8],
    body: &[u8],
) -> std::io::Result<()> {
    tokio::time::timeout(RESPONSE_WRITE_TIMEOUT, async {
        stream.write_all(header).await?;
        if !body.is_empty() {
            stream.write_all(body).await?;
        }
        stream.flush().await
    })
    .await
    .unwrap_or(Ok(()))
}

/// Writes a plain-text HTTP/1.1 error response with `no-store` and `nosniff` headers.
async fn write_status_response(
    stream: &mut TcpStream,
    code: u16,
    reason: &str,
    body: &[u8],
    is_head: bool,
) -> std::io::Result<()> {
    let header = format!(
        "HTTP/1.1 {code} {reason}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n",
        body.len()
    );
    write_timed_response(stream, header.as_bytes(), if is_head { &[] } else { body }).await
}
