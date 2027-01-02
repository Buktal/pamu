//! Bounded, pre-write security validation and ephemeral staging for local folder and `.zip`
//! skill imports targeting Pamu's canonical `.agents/skills` SSOT.

use std::{
    collections::HashSet,
    fs::{self, File},
    io::{self, Read as _, Write as _},
    path::{Path, PathBuf},
};

use pamu_platform::{
    fs_atomic::{TempDir, create_ephemeral_temp_dir},
    paths::{
        LocalPathError, is_symlink_or_name_surrogate, is_within_canonical_root,
        resolve_local_canonical_path,
    },
};

use crate::ExtensionsError;

use super::{
    MAX_SKILL_ARCHIVE_BYTES, MAX_SKILL_DIRECTORY_DEPTH, MAX_SKILL_FILES, MAX_SKILL_UNPACKED_BYTES,
    hash::hash_skill_directory, parse_skill_frontmatter,
};

/// Maximum `SKILL.md` bytes read during frontmatter validation (64 KiB).
const MAX_SKILL_MD_VALIDATE_BYTES: u64 = 64 * 1024;
/// Maximum character length allowed for a canonical skill folder slug.
const MAX_SKILL_SLUG_CHARS: usize = 64;

/// Windows reserved device basenames rejected as canonical skill directory slugs.
const WINDOWS_RESERVED_SLUGS: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// Validated skill directory staged in an ephemeral temp directory before any SSOT mutation.
pub(crate) struct StagedSkillPackage {
    _temp_dir: TempDir,
    pub(crate) staged_root: PathBuf,
    pub(crate) skill_slug: String,
    pub(crate) skill_name: String,
    pub(crate) content_hash: String,
}

/// Validates and stages a local folder or `.zip` archive into an isolated temp directory,
/// enforcing archive/unpacked size, file count, depth, `SKILL.md`, traversal, and symlink bounds.
pub(crate) fn stage_local_skill_package(
    source_path: &Path,
) -> Result<StagedSkillPackage, ExtensionsError> {
    if source_path.as_os_str().is_empty() || source_path.to_string_lossy().contains('\0') {
        return Err(ExtensionsError::SkillPackageInvalid(
            "Skill source path must be non-empty".into(),
        ));
    }
    let (canonical_src, _) =
        resolve_local_canonical_path(source_path).map_err(|err| match err {
            LocalPathError::NetworkPath => ExtensionsError::SkillUnsafePath(
                "Network/UNC skill source paths are not allowed".into(),
            ),
            LocalPathError::TooManyHops => {
                ExtensionsError::SkillUnsafePath("Cyclic symlink in skill source path".into())
            }
            LocalPathError::AboveRoot | LocalPathError::Io(_) => {
                ExtensionsError::SkillPackageInvalid(
                    "Skill source path does not exist or is unreadable".into(),
                )
            }
        })?;

    let meta = fs::metadata(&canonical_src).map_err(|err| {
        ExtensionsError::SkillPackageInvalid(format!("Cannot inspect skill source: {err}"))
    })?;
    if meta.is_dir() {
        stage_from_directory(&canonical_src)
    } else if meta.is_file()
        && canonical_src
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("zip"))
    {
        stage_from_zip(&canonical_src, meta.len())
    } else {
        Err(ExtensionsError::SkillPackageInvalid(
            "Skill source must be a local folder or .zip archive".into(),
        ))
    }
}

/// Validates a caller-supplied skill slug as a single safe directory name without traversal.
pub(crate) fn validate_skill_slug(raw: &str) -> Result<String, ExtensionsError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed.starts_with('.')
        || trimmed.len() > MAX_SKILL_SLUG_CHARS
        || trimmed.contains(['/', '\\', '\0'])
        || trimmed.chars().any(char::is_control)
    {
        return Err(ExtensionsError::SkillUnsafePath(
            "Skill folder slug contains invalid path characters".into(),
        ));
    }
    let sanitized = sanitize_filename::sanitize(trimmed);
    if sanitized != trimmed || is_windows_reserved_slug(&sanitized) {
        return Err(ExtensionsError::SkillUnsafePath(
            "Skill folder slug is not a safe directory name".into(),
        ));
    }
    Ok(sanitized)
}

/// Derives a safe canonical directory slug from a skill's parsed frontmatter name or source stem.
fn derive_skill_slug(raw_name: &str, fallback_stem: &str) -> Result<String, ExtensionsError> {
    for candidate in [raw_name, fallback_stem] {
        let collapsed = candidate.split_whitespace().collect::<Vec<_>>().join("-");
        let cleaned = sanitize_filename::sanitize(&collapsed);
        let stripped = cleaned.trim_start_matches('.').trim();
        let bounded: String = stripped.chars().take(MAX_SKILL_SLUG_CHARS).collect();
        let trimmed = bounded.trim_end_matches(['.', ' ']);
        if !trimmed.is_empty()
            && trimmed != "."
            && trimmed != ".."
            && !trimmed.contains(['/', '\\', '\0'])
            && !is_windows_reserved_slug(trimmed)
        {
            return Ok(trimmed.to_string());
        }
    }
    Err(ExtensionsError::SkillPackageInvalid(
        "Unable to derive a valid skill directory name".into(),
    ))
}

/// Returns whether `name` collides with a Windows reserved device name.
fn is_windows_reserved_slug(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name);
    WINDOWS_RESERVED_SLUGS
        .iter()
        .any(|reserved| stem.eq_ignore_ascii_case(reserved))
}

/// Mutable cumulative counters enforcing skill file-count and unpacked-byte budgets during staging.
struct StageBudget {
    files: usize,
    bytes: u64,
}

impl StageBudget {
    /// Reserves one file slot or returns `SkillTooManyFiles`.
    fn claim_file(&mut self) -> Result<(), ExtensionsError> {
        self.files += 1;
        if self.files > MAX_SKILL_FILES {
            return Err(ExtensionsError::SkillTooManyFiles);
        }
        Ok(())
    }

    /// Streams `reader` into `dest` while enforcing `MAX_SKILL_UNPACKED_BYTES`.
    fn copy_bounded<R: io::Read>(
        &mut self,
        reader: &mut R,
        dest: &Path,
    ) -> Result<(), ExtensionsError> {
        let remaining = MAX_SKILL_UNPACKED_BYTES.saturating_sub(self.bytes);
        let mut out = File::create(dest).map_err(|err| {
            ExtensionsError::SkillPackageInvalid(format!("Failed to stage skill file: {err}"))
        })?;
        let mut limited = reader.take(remaining.saturating_add(1));
        let mut buf = [0u8; 8192];
        let mut written = 0u64;
        loop {
            let n = limited.read(&mut buf).map_err(|err| {
                ExtensionsError::SkillPackageInvalid(format!("Failed reading skill content: {err}"))
            })?;
            if n == 0 {
                break;
            }
            written = written.saturating_add(n as u64);
            if written > remaining {
                return Err(ExtensionsError::SkillUnpackedTooLarge);
            }
            out.write_all(&buf[..n]).map_err(|err| {
                ExtensionsError::SkillPackageInvalid(format!("Failed writing staged file: {err}"))
            })?;
        }
        self.bytes = self.bytes.saturating_add(written);
        Ok(())
    }
}

/// Stages and validates a local skill directory into an ephemeral temp folder.
fn stage_from_directory(canonical_src: &Path) -> Result<StagedSkillPackage, ExtensionsError> {
    let temp_dir = create_ephemeral_temp_dir("pamu-skill-import-").map_err(|err| {
        ExtensionsError::InvalidConfig(format!("Failed to create skill staging directory: {err}"))
    })?;
    let staged_root = temp_dir.path().join("skill");
    fs::create_dir_all(&staged_root).map_err(|err| {
        ExtensionsError::InvalidConfig(format!("Failed to prepare skill staging root: {err}"))
    })?;

    let mut budget = StageBudget { files: 0, bytes: 0 };
    let mut visited_dirs = HashSet::from([canonical_src.to_path_buf()]);
    copy_validated_dir(
        canonical_src,
        canonical_src,
        &staged_root,
        0,
        &mut visited_dirs,
        &mut budget,
    )?;

    let fallback = canonical_src
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    finalize_staged_package(temp_dir, staged_root, &fallback)
}

/// Recursively validates and copies a local skill folder while blocking escaping/cyclic links.
fn copy_validated_dir(
    canonical_root: &Path,
    current_dir: &Path,
    dst_dir: &Path,
    depth: usize,
    visited_dirs: &mut HashSet<PathBuf>,
    budget: &mut StageBudget,
) -> Result<(), ExtensionsError> {
    let read_dir = fs::read_dir(current_dir).map_err(|err| {
        ExtensionsError::SkillPackageInvalid(format!("Cannot read source skill directory: {err}"))
    })?;
    for raw_entry in read_dir {
        let entry = raw_entry.map_err(|err| {
            ExtensionsError::SkillPackageInvalid(format!("Cannot read source entry: {err}"))
        })?;
        let src_path = entry.path();
        let meta = fs::symlink_metadata(&src_path).map_err(|err| {
            ExtensionsError::SkillPackageInvalid(format!("Cannot inspect source entry: {err}"))
        })?;
        let dst_path = dst_dir.join(entry.file_name());
        if is_symlink_or_name_surrogate(&src_path, &meta).unwrap_or(true) {
            copy_contained_link_entry(
                canonical_root,
                &src_path,
                &dst_path,
                depth,
                visited_dirs,
                budget,
            )?;
        } else if meta.is_dir() {
            let next_depth = depth + 1;
            if next_depth > MAX_SKILL_DIRECTORY_DEPTH {
                return Err(ExtensionsError::SkillDepthExceeded);
            }
            fs::create_dir_all(&dst_path).map_err(|err| {
                ExtensionsError::SkillPackageInvalid(format!("Failed to stage subdirectory: {err}"))
            })?;
            if let Ok(canon) = dunce::canonicalize(&src_path) {
                visited_dirs.insert(canon);
            }
            copy_validated_dir(
                canonical_root,
                &src_path,
                &dst_path,
                next_depth,
                visited_dirs,
                budget,
            )?;
        } else if meta.is_file() {
            budget.claim_file()?;
            let mut file = File::open(&src_path).map_err(|err| {
                ExtensionsError::SkillPackageInvalid(format!("Cannot open skill file: {err}"))
            })?;
            budget.copy_bounded(&mut file, &dst_path)?;
        } else {
            return Err(ExtensionsError::SkillUnsafePath(
                "Skill source contains an unsupported non-regular entry".into(),
            ));
        }
    }
    Ok(())
}

/// Validates that a symlink/junction inside a source folder stays strictly inside `canonical_root`
/// and materializes its bounded target without creating cycles or links in the staged directory.
fn copy_contained_link_entry(
    canonical_root: &Path,
    link_path: &Path,
    dst_path: &Path,
    depth: usize,
    visited_dirs: &mut HashSet<PathBuf>,
    budget: &mut StageBudget,
) -> Result<(), ExtensionsError> {
    let (resolved, _) = resolve_local_canonical_path(link_path).map_err(|_| {
        ExtensionsError::SkillUnsafePath(
            "Skill source contains a broken, cyclic, or network symlink/junction".into(),
        )
    })?;
    if !is_within_canonical_root(canonical_root, &resolved) {
        return Err(ExtensionsError::SkillUnsafePath(
            "Skill source contains a symlink or junction escaping the skill root".into(),
        ));
    }
    if resolved.is_dir() {
        let next_depth = depth + 1;
        if next_depth > MAX_SKILL_DIRECTORY_DEPTH {
            return Err(ExtensionsError::SkillDepthExceeded);
        }
        if !visited_dirs.insert(resolved.clone()) {
            return Err(ExtensionsError::SkillUnsafePath(
                "Skill source contains a cyclic directory link".into(),
            ));
        }
        fs::create_dir_all(dst_path).map_err(|err| {
            ExtensionsError::SkillPackageInvalid(format!("Failed to stage linked directory: {err}"))
        })?;
        copy_validated_dir(
            canonical_root,
            &resolved,
            dst_path,
            next_depth,
            visited_dirs,
            budget,
        )?;
        visited_dirs.remove(&resolved);
    } else if resolved.is_file() {
        budget.claim_file()?;
        let mut file = File::open(&resolved).map_err(|err| {
            ExtensionsError::SkillPackageInvalid(format!("Cannot read linked skill file: {err}"))
        })?;
        budget.copy_bounded(&mut file, dst_path)?;
    }
    Ok(())
}

/// Parsed, traversal-checked zip entry metadata inspected before extracting any bytes.
struct ValidatedZipEntry {
    index: usize,
    segments: Vec<String>,
    is_dir: bool,
    declared_size: u64,
}

/// Validates and extracts a bounded `.zip` archive into an ephemeral staging folder.
fn stage_from_zip(
    canonical_zip: &Path,
    archive_bytes: u64,
) -> Result<StagedSkillPackage, ExtensionsError> {
    if archive_bytes > MAX_SKILL_ARCHIVE_BYTES {
        return Err(ExtensionsError::SkillArchiveTooLarge);
    }
    let file = File::open(canonical_zip).map_err(|err| {
        ExtensionsError::SkillPackageInvalid(format!("Cannot open skill archive: {err}"))
    })?;
    let mut archive = zip::ZipArchive::new(file).map_err(|err| {
        ExtensionsError::SkillPackageInvalid(format!("Invalid .zip skill archive: {err}"))
    })?;

    let raw_entries = preflight_zip_entries(&mut archive)?;
    let strip_prefix = detect_single_wrapper_prefix(&raw_entries);
    validate_zip_tree_bounds(&raw_entries, strip_prefix.as_deref())?;

    let temp_dir = create_ephemeral_temp_dir("pamu-skill-zip-").map_err(|err| {
        ExtensionsError::InvalidConfig(format!("Failed to create zip staging directory: {err}"))
    })?;
    let staged_root = temp_dir.path().join("skill");
    fs::create_dir_all(&staged_root).map_err(|err| {
        ExtensionsError::InvalidConfig(format!("Failed to prepare zip staging root: {err}"))
    })?;

    extract_validated_zip_entries(
        &mut archive,
        &raw_entries,
        strip_prefix.as_deref(),
        &staged_root,
    )?;

    let fallback = strip_prefix.unwrap_or_else(|| {
        canonical_zip
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default()
    });
    finalize_staged_package(temp_dir, staged_root, &fallback)
}

/// Inspects every zip entry for traversal, absolute paths, drive prefixes, and Unix symlinks.
fn preflight_zip_entries(
    archive: &mut zip::ZipArchive<File>,
) -> Result<Vec<ValidatedZipEntry>, ExtensionsError> {
    let mut entries = Vec::with_capacity(archive.len().min(MAX_SKILL_FILES + 64));
    for idx in 0..archive.len() {
        let entry = archive.by_index_raw(idx).map_err(|err| {
            ExtensionsError::SkillPackageInvalid(format!("Corrupt .zip entry: {err}"))
        })?;
        if entry.is_symlink()
            || entry
                .unix_mode()
                .is_some_and(|mode| (mode & 0o170000) == 0o120000)
        {
            return Err(ExtensionsError::SkillUnsafePath(
                "Skill archive contains a symlink entry".into(),
            ));
        }
        let raw_name = entry.name().map_err(|err| {
            ExtensionsError::SkillPackageInvalid(format!("Invalid UTF-8 .zip entry name: {err}"))
        })?;
        let segments = parse_safe_zip_segments(raw_name.as_ref(), entry.enclosed_name().is_some())?;
        if segments.is_empty() {
            continue;
        }
        entries.push(ValidatedZipEntry {
            index: idx,
            segments,
            is_dir: entry.is_dir(),
            declared_size: entry.size(),
        });
    }
    Ok(entries)
}

/// Splits and validates a zip entry path, rejecting absolute paths, drive letters, `..`, and NUL.
fn parse_safe_zip_segments(
    raw_name: &str,
    enclosed_ok: bool,
) -> Result<Vec<String>, ExtensionsError> {
    if !enclosed_ok
        || raw_name.contains('\0')
        || raw_name.starts_with('/')
        || raw_name.starts_with('\\')
    {
        return Err(ExtensionsError::SkillUnsafePath(format!(
            "Unsafe path inside skill archive: {raw_name}"
        )));
    }
    let mut segments = Vec::new();
    for part in raw_name.split(['/', '\\']) {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." || part.contains(':') || part.chars().any(char::is_control) {
            return Err(ExtensionsError::SkillUnsafePath(format!(
                "Path traversal or unsafe segment in skill archive: {raw_name}"
            )));
        }
        segments.push(part.to_string());
    }
    Ok(segments)
}

/// Detects whether a `.zip` archive wraps all skill contents inside one single top-level directory.
fn detect_single_wrapper_prefix(entries: &[ValidatedZipEntry]) -> Option<String> {
    let has_root_skill_md = entries
        .iter()
        .any(|e| !e.is_dir && e.segments.len() == 1 && is_skill_md_name(&e.segments[0]));
    if has_root_skill_md {
        return None;
    }
    let first_top = entries.first()?.segments.first()?.as_str();
    let all_share_top = entries
        .iter()
        .all(|e| e.segments.first().map(String::as_str) == Some(first_top));
    let wrapper_has_skill_md = entries.iter().any(|e| {
        !e.is_dir
            && e.segments.len() == 2
            && e.segments[0] == first_top
            && is_skill_md_name(&e.segments[1])
    });
    (all_share_top && wrapper_has_skill_md).then(|| first_top.to_string())
}

/// Enforces file count, depth, declared unpacked byte cap, and root `SKILL.md` presence pre-extract.
fn validate_zip_tree_bounds(
    entries: &[ValidatedZipEntry],
    strip_prefix: Option<&str>,
) -> Result<(), ExtensionsError> {
    let mut file_count = 0usize;
    let mut declared_total = 0u64;
    let mut found_root_skill_md = false;
    for entry in entries {
        let rel = strip_zip_prefix(&entry.segments, strip_prefix);
        if rel.is_empty() {
            continue;
        }
        let dir_depth = if entry.is_dir {
            rel.len()
        } else {
            rel.len().saturating_sub(1)
        };
        if dir_depth > MAX_SKILL_DIRECTORY_DEPTH {
            return Err(ExtensionsError::SkillDepthExceeded);
        }
        if !entry.is_dir {
            file_count += 1;
            if file_count > MAX_SKILL_FILES {
                return Err(ExtensionsError::SkillTooManyFiles);
            }
            declared_total = declared_total.saturating_add(entry.declared_size);
            if declared_total > MAX_SKILL_UNPACKED_BYTES {
                return Err(ExtensionsError::SkillUnpackedTooLarge);
            }
            if rel.len() == 1 && is_skill_md_name(&rel[0]) {
                found_root_skill_md = true;
            }
        }
    }
    if !found_root_skill_md {
        return Err(ExtensionsError::SkillPackageInvalid(
            "Skill archive is missing a root SKILL.md".into(),
        ));
    }
    Ok(())
}

/// Extracts pre-validated zip entries into `staged_root` while enforcing actual streamed byte bounds.
fn extract_validated_zip_entries(
    archive: &mut zip::ZipArchive<File>,
    entries: &[ValidatedZipEntry],
    strip_prefix: Option<&str>,
    staged_root: &Path,
) -> Result<(), ExtensionsError> {
    let mut budget = StageBudget { files: 0, bytes: 0 };
    for meta in entries {
        let rel = strip_zip_prefix(&meta.segments, strip_prefix);
        if rel.is_empty() {
            continue;
        }
        let mut target = staged_root.to_path_buf();
        for seg in rel {
            target.push(seg);
        }
        if meta.is_dir {
            fs::create_dir_all(&target).map_err(|err| {
                ExtensionsError::SkillPackageInvalid(format!("Failed to create directory: {err}"))
            })?;
            continue;
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|err| {
                ExtensionsError::SkillPackageInvalid(format!("Failed to create parent dir: {err}"))
            })?;
        }
        budget.claim_file()?;
        let mut entry = archive.by_index(meta.index).map_err(|err| {
            ExtensionsError::SkillPackageInvalid(format!("Failed to decompress .zip entry: {err}"))
        })?;
        budget.copy_bounded(&mut entry, &target)?;
    }
    Ok(())
}

/// Strips the optional single wrapper directory prefix from normalized zip path segments.
fn strip_zip_prefix<'a>(segments: &'a [String], strip_prefix: Option<&str>) -> &'a [String] {
    match strip_prefix {
        Some(prefix) if segments.first().map(String::as_str) == Some(prefix) => &segments[1..],
        _ => segments,
    }
}

/// Returns whether a filename matches `SKILL.md`.
fn is_skill_md_name(name: &str) -> bool {
    #[cfg(windows)]
    {
        name.eq_ignore_ascii_case("SKILL.md")
    }
    #[cfg(not(windows))]
    {
        name == "SKILL.md"
    }
}

/// Validates root `SKILL.md` frontmatter, derives the canonical slug, and computes directory SHA-256.
fn finalize_staged_package(
    temp_dir: TempDir,
    staged_root: PathBuf,
    fallback_stem: &str,
) -> Result<StagedSkillPackage, ExtensionsError> {
    let skill_md_path = staged_root.join("SKILL.md");
    let skill_md_meta = fs::symlink_metadata(&skill_md_path).map_err(|_| {
        ExtensionsError::SkillPackageInvalid("Skill package is missing a root SKILL.md".into())
    })?;
    if !skill_md_meta.is_file() {
        return Err(ExtensionsError::SkillPackageInvalid(
            "Skill package SKILL.md must be a regular file".into(),
        ));
    }
    let mut raw = Vec::new();
    File::open(&skill_md_path)
        .and_then(|file| file.take(MAX_SKILL_MD_VALIDATE_BYTES).read_to_end(&mut raw))
        .map_err(|err| {
            ExtensionsError::SkillPackageInvalid(format!("Cannot read SKILL.md: {err}"))
        })?;
    let content = String::from_utf8(raw).map_err(|_| {
        ExtensionsError::SkillPackageInvalid("SKILL.md must be valid UTF-8 text".into())
    })?;
    let parsed = parse_skill_frontmatter(&content, fallback_stem)
        .map_err(ExtensionsError::SkillPackageInvalid)?;
    let skill_slug = derive_skill_slug(&parsed.name, fallback_stem)?;
    let content_hash = hash_skill_directory(&staged_root)?;

    Ok(StagedSkillPackage {
        _temp_dir: temp_dir,
        staged_root,
        skill_slug,
        skill_name: parsed.name,
        content_hash,
    })
}
