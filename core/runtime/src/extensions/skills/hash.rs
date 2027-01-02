//! Deterministic, bounded SHA-256 content hashing for canonical skill directories and
//! Windows copy mirrors, rejecting symlinks, NTFS junctions, traversal, and oversized trees.

use std::{
    fs::{self, File},
    io::Read as _,
    path::Path,
};

use pamu_platform::paths::is_symlink_or_name_surrogate;
use sha2::{Digest as _, Sha256};

use crate::ExtensionsError;

use super::{MAX_SKILL_DIRECTORY_DEPTH, MAX_SKILL_FILES, MAX_SKILL_UNPACKED_BYTES};

/// One relative directory or regular-file entry collected for deterministic hashing.
struct HashWalkEntry {
    rel_posix: String,
    full_path: std::path::PathBuf,
    is_dir: bool,
}

/// Computes a deterministic lowercase 64-hex SHA-256 digest covering every subdirectory and
/// regular file under `root`, enforcing skill file count, byte size, depth, and no-symlink bounds.
pub fn hash_skill_directory(root: &Path) -> Result<String, ExtensionsError> {
    let meta = fs::symlink_metadata(root).map_err(|err| {
        ExtensionsError::SkillPackageInvalid(format!("Cannot inspect skill directory: {err}"))
    })?;
    if is_symlink_or_name_surrogate(root, &meta).unwrap_or(true) {
        return Err(ExtensionsError::SkillUnsafePath(
            "Skill root cannot be a symlink or junction".into(),
        ));
    }
    if !meta.is_dir() {
        return Err(ExtensionsError::SkillPackageInvalid(
            "Skill target is not a directory".into(),
        ));
    }

    let mut entries = Vec::new();
    let mut file_count = 0usize;
    collect_hash_entries(root, "", 0, &mut file_count, &mut entries)?;
    entries.sort_by(|a, b| a.rel_posix.as_bytes().cmp(b.rel_posix.as_bytes()));

    let mut hasher = Sha256::new();
    let mut total_bytes = 0u64;
    for entry in entries {
        if entry.is_dir {
            hasher.update(b"D\0");
            hasher.update(entry.rel_posix.as_bytes());
            hasher.update(b"\0");
            continue;
        }
        hash_regular_file_entry(&entry, &mut total_bytes, &mut hasher)?;
    }
    Ok(hex::encode(hasher.finalize()))
}

/// Best-effort content hash returning `None` if `root` is missing, unreadable, contains symlinks,
/// or exceeds skill bounds (fail-closed for ownership comparison).
pub(crate) fn try_hash_skill_directory(root: &Path) -> Option<String> {
    hash_skill_directory(root).ok()
}

/// Recursively enumerates subdirectories and regular files under `dir`, enforcing depth and file count.
fn collect_hash_entries(
    dir: &Path,
    rel_prefix: &str,
    depth: usize,
    file_count: &mut usize,
    out: &mut Vec<HashWalkEntry>,
) -> Result<(), ExtensionsError> {
    let read_dir = fs::read_dir(dir).map_err(|err| {
        ExtensionsError::SkillPackageInvalid(format!("Cannot read skill directory: {err}"))
    })?;
    for raw_entry in read_dir {
        let entry = raw_entry.map_err(|err| {
            ExtensionsError::SkillPackageInvalid(format!("Cannot read directory entry: {err}"))
        })?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|err| {
            ExtensionsError::SkillPackageInvalid(format!("Cannot stat entry: {err}"))
        })?;
        if is_symlink_or_name_surrogate(&path, &meta).unwrap_or(true) {
            return Err(ExtensionsError::SkillUnsafePath(format!(
                "Symlink or junction is not allowed inside managed skill: {name}"
            )));
        }
        let rel_posix = if rel_prefix.is_empty() {
            name
        } else {
            format!("{rel_prefix}/{name}")
        };
        if meta.is_dir() {
            let next_depth = depth + 1;
            if next_depth > MAX_SKILL_DIRECTORY_DEPTH {
                return Err(ExtensionsError::SkillDepthExceeded);
            }
            out.push(HashWalkEntry {
                rel_posix: rel_posix.clone(),
                full_path: path.clone(),
                is_dir: true,
            });
            collect_hash_entries(&path, &rel_posix, next_depth, file_count, out)?;
        } else if meta.is_file() {
            *file_count += 1;
            if *file_count > MAX_SKILL_FILES {
                return Err(ExtensionsError::SkillTooManyFiles);
            }
            out.push(HashWalkEntry {
                rel_posix,
                full_path: path,
                is_dir: false,
            });
        } else {
            return Err(ExtensionsError::SkillUnsafePath(format!(
                "Unsupported non-regular filesystem entry inside skill: {rel_posix}"
            )));
        }
    }
    Ok(())
}

/// Streams one regular file into `hasher` while enforcing the cumulative `MAX_SKILL_UNPACKED_BYTES` cap.
fn hash_regular_file_entry(
    entry: &HashWalkEntry,
    total_bytes: &mut u64,
    hasher: &mut Sha256,
) -> Result<(), ExtensionsError> {
    let mut file = File::open(&entry.full_path).map_err(|err| {
        ExtensionsError::SkillPackageInvalid(format!("Cannot read skill file: {err}"))
    })?;
    let meta = file.metadata().map_err(|err| {
        ExtensionsError::SkillPackageInvalid(format!("Cannot inspect skill file: {err}"))
    })?;
    if !meta.is_file() {
        return Err(ExtensionsError::SkillUnsafePath(format!(
            "Skill entry is not a regular file: {}",
            entry.rel_posix
        )));
    }
    let remaining = MAX_SKILL_UNPACKED_BYTES.saturating_sub(*total_bytes);
    if meta.len() > remaining {
        return Err(ExtensionsError::SkillUnpackedTooLarge);
    }

    hasher.update(b"F\0");
    hasher.update(entry.rel_posix.as_bytes());
    hasher.update(b"\0");
    hasher.update(meta.len().to_be_bytes());
    hasher.update(b"\0");

    let mut reader = (&mut file).take(remaining.saturating_add(1));
    let mut buf = [0u8; 8192];
    let mut file_bytes = 0u64;
    loop {
        let n = reader.read(&mut buf).map_err(|err| {
            ExtensionsError::SkillPackageInvalid(format!("Failed reading skill file: {err}"))
        })?;
        if n == 0 {
            break;
        }
        file_bytes = file_bytes.saturating_add(n as u64);
        if file_bytes > remaining {
            return Err(ExtensionsError::SkillUnpackedTooLarge);
        }
        hasher.update(&buf[..n]);
    }
    *total_bytes = total_bytes.saturating_add(file_bytes);
    hasher.update(b"\0");
    Ok(())
}
