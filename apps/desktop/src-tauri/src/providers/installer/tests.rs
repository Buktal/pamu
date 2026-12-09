//! Unit tests for the built-in provider installer (`channels`, `node_check`, `process`, and `progress`).

mod channels_tests {
    use pamu_agent_runtime::host_contracts::BuiltinDriver;

    use super::super::channels::*;

    /// Decodes a UTF-16LE Base64 string back to UTF-8 for verifying PowerShell `-EncodedCommand`.
    fn decode_utf16le_base64(encoded: &str) -> String {
        let table = |c: u8| -> u8 {
            match c {
                b'A'..=b'Z' => c - b'A',
                b'a'..=b'z' => c - b'a' + 26,
                b'0'..=b'9' => c - b'0' + 52,
                b'+' => 62,
                b'/' => 63,
                _ => 0,
            }
        };
        let bytes_in = encoded.as_bytes();
        let mut raw = Vec::new();
        for chunk in bytes_in.chunks(4) {
            let v0 = table(chunk[0]) as u32;
            let v1 = table(chunk[1]) as u32;
            let v2 = table(chunk[2]) as u32;
            let v3 = table(chunk[3]) as u32;
            let n = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
            raw.push(((n >> 16) & 0xff) as u8);
            if chunk[2] != b'=' {
                raw.push(((n >> 8) & 0xff) as u8);
            }
            if chunk[3] != b'=' {
                raw.push((n & 0xff) as u8);
            }
        }
        let units: Vec<u16> = raw
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| u16::from_le_bytes(*pair))
            .collect();
        String::from_utf16(&units).unwrap()
    }

    /// Verifies Unix official install commands download to a temp file (never `curl | sh`) for all 5 built-ins.
    #[test]
    fn builds_unix_official_install_channels_for_all_five_builtins() {
        for platform in [TargetPlatform::MacOs, TargetPlatform::Linux] {
            let claude = build_install_command(BuiltinDriver::Claude, platform);
            assert_eq!(claude.program, "bash");
            assert!(claude.args[1].contains("mktemp"));
            assert!(claude.args[1].contains("https://claude.ai/install.sh"));
            assert!(claude.args[1].contains("rm -f"));
            assert!(!claude.args[1].contains("| bash"));
            assert!(!claude.args[1].contains("| sh"));

            let agy = build_install_command(BuiltinDriver::Antigravity, platform);
            assert!(agy.args[1].contains("https://antigravity.google/cli/install.sh"));
            assert!(agy.args[1].contains("mktemp"));

            let codex = build_install_command(BuiltinDriver::Codex, platform);
            assert!(codex.args[1].contains("https://chatgpt.com/codex/install.sh"));
            assert!(
                codex
                    .env
                    .contains(&("CODEX_NON_INTERACTIVE".into(), "1".into()))
            );

            let opencode = build_install_command(BuiltinDriver::OpenCode, platform);
            assert!(opencode.args[1].contains("https://opencode.ai/install"));
            assert!(opencode.args[1].contains("mktemp"));

            let pi = build_install_command(BuiltinDriver::Pi, platform);
            assert_eq!(pi.program, "npm");
            assert_eq!(
                pi.args,
                vec!["install", "-g", "@earendil-works/pi-coding-agent@latest"]
            );
            assert!(pi.requires_node_npm);
        }
    }

    /// Verifies Windows official install commands use PowerShell `-EncodedCommand` and `npm.cmd` for Pi.
    #[test]
    fn builds_windows_official_install_channels_for_all_five_builtins() {
        let cases = [
            (
                BuiltinDriver::Claude,
                "irm https://claude.ai/install.ps1 | iex",
            ),
            (
                BuiltinDriver::Antigravity,
                "irm https://antigravity.google/cli/install.ps1 | iex",
            ),
            (
                BuiltinDriver::Codex,
                "$env:CODEX_NON_INTERACTIVE = '1'; irm https://chatgpt.com/codex/install.ps1 | iex",
            ),
            (
                BuiltinDriver::OpenCode,
                "irm https://opencode.ai/install.ps1 | iex",
            ),
        ];

        for (driver, expected_ps1) in cases {
            let cmd = build_install_command(driver, TargetPlatform::Windows);
            assert_eq!(cmd.program, "powershell.exe");
            assert_eq!(cmd.args[0], "-NoProfile");
            assert_eq!(cmd.args[1], "-NonInteractive");
            assert_eq!(cmd.args[2], "-ExecutionPolicy");
            assert_eq!(cmd.args[3], "Bypass");
            assert_eq!(cmd.args[4], "-EncodedCommand");
            assert_eq!(decode_utf16le_base64(&cmd.args[5]), expected_ps1);
        }

        let pi = build_install_command(BuiltinDriver::Pi, TargetPlatform::Windows);
        assert_eq!(pi.program, "npm.cmd");
        assert_eq!(
            pi.args,
            vec!["install", "-g", "@earendil-works/pi-coding-agent@latest"]
        );
        assert!(pi.requires_node_npm);
    }

    /// Verifies Codex standalone upgrade anchors `CODEX_INSTALL_DIR`, `CODEX_HOME`, and `CODEX_NON_INTERACTIVE=1`.
    #[test]
    fn builds_codex_standalone_upgrade_anchored_on_both_platforms() {
        let unix = build_codex_standalone_upgrade_command(
            "/home/dev/.local/bin",
            Some("/home/dev/.codex"),
            TargetPlatform::Linux,
        );
        assert_eq!(unix.program, "bash");
        assert!(unix.args[1].contains("https://chatgpt.com/codex/install.sh"));
        assert!(
            unix.env
                .contains(&("CODEX_NON_INTERACTIVE".into(), "1".into()))
        );
        assert!(
            unix.env
                .contains(&("CODEX_INSTALL_DIR".into(), "/home/dev/.local/bin".into()))
        );
        assert!(
            unix.env
                .contains(&("CODEX_HOME".into(), "/home/dev/.codex".into()))
        );

        let win = build_codex_standalone_upgrade_command(
            r"C:\Users\dev's\Programs\OpenAI\Codex\bin",
            Some(r"C:\Users\dev's\.codex"),
            TargetPlatform::Windows,
        );
        assert_eq!(win.program, "powershell.exe");
        let decoded = decode_utf16le_base64(&win.args[5]);
        assert!(decoded.contains("$env:CODEX_NON_INTERACTIVE = '1'"));
        assert!(
            decoded
                .contains(r"$env:CODEX_INSTALL_DIR = 'C:\Users\dev''s\Programs\OpenAI\Codex\bin'")
        );
        assert!(decoded.contains(r"$env:CODEX_HOME = 'C:\Users\dev''s\.codex'"));
    }
}

mod node_check_tests {
    use super::super::node_check::*;

    /// Verifies semver range evaluation across OR, AND, hyphen, caret, tilde, wildcard, and comparison operators.
    #[test]
    fn evaluates_common_npm_engines_node_ranges() {
        let multi = ">=20.19.0 <21 || >=22.12.0";
        assert_eq!(node_range_satisfied(multi, "18.20.8"), Some(false));
        assert_eq!(node_range_satisfied(multi, "v20.18.9"), Some(false));
        assert_eq!(node_range_satisfied(multi, "20.19.0"), Some(true));
        assert_eq!(node_range_satisfied(multi, "21.0.0"), Some(false));
        assert_eq!(node_range_satisfied(multi, "22.12.0"), Some(true));

        assert_eq!(node_range_satisfied(">=20", "20.0.0"), Some(true));
        assert_eq!(node_range_satisfied(">=20", "18.19.0"), Some(false));
        assert_eq!(node_range_satisfied(">= 22.0.0", "22.5.0"), Some(true));
        assert_eq!(node_range_satisfied("^20.19.0", "20.25.0"), Some(true));
        assert_eq!(node_range_satisfied("^20.19.0", "21.0.0"), Some(false));
        assert_eq!(node_range_satisfied("~18.17", "18.17.9"), Some(true));
        assert_eq!(node_range_satisfied("~18.17", "18.18.0"), Some(false));
        assert_eq!(node_range_satisfied("18.x", "18.20.1"), Some(true));
        assert_eq!(node_range_satisfied("18 - 20", "20.9.0"), Some(true));
        assert_eq!(node_range_satisfied("18 - 20", "21.0.0"), Some(false));
        assert_eq!(node_range_satisfied("*", "16.0.0"), Some(true));
        assert_eq!(node_range_satisfied("^0.2.3", "0.3.0"), Some(false));
    }

    /// Verifies pre-flight Node check blocks when version is out of range and fails open on unknown syntax.
    #[test]
    fn blocks_unsatisfied_node_and_fails_open_on_unknown_syntax() {
        let err = evaluate_node_requirement(
            "Pi",
            "@earendil-works/pi-coding-agent",
            Some("1.5.0"),
            ">=22.0.0",
            "v20.11.0",
        )
        .unwrap_err();
        let message = err.format_error("Pi");
        assert!(message.contains("Node.js >=22.0.0"), "{message}");
        assert!(message.contains("v20.11.0"), "{message}");
        assert!(
            message.contains("@earendil-works/pi-coding-agent@1.5.0"),
            "{message}"
        );

        assert!(
            evaluate_node_requirement(
                "Pi",
                "@earendil-works/pi-coding-agent",
                None,
                "node >= 20",
                "18.0.0"
            )
            .is_ok()
        );
        assert!(
            evaluate_node_requirement(
                "Pi",
                "@earendil-works/pi-coding-agent",
                None,
                "lts/* || >=18",
                "20.0.0"
            )
            .is_ok()
        );
    }
}

mod process_tests {
    use pamu_adapter_support::process as support_process;

    use std::{
        sync::{Arc, Mutex},
        time::Duration,
    };

    use tokio::{sync::oneshot, time::timeout};

    use super::super::{channels::CommandSpec, process::*, progress::MAX_LOG_BYTES};

    /// Resolves local `node` executable for deterministic cross-platform subprocess tests.
    fn node_bin() -> String {
        support_process::resolve_executable("node", None, support_process::native_entry)
            .expect("node must be available in test environment")
            .to_string_lossy()
            .into_owned()
    }

    /// Verifies streaming output applies 200-char line truncation, 64 KiB rolling eviction,
    /// 150 ms throttling with final flush, and secret redaction.
    #[tokio::test]
    async fn streams_cleaned_bounded_output_and_scrubs_secrets() {
        let script = r#"
console.log("first-line ANTHROPIC_API_KEY=sk-ant-secretvalue1234567890");
console.log("x".repeat(260));
for (let i = 0; i < 600; i++) {
  console.log(`chunk-${String(i).padStart(4, "0")}-${"z".repeat(120)}`);
}
console.error("final-stderr-line");
"#;
        let spec = CommandSpec {
            program: node_bin(),
            args: vec!["-e".into(), script.into()],
            env: Vec::new(),
            prepend_path_dir: None,
            display_summary: "fake output test".into(),
            requires_node_npm: false,
        };
        let collector = Arc::new(Mutex::new(StreamCollector::new(
            MAX_LOG_BYTES,
            Duration::from_millis(150),
        )));
        let emitted = Arc::new(Mutex::new(Vec::<String>::new()));
        let emitted_sink = emitted.clone();
        let (_tx, rx) = oneshot::channel();

        let outcome = run_managed_command(
            &spec,
            ProcessRunConfig {
                timeout: Duration::from_secs(15),
                throttle_interval: Duration::from_millis(150),
                max_log_bytes: MAX_LOG_BYTES,
                extra_secrets: Vec::new(),
            },
            rx,
            collector.clone(),
            Arc::new(move |line| emitted_sink.lock().unwrap().push(line)),
        )
        .await;

        assert_eq!(outcome, ProcessOutcome::Succeeded);

        let guard = collector.lock().unwrap();
        assert!(guard.logs.is_truncated(), "600+ lines should exceed 64 KiB");
        assert!(guard.logs.total_bytes() <= MAX_LOG_BYTES);
        for line in guard.logs.lines() {
            assert!(
                line.chars().count() <= 200,
                "line exceeded 200 chars: {line}"
            );
            assert!(!line.contains("sk-ant-secretvalue1234567890"));
        }

        let events = emitted.lock().unwrap();
        assert!(!events.is_empty());
        assert!(
            events.len() < 100,
            "150 ms throttle must coalesce 600+ rapid lines (got {})",
            events.len()
        );
        assert!(
            events
                .iter()
                .all(|l| !l.contains("sk-ant-secretvalue1234567890"))
        );
    }

    /// Verifies cancelling an active command terminates both the direct child and its grandchild process.
    #[tokio::test]
    async fn cancel_terminates_entire_process_tree_leaving_zero_orphans() {
        let script = r#"
const { spawn } = require("node:child_process");
const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 30000);"], { stdio: "ignore" });
console.log("PIDS:" + process.pid + ":" + grand.pid);
setInterval(() => {}, 30000);
"#;
        let spec = CommandSpec {
            program: node_bin(),
            args: vec!["-e".into(), script.into()],
            env: Vec::new(),
            prepend_path_dir: None,
            display_summary: "cancel tree test".into(),
            requires_node_npm: false,
        };
        let collector = Arc::new(Mutex::new(StreamCollector::new(
            MAX_LOG_BYTES,
            Duration::from_millis(10),
        )));
        let (pids_tx, pids_rx) = oneshot::channel::<(u32, u32)>();
        let pids_tx = Arc::new(Mutex::new(Some(pids_tx)));
        let (cancel_tx, cancel_rx) = oneshot::channel();

        let task = tokio::spawn(async move {
            run_managed_command(
                &spec,
                ProcessRunConfig {
                    timeout: Duration::from_secs(30),
                    throttle_interval: Duration::from_millis(10),
                    max_log_bytes: MAX_LOG_BYTES,
                    extra_secrets: Vec::new(),
                },
                cancel_rx,
                collector,
                Arc::new(move |line| {
                    if let Some(rest) = line.strip_prefix("PIDS:") {
                        let mut parts = rest.split(':');
                        if let (Some(p1), Some(p2)) = (parts.next(), parts.next())
                            && let (Ok(child_pid), Ok(grand_pid)) =
                                (p1.parse::<u32>(), p2.parse::<u32>())
                            && let Some(tx) = pids_tx.lock().unwrap().take()
                        {
                            let _ = tx.send((child_pid, grand_pid));
                        }
                    }
                }),
            )
            .await
        });

        let (child_pid, grand_pid) = timeout(Duration::from_secs(5), pids_rx)
            .await
            .expect("timed out waiting for spawned PIDs")
            .unwrap();
        assert!(is_pid_alive(child_pid));
        assert!(is_pid_alive(grand_pid));

        // Cancel mid-flight and confirm prompt process-tree cleanup.
        let _ = cancel_tx.send(());
        let outcome = timeout(Duration::from_secs(5), task)
            .await
            .expect("cancel did not settle promptly")
            .unwrap();
        assert_eq!(outcome, ProcessOutcome::Cancelled);

        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while (is_pid_alive(child_pid) || is_pid_alive(grand_pid))
            && tokio::time::Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(!is_pid_alive(child_pid), "child {child_pid} leaked");
        assert!(!is_pid_alive(grand_pid), "grandchild {grand_pid} leaked");
    }

    /// Verifies exceeding the operation timeout kills both child and grandchild and returns `TimedOut`.
    #[tokio::test]
    async fn timeout_kills_entire_process_tree_and_returns_timed_out() {
        let script = r#"
const { spawn } = require("node:child_process");
const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 30000);"], { stdio: "ignore" });
console.log("PIDS:" + process.pid + ":" + grand.pid);
setInterval(() => {}, 30000);
"#;
        let spec = CommandSpec {
            program: node_bin(),
            args: vec!["-e".into(), script.into()],
            env: Vec::new(),
            prepend_path_dir: None,
            display_summary: "timeout tree test".into(),
            requires_node_npm: false,
        };
        let collector = Arc::new(Mutex::new(StreamCollector::new(
            MAX_LOG_BYTES,
            Duration::from_millis(10),
        )));
        let pids = Arc::new(Mutex::new(None::<(u32, u32)>));
        let pids_sink = pids.clone();
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let started = std::time::Instant::now();

        let outcome = run_managed_command(
            &spec,
            ProcessRunConfig {
                timeout: Duration::from_millis(600),
                throttle_interval: Duration::from_millis(10),
                max_log_bytes: MAX_LOG_BYTES,
                extra_secrets: Vec::new(),
            },
            cancel_rx,
            collector,
            Arc::new(move |line| {
                if let Some(rest) = line.strip_prefix("PIDS:") {
                    let mut parts = rest.split(':');
                    if let (Some(p1), Some(p2)) = (parts.next(), parts.next())
                        && let (Ok(c), Ok(g)) = (p1.parse::<u32>(), p2.parse::<u32>())
                    {
                        *pids_sink.lock().unwrap() = Some((c, g));
                    }
                }
            }),
        )
        .await;

        assert_eq!(
            outcome,
            ProcessOutcome::TimedOut {
                limit: Duration::from_millis(600)
            }
        );
        assert!(started.elapsed() < Duration::from_secs(5));

        let captured_pids = *pids.lock().unwrap();
        if let Some((child_pid, grand_pid)) = captured_pids {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
            while (is_pid_alive(child_pid) || is_pid_alive(grand_pid))
                && tokio::time::Instant::now() < deadline
            {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            assert!(
                !is_pid_alive(child_pid),
                "timed-out child {child_pid} leaked"
            );
            assert!(
                !is_pid_alive(grand_pid),
                "timed-out grandchild {grand_pid} leaked"
            );
        }
    }
}

mod progress_tests {
    use pamu_agent_runtime::REDACTED_MARKER;

    use std::time::{Duration, Instant};

    use super::super::progress::*;

    /// Verifies ANSI/OSC stripping, redraw frame extraction, spinner-only filtering, and exact 200-char cap.
    #[test]
    fn cleans_ansi_redraw_lines_and_enforces_200_char_cap() {
        assert_eq!(
            clean_progress_line("\x1b[1;32m==>\x1b[0m [4/5] Installing\t pkg  ", &[]),
            Some("==> [4/5] Installing  pkg".to_string())
        );
        assert_eq!(clean_progress_line("\x1b]0;title\x07\x1b[2K   ", &[]), None);
        assert_eq!(
            clean_progress_line(
                "\x1b[?25l◒  Upgrading\x1b[999D\x1b[J◐  Upgrading\x1b[1G\x1b[2K◓  Upgrading\x1b[2K",
                &[]
            ),
            Some("◓  Upgrading".to_string())
        );
        assert_eq!(clean_progress_line("│ ⠋ ⠙ ⠹", &[]), None);
        assert_eq!(
            clean_progress_line("└  完成安装", &[]),
            Some("└  完成安装".to_string())
        );

        // Exactly at 200 Unicode characters stays intact.
        let exact = "中".repeat(MAX_LINE_CHARS);
        assert_eq!(
            clean_progress_line(&exact, &[]).unwrap().chars().count(),
            MAX_LINE_CHARS
        );

        // Over 200 Unicode characters truncates strictly to 200 chars ending with ellipsis.
        let over = "下".repeat(MAX_LINE_CHARS + 25);
        let cleaned = clean_progress_line(&over, &[]).unwrap();
        assert_eq!(cleaned.chars().count(), MAX_LINE_CHARS);
        assert!(cleaned.ends_with('…'));
    }

    /// Verifies sensitive API keys, Bearer headers, URL credentials, and explicit secrets are redacted.
    #[test]
    fn scrubs_sensitive_tokens_and_explicit_secrets() {
        let line = "GET https://alice:superpass123@proxy.local Authorization: Bearer tok_secret_987654321 ANTHROPIC_API_KEY=sk-ant-1234567890abcdef custom=my-vault-value";
        let scrubbed = clean_progress_line(line, &["my-vault-value".to_string()]).unwrap();
        assert!(!scrubbed.contains("superpass123"), "{scrubbed}");
        assert!(!scrubbed.contains("tok_secret_987654321"), "{scrubbed}");
        assert!(!scrubbed.contains("sk-ant-1234567890abcdef"), "{scrubbed}");
        assert!(!scrubbed.contains("my-vault-value"), "{scrubbed}");
        assert!(scrubbed.contains(REDACTED_MARKER), "{scrubbed}");
    }

    /// Verifies the rolling log buffer holds up to exactly 64 KiB and evicts oldest lines on overflow.
    #[test]
    fn rolling_log_buffer_enforces_exact_64kib_bound_and_evicts_oldest() {
        let mut buffer = RollingLogBuffer::default();
        let line_64 = "a".repeat(64);
        // 1024 * 64 bytes = 65_536 bytes (exact 64 KiB cap).
        for i in 0..1024 {
            let line = format!("{i:04}{}", &line_64[4..]);
            assert_eq!(line.len(), 64);
            buffer.push(line);
        }
        assert_eq!(buffer.total_bytes(), MAX_LOG_BYTES);
        assert!(!buffer.is_truncated());
        assert_eq!(buffer.lines().len(), 1024);
        assert!(buffer.lines()[0].starts_with("0000"));

        // Pushing one more 64-byte line triggers eviction of the oldest line (`0000...`).
        buffer.push(format!("1024{}", &line_64[4..]));
        assert!(buffer.is_truncated());
        assert_eq!(buffer.total_bytes(), MAX_LOG_BYTES);
        assert_eq!(buffer.lines().len(), 1024);
        assert!(buffer.lines()[0].starts_with("0001"));
        assert!(buffer.lines().last().unwrap().starts_with("1024"));
    }

    /// Verifies 150 ms output throttling coalesces bursts and flushes the final held line cleanly.
    #[test]
    fn throttle_coalesces_within_150ms_and_flushes_trailing_line() {
        let mut throttle = OutputThrottle::new(OUTPUT_THROTTLE);
        let t0 = Instant::now();
        assert_eq!(
            throttle.offer_at("line-1".into(), t0),
            Some("line-1".into())
        );
        assert_eq!(
            throttle.offer_at("line-2".into(), t0 + Duration::from_millis(40)),
            None
        );
        assert_eq!(
            throttle.offer_at("line-3".into(), t0 + Duration::from_millis(100)),
            None
        );
        assert_eq!(
            throttle.offer_at("line-4".into(), t0 + Duration::from_millis(150)),
            Some("line-4".into())
        );
        assert_eq!(
            throttle.offer_at("line-5".into(), t0 + Duration::from_millis(200)),
            None
        );
        assert_eq!(throttle.flush(), Some("line-5".into()));
        assert_eq!(throttle.flush(), None);
    }
}
