//! macOS and Linux admin-free user-level `PATH` registration using atomic symlink creation
//! (`~/.local/bin/pamu` with `~/bin/pamu` fallback), `$APPIMAGE` targeting on Linux AppImage,
//! external `pamu` command shadowing detection, ownership verification, and clean uninstall.

use std::{
    env, fs, io,
    os::unix::fs::{PermissionsExt, symlink},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

use crate::paths::{same_physical_path, user_home_dir};

use super::{
    CliPathError, CliPathInspection, CliPathInstallKind,
    path_edit::{
        CLI_COMMAND_NAME, UnixCliPathOwnerRecord, build_unix_shell_path_hint,
        is_dir_in_unix_path_list, load_unix_owner_record, remove_unix_owner_record,
        resolve_unix_target_executable, save_unix_owner_record,
    },
};

static ATOMIC_LINK_NONCE: AtomicU64 = AtomicU64::new(0);

/// Returns preferred (`~/.local/bin/pamu`) and fallback (`~/bin/pamu`) user symlink locations.
fn candidate_link_paths(home_dir: &Path) -> [PathBuf; 2] {
    [
        home_dir.join(".local").join("bin").join(CLI_COMMAND_NAME),
        home_dir.join("bin").join(CLI_COMMAND_NAME),
    ]
}

/// Resolves a symlink's stored target relative to the symlink's parent directory.
fn resolve_symlink_target(link_path: &Path) -> io::Result<PathBuf> {
    let raw = fs::read_link(link_path)?;
    if raw.is_absolute() {
        Ok(raw)
    } else {
        Ok(link_path
            .parent()
            .map(|parent| parent.join(&raw))
            .unwrap_or(raw))
    }
}

/// Returns whether `link_path` is a symlink owned by Pamu (pointing at `target_exe` or matching
/// a previously recorded ownership marker).
fn is_owned_symlink(
    link_path: &Path,
    target_exe: &Path,
    owner_record: Option<&UnixCliPathOwnerRecord>,
) -> bool {
    let Ok(meta) = fs::symlink_metadata(link_path) else {
        return false;
    };
    if !meta.file_type().is_symlink() {
        return false;
    }
    let Ok(resolved) = resolve_symlink_target(link_path) else {
        return false;
    };
    if same_physical_path(&resolved, target_exe) || resolved == target_exe {
        return true;
    }
    owner_record.is_some_and(|rec| {
        rec.link_path == link_path
            && (same_physical_path(&resolved, &rec.target_path) || resolved == rec.target_path)
    })
}

/// Returns whether `path` refers to an executable regular file (following symlinks).
fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    meta.is_file() && (meta.permissions().mode() & 0o111) != 0
}

/// Scans `path_dirs` in order for the first executable `pamu` command.
/// Returns `Ok(Some(path))` if it resolves to `target_exe`, `Err(conflict)` if an external `pamu`
/// shadows Pamu, or `Ok(None)` if absent from `PATH`.
fn find_unix_path_resolution(
    path_dirs: &[PathBuf],
    target_exe: &Path,
) -> Result<Option<PathBuf>, PathBuf> {
    for dir in path_dirs {
        let candidate = dir.join(CLI_COMMAND_NAME);
        if !is_executable_file(&candidate) {
            continue;
        }
        if same_physical_path(&candidate, target_exe) {
            return Ok(Some(candidate));
        }
        return Err(candidate);
    }
    Ok(None)
}

/// Atomically creates or replaces a symlink at `link_path` pointing to `target_exe` via temp+rename.
fn create_symlink_atomic(link_path: &Path, target_exe: &Path) -> io::Result<()> {
    let parent = link_path.parent().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "symlink path has no parent directory",
        )
    })?;
    fs::create_dir_all(parent)?;
    let nonce = ATOMIC_LINK_NONCE.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!(".pamu-cli-link-{}-{nonce}.tmp", std::process::id()));
    let _ = fs::remove_file(&tmp_path);
    symlink(target_exe, &tmp_path)?;
    if let Err(err) = fs::rename(&tmp_path, link_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    Ok(())
}

/// Selects the existing managed link or default `~/.local/bin/pamu` (falling back to `~/bin/pamu`).
fn select_inspection_link(
    home_dir: &Path,
    target_exe: &Path,
    owner_record: Option<&UnixCliPathOwnerRecord>,
) -> (PathBuf, bool) {
    if let Some(record) = owner_record
        && is_owned_symlink(&record.link_path, target_exe, owner_record)
    {
        return (record.link_path.clone(), true);
    }
    let candidates = candidate_link_paths(home_dir);
    for candidate in &candidates {
        if is_owned_symlink(candidate, target_exe, owner_record) {
            return (candidate.clone(), true);
        }
    }
    (candidates[0].clone(), false)
}

/// Inspects Unix user-level CLI symlink state, `PATH` visibility, and external shadowing conflicts.
pub(crate) fn inspect_unix_with_env(
    target_exe: &Path,
    home_dir: &Path,
    data_dir: &Path,
    path_dirs: &[PathBuf],
    shell_env: Option<&str>,
) -> CliPathInspection {
    let owner_record = load_unix_owner_record(data_dir);
    let (link_path, owned_installed) =
        select_inspection_link(home_dir, target_exe, owner_record.as_ref());
    let link_dir = link_path.parent().unwrap_or(home_dir);

    let (resolves_to_pamu, mut conflict_path) =
        match find_unix_path_resolution(path_dirs, target_exe) {
            Ok(Some(_)) => (true, None),
            Ok(None) => (false, None),
            Err(conflict) => (false, Some(conflict.to_string_lossy().into_owned())),
        };

    // Also flag an unowned file/symlink occupying the target link path itself.
    if conflict_path.is_none()
        && !owned_installed
        && fs::symlink_metadata(&link_path).is_ok()
        && !is_owned_symlink(&link_path, target_exe, owner_record.as_ref())
    {
        conflict_path = Some(link_path.to_string_lossy().into_owned());
    }

    let state = if owned_installed {
        CliPathInstallKind::InstalledManaged
    } else if resolves_to_pamu {
        CliPathInstallKind::InstalledExternal
    } else {
        CliPathInstallKind::NotInstalled
    };
    let on_path = if owned_installed {
        is_dir_in_unix_path_list(link_dir, path_dirs) || resolves_to_pamu
    } else {
        resolves_to_pamu
    };
    let portable_mcp_ready = resolves_to_pamu && conflict_path.is_none();
    let shell_path_hint = if owned_installed && !on_path {
        Some(build_unix_shell_path_hint(
            link_dir,
            Some(home_dir),
            shell_env,
        ))
    } else {
        None
    };

    CliPathInspection {
        state,
        entry_path: link_path.to_string_lossy().into_owned(),
        target_executable: target_exe.to_string_lossy().into_owned(),
        on_path,
        conflict_path,
        portable_mcp_ready,
        shell_path_hint,
    }
}

/// Atomically installs `~/.local/bin/pamu` (falling back to `~/bin/pamu`) pointing to `target_exe`.
pub(crate) fn install_unix_with_env(
    target_exe: &Path,
    home_dir: &Path,
    data_dir: &Path,
    path_dirs: &[PathBuf],
    shell_env: Option<&str>,
) -> Result<CliPathInspection, CliPathError> {
    let owner_record = load_unix_owner_record(data_dir);
    let candidates = candidate_link_paths(home_dir);
    let mut last_error: Option<CliPathError> = None;

    for candidate in &candidates {
        if fs::symlink_metadata(candidate).is_ok()
            && !is_owned_symlink(candidate, target_exe, owner_record.as_ref())
        {
            return Err(CliPathError::Conflict(
                candidate.to_string_lossy().into_owned(),
            ));
        }
        match create_symlink_atomic(candidate, target_exe) {
            Ok(()) => {
                // Remove any stale Pamu-owned symlink at a previous location after switching dirs.
                if let Some(prev) = owner_record.as_ref()
                    && prev.link_path != *candidate
                    && is_owned_symlink(&prev.link_path, target_exe, owner_record.as_ref())
                {
                    let _ = fs::remove_file(&prev.link_path);
                }
                let record = UnixCliPathOwnerRecord {
                    link_path: candidate.clone(),
                    target_path: target_exe.to_path_buf(),
                };
                save_unix_owner_record(data_dir, &record)
                    .map_err(|err| CliPathError::Io(err.to_string()))?;
                return Ok(inspect_unix_with_env(
                    target_exe, home_dir, data_dir, path_dirs, shell_env,
                ));
            }
            Err(err) => {
                last_error = Some(CliPathError::Io(err.to_string()));
            }
        }
    }
    Err(last_error.unwrap_or_else(|| CliPathError::Io("unable to create CLI symlink".into())))
}

/// Removes ONLY a Pamu-owned user-level symlink after ownership verification and clears the marker.
pub(crate) fn uninstall_unix_with_env(
    target_exe: &Path,
    home_dir: &Path,
    data_dir: &Path,
    path_dirs: &[PathBuf],
    shell_env: Option<&str>,
) -> Result<CliPathInspection, CliPathError> {
    let owner_record = load_unix_owner_record(data_dir);
    let mut candidates = candidate_link_paths(home_dir).to_vec();
    if let Some(record) = owner_record.as_ref()
        && !candidates.contains(&record.link_path)
    {
        candidates.insert(0, record.link_path.clone());
    }
    for candidate in &candidates {
        if is_owned_symlink(candidate, target_exe, owner_record.as_ref()) {
            fs::remove_file(candidate).map_err(|err| CliPathError::Io(err.to_string()))?;
        }
    }
    remove_unix_owner_record(data_dir).map_err(|err| CliPathError::Io(err.to_string()))?;
    Ok(inspect_unix_with_env(
        target_exe, home_dir, data_dir, path_dirs, shell_env,
    ))
}

/// Resolves live ambient Unix home, target executable (honoring `$APPIMAGE`), PATH dirs, and shell.
fn live_unix_context(
    current_exe: &Path,
) -> Result<(PathBuf, PathBuf, Vec<PathBuf>, Option<String>), CliPathError> {
    let home = user_home_dir().ok_or(CliPathError::HomeDirUnavailable)?;
    let appimage = env::var_os("APPIMAGE");
    let target =
        resolve_unix_target_executable(current_exe, appimage.as_deref(), cfg!(target_os = "linux"));
    let path_dirs = crate::login_shell_env::effective_path_env()
        .map(|raw| env::split_paths(&raw).collect())
        .unwrap_or_default();
    let shell_env = env::var("SHELL").ok();
    Ok((target, home, path_dirs, shell_env))
}

/// Inspects live macOS/Linux user-level CLI `PATH` registration status.
pub fn inspect_unix(
    current_exe: &Path,
    data_dir: &Path,
) -> Result<CliPathInspection, CliPathError> {
    let (target, home, path_dirs, shell_env) = live_unix_context(current_exe)?;
    Ok(inspect_unix_with_env(
        &target,
        &home,
        data_dir,
        &path_dirs,
        shell_env.as_deref(),
    ))
}

/// Installs the live macOS/Linux user-level `pamu` symlink atomically.
pub fn install_unix(
    current_exe: &Path,
    data_dir: &Path,
) -> Result<CliPathInspection, CliPathError> {
    let (target, home, path_dirs, shell_env) = live_unix_context(current_exe)?;
    install_unix_with_env(&target, &home, data_dir, &path_dirs, shell_env.as_deref())
}

/// Uninstalls the live macOS/Linux Pamu-owned `pamu` symlink safely.
pub fn uninstall_unix(
    current_exe: &Path,
    data_dir: &Path,
) -> Result<CliPathInspection, CliPathError> {
    let (target, home, path_dirs, shell_env) = live_unix_context(current_exe)?;
    uninstall_unix_with_env(&target, &home, data_dir, &path_dirs, shell_env.as_deref())
}
