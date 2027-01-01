//! Windows Named Pipe same-user local IPC implementation enforcing a protected current-user SID
//! DACL (`D:P(A;;GA;;;<SID>)`), `reject_remote_clients(true)`, and pre-creation of the next
//! `first_pipe_instance(false)` handle before returning accepted connections.

use std::{
    ffi::c_void,
    io,
    pin::Pin,
    ptr,
    task::{Context, Poll},
    time::{Duration, Instant},
};

use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    net::windows::named_pipe::{
        ClientOptions, NamedPipeClient, NamedPipeServer, PipeMode, ServerOptions,
    },
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, ERROR_INSUFFICIENT_BUFFER, ERROR_PIPE_BUSY, HANDLE, LocalFree},
    Security::{
        Authorization::{
            ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
            SDDL_REVISION_1,
        },
        GetTokenInformation, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER, TokenUser,
    },
    System::Threading::{GetCurrentProcess, OpenProcessToken},
};

/// Maximum duration a connecting client retries transient `ERROR_PIPE_BUSY` handoffs.
const PIPE_BUSY_RETRY_BUDGET: Duration = Duration::from_secs(2);

/// Initial backoff sleep between `ERROR_PIPE_BUSY` connect attempts.
const PIPE_BUSY_INITIAL_BACKOFF: Duration = Duration::from_millis(5);

/// Maximum backoff sleep between `ERROR_PIPE_BUSY` connect attempts.
const PIPE_BUSY_MAX_BACKOFF: Duration = Duration::from_millis(25);

/// RAII guard closing an owned Win32 kernel handle on drop.
struct OwnedHandle(HANDLE);

impl Drop for OwnedHandle {
    #[expect(
        unsafe_code,
        reason = "Win32 CloseHandle releases an exclusively owned process token handle"
    )]
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: `self.0` was opened by `OpenProcessToken` and is closed exactly once here.
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

/// RAII guard freeing a Win32 `LocalAlloc` buffer (such as an SID string or security descriptor).
struct LocalAllocGuard(*mut c_void);

impl Drop for LocalAllocGuard {
    #[expect(
        unsafe_code,
        reason = "Win32 LocalFree releases heap memory allocated by SDDL/SID conversion APIs"
    )]
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: `self.0` was returned by a Win32 API documented to require `LocalFree`.
            unsafe {
                LocalFree(self.0);
            }
        }
    }
}

/// Queries the current process token's user SID formatted as a canonical Win32 SID string (`S-1-...`).
#[expect(
    unsafe_code,
    reason = "Win32 token and SID APIs are C FFI calls with no safe std wrapper"
)]
pub(super) fn current_user_sid_string() -> io::Result<String> {
    let mut raw_token: HANDLE = ptr::null_mut();
    // SAFETY: `GetCurrentProcess` returns a valid pseudo-handle and `raw_token` is a valid out-pointer.
    let opened = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw_token) };
    if opened == 0 {
        return Err(io::Error::last_os_error());
    }
    let token = OwnedHandle(raw_token);

    let mut needed: u32 = 0;
    // SAFETY: Zero-length probe queries required byte length for `TokenUser`.
    let probe = unsafe { GetTokenInformation(token.0, TokenUser, ptr::null_mut(), 0, &mut needed) };
    if probe == 0 {
        let err = io::Error::last_os_error();
        if err.raw_os_error() != Some(ERROR_INSUFFICIENT_BUFFER as i32) {
            return Err(err);
        }
    }
    if needed == 0 {
        return Err(io::Error::other("empty TokenUser buffer size"));
    }

    // Allocate 8-byte-aligned backing storage so casting to `TOKEN_USER` is strictly aligned.
    let word_len = (needed as usize).div_ceil(std::mem::size_of::<u64>());
    let mut storage = vec![0u64; word_len];
    // SAFETY: `storage` is 8-byte aligned and at least `needed` bytes long.
    let ok = unsafe {
        GetTokenInformation(
            token.0,
            TokenUser,
            storage.as_mut_ptr().cast(),
            needed,
            &mut needed,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }

    // SAFETY: `GetTokenInformation(TokenUser)` initialized `TOKEN_USER` at the start of `storage`.
    let sid = unsafe { (*storage.as_ptr().cast::<TOKEN_USER>()).User.Sid };
    let mut wide_ptr: *mut u16 = ptr::null_mut();
    // SAFETY: `sid` is a valid SID owned by `storage`; `wide_ptr` is freed via `LocalAllocGuard`.
    if unsafe { ConvertSidToStringSidW(sid, &mut wide_ptr) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let _guard = LocalAllocGuard(wide_ptr.cast());

    let mut len = 0usize;
    // SAFETY: `ConvertSidToStringSidW` returns a NUL-terminated UTF-16 string.
    while unsafe { *wide_ptr.add(len) } != 0 {
        len += 1;
    }
    // SAFETY: `wide_ptr` points to `len` initialized `u16` code units.
    let slice = unsafe { std::slice::from_raw_parts(wide_ptr, len) };
    Ok(String::from_utf16_lossy(slice))
}

/// Builds a protected Win32 `SECURITY_DESCRIPTOR` granting `GENERIC_ALL` strictly to `sid_str`.
#[expect(
    unsafe_code,
    reason = "Win32 ConvertStringSecurityDescriptorToSecurityDescriptorW constructs kernel DACLs"
)]
fn build_current_user_security_descriptor(sid_str: &str) -> io::Result<LocalAllocGuard> {
    let sddl = format!("D:P(A;;GA;;;{sid_str})");
    let wide: Vec<u16> = sddl.encode_utf16().chain(std::iter::once(0)).collect();
    let mut sd: *mut c_void = ptr::null_mut();
    // SAFETY: `wide` is NUL-terminated UTF-16; returned descriptor is freed by `LocalAllocGuard`.
    let ok = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            wide.as_ptr(),
            SDDL_REVISION_1,
            &mut sd,
            ptr::null_mut(),
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(LocalAllocGuard(sd))
}

/// Creates one Named Pipe server instance protected by a current-user-only SID DACL.
#[expect(
    unsafe_code,
    reason = "tokio ServerOptions::create_with_security_attributes_raw passes a Win32 SECURITY_ATTRIBUTES pointer"
)]
fn create_pipe_instance(
    pipe_name: &str,
    sid_str: &str,
    first_instance: bool,
) -> io::Result<NamedPipeServer> {
    let sd_guard = build_current_user_security_descriptor(sid_str)?;
    let mut attrs = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd_guard.0,
        bInheritHandle: 0,
    };
    let mut opts = ServerOptions::new();
    opts.pipe_mode(PipeMode::Byte)
        .first_pipe_instance(first_instance)
        .reject_remote_clients(true);
    // SAFETY: `attrs` and its referenced `sd_guard` remain valid for the synchronous `CreateNamedPipeW` call.
    unsafe {
        opts.create_with_security_attributes_raw(
            pipe_name,
            (&mut attrs as *mut SECURITY_ATTRIBUTES).cast(),
        )
    }
}

/// Windows Named Pipe listener keeping one pre-created pipe instance always ready in the kernel.
pub(super) struct WindowsLocalIpcListener {
    pipe_name: String,
    sid_str: String,
    next_server: NamedPipeServer,
}

impl WindowsLocalIpcListener {
    /// Binds the initial `first_pipe_instance(true)` Named Pipe protected by the current user's SID DACL.
    pub(super) fn bind(pipe_name: &str) -> io::Result<Self> {
        let sid_str = current_user_sid_string()?;
        let next_server = create_pipe_instance(pipe_name, &sid_str, true)?;
        Ok(Self {
            pipe_name: pipe_name.to_string(),
            sid_str,
            next_server,
        })
    }

    /// Accepts one client connection and immediately pre-creates the next `first_pipe_instance(false)`
    /// handle before returning so subsequent concurrent clients never hit `ERROR_FILE_NOT_FOUND`.
    pub(super) async fn accept(&mut self) -> io::Result<WindowsLocalIpcStream> {
        self.next_server.connect().await?;
        let replacement = create_pipe_instance(&self.pipe_name, &self.sid_str, false)?;
        let connected = std::mem::replace(&mut self.next_server, replacement);
        Ok(WindowsLocalIpcStream::Server(connected))
    }
}

/// Connects a Windows Named Pipe client, retrying transient `ERROR_PIPE_BUSY` handoffs within a bounded budget.
pub(super) async fn connect_windows_pipe(pipe_name: &str) -> io::Result<WindowsLocalIpcStream> {
    let deadline = Instant::now() + PIPE_BUSY_RETRY_BUDGET;
    let mut backoff = PIPE_BUSY_INITIAL_BACKOFF;
    loop {
        match ClientOptions::new().open(pipe_name) {
            Ok(client) => return Ok(WindowsLocalIpcStream::Client(client)),
            Err(err)
                if err.raw_os_error() == Some(ERROR_PIPE_BUSY as i32)
                    && Instant::now() < deadline =>
            {
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(PIPE_BUSY_MAX_BACKOFF);
            }
            Err(err) => return Err(err),
        }
    }
}

/// Unified Windows Named Pipe stream wrapping either a server-side or client-side pipe handle.
pub(super) enum WindowsLocalIpcStream {
    Server(NamedPipeServer),
    Client(NamedPipeClient),
}

impl AsyncRead for WindowsLocalIpcStream {
    /// Delegates async reads to the underlying server or client Named Pipe handle.
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        match &mut *self {
            Self::Server(pipe) => Pin::new(pipe).poll_read(cx, buf),
            Self::Client(pipe) => Pin::new(pipe).poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for WindowsLocalIpcStream {
    /// Delegates async writes to the underlying server or client Named Pipe handle.
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        match &mut *self {
            Self::Server(pipe) => Pin::new(pipe).poll_write(cx, buf),
            Self::Client(pipe) => Pin::new(pipe).poll_write(cx, buf),
        }
    }

    /// Delegates async flushes to the underlying server or client Named Pipe handle.
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match &mut *self {
            Self::Server(pipe) => Pin::new(pipe).poll_flush(cx),
            Self::Client(pipe) => Pin::new(pipe).poll_flush(cx),
        }
    }

    /// Delegates async shutdown to the underlying server or client Named Pipe handle.
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match &mut *self {
            Self::Server(pipe) => Pin::new(pipe).poll_shutdown(cx),
            Self::Client(pipe) => Pin::new(pipe).poll_shutdown(cx),
        }
    }
}
