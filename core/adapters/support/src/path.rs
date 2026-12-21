//! Shared symlink- and NTFS-junction-aware workspace containment helper for adapter permission gates.

use std::{
    collections::VecDeque,
    ffi::OsString,
    fs,
    io::ErrorKind,
    path::{Component, Path, PathBuf},
};

use pamu_provider_api::util::is_within_canonical_root;

/// Maximum symlink or NTFS junction resolution hops tolerated before failing closed on a cycle.
const MAX_SYMLINK_HOPS: usize = 40;

/// Owned path component used during iterative symlink-aware containment resolution.
enum PathStep {
    Prefix(OsString),
    RootDir,
    CurDir,
    ParentDir,
    Normal(OsString),
}

// Converts a Path into owned PathStep components for iterative symlink expansion.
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

/// Resolves `candidate` relative to `canonical_root` component-by-component using `symlink_metadata`
/// and `read_link` so symlinks, dangling symlinks, NTFS junctions, and `..` traversals cannot escape.
/// Fails closed whenever any segment cannot be proven strictly inside `canonical_root`.
pub fn is_path_within_canonical_root(canonical_root: &Path, candidate: &Path) -> bool {
    let joined = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        canonical_root.join(candidate)
    };
    if let Ok(resolved) = dunce::canonicalize(&joined) {
        return is_within_canonical_root(canonical_root, &resolved);
    }

    let mut queue: VecDeque<PathStep> = path_to_steps(dunce::simplified(&joined)).into();
    let mut resolved = PathBuf::new();
    let mut symlink_hops = 0usize;

    while let Some(step) = queue.pop_front() {
        match step {
            PathStep::Prefix(prefix) => resolved.push(prefix),
            PathStep::RootDir => resolved.push(Component::RootDir.as_os_str()),
            PathStep::CurDir => {}
            PathStep::ParentDir => {
                if !resolved.pop() {
                    return false;
                }
            }
            PathStep::Normal(part) => {
                resolved.push(part);
                match fs::symlink_metadata(&resolved) {
                    Ok(meta) => {
                        if let Ok(target) = fs::read_link(&resolved) {
                            if symlink_hops >= MAX_SYMLINK_HOPS {
                                return false;
                            }
                            symlink_hops += 1;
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
                        } else if meta.file_type().is_symlink() || is_windows_reparse_point(&meta) {
                            return false;
                        } else if let Ok(canonical) = dunce::canonicalize(&resolved) {
                            resolved = canonical;
                        } else {
                            return false;
                        }
                    }
                    Err(err) if err.kind() == ErrorKind::NotFound => {}
                    Err(_) => return false,
                }
            }
        }
    }

    let final_path = match dunce::canonicalize(&resolved) {
        Ok(canonical) => canonical,
        Err(err) if err.kind() == ErrorKind::NotFound => dunce::simplified(&resolved).to_path_buf(),
        Err(_) => return false,
    };
    is_within_canonical_root(canonical_root, &final_path)
}

/// Reports whether file metadata carries the Windows `FILE_ATTRIBUTE_REPARSE_POINT` flag.
fn is_windows_reparse_point(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        let _ = meta;
        false
    }
}
