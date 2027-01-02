//! Unit tests for cross-platform user-level CLI `PATH` registration, ownership guards,
//! Windows registry value-type preservation, `.cmd` conflict rejection, and Linux `$APPIMAGE` resolution.

use std::{
    ffi::OsStr,
    fs,
    path::{Path, PathBuf},
};

use super::{
    add_windows_path_entry, build_unix_shell_path_hint, contains_windows_path_entry,
    expand_windows_env_vars, find_windows_path_resolution, is_dir_in_unix_path_list,
    normalize_windows_path_entry, remove_windows_path_entry, resolve_unix_target_executable,
    split_windows_search_dirs,
};

#[test]
fn windows_path_edit_preserves_unrelated_entries_and_normalizes_comparisons() {
    assert_eq!(
        normalize_windows_path_entry(r#" "C:/Users/Dev/AppData/Local/Pamu/" "#),
        r"c:\users\dev\appdata\local\pamu"
    );
    assert_eq!(normalize_windows_path_entry(r"C:\"), r"c:\");

    let initial = r"%USERPROFILE%\.cargo\bin;C:\Tools\Git\cmd";
    let (added, changed) = add_windows_path_entry(initial, r"C:\Users\Dev\AppData\Local\Pamu\");
    assert!(changed);
    assert_eq!(
        added,
        r"%USERPROFILE%\.cargo\bin;C:\Tools\Git\cmd;C:\Users\Dev\AppData\Local\Pamu"
    );

    // Case-insensitive and trailing-slash deduplication prevents duplicate entries.
    assert!(contains_windows_path_entry(
        &added,
        r"c:\users\dev\appdata\local\pamu\"
    ));
    let (deduped, changed_again) =
        add_windows_path_entry(&added, r"c:\users\dev\appdata\local\pamu");
    assert!(!changed_again);
    assert_eq!(deduped, added);

    // Removal deletes ONLY Pamu's entry while preserving %VAR% tokens and unrelated entries verbatim.
    let (removed, did_remove) =
        remove_windows_path_entry(&added, r"C:\USERS\DEV\AppData\Local\Pamu\");
    assert!(did_remove);
    assert_eq!(removed, initial);

    let (noop, did_remove_again) =
        remove_windows_path_entry(&removed, r"C:\Users\Dev\AppData\Local\Pamu");
    assert!(!did_remove_again);
    assert_eq!(noop, initial);
}

#[test]
fn windows_conflict_resolution_accepts_native_exe_and_rejects_shadowing_cmd_wrapper() {
    let dir = tempfile::tempdir().unwrap();
    let pamu_dir = dir.path().join("pamu-install");
    let npm_dir = dir.path().join("npm-shims");
    fs::create_dir_all(&pamu_dir).unwrap();
    fs::create_dir_all(&npm_dir).unwrap();

    let pamu_exe = pamu_dir.join("pamu.exe");
    fs::write(&pamu_exe, b"MZ").unwrap();
    let external_cmd = npm_dir.join("pamu.cmd");
    fs::write(&external_cmd, b"@echo off\r\n").unwrap();

    // Native `pamu.exe` found first -> resolves cleanly without conflict.
    let ok = find_windows_path_resolution(&[pamu_dir.clone(), npm_dir.clone()], &pamu_exe);
    assert_eq!(ok, Ok(Some(pamu_exe.clone())));

    // Earlier `.cmd` wrapper shadows native `pamu.exe` -> reported as a conflict!
    let conflict = find_windows_path_resolution(&[npm_dir.clone(), pamu_dir.clone()], &pamu_exe);
    assert_eq!(conflict, Err(external_cmd));

    // Absent from PATH -> `Ok(None)`.
    assert_eq!(find_windows_path_resolution(&[], &pamu_exe), Ok(None));

    // Environment expansion for read-only conflict scanning handles `%VAR%` and preserves unknowns.
    let expanded = expand_windows_env_vars(r"%LOCALAPPDATA%\Pamu;%UNKNOWN_VAR%\bin", |k| {
        (k == "LOCALAPPDATA").then(|| r"C:\Users\Dev\AppData\Local".to_string())
    });
    assert_eq!(
        expanded,
        r"C:\Users\Dev\AppData\Local\Pamu;%UNKNOWN_VAR%\bin"
    );
    let split = split_windows_search_dirs(&expanded, |_| None);
    assert_eq!(
        split,
        vec![
            PathBuf::from(r"C:\Users\Dev\AppData\Local\Pamu"),
            PathBuf::from(r"%UNKNOWN_VAR%\bin")
        ]
    );
}

#[test]
fn unix_target_prefers_appimage_on_linux_and_generates_shell_path_hints() {
    let mount_exe = Path::new("/tmp/.mount_Pamu1234/usr/bin/pamu");
    let stable_appimage = OsStr::new("/home/dev/Apps/Pamu_0.6.0_amd64.AppImage");
    assert_eq!(
        resolve_unix_target_executable(mount_exe, Some(stable_appimage), true),
        PathBuf::from("/home/dev/Apps/Pamu_0.6.0_amd64.AppImage")
    );
    // Empty or relative APPIMAGE falls back safely to current_exe.
    assert_eq!(
        resolve_unix_target_executable(mount_exe, Some(OsStr::new("")), true),
        PathBuf::from(mount_exe)
    );
    assert_eq!(
        resolve_unix_target_executable(mount_exe, Some(OsStr::new("relative.AppImage")), true),
        PathBuf::from(mount_exe)
    );
    // Non-Linux platforms ignore APPIMAGE.
    assert_eq!(
        resolve_unix_target_executable(
            Path::new("/Applications/Pamu.app/Contents/MacOS/pamu"),
            Some(stable_appimage),
            false
        ),
        PathBuf::from("/Applications/Pamu.app/Contents/MacOS/pamu")
    );

    let home = Path::new("/home/dev");
    let local_bin = home.join(".local").join("bin");
    let expected_posix = format!(r#"export PATH="$HOME/{}:$PATH""#, ".local/bin");
    assert_eq!(
        build_unix_shell_path_hint(&local_bin, Some(home), Some("/bin/zsh")),
        expected_posix
    );
    assert_eq!(
        build_unix_shell_path_hint(&local_bin, Some(home), Some("/usr/bin/fish")),
        r#"fish_add_path "$HOME/.local/bin""#
    );
    assert!(is_dir_in_unix_path_list(
        &local_bin,
        &[PathBuf::from("/usr/bin"), local_bin.clone()]
    ));
    assert!(!is_dir_in_unix_path_list(
        &local_bin,
        &[PathBuf::from("/usr/bin")]
    ));
}

#[cfg(windows)]
mod windows_registry_tests {
    use std::{fs, path::PathBuf};

    use windows_sys::Win32::System::Registry::{
        HKEY_CURRENT_USER, REG_EXPAND_SZ, REG_SZ, RegDeleteKeyW,
    };

    use super::super::{
        CliPathInstallKind, WINDOWS_CLI_PATH_OWNER_VALUE, contains_windows_path_entry,
        normalize_windows_path_entry,
        windows::{
            inspect_windows_at, install_windows_at, read_reg_string_with_type,
            uninstall_windows_at, write_reg_string_with_type,
        },
    };

    struct RegScratch {
        _dir: tempfile::TempDir,
        install_dir: PathBuf,
        pamu_exe: PathBuf,
        env_subkey: String,
        owner_subkey: String,
        cleanup_keys: Vec<String>,
    }

    impl RegScratch {
        fn new(label: &str) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let install_dir = dir.path().join("PamuApp");
            fs::create_dir_all(&install_dir).unwrap();
            let pamu_exe = install_dir.join("pamu.exe");
            fs::write(&pamu_exe, b"MZ").unwrap();

            let nonce = format!(
                "{label}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            );
            let root_subkey = format!(r"Software\PamuCliPathTest\{nonce}");
            let env_subkey = format!(r"{root_subkey}\Environment");
            let owner_subkey = format!(r"{root_subkey}\Owner");
            let cleanup_keys = vec![
                env_subkey.clone(),
                owner_subkey.clone(),
                root_subkey,
                r"Software\PamuCliPathTest".to_string(),
            ];
            Self {
                _dir: dir,
                install_dir,
                pamu_exe,
                env_subkey,
                owner_subkey,
                cleanup_keys,
            }
        }
    }

    impl Drop for RegScratch {
        #[expect(
            unsafe_code,
            reason = "test cleanup deletes isolated HKCU scratch subkeys"
        )]
        fn drop(&mut self) {
            for key in &self.cleanup_keys {
                let wide: Vec<u16> = key.encode_utf16().chain(std::iter::once(0)).collect();
                // SAFETY: `wide` is null-terminated UTF-16 targeting an isolated test scratch key.
                unsafe {
                    let _ = RegDeleteKeyW(HKEY_CURRENT_USER, wide.as_ptr());
                }
            }
        }
    }

    #[test]
    fn windows_registry_preserves_reg_sz_and_cleans_only_owned_entry() {
        let scratch = RegScratch::new("regsz");
        let unrelated = r"C:\UnrelatedTool\bin";
        write_reg_string_with_type(
            HKEY_CURRENT_USER,
            &scratch.env_subkey,
            "Path",
            unrelated,
            REG_SZ,
        )
        .unwrap();

        let installed = install_windows_at(
            &scratch.pamu_exe,
            &scratch.env_subkey,
            &scratch.owner_subkey,
            Some(Some(String::new())),
            false,
        )
        .unwrap();
        assert_eq!(installed.state, CliPathInstallKind::InstalledManaged);
        assert!(installed.on_path);
        assert!(installed.portable_mcp_ready);
        assert_eq!(installed.conflict_path, None);
        assert!(!scratch.install_dir.join("pamu.cmd").exists());
        assert!(!scratch.install_dir.join("pamu.bat").exists());

        let (val_after, ty_after) =
            read_reg_string_with_type(HKEY_CURRENT_USER, &scratch.env_subkey, "Path")
                .unwrap()
                .unwrap();
        assert_eq!(ty_after, REG_SZ);
        assert!(val_after.starts_with(unrelated));
        assert!(contains_windows_path_entry(
            &val_after,
            &scratch.install_dir.to_string_lossy()
        ));
        let (owner_val, _) = read_reg_string_with_type(
            HKEY_CURRENT_USER,
            &scratch.owner_subkey,
            WINDOWS_CLI_PATH_OWNER_VALUE,
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            normalize_windows_path_entry(&owner_val),
            normalize_windows_path_entry(&scratch.install_dir.to_string_lossy())
        );

        let uninstalled = uninstall_windows_at(
            &scratch.pamu_exe,
            &scratch.env_subkey,
            &scratch.owner_subkey,
            Some(Some(String::new())),
            false,
        )
        .unwrap();
        assert_eq!(uninstalled.state, CliPathInstallKind::NotInstalled);
        assert!(!uninstalled.portable_mcp_ready);
        let (val_clean, ty_clean) =
            read_reg_string_with_type(HKEY_CURRENT_USER, &scratch.env_subkey, "Path")
                .unwrap()
                .unwrap();
        assert_eq!(ty_clean, REG_SZ);
        assert_eq!(val_clean, unrelated);
        assert_eq!(
            read_reg_string_with_type(
                HKEY_CURRENT_USER,
                &scratch.owner_subkey,
                WINDOWS_CLI_PATH_OWNER_VALUE
            )
            .unwrap(),
            None
        );
    }

    #[test]
    fn windows_registry_preserves_reg_expand_sz_and_detects_shadowing_cmd() {
        let scratch = RegScratch::new("expand");
        let expand_unrelated = r"%USERPROFILE%\.cargo\bin";
        write_reg_string_with_type(
            HKEY_CURRENT_USER,
            &scratch.env_subkey,
            "Path",
            expand_unrelated,
            REG_EXPAND_SZ,
        )
        .unwrap();

        let shadow_dir = scratch._dir.path().join("ShadowSystemBin");
        fs::create_dir_all(&shadow_dir).unwrap();
        let shadow_cmd = shadow_dir.join("pamu.cmd");
        fs::write(&shadow_cmd, b"@echo off\r\n").unwrap();

        let shadowed = install_windows_at(
            &scratch.pamu_exe,
            &scratch.env_subkey,
            &scratch.owner_subkey,
            Some(Some(shadow_dir.to_string_lossy().into_owned())),
            false,
        )
        .unwrap();
        assert_eq!(shadowed.state, CliPathInstallKind::InstalledManaged);
        assert_eq!(
            shadowed.conflict_path.as_deref(),
            Some(shadow_cmd.to_string_lossy().as_ref())
        );
        assert!(!shadowed.portable_mcp_ready);

        let (expand_val, expand_ty) =
            read_reg_string_with_type(HKEY_CURRENT_USER, &scratch.env_subkey, "Path")
                .unwrap()
                .unwrap();
        assert_eq!(expand_ty, REG_EXPAND_SZ);
        assert!(expand_val.contains("%USERPROFILE%"));
    }

    #[test]
    fn windows_registry_uninstall_never_removes_externally_managed_path_entry() {
        let scratch = RegScratch::new("external");
        let manual_path = format!(r"C:\UnrelatedTool\bin;{}", scratch.install_dir.display());
        write_reg_string_with_type(
            HKEY_CURRENT_USER,
            &scratch.env_subkey,
            "Path",
            &manual_path,
            REG_EXPAND_SZ,
        )
        .unwrap();

        let external = inspect_windows_at(
            &scratch.pamu_exe,
            &scratch.env_subkey,
            &scratch.owner_subkey,
            Some(Some(String::new())),
        )
        .unwrap();
        assert_eq!(external.state, CliPathInstallKind::InstalledExternal);
        assert!(external.portable_mcp_ready);

        let after = uninstall_windows_at(
            &scratch.pamu_exe,
            &scratch.env_subkey,
            &scratch.owner_subkey,
            Some(Some(String::new())),
            false,
        )
        .unwrap();
        assert_eq!(after.state, CliPathInstallKind::InstalledExternal);
        let (untouched, _) =
            read_reg_string_with_type(HKEY_CURRENT_USER, &scratch.env_subkey, "Path")
                .unwrap()
                .unwrap();
        assert_eq!(untouched, manual_path);
    }
}

#[cfg(unix)]
mod unix_symlink_tests {
    use std::{fs, os::unix::fs::PermissionsExt, path::PathBuf};

    use super::super::{
        CliPathError, CliPathInstallKind,
        unix::{inspect_unix_with_env, install_unix_with_env, uninstall_unix_with_env},
    };

    fn make_unix_fixture() -> (tempfile::TempDir, PathBuf, PathBuf, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let data_dir = dir.path().join("data");
        let app_dir = dir.path().join("app");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&data_dir).unwrap();
        fs::create_dir_all(&app_dir).unwrap();
        let pamu_bin = app_dir.join("pamu");
        fs::write(&pamu_bin, "#!/bin/sh\n").unwrap();
        fs::set_permissions(&pamu_bin, fs::Permissions::from_mode(0o755)).unwrap();
        (dir, home, data_dir, pamu_bin)
    }

    #[test]
    fn unix_atomic_symlink_installs_reports_path_hint_and_uninstalls_cleanly() {
        let (_dir, home, data_dir, pamu_bin) = make_unix_fixture();
        let local_bin = home.join(".local").join("bin");

        let off_path = install_unix_with_env(
            &pamu_bin,
            &home,
            &data_dir,
            &[PathBuf::from("/usr/bin")],
            Some("/bin/zsh"),
        )
        .unwrap();
        assert_eq!(off_path.state, CliPathInstallKind::InstalledManaged);
        assert!(!off_path.on_path);
        assert!(!off_path.portable_mcp_ready);
        assert!(off_path.shell_path_hint.is_some());
        assert_eq!(fs::read_link(local_bin.join("pamu")).unwrap(), pamu_bin);

        let healthy = inspect_unix_with_env(
            &pamu_bin,
            &home,
            &data_dir,
            &[local_bin.clone(), PathBuf::from("/usr/bin")],
            Some("/bin/zsh"),
        );
        assert_eq!(healthy.state, CliPathInstallKind::InstalledManaged);
        assert!(healthy.on_path);
        assert!(healthy.portable_mcp_ready);
        assert_eq!(healthy.conflict_path, None);
        assert_eq!(healthy.shell_path_hint, None);

        let after_uninstall = uninstall_unix_with_env(
            &pamu_bin,
            &home,
            &data_dir,
            std::slice::from_ref(&local_bin),
            Some("/bin/zsh"),
        )
        .unwrap();
        assert_eq!(after_uninstall.state, CliPathInstallKind::NotInstalled);
        assert!(!local_bin.join("pamu").exists());
    }

    #[test]
    fn unix_detects_shadowing_conflict_and_refuses_unowned_file_overwrite() {
        let (dir, home, data_dir, pamu_bin) = make_unix_fixture();
        let local_bin = home.join(".local").join("bin");
        let _ = install_unix_with_env(
            &pamu_bin,
            &home,
            &data_dir,
            std::slice::from_ref(&local_bin),
            Some("/bin/zsh"),
        )
        .unwrap();

        let external_dir = dir.path().join("external-bin");
        fs::create_dir_all(&external_dir).unwrap();
        let external_pamu = external_dir.join("pamu");
        fs::write(&external_pamu, "#!/bin/sh\n").unwrap();
        fs::set_permissions(&external_pamu, fs::Permissions::from_mode(0o755)).unwrap();

        let shadowed = inspect_unix_with_env(
            &pamu_bin,
            &home,
            &data_dir,
            &[external_dir, local_bin.clone()],
            Some("/bin/zsh"),
        );
        assert_eq!(
            shadowed.conflict_path.as_deref(),
            Some(external_pamu.to_string_lossy().as_ref())
        );
        assert!(!shadowed.portable_mcp_ready);

        let _ = uninstall_unix_with_env(
            &pamu_bin,
            &home,
            &data_dir,
            std::slice::from_ref(&local_bin),
            Some("/bin/zsh"),
        )
        .unwrap();

        // Unowned file occupying ~/.local/bin/pamu must never be overwritten or removed.
        fs::write(local_bin.join("pamu"), "#!/bin/sh\necho external\n").unwrap();
        fs::set_permissions(local_bin.join("pamu"), fs::Permissions::from_mode(0o755)).unwrap();
        let err = install_unix_with_env(
            &pamu_bin,
            &home,
            &data_dir,
            std::slice::from_ref(&local_bin),
            Some("/bin/zsh"),
        )
        .unwrap_err();
        assert!(matches!(err, CliPathError::Conflict(_)));
        let _ = uninstall_unix_with_env(
            &pamu_bin,
            &home,
            &data_dir,
            std::slice::from_ref(&local_bin),
            Some("/bin/zsh"),
        )
        .unwrap();
        assert!(local_bin.join("pamu").exists());
    }
}
