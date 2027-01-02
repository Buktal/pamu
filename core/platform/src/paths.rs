//! Cross-platform user directory resolution (`dirs` with explicit environment variable precedence),
//! symlink/NTFS reparse-point detection, canonical root containment checks, and symlink-safe
//! future-path canonicalization.

use std::{
    collections::VecDeque,
    env,
    ffi::{OsStr, OsString},
    fs, io,
    path::{Component, Path, PathBuf},
};

/// Maximum symlink or NTFS junction hops resolved before failing closed on a cycle.
const MAX_SYMLINK_HOPS: usize = 40;

/// Typed error returned when resolving a local non-network canonical filesystem path.
#[derive(Debug)]
pub enum LocalPathError {
    NetworkPath,
    TooManyHops,
    AboveRoot,
    Io(io::Error),
}

impl From<LocalPathError> for io::Error {
    /// Converts a `LocalPathError` into an equivalent `std::io::Error`.
    fn from(error: LocalPathError) -> Self {
        match error {
            LocalPathError::NetworkPath => io::Error::new(
                io::ErrorKind::PermissionDenied,
                "network path is not allowed",
            ),
            LocalPathError::TooManyHops => io::Error::new(
                io::ErrorKind::InvalidInput,
                "too many symlink levels while canonicalizing path",
            ),
            LocalPathError::AboveRoot => io::Error::new(
                io::ErrorKind::InvalidInput,
                "path traverses above filesystem root",
            ),
            LocalPathError::Io(err) => err,
        }
    }
}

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

/// Resolves the stable path to the currently running Pamu executable, preferring a valid
/// absolute `APPIMAGE` file path on Linux so persisted client configs and child spawns never
/// pin an ephemeral `/tmp/.mount_*` FUSE mount path.
pub fn current_executable_path() -> io::Result<PathBuf> {
    let appimage_env = env::var_os("APPIMAGE");
    resolve_current_executable_path(env::consts::OS, appimage_env.as_deref(), env::current_exe)
}

/// Pure executable-path resolver parameterized by target OS, optional `APPIMAGE` env value,
/// and fallback `current_exe` lookup.
pub fn resolve_current_executable_path(
    target_os: &str,
    appimage_env: Option<&OsStr>,
    fallback_current_exe: impl FnOnce() -> io::Result<PathBuf>,
) -> io::Result<PathBuf> {
    if target_os == "linux"
        && let Some(raw) = appimage_env
        && !raw.is_empty()
    {
        let candidate = PathBuf::from(raw);
        if candidate.is_absolute() && fs::metadata(&candidate).is_ok_and(|meta| meta.is_file()) {
            return Ok(candidate);
        }
    }
    fallback_current_exe().map(|exe| dunce::simplified(&exe).to_path_buf())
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

/// Returns whether `path` (with `meta` obtained via `symlink_metadata`) represents a POSIX symlink
/// or a Windows name-surrogate reparse point (`IsReparseTagNameSurrogate`, covering symlinks,
/// NTFS junctions, and WSL symlinks without triggering OneDrive cloud-file hydration).
/// Non-surrogate transparent filters (OneDrive Cloud Files, WOF/CompactOS, ProjFS, Dedup) return `Ok(false)`.
pub fn is_symlink_or_name_surrogate(path: &Path, meta: &fs::Metadata) -> io::Result<bool> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if meta.file_type().is_symlink() {
            return Ok(true);
        }
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) == 0 {
            return Ok(false);
        }
        query_windows_reparse_is_name_surrogate(path)
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        Ok(meta.file_type().is_symlink())
    }
}

/// Queries whether an already-open Windows handle refers to a name-surrogate reparse point
/// (`IsReparseTagNameSurrogate`), returning `Ok(false)` for transparent filters such as OneDrive
/// Cloud Files, WOF/CompactOS, ProjFS, and NTFS Data Deduplication.
#[cfg(windows)]
#[expect(
    unsafe_code,
    reason = "Win32 GetFileInformationByHandleEx reads ReparseTag on an open handle"
)]
pub(crate) fn query_windows_handle_is_name_surrogate(file: &fs::File) -> io::Result<bool> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_TAG_INFO, FileAttributeTagInfo, GetFileInformationByHandleEx,
    };
    const IS_REPARSE_TAG_NAME_SURROGATE_BIT: u32 = 0x2000_0000;

    let mut info = FILE_ATTRIBUTE_TAG_INFO {
        FileAttributes: 0,
        ReparseTag: 0,
    };
    // SAFETY: `file` owns an open handle and `info` matches `FileAttributeTagInfo` layout and size.
    let ok = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileAttributeTagInfo,
            (&mut info as *mut FILE_ATTRIBUTE_TAG_INFO).cast(),
            std::mem::size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((info.ReparseTag & IS_REPARSE_TAG_NAME_SURROGATE_BIT) != 0)
}

/// Queries the Windows reparse tag for `path` with zero read access so cloud-backed placeholders
/// are never hydrated, returning whether `IsReparseTagNameSurrogate(tag)` is set.
#[cfg(windows)]
#[expect(
    unsafe_code,
    reason = "Win32 CreateFileW opens metadata-only handle without hydrating cloud placeholders"
)]
fn query_windows_reparse_is_name_surrogate(path: &Path) -> io::Result<bool> {
    use std::os::windows::{ffi::OsStrExt, io::FromRawHandle};
    use windows_sys::Win32::{
        Foundation::INVALID_HANDLE_VALUE,
        Storage::FileSystem::{
            CreateFileW, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
            FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
        },
    };

    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY: `wide` is null-terminated UTF-16; `desired_access = 0` queries metadata without hydration.
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: `handle` is a valid freshly opened Win32 handle owned exclusively by this scope.
    let file = unsafe { fs::File::from_raw_handle(handle) };
    query_windows_handle_is_name_surrogate(&file)
}

/// Returns whether `path` targets a network/UNC/SMB share or non-disk device namespace.
pub fn is_network_path(path: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::path::Prefix;
        if let Some(Component::Prefix(prefix)) = path.components().next() {
            match prefix.kind() {
                Prefix::UNC(..) | Prefix::VerbatimUNC(..) | Prefix::DeviceNS(..) => return true,
                Prefix::Verbatim(name) => {
                    let lower = name.to_string_lossy().to_ascii_lowercase();
                    if lower.starts_with("globalroot") || lower.starts_with("unc") {
                        return true;
                    }
                }
                Prefix::Disk(_) | Prefix::VerbatimDisk(_) => {}
            }
        }
    }
    let raw = path.to_string_lossy();
    let normalized = raw.replace('/', "\\");
    if let Some(rest) = normalized.strip_prefix("\\\\") {
        if rest.starts_with("?\\") || rest.starts_with(".\\") {
            let after = rest[2..].to_ascii_lowercase();
            return after.starts_with("unc\\")
                || after == "unc"
                || after.starts_with("globalroot\\")
                || after == "globalroot";
        }
        return !rest.is_empty() && !rest.starts_with('\\');
    }
    false
}

/// Resolves an existing path's canonical target without crossing into network/UNC paths,
/// returning `(canonical_path, traversed_link_or_reparse)`.
pub fn resolve_local_canonical_path(path: &Path) -> Result<(PathBuf, bool), LocalPathError> {
    if is_network_path(path) {
        return Err(LocalPathError::NetworkPath);
    }
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::path::absolute(path).map_err(LocalPathError::Io)?
    };
    let queue: VecDeque<PathStep> = path_to_steps(dunce::simplified(&absolute)).into();
    resolve_steps_iterative(PathBuf::new(), queue, false, true)
}

/// Resolves an existing or not-yet-created local path without crossing into network/UNC paths,
/// returning `(resolved_path, traversed_link_or_reparse)`.
pub fn resolve_local_future_path(path: &Path) -> Result<(PathBuf, bool), LocalPathError> {
    if is_network_path(path) {
        return Err(LocalPathError::NetworkPath);
    }
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::path::absolute(path).map_err(LocalPathError::Io)?
    };
    let queue: VecDeque<PathStep> = path_to_steps(dunce::simplified(&absolute)).into();
    resolve_steps_iterative(PathBuf::new(), queue, true, true)
}

/// Resolves an existing `relative_path` starting from an already-canonicalized local `canonical_base`
/// without touching network/UNC targets referenced by intermediate symlinks or NTFS junctions,
/// returning `(canonical_path, traversed_link_or_reparse)`.
pub fn resolve_local_canonical_path_from_base(
    canonical_base: &Path,
    relative_path: &Path,
) -> Result<(PathBuf, bool), LocalPathError> {
    if is_network_path(canonical_base) || is_network_path(relative_path) {
        return Err(LocalPathError::NetworkPath);
    }
    let queue: VecDeque<PathStep> = path_to_steps(relative_path).into();
    resolve_steps_iterative(canonical_base.to_path_buf(), queue, false, true)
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
    let queue: VecDeque<PathStep> = path_to_steps(dunce::simplified(&absolute)).into();
    let (resolved, _) =
        resolve_steps_iterative(PathBuf::new(), queue, true, false).map_err(io::Error::from)?;
    Ok(resolved)
}

/// Context tracked across iterative segment canonicalization.
struct StepResolveState {
    resolved: PathBuf,
    queue: VecDeque<PathStep>,
    symlink_hops: usize,
    missing_depth: usize,
    saw_link: bool,
    allow_missing: bool,
    reject_network: bool,
}

/// Walks `queue` iteratively from `resolved`, expanding symlinks/junctions with hop bounds and
/// optional fail-fast network/UNC path rejection.
fn resolve_steps_iterative(
    resolved: PathBuf,
    queue: VecDeque<PathStep>,
    allow_missing: bool,
    reject_network: bool,
) -> Result<(PathBuf, bool), LocalPathError> {
    let mut state = StepResolveState {
        resolved,
        queue,
        symlink_hops: 0,
        missing_depth: 0,
        saw_link: false,
        allow_missing,
        reject_network,
    };

    while let Some(step) = state.queue.pop_front() {
        match step {
            PathStep::Prefix(prefix) => state.resolved.push(prefix),
            PathStep::RootDir => {
                state.resolved.push(Component::RootDir.as_os_str());
                if let Ok(canonical) = dunce::canonicalize(&state.resolved) {
                    state.resolved = canonical;
                }
            }
            PathStep::CurDir => {}
            PathStep::ParentDir => apply_parent_step(&mut state)?,
            PathStep::Normal(part) => {
                state.resolved.push(part);
                if state.missing_depth > 0 {
                    state.missing_depth += 1;
                    continue;
                }
                resolve_existing_segment(&mut state)?;
            }
        }
    }

    let final_path = match dunce::canonicalize(&state.resolved) {
        Ok(canonical) => canonical,
        Err(err) if state.allow_missing && err.kind() == io::ErrorKind::NotFound => {
            dunce::simplified(&state.resolved).to_path_buf()
        }
        Err(err) => return Err(LocalPathError::Io(err)),
    };
    if state.reject_network && is_network_path(&final_path) {
        return Err(LocalPathError::NetworkPath);
    }
    Ok((final_path, state.saw_link))
}

/// Applies one `..` component, failing on root escape and re-canonicalizing existing ancestors.
fn apply_parent_step(state: &mut StepResolveState) -> Result<(), LocalPathError> {
    if !state.resolved.pop() {
        return Err(LocalPathError::AboveRoot);
    }
    state.missing_depth = state.missing_depth.saturating_sub(1);
    if state.missing_depth == 0 {
        match dunce::canonicalize(&state.resolved) {
            Ok(canonical) => state.resolved = canonical,
            Err(err) if state.allow_missing && err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(LocalPathError::Io(err)),
        }
    }
    Ok(())
}

/// Inspects the newly pushed segment in `state.resolved`, expanding symlinks/junctions into
/// `state.queue`, canonicalizing existing real entries, or handling `NotFound`.
fn resolve_existing_segment(state: &mut StepResolveState) -> Result<(), LocalPathError> {
    match fs::symlink_metadata(&state.resolved) {
        Ok(meta) => {
            if let Ok(target) = fs::read_link(&state.resolved) {
                if state.reject_network && is_network_path(&target) {
                    return Err(LocalPathError::NetworkPath);
                }
                if state.symlink_hops >= MAX_SYMLINK_HOPS {
                    return Err(LocalPathError::TooManyHops);
                }
                state.symlink_hops += 1;
                state.saw_link = true;
                let simplified_target = dunce::simplified(&target);
                let next_steps = path_to_steps(simplified_target);
                if simplified_target.is_absolute() {
                    state.resolved.clear();
                } else {
                    state.resolved.pop();
                }
                for next in next_steps.into_iter().rev() {
                    state.queue.push_front(next);
                }
            } else if is_symlink_or_name_surrogate(&state.resolved, &meta).unwrap_or(true) {
                return Err(LocalPathError::Io(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "unreadable symlink or name-surrogate reparse point while canonicalizing path",
                )));
            } else {
                state.resolved =
                    dunce::canonicalize(&state.resolved).map_err(LocalPathError::Io)?;
            }
            Ok(())
        }
        Err(err) if state.allow_missing && err.kind() == io::ErrorKind::NotFound => {
            state.missing_depth = 1;
            Ok(())
        }
        Err(err) => Err(LocalPathError::Io(err)),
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

/// Ensures `link` mirrors the regular file `target` via symlink (Unix, or Windows with privilege)
/// with same-volume hard-link fallback on Windows when symlink creation returns
/// `ERROR_PRIVILEGE_NOT_HELD` (1314) or `PermissionDenied`.
pub fn ensure_file_link(link: &Path, target: &Path) -> Result<(), String> {
    let target_meta = fs::metadata(target)
        .map_err(|err| format!("Failed to inspect link target {}: {err}", target.display()))?;
    if !target_meta.is_file() {
        return Err(format!(
            "File link target is not a regular file: {}",
            target.display()
        ));
    }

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
        fs::remove_file(link)
            .map_err(|err| format!("Failed to replace file link {}: {err}", link.display()))?;
    } else if fs::symlink_metadata(link).is_ok() {
        #[cfg(windows)]
        {
            if files_share_identity(link, target) {
                return Ok(());
            }
            // Refresh stale hard-link copy if `target` was atomically replaced by an editor.
            fs::remove_file(link).map_err(|err| {
                format!(
                    "Failed to refresh stale file link {}: {err}",
                    link.display()
                )
            })?;
        }
        #[cfg(unix)]
        {
            // Preserve existing real non-symlink file untouched on Unix.
            return Ok(());
        }
    }

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).map_err(|err| {
            format!(
                "Failed to create file symlink {} -> {}: {err}",
                link.display(),
                target.display()
            )
        })
    }
    #[cfg(windows)]
    {
        match std::os::windows::fs::symlink_file(target, link) {
            Ok(()) => Ok(()),
            Err(err)
                if err.raw_os_error() == Some(1314)
                    || err.kind() == io::ErrorKind::PermissionDenied =>
            {
                fs::hard_link(target, link).map_err(|hl_err| {
                    format!(
                        "Failed to link file {} -> {} (symlink denied: {err}; hard_link failed: {hl_err})",
                        link.display(),
                        target.display()
                    )
                })
            }
            Err(err) => Err(format!(
                "Failed to create file symlink {} -> {}: {err}",
                link.display(),
                target.display()
            )),
        }
    }
}

/// Returns whether two Windows files refer to the same physical file identity.
#[cfg(windows)]
fn files_share_identity(a: &Path, b: &Path) -> bool {
    same_file::is_same_file(a, b).unwrap_or(false)
}

/// Subdirectory inside Pamu's user data directory reserved as an empty read-only execution root
/// for workspace-less local MCP advisory queries (`pamu_ask`).
pub const MCP_SCRATCH_DIR_NAME: &str = "mcp-scratch";

/// Returns the `<data_dir>/mcp-scratch` path for `data_dir`.
pub fn mcp_scratch_dir_for_data_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(MCP_SCRATCH_DIR_NAME)
}

/// Ensures `<data_dir>/mcp-scratch` exists as a real (non-symlink), owner-private (`0700` on Unix),
/// strictly empty directory and returns its canonical path.
pub fn ensure_mcp_scratch_dir(data_dir: &Path) -> io::Result<PathBuf> {
    let scratch_dir = mcp_scratch_dir_for_data_dir(data_dir);
    match fs::symlink_metadata(&scratch_dir) {
        Ok(meta) => {
            if is_symlink_or_name_surrogate(&scratch_dir, &meta).unwrap_or(true) || !meta.is_dir() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "mcp-scratch path must be a real directory",
                ));
            }
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                fs::DirBuilder::new()
                    .recursive(true)
                    .mode(0o700)
                    .create(&scratch_dir)?;
            }
            #[cfg(not(unix))]
            {
                fs::create_dir_all(&scratch_dir)?;
            }
        }
        Err(err) => return Err(err),
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&scratch_dir, fs::Permissions::from_mode(0o700))?;
    }

    // Sweep any unexpected entries without following symlinks or junctions so the directory stays empty.
    for entry in fs::read_dir(&scratch_dir)? {
        let entry = entry?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)?;
        if is_symlink_or_name_surrogate(&path, &meta).unwrap_or(true) {
            #[cfg(windows)]
            {
                use std::os::windows::fs::FileTypeExt;
                if meta.file_type().is_symlink_dir() || meta.file_type().is_dir() {
                    fs::remove_dir(&path)?;
                    continue;
                }
            }
            fs::remove_file(&path)?;
        } else if meta.is_dir() {
            fs::remove_dir_all(&path)?;
        } else {
            fs::remove_file(&path)?;
        }
    }

    dunce::canonicalize(&scratch_dir)
}
