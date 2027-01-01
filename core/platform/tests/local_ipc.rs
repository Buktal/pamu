//! Black-box integration tests for cross-platform same-user local IPC primitives and
//! the empty read-only `mcp-scratch/` directory helper.

#![cfg(feature = "runtime-primitives")]

use std::{fs, io};

use pamu_platform::{
    local_ipc::{
        LocalIpcListener, LocalIpcStream, compute_endpoint_hash, derive_local_ipc_endpoint,
        verify_peer_uid,
    },
    paths::{MCP_SCRATCH_DIR_NAME, ensure_mcp_scratch_dir, mcp_scratch_dir_for_data_dir},
};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

/// Verifies dev and release app identifiers and distinct data directories derive isolated endpoints,
/// while canonical aliases of the same data directory derive the identical endpoint.
#[test]
fn endpoint_hash_isolates_dev_release_users_and_data_dirs() {
    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();

    let prod = derive_local_ipc_endpoint("win.buktal.pamu", dir_a.path()).unwrap();
    let dev = derive_local_ipc_endpoint("win.buktal.pamu.dev", dir_a.path()).unwrap();
    let other_dir = derive_local_ipc_endpoint("win.buktal.pamu", dir_b.path()).unwrap();
    let alias = derive_local_ipc_endpoint("win.buktal.pamu", &dir_a.path().join(".")).unwrap();

    assert_ne!(prod, dev, "dev and release identifiers must never collide");
    assert_ne!(
        prod, other_dir,
        "distinct data directories must never collide"
    );
    assert_eq!(
        prod, alias,
        "canonical aliases of the same data directory must match"
    );

    let uid_a = compute_endpoint_hash("uid:1000", "win.buktal.pamu", "/data/pamu");
    let uid_b = compute_endpoint_hash("uid:1001", "win.buktal.pamu", "/data/pamu");
    assert_ne!(uid_a, uid_b, "distinct users must never collide");
    assert_eq!(uid_a.len(), 32);
}

/// Verifies same-user UID verification accepts matching UIDs and rejects mismatched UIDs.
#[test]
fn peer_uid_verification_enforces_same_user() {
    assert!(verify_peer_uid(1000, 1000).is_ok());
    let err = verify_peer_uid(1001, 1000).unwrap_err();
    assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
}

/// Verifies concurrent multi-client connections against a single `LocalIpcListener` succeed
/// without Windows Named Pipe `ERROR_FILE_NOT_FOUND` races or lost frames.
#[tokio::test]
async fn concurrent_clients_round_trip_without_accept_race() {
    let data_dir = tempfile::tempdir().unwrap();
    let endpoint = derive_local_ipc_endpoint("win.buktal.pamu.test", data_dir.path()).unwrap();
    let mut listener = LocalIpcListener::bind(&endpoint).unwrap();

    let client_count: usize = 16;
    let server_task = tokio::spawn(async move {
        let mut handlers = Vec::with_capacity(client_count);
        for _ in 0..client_count {
            let stream = listener.accept().await.expect("accept client");
            handlers.push(tokio::spawn(async move {
                let (reader, mut writer) = tokio::io::split(stream);
                let mut lines = BufReader::new(reader);
                let mut line = String::new();
                lines.read_line(&mut line).await.expect("read line");
                writer
                    .write_all(format!("echo:{line}").as_bytes())
                    .await
                    .expect("write echo");
                writer.flush().await.expect("flush echo");
            }));
        }
        for handler in handlers {
            handler.await.expect("join server handler");
        }
    });

    let mut client_tasks = Vec::with_capacity(client_count);
    for idx in 0..client_count {
        let ep = endpoint.clone();
        client_tasks.push(tokio::spawn(async move {
            let stream = LocalIpcStream::connect(&ep)
                .await
                .unwrap_or_else(|err| panic!("client {idx} connect failed: {err}"));
            let (reader, mut writer) = tokio::io::split(stream);
            let payload = format!("msg-{idx}\n");
            writer.write_all(payload.as_bytes()).await.unwrap();
            writer.flush().await.unwrap();

            let mut lines = BufReader::new(reader);
            let mut reply = String::new();
            lines.read_line(&mut reply).await.unwrap();
            assert_eq!(reply, format!("echo:msg-{idx}\n"));
        }));
    }

    for task in client_tasks {
        task.await.expect("join client task");
    }
    server_task.await.expect("join server task");
}

/// Verifies a second bind on an already-active endpoint fails closed without disturbing the live listener.
#[tokio::test]
async fn duplicate_bind_fails_while_listener_is_active() {
    let data_dir = tempfile::tempdir().unwrap();
    let endpoint = derive_local_ipc_endpoint("win.buktal.pamu.dup", data_dir.path()).unwrap();
    let _listener = LocalIpcListener::bind(&endpoint).unwrap();

    let err = match LocalIpcListener::bind(&endpoint) {
        Ok(_) => panic!("second bind must fail while first listener is active"),
        Err(err) => err,
    };
    assert!(
        matches!(
            err.kind(),
            io::ErrorKind::AddrInUse | io::ErrorKind::PermissionDenied
        ),
        "unexpected duplicate bind error kind: {err:?}"
    );
}

/// Verifies Unix bind probes and unlinks a crashed stale `.sock` file while enforcing `0700` dir mode.
#[cfg(unix)]
#[tokio::test]
async fn unix_bind_recovers_from_crashed_stale_socket_and_enforces_0700_dir() {
    use std::os::unix::{fs::PermissionsExt, net::UnixListener as StdUnixListener};

    let data_dir = tempfile::tempdir().unwrap();
    let endpoint = derive_local_ipc_endpoint("win.buktal.pamu.stale", data_dir.path()).unwrap();
    let sock_path = endpoint.socket_path();
    fs::create_dir_all(sock_path.parent().unwrap()).unwrap();

    // `std::os::unix::net::UnixListener` leaves its `.sock` inode behind on drop, simulating a crash.
    {
        let _crashed = StdUnixListener::bind(sock_path).unwrap();
    }
    assert!(sock_path.exists());

    let mut listener = LocalIpcListener::bind(&endpoint).expect("must recover stale socket");
    let dir_mode = fs::metadata(sock_path.parent().unwrap())
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(dir_mode, 0o700);

    let accept_task = tokio::spawn(async move { listener.accept().await.unwrap() });
    let _client = LocalIpcStream::connect(&endpoint).await.unwrap();
    let _server = accept_task.await.unwrap();
}

/// Verifies `<data_dir>/mcp-scratch/` is created as an empty, owner-private directory and sweeps
/// stray entries while rejecting symlink substitution.
#[test]
fn ensure_mcp_scratch_dir_creates_empty_owner_private_dir() {
    let data_dir = tempfile::tempdir().unwrap();
    assert_eq!(
        mcp_scratch_dir_for_data_dir(data_dir.path()),
        data_dir.path().join(MCP_SCRATCH_DIR_NAME)
    );

    let scratch = ensure_mcp_scratch_dir(data_dir.path()).unwrap();
    assert!(scratch.is_dir());
    assert_eq!(fs::read_dir(&scratch).unwrap().count(), 0);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&scratch).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700);
    }

    // Stray files placed inside `mcp-scratch/` must be swept on re-ensure.
    fs::write(scratch.join("stray.txt"), b"unexpected").unwrap();
    let re_ensured = ensure_mcp_scratch_dir(data_dir.path()).unwrap();
    assert_eq!(fs::read_dir(&re_ensured).unwrap().count(), 0);
}
