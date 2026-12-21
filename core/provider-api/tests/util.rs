//! Public API acceptance tests for `pamu_provider_api::util` cross-crate primitives.

#![allow(clippy::too_many_lines)]

use std::{fs, path::Path};

use pamu_provider_api::util::{
    WINDOWS_CREATE_NO_WINDOW, decode_base64, encode_base64, find_executable_in_path,
    format_hex_lower, is_native_inline_image, is_within_canonical_root, sha256_hex,
    strip_outer_quotes,
};

/// Verifies RFC 4648 base64 encoding and decoding across empty, 1-byte, 2-byte, and 3-byte inputs.
#[test]
fn encodes_standard_base64_vectors() {
    assert_eq!(encode_base64(b""), "");
    assert_eq!(encode_base64(b"f"), "Zg==");
    assert_eq!(encode_base64(b"fo"), "Zm8=");
    assert_eq!(encode_base64(b"foo"), "Zm9v");
    assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
    assert_eq!(decode_base64("Zm9v\nYmFy").unwrap(), b"foobar");
    assert!(decode_base64("not-base64!").is_err());
}

/// Verifies native inline raster image MIME classification.
#[test]
fn classifies_native_inline_images() {
    assert!(is_native_inline_image("image/png"));
    assert!(is_native_inline_image("image/jpeg"));
    assert!(is_native_inline_image("image/gif"));
    assert!(is_native_inline_image("image/webp"));
    assert!(!is_native_inline_image("image/svg+xml"));
    assert!(!is_native_inline_image("application/pdf"));
}

/// Verifies SHA-256 matches official NIST test vectors for empty input and `"abc"`.
#[test]
fn computes_nist_sha256_hex_vectors() {
    assert_eq!(
        sha256_hex(b""),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    assert_eq!(
        sha256_hex(b"abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert_eq!(format_hex_lower(&[0x00, 0x0a, 0xff]), "000aff");
    assert_eq!(WINDOWS_CREATE_NO_WINDOW, 0x0800_0000);
}

/// Verifies outer quote stripping removes surrounding whitespace and one matching quote pair only.
#[test]
fn strips_single_matching_outer_quotes() {
    assert_eq!(strip_outer_quotes("  \"/usr/bin/pwsh\"  "), "/usr/bin/pwsh");
    assert_eq!(strip_outer_quotes(" '/bin/zsh' "), "/bin/zsh");
    assert_eq!(strip_outer_quotes("\"mismatched'"), "\"mismatched'");
    assert_eq!(strip_outer_quotes("  plain  "), "plain");
}

/// Verifies canonical root containment rejects sibling directory prefixes.
#[test]
fn rejects_sibling_prefix_escape() {
    let root = Path::new("/tmp/workspace");
    assert!(is_within_canonical_root(root, Path::new("/tmp/workspace")));
    assert!(is_within_canonical_root(
        root,
        Path::new("/tmp/workspace/src/main.rs")
    ));
    assert!(!is_within_canonical_root(
        root,
        Path::new("/tmp/workspace-other/secret.txt")
    ));
}

/// Verifies `find_executable_in_path` resolves existing direct file paths and rejects missing ones.
#[test]
fn finds_existing_direct_executable_and_rejects_missing_paths() {
    let dir = std::env::temp_dir().join(format!("pamu-find-exe-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let bin_name = if cfg!(windows) {
        "pamu-test-bin.cmd"
    } else {
        "pamu-test-bin"
    };
    let fake_bin = dir.join(bin_name);
    fs::write(
        &fake_bin,
        if cfg!(windows) {
            b"@echo off\r\n".as_slice()
        } else {
            b"#!/bin/sh\n".as_slice()
        },
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = fs::metadata(&fake_bin).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&fake_bin, perms).unwrap();
    }

    assert_eq!(
        find_executable_in_path(&fake_bin.to_string_lossy()),
        Some(fake_bin.clone())
    );
    assert_eq!(find_executable_in_path(&dir.to_string_lossy()), None);
    assert_eq!(
        find_executable_in_path("pamu-definitely-nonexistent-binary-xyz-999"),
        None
    );

    let _ = fs::remove_dir_all(&dir);
}
