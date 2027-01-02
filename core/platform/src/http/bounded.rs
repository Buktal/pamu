//! Bounded HTTP response body reading and timed GET helpers enforcing strict byte caps.

use std::time::Duration;

use reqwest::{Client, Response};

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
