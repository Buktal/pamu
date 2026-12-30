//! Unit tests for turn failure redaction and ANSI terminal output normalization.

mod failure {
    use pamu_provider_api::FailureCategory;
    use uuid::Uuid;

    use super::super::failure::*;
    use super::super::terminal::MAX_STRUCTURED_ITEM_BYTES;

    /// Verifies `build_failure_detail` classifies fallback errors, redacts secrets, and caps raw_detail at the 2 MiB safety bound.
    #[test]
    fn builds_classified_redacted_and_bounded_failure_detail() {
        let error_id = Uuid::new_v4();
        let huge_detail = format!(
            "HTTP 401 unauthorized with Bearer secret_token_abcdef123\n{}",
            "x".repeat(MAX_STRUCTURED_ITEM_BYTES + 2048)
        );
        let detail = build_failure_detail_with_secrets(
            None,
            Some(&huge_detail),
            "Provider 轮次失败",
            error_id,
            &[],
        );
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
        let at_limit = build_failure_detail_with_secrets(
            None,
            Some(&at_limit_summary),
            DEFAULT_TURN_FAILURE_SUMMARY,
            error_id,
            &[],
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

    /// Verifies exact at-limit samples (64 KiB tail, 2 MiB head, 4 KiB preview) do not truncate.
    #[test]
    fn at_limit_samples_are_preserved_without_truncation() {
        let exact_64k = "a".repeat(MAX_TOOL_OUTPUT_BYTES);
        let (out_64k, spans_64k, trunc_64k) = normalize_terminal_output(&exact_64k);
        assert!(!trunc_64k);
        assert_eq!(out_64k.len(), MAX_TOOL_OUTPUT_BYTES);
        assert_eq!(spans_plain_text(&spans_64k).len(), MAX_TOOL_OUTPUT_BYTES);

        let long_reasoning = "r".repeat(80 * 1024);
        let (out_80k, trunc_80k) = truncate_utf8_head(&long_reasoning, MAX_STRUCTURED_ITEM_BYTES);
        assert!(!trunc_80k);
        assert_eq!(out_80k.len(), 80 * 1024);

        let exact_cap = "b".repeat(MAX_STRUCTURED_ITEM_BYTES);
        let (out_cap, trunc_cap) = truncate_utf8_head(&exact_cap, MAX_STRUCTURED_ITEM_BYTES);
        assert!(!trunc_cap);
        assert_eq!(out_cap.len(), MAX_STRUCTURED_ITEM_BYTES);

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

        // Head truncation at the 2 MiB safety cap with 3-byte CJK never splits a character.
        let over_cap = cjk_unit.repeat((MAX_STRUCTURED_ITEM_BYTES / 3) + 10);
        let (head_cap, trunc_head) = truncate_utf8_head(&over_cap, MAX_STRUCTURED_ITEM_BYTES);
        assert!(trunc_head);
        assert!(head_cap.len() <= MAX_STRUCTURED_ITEM_BYTES);
        assert_eq!(head_cap.len() % 3, 0);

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

mod subagent_trace_bounds_tests {
    use pamu_provider_api::{
        SubagentItemDelta, SubagentItemKind, SubagentLifecycleUpdate, SubagentStatus,
        ToolCallStatus, ToolKind,
    };
    use uuid::Uuid;

    use crate::{
        model::{
            MAX_SUBAGENT_TRACE_ITEM_BYTES, MAX_SUBAGENT_TRACE_ITEMS,
            MAX_SUBAGENT_TRACE_TOTAL_BYTES, SubagentTraceEntry, TurnItem,
        },
        turn::subagent::{merge_subagent_delta_item, merge_subagent_lifecycle_item},
    };

    fn make_delta(item_id: &str, text: Option<&str>, output: Option<&str>) -> SubagentItemDelta {
        SubagentItemDelta {
            native_subagent_id: "sub-1".into(),
            item_id: item_id.into(),
            kind: SubagentItemKind::AssistantText,
            title: Some(format!("Step {item_id}")),
            tool_name: None,
            tool_kind: None,
            status: None,
            text_delta: text.map(String::from),
            input_preview: None,
            output_delta: output.map(String::from),
            error: None,
            completed: false,
        }
    }

    /// Verifies summary-only providers keep `has_detailed_stream = false` without synthesizing trace entries.
    #[test]
    fn summary_only_lifecycle_preserves_false_detailed_stream_flag() {
        let turn_id = Uuid::new_v4();
        let item = merge_subagent_lifecycle_item(
            None,
            turn_id,
            &SubagentLifecycleUpdate {
                native_subagent_id: "sub-summary".into(),
                parent_tool_call_id: None,
                name: "Summary Agent".into(),
                role: Some("research".into()),
                task_title: Some("Summarize files".into()),
                prompt_preview: Some("Inspect README".into()),
                status: SubagentStatus::Running,
                can_cancel: false,
                has_detailed_stream: false,
                current_step_summary: Some("Reading files".into()),
                error: None,
            },
            &[],
            1_000,
        );
        match item {
            TurnItem::SubagentSummary {
                has_detailed_stream,
                trace_items,
                trace_omitted_count,
                ..
            } => {
                assert!(!has_detailed_stream);
                assert!(trace_items.is_empty());
                assert_eq!(trace_omitted_count, 0);
            }
            other => panic!("expected SubagentSummary, got {other:?}"),
        }
    }

    /// Verifies incremental merging by item_id, UTF-8 safe 64 KiB field truncation, 128-item cap, and 256 KiB total cap.
    #[test]
    fn enforces_per_field_64kib_128_items_and_256kib_total_trace_bounds() {
        let turn_id = Uuid::new_v4();
        let mut current = merge_subagent_lifecycle_item(
            None,
            turn_id,
            &SubagentLifecycleUpdate {
                native_subagent_id: "sub-1".into(),
                parent_tool_call_id: None,
                name: "Worker".into(),
                role: Some("implement".into()),
                task_title: Some("Run suite".into()),
                prompt_preview: None,
                status: SubagentStatus::Running,
                can_cancel: true,
                has_detailed_stream: true,
                current_step_summary: None,
                error: None,
            },
            &[],
            1_000,
        );

        // Incremental merge into the same item_id with multibyte UTF-8 exceeding 64 KiB.
        let cjk_chunk = "汉".repeat(12_000); // 36,000 bytes
        let mut tool_delta = make_delta("tool-1", Some(&cjk_chunk), Some(&cjk_chunk));
        tool_delta.kind = SubagentItemKind::ToolCall;
        tool_delta.tool_name = Some("shell".into());
        tool_delta.tool_kind = Some(ToolKind::Command);
        current = merge_subagent_delta_item(Some(current), turn_id, &tool_delta, &[], 1_100);
        current = merge_subagent_delta_item(Some(current), turn_id, &tool_delta, &[], 1_200);

        if let TurnItem::SubagentSummary {
            has_detailed_stream,
            trace_items,
            ..
        } = &current
        {
            assert!(*has_detailed_stream);
            assert_eq!(trace_items.len(), 1);
            let entry = &trace_items[0];
            assert!(entry.truncated);
            assert!(entry.text.as_deref().unwrap_or("").len() <= MAX_SUBAGENT_TRACE_ITEM_BYTES);
            assert!(entry.output.as_deref().unwrap_or("").len() <= MAX_SUBAGENT_TRACE_ITEM_BYTES);
        } else {
            panic!("expected SubagentSummary");
        }

        // Exceed 128 items (push 135 small items) and confirm eviction increments trace_omitted_count.
        let mut count_bounded = current.clone();
        for idx in 0..135 {
            let delta = make_delta(&format!("small-{idx}"), Some("ok"), None);
            count_bounded =
                merge_subagent_delta_item(Some(count_bounded), turn_id, &delta, &[], 2_000 + idx);
        }
        if let TurnItem::SubagentSummary {
            trace_items,
            trace_omitted_count,
            ..
        } = &count_bounded
        {
            assert_eq!(trace_items.len(), MAX_SUBAGENT_TRACE_ITEMS);
            assert_eq!(*trace_omitted_count, 8);
            assert_eq!(
                trace_items.last().map(|entry| entry.item_id.as_str()),
                Some("small-134")
            );
        } else {
            panic!("expected SubagentSummary");
        }

        // Exceed 256 KiB aggregate byte cap with 30 x 12 KiB items (~360 KiB).
        let big_text = "x".repeat(12 * 1024);
        let mut byte_bounded = current;
        for idx in 0..30 {
            let delta = make_delta(&format!("big-{idx}"), Some(&big_text), None);
            byte_bounded =
                merge_subagent_delta_item(Some(byte_bounded), turn_id, &delta, &[], 3_000 + idx);
        }
        if let TurnItem::SubagentSummary {
            trace_items,
            trace_omitted_count,
            ..
        } = &byte_bounded
        {
            let total_bytes: usize = trace_items
                .iter()
                .map(SubagentTraceEntry::payload_bytes)
                .sum();
            assert!(total_bytes <= MAX_SUBAGENT_TRACE_TOTAL_BYTES);
            assert!(*trace_omitted_count > 0);
            assert_eq!(
                trace_items.last().map(|entry| entry.item_id.as_str()),
                Some("big-29")
            );
        } else {
            panic!("expected SubagentSummary");
        }
    }

    /// Verifies terminal subagent lifecycle updates settle any still-running trace entries immediately.
    #[test]
    fn settles_open_trace_entries_when_subagent_reaches_terminal_status() {
        let turn_id = Uuid::new_v4();
        let mut running_tool = make_delta("tool-open", None, None);
        running_tool.kind = SubagentItemKind::ToolCall;
        running_tool.status = Some(ToolCallStatus::Running);
        running_tool.completed = false;
        let item = merge_subagent_delta_item(None, turn_id, &running_tool, &[], 1_000);
        let settled = merge_subagent_lifecycle_item(
            Some(item),
            turn_id,
            &SubagentLifecycleUpdate {
                native_subagent_id: "sub-1".into(),
                parent_tool_call_id: None,
                name: "Reviewer".into(),
                role: Some("general-purpose".into()),
                task_title: Some("Review file".into()),
                prompt_preview: None,
                status: SubagentStatus::Completed,
                can_cancel: false,
                has_detailed_stream: true,
                current_step_summary: Some("Done".into()),
                error: None,
            },
            &[],
            2_000,
        );
        if let TurnItem::SubagentSummary { trace_items, .. } = settled {
            assert_eq!(trace_items.len(), 1);
            assert!(trace_items[0].completed);
            assert_eq!(trace_items[0].status, Some(ToolCallStatus::Completed));
        } else {
            panic!("expected SubagentSummary");
        }
    }

    /// Verifies oversized item_ids deduplicate by truncated key, updated index 0 is protected
    /// during 64 KiB eviction, and accumulated text drives summary instead of single-token deltas.
    #[test]
    fn preserves_truncated_item_id_lookup_protected_eviction_and_accumulated_summary() {
        let turn_id = Uuid::new_v4();
        let long_id = format!("id-{}", "a".repeat(MAX_SUBAGENT_TRACE_ITEM_BYTES + 256));
        let mut first = make_delta(&long_id, Some("Hello "), None);
        first.title = None;
        let mut second = make_delta(&long_id, Some("world!"), None);
        second.title = None;

        let mut item = merge_subagent_delta_item(None, turn_id, &first, &[], 1_000);
        item = merge_subagent_delta_item(Some(item), turn_id, &second, &[], 1_100);
        if let TurnItem::SubagentSummary {
            summary,
            trace_items,
            ..
        } = &item
        {
            assert_eq!(trace_items.len(), 1);
            assert_eq!(trace_items[0].text.as_deref(), Some("Hello world!"));
            assert_eq!(summary.as_deref(), Some("Hello world!"));
        } else {
            panic!("expected SubagentSummary");
        }

        // Fill just below the 256 KiB cap while trace_items[0] is still present, then grow
        // trace_items[0] past the cap so eviction removes older non-protected entries instead of index 0.
        let chunk = "b".repeat(9 * 1024);
        for idx in 0..21 {
            let mut delta = make_delta(&format!("filler-{idx}"), Some(&chunk), None);
            delta.title = None;
            item = merge_subagent_delta_item(Some(item), turn_id, &delta, &[], 2_000 + idx);
        }
        let mut grow_first = make_delta(&long_id, Some(&chunk), None);
        grow_first.title = None;
        item = merge_subagent_delta_item(Some(item), turn_id, &grow_first, &[], 3_000);
        if let TurnItem::SubagentSummary {
            trace_items,
            trace_omitted_count,
            ..
        } = &item
        {
            assert!(*trace_omitted_count > 0);
            assert!(
                trace_items
                    .last()
                    .and_then(|entry| entry.text.as_deref())
                    .unwrap_or("")
                    .starts_with("Hello world!"),
                "just-updated trace_items[0] must be promoted to tail before leading FIFO eviction"
            );
        } else {
            panic!("expected SubagentSummary");
        }
    }

    /// Verifies completion metadata frames for earlier items do not revert summary and
    /// trailing failure text beyond 512 bytes is preserved in both summary and error.
    #[test]
    fn preserves_live_summary_across_completion_frames_and_long_failure_tails() {
        let turn_id = Uuid::new_v4();
        let mut msg = make_delta("msg-1", Some(&"p".repeat(600)), None);
        msg.title = None;
        let mut item = merge_subagent_delta_item(None, turn_id, &msg, &[], 1_000);

        let mut tool = make_delta("tool-1", None, None);
        tool.kind = SubagentItemKind::ToolCall;
        tool.title = Some("Run cargo test".into());
        item = merge_subagent_delta_item(Some(item), turn_id, &tool, &[], 1_100);

        // Completion frame for earlier msg-1 with no title/tool_name/text_delta must preserve summary.
        let mut msg_done = make_delta("msg-1", None, None);
        msg_done.title = None;
        msg_done.completed = true;
        item = merge_subagent_delta_item(Some(item), turn_id, &msg_done, &[], 1_200);
        if let TurnItem::SubagentSummary { summary, .. } = &item {
            assert_eq!(summary.as_deref(), Some("Run cargo test"));
        } else {
            panic!("expected SubagentSummary");
        }

        // Failure appended after >512 bytes of prose must surface in both summary and error.
        let mut failure = make_delta("msg-1", Some("Tool timed out after 30s"), None);
        failure.kind = SubagentItemKind::Failure;
        failure.title = None;
        item = merge_subagent_delta_item(Some(item), turn_id, &failure, &[], 1_300);
        if let TurnItem::SubagentSummary { summary, error, .. } = &item {
            assert!(
                summary
                    .as_deref()
                    .unwrap_or("")
                    .contains("Tool timed out after 30s")
            );
            assert_eq!(error.as_deref(), Some("Tool timed out after 30s"));
        } else {
            panic!("expected SubagentSummary");
        }
    }

    /// Verifies subagent lifecycle errors, delta errors, and failure text scrub bearer and custom active secrets.
    #[test]
    fn redacts_secrets_from_subagent_errors_and_failures() {
        let turn_id = Uuid::new_v4();
        let active_secrets = vec!["CustomInternalSecret778899".to_string()];
        let update = SubagentLifecycleUpdate {
            native_subagent_id: "sub-sec".into(),
            parent_tool_call_id: None,
            name: "Worker".into(),
            role: None,
            task_title: None,
            prompt_preview: None,
            status: SubagentStatus::Failed,
            can_cancel: false,
            has_detailed_stream: true,
            current_step_summary: None,
            error: Some(
                "401 Bearer sk-secret-token-1234567890 with CustomInternalSecret778899".into(),
            ),
        };
        let item = merge_subagent_lifecycle_item(None, turn_id, &update, &active_secrets, 1_000);
        if let TurnItem::SubagentSummary { error, .. } = &item {
            let err = error.as_deref().unwrap();
            assert!(!err.contains("sk-secret-token-1234567890"));
            assert!(!err.contains("CustomInternalSecret778899"));
            assert!(err.contains("[REDACTED]"));
        } else {
            panic!("expected SubagentSummary");
        }

        let mut delta = make_delta(
            "fail-1",
            Some("Bearer ghp_0123456789abcdefghij0123456789abcd CustomInternalSecret778899"),
            None,
        );
        delta.kind = SubagentItemKind::Failure;
        delta.error =
            Some("Authorization: Bearer top_secret_xyz987654 CustomInternalSecret778899".into());
        let updated =
            merge_subagent_delta_item(Some(item), turn_id, &delta, &active_secrets, 1_100);
        if let TurnItem::SubagentSummary {
            error, trace_items, ..
        } = &updated
        {
            assert!(!error.as_deref().unwrap().contains("top_secret_xyz987654"));
            assert!(
                !error
                    .as_deref()
                    .unwrap()
                    .contains("CustomInternalSecret778899")
            );
            let entry = trace_items.last().unwrap();
            assert!(
                !entry
                    .error
                    .as_deref()
                    .unwrap()
                    .contains("top_secret_xyz987654")
            );
            assert!(
                !entry
                    .error
                    .as_deref()
                    .unwrap()
                    .contains("CustomInternalSecret778899")
            );
            assert!(!entry.text.as_deref().unwrap().contains("ghp_0123456789"));
            assert!(
                !entry
                    .text
                    .as_deref()
                    .unwrap()
                    .contains("CustomInternalSecret778899")
            );
        } else {
            panic!("expected SubagentSummary");
        }
    }

    /// Verifies newline-free huge chunks stay bounded in `TerminalNormalizer` without unbounded growth.
    #[test]
    fn bounds_newline_free_huge_chunk_to_max_bytes() {
        let mut norm = super::super::terminal::TerminalNormalizer::new(64);
        let delta = norm.push(&"a".repeat(10_000));
        assert!(delta.truncated);
        assert!(norm.is_truncated());
        assert_eq!(norm.output().len(), 64);
    }

    /// Verifies ADR 0004 leading-edge 0 ms first-frame flush and 24 ms coalescing window math.
    #[test]
    fn leading_edge_flush_and_24ms_batch_window() {
        use crate::turn::live::{LiveTurnState, STREAM_BATCH_INTERVAL};
        use std::time::Duration;

        assert_eq!(STREAM_BATCH_INTERVAL, Duration::from_millis(24));
        let turn = crate::model::Turn {
            id: Uuid::new_v4(),
            kind: crate::session_ops::TurnKind::Standard,
            ordinal: 1,
            instance_id: Some("codex".into()),
            provider: Some("codex".into()),
            model_id: None,
            prompt: "prompt".into(),
            response: String::new(),
            status: pamu_provider_api::TurnStatus::Starting,
            permission_mode: pamu_provider_api::PermissionMode::ReadOnly,
            attachments: Vec::new(),
            references: Vec::new(),
            skills: Vec::new(),
            error: None,
            items: Vec::new(),
            failure: None,
            checkpoint: None,
            started_at: 100,
            completed_at: None,
        };
        let mut live = LiveTurnState::new(&turn);
        let t0 = tokio::time::Instant::now();
        assert!(!live.should_flush_leading_edge(STREAM_BATCH_INTERVAL, t0));

        live.push_text_delta("first ", 110);
        assert!(live.should_flush_leading_edge(STREAM_BATCH_INTERVAL, t0));
        assert_eq!(
            live.remaining_batch_delay(STREAM_BATCH_INTERVAL, t0),
            Duration::ZERO
        );

        let first_batch = live.drain_pending_changes_at(t0);
        assert_eq!(first_batch.len(), 1);

        // Deltas arriving inside the 24 ms window must coalesce rather than flush immediately.
        let t1 = t0 + Duration::from_millis(10);
        live.push_text_delta("second ", 120);
        live.push_text_delta("third", 125);
        assert!(!live.should_flush_leading_edge(STREAM_BATCH_INTERVAL, t1));
        assert_eq!(
            live.remaining_batch_delay(STREAM_BATCH_INTERVAL, t1),
            Duration::from_millis(14)
        );

        // Once the 24 ms window elapses, leading-edge flush becomes eligible again.
        let t2 = t0 + STREAM_BATCH_INTERVAL;
        assert!(live.should_flush_leading_edge(STREAM_BATCH_INTERVAL, t2));
        let second_batch = live.drain_pending_changes_at(t2);
        assert_eq!(second_batch.len(), 1);
        match &second_batch[0] {
            crate::model::ThreadChange::TextDelta { text, .. } => {
                assert_eq!(text, "second third");
            }
            other => panic!("expected coalesced TextDelta, got {other:?}"),
        }
    }

    /// Verifies in-place tool-output append and carriage-return/truncation replace frames stay
    /// identical between `LiveTurnState` items and drained `PendingDeltaQueue` events.
    #[test]
    fn tool_output_in_place_append_and_replace_match_normalizer() {
        use crate::turn::live::LiveTurnState;

        let turn = crate::model::Turn {
            id: Uuid::new_v4(),
            kind: crate::session_ops::TurnKind::Standard,
            ordinal: 1,
            instance_id: Some("codex".into()),
            provider: Some("codex".into()),
            model_id: None,
            prompt: "run".into(),
            response: String::new(),
            status: pamu_provider_api::TurnStatus::Starting,
            permission_mode: pamu_provider_api::PermissionMode::ReadOnly,
            attachments: Vec::new(),
            references: Vec::new(),
            skills: Vec::new(),
            error: None,
            items: Vec::new(),
            failure: None,
            checkpoint: None,
            started_at: 100,
            completed_at: None,
        };
        let mut live = LiveTurnState::new(&turn);
        let started = live.start_tool_call(
            "call-1".into(),
            ToolKind::Command,
            "shell".into(),
            "Run shell".into(),
            Some("echo hi".into()),
            None,
            110,
        );
        let item_id = started.id().to_string();

        assert!(live.push_tool_output_delta("call-1", "line1\n"));
        assert!(live.push_tool_output_delta("call-1", "line2\n"));
        let appended = live.drain_pending_changes();
        assert_eq!(appended.len(), 1);
        match &appended[0] {
            crate::model::ThreadChange::TurnItemDelta {
                text,
                replace,
                truncated,
                ..
            } => {
                assert_eq!(text, "line1\nline2\n");
                assert!(!replace);
                assert!(!truncated);
            }
            other => panic!("expected append TurnItemDelta, got {other:?}"),
        }

        // Carriage return triggers a replace frame that reuses item buffers in place.
        assert!(live.push_tool_output_delta("call-1", "progress 10%\rprogress 99%\n"));
        let replaced = live.drain_pending_changes();
        assert_eq!(replaced.len(), 1);
        match &replaced[0] {
            crate::model::ThreadChange::TurnItemDelta { text, replace, .. } => {
                assert!(*replace);
                assert_eq!(text, "line1\nline2\nprogress 99%\n");
            }
            other => panic!("expected replace TurnItemDelta, got {other:?}"),
        }
        let detail = live.get_item_detail(&item_id).expect("tool call detail");
        match detail {
            crate::model::TurnItemDetail::ToolCall { output, .. } => {
                assert_eq!(output.as_deref(), Some("line1\nline2\nprogress 99%\n"));
            }
            other => panic!("expected ToolCall detail, got {other:?}"),
        }
    }

    /// Verifies `LiveTurnState::complete_tool_call` redacts custom non-prefixed active session secrets.
    #[test]
    fn complete_tool_call_redacts_custom_active_session_secrets() {
        let secret = "OpaqueCustomCredentialValue54321";
        let turn = crate::model::Turn {
            id: Uuid::new_v4(),
            kind: crate::session_ops::TurnKind::Standard,
            ordinal: 1,
            instance_id: Some("codex".into()),
            provider: Some("codex".into()),
            model_id: None,
            prompt: "run".into(),
            response: String::new(),
            status: pamu_provider_api::TurnStatus::Running,
            permission_mode: pamu_provider_api::PermissionMode::ReadOnly,
            attachments: Vec::new(),
            references: Vec::new(),
            skills: Vec::new(),
            error: None,
            items: Vec::new(),
            failure: None,
            checkpoint: None,
            started_at: 100,
            completed_at: None,
        };
        let mut live = crate::turn::live::LiveTurnState::new(&turn);
        live.start_tool_call(
            "call-sec".into(),
            ToolKind::Command,
            "bash".into(),
            "Run".into(),
            None,
            None,
            110,
        );
        let item = live
            .complete_tool_call(
                "call-sec",
                pamu_provider_api::ToolCallStatus::Failed,
                None,
                None,
                Some(1),
                Some(format!("rejected token {secret} in stderr")),
                &[secret.to_string()],
                120,
            )
            .expect("completed tool item");
        let serialized = serde_json::to_string(&item).unwrap();
        assert!(!serialized.contains(secret));
        assert!(serialized.contains("[REDACTED]"));
    }

    /// Verifies settling unfinished items on parent-turn completion also settles open subagent trace entries.
    #[test]
    fn settle_unfinished_items_closes_open_subagent_trace_entries() {
        let turn_id = Uuid::new_v4();
        let turn = crate::model::Turn {
            id: turn_id,
            kind: crate::session_ops::TurnKind::Standard,
            ordinal: 1,
            instance_id: Some("claude".into()),
            provider: Some("claude".into()),
            model_id: None,
            prompt: "review".into(),
            response: String::new(),
            status: pamu_provider_api::TurnStatus::Running,
            permission_mode: pamu_provider_api::PermissionMode::ReadOnly,
            attachments: Vec::new(),
            references: Vec::new(),
            skills: Vec::new(),
            error: None,
            items: Vec::new(),
            failure: None,
            checkpoint: None,
            started_at: 100,
            completed_at: None,
        };
        let mut live = crate::turn::live::LiveTurnState::new(&turn);
        live.upsert_subagent_summary(
            &pamu_provider_api::SubagentLifecycleUpdate {
                native_subagent_id: "sub-1".into(),
                parent_tool_call_id: None,
                name: "Reviewer".into(),
                role: Some("reviewer".into()),
                task_title: Some("Audit".into()),
                prompt_preview: None,
                status: pamu_provider_api::SubagentStatus::Running,
                can_cancel: false,
                has_detailed_stream: true,
                current_step_summary: Some("Reading".into()),
                error: None,
            },
            &[],
            110,
        );
        live.update_subagent_step_summary(
            &pamu_provider_api::SubagentItemDelta {
                native_subagent_id: "sub-1".into(),
                item_id: "tool-1".into(),
                kind: pamu_provider_api::SubagentItemKind::ToolCall,
                title: Some("Read file".into()),
                tool_name: Some("Read".into()),
                tool_kind: Some(ToolKind::FileRead),
                status: Some(pamu_provider_api::ToolCallStatus::Running),
                text_delta: None,
                input_preview: None,
                output_delta: None,
                error: None,
                completed: false,
            },
            &[],
            120,
        );

        let settled = live.settle_open_items(pamu_provider_api::TurnStatus::Completed, 200);
        let subagent = settled
            .iter()
            .find(|item| matches!(item, crate::model::TurnItem::SubagentSummary { .. }))
            .expect("settled subagent summary");
        match subagent {
            crate::model::TurnItem::SubagentSummary {
                status,
                trace_items,
                ended_at,
                ..
            } => {
                assert!(status.is_terminal());
                assert_eq!(*ended_at, Some(200));
                assert_eq!(trace_items.len(), 1);
                assert!(trace_items[0].completed);
                assert_eq!(
                    trace_items[0].status,
                    Some(pamu_provider_api::ToolCallStatus::Completed)
                );
            }
            _ => unreachable!(),
        }
    }
}

mod projection {
    use pamu_provider_api::{ToolCallStatus, ToolKind};

    use crate::model::{AnsiSpan, TurnItem};

    use super::super::projection::{project_item_for_snapshot, project_item_for_snapshot_in_place};
    use super::super::terminal::MAX_SNAPSHOT_PREVIEW_BYTES;

    /// Verifies in-place snapshot projection matches borrowed projection across completed and live items.
    #[test]
    fn in_place_projection_matches_borrowed_projection() {
        let large_utf8 = "你好世界-".repeat(2000);
        let items = vec![
            TurnItem::Reasoning {
                id: "r-done".into(),
                text: large_utf8.clone(),
                truncated: false,
                has_more_detail: false,
                created_at: 10,
                completed_at: Some(20),
            },
            TurnItem::Reasoning {
                id: "r-live".into(),
                text: large_utf8.clone(),
                truncated: false,
                has_more_detail: true,
                created_at: 10,
                completed_at: None,
            },
            TurnItem::ToolCall {
                id: "t-plain".into(),
                call_id: "c-1".into(),
                tool_kind: ToolKind::Command,
                tool_name: "Bash".into(),
                title: "plain".into(),
                status: ToolCallStatus::Completed,
                command: Some("echo".into()),
                input: Some(large_utf8.clone()),
                input_truncated: false,
                output: Some(large_utf8.clone()),
                output_spans: Vec::new(),
                output_truncated: false,
                result: Some(large_utf8.clone()),
                result_truncated: false,
                exit_code: Some(0),
                error: Some(large_utf8.clone()),
                has_more_detail: false,
                started_at: 10,
                completed_at: Some(20),
            },
            TurnItem::ToolCall {
                id: "t-spans".into(),
                call_id: "c-2".into(),
                tool_kind: ToolKind::Command,
                tool_name: "Bash".into(),
                title: "spans".into(),
                status: ToolCallStatus::Completed,
                command: Some("cargo test".into()),
                input: Some("short".into()),
                input_truncated: false,
                output: Some(format!("{large_utf8}{large_utf8}")),
                output_spans: vec![
                    AnsiSpan {
                        text: large_utf8.clone(),
                        fg: Some("red".into()),
                        ..AnsiSpan::default()
                    },
                    AnsiSpan {
                        text: large_utf8.clone(),
                        fg: Some("green".into()),
                        ..AnsiSpan::default()
                    },
                ],
                output_truncated: false,
                result: None,
                result_truncated: false,
                exit_code: Some(0),
                error: None,
                has_more_detail: false,
                started_at: 10,
                completed_at: Some(20),
            },
        ];

        for is_live in [false, true] {
            for item in &items {
                let expected = project_item_for_snapshot(item, is_live);
                let mut actual = item.clone();
                project_item_for_snapshot_in_place(&mut actual, is_live);
                assert_eq!(actual, expected, "mismatch for is_live={is_live}");
                if !is_live
                    && let TurnItem::ToolCall {
                        input,
                        output,
                        result,
                        error,
                        has_more_detail,
                        ..
                    } = &actual
                {
                    assert!(*has_more_detail);
                    assert!(input.as_deref().map_or(0, str::len) <= MAX_SNAPSHOT_PREVIEW_BYTES);
                    assert!(output.as_deref().map_or(0, str::len) <= MAX_SNAPSHOT_PREVIEW_BYTES);
                    assert!(result.as_deref().map_or(0, str::len) <= MAX_SNAPSHOT_PREVIEW_BYTES);
                    assert!(error.as_deref().map_or(0, str::len) <= MAX_SNAPSHOT_PREVIEW_BYTES);
                }
            }
        }
    }
}
