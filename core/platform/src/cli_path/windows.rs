//! Windows user-level `PATH` registration targeting Pamu's native PE install directory directly
//! (zero `.cmd` wrappers), preserving existing `HKCU\Environment\Path` value type (`REG_SZ` vs
//! `REG_EXPAND_SZ`), recording an explicit ownership marker under `HKCU\Software\<ProductName>`,
//! and broadcasting `WM_SETTINGCHANGE`.

use std::{
    env, io,
    path::{Path, PathBuf},
};

use windows_sys::Win32::{
    Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS, LPARAM},
    System::Registry::{
        HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_QUERY_VALUE, KEY_READ, KEY_SET_VALUE,
        REG_EXPAND_SZ, REG_OPTION_NON_VOLATILE, REG_SZ, REG_VALUE_TYPE, RegCloseKey,
        RegCreateKeyExW, RegDeleteKeyW, RegDeleteValueW, RegOpenKeyExW, RegQueryValueExW,
        RegSetValueExW,
    },
    UI::WindowsAndMessaging::{
        HWND_BROADCAST, SMTO_ABORTIFHUNG, SendMessageTimeoutW, WM_SETTINGCHANGE,
    },
};

use super::{
    CliPathError, CliPathInspection, CliPathInstallKind,
    path_edit::{
        WINDOWS_CLI_BINARY_NAME, WINDOWS_CLI_PATH_OWNER_VALUE, add_windows_path_entry,
        contains_windows_path_entry, find_windows_path_resolution, normalize_windows_path_entry,
        remove_windows_path_entry, split_windows_search_dirs,
    },
};

const HKCU_ENVIRONMENT_SUBKEY: &str = "Environment";
const HKLM_ENVIRONMENT_SUBKEY: &str =
    r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment";
const PATH_VALUE_NAME: &str = "Path";

/// Encodes a Rust string slice as a null-terminated UTF-16 vector for Win32 wide APIs.
fn to_wide_null(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Decodes a UTF-16 byte buffer returned by `RegQueryValueExW`, stripping trailing NUL units.
fn decode_utf16_bytes(bytes: &[u8]) -> String {
    let mut units: Vec<u16> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|chunk| u16::from_le_bytes(*chunk))
        .collect();
    while units.last() == Some(&0) {
        units.pop();
    }
    String::from_utf16_lossy(&units)
}

/// RAII wrapper closing an opened Win32 `HKEY` handle on drop.
struct RegKeyGuard(HKEY);

impl Drop for RegKeyGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            close_reg_key(self.0);
        }
    }
}

/// Closes an open Win32 registry key handle.
#[expect(
    unsafe_code,
    reason = "Win32 RegCloseKey releases an HKEY handle opened by RegOpenKeyExW or RegCreateKeyExW"
)]
fn close_reg_key(key: HKEY) {
    // SAFETY: `key` is a valid non-null handle owned exclusively by `RegKeyGuard`.
    unsafe {
        RegCloseKey(key);
    }
}

/// Reads a string value and its exact `REG_VALUE_TYPE` (`REG_SZ` / `REG_EXPAND_SZ`) from registry.
#[expect(
    unsafe_code,
    reason = "Win32 RegOpenKeyExW and RegQueryValueExW read raw registry value type and UTF-16 data"
)]
pub(crate) fn read_reg_string_with_type(
    root: HKEY,
    subkey: &str,
    value_name: &str,
) -> io::Result<Option<(String, REG_VALUE_TYPE)>> {
    let subkey_w = to_wide_null(subkey);
    let mut hkey: HKEY = std::ptr::null_mut();
    // SAFETY: `subkey_w` is null-terminated UTF-16 and `hkey` receives the opened key handle.
    let open_status = unsafe { RegOpenKeyExW(root, subkey_w.as_ptr(), 0, KEY_READ, &mut hkey) };
    if open_status == ERROR_FILE_NOT_FOUND {
        return Ok(None);
    }
    if open_status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(open_status as i32));
    }
    let _guard = RegKeyGuard(hkey);

    let name_w = to_wide_null(value_name);
    let mut value_type: REG_VALUE_TYPE = 0;
    let mut byte_len: u32 = 0;
    // SAFETY: First call queries byte length and value type with a null output buffer.
    let size_status = unsafe {
        RegQueryValueExW(
            hkey,
            name_w.as_ptr(),
            std::ptr::null(),
            &mut value_type,
            std::ptr::null_mut(),
            &mut byte_len,
        )
    };
    if size_status == ERROR_FILE_NOT_FOUND {
        return Ok(None);
    }
    if size_status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(size_status as i32));
    }
    if byte_len == 0 {
        return Ok(Some((String::new(), value_type)));
    }

    let mut buffer = vec![0u8; byte_len as usize];
    // SAFETY: `buffer` is allocated to `byte_len` bytes for the UTF-16 payload.
    let read_status = unsafe {
        RegQueryValueExW(
            hkey,
            name_w.as_ptr(),
            std::ptr::null(),
            &mut value_type,
            buffer.as_mut_ptr(),
            &mut byte_len,
        )
    };
    if read_status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(read_status as i32));
    }
    buffer.truncate(byte_len as usize);
    Ok(Some((decode_utf16_bytes(&buffer), value_type)))
}

/// Writes a UTF-16 string value under `root\subkey` preserving `value_type` (`REG_SZ` / `REG_EXPAND_SZ`).
#[expect(
    unsafe_code,
    reason = "Win32 RegCreateKeyExW and RegSetValueExW write a UTF-16 registry string with exact value type"
)]
pub(crate) fn write_reg_string_with_type(
    root: HKEY,
    subkey: &str,
    value_name: &str,
    value: &str,
    value_type: REG_VALUE_TYPE,
) -> io::Result<()> {
    let subkey_w = to_wide_null(subkey);
    let mut hkey: HKEY = std::ptr::null_mut();
    // SAFETY: `subkey_w` is null-terminated UTF-16 and `hkey` receives the opened/created key handle.
    let create_status = unsafe {
        RegCreateKeyExW(
            root,
            subkey_w.as_ptr(),
            0,
            std::ptr::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_QUERY_VALUE | KEY_SET_VALUE,
            std::ptr::null(),
            &mut hkey,
            std::ptr::null_mut(),
        )
    };
    if create_status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(create_status as i32));
    }
    let _guard = RegKeyGuard(hkey);

    let name_w = to_wide_null(value_name);
    let data_w = to_wide_null(value);
    let byte_len = u32::try_from(data_w.len() * std::mem::size_of::<u16>())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "registry value too large"))?;
    // SAFETY: `data_w` is null-terminated UTF-16 of length `byte_len` bytes.
    let write_status = unsafe {
        RegSetValueExW(
            hkey,
            name_w.as_ptr(),
            0,
            value_type,
            data_w.as_ptr().cast(),
            byte_len,
        )
    };
    if write_status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(write_status as i32));
    }
    Ok(())
}

/// Deletes `value_name` from `root\subkey`, ignoring missing keys or values, and removes the empty key if requested.
#[expect(
    unsafe_code,
    reason = "Win32 RegOpenKeyExW, RegDeleteValueW, and RegDeleteKeyW remove Pamu ownership registry markers"
)]
pub(crate) fn delete_reg_value_and_prune_empty(
    root: HKEY,
    subkey: &str,
    value_name: &str,
    prune_empty_key: bool,
) -> io::Result<()> {
    let subkey_w = to_wide_null(subkey);
    let mut hkey: HKEY = std::ptr::null_mut();
    // SAFETY: `subkey_w` is null-terminated UTF-16 and `hkey` receives the opened key handle.
    let open_status = unsafe {
        RegOpenKeyExW(
            root,
            subkey_w.as_ptr(),
            0,
            KEY_SET_VALUE | KEY_QUERY_VALUE,
            &mut hkey,
        )
    };
    if open_status == ERROR_FILE_NOT_FOUND {
        return Ok(());
    }
    if open_status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(open_status as i32));
    }
    let guard = RegKeyGuard(hkey);
    let name_w = to_wide_null(value_name);
    // SAFETY: `name_w` is null-terminated UTF-16 for an open writable key.
    let delete_status = unsafe { RegDeleteValueW(hkey, name_w.as_ptr()) };
    drop(guard);
    if delete_status != ERROR_SUCCESS && delete_status != ERROR_FILE_NOT_FOUND {
        return Err(io::Error::from_raw_os_error(delete_status as i32));
    }
    if prune_empty_key {
        // SAFETY: `RegDeleteKeyW` only removes a leaf key without subkeys; we ignore non-empty errors.
        let _ = unsafe { RegDeleteKeyW(root, subkey_w.as_ptr()) };
    }
    Ok(())
}

/// Broadcasts `WM_SETTINGCHANGE` (`"Environment"`) to notify Explorer and newly launched shells.
#[expect(
    unsafe_code,
    reason = "Win32 SendMessageTimeoutW broadcasts WM_SETTINGCHANGE with a UTF-16 Environment pointer"
)]
pub(crate) fn broadcast_environment_change() {
    let env_w = to_wide_null("Environment");
    let mut result: usize = 0;
    // SAFETY: `env_w` is null-terminated UTF-16 valid for the synchronous broadcast timeout.
    unsafe {
        let _ = SendMessageTimeoutW(
            HWND_BROADCAST,
            WM_SETTINGCHANGE,
            0,
            env_w.as_ptr() as LPARAM,
            SMTO_ABORTIFHUNG,
            5_000,
            &mut result,
        );
    }
}

/// Builds the Windows registry subkey `Software\<product_name>` storing Pamu's PATH ownership marker.
fn owner_subkey(product_name: &str) -> String {
    format!(r"Software\{product_name}")
}

/// Verifies `exe_path` is a native `pamu.exe` PE binary and returns its simplified install directory.
fn resolve_windows_install_dir(exe_path: &Path) -> Result<(PathBuf, PathBuf), CliPathError> {
    let simplified_exe = dunce::simplified(exe_path).to_path_buf();
    let is_pamu_exe = simplified_exe
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case(WINDOWS_CLI_BINARY_NAME));
    if !is_pamu_exe {
        return Err(CliPathError::UnsupportedExecutable(
            simplified_exe.to_string_lossy().into_owned(),
        ));
    }
    let install_dir = simplified_exe
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .map(|dir| dunce::simplified(dir).to_path_buf())
        .ok_or_else(|| {
            CliPathError::UnsupportedExecutable(simplified_exe.to_string_lossy().into_owned())
        })?;
    Ok((simplified_exe, install_dir))
}

/// Collects effective Windows PATH directories in OS search order (HKLM system PATH, then HKCU user PATH).
fn collect_effective_windows_search_dirs(
    system_path: Option<&str>,
    user_path: Option<&str>,
) -> Vec<PathBuf> {
    let lookup = |var: &str| env::var(var).ok();
    let mut dirs = Vec::new();
    if let Some(sys) = system_path {
        dirs.extend(split_windows_search_dirs(sys, lookup));
    }
    if let Some(usr) = user_path {
        dirs.extend(split_windows_search_dirs(usr, lookup));
    }
    if dirs.is_empty()
        && let Some(proc_path) = env::var_os("PATH")
    {
        dirs.extend(env::split_paths(&proc_path));
    }
    dirs
}

/// Inspects Windows user-level `PATH` registration and external shadowing conflicts using custom registry subkeys.
pub(crate) fn inspect_windows_at(
    exe_path: &Path,
    env_subkey: &str,
    owner_key: &str,
    system_path_override: Option<Option<String>>,
) -> Result<CliPathInspection, CliPathError> {
    let (target_exe, install_dir) = resolve_windows_install_dir(exe_path)?;
    let install_dir_str = install_dir.to_string_lossy().into_owned();
    let user_path = read_reg_string_with_type(HKEY_CURRENT_USER, env_subkey, PATH_VALUE_NAME)
        .map_err(|err| CliPathError::Io(err.to_string()))?
        .map(|(val, _)| val);
    let owned_marker =
        read_reg_string_with_type(HKEY_CURRENT_USER, owner_key, WINDOWS_CLI_PATH_OWNER_VALUE)
            .map_err(|err| CliPathError::Io(err.to_string()))?
            .map(|(val, _)| val);
    let system_path = match system_path_override {
        Some(explicit) => explicit,
        None => {
            read_reg_string_with_type(HKEY_LOCAL_MACHINE, HKLM_ENVIRONMENT_SUBKEY, PATH_VALUE_NAME)
                .ok()
                .flatten()
                .map(|(val, _)| val)
        }
    };

    let in_user_path = user_path
        .as_deref()
        .is_some_and(|raw| contains_windows_path_entry(raw, &install_dir_str));
    let marker_matches = owned_marker.as_deref().is_some_and(|owned| {
        normalize_windows_path_entry(owned) == normalize_windows_path_entry(&install_dir_str)
    });

    let search_dirs =
        collect_effective_windows_search_dirs(system_path.as_deref(), user_path.as_deref());
    let (resolves_to_pamu, conflict_path) =
        match find_windows_path_resolution(&search_dirs, &target_exe) {
            Ok(Some(_)) => (true, None),
            Ok(None) => (false, None),
            Err(conflict) => (false, Some(conflict.to_string_lossy().into_owned())),
        };

    let state = if in_user_path && marker_matches {
        CliPathInstallKind::InstalledManaged
    } else if in_user_path || resolves_to_pamu {
        CliPathInstallKind::InstalledExternal
    } else {
        CliPathInstallKind::NotInstalled
    };
    let on_path = in_user_path || resolves_to_pamu;
    let portable_mcp_ready = resolves_to_pamu && conflict_path.is_none();

    Ok(CliPathInspection {
        state,
        entry_path: install_dir_str,
        target_executable: target_exe.to_string_lossy().into_owned(),
        on_path,
        conflict_path,
        portable_mcp_ready,
        shell_path_hint: None,
    })
}

/// Installs Pamu's native PE binary directory directly into `HKCU\Environment\Path` (preserving
/// `REG_SZ`/`REG_EXPAND_SZ` and unrelated entries), records ownership under `owner_key`, and broadcasts.
pub(crate) fn install_windows_at(
    exe_path: &Path,
    env_subkey: &str,
    owner_key: &str,
    system_path_override: Option<Option<String>>,
    broadcast: bool,
) -> Result<CliPathInspection, CliPathError> {
    let (_target_exe, install_dir) = resolve_windows_install_dir(exe_path)?;
    let install_dir_str = install_dir.to_string_lossy().into_owned();
    let existing = read_reg_string_with_type(HKEY_CURRENT_USER, env_subkey, PATH_VALUE_NAME)
        .map_err(|err| CliPathError::Io(err.to_string()))?;
    let (raw_path, value_type) = existing.unwrap_or_else(|| (String::new(), REG_EXPAND_SZ));
    let preserved_type = if value_type == REG_SZ || value_type == REG_EXPAND_SZ {
        value_type
    } else {
        REG_EXPAND_SZ
    };

    // If Pamu previously registered an older install dir, replace only that Pamu-owned entry.
    let previous_owned =
        read_reg_string_with_type(HKEY_CURRENT_USER, owner_key, WINDOWS_CLI_PATH_OWNER_VALUE)
            .map_err(|err| CliPathError::Io(err.to_string()))?
            .map(|(val, _)| val);
    let mut working = raw_path;
    let mut changed = false;
    if let Some(prev) = previous_owned.as_deref()
        && normalize_windows_path_entry(prev) != normalize_windows_path_entry(&install_dir_str)
    {
        let (stripped, removed) = remove_windows_path_entry(&working, prev);
        working = stripped;
        changed |= removed;
    }

    let (updated, added) = add_windows_path_entry(&working, &install_dir_str);
    changed |= added;
    if changed {
        write_reg_string_with_type(
            HKEY_CURRENT_USER,
            env_subkey,
            PATH_VALUE_NAME,
            &updated,
            preserved_type,
        )
        .map_err(|err| CliPathError::Io(err.to_string()))?;
    }
    // Record ownership strictly when Pamu added the entry; if a stale marker pointed elsewhere and
    // the current directory was already user-managed, clear the stale marker without claiming it.
    let previous_matches_current = previous_owned.as_deref().is_some_and(|prev| {
        normalize_windows_path_entry(prev) == normalize_windows_path_entry(&install_dir_str)
    });
    if added || previous_matches_current {
        write_reg_string_with_type(
            HKEY_CURRENT_USER,
            owner_key,
            WINDOWS_CLI_PATH_OWNER_VALUE,
            &install_dir_str,
            REG_SZ,
        )
        .map_err(|err| CliPathError::Io(err.to_string()))?;
    } else if previous_owned.is_some() {
        delete_reg_value_and_prune_empty(
            HKEY_CURRENT_USER,
            owner_key,
            WINDOWS_CLI_PATH_OWNER_VALUE,
            true,
        )
        .map_err(|err| CliPathError::Io(err.to_string()))?;
    }
    if changed && broadcast {
        broadcast_environment_change();
    }
    inspect_windows_at(exe_path, env_subkey, owner_key, system_path_override)
}

/// Removes ONLY Pamu's own recorded directory from `HKCU\Environment\Path` (preserving registry type
/// and all unrelated entries), deletes the ownership marker, and broadcasts `WM_SETTINGCHANGE`.
pub(crate) fn uninstall_windows_at(
    exe_path: &Path,
    env_subkey: &str,
    owner_key: &str,
    system_path_override: Option<Option<String>>,
    broadcast: bool,
) -> Result<CliPathInspection, CliPathError> {
    let owned_marker =
        read_reg_string_with_type(HKEY_CURRENT_USER, owner_key, WINDOWS_CLI_PATH_OWNER_VALUE)
            .map_err(|err| CliPathError::Io(err.to_string()))?
            .map(|(val, _)| val);
    let Some(owned_dir) = owned_marker.filter(|dir| !dir.trim().is_empty()) else {
        return inspect_windows_at(exe_path, env_subkey, owner_key, system_path_override);
    };

    let existing = read_reg_string_with_type(HKEY_CURRENT_USER, env_subkey, PATH_VALUE_NAME)
        .map_err(|err| CliPathError::Io(err.to_string()))?;
    let mut changed = false;
    if let Some((raw_path, value_type)) = existing {
        let preserved_type = if value_type == REG_SZ || value_type == REG_EXPAND_SZ {
            value_type
        } else {
            REG_EXPAND_SZ
        };
        let (updated, removed) = remove_windows_path_entry(&raw_path, &owned_dir);
        if removed {
            write_reg_string_with_type(
                HKEY_CURRENT_USER,
                env_subkey,
                PATH_VALUE_NAME,
                &updated,
                preserved_type,
            )
            .map_err(|err| CliPathError::Io(err.to_string()))?;
            changed = true;
        }
    }
    delete_reg_value_and_prune_empty(
        HKEY_CURRENT_USER,
        owner_key,
        WINDOWS_CLI_PATH_OWNER_VALUE,
        true,
    )
    .map_err(|err| CliPathError::Io(err.to_string()))?;
    if changed && broadcast {
        broadcast_environment_change();
    }
    inspect_windows_at(exe_path, env_subkey, owner_key, system_path_override)
}

/// Inspects live Windows user `PATH` status for `exe_path` and `product_name`.
pub fn inspect_windows(
    exe_path: &Path,
    product_name: &str,
) -> Result<CliPathInspection, CliPathError> {
    inspect_windows_at(
        exe_path,
        HKCU_ENVIRONMENT_SUBKEY,
        &owner_subkey(product_name),
        None,
    )
}

/// Installs `exe_path`'s directory into live Windows `HKCU\Environment\Path` and broadcasts `WM_SETTINGCHANGE`.
pub fn install_windows(
    exe_path: &Path,
    product_name: &str,
) -> Result<CliPathInspection, CliPathError> {
    install_windows_at(
        exe_path,
        HKCU_ENVIRONMENT_SUBKEY,
        &owner_subkey(product_name),
        None,
        true,
    )
}

/// Uninstalls Pamu's owned entry from live Windows `HKCU\Environment\Path` and broadcasts `WM_SETTINGCHANGE`.
pub fn uninstall_windows(
    exe_path: &Path,
    product_name: &str,
) -> Result<CliPathInspection, CliPathError> {
    uninstall_windows_at(
        exe_path,
        HKCU_ENVIRONMENT_SUBKEY,
        &owner_subkey(product_name),
        None,
        true,
    )
}
