//! Unit tests for shared adapter failure classification, tool presentation, workspace containment,
//! reasoning effort helpers, and bounded NDJSON stdio transport.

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
        assert_eq!(parse_rfc3339_utc_ms("2026-02-30T12:00:00Z"), None);
    }

    /// Verifies human-readable reset times (local tz vs explicit UTC), UTF-8 safety, and compound relative durations.
    #[test]
    fn extracts_rate_limit_timing_for_dates_and_compound_durations() {
        let (utc_reset_ms, _) =
            extract_rate_limit_timing("Rate limited. Try again at Dec 7, 2026, 3:45 PM UTC.", None);
        assert_eq!(utc_reset_ms, Some(1_796_658_300_000));

        let expected_local_ms = jiff::tz::TimeZone::system()
            .to_ambiguous_timestamp(jiff::civil::date(2026, 12, 7).at(15, 45, 0, 0))
            .compatible()
            .expect("valid local datetime")
            .as_millisecond();
        let (local_reset_ms, _) =
            extract_rate_limit_timing("Rate limited. Try again at Dec 7, 2026, 3:45 PM.", None);
        assert_eq!(local_reset_ms, Some(expected_local_ms));

        let (upper_ms, _) =
            extract_rate_limit_timing("LIMIT HIT. TRY AGAIN AT 2026-12-07 15:45 UTC.", None);
        assert_eq!(upper_ms, Some(1_796_658_300_000));
        let (iso_dot_ms, _) =
            extract_rate_limit_timing("Quota resets at 2026-12-07T15:45:00Z.", None);
        assert_eq!(iso_dot_ms, Some(1_796_658_300_000));
        let (iso_space_ms, _) =
            extract_rate_limit_timing("Quota resets at 2026-12-07 15:45:00Z.", None);
        assert_eq!(iso_space_ms, Some(1_796_658_300_000));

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
        assert_eq!(retry_after_word, Some(120_000));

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

mod tools {
    use crate::tools::*;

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

mod shared_base {
    use std::path::Path;

    use crate::{
        reasoning::{
            clamp_reasoning_effort, is_canonical_reasoning_effort, normalize_reasoning_effort,
        },
        sessions::parse_iso8601_ms,
    };

    /// Verifies `jiff`-backed ISO-8601 parsing handles RFC 3339 offsets and bare UTC timestamps.
    #[test]
    fn parses_iso8601_and_rfc3339_timestamps_via_jiff() {
        assert_eq!(parse_iso8601_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_iso8601_ms("1970-01-01T00:00:01.250Z"), Some(1_250));
        assert_eq!(parse_iso8601_ms("1970-01-01T08:00:00+08:00"), Some(0));
        assert_eq!(parse_iso8601_ms("1970-01-01 00:00:02"), Some(2_000));
        assert_eq!(parse_iso8601_ms("invalid"), None);
        // Unified quota-reset parser must reject small integers (like HTTP 429 or relative seconds)
        // while normalizing modern Unix seconds, Unix ms, and ISO-8601 strings.
        assert_eq!(
            crate::sessions::parse_quota_reset_ms(Some(&serde_json::json!(429))),
            None
        );
        assert_eq!(
            crate::sessions::parse_quota_reset_ms(Some(&serde_json::json!(60))),
            None
        );
        assert_eq!(
            crate::sessions::parse_quota_reset_ms(Some(&serde_json::json!(0))),
            None
        );
        assert_eq!(
            crate::sessions::parse_quota_reset_ms(Some(&serde_json::json!(1_740_000_000))),
            Some(1_740_000_000_000)
        );
        assert_eq!(
            crate::sessions::parse_quota_reset_ms(Some(&serde_json::json!(1_740_000_000_123_i64))),
            Some(1_740_000_000_123)
        );
        assert_eq!(
            crate::sessions::parse_quota_reset_ms(Some(&serde_json::json!("2026-04-01T12:00:00Z"))),
            parse_iso8601_ms("2026-04-01T12:00:00Z")
        );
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

        assert!(crate::policy::is_path_within_canonical_root(
            &canonical_root,
            Path::new("nested/file.rs")
        ));
        assert!(!crate::policy::is_path_within_canonical_root(
            &canonical_root,
            Path::new("../outside/escape.rs")
        ));
        assert!(!crate::policy::is_path_within_canonical_root(
            &canonical_root,
            &outside.join("abs.rs")
        ));
    }
}

mod stdio {
    use std::time::Duration;

    use std::{
        io,
        pin::Pin,
        sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        },
        task::{Context, Poll},
    };

    use tokio::io::{AsyncRead, ReadBuf};

    use crate::stdio::*;

    /// Custom chunked `AsyncRead` pipe that emits `chunks[0..pause_after]`, pauses until `released`
    /// flips true, and then yields the remaining chunks to exercise cancel-safety across `tokio::select!`.
    struct PausedChunkReader {
        chunks: Vec<Vec<u8>>,
        index: usize,
        pause_after: usize,
        released: Arc<AtomicBool>,
        paused_notify: Arc<tokio::sync::Notify>,
        waker: Option<std::task::Waker>,
    }

    impl AsyncRead for PausedChunkReader {
        fn poll_read(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &mut ReadBuf<'_>,
        ) -> Poll<io::Result<()>> {
            if self.index >= self.chunks.len() {
                return Poll::Ready(Ok(()));
            }
            if self.index == self.pause_after && !self.released.load(Ordering::Acquire) {
                self.waker = Some(cx.waker().clone());
                self.paused_notify.notify_one();
                return Poll::Pending;
            }
            let chunk = &self.chunks[self.index];
            let take = chunk.len().min(buf.remaining());
            buf.put_slice(&chunk[..take]);
            if take == chunk.len() {
                self.index += 1;
            } else {
                let index = self.index;
                let rest = chunk[take..].to_vec();
                self.chunks[index] = rest;
            }
            Poll::Ready(Ok(()))
        }
    }

    /// Verifies `BoundedLineReader` preserves partial >16 KiB JSON frames across `tokio::select!` cancellation.
    #[tokio::test]
    async fn bounded_line_reader_is_cancel_safe_across_select_mid_large_frame() {
        let payload = "x".repeat(20 * 1024);
        let expected = format!("{{\"kind\":\"delta\",\"text\":\"{payload}\"}}");
        let full_bytes = format!("{expected}\n").into_bytes();
        let chunks: Vec<Vec<u8>> = full_bytes.chunks(4096).map(ToOwned::to_owned).collect();
        assert!(chunks.len() >= 5);

        let released = Arc::new(AtomicBool::new(false));
        let paused_notify = Arc::new(tokio::sync::Notify::new());
        let reader_stream = PausedChunkReader {
            chunks,
            index: 0,
            pause_after: 3,
            released: Arc::clone(&released),
            paused_notify: Arc::clone(&paused_notify),
            waker: None,
        };
        let mut reader = BoundedLineReader::new(reader_stream, MAX_NDJSON_LINE_BYTES);

        let cancelled = tokio::select! {
            biased;
            _ = paused_notify.notified() => true,
            _ = reader.next_line() => false,
        };
        assert!(
            cancelled,
            "select! must cancel next_line mid-frame when sibling branch completes"
        );

        released.store(true, Ordering::Release);
        let recovered = reader
            .next_line()
            .await
            .expect("resumed read must succeed")
            .expect("complete JSON line must arrive intact");
        assert_eq!(recovered, expected);
        let parsed: serde_json::Value = serde_json::from_str(&recovered).unwrap();
        assert_eq!(parsed["text"].as_str().unwrap().len(), 20 * 1024);
        assert_eq!(reader.next_line().await.unwrap(), None);
    }

    /// Verifies `BoundedLineReader` accepts exact `max_bytes` LF/CRLF/EOF lines (including split `\r\n`)
    /// and rejects `max_bytes + 1` lines with `BoundedLineError::LineTooLong`.
    #[tokio::test]
    async fn bounded_line_reader_enforces_exact_4mib_cap_for_lf_crlf_and_eof() {
        let exact_payload = "a".repeat(MAX_NDJSON_LINE_BYTES);

        let mut lf_bytes = exact_payload.as_bytes().to_vec();
        lf_bytes.push(b'\n');
        let mut lf_reader = BoundedLineReader::new(lf_bytes.as_slice(), MAX_NDJSON_LINE_BYTES);
        let lf_line = lf_reader
            .next_line()
            .await
            .unwrap()
            .expect("exact 4 MiB LF line must succeed");
        assert_eq!(lf_line.len(), MAX_NDJSON_LINE_BYTES);
        assert_eq!(lf_reader.next_line().await.unwrap(), None);

        let mut crlf_bytes = exact_payload.as_bytes().to_vec();
        crlf_bytes.extend_from_slice(b"\r\nnext");
        let mut crlf_reader = BoundedLineReader::new(crlf_bytes.as_slice(), MAX_NDJSON_LINE_BYTES);
        let crlf_line = crlf_reader
            .next_line()
            .await
            .unwrap()
            .expect("exact 4 MiB CRLF line must succeed");
        assert_eq!(crlf_line.len(), MAX_NDJSON_LINE_BYTES);
        assert_eq!(
            crlf_reader.next_line().await.unwrap().as_deref(),
            Some("next")
        );

        let mut over_lf = vec![b'b'; MAX_NDJSON_LINE_BYTES + 1];
        over_lf.push(b'\n');
        let mut over_reader = BoundedLineReader::new(over_lf.as_slice(), MAX_NDJSON_LINE_BYTES);
        let err = over_reader.next_line().await.unwrap_err();
        assert!(matches!(
            err,
            BoundedLineError::LineTooLong {
                limit_bytes: MAX_NDJSON_LINE_BYTES
            }
        ));

        let unterminated = vec![b'c'; MAX_NDJSON_LINE_BYTES + 8192];
        let mut unterminated_reader =
            BoundedLineReader::new(unterminated.as_slice(), MAX_NDJSON_LINE_BYTES);
        let err_unterminated = unterminated_reader.next_line().await.unwrap_err();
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
        let head = "prefix-old-log ".repeat(300);
        ring.push_bytes(head.as_bytes());
        assert!(ring.is_truncated());
        assert_eq!(ring.snapshot_bytes().len(), MAX_STDERR_RING_BYTES);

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
        let Ok(node) = pamu_platform::process::resolve_executable(
            "node",
            None,
            pamu_platform::process::native_entry,
        ) else {
            return;
        };

        let mut oversized_cmd = pamu_platform::process::command(&node);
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
            err.contains("4194304") && err.contains("output line exceeded"),
            "expected explicit 4 MiB line limit error, got: {err}"
        );
        oversized_proc.close().await;

        let mut crash_cmd = pamu_platform::process::command(&node);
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

    /// Verifies `JsonProcess::receive_raw` returns malformed-JSON decode errors immediately without
    /// parking on stderr so sibling `tokio::select!` branches never swallow protocol errors.
    #[tokio::test]
    async fn receive_raw_returns_malformed_json_error_immediately_without_stderr_wait() {
        let Ok(node) = pamu_platform::process::resolve_executable(
            "node",
            None,
            pamu_platform::process::native_entry,
        ) else {
            return;
        };
        let mut cmd = pamu_platform::process::command(&node);
        cmd.args([
            "-e",
            "process.stdout.write('{not-json\\n'); setTimeout(() => {}, 5000);",
        ]);
        let mut proc = JsonProcess::spawn(cmd).unwrap();
        let err = tokio::time::timeout(
            Duration::from_secs(2),
            proc.receive_raw::<serde_json::Value>(),
        )
        .await
        .expect("receive_raw must not park waiting for live child stderr")
        .unwrap_err();
        assert!(err.contains("Malformed provider event"), "got: {err}");
        proc.close().await;
    }
}

mod shared_deep_modules {
    use std::path::PathBuf;

    use pamu_provider_api::{CustomModelConfig, ModelInfo, PermissionMode, SubagentStatus};
    use uuid::Uuid;

    use crate::{
        models::merge_custom_models,
        policy::{PermissionDecision, PermissionGate, ToolAccessKind, WorkspaceScope},
        subagents::{SubagentEntry, SubagentRegistry},
    };

    /// Verifies `merge_custom_models` deduplicates case-insensitively and ignores blank or `default` entries.
    #[test]
    fn merge_custom_models_deduplicates_and_skips_reserved_entries() {
        let mut models = vec![ModelInfo {
            id: "claude-sonnet-4-6".into(),
            display_name: "Claude Sonnet".into(),
            description: None,
            supports_vision: true,
            effort_levels: vec!["high".into()],
            default_effort: Some("high".into()),
            context_window: None,
        }];
        merge_custom_models(
            &mut models,
            &[
                CustomModelConfig {
                    id: "CLAUDE-SONNET-4-6".into(),
                    ..Default::default()
                },
                CustomModelConfig {
                    id: " default ".into(),
                    ..Default::default()
                },
                CustomModelConfig {
                    id: "  ".into(),
                    ..Default::default()
                },
                CustomModelConfig {
                    id: "custom-model-a".into(),
                    display_name: Some("Custom Model A".into()),
                    supports_vision: true,
                    effort_levels: vec!["LOW".into(), "high".into(), "low".into()],
                    default_effort: Some("HIGH".into()),
                },
                CustomModelConfig {
                    id: "CUSTOM-MODEL-A".into(),
                    ..Default::default()
                },
            ],
        );
        let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["claude-sonnet-4-6", "custom-model-a"]);
        assert_eq!(models[1].display_name, "Custom Model A");
        assert!(models[1].supports_vision);
        assert_eq!(models[1].effort_levels, vec!["low", "high"]);
        assert_eq!(models[1].default_effort.as_deref(), Some("high"));
    }

    /// Verifies `PermissionGate` enforces all four `PermissionMode` tiers and workspace bounds.
    #[test]
    fn permission_gate_enforces_modes_and_workspace_containment() {
        let dir = tempfile::tempdir().unwrap();
        let inside = dir.path().join("src/main.rs");
        let outside = dir.path().join("../escape.rs");

        let read_only =
            PermissionGate::new(PermissionMode::ReadOnly, WorkspaceScope::Local(dir.path()));
        assert_eq!(
            read_only.evaluate(ToolAccessKind::ReadOnly, &[]),
            PermissionDecision::AutoAllow
        );
        assert!(matches!(
            read_only.evaluate(ToolAccessKind::FileMutation, std::slice::from_ref(&inside)),
            PermissionDecision::HardReject(_)
        ));

        let auto_edit =
            PermissionGate::new(PermissionMode::AutoEdit, WorkspaceScope::Local(dir.path()));
        assert_eq!(
            auto_edit.evaluate(ToolAccessKind::FileMutation, std::slice::from_ref(&inside)),
            PermissionDecision::AutoAllow
        );
        assert_eq!(
            auto_edit.evaluate(ToolAccessKind::FileMutation, &[outside]),
            PermissionDecision::PromptUser
        );
        assert_eq!(
            auto_edit.evaluate(ToolAccessKind::Other, &[inside]),
            PermissionDecision::PromptUser
        );

        let remote_root = PathBuf::from("/srv/repo");
        let remote_auto = PermissionGate::new(
            PermissionMode::AutoEdit,
            WorkspaceScope::Remote(&remote_root),
        );
        assert_eq!(
            remote_auto.evaluate(
                ToolAccessKind::FileMutation,
                &[PathBuf::from("/srv/repo/src/app.ts")]
            ),
            PermissionDecision::AutoAllow
        );
        assert_eq!(
            remote_auto.evaluate(
                ToolAccessKind::FileMutation,
                &[PathBuf::from("/srv/repo/../etc/passwd")]
            ),
            PermissionDecision::PromptUser
        );
    }

    /// Verifies `SubagentRegistry::finish_turn` prunes settled entries in FIFO order when exceeding
    /// the configured ceiling while preserving active subagents and interaction transitions.
    #[test]
    fn subagent_registry_prunes_settled_history_in_fifo_order_across_turns() {
        let mut registry: SubagentRegistry<()> = SubagentRegistry::new(3);
        let turn_id = Uuid::new_v4();

        for idx in 1..=5 {
            let id = format!("sub-{idx}");
            let entry = registry.get_or_insert_with(id.clone(), |native_id| SubagentEntry {
                native_subagent_id: native_id.to_string(),
                parent_tool_call_id: None,
                name: format!("Agent {idx}"),
                role: Some("worker".into()),
                task_title: None,
                prompt_preview: None,
                status: SubagentStatus::Running,
                has_detailed_stream: true,
                current_step_summary: None,
                error: None,
                extra: (),
            });
            // Leave sub-2 active across turns to verify active entries are never evicted.
            if idx != 2 {
                entry.status = SubagentStatus::Completed;
            }
            registry.finish_turn();
        }

        assert_eq!(registry.len(), 3);
        assert!(
            !registry.contains("sub-1"),
            "oldest settled sub-1 must be pruned"
        );
        assert!(registry.contains("sub-2"), "active sub-2 must be preserved");
        assert!(
            !registry.contains("sub-3"),
            "second oldest settled sub-3 must be pruned"
        );
        assert!(registry.contains("sub-4"));
        assert!(registry.contains("sub-5"));

        // Verify interaction bubbling transitions Running -> Waiting -> Running.
        let req_id = Uuid::new_v4();
        let (origin, waiting) = registry
            .begin_interaction(turn_id, "sub-2", req_id)
            .expect("active sub-2 must accept interaction");
        assert_eq!(origin.subagent_id, "sub-2");
        assert!(matches!(
            waiting,
            pamu_provider_api::ProviderEvent::SubagentLifecycle { update, .. }
                if update.status == SubagentStatus::Waiting
        ));
        let resumed = registry
            .end_interaction(turn_id, req_id)
            .expect("ending interaction must resume waiting subagent");
        assert!(matches!(
            resumed,
            pamu_provider_api::ProviderEvent::SubagentLifecycle { update, .. }
                if update.status == SubagentStatus::Running
        ));
    }

    /// Verifies `SubagentRegistry` evicts settled entries immediately on insert without waiting for
    /// `finish_turn` and enforces `max_total` even when leaked active subagents never terminate.
    #[test]
    fn subagent_registry_caps_settled_on_insert_and_bounds_leaked_active_entries() {
        let mut registry: SubagentRegistry<()> = SubagentRegistry::with_limits(2, 4);
        let turn_id = Uuid::new_v4();
        let make = |native_id: &str| SubagentEntry {
            native_subagent_id: native_id.to_string(),
            parent_tool_call_id: None,
            name: native_id.to_string(),
            role: None,
            task_title: None,
            prompt_preview: None,
            status: SubagentStatus::Running,
            has_detailed_stream: false,
            current_step_summary: None,
            error: None,
            extra: (),
        };

        // Settled subagents inside a single turn are evicted at insert time (never waiting for finish_turn).
        for idx in 1..=5 {
            let entry = registry.get_or_insert_with(format!("done-{idx}"), make);
            entry.status = SubagentStatus::Completed;
            assert!(registry.len() <= 2);
        }
        assert_eq!(registry.len(), 2);
        assert!(!registry.contains("done-1"));
        assert!(!registry.contains("done-3"));
        assert!(registry.contains("done-4"));
        assert!(registry.contains("done-5"));

        // Leaked active subagents missing terminal events hit `max_total` and evict the oldest active entry.
        let mut leaked: SubagentRegistry<()> = SubagentRegistry::with_limits(2, 4);
        for idx in 1..=4 {
            leaked.get_or_insert_with(format!("active-{idx}"), make);
        }
        assert_eq!(leaked.len(), 4);
        let leaked_req = Uuid::new_v4();
        assert!(
            leaked
                .begin_interaction(turn_id, "active-1", leaked_req)
                .is_some()
        );

        leaked.get_or_insert_with("active-5".into(), make);
        assert_eq!(leaked.len(), 4);
        assert!(
            !leaked.contains("active-1"),
            "oldest leaked active subagent must be evicted at max_total"
        );
        assert!(leaked.contains("active-5"));
        assert!(
            leaked.end_interaction(turn_id, leaked_req).is_none(),
            "interaction mapping for evicted subagent must be purged"
        );
    }

    /// Verifies `TextTrack` and `TurnDriver::push_text` bound retained prefix memory at
    /// `MAX_TEXT_BLOCK_TRACK_BYTES` (64 KiB) while accurately reconciling cumulative snapshots past the cap.
    #[test]
    fn text_track_and_turn_driver_bound_prefix_memory_and_reconcile_past_cap() {
        use crate::turn::{MAX_TEXT_BLOCK_TRACK_BYTES, TextTrack, TurnDriver};

        let mut track = TextTrack::new();
        let chunk_a = "a".repeat(40 * 1024);
        let chunk_b = "b".repeat(40 * 1024);
        assert_eq!(track.reconcile(&chunk_a, true), chunk_a.as_str());
        assert_eq!(track.reconcile(&chunk_b, true), chunk_b.as_str());
        assert_eq!(track.emitted_bytes(), 80 * 1024);
        assert_eq!(track.prefix().len(), MAX_TEXT_BLOCK_TRACK_BYTES);

        // Cumulative snapshot matching everything emitted so far yields empty diff;
        // extending past 80 KiB returns only the unseen tail without re-emitting earlier text.
        let mut cumulative = format!("{chunk_a}{chunk_b}");
        assert_eq!(track.reconcile(&cumulative, false), "");
        cumulative.push_str("tail-after-cap");
        assert_eq!(track.reconcile(&cumulative, false), "tail-after-cap");
        assert_eq!(track.prefix().len(), MAX_TEXT_BLOCK_TRACK_BYTES);

        // Verify `TurnDriver::push_text` enforces the same dedup semantics end to end.
        let mut driver = TurnDriver::<()>::new(Uuid::new_v4());
        assert!(driver.push_text("b0", &chunk_a, true).is_some());
        assert!(driver.push_text("b0", &chunk_b, true).is_some());
        assert!(
            driver
                .push_text("b0", &format!("{chunk_a}{chunk_b}"), false)
                .is_none()
        );
        assert!(matches!(
            driver.push_text("b0", &cumulative, false),
            Some(pamu_provider_api::ProviderEvent::TextDelta { text, .. }) if text == "tail-after-cap"
        ));
    }

    /// Verifies `SubagentRegistry` evicts bursts of settled entries down to `max_history` on insert
    /// and enforces the 256-entry `MAX_SUBAGENT_INTERACTIONS` cap cleanly at and over the limit.
    #[test]
    fn subagent_registry_evicts_settled_burst_and_caps_interactions() {
        use crate::subagents::MAX_SUBAGENT_INTERACTIONS;

        let mut registry: SubagentRegistry<()> = SubagentRegistry::with_limits(2, 6);
        let turn_id = Uuid::new_v4();
        let make = |native_id: &str| SubagentEntry {
            native_subagent_id: native_id.to_string(),
            parent_tool_call_id: None,
            name: native_id.to_string(),
            role: None,
            task_title: None,
            prompt_preview: None,
            status: SubagentStatus::Running,
            has_detailed_stream: false,
            current_step_summary: None,
            error: None,
            extra: (),
        };

        // Insert 5 active entries, then settle 4 of them; the next insert must drain all excess settled slots.
        for idx in 1..=5 {
            registry.get_or_insert_with(format!("b-{idx}"), make);
        }
        for idx in 1..=4 {
            registry.get_mut(&format!("b-{idx}")).unwrap().status = SubagentStatus::Completed;
        }
        registry.get_or_insert_with("b-6".into(), make);
        assert_eq!(registry.len(), 2);
        assert!(registry.contains("b-5"));
        assert!(registry.contains("b-6"));

        // Verify exact MAX_SUBAGENT_INTERACTIONS (256) retains `first_req` before overflowing at 257.
        let mut exact_reg: SubagentRegistry<()> = SubagentRegistry::with_limits(2, 4);
        exact_reg.get_or_insert_with("sub-a".into(), make);
        let exact_first = Uuid::new_v4();
        assert!(
            exact_reg
                .begin_interaction(turn_id, "sub-a", exact_first)
                .is_some()
        );
        for _ in 1..MAX_SUBAGENT_INTERACTIONS {
            assert!(
                exact_reg
                    .begin_interaction(turn_id, "sub-a", Uuid::new_v4())
                    .is_some()
            );
        }
        assert!(
            exact_reg.end_interaction(turn_id, exact_first).is_some(),
            "exact MAX_SUBAGENT_INTERACTIONS capacity must retain the oldest interaction link"
        );

        // Overflowing past 256 evicts the oldest interaction link.
        let mut inter_reg: SubagentRegistry<()> = SubagentRegistry::with_limits(2, 4);
        inter_reg.get_or_insert_with("sub-a".into(), make);
        let first_req = Uuid::new_v4();
        assert!(
            inter_reg
                .begin_interaction(turn_id, "sub-a", first_req)
                .is_some()
        );
        for _ in 1..MAX_SUBAGENT_INTERACTIONS {
            assert!(
                inter_reg
                    .begin_interaction(turn_id, "sub-a", Uuid::new_v4())
                    .is_some()
            );
        }
        let last_req = Uuid::new_v4();
        assert!(
            inter_reg
                .begin_interaction(turn_id, "sub-a", last_req)
                .is_some()
        );
        assert!(
            inter_reg.end_interaction(turn_id, first_req).is_none(),
            "overflowing MAX_SUBAGENT_INTERACTIONS must evict oldest request link"
        );
        assert!(inter_reg.end_interaction(turn_id, last_req).is_some());
    }

    /// Verifies `ImportedHistoryCollector` enforces field, 64-tool, turn, and total-byte caps across
    /// whole-message and pre-grouped turn inputs while preserving the earliest title after eviction.
    #[test]
    fn imported_history_collector_bounds_messages_and_turns() {
        use crate::sessions::ImportedHistoryCollector;
        use pamu_provider_api::{
            ImportedToolSummary, ImportedTurnRecord, MAX_IMPORTED_TOOLS_PER_TURN,
        };

        let make_tools = |count: usize| -> Vec<ImportedToolSummary> {
            (0..count)
                .map(|idx| ImportedToolSummary {
                    tool_name: "read".into(),
                    title: format!("tool-{idx}"),
                    summary: None,
                })
                .collect()
        };

        let mut msg_col = ImportedHistoryCollector::with_limits(2, 16, 200);
        msg_col.push_user_message("first-title", Some("u1".into()), Some(1));
        msg_col.push_assistant_message("reply-1", make_tools(70), Some("a1".into()), Some(2), true);
        msg_col.push_user_message("second-turn", Some("u2".into()), Some(3));
        msg_col.push_assistant_message("reply-2", make_tools(1), Some("a2".into()), Some(4), true);
        msg_col.push_user_message("third-turn-over-field-cap", Some("u3".into()), Some(5));
        let hist = msg_col.into_history("sid".into(), None, None, None, false);
        assert!(hist.truncated);
        assert_eq!(hist.omitted_turns, 1);
        assert_eq!(hist.title.as_deref(), Some("first-title"));
        assert_eq!(hist.turns.len(), 2);
        assert!(hist.turns[1].prompt.len() <= 16);

        let mut turn_col = ImportedHistoryCollector::with_limits(5, 16, 1024);
        turn_col.push_turn(ImportedTurnRecord {
            prompt: "0123456789abcdef-extra".into(),
            response: "ok".into(),
            tool_summaries: make_tools(MAX_IMPORTED_TOOLS_PER_TURN + 3),
            native_turn_ref: None,
            started_at: None,
            completed_at: None,
        });
        let turn_hist = turn_col.into_history("sid-2".into(), None, None, None, false);
        assert!(turn_hist.truncated);
        assert_eq!(turn_hist.turns.len(), 1);
        assert_eq!(turn_hist.turns[0].prompt.len(), 16);
        assert_eq!(
            turn_hist.turns[0].tool_summaries.len(),
            MAX_IMPORTED_TOOLS_PER_TURN
        );
    }

    /// Verifies `TurnDriver` separates manual compaction text buffering from mid-turn auto-compaction,
    /// suppresses stale pre-compaction context usage, and orders terminal settlement events.
    #[test]
    fn turn_driver_handles_manual_and_auto_compaction_invariants() {
        use crate::turn::{NativeOutcome, TurnDriver, build_compaction_rejection_events};
        use pamu_provider_api::{CompactionTrigger, ContextUsage, ProviderEvent, TurnStatus};

        let manual_id = Uuid::new_v4();
        let mut manual: TurnDriver<()> = TurnDriver::new_compaction(manual_id);
        assert!(manual.push_text("b", "summary part 1 ", true).is_none());
        assert!(manual.push_text("b", "part 2", true).is_none());
        assert!(matches!(
            manual.begin_compaction(),
            Some(ProviderEvent::CompactionStarted {
                trigger: CompactionTrigger::Manual,
                ..
            })
        ));
        let post_usage = ContextUsage {
            used_tokens: 9_600,
            max_tokens: Some(128_000),
        };
        let ignored_usage = ContextUsage {
            used_tokens: 80_000,
            max_tokens: Some(128_000),
        };
        // Standard `record_context_usage` stays suppressed while active and must not populate completion usage.
        assert!(manual.record_context_usage(ignored_usage).is_none());
        // `record_compaction_context_usage` captures fresh post-compaction usage silently for settlement.
        assert!(manual.record_compaction_context_usage(post_usage).is_none());
        assert!(manual.record_context_usage(ignored_usage).is_none());
        let manual_events = manual.finish_events(NativeOutcome::Completed, None, None);
        assert!(matches!(
            &manual_events[0],
            ProviderEvent::CompactionCompleted {
                summary: Some(s),
                usage: Some(u),
                ..
            } if s == "summary part 1 part 2" && *u == post_usage
        ));
        assert!(matches!(
            &manual_events[1],
            ProviderEvent::TurnFinished {
                status: TurnStatus::Completed,
                ..
            }
        ));

        // Mid-turn auto-compaction without start frame drops stale pre-compaction usage, and prose still streams.
        let std_id = Uuid::new_v4();
        let mut std_turn: TurnDriver<()> = TurnDriver::new(std_id);
        let stale = ContextUsage {
            used_tokens: 90_000,
            max_tokens: Some(100_000),
        };
        assert!(std_turn.record_context_usage(stale).is_some());
        let auto_done = std_turn.complete_compaction(None, None);
        assert_eq!(auto_done.len(), 2);
        assert!(matches!(
            auto_done[0],
            ProviderEvent::CompactionStarted {
                trigger: CompactionTrigger::Auto,
                ..
            }
        ));
        assert!(matches!(
            auto_done[1],
            ProviderEvent::CompactionCompleted { usage: None, .. }
        ));
        assert!(matches!(
            std_turn.push_text("t", "after auto", true),
            Some(ProviderEvent::TextDelta { text, .. }) if text == "after auto"
        ));

        let rejected = build_compaction_rejection_events(Uuid::new_v4(), "busy");
        assert!(matches!(
            rejected[0],
            ProviderEvent::CompactionFailed { .. }
        ));
        assert!(matches!(
            rejected[1],
            ProviderEvent::TurnFinished {
                status: TurnStatus::Failed,
                failure: Some(_),
                ..
            }
        ));
    }

    /// Verifies empty `enum`/`oneOf` string schemas are declined and whitespace `title` falls back to `const`.
    #[test]
    fn elicitation_declines_empty_choices_and_trims_blank_option_titles() {
        use pamu_provider_api::Interaction;
        use serde_json::json;

        let empty_enum = json!({
            "type": "object",
            "properties": {
                "emptyEnum": { "type": "string", "enum": [] }
            }
        });
        assert!(
            crate::elicitation::parse_json_schema_elicitation_form("Pick", &empty_enum).is_none()
        );

        let empty_one_of = json!({
            "type": "object",
            "properties": {
                "emptyOneOf": { "type": "string", "oneOf": [] }
            }
        });
        assert!(
            crate::elicitation::parse_json_schema_elicitation_form("Pick", &empty_one_of).is_none()
        );

        let blank_title = json!({
            "type": "object",
            "properties": {
                "choice": {
                    "type": "string",
                    "oneOf": [{ "const": "opt-a", "title": "   " }]
                }
            }
        });
        let (Interaction::Question { questions }, _) =
            crate::elicitation::parse_json_schema_elicitation_form("Pick", &blank_title)
                .expect("valid choice field should parse")
        else {
            panic!("expected question interaction");
        };
        assert_eq!(questions.len(), 1);
        assert_eq!(questions[0].id, "choice");
        assert_eq!(questions[0].options[0].label, "opt-a");
    }

    #[test]
    fn elicitation_unwraps_nullable_scalar_and_array_unions_and_omits_empty_values() {
        use std::collections::BTreeMap;

        use pamu_provider_api::{Interaction, InteractionReply, QuestionAnswer};
        use serde_json::json;

        let schema = json!({
            "type": "object",
            "required": ["tag", "retries", "enabled", "ratio", "modes"],
            "properties": {
                "tag": { "type": ["string", "null"], "title": "Tag" },
                "retries": { "type": ["null", "integer"], "minimum": 0, "maximum": 5 },
                "enabled": { "type": ["boolean", "null"] },
                "ratio": { "type": ["number", "null"] },
                "modes": {
                    "type": ["array", "null"],
                    "items": { "enum": ["fast", "safe"] }
                }
            }
        });
        let (Interaction::Question { questions }, spec) =
            crate::elicitation::parse_json_schema_elicitation_form("Optional fields", &schema)
                .expect("nullable scalar/array schema should parse")
        else {
            panic!("expected question interaction");
        };
        assert_eq!(questions.len(), 5);
        assert!(questions.iter().all(|q| !q.required));
        assert!(spec.fields.iter().all(|(_, _, req)| !*req));

        let mut answers = BTreeMap::new();
        answers.insert(
            "tag".to_string(),
            QuestionAnswer::Text {
                text: "   ".to_string(),
            },
        );
        answers.insert(
            "retries".to_string(),
            QuestionAnswer::Text {
                text: "2".to_string(),
            },
        );
        answers.insert(
            "modes".to_string(),
            QuestionAnswer::Choices {
                option_ids: Vec::new(),
            },
        );
        let content = crate::elicitation::build_json_elicitation_content(
            &spec,
            InteractionReply::Answer { answers },
        )
        .expect("nullable answers should serialize");
        assert_eq!(content.len(), 1);
        assert_eq!(content.get("retries"), Some(&json!(2)));
        assert!(!content.contains_key("tag"));
        assert!(!content.contains_key("enabled"));
        assert!(!content.contains_key("ratio"));
        assert!(!content.contains_key("modes"));

        for bad_type in [
            json!([]),
            json!(["null"]),
            json!(["string"]),
            json!(["string", "integer"]),
            json!(["string", "integer", "null"]),
            json!(["object", "null"]),
            json!(["string", 123]),
        ] {
            let bad = json!({
                "type": "object",
                "properties": { "field": { "type": bad_type } }
            });
            assert!(
                crate::elicitation::parse_json_schema_elicitation_form("Bad", &bad).is_none(),
                "expected invalid type array {bad_type} to be rejected"
            );
        }
    }

    /// Verifies `filter_by_workspace` short-circuits on `None` and matches symlinked and
    /// Windows-formatted workspace paths identically to `workspace_matches`.
    #[tokio::test]
    async fn filter_by_workspace_matches_symlinks_and_windows_paths() {
        use std::path::{Path, PathBuf};

        use crate::sessions::{filter_by_workspace, workspace_matches};

        let temp = tempfile::tempdir().unwrap();
        let target_ws = temp.path().join("target-workspace");
        let other_ws = temp.path().join("other-workspace");
        std::fs::create_dir_all(&target_ws).unwrap();
        std::fs::create_dir_all(&other_ws).unwrap();

        let symlink_ws = temp.path().join("target-symlink");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&target_ws, &symlink_ws).unwrap();
        #[cfg(windows)]
        if std::os::windows::fs::symlink_dir(&target_ws, &symlink_ws).is_err() {
            pamu_platform::process::create_windows_junction(&symlink_ws, &target_ws).unwrap();
        }

        // `None` filter returns all items immediately in original order.
        let raw_items = vec![
            ("a", Some(target_ws.clone())),
            ("b", None),
            ("c", Some(PathBuf::new())),
        ];
        let unfiltered =
            filter_by_workspace(raw_items.clone(), None, |item| item.1.as_deref()).await;
        assert_eq!(
            unfiltered.iter().map(|i| i.0).collect::<Vec<_>>(),
            vec!["a", "b", "c"]
        );

        let mut trailing = target_ws.to_string_lossy().into_owned();
        trailing.push('/');
        let mixed = vec![
            ("direct", Some(target_ws.clone())),
            ("symlink", Some(symlink_ws.clone())),
            ("trailing", Some(PathBuf::from(trailing))),
            ("other", Some(other_ws.clone())),
            ("empty", Some(PathBuf::new())),
            ("none", None),
        ];
        let matched = filter_by_workspace(mixed, Some(&symlink_ws), |item| item.1.as_deref()).await;
        assert_eq!(
            matched.iter().map(|i| i.0).collect::<Vec<_>>(),
            vec!["direct", "symlink", "trailing"]
        );

        let win_filter = Path::new("D:/Projects/Pamu");
        let win_items = vec![
            ("win-backslash", Some(PathBuf::from(r"D:\Projects\Pamu\"))),
            ("win-slash", Some(PathBuf::from("D:/Projects/Pamu/"))),
            ("win-other", Some(PathBuf::from(r"D:\Projects\Other"))),
        ];
        let expected_win: Vec<&str> = win_items
            .iter()
            .filter(|(_, p)| workspace_matches(p.as_deref(), Some(win_filter)))
            .map(|(id, _)| *id)
            .collect();
        let actual_win: Vec<&str> =
            filter_by_workspace(win_items, Some(win_filter), |item| item.1.as_deref())
                .await
                .into_iter()
                .map(|(id, _)| id)
                .collect();
        assert_eq!(actual_win, expected_win);
        assert_eq!(actual_win, vec!["win-backslash", "win-slash"]);
    }

    /// Verifies `filter_by_workspace` offloads repeated workspace canonicalization off a
    /// current-thread Tokio runtime without stalling a concurrent 5 ms timer probe.
    #[test]
    fn filter_by_workspace_keeps_single_threaded_worker_responsive() {
        use std::{
            path::PathBuf,
            sync::{
                Arc,
                atomic::{AtomicBool, Ordering},
            },
            time::{Duration, Instant},
        };

        use crate::sessions::filter_by_workspace;

        let temp = tempfile::tempdir().unwrap();
        let mut unique_ws = Vec::new();
        for idx in 0..10 {
            let ws = temp.path().join(format!("ws-{idx}"));
            std::fs::create_dir_all(&ws).unwrap();
            unique_ws.push(ws);
        }
        let target_ws = unique_ws[0].clone();
        let batch: Vec<(usize, Option<PathBuf>)> = (0..500)
            .map(|idx| (idx, Some(unique_ws[idx % 10].clone())))
            .collect();

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        rt.block_on(async move {
            let done = Arc::new(AtomicBool::new(false));
            let done_probe = Arc::clone(&done);
            let probe = tokio::spawn(async move {
                let mut ticker = tokio::time::interval(Duration::from_millis(5));
                ticker.tick().await;
                let mut prev = Instant::now();
                let mut max_tick = Duration::ZERO;
                while !done_probe.load(Ordering::Relaxed) {
                    ticker.tick().await;
                    let now = Instant::now();
                    max_tick = max_tick.max(now.saturating_duration_since(prev));
                    prev = now;
                }
                max_tick
            });

            tokio::task::yield_now().await;
            let filtered =
                filter_by_workspace(batch, Some(&target_ws), |item| item.1.as_deref()).await;
            done.store(true, Ordering::Relaxed);
            let max_tick = probe.await.unwrap();
            assert_eq!(filtered.len(), 50);
            assert!(
                max_tick < Duration::from_millis(100),
                "single-threaded worker stalled during filter_by_workspace: max_tick={max_tick:?}"
            );
        });
    }
}

mod session_scan {
    use std::{
        collections::HashSet,
        fs::{self, OpenOptions},
        io::Write,
        path::PathBuf,
        sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        },
        time::{Duration, SystemTime},
    };

    use crate::sessions::{
        DEFAULT_SCAN_CONCURRENCY, SessionFileCacheKey, SessionMetaCache, scan_files_with_budgets,
        scan_files_with_budgets_cached,
    };

    /// Verifies `scan_files_with_budgets` runs readers concurrently within `DEFAULT_SCAN_CONCURRENCY`.
    #[tokio::test]
    async fn scan_files_runs_concurrently_with_bounded_parallelism() {
        let dir = tempfile::tempdir().unwrap();
        let mut files = Vec::new();
        for idx in 0..24 {
            let path = dir.path().join(format!("sess-{idx:02}.jsonl"));
            fs::write(&path, format!("{{\"id\":{idx}}}\n")).unwrap();
            files.push(path);
        }

        let in_flight = Arc::new(AtomicUsize::new(0));
        let peak_in_flight = Arc::new(AtomicUsize::new(0));
        let in_flight_ref = Arc::clone(&in_flight);
        let peak_ref = Arc::clone(&peak_in_flight);

        let (results, truncated) = scan_files_with_budgets(
            files,
            Duration::from_secs(5),
            Duration::from_secs(10),
            move |path| {
                let active = in_flight_ref.fetch_add(1, Ordering::SeqCst) + 1;
                peak_ref.fetch_max(active, Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(30));
                in_flight_ref.fetch_sub(1, Ordering::SeqCst);
                Some(path.file_stem()?.to_string_lossy().into_owned())
            },
        )
        .await;

        assert!(!truncated);
        assert_eq!(results.len(), 24);
        let peak = peak_in_flight.load(Ordering::SeqCst);
        assert!(
            peak >= 2,
            "expected concurrent file reads (peak >= 2), observed {peak}"
        );
        assert!(
            peak <= DEFAULT_SCAN_CONCURRENCY,
            "expected bounded concurrency (<= {DEFAULT_SCAN_CONCURRENCY}), observed {peak}"
        );
    }

    /// Verifies warm scans skip file parsing and file append/rewrite invalidates only changed entries.
    #[tokio::test]
    async fn scan_files_cached_reuses_hits_and_invalidates_on_append_or_rewrite() {
        let dir = tempfile::tempdir().unwrap();
        let mut files = Vec::new();
        for idx in 0..6 {
            let path = dir.path().join(format!("sess-{idx}.jsonl"));
            fs::write(&path, format!("v1-{idx}\n")).unwrap();
            files.push(path);
        }

        let cache = SessionMetaCache::<String>::new();
        let parse_calls = Arc::new(AtomicUsize::new(0));
        let make_reader = |counter: Arc<AtomicUsize>| {
            move |path: &std::path::Path| {
                counter.fetch_add(1, Ordering::SeqCst);
                fs::read_to_string(path).ok()
            }
        };

        // Cold scan parses every file once and populates the cache.
        let (cold, cold_truncated) = scan_files_with_budgets_cached(
            files.clone(),
            &cache,
            Duration::from_secs(5),
            Duration::from_secs(10),
            make_reader(Arc::clone(&parse_calls)),
        )
        .await;
        assert!(!cold_truncated);
        assert_eq!(cold.len(), 6);
        assert_eq!(parse_calls.load(Ordering::SeqCst), 6);
        assert_eq!(cache.len(), 6);

        // Warm scan reuses all 6 cached entries without invoking the reader.
        let (warm, warm_truncated) = scan_files_with_budgets_cached(
            files.clone(),
            &cache,
            Duration::from_secs(5),
            Duration::from_secs(10),
            make_reader(Arc::clone(&parse_calls)),
        )
        .await;
        assert!(!warm_truncated);
        assert_eq!(warm.len(), 6);
        assert_eq!(parse_calls.load(Ordering::SeqCst), 6);

        // Appending bytes to file 0 invalidates only file 0 (even if coarse mtime did not advance).
        let mut file0 = OpenOptions::new().append(true).open(&files[0]).unwrap();
        writeln!(file0, "appended-line").unwrap();
        drop(file0);

        let (after_append, truncated_append) = scan_files_with_budgets_cached(
            files.clone(),
            &cache,
            Duration::from_secs(5),
            Duration::from_secs(10),
            make_reader(Arc::clone(&parse_calls)),
        )
        .await;
        assert!(!truncated_append);
        assert_eq!(parse_calls.load(Ordering::SeqCst), 7);
        assert!(after_append.iter().any(|s| s.contains("appended-line")));

        // Rewriting file 1 with the same byte length and a newer mtime invalidates only file 1.
        fs::write(&files[1], "v2-1\n").unwrap();
        let bumped = SystemTime::now() + Duration::from_secs(5);
        OpenOptions::new()
            .write(true)
            .open(&files[1])
            .unwrap()
            .set_modified(bumped)
            .unwrap();

        let (after_rewrite, truncated_rewrite) = scan_files_with_budgets_cached(
            files,
            &cache,
            Duration::from_secs(5),
            Duration::from_secs(10),
            make_reader(Arc::clone(&parse_calls)),
        )
        .await;
        assert!(!truncated_rewrite);
        assert_eq!(parse_calls.load(Ordering::SeqCst), 8);
        assert!(after_rewrite.iter().any(|s| s == "v2-1\n"));
    }

    /// Verifies `SessionMetaCache` enforces its explicit LRU entry cap at and over capacity.
    #[test]
    fn session_meta_cache_enforces_lru_capacity_bound() {
        let cache = SessionMetaCache::<u32>::with_capacity(3);
        let now = SystemTime::now();
        let key = |idx: u64| SessionFileCacheKey::new(PathBuf::from(format!("f-{idx}")), now, idx);

        cache.put(key(0), Some(0));
        cache.put(key(1), Some(1));
        cache.put(key(2), Some(2));
        assert_eq!(cache.len(), 3);

        // Touch key 0 so key 1 becomes least-recently used.
        assert_eq!(cache.get(&key(0)), Some(Some(0)));
        cache.put(key(3), Some(3));
        assert_eq!(cache.len(), 3);
        assert_eq!(cache.get(&key(1)), None);
        assert_eq!(cache.get(&key(0)), Some(Some(0)));
        assert_eq!(cache.get(&key(2)), Some(Some(2)));
        assert_eq!(cache.get(&key(3)), Some(Some(3)));
    }

    /// Verifies timeout-truncated scans return the newest modified files first.
    #[tokio::test]
    async fn scan_files_truncates_newest_modified_first_under_short_timeout() {
        let dir = tempfile::tempdir().unwrap();
        let now = SystemTime::now();
        let old_mtime = now - Duration::from_secs(3_600);
        let mut files = Vec::new();
        let mut expected_newest = HashSet::new();

        // Push oldest files first to prove scanner reorders by mtime descending before reading.
        for idx in 0..DEFAULT_SCAN_CONCURRENCY {
            let path = dir.path().join(format!("old-{idx:02}.jsonl"));
            fs::write(&path, "old").unwrap();
            OpenOptions::new()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(old_mtime)
                .unwrap();
            files.push(path);
        }
        for idx in 0..DEFAULT_SCAN_CONCURRENCY {
            let name = format!("new-{idx:02}");
            let path = dir.path().join(format!("{name}.jsonl"));
            fs::write(&path, "new").unwrap();
            OpenOptions::new()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(now)
                .unwrap();
            expected_newest.insert(name);
            files.push(path);
        }

        let (results, truncated) = scan_files_with_budgets(
            files,
            Duration::from_secs(5),
            Duration::from_millis(80),
            |path| {
                let stem = path.file_stem()?.to_string_lossy().into_owned();
                if stem.starts_with("old-") {
                    std::thread::sleep(Duration::from_millis(250));
                }
                Some(stem)
            },
        )
        .await;

        assert!(truncated, "short timeout should mark scan as truncated");
        let returned: HashSet<String> = results.into_iter().collect();
        assert_eq!(
            returned, expected_newest,
            "truncated scan must return the newest modified files first"
        );
    }

    /// Verifies un-stat-able paths fall back cleanly to uncached reads without polluting the cache.
    #[tokio::test]
    async fn scan_files_falls_back_to_uncached_read_when_metadata_fails() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("does-not-exist.jsonl");
        let cache = SessionMetaCache::<String>::new();
        let calls = Arc::new(AtomicUsize::new(0));

        for expected_calls in 1..=2 {
            let calls_clone = Arc::clone(&calls);
            let (results, truncated) = scan_files_with_budgets_cached(
                vec![missing.clone()],
                &cache,
                Duration::from_secs(5),
                Duration::from_secs(5),
                move |_| {
                    calls_clone.fetch_add(1, Ordering::SeqCst);
                    Some("fallback".to_string())
                },
            )
            .await;
            assert!(!truncated);
            assert_eq!(results, vec!["fallback".to_string()]);
            assert!(cache.is_empty());
            assert_eq!(calls.load(Ordering::SeqCst), expected_calls);
        }
    }

    /// Creates `count` realistic 16-line JSONL session fixtures with monotonically increasing mtimes.
    fn create_bench_session_fixtures(dir: &std::path::Path, count: usize) -> Vec<PathBuf> {
        let now = SystemTime::now();
        let mut files = Vec::with_capacity(count);
        for idx in 0..count {
            let path = dir.join(format!("session-{idx:04}.jsonl"));
            let mut content = String::new();
            for line in 0..16 {
                content.push_str(&format!(
                    "{{\"type\":\"user\",\"sessionId\":\"sess-{idx:04}\",\"cwd\":\"/workspace/project\",\"customTitle\":\"Session {idx}\",\"timestamp\":\"2026-04-01T10:{:02}:{:02}Z\",\"message\":{{\"role\":\"user\",\"content\":\"Prompt line {line} for session {idx} with realistic transcript payload\"}}}}\n",
                    (idx / 60) % 60,
                    idx % 60
                ));
            }
            fs::write(&path, content).unwrap();
            let mtime = now - Duration::from_secs((count - idx) as u64);
            OpenOptions::new()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(mtime)
                .unwrap();
            files.push(path);
        }
        files
    }

    /// Parses the leading `sessionId` from a bounded JSONL prefix while incrementing `counter`.
    fn parse_bench_session_id(path: &std::path::Path, counter: &AtomicUsize) -> Option<String> {
        use crate::sessions::{
            DEFAULT_META_MAX_BYTES, DEFAULT_META_MAX_LINES, read_bounded_prefix_lines,
        };

        counter.fetch_add(1, Ordering::Relaxed);
        let lines =
            read_bounded_prefix_lines(path, DEFAULT_META_MAX_LINES, DEFAULT_META_MAX_BYTES).ok()?;
        lines.iter().find_map(|line| {
            serde_json::from_str::<serde_json::Value>(line)
                .ok()?
                .get("sessionId")?
                .as_str()
                .map(str::to_string)
        })
    }

    /// Benchmarks 500-file serial baseline vs parallel cold scan, warm cache refresh, and newest-first truncation.
    #[tokio::test]
    #[ignore = "benchmark"]
    async fn bench_500_file_serial_vs_parallel_and_cached_scan() {
        use std::time::Instant;

        let dir = tempfile::tempdir().unwrap();
        let files = create_bench_session_fixtures(dir.path(), 500);
        let parse_counter = Arc::new(AtomicUsize::new(0));

        // 1. Serial baseline (previous scan_files_with_budgets behavior).
        let serial_start = Instant::now();
        let mut serial_results = Vec::with_capacity(files.len());
        for file_path in files.clone() {
            let counter = Arc::clone(&parse_counter);
            if let Ok(Ok(Some(item))) = tokio::time::timeout(
                Duration::from_secs(5),
                tokio::task::spawn_blocking(move || parse_bench_session_id(&file_path, &counter)),
            )
            .await
            {
                serial_results.push(item);
            }
        }
        let serial_elapsed = serial_start.elapsed();
        let serial_parses = parse_counter.swap(0, Ordering::SeqCst);
        assert_eq!(serial_results.len(), 500);

        // 2. Parallel cold scan with metadata cache population.
        let cache = SessionMetaCache::<String>::new();
        let cold_counter = Arc::clone(&parse_counter);
        let cold_start = Instant::now();
        let (cold_results, cold_truncated) = scan_files_with_budgets_cached(
            files.clone(),
            &cache,
            Duration::from_secs(5),
            Duration::from_secs(30),
            move |path| parse_bench_session_id(path, &cold_counter),
        )
        .await;
        let cold_elapsed = cold_start.elapsed();
        let cold_parses = parse_counter.swap(0, Ordering::SeqCst);
        assert!(!cold_truncated);
        assert_eq!(cold_results.len(), 500);

        // 3. Warm scan (5 repeated cursor pages / refreshes on unchanged files).
        let warm_start = Instant::now();
        for _ in 0..5 {
            let warm_counter = Arc::clone(&parse_counter);
            let (warm_results, warm_truncated) = scan_files_with_budgets_cached(
                files.clone(),
                &cache,
                Duration::from_secs(5),
                Duration::from_secs(30),
                move |path| parse_bench_session_id(path, &warm_counter),
            )
            .await;
            assert!(!warm_truncated);
            assert_eq!(warm_results.len(), 500);
        }
        let warm_total_elapsed = warm_start.elapsed();
        let warm_parses = parse_counter.swap(0, Ordering::SeqCst);
        assert_eq!(warm_parses, 0);

        // 4. Tight timeout budget verifying newest-first truncation.
        let (partial, truncated) = scan_files_with_budgets(
            files,
            Duration::from_secs(5),
            Duration::from_millis(20),
            |path| {
                std::thread::sleep(Duration::from_millis(5));
                path.file_stem().map(|s| s.to_string_lossy().into_owned())
            },
        )
        .await;
        assert!(truncated);
        assert!(!partial.is_empty());
        let indices: Vec<usize> = partial
            .iter()
            .filter_map(|s| s.strip_prefix("session-")?.parse::<usize>().ok())
            .collect();
        let min_idx = *indices.iter().min().unwrap();
        let max_idx = *indices.iter().max().unwrap();
        assert!(
            max_idx >= 490,
            "newest sessions should appear in truncated results (max_idx={max_idx})"
        );

        eprintln!(
            "[bench 500 files] serial_cold={:?} (parses={}) | parallel_cold={:?} (parses={}) | warm_5x_total={:?} (avg={:?}, parses={}) | tight_timeout_returned={} (idx range {}..={})",
            serial_elapsed,
            serial_parses,
            cold_elapsed,
            cold_parses,
            warm_total_elapsed,
            warm_total_elapsed / 5,
            warm_parses,
            partial.len(),
            min_idx,
            max_idx
        );
    }
}

mod auth_endpoint {
    use pamu_provider_api::ProviderAuthStatus;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    use crate::auth::endpoint::{
        API_ENDPOINT_ENV_PAIRS, ApiEndpointError, ApiProtocol, build_models_endpoint_url,
        probe_api_endpoint_auth, probe_api_endpoint_models, probe_api_endpoints_auth,
        probe_api_endpoints_models, resolve_claude_api_endpoint, resolve_codex_api_endpoint,
        resolve_multi_provider_api_endpoints, validate_api_base_url,
    };
    use crate::models::{merge_api_discovered_models, reconcile_api_key_catalog};
    use pamu_provider_api::{
        CustomModelConfig, ModelInfo, ProviderCatalog, ProviderError, SlashCommandInfo,
        SlashCommandSource,
    };

    async fn spawn_mock_http_server(
        status_line: &'static str,
        content_type: &'static str,
        body: impl Into<String>,
    ) -> (String, tokio::task::JoinHandle<String>) {
        let body = body.into();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut req_buf = vec![0u8; 4096];
            let n = socket.read(&mut req_buf).await.unwrap_or(0);
            let request_text = String::from_utf8_lossy(&req_buf[..n]).into_owned();
            let response = format!(
                "HTTP/1.1 {status_line}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = socket.write_all(response.as_bytes()).await;
            let _ = socket.shutdown().await;
            request_text
        });
        (format!("http://{addr}"), handle)
    }

    #[test]
    fn validates_urls_and_builds_protocol_model_endpoints() {
        assert!(validate_api_base_url("https://api.example.com").is_ok());
        assert!(validate_api_base_url("http://127.0.0.1:8080/v1").is_ok());
        assert_eq!(
            validate_api_base_url("ftp://example.com").unwrap_err(),
            ApiEndpointError::InvalidBaseUrl
        );
        assert_eq!(
            validate_api_base_url("not-a-url").unwrap_err(),
            ApiEndpointError::InvalidBaseUrl
        );
        assert_eq!(
            validate_api_base_url("https://user:pass@example.com").unwrap_err(),
            ApiEndpointError::InvalidBaseUrl
        );
        assert_eq!(
            validate_api_base_url("https://example.com?foo=bar").unwrap_err(),
            ApiEndpointError::InvalidBaseUrl
        );

        let base = validate_api_base_url("https://proxy.example.com").unwrap();
        assert_eq!(
            build_models_endpoint_url(&base, ApiProtocol::Anthropic)
                .unwrap()
                .as_str(),
            "https://proxy.example.com/v1/models"
        );
        assert_eq!(
            build_models_endpoint_url(&base, ApiProtocol::OpenAi)
                .unwrap()
                .as_str(),
            "https://proxy.example.com/v1/models"
        );

        let custom_v1 = validate_api_base_url("https://proxy.example.com/api/v1/").unwrap();
        assert_eq!(
            build_models_endpoint_url(&custom_v1, ApiProtocol::Anthropic)
                .unwrap()
                .as_str(),
            "https://proxy.example.com/api/v1/models"
        );
        assert_eq!(
            build_models_endpoint_url(&custom_v1, ApiProtocol::OpenAi)
                .unwrap()
                .as_str(),
            "https://proxy.example.com/api/v1/models"
        );
    }

    #[test]
    fn resolves_claude_codex_and_multi_provider_endpoints_and_redacts_debug() {
        assert!(resolve_claude_api_endpoint(&[]).is_none());
        assert!(resolve_codex_api_endpoint(&[]).is_none());
        assert!(
            resolve_multi_provider_api_endpoints(&[], false)
                .unwrap()
                .is_empty()
        );

        let missing_key = resolve_claude_api_endpoint(&[(
            "ANTHROPIC_BASE_URL".into(),
            "https://proxy.example.com".into(),
        )]);
        assert_eq!(missing_key, Some(Err(ApiEndpointError::MissingApiKey)));

        let invalid_url = resolve_codex_api_endpoint(&[
            ("OPENAI_API_KEY".into(), "test-api-key-fixture".into()),
            ("OPENAI_BASE_URL".into(), "bad-url".into()),
        ]);
        assert_eq!(invalid_url, Some(Err(ApiEndpointError::InvalidBaseUrl)));

        let claude = resolve_claude_api_endpoint(&[
            (
                "ANTHROPIC_API_KEY".into(),
                "super-secret-fixture-value".into(),
            ),
            (
                "ANTHROPIC_BASE_URL".into(),
                "https://proxy.example.com".into(),
            ),
        ])
        .unwrap()
        .unwrap();
        let debug_str = format!("{claude:?}");
        assert!(debug_str.contains("[REDACTED]"));
        assert!(!debug_str.contains("super-secret-fixture-value"));

        let env = |pairs: &[(&str, &str)]| -> Vec<(String, String)> {
            pairs
                .iter()
                .map(|(k, v)| ((*k).into(), (*v).into()))
                .collect()
        };
        let pi = resolve_multi_provider_api_endpoints(
            &env(&[
                ("OPENAI_API_KEY", "test-openai-fixture"),
                ("OPENAI_BASE_URL", "https://proxy.example.com/v1"),
            ]),
            true,
        )
        .unwrap();
        assert_eq!(pi.len(), 1);
        assert_eq!(pi[0].protocol, ApiProtocol::OpenAi);
        assert_eq!(pi[0].model_prefix, Some("openai"));

        // OPENAI_BASE_URL must not leak to OpenRouter or DeepSeek endpoints.
        let openrouter = resolve_multi_provider_api_endpoints(
            &env(&[
                ("OPENROUTER_API_KEY", "test-openrouter-fixture"),
                (
                    "OPENAI_BASE_URL",
                    "https://custom-openai-proxy.example.com/v1",
                ),
            ]),
            true,
        )
        .unwrap();
        assert_eq!(openrouter.len(), 1);
        assert_eq!(openrouter[0].model_prefix, Some("openrouter"));
        assert_eq!(
            openrouter[0].models_url.as_str(),
            "https://openrouter.ai/api/v1/models"
        );

        let deepseek = resolve_multi_provider_api_endpoints(
            &env(&[
                ("DEEPSEEK_API_KEY", "test-deepseek-fixture"),
                (
                    "OPENAI_BASE_URL",
                    "https://custom-openai-proxy.example.com/v1",
                ),
            ]),
            true,
        )
        .unwrap();
        assert_eq!(deepseek.len(), 1);
        assert_eq!(deepseek[0].model_prefix, Some("deepseek"));
        assert_eq!(
            deepseek[0].models_url.as_str(),
            "https://api.deepseek.com/v1/models"
        );

        // ANTHROPIC_BASE_URL without an Anthropic credential must not shadow OPENAI_API_KEY.
        let unshadowed = resolve_multi_provider_api_endpoints(
            &env(&[
                ("ANTHROPIC_BASE_URL", "https://anthropic-proxy.example.com"),
                ("OPENAI_API_KEY", "test-openai-fixture"),
            ]),
            true,
        )
        .unwrap();
        assert_eq!(unshadowed.len(), 1);
        assert_eq!(unshadowed[0].protocol, ApiProtocol::OpenAi);
        assert_eq!(unshadowed[0].model_prefix, Some("openai"));
        assert_eq!(
            unshadowed[0].models_url.as_str(),
            "https://api.openai.com/v1/models"
        );
    }

    #[test]
    fn multi_provider_resolves_all_configured_keys_without_short_circuiting() {
        let env = vec![
            ("ANTHROPIC_API_KEY".into(), "sk-ant".into()),
            ("OPENAI_API_KEY".into(), "sk-oai".into()),
            ("OPENROUTER_API_KEY".into(), "sk-or".into()),
            (
                "OPENROUTER_BASE_URL".into(),
                "https://or-proxy.example.com/api/v1".into(),
            ),
            ("DEEPSEEK_API_KEY".into(), "sk-ds".into()),
            (
                "DEEPSEEK_BASE_URL".into(),
                "https://ds-proxy.example.com/v1".into(),
            ),
        ];
        let endpoints = resolve_multi_provider_api_endpoints(&env, true).unwrap();
        assert_eq!(endpoints.len(), 4);
        assert_eq!(endpoints[0].model_prefix, Some("anthropic"));
        assert_eq!(endpoints[1].model_prefix, Some("openai"));
        assert_eq!(endpoints[2].model_prefix, Some("openrouter"));
        assert_eq!(
            endpoints[2].models_url.as_str(),
            "https://or-proxy.example.com/api/v1/models"
        );
        assert_eq!(endpoints[3].model_prefix, Some("deepseek"));
        assert_eq!(
            endpoints[3].models_url.as_str(),
            "https://ds-proxy.example.com/v1/models"
        );
        assert!(API_ENDPOINT_ENV_PAIRS.contains(&("OPENROUTER_API_KEY", "OPENROUTER_BASE_URL")));
        assert!(API_ENDPOINT_ENV_PAIRS.contains(&("DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL")));
    }

    #[tokio::test]
    async fn allows_keyless_loopback_endpoints_and_omits_auth_headers() {
        let (ollama_url, ollama_req) = spawn_mock_http_server(
            "200 OK",
            "application/json",
            r#"{"data":[{"id":"qwen2.5-coder:14b"}]}"#,
        )
        .await;
        let codex_local =
            resolve_codex_api_endpoint(&[("OPENAI_BASE_URL".into(), format!("{ollama_url}/v1"))])
                .unwrap()
                .unwrap();
        assert!(codex_local.api_key.is_empty());
        let models = probe_api_endpoint_models(&codex_local, &[]).await.unwrap();
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "qwen2.5-coder:14b");
        let req = ollama_req.await.unwrap().to_ascii_lowercase();
        assert!(
            !req.contains("authorization:"),
            "keyless loopback request must not send empty Authorization header: {req}"
        );

        let (auth_url, _) = spawn_mock_http_server(
            "200 OK",
            "application/json",
            r#"{"data":[{"id":"llama3.2"}]}"#,
        )
        .await;
        let local_ep =
            resolve_codex_api_endpoint(&[("OPENAI_BASE_URL".into(), format!("{auth_url}/v1"))])
                .unwrap()
                .unwrap();
        assert!(matches!(
            probe_api_endpoint_auth(&local_ep, &[]).await,
            ProviderAuthStatus::NotRequired { .. }
        ));

        let claude_local = resolve_claude_api_endpoint(&[(
            "ANTHROPIC_BASE_URL".into(),
            "http://localhost:11434".into(),
        )])
        .unwrap()
        .unwrap();
        assert!(claude_local.api_key.is_empty());

        let multi_local = resolve_multi_provider_api_endpoints(
            &[("OPENAI_BASE_URL".into(), "http://[::1]:11434/v1".into())],
            true,
        )
        .unwrap();
        assert_eq!(multi_local.len(), 1);
        assert!(multi_local[0].api_key.is_empty());
        assert_eq!(multi_local[0].model_prefix, Some("openai"));
    }

    #[tokio::test]
    async fn prefixes_composite_openrouter_model_ids_without_misrouting() {
        let (or_url, _) = spawn_mock_http_server(
            "200 OK",
            "application/json",
            r#"{"data":[
                {"id":"anthropic/claude-3.7-sonnet"},
                {"id":"openrouter/openai/gpt-4o"},
                {"id":"deepseek-r1"}
            ]}"#,
        )
        .await;
        let endpoints = resolve_multi_provider_api_endpoints(
            &[
                ("OPENROUTER_API_KEY".into(), "sk-or-test".into()),
                ("OPENROUTER_BASE_URL".into(), format!("{or_url}/api/v1")),
            ],
            true,
        )
        .unwrap();
        let models = probe_api_endpoint_models(&endpoints[0], &[]).await.unwrap();
        let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "openrouter/anthropic/claude-3.7-sonnet",
                "openrouter/openai/gpt-4o",
                "openrouter/deepseek-r1",
            ]
        );
    }

    #[tokio::test]
    async fn distinguishes_http_404_and_405_from_unauthenticated() {
        for (status_line, expected_code) in
            [("404 Not Found", "404"), ("405 Method Not Allowed", "405")]
        {
            let (url, _) = spawn_mock_http_server(status_line, "text/plain", "not supported").await;
            let ep = resolve_codex_api_endpoint(&[
                ("OPENAI_API_KEY".into(), "sk-valid".into()),
                ("OPENAI_BASE_URL".into(), url),
            ])
            .unwrap()
            .unwrap();
            let auth = probe_api_endpoint_auth(&ep, &[]).await;
            match auth {
                ProviderAuthStatus::Unknown { detail: Some(msg) } => {
                    assert!(
                        msg.contains(expected_code),
                        "expected HTTP {expected_code} in detail, got: {msg}"
                    );
                }
                other => {
                    panic!("expected ProviderAuthStatus::Unknown for {status_line}, got {other:?}")
                }
            }
        }

        let (unauth_url, _) = spawn_mock_http_server(
            "401 Unauthorized",
            "application/json",
            r#"{"error":"bad key"}"#,
        )
        .await;
        let ep_401 = resolve_codex_api_endpoint(&[
            ("OPENAI_API_KEY".into(), "sk-bad".into()),
            ("OPENAI_BASE_URL".into(), unauth_url),
        ])
        .unwrap()
        .unwrap();
        assert!(matches!(
            probe_api_endpoint_auth(&ep_401, &[]).await,
            ProviderAuthStatus::Unauthenticated { .. }
        ));
    }

    #[tokio::test]
    async fn probes_multiple_endpoints_concurrently_for_auth_and_models() {
        let (ant_url, _) = spawn_mock_http_server(
            "200 OK",
            "application/json",
            r#"{"data":[{"id":"claude-sonnet-4-5"}]}"#,
        )
        .await;
        let (or_url, _) = spawn_mock_http_server(
            "200 OK",
            "application/json",
            r#"{"data":[{"id":"anthropic/claude-3.7-sonnet"}]}"#,
        )
        .await;
        let env = vec![
            ("ANTHROPIC_API_KEY".into(), "sk-ant".into()),
            ("ANTHROPIC_BASE_URL".into(), ant_url),
            ("OPENROUTER_API_KEY".into(), "sk-or".into()),
            ("OPENROUTER_BASE_URL".into(), format!("{or_url}/api/v1")),
        ];
        let endpoints = resolve_multi_provider_api_endpoints(&env, true).unwrap();
        assert_eq!(endpoints.len(), 2);

        let results = probe_api_endpoints_models(&endpoints, &[]).await;
        assert_eq!(results.len(), 2);
        assert_eq!(
            results[0].as_ref().unwrap()[0].id,
            "anthropic/claude-sonnet-4-5"
        );
        assert_eq!(
            results[1].as_ref().unwrap()[0].id,
            "openrouter/anthropic/claude-3.7-sonnet"
        );

        // Re-spawn servers for auth probe check.
        let (ant_url2, _) = spawn_mock_http_server(
            "200 OK",
            "application/json",
            r#"{"data":[{"id":"claude-sonnet-4-5"}]}"#,
        )
        .await;
        let (or_url2, _) = spawn_mock_http_server("404 Not Found", "text/plain", "not found").await;
        let env2 = vec![
            ("ANTHROPIC_API_KEY".into(), "sk-ant".into()),
            ("ANTHROPIC_BASE_URL".into(), ant_url2),
            ("OPENROUTER_API_KEY".into(), "sk-or".into()),
            ("OPENROUTER_BASE_URL".into(), format!("{or_url2}/api/v1")),
        ];
        let endpoints2 = resolve_multi_provider_api_endpoints(&env2, true).unwrap();
        let auth = probe_api_endpoints_auth(&endpoints2, &[]).await;
        assert!(matches!(auth, ProviderAuthStatus::Authenticated { .. }));
    }

    #[test]
    fn reconcile_api_key_catalog_preserves_native_metadata_and_slash_commands() {
        let native = ProviderCatalog {
            models: vec![ModelInfo {
                id: "claude-sonnet-4-5".into(),
                display_name: "Claude Sonnet 4.5".into(),
                description: Some("Fast balanced model".into()),
                supports_vision: true,
                effort_levels: vec!["low".into(), "medium".into(), "high".into()],
                default_effort: Some("medium".into()),
                context_window: None,
            }],
            slash_commands: vec![SlashCommandInfo {
                name: "review".into(),
                description: Some("Review code".into()),
                argument_hint: None,
                source: SlashCommandSource::Native,
            }],
        };
        let remote = vec![
            ModelInfo {
                id: "claude-sonnet-4-5".into(),
                display_name: "claude-sonnet-4-5".into(),
                description: None,
                supports_vision: false,
                effort_levels: Vec::new(),
                default_effort: None,
                context_window: Some(200_000),
            },
            ModelInfo {
                id: "deepseek-chat".into(),
                display_name: "DeepSeek Chat".into(),
                description: None,
                supports_vision: false,
                effort_levels: Vec::new(),
                default_effort: None,
                context_window: Some(128_000),
            },
        ];

        // Direct merge preserves effort, vision, display_name, and fills context_window.
        let mut merged_models = native.models.clone();
        merge_api_discovered_models(&mut merged_models, remote.clone());
        assert_eq!(merged_models.len(), 2);
        assert_eq!(merged_models[0].display_name, "Claude Sonnet 4.5");
        assert!(merged_models[0].supports_vision);
        assert_eq!(
            merged_models[0].effort_levels,
            vec!["low", "medium", "high"]
        );
        assert_eq!(merged_models[0].default_effort.as_deref(), Some("medium"));
        assert_eq!(merged_models[0].context_window, Some(200_000));
        assert_eq!(merged_models[1].id, "deepseek-chat");

        // Reconcile with native + remote + custom models preserves slash commands.
        let custom = vec![CustomModelConfig {
            id: "my-custom".into(),
            display_name: Some("My Custom".into()),
            supports_vision: true,
            effort_levels: vec!["high".into()],
            default_effort: Some("high".into()),
        }];
        let catalog =
            reconcile_api_key_catalog(Ok(native.clone()), vec![Ok(remote)], &custom, Vec::new())
                .unwrap();
        assert_eq!(catalog.slash_commands.len(), 1);
        assert_eq!(catalog.slash_commands[0].name, "review");
        assert_eq!(catalog.models.len(), 3);
        assert_eq!(
            catalog.models[0].effort_levels,
            vec!["low", "medium", "high"]
        );
        assert!(catalog.models[0].supports_vision);
        assert_eq!(catalog.models[1].id, "deepseek-chat");
        assert_eq!(catalog.models[2].id, "my-custom");

        // HTTP 404 on /v1/models keeps native catalog cleanly without failing.
        let catalog_404 = reconcile_api_key_catalog(
            Ok(native.clone()),
            vec![Err(ApiEndpointError::HttpStatus(404))],
            &[],
            Vec::new(),
        )
        .unwrap();
        assert_eq!(catalog_404.models.len(), 1);
        assert_eq!(catalog_404.slash_commands.len(), 1);

        // HTTP 401 on all endpoints surfaces AuthFailed even if native returned static models.
        let err_401 = reconcile_api_key_catalog(
            Ok(native),
            vec![Err(ApiEndpointError::Unauthorized(401))],
            &[],
            Vec::new(),
        )
        .unwrap_err();
        assert!(matches!(err_401, ProviderError::AuthFailed(_)));
    }

    #[tokio::test]
    async fn probes_anthropic_and_openai_models_endpoints_and_sends_expected_headers() {
        let (anthropic_url, anthropic_req) = spawn_mock_http_server(
            "200 OK",
            "application/json",
            r#"{"data":[{"id":"claude-custom-1","display_name":"Claude Custom 1"}]}"#,
        )
        .await;
        let endpoint = resolve_claude_api_endpoint(&[
            ("ANTHROPIC_API_KEY".into(), "test-anthropic-key".into()),
            ("ANTHROPIC_BASE_URL".into(), anthropic_url),
        ])
        .unwrap()
        .unwrap();
        let models = probe_api_endpoint_models(&endpoint, &[]).await.unwrap();
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "claude-custom-1");
        assert_eq!(models[0].display_name, "Claude Custom 1");
        let req = anthropic_req.await.unwrap().to_ascii_lowercase();
        assert!(req.contains("get /v1/models "), "req: {req}");
        assert!(req.contains("x-api-key: test-anthropic-key"), "req: {req}");
        assert!(req.contains("anthropic-version: 2023-06-01"), "req: {req}");

        let (openai_url, openai_req) = spawn_mock_http_server(
            "200 OK",
            "application/json",
            r#"{"object":"list","data":[{"id":"gpt-custom-1"}]}"#,
        )
        .await;
        let openai_ep = resolve_codex_api_endpoint(&[
            ("OPENAI_API_KEY".into(), "test-openai-key".into()),
            ("OPENAI_BASE_URL".into(), openai_url),
        ])
        .unwrap()
        .unwrap();
        let auth = probe_api_endpoint_auth(&openai_ep, &[]).await;
        assert!(matches!(auth, ProviderAuthStatus::Authenticated { .. }));
        let req = openai_req.await.unwrap().to_ascii_lowercase();
        assert!(req.contains("get /v1/models "), "req: {req}");
        assert!(
            req.contains("authorization: bearer test-openai-key"),
            "req: {req}"
        );
    }

    #[tokio::test]
    async fn rejects_unauthorized_server_error_html_and_unreachable_endpoints() {
        let (unauth_url, _) = spawn_mock_http_server(
            "401 Unauthorized",
            "application/json",
            r#"{"error":{"message":"invalid key"}}"#,
        )
        .await;
        let unauth_ep = resolve_codex_api_endpoint(&[
            ("OPENAI_API_KEY".into(), "wrong-key-fixture".into()),
            ("OPENAI_BASE_URL".into(), unauth_url),
        ])
        .unwrap()
        .unwrap();
        let err = probe_api_endpoint_models(&unauth_ep, &[])
            .await
            .unwrap_err();
        assert_eq!(err, ApiEndpointError::Unauthorized(401));
        assert!(!err.to_string().contains("wrong-key-fixture"));

        let (err500_url, _) = spawn_mock_http_server(
            "500 Internal Server Error",
            "text/plain",
            "upstream failure",
        )
        .await;
        let err500_ep = resolve_codex_api_endpoint(&[
            ("OPENAI_API_KEY".into(), "test-key-fixture".into()),
            ("OPENAI_BASE_URL".into(), err500_url),
        ])
        .unwrap()
        .unwrap();
        assert_eq!(
            probe_api_endpoint_models(&err500_ep, &[])
                .await
                .unwrap_err(),
            ApiEndpointError::HttpStatus(500)
        );

        let (html_url, _) = spawn_mock_http_server(
            "200 OK",
            "text/html",
            "<html><body>Not an API</body></html>",
        )
        .await;
        let html_ep = resolve_codex_api_endpoint(&[
            ("OPENAI_API_KEY".into(), "test-key-fixture".into()),
            ("OPENAI_BASE_URL".into(), html_url),
        ])
        .unwrap()
        .unwrap();
        assert_eq!(
            probe_api_endpoint_models(&html_ep, &[]).await.unwrap_err(),
            ApiEndpointError::UnexpectedResponse
        );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_port = listener.local_addr().unwrap().port();
        drop(listener);
        let dead_ep = resolve_codex_api_endpoint(&[
            ("OPENAI_API_KEY".into(), "test-key-fixture".into()),
            (
                "OPENAI_BASE_URL".into(),
                format!("http://127.0.0.1:{closed_port}"),
            ),
        ])
        .unwrap()
        .unwrap();
        assert_eq!(
            probe_api_endpoint_models(&dead_ep, &[]).await.unwrap_err(),
            ApiEndpointError::ConnectFailed
        );
    }

    #[test]
    fn api_base_url_blocks_metadata_and_unspecified_ips_while_allowing_loopback_and_lan() {
        for blocked in [
            "http://0.0.0.0:8080/v1",
            "http://[::]:8080/v1",
            "http://169.254.169.254/latest/meta-data",
            "http://[fe80::1]/v1",
            "http://[::ffff:169.254.169.254]/v1",
            "http://[fd00:ec2::254]/latest/meta-data",
            "http://[::169.254.169.254]/v1",
            "http://[64:ff9b::169.254.169.254]/v1",
            "http://[64:ff9b:1::1]/v1",
            "http://[2002:a9fe:a9fe::1]/v1",
            "http://[2001:0000:4136:e378:8000:63bf:5601:5601]/v1",
            "http://metadata.google.internal/computeMetadata/v1",
            "http://metadata.azure.internal/metadata/instance",
        ] {
            assert!(
                validate_api_base_url(blocked).is_err(),
                "expected blocked base URL: {blocked}"
            );
        }
        let alibaba_metadata_url = format!(
            "http://{}/latest/meta-data",
            std::net::Ipv4Addr::new(100, 100, 100, 200)
        );
        assert!(
            validate_api_base_url(&alibaba_metadata_url).is_err(),
            "expected blocked base URL: {alibaba_metadata_url}"
        );
        for allowed in [
            "http://127.0.0.1:11434/v1",
            "http://192.168.1.10:8080/v1",
            "https://api.openai.com/v1",
        ] {
            assert!(
                validate_api_base_url(allowed).is_ok(),
                "expected allowed base URL: {allowed}"
            );
        }
        // Round 9: RFC 2765 IPv4-translated IPv6 addresses targeting IMDS must be blocked.
        let translated_imds = format!(
            "http://[::ffff:0:{}]/v1",
            std::net::Ipv4Addr::new(100, 100, 100, 200)
        );
        for blocked in [
            "http://[::ffff:0:169.254.169.254]/v1",
            translated_imds.as_str(),
        ] {
            assert!(
                validate_api_base_url(blocked).is_err(),
                "expected blocked RFC 2765 IPv4-translated URL: {blocked}"
            );
        }
    }

    #[tokio::test]
    async fn probe_api_endpoint_models_caps_discovered_models() {
        let items: Vec<String> = (0..2_050)
            .map(|idx| format!(r#"{{"id":"model-{idx}"}}"#))
            .collect();
        let body = format!(r#"{{"data":[{}]}}"#, items.join(","));
        let (url, _req) = spawn_mock_http_server("200 OK", "application/json", body).await;
        let endpoint = resolve_codex_api_endpoint(&[
            ("OPENAI_API_KEY".into(), "test-key-fixture".into()),
            ("OPENAI_BASE_URL".into(), url),
        ])
        .unwrap()
        .unwrap();
        let models = probe_api_endpoint_models(&endpoint, &[]).await.unwrap();
        assert_eq!(models.len(), 2_000);
        assert_eq!(models.first().map(|m| m.id.as_str()), Some("model-0"));
        assert_eq!(models.last().map(|m| m.id.as_str()), Some("model-1999"));
    }

    #[test]
    fn round10_validate_api_base_url_blocks_zero_net_and_azure_wireserver() {
        let zero_one = std::net::Ipv4Addr::new(0, 0, 0, 1);
        let zero_max = std::net::Ipv4Addr::new(0, 255, 255, 255);
        let azure_ws = std::net::Ipv4Addr::new(168, 63, 129, 16);
        let blocked_urls = [
            format!("http://{zero_one}/v1"),
            format!("http://{zero_max}/v1"),
            format!("http://{azure_ws}/v1"),
            format!("http://[::ffff:{zero_one}]/v1"),
            format!("http://[::ffff:{azure_ws}]/v1"),
        ];
        for blocked in blocked_urls {
            assert!(
                validate_api_base_url(&blocked).is_err(),
                "expected blocked base URL: {blocked}"
            );
        }
    }
}
