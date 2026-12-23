//! Public API acceptance tests for `pamu_provider_api::util` pure contract primitives.

use pamu_provider_api::util::{
    decode_base64, encode_base64, format_hex_lower, is_native_inline_image, sha256_hex,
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
}
