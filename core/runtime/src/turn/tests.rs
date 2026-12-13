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
    use crate::model::AnsiSpan;

    use super::super::terminal::*;

    /// Verifies normal multiline output with ANSI colors appends incrementally as structured `AnsiSpan`s.
    #[test]
    fn normal_sample_streams_append_only_with_sgr_colors() {
        let mut norm = TerminalNormalizer::default();
        let d1 = norm.push("\x1b[32mPASS\x1b[0m suite 1\r\n");
        assert!(d1.changed);
        assert!(!d1.replace);
        assert!(!d1.truncated);
        assert_eq!(d1.text, "PASS suite 1\n");
        assert_eq!(
            d1.spans,
            vec![
                AnsiSpan {
                    text: "PASS".into(),
                    fg: Some("var(--terminal-ansi-green)".into()),
                    ..AnsiSpan::default()
                },
                AnsiSpan {
                    text: " suite 1\n".into(),
                    ..AnsiSpan::default()
                },
            ]
        );

        let d2 = norm.push("suite 2 ok\n");
        assert!(d2.changed);
        assert!(!d2.replace);
        assert_eq!(d2.text, "suite 2 ok\n");
        assert_eq!(
            d2.spans,
            vec![AnsiSpan {
                text: "suite 2 ok\n".into(),
                ..AnsiSpan::default()
            }]
        );
        assert_eq!(norm.output(), "PASS suite 1\nsuite 2 ok\n");
        assert_eq!(norm.spans().len(), 2);
        assert_eq!(norm.spans()[1].text, " suite 1\nsuite 2 ok\n");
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
        assert_eq!(norm.output(), "Downloading 100%\nclean\nERR");
        assert_eq!(
            norm.spans().last(),
            Some(&AnsiSpan {
                text: "ERR".into(),
                fg: Some("var(--terminal-ansi-red)".into()),
                bold: true,
                ..AnsiSpan::default()
            })
        );
    }

    /// Verifies exact at-limit samples (64 KiB tail, 32 KiB head, 4 KiB preview) do not truncate.
    #[test]
    fn at_limit_samples_are_preserved_without_truncation() {
        let exact_64k = "a".repeat(MAX_TOOL_OUTPUT_BYTES);
        let (out_64k, spans_64k, trunc_64k) = normalize_terminal_output(&exact_64k);
        assert!(!trunc_64k);
        assert_eq!(out_64k.len(), MAX_TOOL_OUTPUT_BYTES);
        assert_eq!(spans_plain_text(&spans_64k).len(), MAX_TOOL_OUTPUT_BYTES);

        let exact_32k = "b".repeat(MAX_STRUCTURED_ITEM_BYTES);
        let (out_32k, trunc_32k) = truncate_utf8_head(&exact_32k, MAX_STRUCTURED_ITEM_BYTES);
        assert!(!trunc_32k);
        assert_eq!(out_32k.len(), MAX_STRUCTURED_ITEM_BYTES);

        let exact_4k = [AnsiSpan {
            text: "c".repeat(MAX_SNAPSHOT_PREVIEW_BYTES),
            ..AnsiSpan::default()
        }];
        let (out_4k, trunc_4k) = truncate_spans_tail(&exact_4k, MAX_SNAPSHOT_PREVIEW_BYTES);
        assert!(!trunc_4k);
        assert_eq!(spans_plain_text(&out_4k).len(), MAX_SNAPSHOT_PREVIEW_BYTES);
    }

    /// Verifies over-limit samples preserve UTF-8 boundaries, retain active span style, and prevent color bleed.
    #[test]
    fn over_limit_samples_keep_utf8_boundaries_and_active_sgr_without_bleed() {
        // Active red color across 70 KiB of multibyte CJK characters (3 bytes each).
        let cjk_unit = "中";
        let repeated = cjk_unit.repeat((MAX_TOOL_OUTPUT_BYTES / 3) + 500);
        let raw_active_red = format!("\x1b[31m{repeated}");
        let (out_red, spans_red, trunc_red) = normalize_terminal_output(&raw_active_red);
        assert!(trunc_red);
        assert!(out_red.len() <= MAX_TOOL_OUTPUT_BYTES);
        assert_eq!(spans_red.len(), 1);
        assert_eq!(spans_red[0].fg.as_deref(), Some("var(--terminal-ansi-red)"));
        assert!(out_red.ends_with(cjk_unit));
        assert_eq!(out_red.len() % 3, 0);

        // Color reset before the cut point must NOT bleed red into the kept tail.
        let plain_tail = "x".repeat(MAX_TOOL_OUTPUT_BYTES + 2048);
        let raw_reset = format!("\x1b[31mheader\x1b[0m\n{plain_tail}");
        let (out_plain, spans_plain, trunc_plain) = normalize_terminal_output(&raw_reset);
        assert!(trunc_plain);
        assert_eq!(out_plain.len(), MAX_TOOL_OUTPUT_BYTES);
        assert_eq!(spans_plain.len(), 1);
        assert_eq!(spans_plain[0].fg, None);
        assert!(out_plain.chars().all(|ch| ch == 'x'));

        // Head truncation on 32 KiB with 3-byte CJK never splits a character.
        let over_32k = cjk_unit.repeat((MAX_STRUCTURED_ITEM_BYTES / 3) + 10);
        let (head_32k, trunc_head) = truncate_utf8_head(&over_32k, MAX_STRUCTURED_ITEM_BYTES);
        assert!(trunc_head);
        assert!(head_32k.len() <= MAX_STRUCTURED_ITEM_BYTES);
        assert_eq!(head_32k.len() % 3, 0);

        // Snapshot 4 KiB tail preview preserves span style and stays <= 4 KiB.
        let (preview_4k, trunc_preview) =
            truncate_spans_tail(&spans_red, MAX_SNAPSHOT_PREVIEW_BYTES);
        assert!(trunc_preview);
        assert!(spans_plain_text(&preview_4k).len() <= MAX_SNAPSHOT_PREVIEW_BYTES);
        assert_eq!(
            preview_4k[0].fg.as_deref(),
            Some("var(--terminal-ansi-red)")
        );
    }

    /// Verifies 256-color, 24-bit truecolor, inverse video, and malformed UTF-8 CSI handling via `vte`.
    #[test]
    fn handles_extended_colors_inverse_and_malformed_sequences() {
        let (out, spans, trunc) =
            normalize_terminal_output("\x1b[38;2;18;52;86mRGB\x1b[0m\x1b[7mINV\x1b[0m");
        assert!(!trunc);
        assert_eq!(out, "RGBINV");
        assert_eq!(spans[0].fg.as_deref(), Some("#123456"));
        assert_eq!(spans[1].fg.as_deref(), Some("var(--terminal-background)"));
        assert_eq!(spans[1].bg.as_deref(), Some("var(--terminal-foreground)"));

        // Malformed CSI immediately followed by multibyte UTF-8 never panics and drops only the malformed CSI.
        let (out_utf8, _, trunc_utf8) = normalize_terminal_output("\x1b[?999999999m中文ok");
        assert!(!trunc_utf8);
        assert_eq!(out_utf8, "中文ok");
    }

    /// Verifies ITU colon SGR subparameters (`4:3` curly underline, `4:0` off, `38:2::r:g:b` truecolor)
    /// and byte-accurate CJK flushing on newline-free streaming output.
    #[test]
    fn preserves_colon_sgr_subparameters_and_flushes_cjk_by_bytes() {
        let (out, spans, _) =
            normalize_terminal_output("\x1b[4:3mcurly\x1b[4:0mplain\x1b[38:2::10:20:30mitu\x1b[0m");
        assert_eq!(out, "curlyplainitu");
        assert_eq!(spans.len(), 3);
        assert!(spans[0].underline);
        assert!(!spans[0].italic);
        assert!(!spans[1].underline);
        assert_eq!(spans[2].fg.as_deref(), Some("#0a141e"));

        // Newline-free 3-byte CJK stream exceeding a 12-byte cap stays strictly <= 12 bytes.
        let mut normalizer = TerminalNormalizer::new(12);
        normalizer.push("一二三四五六");
        assert!(normalizer.is_truncated());
        assert!(normalizer.output().len() <= 12);
        assert_eq!(normalizer.output(), "三四五六");
    }

    /// Verifies subsequent chunks after truncation emit replace deltas cleanly without dropping output or panicking.
    #[test]
    fn post_truncation_pushes_advance_tail_without_dropping_or_panicking() {
        // ASCII steady-state at exact cap (10 bytes): second newline push must replace with latest tail.
        let mut ascii = TerminalNormalizer::new(10);
        let first = ascii.push("1234567890abcd\n");
        assert!(first.truncated);
        assert_eq!(ascii.output(), "67890abcd\n");

        let second = ascii.push("efgh\n");
        assert!(second.changed);
        assert!(second.replace);
        assert!(second.truncated);
        assert_eq!(ascii.output(), "abcd\nefgh\n");

        // Multibyte UTF-8 truncation followed by a newline push must never panic on shorter current_line.
        let mut cjk = TerminalNormalizer::new(10);
        cjk.push("一二三四");
        assert!(cjk.is_truncated());
        let next = cjk.push("五\n");
        assert!(next.changed);
        assert!(next.replace);
        assert!(cjk.output().ends_with("五\n"));
        assert!(cjk.output().len() <= 10);
    }
}
