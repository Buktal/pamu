//! Unit tests for turn failure redaction and ANSI terminal output normalization.

mod failure {
    use pamu_provider_api::FailureCategory;
    use uuid::Uuid;

    use super::super::failure::*;
    use super::super::terminal::MAX_STRUCTURED_ITEM_BYTES;

    /// Verifies `build_failure_detail` classifies fallback errors, redacts secrets, and caps raw_detail at 32 KiB.
    #[test]
    fn builds_classified_redacted_and_bounded_failure_detail() {
        let error_id = Uuid::new_v4();
        let huge_detail = format!(
            "HTTP 401 unauthorized with Bearer secret_token_abcdef123\n{}",
            "x".repeat(MAX_STRUCTURED_ITEM_BYTES + 2048)
        );
        let detail = build_failure_detail(None, Some(&huge_detail), "Provider 轮次失败", error_id);
        assert_eq!(detail.category, FailureCategory::Auth);
        assert!(!detail.retryable);
        assert_eq!(detail.error_id, error_id);
        assert!(!detail.summary.contains("secret_token_abcdef123"));
        assert!(detail.raw_detail_truncated);
        let raw = detail.raw_detail.as_deref().unwrap();
        assert!(raw.len() <= MAX_STRUCTURED_ITEM_BYTES);
        assert!(!raw.contains("secret_token_abcdef123"));
        assert!(raw.contains("Bearer [REDACTED]"));

        // Exact at-limit summary (1024 bytes) stays inline without generating raw_detail.
        let at_limit_summary = "s".repeat(MAX_FAILURE_SUMMARY_BYTES);
        let at_limit = build_failure_detail(
            None,
            Some(&at_limit_summary),
            DEFAULT_TURN_FAILURE_SUMMARY,
            error_id,
        );
        assert_eq!(at_limit.summary.len(), MAX_FAILURE_SUMMARY_BYTES);
        assert_eq!(at_limit.raw_detail, None);
    }
}

mod terminal {
    use super::super::terminal::*;

    /// Verifies normal multiline output with ANSI colors appends incrementally without replacement.
    #[test]
    fn normal_sample_streams_append_only_with_sgr_colors() {
        let mut norm = TerminalNormalizer::default();
        let d1 = norm.push("\x1b[32mPASS\x1b[0m suite 1\r\n");
        assert!(d1.changed);
        assert!(!d1.replace);
        assert!(!d1.truncated);
        assert_eq!(d1.text, "\x1b[32mPASS\x1b[0m suite 1\n");

        let d2 = norm.push("suite 2 ok\n");
        assert!(d2.changed);
        assert!(!d2.replace);
        assert_eq!(d2.text, "suite 2 ok\n");
        assert_eq!(norm.output(), "\x1b[32mPASS\x1b[0m suite 1\nsuite 2 ok\n");
    }

    /// Verifies carriage returns, backspaces, CSI K erasures, and escape sequences split across chunks.
    #[test]
    fn interrupted_and_control_sequences_normalize_across_chunk_boundaries() {
        let mut norm = TerminalNormalizer::default();
        // Progress bar overwritten via `\r` and cleared via CSI 0K (`ESC[K`).
        norm.push("Downloading 10% [==  ]");
        let d_overwrite = norm.push("\rDownloading 100%\x1b[K");
        assert!(d_overwrite.changed);
        assert!(d_overwrite.replace);
        assert_eq!(norm.output(), "Downloading 100%");

        // Backspace edits and CSI 2K full line erase.
        norm.push("\nabc\x08\x08XY");
        assert_eq!(norm.output(), "Downloading 100%\naXY");
        norm.push("\x1b[2Kclean");
        assert_eq!(norm.output(), "Downloading 100%\nclean");

        // ANSI SGR split across three separate chunks (interrupted mid-escape).
        let d_part1 = norm.push("\n\x1b[");
        assert!(!d_part1.replace);
        let d_part2 = norm.push("31;1");
        assert!(!d_part2.changed);
        let d_part3 = norm.push("mERR\x1b[0m");
        assert!(d_part3.changed);
        assert_eq!(
            norm.output(),
            "Downloading 100%\nclean\n\x1b[1;31mERR\x1b[0m"
        );
    }

    /// Verifies exact at-limit samples (64 KiB tail, 32 KiB head, 4 KiB preview) do not truncate.
    #[test]
    fn at_limit_samples_are_preserved_without_truncation() {
        let exact_64k = "a".repeat(MAX_TOOL_OUTPUT_BYTES);
        let (out_64k, trunc_64k) = normalize_terminal_output(&exact_64k);
        assert!(!trunc_64k);
        assert_eq!(out_64k.len(), MAX_TOOL_OUTPUT_BYTES);

        let exact_32k = "b".repeat(MAX_STRUCTURED_ITEM_BYTES);
        let (out_32k, trunc_32k) = truncate_utf8_head(&exact_32k, MAX_STRUCTURED_ITEM_BYTES);
        assert!(!trunc_32k);
        assert_eq!(out_32k.len(), MAX_STRUCTURED_ITEM_BYTES);

        let exact_4k = "c".repeat(MAX_SNAPSHOT_PREVIEW_BYTES);
        let (out_4k, trunc_4k) = truncate_ansi_tail(&exact_4k, MAX_SNAPSHOT_PREVIEW_BYTES);
        assert!(!trunc_4k);
        assert_eq!(out_4k.len(), MAX_SNAPSHOT_PREVIEW_BYTES);
    }

    /// Verifies over-limit samples preserve UTF-8 boundaries, retain active SGR prefix, and prevent color bleed.
    #[test]
    fn over_limit_samples_keep_utf8_boundaries_and_active_sgr_without_bleed() {
        // Active red color across 70 KiB of multibyte CJK characters (3 bytes each).
        let cjk_unit = "中";
        let repeated = cjk_unit.repeat((MAX_TOOL_OUTPUT_BYTES / 3) + 500);
        let raw_active_red = format!("\x1b[31m{repeated}");
        let (out_red, trunc_red) = normalize_terminal_output(&raw_active_red);
        assert!(trunc_red);
        assert!(out_red.len() <= MAX_TOOL_OUTPUT_BYTES);
        assert!(out_red.starts_with("\x1b[31m"));
        assert!(out_red.ends_with(cjk_unit));
        assert!(std::str::from_utf8(out_red.as_bytes()).is_ok());

        // Color reset before the cut point must NOT bleed red into the kept tail.
        let plain_tail = "x".repeat(MAX_TOOL_OUTPUT_BYTES + 2048);
        let raw_reset = format!("\x1b[31mheader\x1b[0m\n{plain_tail}");
        let (out_plain, trunc_plain) = normalize_terminal_output(&raw_reset);
        assert!(trunc_plain);
        assert_eq!(out_plain.len(), MAX_TOOL_OUTPUT_BYTES);
        assert!(!out_plain.contains("\x1b[31m"));
        assert!(out_plain.chars().all(|ch| ch == 'x'));

        // Head truncation on 32 KiB with 3-byte CJK never splits a character.
        let over_32k = cjk_unit.repeat((MAX_STRUCTURED_ITEM_BYTES / 3) + 10);
        let (head_32k, trunc_head) = truncate_utf8_head(&over_32k, MAX_STRUCTURED_ITEM_BYTES);
        assert!(trunc_head);
        assert!(head_32k.len() <= MAX_STRUCTURED_ITEM_BYTES);
        assert_eq!(head_32k.len() % 3, 0);

        // Snapshot 4 KiB tail preview preserves SGR and stays <= 4 KiB.
        let (preview_4k, trunc_preview) = truncate_ansi_tail(&out_red, MAX_SNAPSHOT_PREVIEW_BYTES);
        assert!(trunc_preview);
        assert!(preview_4k.len() <= MAX_SNAPSHOT_PREVIEW_BYTES);
        assert!(preview_4k.starts_with("\x1b[31m"));
    }

    /// Verifies malformed CSI sequences before multibyte UTF-8 and pending-escape bounds never panic.
    #[test]
    fn handles_malformed_utf8_csi_and_pending_escape_bounds_safely() {
        // Malformed CSI immediately followed by a 3-byte UTF-8 character must preserve the character without panicking.
        let (out, trunc) = normalize_terminal_output("\x1b[中文ok");
        assert!(!trunc);
        assert_eq!(out, "中文ok");

        // Exact at-limit incomplete escape buffers across chunks; over-limit incomplete escape is dropped cleanly.
        let mut norm = TerminalNormalizer::default();
        let at_limit_escape = format!("\x1b[{}", ";".repeat(MAX_PENDING_ESCAPE_BYTES - 2));
        assert_eq!(at_limit_escape.len(), MAX_PENDING_ESCAPE_BYTES);
        let d1 = norm.push(&at_limit_escape);
        assert!(!d1.changed);
        let d2 = norm.push("mhi");
        assert!(d2.changed);
        assert_eq!(norm.output(), "hi");

        let mut norm_over = TerminalNormalizer::default();
        let over_limit_escape = format!("\x1b[{}", ";".repeat(MAX_PENDING_ESCAPE_BYTES));
        assert!(over_limit_escape.len() > MAX_PENDING_ESCAPE_BYTES);
        norm_over.push(&over_limit_escape);
        norm_over.push("ok");
        assert_eq!(norm_over.output(), "ok");
    }
}
