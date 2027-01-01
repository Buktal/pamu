//! Loopback HTTP `/callback` listener and query parser for interactive OAuth 2.1 PKCE login.

use std::time::Duration;

use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};
use tokio_util::sync::CancellationToken;

use super::manager::{OAUTH_INTERACTIVE_LOGIN_TIMEOUT, OAuthManagerError};

/// Maximum HTTP request bytes read from the single-shot loopback OAuth callback socket (16 KiB).
const MAX_OAUTH_CALLBACK_REQUEST_BYTES: usize = 16 * 1024;

/// Per-connection read timeout waiting for a complete HTTP request head on `/callback`.
const CALLBACK_HEADER_READ_TIMEOUT: Duration = Duration::from_secs(5);

/// Parsed OAuth 2.1 callback query parameters from the loopback `/callback` redirect.
pub(super) struct OAuthCallbackParams {
    pub code: String,
    pub state: String,
    pub iss: Option<String>,
}

/// Accepts loopback HTTP GET requests until an exact `/callback` redirect arrives, timing out
/// after `OAUTH_INTERACTIVE_LOGIN_TIMEOUT` or aborting immediately when `cancel` fires.
pub(super) async fn await_loopback_oauth_callback(
    listener: TcpListener,
    cancel: CancellationToken,
) -> Result<OAuthCallbackParams, OAuthManagerError> {
    let deadline = tokio::time::Instant::now() + OAUTH_INTERACTIVE_LOGIN_TIMEOUT;
    loop {
        let (mut stream, _) = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(OAuthManagerError::Cancelled),
            _ = tokio::time::sleep_until(deadline) => return Err(OAuthManagerError::TimedOut),
            accepted = listener.accept() => {
                accepted.map_err(|err| OAuthManagerError::AuthFailed(err.to_string()))?
            }
        };

        let Some(request_text) = read_bounded_http_request_head(&mut stream).await else {
            continue;
        };
        let Some(first_line) = request_text.lines().next() else {
            continue;
        };
        let mut parts = first_line.split_whitespace();
        let method = parts.next().unwrap_or("");
        let target = parts.next().unwrap_or("");
        let path_only = target.split_once('?').map_or(target, |(p, _)| p);
        if method != "GET" || path_only != "/callback" {
            let _ = write_callback_http_response(&mut stream, 404, "Not Found", "Not Found").await;
            continue;
        }
        match parse_callback_query(target) {
            Ok(params) => {
                let _ = write_callback_http_response(
                    &mut stream,
                    200,
                    "OK",
                    "Sign-in complete. You can close this tab and return to Pamu.",
                )
                .await;
                return Ok(params);
            }
            Err(err_msg) => {
                let _ = write_callback_http_response(
                    &mut stream,
                    400,
                    "Bad Request",
                    "Sign-in failed. Return to Pamu for details.",
                )
                .await;
                return Err(OAuthManagerError::AuthFailed(err_msg));
            }
        }
    }
}

/// Reads an HTTP request head across potentially fragmented TCP chunks up to `\r\n\r\n` or 16 KiB.
async fn read_bounded_http_request_head(stream: &mut tokio::net::TcpStream) -> Option<String> {
    let mut collected = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    let read_deadline = tokio::time::Instant::now() + CALLBACK_HEADER_READ_TIMEOUT;
    loop {
        let remaining = MAX_OAUTH_CALLBACK_REQUEST_BYTES.saturating_sub(collected.len());
        if remaining == 0 {
            break;
        }
        let max_read = chunk.len().min(remaining);
        let read_res =
            tokio::time::timeout_at(read_deadline, stream.read(&mut chunk[..max_read])).await;
        match read_res {
            Ok(Ok(0)) => break,
            Ok(Ok(n)) => {
                collected.extend_from_slice(&chunk[..n]);
                if collected.windows(4).any(|w| w == b"\r\n\r\n")
                    || collected.windows(2).any(|w| w == b"\n\n")
                {
                    break;
                }
            }
            Ok(Err(_)) | Err(_) => return None,
        }
    }
    if collected.is_empty() {
        return None;
    }
    Some(String::from_utf8_lossy(&collected).into_owned())
}

/// Parses `code`, `state`, optional `iss`, or `error` query parameters from `/callback?...`.
fn parse_callback_query(target: &str) -> Result<OAuthCallbackParams, String> {
    let full = format!("http://127.0.0.1{target}");
    let url = reqwest::Url::parse(&full).map_err(|err| format!("Invalid callback URL: {err}"))?;
    let mut code = None;
    let mut state = None;
    let mut iss = None;
    let mut error = None;
    let mut error_desc = None;
    for (k, v) in url.query_pairs() {
        match k.as_ref() {
            "code" => code = Some(v.into_owned()),
            "state" => state = Some(v.into_owned()),
            "iss" => iss = Some(v.into_owned()),
            "error" => error = Some(v.into_owned()),
            "error_description" => error_desc = Some(v.into_owned()),
            _ => {}
        }
    }
    if let Some(err_code) = error {
        let detail = error_desc
            .filter(|d| !d.trim().is_empty())
            .map(|d| format!("{err_code}: {d}"))
            .unwrap_or(err_code);
        return Err(detail);
    }
    let code = code
        .filter(|v| !v.is_empty())
        .ok_or_else(|| "OAuth callback missing authorization code".to_string())?;
    let state = state
        .filter(|v| !v.is_empty())
        .ok_or_else(|| "OAuth callback missing state parameter".to_string())?;
    Ok(OAuthCallbackParams { code, state, iss })
}

/// Writes a minimal static HTML response to the browser tab after receiving the loopback callback.
async fn write_callback_http_response(
    stream: &mut tokio::net::TcpStream,
    status_code: u16,
    reason: &str,
    body_text: &str,
) -> std::io::Result<()> {
    let html = format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>Pamu</title></head><body><p>{body_text}</p></body></html>"
    );
    let resp = format!(
        "HTTP/1.1 {status_code} {reason}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{html}",
        html.len()
    );
    stream.write_all(resp.as_bytes()).await?;
    stream.flush().await
}
