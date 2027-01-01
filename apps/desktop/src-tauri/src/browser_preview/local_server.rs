//! Ephemeral loopback read-only HTTP/1.1 static server for workspace `.html`/`.htm` previews.
//! Isolates local HTML assets on a `127.0.0.1` origin with random 128-bit token scoping, strict
//! canonical-root containment, symlink-escape rejection, bounded concurrency, and a 32 MiB asset cap.

use std::{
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
use pamu_platform::fs_atomic::{
    ContainedFileReadError, inspect_regular_file_metadata_contained,
    read_bounded_regular_file_contained,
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
const LOCAL_PREVIEW_CSP: &str = "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline' data: blob:; img-src 'self' data: blob:; font-src 'self' data: blob:; media-src 'self' data: blob:; connect-src 'self' data: blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";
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
    /// Registers a canonical workspace root and returns an isolated loopback preview URL for `relative_path`.
    pub(crate) async fn register_workspace_file(
        &self,
        canonical_root: PathBuf,
        relative_path: &Path,
    ) -> Result<String, &'static str> {
        let port = self.ensure_started().await?;
        let token = self.get_or_insert_token(canonical_root);
        build_workspace_preview_url(port, &token, relative_path)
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

/// Percent-encodes a normalized workspace-relative file path under the loopback server token prefix.
pub(crate) fn build_workspace_preview_url(
    port: u16,
    token: &str,
    relative_path: &Path,
) -> Result<String, &'static str> {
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
    Ok(format!(
        "http://127.0.0.1:{port}/{token}/{}",
        encoded_segments.join("/")
    ))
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

/// Validates token + traversal + containment and streams the target file under a hard byte cap.
async fn serve_target(
    stream: &mut TcpStream,
    tokens: &Mutex<LruCache<String, PathBuf>>,
    target: &str,
    is_head: bool,
) -> std::io::Result<()> {
    let path_only = target
        .split(['?', '#'])
        .next()
        .unwrap_or_default()
        .strip_prefix('/')
        .unwrap_or_default();
    let Some((token, raw_rel)) = path_only.split_once('/') else {
        return write_status_response(stream, 404, "Not Found", b"Not Found", is_head).await;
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
    let Some(rel_path) = decode_safe_relative_path(raw_rel) else {
        return write_status_response(stream, 403, "Forbidden", b"Forbidden", is_head).await;
    };
    let Some(safe_rel) = parse_safe_relative_path(&rel_path) else {
        return write_status_response(stream, 403, "Forbidden", b"Forbidden", is_head).await;
    };
    let content_type = resolve_asset_content_type(&safe_rel);
    let (content_len, body) = match read_bounded_asset(root, safe_rel, is_head).await {
        Ok((len, bytes)) => (len, bytes),
        Err(ContainedFileReadError::NotFound) => {
            return write_status_response(stream, 404, "Not Found", b"Not Found", is_head).await;
        }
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
            return write_status_response(stream, 403, "Forbidden", b"Forbidden", is_head).await;
        }
        Err(ContainedFileReadError::Io(_)) => {
            return write_status_response(stream, 404, "Not Found", b"Not Found", is_head).await;
        }
    };
    let header = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {content_len}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: {LOCAL_PREVIEW_CSP}\r\nConnection: close\r\n\r\n"
    );
    write_timed_response(stream, header.as_bytes(), if is_head { &[] } else { &body }).await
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
