//! Shared symlink- and NTFS-junction-aware workspace containment helper for adapter permission gates.

use std::path::Path;

use pamu_platform::paths::{canonicalize_future_path, is_within_canonical_root};

/// Resolves `candidate` relative to `canonical_root` component-by-component via
/// `pamu_platform::paths::canonicalize_future_path` so symlinks, dangling symlinks, NTFS junctions,
/// and `..` traversals cannot escape. Fails closed whenever any segment cannot be proven strictly
/// inside `canonical_root`.
pub fn is_path_within_canonical_root(canonical_root: &Path, candidate: &Path) -> bool {
    let joined = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        canonical_root.join(candidate)
    };
    let Ok(resolved) = canonicalize_future_path(&joined) else {
        return false;
    };
    is_within_canonical_root(canonical_root, &resolved)
}
