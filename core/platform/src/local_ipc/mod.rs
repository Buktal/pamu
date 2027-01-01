//! Cross-platform same-user local IPC transport primitives for Pamu's bidirectional MCP bridge.
//! Binds endpoints deterministically to `(user_identity, app_identifier, canonical_data_dir)` so
//! dev and release builds never collide, enforcing current-user SID DACLs on Windows Named Pipes
//! and `0700` directory + `peer_cred` UID verification on Unix domain sockets.

mod endpoint;
#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(test)]
mod tests;

use std::{
    io,
    pin::Pin,
    task::{Context, Poll},
};

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

pub use endpoint::{
    LocalIpcEndpoint, compute_endpoint_hash, current_user_identity, derive_local_ipc_endpoint,
    verify_peer_uid,
};

/// Cross-platform same-user local IPC listener accepting authenticated local client streams.
pub struct LocalIpcListener {
    #[cfg(windows)]
    inner: windows::WindowsLocalIpcListener,
    #[cfg(unix)]
    inner: unix::UnixLocalIpcListener,
}

impl LocalIpcListener {
    /// Binds a same-user local IPC listener on `endpoint`.
    /// On Unix, probes and unlinks crashed stale `.sock` files while failing with `AddrInUse` if active.
    pub fn bind(endpoint: &LocalIpcEndpoint) -> io::Result<Self> {
        #[cfg(windows)]
        {
            Ok(Self {
                inner: windows::WindowsLocalIpcListener::bind(endpoint.pipe_name())?,
            })
        }
        #[cfg(unix)]
        {
            Ok(Self {
                inner: unix::UnixLocalIpcListener::bind(endpoint.socket_path())?,
            })
        }
    }

    /// Accepts one authenticated same-user client stream.
    /// On Windows, creates the next `first_pipe_instance(false)` pipe handle before returning so
    /// concurrent clients never observe a transient `ERROR_FILE_NOT_FOUND` window.
    pub async fn accept(&mut self) -> io::Result<LocalIpcStream> {
        let stream = self.inner.accept().await?;
        Ok(LocalIpcStream { inner: stream })
    }
}

/// Cross-platform bidirectional byte stream over a same-user local IPC connection.
pub struct LocalIpcStream {
    #[cfg(windows)]
    inner: windows::WindowsLocalIpcStream,
    #[cfg(unix)]
    inner: tokio::net::UnixStream,
}

impl LocalIpcStream {
    /// Connects to a running same-user local IPC listener at `endpoint`.
    pub async fn connect(endpoint: &LocalIpcEndpoint) -> io::Result<Self> {
        #[cfg(windows)]
        {
            Ok(Self {
                inner: windows::connect_windows_pipe(endpoint.pipe_name()).await?,
            })
        }
        #[cfg(unix)]
        {
            Ok(Self {
                inner: unix::connect_unix_socket(endpoint.socket_path()).await?,
            })
        }
    }
}

impl AsyncRead for LocalIpcStream {
    /// Reads bytes from the underlying OS pipe or Unix domain socket.
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl AsyncWrite for LocalIpcStream {
    /// Writes bytes to the underlying OS pipe or Unix domain socket.
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    /// Flushes buffered writes to the underlying OS pipe or Unix domain socket.
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    /// Shuts down the write half of the underlying OS pipe or Unix domain socket.
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}
