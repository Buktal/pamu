//! Unit tests for shared adapter failure classification, tool presentation, workspace containment,
//! reasoning effort helpers, and bounded NDJSON stdio transport.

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
            err.contains("4194304") && err.contains("单行输出超过"),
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
}
