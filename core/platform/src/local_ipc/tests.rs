//! Unit tests for `local_ipc` endpoint hashing, same-user enforcement, and OS security descriptors.

use super::*;

/// Verifies Windows Named Pipe server handles carry a protected DACL granting access strictly to
/// the current user's SID (zero Everyone / Authenticated Users / World ACEs).
#[cfg(windows)]
#[expect(
    unsafe_code,
    reason = "Win32 GetSecurityInfo and ConvertSecurityDescriptorToStringSecurityDescriptorW inspect the live pipe kernel DACL"
)]
#[tokio::test]
async fn windows_named_pipe_dacl_restricts_access_to_current_user_sid() {
    use std::{ffi::c_void, os::windows::io::AsRawHandle, ptr};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::{
            Authorization::{
                ConvertSecurityDescriptorToStringSecurityDescriptorW, GetSecurityInfo,
                SDDL_REVISION_1, SE_KERNEL_OBJECT,
            },
            DACL_SECURITY_INFORMATION,
        },
    };

    let data_dir = tempfile::tempdir().unwrap();
    let endpoint = derive_local_ipc_endpoint("win.buktal.pamu.dacl", data_dir.path()).unwrap();
    let mut listener = LocalIpcListener::bind(&endpoint).unwrap();
    let expected_sid = super::windows::current_user_sid_string().unwrap();

    let server_task = tokio::spawn(async move { listener.accept().await.unwrap() });
    let _client = LocalIpcStream::connect(&endpoint).await.unwrap();
    let server = server_task.await.unwrap();

    let handle = match &server.inner {
        super::windows::WindowsLocalIpcStream::Server(pipe) => pipe.as_raw_handle(),
        super::windows::WindowsLocalIpcStream::Client(_) => unreachable!(),
    };

    let mut sd: *mut c_void = ptr::null_mut();
    // SAFETY: `handle` is an open Named Pipe handle; `sd` is freed via `LocalFree` below.
    let status = unsafe {
        GetSecurityInfo(
            handle,
            SE_KERNEL_OBJECT,
            DACL_SECURITY_INFORMATION,
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null_mut(),
            &mut sd,
        )
    };
    assert_eq!(status, 0, "GetSecurityInfo failed with status {status}");
    assert!(!sd.is_null());

    let mut sddl_ptr: *mut u16 = ptr::null_mut();
    let mut sddl_len: u32 = 0;
    // SAFETY: `sd` was returned by `GetSecurityInfo`; `sddl_ptr` is freed via `LocalFree` below.
    let ok = unsafe {
        ConvertSecurityDescriptorToStringSecurityDescriptorW(
            sd,
            SDDL_REVISION_1,
            DACL_SECURITY_INFORMATION,
            &mut sddl_ptr,
            &mut sddl_len,
        )
    };
    assert_ne!(
        ok, 0,
        "ConvertSecurityDescriptorToStringSecurityDescriptorW failed"
    );

    let mut len = 0usize;
    // SAFETY: `sddl_ptr` is NUL-terminated UTF-16.
    while unsafe { *sddl_ptr.add(len) } != 0 {
        len += 1;
    }
    // SAFETY: `sddl_ptr` has `len` initialized `u16` elements.
    let sddl = String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(sddl_ptr, len) });
    // SAFETY: Both pointers were allocated by Win32 security APIs requiring `LocalFree`.
    unsafe {
        LocalFree(sddl_ptr.cast());
        LocalFree(sd);
    }

    // Win32 SDDL abbreviates well-known accounts (e.g. Built-in Administrator RID-500 -> `LA`).
    let matches_current_user = sddl.contains(&expected_sid)
        || (expected_sid.ends_with("-500") && sddl.contains(";;;LA)"))
        || (expected_sid.ends_with("-501") && sddl.contains(";;;LG)"))
        || (expected_sid == "S-1-5-18" && sddl.contains(";;;SY)"));
    assert!(
        matches_current_user,
        "pipe DACL SDDL `{sddl}` must include current user SID `{expected_sid}`"
    );
    assert!(
        sddl.starts_with("D:P(") || sddl.starts_with("D:PAI("),
        "pipe DACL SDDL `{sddl}` must be protected against inheritance"
    );
    assert_eq!(
        sddl.matches("(A;").count(),
        1,
        "pipe DACL SDDL `{sddl}` must contain strictly one Allow ACE for current user"
    );
}

/// Verifies `derive_local_ipc_endpoint` rejects empty or whitespace-only app identifiers.
#[test]
fn derive_endpoint_rejects_blank_app_identifier() {
    let dir = tempfile::tempdir().unwrap();
    let err = derive_local_ipc_endpoint("   ", dir.path()).unwrap_err();
    assert_eq!(err.kind(), std::io::ErrorKind::InvalidInput);
}

/// Verifies the Unix UDS fallback path stays deterministically under `/tmp` and within `SUN_LEN`
/// even when the data directory path itself exceeds 104 bytes.
#[cfg(unix)]
#[test]
fn unix_uds_fallback_path_stays_under_sun_len_and_uses_deterministic_tmp() {
    let long_dir = tempfile::tempdir().unwrap();
    let deep = long_dir
        .path()
        .join("a".repeat(40))
        .join("b".repeat(40))
        .join("c".repeat(40));
    std::fs::create_dir_all(&deep).unwrap();
    let endpoint = derive_local_ipc_endpoint("win.buktal.pamu.longpath", &deep).unwrap();
    let sock = endpoint.socket_path();
    assert!(
        sock.as_os_str().len() <= 104,
        "fallback UDS path exceeded SUN_LEN: {}",
        sock.display()
    );
    assert!(
        sock.to_string_lossy().starts_with("/tmp/pamu-ipc-"),
        "fallback UDS path must use deterministic /tmp base: {}",
        sock.display()
    );
}
