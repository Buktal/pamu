//! Unix domain socket same-user local IPC implementation enforcing a `0700` owner-only socket
//! directory, stale-socket probe-connect/unlink recovery before bind, and `peer_cred` UID checks.

use std::{
    fs, io,
    os::unix::{
        fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt},
        net::UnixStream as StdUnixStream,
    },
    path::{Path, PathBuf},
};

use tokio::net::{UnixListener, UnixStream};

use super::endpoint::verify_peer_uid;

/// Returns the calling process's effective Unix UID via `libc::geteuid`.
#[expect(
    unsafe_code,
    reason = "POSIX geteuid is a thread-safe C FFI syscall with no std wrapper"
)]
pub(super) fn current_euid() -> u32 {
    // SAFETY: `geteuid` takes no arguments and is always safe to call on Unix.
    unsafe { libc::geteuid() }
}

/// Ensures `dir` exists as a real (non-symlink) directory owned by `current_euid()` with mode `0700`.
fn ensure_private_socket_dir(dir: &Path) -> io::Result<()> {
    let expected_uid = current_euid();
    match fs::symlink_metadata(dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "local IPC socket directory must be a real directory",
                ));
            }
            verify_peer_uid(meta.uid(), expected_uid)?;
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(dir)?;
        }
        Err(err) => return Err(err),
    }
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
}

/// Verifies the existing parent directory of `socket_path` is a real directory owned by `current_euid()`.
fn verify_socket_parent_owned(socket_path: &Path) -> io::Result<()> {
    let parent = socket_path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "socket path has no parent"))?;
    let meta = fs::symlink_metadata(parent)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "local IPC socket parent must be a real directory",
        ));
    }
    verify_peer_uid(meta.uid(), current_euid())
}

/// Probes an existing socket file before bind, failing with `AddrInUse` if a live listener accepts
/// connections and unlinking the stale inode only when the probe observes `ConnectionRefused`.
fn probe_and_cleanup_stale_socket(socket_path: &Path) -> io::Result<()> {
    let meta = match fs::symlink_metadata(socket_path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };
    if !meta.file_type().is_socket() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "refusing to unlink non-socket path at local IPC endpoint",
        ));
    }
    match StdUnixStream::connect(socket_path) {
        Ok(_live) => Err(io::Error::new(
            io::ErrorKind::AddrInUse,
            "local IPC socket already has an active listener",
        )),
        Err(err)
            if matches!(
                err.kind(),
                io::ErrorKind::ConnectionRefused | io::ErrorKind::NotFound
            ) =>
        {
            match fs::remove_file(socket_path) {
                Ok(()) => Ok(()),
                Err(rm_err) if rm_err.kind() == io::ErrorKind::NotFound => Ok(()),
                Err(rm_err) => Err(rm_err),
            }
        }
        Err(err) => Err(err),
    }
}

/// Unix domain socket listener enforcing `0700` directory permissions, stale cleanup, and `peer_cred` UID matching.
pub(super) struct UnixLocalIpcListener {
    listener: UnixListener,
    socket_path: PathBuf,
}

impl UnixLocalIpcListener {
    /// Prepares the `0700` socket directory, recovers any dead stale `.sock`, and binds the listener.
    pub(super) fn bind(socket_path: &Path) -> io::Result<Self> {
        let parent = socket_path.parent().ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "socket path has no parent")
        })?;
        ensure_private_socket_dir(parent)?;
        probe_and_cleanup_stale_socket(socket_path)?;
        let listener = UnixListener::bind(socket_path)?;
        fs::set_permissions(socket_path, fs::Permissions::from_mode(0o600))?;
        Ok(Self {
            listener,
            socket_path: socket_path.to_path_buf(),
        })
    }

    /// Accepts the next Unix stream whose `peer_cred().uid()` matches `current_euid()`, silently
    /// closing any mismatched peer without terminating the listener loop.
    pub(super) async fn accept(&mut self) -> io::Result<UnixStream> {
        let expected_uid = current_euid();
        loop {
            let (stream, _) = self.listener.accept().await?;
            let Ok(cred) = stream.peer_cred() else {
                continue;
            };
            if verify_peer_uid(cred.uid(), expected_uid).is_ok() {
                return Ok(stream);
            }
        }
    }
}

impl Drop for UnixLocalIpcListener {
    /// Best-effort removes the owned `.sock` inode when the listener shuts down cleanly.
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.socket_path);
    }
}

/// Connects to a same-user Unix domain socket after validating parent ownership and server `peer_cred`.
pub(super) async fn connect_unix_socket(socket_path: &Path) -> io::Result<UnixStream> {
    verify_socket_parent_owned(socket_path)?;
    let stream = UnixStream::connect(socket_path).await?;
    let cred = stream.peer_cred()?;
    verify_peer_uid(cred.uid(), current_euid())?;
    Ok(stream)
}
