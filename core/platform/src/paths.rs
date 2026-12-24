//! Cross-platform user directory resolution (`dirs` with explicit environment variable precedence),
//! symlink/NTFS reparse-point detection, canonical root containment checks, and symlink-safe
//! future-path canonicalization.

use std::{
    collections::VecDeque,
    env,
    ffi::OsString,
    fs, io,
    path::{Component, Path, PathBuf},
};

/// Maximum symlink or NTFS junction hops resolved before failing closed on a cycle.
const MAX_SYMLINK_HOPS: usize = 40;

/// Owned path component used during iterative symlink-aware canonicalization.
enum PathStep {
    Prefix(OsString),
    RootDir,
    CurDir,
    ParentDir,
    Normal(OsString),
}

/// Converts a `Path` into owned `PathStep` items for iterative symlink expansion.
fn path_to_steps(path: &Path) -> Vec<PathStep> {
    path.components()
        .map(|component| match component {
            Component::Prefix(prefix) => PathStep::Prefix(prefix.as_os_str().to_os_string()),
            Component::RootDir => PathStep::RootDir,
            Component::CurDir => PathStep::CurDir,
            Component::ParentDir => PathStep::ParentDir,
            Component::Normal(part) => PathStep::Normal(part.to_os_string()),
        })
        .collect()
}

/// Resolves an absolute path from a non-empty environment variable override if present.
fn env_absolute_path(var_name: &str) -> Option<PathBuf> {
    let raw = env::var_os(var_name)?;
    if raw.is_empty() {
        return None;
    }
    let path = PathBuf::from(raw);
    path.is_absolute().then_some(path)
}

/// Returns the current user's home directory, preferring non-empty `USERPROFILE` (Windows) or
/// `HOME` (Unix) before falling back to `dirs::home_dir()`.
pub fn user_home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    let explicit = env_absolute_path("USERPROFILE");
    #[cfg(not(windows))]
    let explicit = env_absolute_path("HOME");
    explicit.or_else(|| dirs::home_dir().filter(|path| path.is_absolute()))
}

/// Returns the user-local binary directory (`%USERPROFILE%\.local\bin` or `$HOME/.local/bin`).
pub fn local_bin_dir() -> Option<PathBuf> {
    Some(user_home_dir()?.join(".local").join("bin"))
}

/// Returns the user's local application data directory, preferring non-empty `LOCALAPPDATA`
/// (Windows) or `XDG_DATA_HOME` (Unix) before falling back to `dirs::data_local_dir()`.
pub fn local_app_data_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    let explicit = env_absolute_path("LOCALAPPDATA");
    #[cfg(not(windows))]
    let explicit = env_absolute_path("XDG_DATA_HOME");
    explicit.or_else(|| dirs::data_local_dir().filter(|path| path.is_absolute()))
}

/// Verifies that a canonical target path stays strictly inside `canonical_root` without matching
/// sibling prefixes. Applies case-insensitive, separator-normalized matching on Windows after
/// stripping `\\?\` verbatim prefixes.
pub fn is_within_canonical_root(canonical_root: &Path, candidate: &Path) -> bool {
    #[cfg(not(windows))]
    {
        candidate.starts_with(canonical_root)
    }
    #[cfg(windows)]
    {
        let normalize = |path: &Path| {
            dunce::simplified(path)
                .to_string_lossy()
                .replace('/', "\\")
                .trim_end_matches('\\')
                .to_lowercase()
        };
        let root_str = normalize(canonical_root);
        let cand_str = normalize(candidate);
        cand_str == root_str
            || cand_str
                .strip_prefix(&root_str)
                .is_some_and(|rest| rest.starts_with('\\'))
    }
}

/// Returns whether `meta` (obtained via `symlink_metadata`) represents a POSIX symlink or Windows
/// NTFS reparse point.
pub fn is_symlink_or_reparse_point(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        meta.file_type().is_symlink()
            || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

/// Resolves an existing path or future (not-yet-created) path component-by-component, re-canonicalizing
/// every existing segment and expanding symlinks/NTFS junctions even after `..` steps cancel missing
/// segments, while rejecting attempts to traverse above the filesystem root.
pub fn canonicalize_future_path(path: &Path) -> io::Result<PathBuf> {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::path::absolute(path)?
    };
    let mut queue: VecDeque<PathStep> = path_to_steps(dunce::simplified(&absolute)).into();
    let mut resolved = PathBuf::new();
    let mut symlink_hops = 0usize;
    let mut missing_depth = 0usize;

    while let Some(step) = queue.pop_front() {
        match step {
            PathStep::Prefix(prefix) => resolved.push(prefix),
            PathStep::RootDir => {
                resolved.push(Component::RootDir.as_os_str());
                if let Ok(canonical) = dunce::canonicalize(&resolved) {
                    resolved = canonical;
                }
            }
            PathStep::CurDir => {}
            PathStep::ParentDir => {
                if !resolved.pop() {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "path traverses above filesystem root",
                    ));
                }
                missing_depth = missing_depth.saturating_sub(1);
                if missing_depth == 0 {
                    match dunce::canonicalize(&resolved) {
                        Ok(canonical) => resolved = canonical,
                        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
                        Err(err) => return Err(err),
                    }
                }
            }
            PathStep::Normal(part) => {
                resolved.push(part);
                if missing_depth > 0 {
                    missing_depth += 1;
                    continue;
                }
                resolve_existing_segment(
                    &mut resolved,
                    &mut queue,
                    &mut symlink_hops,
                    &mut missing_depth,
                )?;
            }
        }
    }

    match dunce::canonicalize(&resolved) {
        Ok(canonical) => Ok(canonical),
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            Ok(dunce::simplified(&resolved).to_path_buf())
        }
        Err(err) => Err(err),
    }
}

/// Inspects the newly pushed segment in `resolved`, expanding symlinks/junctions into `queue`,
/// canonicalizing existing real entries, or entering missing-suffix mode on `NotFound`.
fn resolve_existing_segment(
    resolved: &mut PathBuf,
    queue: &mut VecDeque<PathStep>,
    symlink_hops: &mut usize,
    missing_depth: &mut usize,
) -> io::Result<()> {
    match fs::symlink_metadata(&*resolved) {
        Ok(meta) => {
            if let Ok(target) = fs::read_link(&*resolved) {
                if *symlink_hops >= MAX_SYMLINK_HOPS {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "too many symlink levels while canonicalizing path",
                    ));
                }
                *symlink_hops += 1;
                let simplified_target = dunce::simplified(&target);
                let next_steps = path_to_steps(simplified_target);
                if simplified_target.is_absolute() {
                    resolved.clear();
                } else {
                    resolved.pop();
                }
                for next in next_steps.into_iter().rev() {
                    queue.push_front(next);
                }
            } else if is_symlink_or_reparse_point(&meta) {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "unreadable symlink or reparse point while canonicalizing path",
                ));
            } else {
                *resolved = dunce::canonicalize(&*resolved)?;
            }
            Ok(())
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            *missing_depth = 1;
            Ok(())
        }
        Err(err) => Err(err),
    }
}

/// Returns whether `candidate` equals or is strictly nested under canonical directory `root_key`
/// at a `/` path boundary without matching sibling prefixes or parent ancestors.
pub fn identity_key_contains(root_key: &str, candidate: &str) -> bool {
    if root_key == candidate {
        return true;
    }
    if root_key.starts_with("remote:") || candidate.starts_with("remote:") {
        return false;
    }
    let root = root_key.replace('\\', "/");
    let cand = candidate.replace('\\', "/");
    let root_trimmed = trim_slash_except_root(&root);
    let cand_trimmed = trim_slash_except_root(&cand);
    root_trimmed == cand_trimmed || is_key_path_ancestor(root_trimmed, cand_trimmed)
}

/// Returns whether two canonical local workspace/repository identity keys refer to the same
/// directory or an ancestor/descendant pair without false positives on sibling prefixes
/// (e.g. `/repo` vs `/repo-2`), correctly handling POSIX `/` and Windows drive roots (`c:/`).
pub fn identity_keys_overlap(left: &str, right: &str) -> bool {
    identity_key_contains(left, right) || identity_key_contains(right, left)
}

/// Trims trailing forward slashes while preserving POSIX `/` and Windows drive roots (`c:/`).
fn trim_slash_except_root(path: &str) -> &str {
    if path == "/" || (path.len() == 3 && path.as_bytes()[1] == b':' && path.ends_with('/')) {
        return path;
    }
    let stripped = path.trim_end_matches('/');
    if stripped.is_empty() { path } else { stripped }
}

/// Returns whether `parent` is a strict directory ancestor of `child` at a `/` path boundary.
fn is_key_path_ancestor(parent: &str, child: &str) -> bool {
    if parent == "/" {
        return child.starts_with('/') && child.len() > 1;
    }
    if parent.len() == 3 && parent.as_bytes()[1] == b':' && parent.ends_with('/') {
        return child.starts_with(parent) && child.len() > parent.len();
    }
    child.starts_with(parent) && child.as_bytes().get(parent.len()) == Some(&b'/')
}

/// Returns whether two paths resolve to the same physical location via `dunce::canonicalize`.
pub fn same_physical_path(a: &Path, b: &Path) -> bool {
    match (dunce::canonicalize(a), dunce::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => a == b,
    }
}

/// Ensures `link` is a directory symlink (Unix) or NTFS junction (Windows) pointing to `target`.
/// Preserves any existing real non-link directory untouched and replaces stale links safely.
pub fn ensure_dir_link(link: &Path, target: &Path) -> Result<(), String> {
    if let Ok(existing_target) = fs::read_link(link) {
        let resolved_existing = if existing_target.is_relative() {
            link.parent()
                .map(|parent| parent.join(&existing_target))
                .unwrap_or(existing_target)
        } else {
            existing_target
        };
        if same_physical_path(&resolved_existing, target) {
            return Ok(());
        }
        remove_existing_dir_link(link)?;
    } else if fs::symlink_metadata(link).is_ok() {
        // Real directory or file already exists at `link`; preserve user data untouched.
        return Ok(());
    }

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).map_err(|err| {
            format!(
                "Failed to create directory symlink {} -> {}: {err}",
                link.display(),
                target.display()
            )
        })
    }
    #[cfg(windows)]
    {
        crate::process::create_windows_junction(link, target)
    }
}

/// Removes an existing directory symlink or Windows NTFS junction without touching its target.
fn remove_existing_dir_link(link: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        fs::remove_dir(link)
            .or_else(|_| fs::remove_file(link))
            .map_err(|err| format!("Failed to replace existing link {}: {err}", link.display()))
    }
    #[cfg(unix)]
    {
        fs::remove_file(link)
            .map_err(|err| format!("Failed to replace existing link {}: {err}", link.display()))
    }
}
