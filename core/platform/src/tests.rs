//! Unit tests for platform process supervision, outbound HTTP proxy validation, atomic filesystem
//! retries, directory resolution, and symlink-safe future-path canonicalization.

#![cfg(feature = "runtime-primitives")]

mod process {
    use std::path::{Path, PathBuf};

    use crate::process::*;

    /// Verifies typed CLI resolution failures carry structured platform kinds matching their messages.
    #[test]
    fn resolve_failures_carry_structured_probe_error_kinds() {
        let missing = resolve_executable(
            "claude",
            Some(Path::new(r"Z:\definitely-missing\claude.exe")),
            |_| None,
        )
        .unwrap_err();
        assert_eq!(missing.kind, ProcessProbeErrorKind::ExecutableNotFound);
        assert!(missing.message.contains("Executable not found for claude"));

        let not_on_path = resolve_executable("pamu-no-such-cli-xyz", None, |_| None).unwrap_err();
        assert_eq!(not_on_path.kind, ProcessProbeErrorKind::NotOnPath);
        assert!(
            not_on_path
                .message
                .contains("Could not find pamu-no-such-cli-xyz on PATH")
        );

        #[cfg(windows)]
        {
            let temp = tempfile::tempdir().unwrap();
            let expected = temp.path().join("demo-editor.cmd");
            std::fs::write(&expected, "@echo off\r\n").unwrap();
            let fallback_dir = temp.path().to_path_buf();
            let resolved = resolve_executable_with_fallbacks(
                "demo-editor.cmd",
                None,
                std::slice::from_ref(&fallback_dir),
                |candidate| {
                    dunce::canonicalize(candidate)
                        .ok()
                        .zip(dunce::canonicalize(&expected).ok())
                        .is_some_and(|(a, b)| a == b)
                        .then(|| candidate.to_path_buf())
                },
            )
            .unwrap();
            assert_eq!(resolved, expected);
        }
    }

    /// Verifies spawn launch failures classify as `LaunchFailed` with the readable message.
    #[tokio::test]
    async fn launch_failures_carry_launch_failed_kind() {
        let error = read_version(
            command(Path::new(r"Z:\definitely-missing-tool.exe")),
            "Tool",
        )
        .await
        .unwrap_err();
        assert_eq!(error.kind, ProcessProbeErrorKind::LaunchFailed);
        assert!(error.message.contains("Failed to launch"));
    }

    /// Verifies pasted paths strip surrounding whitespace and one matching quote pair.
    #[test]
    fn sanitizes_quoted_and_blank_paths() {
        assert_eq!(sanitize_configured_path(None), None);
        assert_eq!(sanitize_configured_path(Some(Path::new("   "))), None);
        assert_eq!(
            sanitize_configured_path(Some(Path::new(r#"  "C:\Tools\agy.exe"  "#))),
            Some(PathBuf::from(r#"C:\Tools\agy.exe"#))
        );
        assert_eq!(
            sanitize_configured_path(Some(Path::new("'/usr/local/bin/claude'"))),
            Some(PathBuf::from("/usr/local/bin/claude"))
        );
        assert_eq!(strip_outer_quotes("\"mismatched'"), "\"mismatched'");
        assert_eq!(WINDOWS_CREATE_NO_WINDOW, 0x0800_0000);
    }

    /// Verifies `find_executable_in_path` resolves existing direct file paths and rejects missing ones.
    #[test]
    fn finds_existing_direct_executable_and_rejects_missing_paths() {
        let dir = tempfile::tempdir().unwrap();
        let bin_name = if cfg!(windows) {
            "pamu-test-bin.cmd"
        } else {
            "pamu-test-bin"
        };
        let fake_bin = dir.path().join(bin_name);
        std::fs::write(
            &fake_bin,
            if cfg!(windows) {
                b"@echo off\r\n".as_slice()
            } else {
                b"#!/bin/sh\n".as_slice()
            },
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&fake_bin).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&fake_bin, perms).unwrap();
        }

        assert_eq!(find_executable_in_path(&fake_bin), Some(fake_bin.clone()));
        assert_eq!(find_executable_in_path(dir.path()), None);
        assert_eq!(
            find_executable_in_path("pamu-definitely-nonexistent-binary-xyz-999"),
            None
        );
    }

    /// Verifies Windows `.cmd`/`.bat` shim parsing handles `%dp0%\...`, `%~dp0...`, and static `.exe` paths.
    #[test]
    fn parses_npm_cmd_shim_target() {
        let dir = Path::new("/npm");
        let shim = dir.join("agy.cmd");
        let text =
            "@ECHO off\r\n\"%dp0%\\node.exe\"  \"%dp0%\\node_modules\\agy\\bin\\agy.js\" %*\r\n";
        assert_eq!(
            parse_cmd_shim_target(text, &shim),
            Some(dir.join(r"node_modules\agy\bin\agy.js"))
        );
        let direct_bat = "@ECHO off\r\n\"%~dp0agy.exe\" %*\r\n";
        assert_eq!(
            parse_cmd_shim_target(direct_bat, &shim),
            Some(dir.join("agy.exe"))
        );
        let parent_exe = "@ECHO off\r\n\"%~dp0\\..\\MyEditor.exe\" %*\r\n";
        assert_eq!(
            parse_cmd_shim_target(parent_exe, &shim),
            Some(dir.join(r"..\MyEditor.exe"))
        );
    }

    /// Verifies `cmd_shim_native_exe_entry` selects only native `.exe` targets, ignoring
    /// trailing `.js` scripts, config files, and Node-only wrappers.
    #[cfg(windows)]
    #[test]
    fn cmd_shim_native_exe_entry_filters_out_scripts_and_config_args() {
        let dir = tempfile::tempdir().unwrap();
        let exe_path = dir.path().join("MyEditor.exe");
        let js_path = dir.path().join("cli.js");
        let cfg_path = dir.path().join("config.json");
        std::fs::write(&exe_path, b"MZ").unwrap();
        std::fs::write(&js_path, b"console.log(1);").unwrap();
        std::fs::write(&cfg_path, b"{}").unwrap();

        let editor_shim = dir.path().join("editor.cmd");
        std::fs::write(
            &editor_shim,
            "@echo off\r\n\"%~dp0\\MyEditor.exe\" \"%~dp0\\cli.js\" %*\r\n",
        )
        .unwrap();
        assert_eq!(
            cmd_shim_native_exe_entry(&editor_shim),
            Some(std::path::absolute(&exe_path).unwrap())
        );

        let cfg_shim = dir.path().join("editor-cfg.cmd");
        std::fs::write(
            &cfg_shim,
            "@echo off\r\n\"%~dp0\\MyEditor.exe\" \"--config\" \"%~dp0\\config.json\" %*\r\n",
        )
        .unwrap();
        assert_eq!(
            cmd_shim_native_exe_entry(&cfg_shim),
            Some(std::path::absolute(&exe_path).unwrap())
        );
        // `cmd_shim_entry` also skips non-runnable trailing data files like `config.json`.
        assert_eq!(
            cmd_shim_entry(&cfg_shim),
            Some(std::path::absolute(&exe_path).unwrap())
        );

        let node_only_shim = dir.path().join("node-tool.cmd");
        std::fs::write(
            &node_only_shim,
            "@echo off\r\n\"%~dp0\\node.exe\" \"%~dp0\\cli.js\" %*\r\n",
        )
        .unwrap();
        assert_eq!(cmd_shim_native_exe_entry(&node_only_shim), None);
    }

    /// Verifies the unified `KnownCli` table covers all five built-in providers, passes custom
    /// instance `PATH` ahead of fallbacks, skips `WindowsApps`, and falls back gracefully when
    /// a Windows `.cmd` shim cannot be statically unpacked.
    #[test]
    fn known_cli_discovery_table_passes_instance_path_and_falls_back_for_cmd_shims() {
        let local_app = if cfg!(windows) {
            PathBuf::from(r"C:\Users\dev\AppData\Local")
        } else {
            PathBuf::from("/home/dev/.local/share")
        };
        let app_data = if cfg!(windows) {
            PathBuf::from(r"C:\Users\dev\AppData\Roaming")
        } else {
            PathBuf::from("/home/dev/.config")
        };
        let home = if cfg!(windows) {
            PathBuf::from(r"C:\Users\dev")
        } else {
            PathBuf::from("/home/dev")
        };

        let agy_win = extra_search_dirs_for(
            Some(KnownCli::Antigravity),
            Some(&local_app),
            Some(&app_data),
            Some(&home),
            true,
            false,
        );
        assert!(agy_win.contains(&local_app.join("agy").join("bin")));
        assert!(agy_win.contains(&local_app.join("Programs").join("Antigravity").join("bin")));
        assert!(agy_win.contains(&home.join(".antigravity").join("antigravity").join("bin")));
        assert!(agy_win.contains(&app_data.join("npm")));
        assert_eq!(
            KnownCli::Antigravity.binary_names(),
            &["agy", "antigravity"]
        );

        let codex_win = extra_search_dirs_for(
            Some(KnownCli::Codex),
            Some(&local_app),
            Some(&app_data),
            Some(&home),
            true,
            false,
        );
        assert!(
            codex_win.contains(
                &local_app
                    .join("Programs")
                    .join("OpenAI")
                    .join("Codex")
                    .join("bin")
            )
        );

        let claude_mac =
            extra_search_dirs_for(Some(KnownCli::Claude), None, None, Some(&home), false, true);
        assert!(claude_mac.contains(&home.join(".claude").join("local")));
        assert!(claude_mac.contains(&home.join(".local").join("bin")));

        // Instance PATH wins over fallback directories, and non-unpackable `.cmd` shims fall back gracefully.
        let dir = tempfile::tempdir().unwrap();
        let instance_bin = dir.path().join("instance-bin");
        let fallback_bin = dir.path().join("fallback-bin");
        std::fs::create_dir_all(&instance_bin).unwrap();
        std::fs::create_dir_all(&fallback_bin).unwrap();

        #[cfg(windows)]
        {
            let instance_cmd = instance_bin.join("codex.cmd");
            let fallback_exe = fallback_bin.join("codex.exe");
            // Dynamic batch shim with no statically extractable .exe/.js target.
            std::fs::write(&instance_cmd, "@echo off\r\ncall %DYNAMIC_RUNNER% %*\r\n").unwrap();
            std::fs::write(&fallback_exe, b"MZ").unwrap();

            assert_eq!(cmd_shim_entry(&instance_cmd), None);
            assert_eq!(
                resolve_known_cli_entry(KnownCli::Codex, &instance_cmd),
                Some(std::path::absolute(&instance_cmd).unwrap())
            );
            let resolved = resolve_known_cli_in(
                KnownCli::Codex,
                None,
                Some(instance_bin.as_os_str()),
                std::slice::from_ref(&fallback_bin),
            )
            .unwrap();
            assert_eq!(resolved, std::path::absolute(&instance_cmd).unwrap());
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let instance_codex = instance_bin.join("codex");
            let fallback_codex = fallback_bin.join("codex");
            for path in [&instance_codex, &fallback_codex] {
                std::fs::write(path, "#!/bin/sh\necho 1.0.0\n").unwrap();
                let mut perms = std::fs::metadata(path).unwrap().permissions();
                perms.set_mode(0o755);
                std::fs::set_permissions(path, perms).unwrap();
            }
            let resolved = resolve_known_cli_in(
                KnownCli::Codex,
                None,
                Some(instance_bin.as_os_str()),
                std::slice::from_ref(&fallback_bin),
            )
            .unwrap();
            assert_eq!(resolved, std::path::absolute(&instance_codex).unwrap());
        }
    }

    /// Verifies `cli_probe_command_with_path` sets `MISE_OFFLINE=1` for probes.
    #[test]
    fn cli_probe_command_with_path_injects_mise_offline() {
        let cmd = cli_probe_command_with_path(Path::new("dummy-cli.exe"), None).unwrap();
        let has_mise_offline = cmd
            .as_std()
            .get_envs()
            .any(|(k, v)| k == "MISE_OFFLINE" && v == Some(std::ffi::OsStr::new("1")));
        assert!(has_mise_offline, "probe command must set MISE_OFFLINE=1");
    }

    /// Verifies `std_command` applies process-wide custom outbound proxy env variables.
    #[test]
    fn std_command_propagates_active_outbound_proxy_env() {
        use crate::http::{OutboundProxyConfig, OutboundProxyMode, configure_outbound_proxy};

        configure_outbound_proxy(OutboundProxyConfig {
            mode: OutboundProxyMode::Custom,
            custom_url: Some("http://127.0.0.1:7890".into()),
            no_proxy: Some("localhost".into()),
        })
        .expect("valid custom proxy should configure");
        let cmd = std_command(Path::new("echo"));
        let envs: Vec<(String, Option<String>)> = cmd
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|val| val.to_string_lossy().into_owned()),
                )
            })
            .collect();
        assert!(envs.contains(&(
            "HTTP_PROXY".to_string(),
            Some("http://127.0.0.1:7890".to_string())
        )));
        assert!(envs.contains(&(
            "HTTPS_PROXY".to_string(),
            Some("http://127.0.0.1:7890".to_string())
        )));
        assert!(envs.contains(&(
            "NO_PROXY".to_string(),
            Some("localhost,127.0.0.1,::1".to_string())
        )));
        configure_outbound_proxy(OutboundProxyConfig::default())
            .expect("default proxy should restore");
    }

    /// Verifies WindowsApps execution-alias path detection and semver tuple helpers.
    #[test]
    fn detects_windows_apps_and_parses_semver_tuples() {
        assert!(is_windows_apps_dir(Path::new(
            r"C:\Users\dev\AppData\Local\Microsoft\WindowsApps"
        )));
        assert!(is_windows_apps_dir(Path::new(
            "/c/Users/dev/AppData/Local/microsoft/windowsapps"
        )));
        assert!(!is_windows_apps_dir(Path::new(
            r"C:\Users\dev\AppData\Local\Programs\nodejs"
        )));

        assert_eq!(parse_semver_tuple("v18.14.0"), Some((18, 14, 0)));
        assert_eq!(parse_semver_tuple("2.2.5-beta.1"), Some((2, 2, 5)));
        assert_eq!(
            parse_semver_tuple("claude 1.0.32 (Claude Code)"),
            Some((1, 0, 32))
        );
        assert_eq!(parse_semver_tuple("unknown"), None);
        assert!(!is_semver_at_least("v18.13.9", 18, 14, 0));
        assert!(is_semver_at_least("v18.14.0", 18, 14, 0));
        assert!(is_semver_at_least("v20.0.0", 18, 14, 0));
    }

    /// Verifies `read_version_within` classifies timeouts cleanly and terminates the child tree.
    #[tokio::test]
    async fn read_version_within_reaps_timed_out_probe_process() {
        let _registry_lock = super::process_tree::global_registry_test_lock()
            .lock()
            .await;
        let cmd = if cfg!(windows) {
            let mut c = command(Path::new("cmd.exe"));
            c.args(["/C", "ping -n 10 127.0.0.1 >nul & rem"]);
            c
        } else {
            let mut c = command(Path::new("sh"));
            c.args(["-c", "sleep 10"]);
            c
        };
        let err = read_version_within(cmd, "SlowTool", std::time::Duration::from_millis(80))
            .await
            .unwrap_err();
        assert!(
            err.message.contains("timed out"),
            "unexpected err: {}",
            err.message
        );
    }

    /// Verifies `read_version_combined_within` bounds >64 KiB stdout+stderr and terminates timed-out trees.
    #[tokio::test]
    async fn read_version_combined_within_bounds_output_and_reaps_tree() {
        let _registry_lock = super::process_tree::global_registry_test_lock()
            .lock()
            .await;
        let Ok(node) = resolve_executable("node", None, native_entry) else {
            return;
        };

        let mut loud = command(&node);
        loud.args([
            "-e",
            "process.stdout.write('v1.2.3\\n'+'a'.repeat(96*1024));process.stderr.write('b'.repeat(96*1024));",
            "--",
        ]);
        let combined =
            read_version_combined_within(loud, "LoudTool", std::time::Duration::from_secs(3))
                .await
                .unwrap();
        assert!(
            combined.starts_with("v1.2.3"),
            "got: {:?}",
            &combined[..combined.len().min(64)]
        );
        assert!(combined.len() <= 132 * 1024);

        let dir = tempfile::tempdir().unwrap();
        let grand_pid_path = dir.path().join("grand.pid");
        let script_path = dir.path().join("hang.cjs");
        std::fs::write(
            &script_path,
            r#"const fs = require("node:fs");
const { spawn } = require("node:child_process");
const grand = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 10000);"], { stdio: "ignore" });
fs.writeFileSync(process.env.PAMU_TEST_GRAND_PID, String(grand.pid));
setTimeout(() => process.exit(0), 10000);
"#,
        )
        .unwrap();
        let mut hang = command(&node);
        hang.arg(&script_path)
            .env("PAMU_TEST_GRAND_PID", &grand_pid_path);
        let err =
            read_version_combined_within(hang, "SlowTool", std::time::Duration::from_millis(250))
                .await
                .unwrap_err();
        assert!(
            err.message.contains("timed out"),
            "unexpected: {}",
            err.message
        );
        if let Ok(raw) = std::fs::read_to_string(&grand_pid_path)
            && let Ok(grand_pid) = raw.trim().parse::<u32>()
        {
            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
            while is_process_alive(grand_pid) && tokio::time::Instant::now() < deadline {
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            assert!(!is_process_alive(grand_pid));
        }
    }
}

mod process_tree {
    use std::{
        process::Stdio,
        sync::{Arc, OnceLock, atomic::AtomicBool},
        time::Duration,
    };

    use tokio::io::{AsyncBufReadExt, BufReader};

    use crate::process;
    use crate::process_tree::*;

    // Serializes tests that interact with the process-wide managed-process registry so bulk
    // reclamation never terminates another concurrent test's live child process.
    pub(super) fn global_registry_test_lock() -> &'static tokio::sync::Mutex<()> {
        static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
    }

    // Verifies the process registry accepts up to MAX_MANAGED_PROCESSES, rejects overflow, and reclaims pruned slots.
    #[test]
    fn registry_enforces_upper_bound_and_prunes_reaped_entries() {
        let mut registry = ProcessRegistry::default();
        let mut owners = Vec::with_capacity(MAX_MANAGED_PROCESSES);

        for _ in 0..MAX_MANAGED_PROCESSES {
            let owner = Arc::new(ProcessOwner {
                reaped: AtomicBool::new(false),
                platform: PlatformOwner::default(),
            });
            let id = registry.register(Arc::clone(&owner)).unwrap();
            owners.push((id, owner));
        }

        let overflow_owner = Arc::new(ProcessOwner {
            reaped: AtomicBool::new(false),
            platform: PlatformOwner::default(),
        });
        assert!(registry.register(Arc::clone(&overflow_owner)).is_err());

        owners[0].1.mark_reaped();
        assert!(registry.register(overflow_owner).is_ok());
        assert_eq!(registry.entries.len(), MAX_MANAGED_PROCESSES);
    }

    // Verifies reclaiming managed processes kills both the direct child and its grandchild while leaving external processes untouched.
    #[tokio::test]
    async fn reclaims_managed_child_and_grandchild_without_touching_external_process() {
        let _registry_lock = global_registry_test_lock().lock().await;
        let Ok(node) = process::resolve_executable("node", None, process::native_entry) else {
            return;
        };

        let mut external_cmd = process::command(&node);
        external_cmd
            .args(["-e", "setInterval(() => {}, 10000);"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut external_child = external_cmd.spawn().unwrap();
        let external_pid = external_child.id().unwrap();

        let script = r#"
const { spawn } = require("node:child_process");
const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000);"], { stdio: "ignore" });
console.log(String(grand.pid));
setInterval(() => {}, 10000);
"#;
        let mut managed_cmd = process::command(&node);
        managed_cmd
            .args(["-e", script])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut managed = ManagedChild::spawn(managed_cmd).unwrap();
        let managed_pid = managed.id().unwrap();
        let stdout = managed.take_stdout().unwrap();
        let mut lines = BufReader::new(stdout).lines();
        let grandchild_pid: u32 = tokio::time::timeout(Duration::from_secs(5), lines.next_line())
            .await
            .expect("timed out waiting for grandchild pid")
            .expect("failed reading grandchild pid from child stdout")
            .expect("child closed stdout before printing grandchild pid")
            .trim()
            .parse()
            .unwrap();

        assert!(is_process_alive(managed_pid));
        assert!(is_process_alive(grandchild_pid));
        assert!(is_process_alive(external_pid));

        let reclaimed = reclaim_all_managed_processes();
        assert!(reclaimed >= 1);

        let _ = tokio::time::timeout(Duration::from_secs(3), managed.wait()).await;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while is_process_alive(grandchild_pid) && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }

        assert!(
            !is_process_alive(managed_pid),
            "managed child {managed_pid} should be terminated"
        );
        assert!(
            !is_process_alive(grandchild_pid),
            "managed grandchild {grandchild_pid} should be terminated"
        );
        assert!(
            is_process_alive(external_pid),
            "unowned external process {external_pid} must not be terminated"
        );

        let _ = external_child.kill().await;
        let _ = external_child.wait().await;
    }

    // Verifies ManagedProcessGuard::attach_pid reclaims an externally spawned child and its grandchild via the global registry.
    #[tokio::test]
    async fn managed_process_guard_attaches_pid_and_reclaims_subtree() {
        let _registry_lock = global_registry_test_lock().lock().await;
        let Ok(node) = process::resolve_executable("node", None, process::native_entry) else {
            return;
        };

        let script = r#"
const { spawn } = require("node:child_process");
const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000);"], { stdio: "ignore" });
console.log(String(grand.pid));
setInterval(() => {}, 10000);
"#;
        let mut cmd = process::command(&node);
        cmd.args(["-e", script])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(unix)]
        cmd.process_group(0);

        let mut child = cmd.spawn().unwrap();
        let child_pid = child.id().unwrap();
        let guard = ManagedProcessGuard::attach_pid(child_pid).unwrap();

        let stdout = child.stdout.take().unwrap();
        let mut lines = BufReader::new(stdout).lines();
        let grandchild_pid: u32 = tokio::time::timeout(Duration::from_secs(5), lines.next_line())
            .await
            .expect("timed out waiting for grandchild pid")
            .expect("failed reading grandchild pid from child stdout")
            .expect("child closed stdout before printing grandchild pid")
            .trim()
            .parse()
            .unwrap();

        assert!(is_process_alive(child_pid));
        assert!(is_process_alive(grandchild_pid));

        assert!(guard.terminate_tree());
        let _ = tokio::time::timeout(Duration::from_secs(3), child.wait()).await;
        guard.mark_reaped();

        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while is_process_alive(grandchild_pid) && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(!is_process_alive(child_pid));
        assert!(!is_process_alive(grandchild_pid));
    }
}

mod http {
    use crate::http::{
        OutboundProxyConfig, OutboundProxyMode, configure_outbound_proxy, current_outbound_proxy,
        shared_http_client, shared_loopback_http_client, shared_no_redirect_http_client,
    };

    /// Verifies custom proxy validation enforces supported schemes, non-empty host, clean inputs,
    /// and rejects embedded `user:pass@` credentials without echoing the raw URL or secret.
    #[test]
    fn validates_outbound_proxy_configurations_and_rejects_embedded_credentials() {
        assert!(OutboundProxyConfig::default().validate().is_ok());
        assert!(
            OutboundProxyConfig {
                mode: OutboundProxyMode::Direct,
                custom_url: None,
                no_proxy: Some("localhost,127.0.0.1".into()),
            }
            .validate()
            .is_ok()
        );
        for valid_url in [
            "http://127.0.0.1:7890",
            "https://proxy.corp.local:8443",
            "socks5://127.0.0.1:1080",
            "socks5h://127.0.0.1:1080",
        ] {
            assert!(
                OutboundProxyConfig {
                    mode: OutboundProxyMode::Custom,
                    custom_url: Some(valid_url.into()),
                    no_proxy: None,
                }
                .validate()
                .is_ok(),
                "expected {valid_url} to validate"
            );
        }

        // Embedded user:pass credentials must be rejected and never echoed in the error message.
        let cred_url = "http://user:secret@proxy:8080";
        let cred_err = OutboundProxyConfig {
            mode: OutboundProxyMode::Custom,
            custom_url: Some(cred_url.into()),
            no_proxy: None,
        }
        .validate()
        .unwrap_err();
        assert!(
            !cred_err.contains("secret") && !cred_err.contains(cred_url),
            "credential proxy error leaked raw input: {cred_err}"
        );

        let user_only_url = "http://tok_only@proxy:8080";
        let user_only_err = OutboundProxyConfig {
            mode: OutboundProxyMode::Custom,
            custom_url: Some(user_only_url.into()),
            no_proxy: None,
        }
        .validate()
        .unwrap_err();
        assert!(
            !user_only_err.contains("tok_only") && !user_only_err.contains(user_only_url),
            "username-only proxy error leaked raw input: {user_only_err}"
        );

        // Malformed URLs containing secrets must not echo raw customUrl either.
        let bad_url = "not a url secret_leak_999";
        let bad_err = OutboundProxyConfig {
            mode: OutboundProxyMode::Custom,
            custom_url: Some(bad_url.into()),
            no_proxy: None,
        }
        .validate()
        .unwrap_err();
        assert!(
            !bad_err.contains("secret_leak_999") && !bad_err.contains(bad_url),
            "parse error leaked raw customUrl: {bad_err}"
        );

        for invalid in [
            "   ",
            "ftp://127.0.0.1:21",
            "http://127.0.0.1:7890\r\nX-Test: 1",
        ] {
            assert!(
                OutboundProxyConfig {
                    mode: OutboundProxyMode::Custom,
                    custom_url: Some(invalid.into()),
                    no_proxy: None,
                }
                .validate()
                .is_err()
            );
        }
    }

    /// Verifies child process environment variable overrides for system, direct, and custom proxy modes.
    #[test]
    fn builds_child_proxy_env_overrides() {
        let system = OutboundProxyConfig::default();
        assert!(system.child_env_overrides().is_empty());

        let direct = OutboundProxyConfig {
            mode: OutboundProxyMode::Direct,
            custom_url: None,
            no_proxy: None,
        };
        let direct_env = direct.child_env_overrides();
        assert_eq!(direct_env.len(), 6);
        assert!(direct_env.iter().all(|(_, value)| value.is_none()));

        let custom = OutboundProxyConfig {
            mode: OutboundProxyMode::Custom,
            custom_url: Some(" http://127.0.0.1:7890 ".into()),
            no_proxy: Some(" localhost,127.0.0.1 ".into()),
        };
        let custom_env = custom.child_env_overrides();
        assert!(custom_env.contains(&("HTTPS_PROXY", Some("http://127.0.0.1:7890".into()))));
        assert!(custom_env.contains(&("NO_PROXY", Some("localhost,127.0.0.1,::1".into()))));
    }

    /// Verifies shared pool reconfiguration applies normalized settings and restores defaults cleanly.
    #[test]
    fn configures_and_restores_shared_http_pool() {
        let custom = OutboundProxyConfig {
            mode: OutboundProxyMode::Custom,
            custom_url: Some(" http://127.0.0.1:7890 ".into()),
            no_proxy: Some("localhost".into()),
        };
        configure_outbound_proxy(custom).expect("valid proxy should apply");
        assert_eq!(current_outbound_proxy().mode, OutboundProxyMode::Custom);
        assert_eq!(
            current_outbound_proxy().custom_url.as_deref(),
            Some("http://127.0.0.1:7890")
        );
        let _ = shared_http_client();
        let _ = shared_no_redirect_http_client();
        let _ = shared_loopback_http_client();

        configure_outbound_proxy(OutboundProxyConfig::default()).expect("default should restore");
        assert_eq!(current_outbound_proxy(), OutboundProxyConfig::default());
    }

    /// Verifies custom proxy env overrides still bypass loopback addresses when `no_proxy` is unset.
    #[test]
    fn custom_proxy_without_no_proxy_clears_inherited_no_proxy_env() {
        let cfg = OutboundProxyConfig {
            mode: OutboundProxyMode::Custom,
            custom_url: Some("http://127.0.0.1:7890".into()),
            no_proxy: None,
        };
        let overrides = cfg.child_env_overrides();
        assert!(overrides.contains(&("HTTP_PROXY", Some("http://127.0.0.1:7890".into()))));
        assert!(overrides.contains(&("NO_PROXY", Some("localhost,127.0.0.1,::1".into()))));
        assert!(overrides.contains(&("no_proxy", Some("localhost,127.0.0.1,::1".into()))));
    }

    /// Verifies `socks5://` upgrades transparently to `socks5h://` in `reqwest::Proxy`, dynamic
    /// system proxy resolution, and `ALL_PROXY`/`all_proxy` env overrides while keeping
    /// `HTTP_PROXY`/`HTTPS_PROXY` compatible with Node/CLI tools that reject `socks5h://`.
    #[test]
    fn socks5_upgrades_to_socks5h_across_reqwest_matcher_and_env() {
        use crate::http::{
            OutboundProxyCredentials, refresh_system_proxy_cache, upgrade_socks5_to_remote_dns,
        };
        use crate::http_proxy::resolve_proxy_with_matcher;
        use hyper_util::client::proxy::matcher::Matcher as SystemProxyMatcher;

        assert_eq!(
            upgrade_socks5_to_remote_dns("socks5://127.0.0.1:1080"),
            "socks5h://127.0.0.1:1080"
        );
        assert_eq!(
            upgrade_socks5_to_remote_dns("SOCKS5://proxy.local:1080"),
            "socks5h://proxy.local:1080"
        );
        assert_eq!(
            upgrade_socks5_to_remote_dns("socks5h://127.0.0.1:1080"),
            "socks5h://127.0.0.1:1080"
        );
        assert_eq!(
            upgrade_socks5_to_remote_dns("http://127.0.0.1:7890"),
            "http://127.0.0.1:7890"
        );

        // Child env overrides: only ALL_PROXY/all_proxy upgrade socks5:// -> socks5h://.
        let socks_cfg = OutboundProxyConfig {
            mode: OutboundProxyMode::Custom,
            custom_url: Some("socks5://127.0.0.1:1080".into()),
            no_proxy: Some("*.corp.local; 10.0.0.0/8, [::1]:8080".into()),
        };
        socks_cfg
            .validate()
            .expect("semicolon and comma NO_PROXY must pass");
        let creds = OutboundProxyCredentials {
            username: "alice".into(),
            password: "p@ss".into(),
        };
        let env = socks_cfg.child_env_overrides_with_credentials(Some(&creds));
        assert!(env.contains(&(
            "ALL_PROXY",
            Some("socks5h://alice:p%40ss@127.0.0.1:1080".into())
        )));
        assert!(env.contains(&(
            "all_proxy",
            Some("socks5h://alice:p%40ss@127.0.0.1:1080".into())
        )));
        assert!(env.contains(&(
            "HTTP_PROXY",
            Some("socks5://alice:p%40ss@127.0.0.1:1080".into())
        )));
        assert!(env.contains(&(
            "HTTPS_PROXY",
            Some("socks5://alice:p%40ss@127.0.0.1:1080".into())
        )));
        assert!(env.contains(&(
            "NO_PROXY",
            Some("localhost,127.0.0.1,::1,*.corp.local,10.0.0.0/8,[::1]:8080".into())
        )));

        // `build_reqwest_proxy_with_credentials` must accept `socks5://` and upgrade to `socks5h://`.
        let reqwest_proxy = socks_cfg
            .build_reqwest_proxy_with_credentials(Some(&creds))
            .unwrap()
            .expect("custom proxy must build");
        assert!(
            format!("{reqwest_proxy:?}").contains("scheme: \"socks5h\""),
            "reqwest proxy must upgrade socks5:// to socks5h://, got: {reqwest_proxy:?}"
        );

        // Dynamic system proxy matcher upgrades socks5:// and preserves auth, and respects NO_PROXY.
        let matcher = SystemProxyMatcher::builder()
            .all("socks5://bob:secret@127.0.0.1:1080")
            .no("internal.corp,10.0.0.0/8")
            .build();
        let target = reqwest::Url::parse("https://api.example.com/v1").unwrap();
        let resolved = resolve_proxy_with_matcher(&matcher, &target)
            .expect("external target must resolve through system socks5 proxy");
        assert_eq!(resolved.scheme(), "socks5h");
        assert_eq!(resolved.username(), "bob");
        assert_eq!(resolved.password(), Some("secret"));
        let bypassed = reqwest::Url::parse("https://internal.corp/health").unwrap();
        assert!(resolve_proxy_with_matcher(&matcher, &bypassed).is_none());
        refresh_system_proxy_cache();
    }

    /// Verifies `NO_PROXY` list merging handles semicolon/comma delimiters and strict validation.
    #[test]
    fn no_proxy_merges_semicolons_and_validates_entries() {
        use crate::http::{merge_loopback_no_proxy, validate_no_proxy_list};

        assert_eq!(
            merge_loopback_no_proxy(Some("corp.local; *.example.org, CORP.LOCAL; ")),
            "localhost,127.0.0.1,::1,corp.local,*.example.org"
        );
        for valid in [
            "*",
            "localhost;127.0.0.1,::1",
            ".corp.local;*.internal.example:8443",
            "10.0.0.0/8;fe80::/10;[::1]:9000",
        ] {
            validate_no_proxy_list(valid)
                .unwrap_or_else(|e| panic!("expected valid '{valid}': {e}"));
        }
        for invalid in [
            "http://corp.local",
            "bad host.local",
            "10.0.0.0/33",
            "fe80::/129",
            "corp.local:0",
            "corp.local:notaport",
            "not_an_ip/24",
        ] {
            assert!(
                validate_no_proxy_list(invalid).is_err(),
                "expected invalid NO_PROXY entry '{invalid}' to be rejected"
            );
        }
    }

    /// Verifies `get_bounded_bytes` enforces exact and over-limit caps for both declared
    /// `Content-Length` responses and chunked streaming responses without `Content-Length`.
    #[tokio::test]
    async fn get_bounded_bytes_enforces_exact_and_over_limit_bounds() {
        use crate::http::{BoundedHttpError, get_bounded_bytes};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for response in [
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: 16\r\nConnection: close\r\n\r\n{}",
                    "a".repeat(16)
                ),
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: 17\r\nConnection: close\r\n\r\n{}",
                    "a".repeat(17)
                ),
                format!(
                    "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n11\r\n{}\r\n0\r\n\r\n",
                    "b".repeat(17)
                ),
            ] {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut req_buf = [0u8; 512];
                let _ = sock.read(&mut req_buf).await;
                let _ = sock.write_all(response.as_bytes()).await;
            }
        });

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let url = format!("http://{addr}/payload");

        let exact = get_bounded_bytes(&client, &url, 16, std::time::Duration::from_secs(2))
            .await
            .expect("payload at exact cap should succeed");
        assert_eq!(exact.len(), 16);

        let over_declared = get_bounded_bytes(&client, &url, 16, std::time::Duration::from_secs(2))
            .await
            .expect_err("declared Content-Length over cap should fail");
        assert!(matches!(
            over_declared,
            BoundedHttpError::TooLarge {
                declared: Some(17),
                max_bytes: 16
            }
        ));

        let over_chunked = get_bounded_bytes(&client, &url, 16, std::time::Duration::from_secs(2))
            .await
            .expect_err("chunked streaming payload over cap should fail");
        assert!(matches!(
            over_chunked,
            BoundedHttpError::TooLarge {
                declared: None,
                max_bytes: 16
            }
        ));
        server.await.unwrap();
    }
}

mod fs_atomic {
    use std::{
        io::{self, ErrorKind},
        path::Path,
    };

    use crate::fs_atomic::*;
    use crate::paths::is_symlink_or_name_surrogate;

    /// Verifies retryable error classification covers PermissionDenied, ResourceBusy, and Windows 5/32/33 only.
    #[test]
    fn classifies_retryable_and_non_retryable_rename_errors() {
        assert!(is_retryable_rename_error(&io::Error::new(
            ErrorKind::PermissionDenied,
            "denied"
        )));
        assert!(is_retryable_rename_error(&io::Error::new(
            ErrorKind::ResourceBusy,
            "busy"
        )));
        #[cfg(windows)]
        {
            assert!(is_retryable_rename_error(&io::Error::from_raw_os_error(
                WIN_ERROR_ACCESS_DENIED
            )));
            assert!(is_retryable_rename_error(&io::Error::from_raw_os_error(
                WIN_ERROR_SHARING_VIOLATION
            )));
            assert!(is_retryable_rename_error(&io::Error::from_raw_os_error(
                WIN_ERROR_LOCK_VIOLATION
            )));
        }
        #[cfg(unix)]
        {
            assert!(!is_retryable_rename_error(&io::Error::from_raw_os_error(5)));
        }
        assert!(!is_retryable_rename_error(&io::Error::new(
            ErrorKind::NotFound,
            "missing"
        )));
    }

    /// Verifies `write_bytes_atomic` creates missing parent dirs and atomically replaces existing content.
    #[test]
    fn write_bytes_atomic_creates_parents_and_replaces_existing_file() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("nested").join("state.json");
        write_bytes_atomic(&target, b"v1").unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"v1");
        write_bytes_atomic(&target, b"v2-longer").unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"v2-longer");
    }

    /// Verifies `retry_transient_io` and `rename_with_retry_fn` retry bounded transient errors and stop on fatal errors.
    #[test]
    fn retries_transient_errors_and_stops_on_exhaustion_or_fatal_error() {
        let mut calls = 0usize;
        let ok = rename_with_retry_fn(Path::new("a"), Path::new("b"), &[0, 0, 0], &mut |_, _| {
            calls += 1;
            if calls < 3 {
                Err(io::Error::new(ErrorKind::ResourceBusy, "transient lock"))
            } else {
                Ok(())
            }
        });
        assert!(ok.is_ok());
        assert_eq!(calls, 3);

        let mut exhausted_calls = 0usize;
        let err = rename_with_retry_fn(Path::new("a"), Path::new("b"), &[0, 0], &mut |_, _| {
            exhausted_calls += 1;
            Err(io::Error::new(ErrorKind::ResourceBusy, "still locked"))
        })
        .unwrap_err();
        assert_eq!(err.kind(), ErrorKind::ResourceBusy);
        assert_eq!(exhausted_calls, 3);

        let mut fatal_calls = 0usize;
        let fatal = rename_with_retry_fn(Path::new("a"), Path::new("b"), &[0, 0], &mut |_, _| {
            fatal_calls += 1;
            Err(io::Error::new(ErrorKind::NotFound, "missing"))
        })
        .unwrap_err();
        assert_eq!(fatal.kind(), ErrorKind::NotFound);
        assert_eq!(fatal_calls, 1);
    }

    /// Verifies `read_bounded_regular_file` enforces exact size limits and rejects directories.
    #[test]
    fn read_bounded_regular_file_enforces_exact_limits() {
        let dir = tempfile::tempdir().unwrap();
        let exact_file = dir.path().join("exact.bin");
        let over_file = dir.path().join("over.bin");
        std::fs::write(&exact_file, vec![b'a'; 32]).unwrap();
        std::fs::write(&over_file, vec![b'b'; 33]).unwrap();

        assert_eq!(
            read_bounded_regular_file(&exact_file, 32).unwrap().len(),
            32
        );
        assert!(matches!(
            read_bounded_regular_file(&over_file, 32),
            Err(BoundedFileReadError::TooLarge)
        ));
        #[cfg(windows)]
        assert!(matches!(
            read_bounded_regular_file(dir.path(), 32),
            Err(BoundedFileReadError::NotRegularFile | BoundedFileReadError::Io(_))
        ));
        #[cfg(not(windows))]
        assert!(matches!(
            read_bounded_regular_file(dir.path(), 32),
            Err(BoundedFileReadError::NotRegularFile)
        ));
        assert!(
            !is_symlink_or_name_surrogate(
                &exact_file,
                &std::fs::symlink_metadata(&exact_file).unwrap()
            )
            .unwrap()
        );
    }

    /// Verifies ancestor-pinned contained read and metadata helpers enforce containment and size limits.
    #[test]
    fn round10_contained_read_and_metadata_read_regular_file_and_reject_traversal_and_oversized() {
        let dir = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        std::fs::create_dir_all(root.join("nested")).unwrap();
        let target = root.join("nested/note.txt");
        std::fs::write(&target, b"hello world").unwrap();

        let meta =
            inspect_regular_file_metadata_contained(&root, Path::new("nested/note.txt")).unwrap();
        assert_eq!(meta.len(), 11);
        let (bytes, read_meta) = read_bounded_regular_file_contained_with_metadata(
            &root,
            Path::new("nested/note.txt"),
            11,
        )
        .unwrap();
        assert_eq!(bytes, b"hello world");
        assert_eq!(read_meta.len(), 11);
        assert_eq!(
            read_bounded_regular_file_contained(&root, Path::new("nested/note.txt"), 11).unwrap(),
            b"hello world"
        );
        assert!(matches!(
            read_bounded_regular_file_contained(&root, Path::new("nested/note.txt"), 5),
            Err(ContainedFileReadError::TooLarge)
        ));
        assert!(matches!(
            read_bounded_regular_file_contained(&root, Path::new("../escape.txt"), 32),
            Err(ContainedFileReadError::InvalidPath)
        ));
        assert!(matches!(
            read_bounded_regular_file_contained(&root, Path::new("nested/missing.txt"), 32),
            Err(ContainedFileReadError::NotFound)
        ));
    }

    /// Verifies `write_file_atomic` streams into a sibling temp file, atomically replaces the target, and leaves no partial file on error.
    #[test]
    fn write_file_atomic_commits_or_rolls_back_cleanly() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("streamed.bin");
        let written = write_file_atomic(&target, |file| -> std::io::Result<usize> {
            file.write_all(b"hello-atomic")?;
            Ok(12)
        })
        .unwrap();
        assert_eq!(written, 12);
        assert_eq!(std::fs::read(&target).unwrap(), b"hello-atomic");

        let err: Result<(), std::io::Error> = write_file_atomic(&target, |file| {
            file.write_all(b"corrupt")?;
            Err(std::io::Error::other("abort"))
        });
        assert!(err.is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"hello-atomic");
    }
}

mod paths {
    use std::path::Path;

    use crate::paths::*;

    /// Verifies canonical root containment rejects sibling directory prefixes across OSes.
    #[test]
    fn rejects_sibling_prefix_escape() {
        let root = Path::new("/tmp/workspace");
        assert!(is_within_canonical_root(root, Path::new("/tmp/workspace")));
        assert!(is_within_canonical_root(
            root,
            Path::new("/tmp/workspace/src/main.rs")
        ));
        assert!(!is_within_canonical_root(
            root,
            Path::new("/tmp/workspace-other/secret.txt")
        ));

        #[cfg(windows)]
        {
            assert!(is_within_canonical_root(
                Path::new(r"\\?\C:\Data"),
                Path::new(r"C:/data/sub/file.db"),
            ));
            assert!(!is_within_canonical_root(
                Path::new(r"C:\Data"),
                Path::new(r"C:\Data2\file.db"),
            ));
        }
    }

    /// Verifies `user_home_dir` and `local_app_data_dir` resolve absolute paths on the host OS.
    #[test]
    fn resolves_user_directories_as_absolute_paths() {
        let home = user_home_dir().expect("host must resolve a user home directory");
        assert!(home.is_absolute());
        let local_data =
            local_app_data_dir().expect("host must resolve a local app data directory");
        assert!(local_data.is_absolute());
    }

    /// Verifies `canonicalize_future_path` re-canonicalizes symlinks/junctions even after `..`
    /// pops a nonexistent prefix segment and rejects parent traversal above filesystem root.
    #[test]
    fn canonicalize_future_path_resolves_symlink_after_missing_parent_dir_step() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data_dir");
        let outside = temp.path().join("outside");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        let link_path = outside.join("symlink_to_data_dir");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&data_dir, &link_path).unwrap();
        #[cfg(windows)]
        crate::process::create_windows_junction(&link_path, &data_dir).unwrap();

        let sneaky = outside
            .join("nonexistent")
            .join("..")
            .join("symlink_to_data_dir")
            .join("agent.sqlite3");
        let resolved = canonicalize_future_path(&sneaky).unwrap();
        let canonical_data_dir = dunce::canonicalize(&data_dir).unwrap();
        assert_eq!(resolved, canonical_data_dir.join("agent.sqlite3"));
        assert!(is_within_canonical_root(&canonical_data_dir, &resolved));

        // Traversing above the filesystem root must fail closed.
        let root_escape = if cfg!(windows) {
            Path::new(r"C:\..\..\escape.sqlite3")
        } else {
            Path::new("/../../escape.sqlite3")
        };
        assert!(canonicalize_future_path(root_escape).is_err());
    }

    /// Verifies `identity_keys_overlap` handles POSIX `/`, Windows `c:/`, sibling prefixes, and `remote:` keys.
    #[test]
    fn identity_keys_overlap_handles_roots_siblings_and_remotes() {
        assert!(identity_keys_overlap("/", "/repo"));
        assert!(identity_keys_overlap("/repo", "/"));
        assert!(identity_keys_overlap("c:/", "c:/work/repo"));
        assert!(identity_keys_overlap("c:/work/repo", "c:/"));
        assert!(!identity_keys_overlap("/repo", "/repo-2"));
        assert!(!identity_keys_overlap("c:/work/repo", "c:/work/repo2"));
        assert!(!identity_keys_overlap("remote:https://a:/repo", "/repo"));
        assert!(identity_keys_overlap(
            "remote:https://a:/repo",
            "remote:https://a:/repo"
        ));
    }

    /// Verifies `is_network_path` catches UNC, verbatim UNC, device namespace, and GLOBALROOT paths
    /// while permitting local drive, verbatim local disk, POSIX, and exact Windows WSL2 distro paths.
    #[test]
    fn is_network_path_classifies_unc_and_local_paths() {
        for network in [
            r"\\server\share\file.txt",
            "//server/share/file.txt",
            r"\\?\UNC\server\share\file.txt",
            r"\\?\unc\server\share\file.txt",
            r"\\.\UNC\server\share\file.txt",
            r"\\?\GLOBALROOT\Device\Mup\server\share",
            // Spoofed WSL hosts, empty/dot distro segments, WebDAV, and device namespaces must stay blocked.
            r"\\wsl.localhost",
            r"\\wsl.localhost\",
            r"\\wsl.localhost\\Ubuntu\home",
            r"\\wsl$",
            r"\\wsl$\",
            r"\\wsl.localhost\.",
            r"\\wsl.localhost\..",
            r"\\wsl$\..\evil\file.txt",
            r"\\wsl.localhost\   \home",
            r"\\wsl\Ubuntu\home\user",
            r"\\wsl.evil.com\Ubuntu\home\user",
            r"\\wsl.localhost.evil.com\Ubuntu\home\user",
            r"\\wsl$evil\Ubuntu\home\user",
            r"\\wsl-nas\share\file.txt",
            r"\\wsl.localhost@SSL\Ubuntu\file.txt",
            r"\\wsl.localhost:80\Ubuntu\file.txt",
            r"\\?\UNC\wsl.localhost\",
            r"\\?\UNC\wsl.evil.com\Ubuntu\home",
            r"\\.\UNC\wsl.localhost\Ubuntu\home",
            r"\\?\GLOBALROOT\Device\Mup\wsl.localhost\Ubuntu\home",
        ] {
            assert!(
                !is_wsl_unc_path(Path::new(network)),
                "expected non-WSL path to fail WSL allowlist: {network}"
            );
            assert!(
                is_network_path(Path::new(network)),
                "expected network path to be blocked: {network}"
            );
        }

        for wsl in [
            r"\\wsl.localhost\Ubuntu",
            r"\\wsl.localhost\Ubuntu\home\dev\repo",
            r"\\WSL.LOCALHOST\Ubuntu-24.04\home\dev",
            r"\\wsl$\Ubuntu\home\dev\repo",
            r"\\WSL$\Debian\src\lib.rs",
            "//wsl.localhost/Ubuntu/home/dev",
            "//wsl$/Ubuntu-22.04/workspace",
            r"\\?\UNC\wsl.localhost\Ubuntu\home\dev",
            r"\\?\unc\WSL$\Debian\repo",
        ] {
            assert!(
                is_wsl_unc_path(Path::new(wsl)),
                "expected valid WSL2 path to match allowlist: {wsl}"
            );
            assert!(
                !is_network_path(Path::new(wsl)),
                "expected valid WSL2 path to be permitted: {wsl}"
            );
        }

        for local in [
            r"C:\Projects\pamu\README.md",
            r"\\?\C:\Projects\pamu\README.md",
            "/tmp/workspace/src/main.rs",
            "relative/path/file.txt",
        ] {
            assert!(
                !is_wsl_unc_path(Path::new(local)),
                "expected non-UNC local path not to match WSL allowlist: {local}"
            );
            assert!(
                !is_network_path(Path::new(local)),
                "expected local path to be permitted: {local}"
            );
        }
    }

    /// Verifies single-source extended-prefix normalization simplifies `\\?\UNC\...` and `\\?\<drive>:\...`
    /// while preserving device/GLOBALROOT prefixes and supporting WSL2 root containment checks.
    #[test]
    fn normalize_extended_path_and_wsl_containment_stay_consistent() {
        assert_eq!(
            normalize_extended_path(Path::new(r"\\?\UNC\wsl.localhost\Ubuntu\home\dev")),
            Path::new(r"\\wsl.localhost\Ubuntu\home\dev")
        );
        assert_eq!(
            normalize_extended_path(Path::new(r"\\?\unc\WSL$\Debian\repo")),
            Path::new(r"\\WSL$\Debian\repo")
        );
        assert_eq!(
            normalize_extended_path(Path::new(r"\\?\C:\Projects\pamu")),
            Path::new(r"C:\Projects\pamu")
        );
        assert_eq!(
            normalize_extended_path(Path::new(r"\\?\GLOBALROOT\Device\Mup\server\share")),
            Path::new(r"\\?\GLOBALROOT\Device\Mup\server\share")
        );
        assert_eq!(
            normalize_extended_path(Path::new(r"\\.\UNC\server\share")),
            Path::new(r"\\.\UNC\server\share")
        );
        assert_eq!(
            normalize_extended_path(Path::new("/tmp/workspace/file.rs")),
            Path::new("/tmp/workspace/file.rs")
        );

        #[cfg(windows)]
        {
            assert!(is_within_canonical_root(
                Path::new(r"\\?\UNC\wsl.localhost\Ubuntu\home\dev\repo"),
                Path::new(r"\\wsl.localhost\Ubuntu\home\dev\repo\src\main.rs"),
            ));
            assert!(!is_within_canonical_root(
                Path::new(r"\\?\UNC\wsl.localhost\Ubuntu\home\dev\repo"),
                Path::new(r"\\wsl.localhost\Ubuntu\home\dev\repo-2\secret.txt"),
            ));
        }
    }

    /// Verifies Windows 9P `FILE_SHARE_DELETE` pinning and unsupported attribute-query fallback
    /// activate exclusively on validated WSL2 paths, keeping native NTFS paths strictly locked.
    #[cfg(windows)]
    #[test]
    fn wsl_9p_compat_policies_apply_only_to_validated_wsl_paths() {
        use std::io;

        const FILE_SHARE_READ: u32 = 0x0000_0001;
        const FILE_SHARE_WRITE: u32 = 0x0000_0002;
        const FILE_SHARE_DELETE: u32 = 0x0000_0004;

        let wsl_root = Path::new(r"\\wsl.localhost\Ubuntu\home\dev\repo");
        let wsl_verbatim = Path::new(r"\\?\UNC\wsl$\Debian\repo");
        let ntfs_root = Path::new(r"C:\Projects\pamu");
        let smb_root = Path::new(r"\\wsl.evil.com\Ubuntu\repo");

        assert_eq!(
            crate::fs_atomic::windows_ancestor_pin_share_mode(wsl_root),
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE
        );
        assert_eq!(
            crate::fs_atomic::windows_ancestor_pin_share_mode(wsl_verbatim),
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE
        );
        assert_eq!(
            crate::fs_atomic::windows_ancestor_pin_share_mode(ntfs_root),
            FILE_SHARE_READ | FILE_SHARE_WRITE
        );
        assert_eq!(
            crate::fs_atomic::windows_ancestor_pin_share_mode(smb_root),
            FILE_SHARE_READ | FILE_SHARE_WRITE
        );

        let err_invalid_fn = io::Error::from_raw_os_error(1);
        let err_not_supported = io::Error::from_raw_os_error(50);
        let err_access_denied = io::Error::from_raw_os_error(5);

        assert!(should_fallback_wsl_reparse_attr_query(
            wsl_root,
            &err_invalid_fn
        ));
        assert!(should_fallback_wsl_reparse_attr_query(
            wsl_verbatim,
            &err_not_supported
        ));
        assert!(!should_fallback_wsl_reparse_attr_query(
            wsl_root,
            &err_access_denied
        ));
        assert!(!should_fallback_wsl_reparse_attr_query(
            ntfs_root,
            &err_invalid_fn
        ));
        assert!(!should_fallback_wsl_reparse_attr_query(
            ntfs_root,
            &err_not_supported
        ));
        assert!(!should_fallback_wsl_reparse_attr_query(
            smb_root,
            &err_invalid_fn
        ));
    }

    /// Verifies `resolve_local_canonical_path` resolves local symlinks/junctions, blocks network
    /// paths immediately without probing the network, and terminates cleanly on cyclic links.
    #[test]
    fn resolve_local_canonical_path_allows_local_links_and_blocks_cycles_and_unc() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        let outside = temp.path().join("outside");
        std::fs::create_dir_all(workspace.join("sub")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("shared.txt"), "local-shared").unwrap();

        let ext_link = workspace.join("shared");
        let cycle_link = workspace.join("sub").join("cycle");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, &ext_link).unwrap();
            std::os::unix::fs::symlink(&workspace, &cycle_link).unwrap();
        }
        #[cfg(windows)]
        {
            crate::process::create_windows_junction(&ext_link, &outside).unwrap();
            crate::process::create_windows_junction(&cycle_link, &workspace).unwrap();
        }

        let canonical_outside = dunce::canonicalize(&outside).unwrap();
        let canonical_ws = dunce::canonicalize(&workspace).unwrap();
        let (resolved, saw_link) =
            resolve_local_canonical_path_from_base(&canonical_ws, Path::new("shared/shared.txt"))
                .unwrap();
        assert!(saw_link);
        assert_eq!(resolved, canonical_outside.join("shared.txt"));

        // Self-referential path traversing through the cycle link terminates with `TooManyHops`.
        let mut cyclic_rel = std::path::PathBuf::new();
        for _ in 0..45 {
            cyclic_rel.push("sub");
            cyclic_rel.push("cycle");
        }
        cyclic_rel.push("sub");
        let cycle_err =
            resolve_local_canonical_path_from_base(&canonical_ws, &cyclic_rel).unwrap_err();
        assert!(matches!(cycle_err, LocalPathError::TooManyHops));

        // Direct network/UNC paths fail fast with `NetworkPath`.
        assert!(matches!(
            resolve_local_canonical_path(Path::new(r"\\nonexistent.invalid\share\file.txt")),
            Err(LocalPathError::NetworkPath)
        ));
        assert!(matches!(
            resolve_local_canonical_path(Path::new(r"\\?\UNC\nonexistent.invalid\share\file.txt")),
            Err(LocalPathError::NetworkPath)
        ));
    }

    /// Verifies `ensure_dir_link` creates links, is idempotent, replaces stale links, and preserves real directories.
    #[test]
    fn ensure_dir_link_manages_links_without_touching_real_dirs() {
        let temp = tempfile::tempdir().unwrap();
        let target_a = temp.path().join("target_a");
        let target_b = temp.path().join("target_b");
        let real_dir = temp.path().join("real_dir");
        std::fs::create_dir_all(&target_a).unwrap();
        std::fs::create_dir_all(&target_b).unwrap();
        std::fs::create_dir_all(&real_dir).unwrap();
        std::fs::write(real_dir.join("keep.txt"), b"keep").unwrap();

        let link = temp.path().join("link_dir");
        ensure_dir_link(&link, &target_a).unwrap();
        ensure_dir_link(&link, &target_a).unwrap();
        assert!(same_physical_path(
            &std::fs::read_link(&link).unwrap(),
            &target_a
        ));

        ensure_dir_link(&link, &target_b).unwrap();
        assert!(same_physical_path(
            &std::fs::read_link(&link).unwrap(),
            &target_b
        ));

        ensure_dir_link(&real_dir, &target_a).unwrap();
        assert_eq!(std::fs::read(real_dir.join("keep.txt")).unwrap(), b"keep");
    }
}

#[cfg(windows)]
#[expect(
    unsafe_code,
    reason = "tests exercise real Win32 message-only window subclassing for session-end delivery"
)]
mod session_end_tests {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DestroyWindow, HWND_MESSAGE, SendMessageW, WM_ENDSESSION,
        WM_QUERYENDSESSION,
    };

    /// Defers cleanup until confirmation and releases callback ownership when the native window is destroyed.
    #[test]
    fn native_session_end_defers_cancelled_cleanup_and_releases_its_context() {
        let class: Vec<u16> = "STATIC\0".encode_utf16().collect();
        let window = unsafe {
            CreateWindowExW(
                0,
                class.as_ptr(),
                std::ptr::null(),
                0,
                0,
                0,
                1,
                1,
                HWND_MESSAGE,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null(),
            )
        };
        assert!(!window.is_null());
        let calls = Arc::new(AtomicUsize::new(0));
        let handler_calls = calls.clone();
        crate::host::attach_window_session_end(window as isize, move || {
            handler_calls.fetch_add(1, Ordering::SeqCst);
        })
        .unwrap();
        assert_eq!(unsafe { SendMessageW(window, WM_QUERYENDSESSION, 0, 0) }, 1);
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        unsafe {
            SendMessageW(window, WM_ENDSESSION, 0, 0);
        }
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        unsafe {
            SendMessageW(window, WM_ENDSESSION, 1, 0);
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_ne!(unsafe { DestroyWindow(window) }, 0);
        assert_eq!(Arc::strong_count(&calls), 1);
    }

    /// Keeps the callback alive when confirmed session termination destroys its native window.
    #[test]
    fn native_session_end_callback_survives_reentrant_window_destruction() {
        let class: Vec<u16> = "STATIC\0".encode_utf16().collect();
        let window = unsafe {
            CreateWindowExW(
                0,
                class.as_ptr(),
                std::ptr::null(),
                0,
                0,
                0,
                1,
                1,
                HWND_MESSAGE,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null(),
            )
        };
        assert!(!window.is_null());
        let calls = Arc::new(AtomicUsize::new(0));
        let handler_calls = calls.clone();
        let window_id = window as usize;
        crate::host::attach_window_session_end(window as isize, move || {
            assert_ne!(unsafe { DestroyWindow(window_id as _) }, 0);
            handler_calls.fetch_add(1, Ordering::SeqCst);
        })
        .unwrap();
        unsafe {
            SendMessageW(window, WM_ENDSESSION, 1, 0);
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(Arc::strong_count(&calls), 1);
    }
}

#[cfg(unix)]
#[expect(
    unsafe_code,
    reason = "tests lower and restore the process RLIMIT_NOFILE via POSIX getrlimit/setrlimit"
)]
mod file_limit_tests {
    use crate::host::{file_descriptor_target, raise_file_descriptor_limit};

    /// Enforces the exact target, hard ceiling, and preservation of already higher soft limits.
    #[test]
    fn file_descriptor_policy_respects_the_hard_ceiling_and_existing_capacity() {
        assert_eq!(file_descriptor_target(256, 65_536), 10_240);
        assert_eq!(file_descriptor_target(10_240, 65_536), 10_240);
        assert_eq!(file_descriptor_target(20_480, 65_536), 20_480);
        assert_eq!(file_descriptor_target(128, 512), 512);
    }

    /// Raises a lowered soft limit through the real OS interface and restores the original process limit.
    #[test]
    fn startup_raises_the_soft_limit_without_changing_the_os_hard_limit() {
        let mut original = std::mem::MaybeUninit::<libc::rlimit>::uninit();
        assert_eq!(
            unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, original.as_mut_ptr()) },
            0
        );
        let original = unsafe { original.assume_init() };
        let lowered = libc::rlimit {
            rlim_cur: original.rlim_cur.min(256),
            rlim_max: original.rlim_max,
        };
        assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &lowered) }, 0);
        let outcome = raise_file_descriptor_limit();
        let mut observed = std::mem::MaybeUninit::<libc::rlimit>::uninit();
        let read = unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, observed.as_mut_ptr()) };
        assert_eq!(
            unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &original) },
            0
        );
        outcome.unwrap();
        assert_eq!(read, 0);
        let observed = unsafe { observed.assume_init() };
        assert_eq!(
            observed.rlim_cur,
            original.rlim_max.min(10_240).max(lowered.rlim_cur)
        );
        assert_eq!(observed.rlim_max, original.rlim_max);
    }
}

mod platform_primitives_tests {
    use std::{path::Path, time::Duration};

    use crate::{
        command_resolve::{extract_cmd_shim_candidates_with_vars, tokenize_cli_args},
        http::{
            OutboundProxyConfig, OutboundProxyCredentials, OutboundProxyMode, is_loopback_url,
            normalize_custom_proxy_url, shared_loopback_same_origin_redirect_http_client,
            shared_same_origin_redirect_http_client,
        },
        paths::is_symlink_or_name_surrogate,
        process::{MAX_PROBE_TIMEOUT_SECS, bounded_timeout_from_env, parse_bounded_timeout_secs},
    };

    /// Verifies Windows `.cmd` SET variable expansion resolves chained targets like `npx.cmd`.
    #[test]
    fn expands_chained_cmd_shim_set_variables() {
        let dir = if cfg!(windows) {
            Path::new(r"C:\Program Files\nodejs")
        } else {
            Path::new("/nodejs")
        };
        let shim = dir.join("npx.cmd");
        let text = r#"
@ECHO off
SET "NPX_CLI_JS=%~dp0\node_modules\npm\bin\npx-cli.js"
SET "TARGET=%NPX_CLI_JS%"
"%~dp0\node.exe" "%TARGET%" %*
"#;
        let candidates = extract_cmd_shim_candidates_with_vars(text, &shim);
        assert_eq!(
            candidates,
            vec![dir.join(r"node_modules\npm\bin\npx-cli.js")]
        );
    }

    /// Verifies `tokenize_cli_args` preserves Windows backslashes and reports unclosed quotes.
    #[test]
    fn tokenize_cli_args_preserves_windows_paths_and_rejects_unclosed_quotes() {
        let parsed =
            tokenize_cli_args(r#"--ext "C:\Users\demo\my ext\index.ts" --flag C:\a\b\c"#).unwrap();
        assert_eq!(
            parsed,
            vec![
                "--ext",
                r"C:\Users\demo\my ext\index.ts",
                "--flag",
                r"C:\a\b\c"
            ]
        );
        assert!(tokenize_cli_args(r#"--ext "unterminated"#).is_err());
    }

    /// Verifies regular files/directories return `false` for `is_symlink_or_name_surrogate`.
    #[test]
    fn regular_entries_are_not_name_surrogates() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("plain.txt");
        std::fs::write(&file, b"ok").unwrap();
        let meta = std::fs::symlink_metadata(&file).unwrap();
        assert!(!is_symlink_or_name_surrogate(&file, &meta).unwrap());
    }

    /// Verifies custom proxy credentials, loopback NO_PROXY auto-merge, host:port normalization,
    /// loopback spoofing protection, and shared same-origin redirect client construction.
    #[test]
    fn outbound_proxy_credentials_and_loopback_guards_work() {
        assert_eq!(
            normalize_custom_proxy_url("127.0.0.1:7890"),
            "http://127.0.0.1:7890"
        );
        assert!(is_loopback_url(&"http://localhost:3000".parse().unwrap()));
        assert!(is_loopback_url(&"http://127.0.0.1:8080".parse().unwrap()));
        assert!(is_loopback_url(&"http://[::1]:8080".parse().unwrap()));
        assert!(!is_loopback_url(&"http://127.example.com".parse().unwrap()));

        let cfg = OutboundProxyConfig {
            mode: OutboundProxyMode::Custom,
            custom_url: Some("127.0.0.1:7890".into()),
            no_proxy: Some("internal.local".into()),
        };
        let creds = OutboundProxyCredentials {
            username: "user@corp".into(),
            password: "p:w".into(),
        };
        assert!(
            cfg.build_reqwest_proxy_with_credentials(Some(&creds))
                .unwrap()
                .is_some()
        );
        let env = cfg.child_env_overrides_with_credentials(Some(&creds));
        let http_proxy = env
            .iter()
            .find(|(k, _)| *k == "HTTP_PROXY")
            .and_then(|(_, v)| v.as_deref())
            .unwrap();
        assert_eq!(http_proxy, "http://user%40corp:p%3Aw@127.0.0.1:7890");
        let no_proxy = env
            .iter()
            .find(|(k, _)| *k == "NO_PROXY")
            .and_then(|(_, v)| v.as_deref())
            .unwrap();
        assert!(no_proxy.contains("localhost"));
        assert!(no_proxy.contains("127.0.0.1"));
        assert!(no_proxy.contains("::1"));
        assert!(no_proxy.contains("internal.local"));

        let _client = shared_same_origin_redirect_http_client();
        let _loopback_client = shared_loopback_same_origin_redirect_http_client();
        assert!(!format!("{creds:?}").contains("p:w"));
        assert!(format!("{creds:?}").contains("[REDACTED]"));
    }

    /// Verifies same-origin redirect policy permits exactly 3 hops and rejects the 4th.
    #[tokio::test]
    async fn same_origin_redirect_policy_allows_up_to_three_hops() {
        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt},
            net::TcpListener,
        };
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for _ in 0..10 {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 1024];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let path = req
                    .lines()
                    .next()
                    .unwrap_or("")
                    .split_whitespace()
                    .nth(1)
                    .unwrap_or("/");
                let resp = match path {
                    "/r3/0" => {
                        "HTTP/1.1 302 Found\r\nLocation: /r3/1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    }
                    "/r3/1" => {
                        "HTTP/1.1 302 Found\r\nLocation: /r3/2\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    }
                    "/r3/2" => {
                        "HTTP/1.1 302 Found\r\nLocation: /r3/3\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    }
                    "/r3/3" => {
                        "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
                    }
                    "/r4/0" => {
                        "HTTP/1.1 302 Found\r\nLocation: /r4/1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    }
                    "/r4/1" => {
                        "HTTP/1.1 302 Found\r\nLocation: /r4/2\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    }
                    "/r4/2" => {
                        "HTTP/1.1 302 Found\r\nLocation: /r4/3\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    }
                    "/r4/3" => {
                        "HTTP/1.1 302 Found\r\nLocation: /r4/4\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    }
                    "/r4/4" => {
                        "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
                    }
                    _ => "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                };
                let _ = stream.write_all(resp.as_bytes()).await;
            }
        });
        let client = shared_loopback_same_origin_redirect_http_client();
        let ok = client
            .get(format!("http://{addr}/r3/0"))
            .send()
            .await
            .expect("3 same-origin redirects should succeed");
        assert_eq!(ok.status().as_u16(), 200);
        let too_many = client.get(format!("http://{addr}/r4/0")).send().await;
        assert!(too_many.is_err(), "4th redirect hop must be rejected");
        server.abort();
    }

    /// Verifies `ensure_file_link` shares edits and refreshes when the target is replaced.
    #[test]
    fn ensure_file_link_mirrors_target_and_refreshes() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("source.toml");
        let link = dir.path().join("mirror.toml");
        std::fs::write(&target, "v1").unwrap();
        crate::paths::ensure_file_link(&link, &target).unwrap();
        assert_eq!(std::fs::read_to_string(&link).unwrap(), "v1");
        std::fs::write(&target, "v2").unwrap();
        assert_eq!(std::fs::read_to_string(&link).unwrap(), "v2");

        // Atomically replace target and ensure re-linking updates the mirror.
        let replacement = dir.path().join("source.toml.tmp");
        std::fs::write(&replacement, "v3").unwrap();
        std::fs::rename(&replacement, &target).unwrap();
        crate::paths::ensure_file_link(&link, &target).unwrap();
        assert_eq!(std::fs::read_to_string(&link).unwrap(), "v3");
    }

    /// Verifies `bounded_timeout_from_env` and `parse_bounded_timeout_secs` clamp bounds and fall back cleanly.
    #[test]
    fn bounded_timeout_from_env_clamps_bounds() {
        let key = "PAMU_TEST_BOUNDED_TIMEOUT_SECS_XYZ";
        // Unset uses default clamped to max.
        assert_eq!(
            bounded_timeout_from_env(key, Duration::from_secs(15), Duration::from_secs(60)),
            Duration::from_secs(15)
        );
        assert_eq!(
            bounded_timeout_from_env(key, Duration::from_secs(90), Duration::from_secs(60)),
            Duration::from_secs(60)
        );

        let default = Duration::from_secs(12);
        let max = Duration::from_secs(MAX_PROBE_TIMEOUT_SECS);
        assert_eq!(parse_bounded_timeout_secs(None, default, max), default);
        assert_eq!(parse_bounded_timeout_secs(Some(""), default, max), default);
        assert_eq!(parse_bounded_timeout_secs(Some("0"), default, max), default);
        assert_eq!(
            parse_bounded_timeout_secs(Some("-5"), default, max),
            default
        );
        assert_eq!(
            parse_bounded_timeout_secs(Some("abc"), default, max),
            default
        );
        assert_eq!(
            parse_bounded_timeout_secs(Some(" 45 "), default, max),
            Duration::from_secs(45)
        );
        assert_eq!(
            parse_bounded_timeout_secs(Some("1"), default, max),
            Duration::from_secs(1)
        );
        assert_eq!(
            parse_bounded_timeout_secs(Some("999"), default, max),
            Duration::from_secs(MAX_PROBE_TIMEOUT_SECS)
        );
    }

    /// Verifies `resolve_command_for_spawn` resolves executables inside a custom `PATH` override.
    #[test]
    fn resolve_command_for_spawn_honors_custom_path() {
        let dir = tempfile::tempdir().unwrap();
        let bin_name = if cfg!(windows) {
            "pamu-custom-path-tool.cmd"
        } else {
            "pamu-custom-path-tool"
        };
        let bin_path = dir.path().join(bin_name);
        std::fs::write(
            &bin_path,
            if cfg!(windows) {
                b"@echo off\r\n".as_slice()
            } else {
                b"#!/bin/sh\n".as_slice()
            },
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&bin_path).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&bin_path, perms).unwrap();
        }
        let resolved = crate::process::resolve_command_for_spawn(
            "pamu-custom-path-tool",
            Some(dir.path().as_os_str()),
        )
        .expect("custom PATH should resolve command");
        assert_eq!(
            dunce::canonicalize(&resolved).unwrap(),
            dunce::canonicalize(&bin_path).unwrap()
        );
    }

    /// Verifies `read_bounded_stream_tail` and UTF-8 continuation stripping at exact, under, over, and zero limits.
    #[tokio::test]
    async fn read_bounded_stream_tail_exact_and_utf8_boundaries() {
        let input = b"hello";
        assert_eq!(
            crate::process::read_bounded_stream_tail(&mut &input[..], 10)
                .await
                .unwrap(),
            (b"hello".to_vec(), false)
        );
        assert_eq!(
            crate::process::read_bounded_stream_tail(&mut &input[..], 5)
                .await
                .unwrap(),
            (b"hello".to_vec(), false)
        );
        assert_eq!(
            crate::process::read_bounded_stream_tail(&mut &input[..], 3)
                .await
                .unwrap(),
            (b"llo".to_vec(), true)
        );
        assert_eq!(
            crate::process::read_bounded_stream_tail(&mut &input[..], 0)
                .await
                .unwrap(),
            (Vec::new(), true)
        );

        // Multi-chunk circular wrap + UTF-8 continuation-byte trimming.
        let utf8 = "前缀-中文-尾".repeat(1200);
        let bytes = utf8.as_bytes();
        let (tail, truncated) = crate::process::read_bounded_tail_utf8_lossy(Some(bytes), 100)
            .await
            .unwrap();
        assert!(truncated);
        assert!(utf8.ends_with(&tail));
        assert!(!tail.is_empty());
    }

    /// Verifies `windows_build_number` reports the true Windows OS build on Windows and `None` on Unix.
    #[test]
    fn windows_build_number_matches_platform() {
        let build = crate::host::windows_build_number();
        #[cfg(windows)]
        {
            let value = build.expect("Windows host must report a positive OS build number");
            assert!(
                value >= 10_000,
                "expected Windows 10/11 build number >= 10000, got {value}"
            );
        }
        #[cfg(not(windows))]
        assert_eq!(build, None);
    }

    /// Verifies `resolve_current_executable_path` prefers an existing absolute `APPIMAGE` file on
    /// Linux, falls back cleanly on missing/relative/directory values, and ignores `APPIMAGE` off Linux.
    #[test]
    fn resolve_current_executable_path_prefers_valid_linux_appimage() {
        use std::{
            ffi::OsStr,
            path::{Path, PathBuf},
        };

        let dir = tempfile::tempdir().unwrap();
        let appimage = dir.path().join("Pamu.AppImage");
        std::fs::write(&appimage, b"appimage-binary").unwrap();
        let fallback = dir.path().join("ephemeral-mount-pamu");

        // Valid Linux AppImage file wins over ephemeral mount path.
        let resolved = crate::paths::resolve_current_executable_path(
            "linux",
            Some(appimage.as_os_str()),
            || Ok(fallback.clone()),
        )
        .unwrap();
        assert_eq!(resolved, appimage);

        // Non-Linux platforms ignore `APPIMAGE` even when pointing at an existing file.
        for os in ["windows", "macos"] {
            let non_linux = crate::paths::resolve_current_executable_path(
                os,
                Some(appimage.as_os_str()),
                || Ok(fallback.clone()),
            )
            .unwrap();
            assert_eq!(non_linux, dunce::simplified(&fallback));
        }

        // Empty, relative, missing, and directory `APPIMAGE` values fall back to `current_exe`.
        let missing = dir.path().join("deleted.AppImage");
        for invalid in [
            None,
            Some(OsStr::new("")),
            Some(OsStr::new("relative/Pamu.AppImage")),
            Some(missing.as_os_str()),
            Some(dir.path().as_os_str()),
        ] {
            let res = crate::paths::resolve_current_executable_path("linux", invalid, || {
                Ok(PathBuf::from(Path::new(&fallback)))
            })
            .unwrap();
            assert_eq!(res, dunce::simplified(&fallback));
        }
    }
}
