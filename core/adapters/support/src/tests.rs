//! Unit tests for shared adapter failure sanitization, process spawning, process trees, and tool helpers.

#![allow(clippy::too_many_lines)]

mod failure {
    use pamu_provider_api::FailureCategory;

    use crate::failure::*;

    /// Verifies HTTP status, structured codes, and message fallbacks classify accurately.
    #[test]
    fn classifies_http_codes_and_messages() {
        assert_eq!(
            classify_provider_failure(None, Some(401), "Unauthorized"),
            (FailureCategory::Auth, false)
        );
        assert_eq!(
            classify_provider_failure(None, Some(429), "Too many requests"),
            (FailureCategory::RateLimit, true)
        );
        assert_eq!(
            classify_provider_failure(Some("usageLimitExceeded"), None, "Usage limit"),
            (FailureCategory::RateLimit, true)
        );
        assert_eq!(
            classify_provider_failure(Some("-32000"), None, "Authentication required"),
            (FailureCategory::Auth, false)
        );
        assert_eq!(
            classify_provider_failure(Some("-32603"), None, "Internal error"),
            (FailureCategory::Internal, false)
        );
        assert_eq!(
            classify_provider_failure(Some("contextWindowExceeded"), None, "Too long"),
            (FailureCategory::Provider, false)
        );
        assert_eq!(
            classify_provider_failure(None, None, "ECONNRESET while streaming"),
            (FailureCategory::Network, true)
        );
        assert_eq!(
            classify_provider_failure(None, None, ""),
            (FailureCategory::Unknown, true)
        );
    }

    /// Verifies `build_provider_failure` suppresses redundant detail matching the summary.
    #[test]
    fn builds_failure_payload_without_duplicate_detail() {
        let same = build_provider_failure(
            Some("rate_limit".into()),
            Some(429),
            "Rate limited",
            Some("Rate limited".into()),
        );
        assert_eq!(same.category, FailureCategory::RateLimit);
        assert!(same.retryable);
        assert_eq!(same.code.as_deref(), Some("rate_limit"));
        assert_eq!(same.detail, None);

        let distinct = build_provider_failure(
            Some("server_error".into()),
            Some(500),
            "Upstream failure",
            Some("HTTP 500 internal server error".into()),
        );
        assert_eq!(distinct.category, FailureCategory::Provider);
        assert!(distinct.retryable);
        assert_eq!(
            distinct.detail.as_deref(),
            Some("HTTP 500 internal server error")
        );
    }

    /// Verifies RFC 3339 parsing via `jiff` handles offsets/fractional ms and rejects invalid calendar dates.
    #[test]
    fn parses_rfc3339_timestamps_and_rejects_invalid_dates() {
        assert_eq!(
            parse_rfc3339_utc_ms("2026-12-07T15:45:00Z"),
            Some(1_796_658_300_000)
        );
        assert_eq!(
            parse_rfc3339_utc_ms("2026-12-07T17:45:00.25+02:00"),
            Some(1_796_658_300_250)
        );
        // Invalid calendar date (Feb 30) must return None rather than overflowing or panicking.
        assert_eq!(parse_rfc3339_utc_ms("2026-02-30T12:00:00Z"), None);
    }

    /// Verifies human-readable reset times (local tz vs explicit UTC), UTF-8 safety, and compound relative durations.
    #[test]
    fn extracts_rate_limit_timing_for_dates_and_compound_durations() {
        let (utc_reset_ms, _) =
            extract_rate_limit_timing("Rate limited. Try again at Dec 7, 2026, 3:45 PM UTC.", None);
        assert_eq!(utc_reset_ms, Some(1_796_658_300_000));

        // Timezone-less reset times resolve in the host local timezone (ADR 0016).
        let expected_local_ms = jiff::tz::TimeZone::system()
            .to_ambiguous_timestamp(jiff::civil::date(2026, 12, 7).at(15, 45, 0, 0))
            .compatible()
            .expect("valid local datetime")
            .as_millisecond();
        let (local_reset_ms, _) =
            extract_rate_limit_timing("Rate limited. Try again at Dec 7, 2026, 3:45 PM.", None);
        assert_eq!(local_reset_ms, Some(expected_local_ms));

        // Case-insensitive "TRY AGAIN AT" + trailing sentence period + space-separated ISO must all parse cleanly.
        let (upper_ms, _) =
            extract_rate_limit_timing("LIMIT HIT. TRY AGAIN AT 2026-12-07 15:45 UTC.", None);
        assert_eq!(upper_ms, Some(1_796_658_300_000));
        let (iso_dot_ms, _) =
            extract_rate_limit_timing("Quota resets at 2026-12-07T15:45:00Z.", None);
        assert_eq!(iso_dot_ms, Some(1_796_658_300_000));
        let (iso_space_ms, _) =
            extract_rate_limit_timing("Quota resets at 2026-12-07 15:45:00Z.", None);
        assert_eq!(iso_space_ms, Some(1_796_658_300_000));

        // Non-ASCII CJK text with dash/colon bytes must never panic on UTF-8 char boundaries.
        let (cjk_reset, _) =
            extract_rate_limit_timing("测试-01-01 00:00:00 触发限流，请稍后重试", None);
        assert_eq!(cjk_reset, None);

        let (invalid_reset, _) =
            extract_rate_limit_timing("Try again at Feb 30, 2026, 3:45 PM.", None);
        assert_eq!(invalid_reset, None);

        let (_, retry_and) =
            extract_rate_limit_timing("Too many requests. Try again in 2m and 15s.", None);
        assert_eq!(retry_and, Some(135_000));

        let (_, retry_after_word) =
            extract_rate_limit_timing("Try again in 2m, another 30s later.", None);
        // "another" must not be stripped character-by-character into "other" or corrupt subsequent digits.
        assert_eq!(retry_after_word, Some(120_000));

        // Inline meridiem (`3:45PM`), full month name, `Sept` alias, bare seconds, fractional, and plural abbreviations.
        let (inline_pm_ms, _) =
            extract_rate_limit_timing("Try again at Dec 7, 2026, 3:45PM UTC.", None);
        assert_eq!(inline_pm_ms, Some(1_796_658_300_000));

        let (full_month_ms, _) =
            extract_rate_limit_timing("Try again at December 7, 2026, 3:45 PM UTC.", None);
        assert_eq!(full_month_ms, Some(1_796_658_300_000));

        let expected_sept_ms = jiff::tz::TimeZone::UTC
            .to_timestamp(jiff::civil::date(2026, 9, 7).at(15, 45, 0, 0))
            .unwrap()
            .as_millisecond();
        let (sept_ms, _) =
            extract_rate_limit_timing("Try again at Sept 7, 2026, 3:45 PM UTC.", None);
        assert_eq!(sept_ms, Some(expected_sept_ms));

        let (_, bare_secs) = extract_rate_limit_timing("Retry-After: 45", None);
        assert_eq!(bare_secs, Some(45_000));

        let (_, frac_secs) = extract_rate_limit_timing("Try again in 1.5s", None);
        assert_eq!(frac_secs, Some(1_500));

        let (_, plural_abbrev) = extract_rate_limit_timing("Try again in 2 mins 30 secs", None);
        assert_eq!(plural_abbrev, Some(150_000));
    }
}

mod process {
    use std::path::{Path, PathBuf};

    use pamu_provider_api::ProviderUnavailableKind;

    use crate::process::*;

    /// Verifies typed CLI resolution failures carry the structured unavailability kinds
    /// matching their formatted messages.
    #[test]
    fn resolve_failures_carry_structured_unavailable_kinds() {
        // A configured-but-missing executable classifies as `ExecutableNotFound`.
        let missing = resolve_executable(
            "claude",
            Some(Path::new(r"Z:\definitely-missing\claude.exe")),
            |_| None,
        )
        .unwrap_err();
        assert_eq!(missing.kind, ProviderUnavailableKind::ExecutableNotFound);
        assert!(missing.message.contains("找不到可执行的 claude"));

        // A `PATH` lookup miss for an unset override classifies as `NotOnPath`.
        let not_on_path = resolve_executable("pamu-no-such-cli-xyz", None, |_| None).unwrap_err();
        assert_eq!(not_on_path.kind, ProviderUnavailableKind::NotOnPath);
        assert!(not_on_path.message.contains("在 PATH 中找不到"));

        // On Windows, bare names that already carry `.cmd`/`.exe` must not get double extensions appended.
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
        assert_eq!(error.kind, ProviderUnavailableKind::LaunchFailed);
        assert!(error.message.contains("无法启动"));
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
    }

    /// Verifies Windows `.cmd`/`.bat` shim parsing handles both `%dp0%\...` and `%~dp0...` formats.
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
    }

    /// Verifies `std_command` applies process-wide custom outbound proxy env variables.
    #[test]
    fn std_command_propagates_active_outbound_proxy_env() {
        use crate::http::{OutboundProxyConfig, OutboundProxyMode, configure_outbound_proxy};

        let _ = configure_outbound_proxy(OutboundProxyConfig {
            mode: OutboundProxyMode::Custom,
            custom_url: Some("http://127.0.0.1:7890".into()),
            no_proxy: Some("localhost".into()),
        });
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
        assert!(envs.contains(&("NO_PROXY".to_string(), Some("localhost".to_string()))));
        // Reset global proxy state back to System so other tests in the process stay unaffected.
        let _ = configure_outbound_proxy(OutboundProxyConfig::default());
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

    // Checks whether an OS process with the given PID is currently alive.
    #[allow(unsafe_code)]
    fn is_pid_alive(pid: u32) -> bool {
        #[cfg(windows)]
        {
            use windows_sys::Win32::{
                Foundation::{CloseHandle, STILL_ACTIVE},
                System::Threading::{
                    GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
                },
            };
            // SAFETY: Standard Win32 query handle opened and closed within this helper.
            unsafe {
                let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
                if handle.is_null() {
                    return false;
                }
                let mut exit_code: u32 = 0;
                let ok = GetExitCodeProcess(handle, &raw mut exit_code) != 0;
                CloseHandle(handle);
                ok && exit_code == STILL_ACTIVE as u32
            }
        }
        #[cfg(unix)]
        {
            // SAFETY: Signal 0 only tests process existence without delivering a signal.
            unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
        }
    }

    // Verifies reclaiming managed processes kills both the direct child and its grandchild while leaving external processes untouched.
    #[tokio::test]
    async fn reclaims_managed_child_and_grandchild_without_touching_external_process() {
        let _registry_lock = global_registry_test_lock().lock().await;
        let Ok(node) = process::resolve_executable("node", None, process::native_entry) else {
            return;
        };

        // Spawn an independent external process NOT managed by ManagedChild.
        let mut external_cmd = process::command(&node);
        external_cmd
            .args(["-e", "setInterval(() => {}, 10000);"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut external_child = external_cmd.spawn().unwrap();
        let external_pid = external_child.id().unwrap();

        // Spawn a managed child that immediately spawns a sleeping grandchild and prints its PID.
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

        assert!(is_pid_alive(managed_pid));
        assert!(is_pid_alive(grandchild_pid));
        assert!(is_pid_alive(external_pid));

        let reclaimed = reclaim_all_managed_processes();
        assert!(reclaimed >= 1);

        // Wait briefly for OS termination to complete on both managed child and grandchild.
        let _ = tokio::time::timeout(Duration::from_secs(3), managed.wait()).await;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while is_pid_alive(grandchild_pid) && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }

        assert!(
            !is_pid_alive(managed_pid),
            "managed child {managed_pid} should be terminated"
        );
        assert!(
            !is_pid_alive(grandchild_pid),
            "managed grandchild {grandchild_pid} should be terminated"
        );
        assert!(
            is_pid_alive(external_pid),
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

        assert!(is_pid_alive(child_pid));
        assert!(is_pid_alive(grandchild_pid));

        assert!(guard.terminate_tree());
        let _ = tokio::time::timeout(Duration::from_secs(3), child.wait()).await;
        guard.mark_reaped();

        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while is_pid_alive(grandchild_pid) && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(!is_pid_alive(child_pid));
        assert!(!is_pid_alive(grandchild_pid));
    }
}

mod tools {
    use pamu_provider_api::ToolKind;

    use crate::tools::*;

    /// Verifies that representative tools from all three providers map into the 7 `ToolKind` values.
    #[test]
    fn classifies_all_seven_tool_kinds_consistently() {
        for name in [
            "Bash",
            "shell",
            "execute_command",
            "commandExecution",
            "terminal",
            "run_command",
        ] {
            assert_eq!(
                classify_tool_kind(name),
                ToolKind::Command,
                "failed on {name}"
            );
        }
        for name in ["Read", "View", "NotebookRead", "file_read", "read_file"] {
            assert_eq!(
                classify_tool_kind(name),
                ToolKind::FileRead,
                "failed on {name}"
            );
        }
        for name in [
            "Edit",
            "Write",
            "MultiEdit",
            "NotebookEdit",
            "fileChange",
            "apply_patch",
            "write_file",
            "edit_file",
            "delete",
            "move",
        ] {
            assert_eq!(
                classify_tool_kind(name),
                ToolKind::FileChange,
                "failed on {name}"
            );
        }
        for name in [
            "Grep",
            "Glob",
            "LS",
            "Find",
            "Ripgrep",
            "search",
            "find_files",
            "list_dir",
        ] {
            assert_eq!(
                classify_tool_kind(name),
                ToolKind::Search,
                "failed on {name}"
            );
        }
        for name in [
            "WebSearch",
            "WebFetch",
            "webSearch",
            "fetch",
            "fetch_url",
            "search_web",
        ] {
            assert_eq!(classify_tool_kind(name), ToolKind::Web, "failed on {name}");
        }
        for name in [
            "mcp__github__search_code",
            "mcp_t3_read",
            "mcpToolCall",
            "call_mcp_tool",
        ] {
            assert_eq!(classify_tool_kind(name), ToolKind::Mcp, "failed on {name}");
        }
        for name in [
            "Agent",
            "Task",
            "TodoWrite",
            "Skill",
            "think",
            "switch_mode",
            "unknown_tool",
            "",
        ] {
            assert_eq!(
                classify_tool_kind(name),
                ToolKind::Other,
                "failed on {name}"
            );
        }
    }

    /// Verifies hint resolution prefers MCP and specific tool names over generic protocol kinds.
    #[test]
    fn resolves_kind_with_name_and_protocol_hint() {
        assert_eq!(
            classify_tool_kind_with_hint(Some("mcp__linear__list_issues"), Some("execute")),
            ToolKind::Mcp
        );
        assert_eq!(
            classify_tool_kind_with_hint(Some("custom_tool"), Some("execute")),
            ToolKind::Command
        );
        assert_eq!(
            classify_tool_kind_with_hint(Some("read_file"), Some("other")),
            ToolKind::FileRead
        );
        assert_eq!(
            classify_tool_kind_with_hint(None, Some("fetch")),
            ToolKind::Web
        );
    }

    /// Verifies single-line title compaction collapses newlines and appends an ellipsis past the cap.
    #[test]
    fn compacts_multiline_and_long_titles() {
        assert_eq!(compact_title("echo\n  hello\tworld"), "echo hello world");
        let long = "a".repeat(MAX_TITLE_CHARS + 10);
        let compacted = compact_title(&long);
        assert!(compacted.ends_with("..."));
        assert_eq!(compacted.chars().count(), MAX_TITLE_CHARS + 3);
    }
}

mod http {
    use crate::http::{
        OutboundProxyConfig, OutboundProxyMode, configure_outbound_proxy, current_outbound_proxy,
        shared_http_client, shared_loopback_http_client, shared_no_redirect_http_client,
    };

    /// Verifies custom proxy validation enforces supported schemes, non-empty host, and clean inputs.
    #[test]
    fn validates_outbound_proxy_configurations() {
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
        assert!(
            OutboundProxyConfig {
                mode: OutboundProxyMode::Custom,
                custom_url: Some("   ".into()),
                no_proxy: None,
            }
            .validate()
            .is_err()
        );
        assert!(
            OutboundProxyConfig {
                mode: OutboundProxyMode::Custom,
                custom_url: Some("ftp://127.0.0.1:21".into()),
                no_proxy: None,
            }
            .validate()
            .is_err()
        );
        assert!(
            OutboundProxyConfig {
                mode: OutboundProxyMode::Custom,
                custom_url: Some("http://127.0.0.1:7890\r\nX-Test: 1".into()),
                no_proxy: None,
            }
            .validate()
            .is_err()
        );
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
        assert!(custom_env.contains(&("NO_PROXY", Some("localhost,127.0.0.1".into()))));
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

    /// Verifies custom proxy env overrides clear inherited `NO_PROXY`/`no_proxy` when unset.
    #[test]
    fn custom_proxy_without_no_proxy_clears_inherited_no_proxy_env() {
        let cfg = OutboundProxyConfig {
            mode: OutboundProxyMode::Custom,
            custom_url: Some("http://127.0.0.1:7890".into()),
            no_proxy: None,
        };
        let overrides = cfg.child_env_overrides();
        assert!(overrides.contains(&("HTTP_PROXY", Some("http://127.0.0.1:7890".into()))));
        assert!(overrides.contains(&("NO_PROXY", None)));
        assert!(overrides.contains(&("no_proxy", None)));
    }
}

mod shared_base {
    use std::path::Path;

    use crate::{
        process::{is_semver_at_least, is_windows_apps_dir, parse_semver_tuple},
        reasoning::{
            clamp_reasoning_effort, is_canonical_reasoning_effort, normalize_reasoning_effort,
        },
        sessions::parse_iso8601_ms,
    };

    /// Verifies WindowsApps execution-alias path detection across casing and separators.
    #[test]
    fn detects_windows_apps_execution_alias_directories() {
        assert!(is_windows_apps_dir(Path::new(
            r"C:\Users\dev\AppData\Local\Microsoft\WindowsApps"
        )));
        assert!(is_windows_apps_dir(Path::new(
            "/c/Users/dev/AppData/Local/microsoft/windowsapps"
        )));
        assert!(!is_windows_apps_dir(Path::new(
            r"C:\Users\dev\AppData\Local\Programs\nodejs"
        )));
    }

    /// Verifies shared semver tuple parsing and floor comparison across CLI version formats.
    #[test]
    fn parses_and_compares_semver_tuples() {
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

    /// Verifies `jiff`-backed ISO-8601 parsing handles RFC 3339 offsets and bare UTC timestamps.
    #[test]
    fn parses_iso8601_and_rfc3339_timestamps_via_jiff() {
        assert_eq!(parse_iso8601_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_iso8601_ms("1970-01-01T00:00:01.250Z"), Some(1_250));
        assert_eq!(parse_iso8601_ms("1970-01-01T08:00:00+08:00"), Some(0));
        assert_eq!(parse_iso8601_ms("1970-01-01 00:00:02"), Some(2_000));
        assert_eq!(parse_iso8601_ms("invalid"), None);
    }

    /// Verifies canonical reasoning effort normalization and nearest-level clamping.
    #[test]
    fn normalizes_and_clamps_reasoning_efforts() {
        assert_eq!(
            normalize_reasoning_effort(Some("  HIGH ")),
            Some("high".into())
        );
        assert_eq!(normalize_reasoning_effort(Some("none")), Some("off".into()));
        assert_eq!(normalize_reasoning_effort(Some("   ")), None);
        assert!(is_canonical_reasoning_effort("medium"));
        assert!(!is_canonical_reasoning_effort("turbo"));

        let available = vec!["low".into(), "high".into()];
        assert_eq!(
            clamp_reasoning_effort("medium", &available),
            Some("high".into())
        );
        assert_eq!(
            clamp_reasoning_effort("max", &available),
            Some("high".into())
        );
        assert_eq!(
            clamp_reasoning_effort("low", &available),
            Some("low".into())
        );
    }

    /// Verifies shared path containment validates safe nested relative paths and blocks traversal/symlinks.
    #[test]
    fn enforces_canonical_workspace_containment() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("ws");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let canonical_root = dunce::canonicalize(&workspace).unwrap();

        assert!(crate::path::is_path_within_canonical_root(
            &canonical_root,
            Path::new("nested/file.rs")
        ));
        assert!(!crate::path::is_path_within_canonical_root(
            &canonical_root,
            Path::new("../outside/escape.rs")
        ));
        assert!(!crate::path::is_path_within_canonical_root(
            &canonical_root,
            &outside.join("abs.rs")
        ));
    }

    /// Verifies `read_version_within` classifies timeouts cleanly and terminates the child tree.
    #[tokio::test]
    async fn read_version_within_reaps_timed_out_probe_process() {
        let _registry_lock = super::process_tree::global_registry_test_lock()
            .lock()
            .await;
        let cmd = if cfg!(windows) {
            let mut c = crate::process::command(Path::new("cmd.exe"));
            c.args(["/C", "ping -n 10 127.0.0.1 >nul & rem"]);
            c
        } else {
            let mut c = crate::process::command(Path::new("sh"));
            c.args(["-c", "sleep 10"]);
            c
        };
        let err = crate::process::read_version_within(
            cmd,
            "SlowTool",
            std::time::Duration::from_millis(80),
        )
        .await
        .unwrap_err();
        assert!(
            err.message.contains("超时"),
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
        let Ok(node) =
            crate::process::resolve_executable("node", None, crate::process::native_entry)
        else {
            return;
        };

        let mut loud = crate::process::command(&node);
        loud.args([
            "-e",
            "process.stdout.write('v1.2.3\\n'+'a'.repeat(96*1024));process.stderr.write('b'.repeat(96*1024));",
            "--",
        ]);
        let combined = crate::process::read_version_combined_within(
            loud,
            "LoudTool",
            std::time::Duration::from_secs(3),
        )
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
        let mut hang = crate::process::command(&node);
        hang.arg(&script_path)
            .env("PAMU_TEST_GRAND_PID", &grand_pid_path);
        let err = crate::process::read_version_combined_within(
            hang,
            "SlowTool",
            std::time::Duration::from_millis(250),
        )
        .await
        .unwrap_err();
        assert!(err.message.contains("超时"), "unexpected: {}", err.message);
        if let Ok(raw) = std::fs::read_to_string(&grand_pid_path)
            && let Ok(grand_pid) = raw.trim().parse::<u32>()
        {
            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
            while crate::process::is_process_alive(grand_pid)
                && tokio::time::Instant::now() < deadline
            {
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            assert!(!crate::process::is_process_alive(grand_pid));
        }
    }
}

mod stdio {
    use std::time::Duration;

    use tokio::io::BufReader;

    use crate::stdio::*;

    /// Verifies `read_bounded_line` accepts exact 4 MiB LF/CRLF lines (including split `\r\n` chunk boundaries)
    /// and immediately rejects lines exceeding `MAX_NDJSON_LINE_BYTES` without unbounded allocation.
    #[tokio::test]
    async fn read_bounded_line_enforces_exact_4mib_cap_for_lf_and_crlf() {
        let exact_payload = "a".repeat(MAX_NDJSON_LINE_BYTES);

        // 1. Exact 4 MiB with LF passes cleanly.
        let mut lf_bytes = exact_payload.as_bytes().to_vec();
        lf_bytes.push(b'\n');
        let mut lf_reader = BufReader::with_capacity(4096, lf_bytes.as_slice());
        let lf_line = read_bounded_line(&mut lf_reader, MAX_NDJSON_LINE_BYTES)
            .await
            .unwrap()
            .expect("exact 4 MiB LF line must succeed");
        assert_eq!(lf_line.len(), MAX_NDJSON_LINE_BYTES);
        assert_eq!(
            read_bounded_line(&mut lf_reader, MAX_NDJSON_LINE_BYTES)
                .await
                .unwrap(),
            None
        );

        // 2. Exact 4 MiB with CRLF across tiny chunk capacity (splitting `\r` and `\n`) passes cleanly.
        let mut crlf_bytes = exact_payload.as_bytes().to_vec();
        crlf_bytes.extend_from_slice(b"\r\nnext\n");
        let mut crlf_reader = BufReader::with_capacity(64, crlf_bytes.as_slice());
        let crlf_line = read_bounded_line(&mut crlf_reader, MAX_NDJSON_LINE_BYTES)
            .await
            .unwrap()
            .expect("exact 4 MiB CRLF line must succeed");
        assert_eq!(crlf_line.len(), MAX_NDJSON_LINE_BYTES);
        assert_eq!(
            read_bounded_line(&mut crlf_reader, MAX_NDJSON_LINE_BYTES)
                .await
                .unwrap()
                .as_deref(),
            Some("next")
        );

        // 3. `MAX_NDJSON_LINE_BYTES + 1` bytes with LF is rejected.
        let mut over_lf = vec![b'b'; MAX_NDJSON_LINE_BYTES + 1];
        over_lf.push(b'\n');
        let mut over_reader = BufReader::with_capacity(4096, over_lf.as_slice());
        let err = read_bounded_line(&mut over_reader, MAX_NDJSON_LINE_BYTES)
            .await
            .unwrap_err();
        assert!(matches!(
            err,
            BoundedLineError::LineTooLong {
                limit_bytes: MAX_NDJSON_LINE_BYTES
            }
        ));

        // 4. Unterminated stream exceeding `MAX_NDJSON_LINE_BYTES` rejects at the cap boundary.
        let unterminated = vec![b'c'; MAX_NDJSON_LINE_BYTES + 8192];
        let mut unterminated_reader = BufReader::with_capacity(1024, unterminated.as_slice());
        let err_unterminated = read_bounded_line(&mut unterminated_reader, MAX_NDJSON_LINE_BYTES)
            .await
            .unwrap_err();
        assert!(matches!(
            err_unterminated,
            BoundedLineError::LineTooLong {
                limit_bytes: MAX_NDJSON_LINE_BYTES
            }
        ));
    }

    /// Verifies `StderrRingBuffer` caps storage at 4 KiB trailing bytes, aligns split multi-byte UTF-8
    /// characters on wraparound, and redacts credentials and instance secrets before formatting.
    #[test]
    fn stderr_ring_buffer_retains_trailing_4kib_repairs_utf8_and_redacts_secrets() {
        let mut ring = StderrRingBuffer::default();
        // Prefix > 4 KiB ending with a multi-byte UTF-8 boundary spanning byte 4096, then trailing diagnostics.
        let head = "prefix-old-log ".repeat(300);
        ring.push_bytes(head.as_bytes());
        assert!(ring.is_truncated());
        assert_eq!(ring.snapshot_bytes().len(), MAX_STDERR_RING_BYTES);

        // Split a 3-byte CJK character right across eviction by filling 4095 ASCII + `中` (3 bytes).
        let mut split_ring = StderrRingBuffer::new(16);
        split_ring.push_bytes(b"12345678901234");
        split_ring.push_bytes("中tail".as_bytes());
        assert!(split_ring.is_truncated());
        let formatted_split =
            format_redacted_stderr_bytes(&split_ring.snapshot_bytes(), true, &[], None)
                .expect("split UTF-8 tail must still render cleanly");
        assert!(!formatted_split.contains('\u{FFFD}'));
        assert!(formatted_split.ends_with("tail"));

        let diagnostic_tail = concat!(
            "\nfatal error via https://alice:topsecret@proxy.example.com ",
            "Authorization: Bearer tok-leak-secret-123 ",
            "key=sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456 ",
            "vault=explicit-secret-value tail-marker"
        );
        ring.push_bytes(diagnostic_tail.as_bytes());
        assert_eq!(ring.snapshot_bytes().len(), MAX_STDERR_RING_BYTES);

        let extra_secrets = vec!["explicit-secret-value".to_string()];
        let tail = format_redacted_stderr_bytes(
            &ring.snapshot_bytes(),
            ring.is_truncated(),
            &extra_secrets,
            None,
        )
        .expect("trailing diagnostic stderr must be retained");
        assert!(tail.contains("tail-marker"), "got: {tail}");
        assert!(!tail.contains("topsecret"), "URL password leaked: {tail}");
        assert!(
            !tail.contains("tok-leak-secret-123"),
            "Bearer token leaked: {tail}"
        );
        assert!(!tail.contains("sk-ant-api03"), "API key leaked: {tail}");
        assert!(
            !tail.contains("explicit-secret-value"),
            "explicit secret leaked: {tail}"
        );
    }

    /// Verifies `JsonProcess` rejects > 4 MiB stdout lines and surfaces redacted 4 KiB child stderr on failure.
    #[tokio::test]
    async fn json_process_rejects_oversized_line_and_surfaces_redacted_stderr_on_crash() {
        let _registry_lock = super::process_tree::global_registry_test_lock()
            .lock()
            .await;
        let Ok(node) =
            crate::process::resolve_executable("node", None, crate::process::native_entry)
        else {
            return;
        };

        // Case 1: Child prints a single > 4 MiB stdout JSON line.
        let mut oversized_cmd = crate::process::command(&node);
        oversized_cmd.args([
            "-e",
            "process.stdout.write('{\"text\":\"' + 'x'.repeat(4 * 1024 * 1024 + 32) + '\"}\\n');",
        ]);
        let mut oversized_proc = JsonProcess::spawn(oversized_cmd).unwrap();
        let err = oversized_proc
            .receive::<serde_json::Value>()
            .await
            .unwrap_err();
        assert!(
            err.contains("4194304") && err.contains("单行输出超过"),
            "expected explicit 4 MiB line limit error, got: {err}"
        );
        oversized_proc.close().await;

        // Case 2: Child writes > 4 KiB stderr with a secret at the end and exits before replying.
        let mut crash_cmd = crate::process::command(&node);
        crash_cmd.args([
            "-e",
            "process.stderr.write('noise-'.repeat(1000) + '\\nfatal crash Bearer my-crash-secret marker-tail\\n', () => process.exit(2));",
        ]);
        let mut crash_proc =
            JsonProcess::spawn_with_secrets(crash_cmd, vec!["my-crash-secret".into()]).unwrap();
        assert_eq!(
            crash_proc.receive::<serde_json::Value>().await.unwrap(),
            None
        );
        let formatted = tokio::time::timeout(
            Duration::from_secs(2),
            crash_proc.format_error("child exited unexpectedly"),
        )
        .await
        .unwrap();
        assert!(formatted.contains("marker-tail"), "got: {formatted}");
        assert!(
            !formatted.contains("my-crash-secret"),
            "secret leaked into crash stderr: {formatted}"
        );
        crash_proc.close().await;
    }
}
