//! Pure cross-platform PATH manipulation, ownership marker, Windows conflict scanning,
//! Linux AppImage target resolution, and Unix shell PATH hint helpers for user-level `pamu` CLI setup.

use std::{
    ffi::OsStr,
    fs,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};

use crate::{fs_atomic::write_bytes_atomic, paths::same_physical_path};

/// Registry value name under `HKCU\Software\<ProductName>` recording Pamu's owned Windows PATH dir.
/// Shared with `apps/desktop/src-tauri/windows/hooks.nsi` for full-uninstall cleanup.
pub const WINDOWS_CLI_PATH_OWNER_VALUE: &str = "CliPathDir";

/// Ownership metadata file stored inside Pamu's user data directory on Unix platforms.
pub const UNIX_CLI_PATH_OWNER_FILE: &str = "cli-path-owner.json";

/// Canonical CLI command name registered on the user's `PATH`.
pub const CLI_COMMAND_NAME: &str = "pamu";

/// Windows executable filename for the native PE binary (never a `.cmd` wrapper).
pub const WINDOWS_CLI_BINARY_NAME: &str = "pamu.exe";

/// Windows executable extensions checked in `CreateProcessW` / `PATHEXT` shadowing order.
const WINDOWS_CONFLICT_EXTS: &[&str] = &["exe", "com", "cmd", "bat"];

/// Persisted ownership record tracking a Unix symlink created by Pamu so uninstall never removes
/// an unrelated user file or symlink.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnixCliPathOwnerRecord {
    pub link_path: PathBuf,
    pub target_path: PathBuf,
}

/// Normalizes a single Windows `PATH` directory entry strictly for case/slash comparison.
/// Preserves drive roots (`c:\`) while stripping trailing separators and surrounding quotes.
pub fn normalize_windows_path_entry(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"').trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let replaced = trimmed.replace('/', "\\");
    let stripped = if replaced.len() >= 3
        && replaced.as_bytes()[1] == b':'
        && replaced.chars().skip(2).all(|ch| ch == '\\')
    {
        format!("{}:\\", &replaced[..1])
    } else {
        replaced.trim_end_matches('\\').to_string()
    };
    stripped.to_lowercase()
}

/// Reports whether a semicolon-delimited Windows `PATH` string already contains `dir`.
pub fn contains_windows_path_entry(current_path: &str, dir: &str) -> bool {
    let target = normalize_windows_path_entry(dir);
    if target.is_empty() {
        return false;
    }
    current_path
        .split(';')
        .any(|entry| normalize_windows_path_entry(entry) == target)
}

/// Appends `dir` to a Windows `PATH` string if not already present, preserving all existing entries
/// verbatim and returning `(updated_path, changed)`.
pub fn add_windows_path_entry(current_path: &str, dir: &str) -> (String, bool) {
    let cleaned_dir = dir.trim().trim_matches('"').trim_end_matches(['\\', '/']);
    let cleaned_dir = if cleaned_dir.len() == 2 && cleaned_dir.as_bytes()[1] == b':' {
        format!("{cleaned_dir}\\")
    } else {
        cleaned_dir.to_string()
    };
    if cleaned_dir.is_empty() || contains_windows_path_entry(current_path, &cleaned_dir) {
        return (current_path.to_string(), false);
    }
    if current_path.trim().is_empty() {
        return (cleaned_dir, true);
    }
    let mut updated = current_path.to_string();
    if !updated.ends_with(';') {
        updated.push(';');
    }
    updated.push_str(&cleaned_dir);
    (updated, true)
}

/// Removes all entries matching `dir` from a Windows `PATH` string, preserving unrelated entries
/// verbatim in their original order and returning `(updated_path, changed)`.
pub fn remove_windows_path_entry(current_path: &str, dir: &str) -> (String, bool) {
    let target = normalize_windows_path_entry(dir);
    if target.is_empty() {
        return (current_path.to_string(), false);
    }
    let mut kept = Vec::new();
    let mut removed = false;
    for entry in current_path.split(';') {
        if normalize_windows_path_entry(entry) == target {
            removed = true;
            continue;
        }
        if !entry.is_empty() {
            kept.push(entry);
        }
    }
    if !removed {
        return (current_path.to_string(), false);
    }
    (kept.join(";"), true)
}

/// Expands `%VAR%` placeholders using `lookup` strictly for read-only conflict scanning.
/// Unresolved variables remain literal so malformed entries never panic or drop segments.
pub fn expand_windows_env_vars<F>(input: &str, mut lookup: F) -> String
where
    F: FnMut(&str) -> Option<String>,
{
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after_start = &rest[start + 1..];
        let Some(end) = after_start.find('%') else {
            out.push_str(&rest[start..]);
            return out;
        };
        let var_name = &after_start[..end];
        if !var_name.is_empty()
            && let Some(val) = lookup(var_name)
        {
            out.push_str(&val);
        } else {
            out.push('%');
            out.push_str(var_name);
            out.push('%');
        }
        rest = &after_start[end + 1..];
    }
    out.push_str(rest);
    out
}

/// Splits a semicolon-delimited Windows `PATH` string into expanded search directories.
pub fn split_windows_search_dirs<F>(path_value: &str, mut lookup: F) -> Vec<PathBuf>
where
    F: FnMut(&str) -> Option<String>,
{
    path_value
        .split(';')
        .filter_map(|raw| {
            let trimmed = raw.trim().trim_matches('"').trim();
            if trimmed.is_empty() {
                return None;
            }
            let expanded = expand_windows_env_vars(trimmed, &mut lookup);
            (!expanded.is_empty()).then(|| PathBuf::from(expanded))
        })
        .collect()
}

/// Inspects ordered Windows search directories for the first `pamu.{exe,com,cmd,bat}` match.
/// Returns `Ok(Some(found))` if the first match is Pamu's own native `.exe`, `Err(conflict)` if
/// an external command or `.cmd`/`.bat` wrapper shadows Pamu, or `Ok(None)` if not found on PATH.
pub fn find_windows_path_resolution(
    search_dirs: &[PathBuf],
    expected_exe: &Path,
) -> Result<Option<PathBuf>, PathBuf> {
    for dir in search_dirs {
        for ext in WINDOWS_CONFLICT_EXTS {
            let candidate = dir.join(format!("{CLI_COMMAND_NAME}.{ext}"));
            let Ok(meta) = fs::metadata(&candidate) else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let is_native_exe = ext.eq_ignore_ascii_case("exe");
            if is_native_exe && same_physical_path(&candidate, expected_exe) {
                return Ok(Some(candidate));
            }
            return Err(candidate);
        }
    }
    Ok(None)
}

/// Resolves the stable executable path targeted by Unix user-level symlinks and MCP configs.
/// On Linux AppImage runs (`APPIMAGE` set and non-empty), strictly returns the stable `$APPIMAGE`
/// path rather than the ephemeral `/tmp/.mount_*` `current_exe()`.
pub fn resolve_unix_target_executable(
    current_exe: &Path,
    appimage_env: Option<&OsStr>,
    is_linux: bool,
) -> PathBuf {
    if is_linux
        && let Some(raw_appimage) = appimage_env
        && !raw_appimage.is_empty()
    {
        let candidate = PathBuf::from(raw_appimage);
        if candidate.is_absolute() || candidate.to_string_lossy().starts_with('/') {
            return dunce::simplified(&candidate).to_path_buf();
        }
    }
    dunce::simplified(current_exe).to_path_buf()
}

/// Returns whether `dir` appears in an ordered Unix `PATH` directory list (comparing canonical
/// paths when existing, or cleaned path strings otherwise).
pub fn is_dir_in_unix_path_list(dir: &Path, path_dirs: &[PathBuf]) -> bool {
    path_dirs
        .iter()
        .any(|entry| same_physical_path(entry, dir) || entry == dir)
}

/// Builds a concise shell configuration command snippet for adding `bin_dir` to `PATH` on Unix.
pub fn build_unix_shell_path_hint(
    bin_dir: &Path,
    home_dir: Option<&Path>,
    shell_env: Option<&str>,
) -> String {
    let display_dir = home_dir
        .and_then(|home| bin_dir.strip_prefix(home).ok())
        .map(|rel| format!("$HOME/{}", rel.to_string_lossy().replace('\\', "/")))
        .unwrap_or_else(|| bin_dir.to_string_lossy().into_owned());
    let shell_name = shell_env
        .and_then(|raw| Path::new(raw).file_name())
        .and_then(OsStr::to_str)
        .unwrap_or("");
    if shell_name.eq_ignore_ascii_case("fish") {
        format!("fish_add_path \"{display_dir}\"")
    } else {
        format!("export PATH=\"{display_dir}:$PATH\"")
    }
}

/// Loads the Unix CLI PATH ownership record from `data_dir`, returning `None` when absent or invalid.
pub fn load_unix_owner_record(data_dir: &Path) -> Option<UnixCliPathOwnerRecord> {
    let bytes = fs::read(data_dir.join(UNIX_CLI_PATH_OWNER_FILE)).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Persists the Unix CLI PATH ownership record atomically inside `data_dir`.
pub fn save_unix_owner_record(
    data_dir: &Path,
    record: &UnixCliPathOwnerRecord,
) -> std::io::Result<()> {
    let bytes = serde_json::to_vec_pretty(record).map_err(std::io::Error::other)?;
    write_bytes_atomic(&data_dir.join(UNIX_CLI_PATH_OWNER_FILE), &bytes)
}

/// Removes the Unix CLI PATH ownership record from `data_dir` if present.
pub fn remove_unix_owner_record(data_dir: &Path) -> std::io::Result<()> {
    match fs::remove_file(data_dir.join(UNIX_CLI_PATH_OWNER_FILE)) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}
