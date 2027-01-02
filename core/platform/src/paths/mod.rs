//! Cross-platform user directory resolution, Windows WSL2 namespace allowlist, extended-prefix
//! normalization, symlink/NTFS reparse-point detection, canonical containment checks, symlink-safe
//! future-path canonicalization, and managed link/scratch helpers.

mod links;
mod resolve;

pub use self::links::{
    MCP_SCRATCH_DIR_NAME, ensure_dir_link, ensure_file_link, ensure_mcp_scratch_dir,
    mcp_scratch_dir_for_data_dir, same_physical_path,
};
pub use self::resolve::{
    LocalPathError, canonicalize_future_path, canonicalize_normalized, current_executable_path,
    identity_key_contains, identity_keys_overlap, is_network_path, is_symlink_or_name_surrogate,
    is_within_canonical_root, is_wsl_unc_path, local_app_data_dir, local_bin_dir,
    normalize_extended_path, resolve_current_executable_path, resolve_local_canonical_path,
    resolve_local_canonical_path_from_base, resolve_local_future_path,
    strip_windows_extended_prefix_for_compare, user_home_dir,
};
#[cfg(windows)]
pub(crate) use self::resolve::{
    query_windows_handle_is_name_surrogate, should_fallback_wsl_reparse_attr_query,
};
