//! Public API acceptance tests for `pamu-adapter-support` turn tracking, NDJSON request-response
//! correlation, session channel wiring, and inline prompt attachment preparation.

use std::{collections::VecDeque, fs, future::Future, time::Duration};

use pamu_adapter_support::{
    attachments::{prepare_prompt_attachments, prepare_prompt_attachments_async},
    session::{
        CorrelationAction, DEFAULT_COMMAND_CHANNEL_CAPACITY, DEFAULT_EVENT_CHANNEL_CAPACITY,
        JsonFrameTransport, NdjsonChannel, emit, session_channels,
    },
    turn::{
        MAX_REASONING_BYTES, MAX_TOOL_OUTPUT_TRACK_BYTES, NativeOutcome, ReasoningTrack,
        ToolCallCompletion, ToolCallStart, ToolCallUpdate, TurnDriver,
    },
};
use pamu_provider_api::{
    FailureCategory, ProviderCommand, ProviderEvent, ProviderFailure, ToolCallStatus, ToolKind,
    TurnAttachmentDelivery, TurnAttachmentMeta, TurnAttachmentSource, TurnStatus,
    util::encode_base64,
};
use serde_json::{Value, json};
use uuid::Uuid;

/// Builds a sample `ToolCallStart` fixture for turn driver tests.
fn sample_start(call_id: &str, title: &str) -> ToolCallStart {
    ToolCallStart {
        call_id: call_id.into(),
        kind: ToolKind::Command,
        tool_name: "bash".into(),
        title: title.into(),
        command: Some(title.into()),
        input: Some(format!(r#"{{"command":"{title}"}}"#)),
    }
}

/// Builds a sample `ToolCallUpdate` with only `title` populated.
fn title_update(call_id: &str, title: Option<&str>) -> ToolCallUpdate {
    ToolCallUpdate {
        call_id: call_id.into(),
        kind: None,
        tool_name: None,
        title: title.map(str::to_string),
        command: None,
        input: None,
        status: None,
    }
}

/// Builds a test attachment metadata record pointing at `path`.
fn attachment_meta(
    id: &str,
    name: &str,
    mime: &str,
    size_bytes: u64,
    path: &str,
) -> TurnAttachmentMeta {
    TurnAttachmentMeta {
        id: id.into(),
        file_name: name.into(),
        mime_type: mime.into(),
        size_bytes,
        source: TurnAttachmentSource::Picker,
        delivery: TurnAttachmentDelivery::InlineImage,
        claimed_path: Some(path.into()),
        thumbnail_data_url: None,
    }
}

/// In-memory fake `JsonFrameTransport` recording outbound frames and serving scripted inbound frames.
struct MockTransport {
    sent: Vec<Value>,
    incoming: VecDeque<Option<Value>>,
    stall_on_empty: bool,
}

impl MockTransport {
    /// Creates a mock transport seeded with inbound frames (ending in EOF unless `stall_on_empty` is set).
    fn new(frames: Vec<Value>) -> Self {
        Self {
            sent: Vec::new(),
            incoming: frames.into_iter().map(Some).collect(),
            stall_on_empty: false,
        }
    }
}

impl JsonFrameTransport for MockTransport {
    fn send_json(&mut self, value: &Value) -> impl Future<Output = Result<(), String>> + Send {
        self.sent.push(value.clone());
        async { Ok(()) }
    }

    fn receive_json(&mut self) -> impl Future<Output = Result<Option<Value>, String>> + Send {
        let next = self.incoming.pop_front();
        let stall = self.stall_on_empty;
        async move {
            match next {
                Some(frame) => Ok(frame),
                None if stall => std::future::pending().await,
                None => Ok(None),
            }
        }
    }
}

/// Verifies `ReasoningTrack` enforces the 64 KiB prefix cap on multi-byte UTF-8 boundaries,
/// freezes the prefix once saturated, and deduplicates multiple cumulative snapshots past the cap.
#[test]
fn reasoning_track_caps_at_64_kib_utf8_boundary_and_deduplicates_snapshots() {
    let mut track = ReasoningTrack::new();
    let chunk = "思".repeat(5_000); // 15,000 bytes (3 bytes/char)
    for _ in 0..5 {
        assert_eq!(track.reconcile(&chunk, true), chunk);
    }

    let expected_prefix_len = (MAX_REASONING_BYTES / 3) * 3;
    assert!(track.prefix().len() <= MAX_REASONING_BYTES);
    assert_eq!(track.prefix().len(), expected_prefix_len);
    assert_eq!(track.emitted_bytes(), 75_000);

    let full_streamed = chunk.repeat(5);
    assert_eq!(track.reconcile(&full_streamed, false), "");

    let with_tail = format!("{full_streamed}tail");
    assert_eq!(track.reconcile(&with_tail, false), "tail");
    assert_eq!(track.emitted_bytes(), 75_004);
    assert_eq!(track.prefix().len(), expected_prefix_len);

    let with_more = format!("{with_tail}-more");
    assert_eq!(track.reconcile(&with_more, false), "-more");
    assert_eq!(track.emitted_bytes(), 75_009);
    assert_eq!(track.prefix().len(), expected_prefix_len);
}

/// Verifies reasoning delta vs cumulative dedup, rewrite rejection, and single-shot completion.
#[test]
fn turn_driver_reconciles_reasoning_deltas_snapshots_and_single_completion() {
    let mut driver = TurnDriver::<()>::new(Uuid::new_v4());
    assert!(driver.complete_reasoning("r-unseen").is_none());

    assert!(matches!(
        driver.push_reasoning("r1", "step 1. ", true),
        Some(ProviderEvent::ReasoningDelta { ref item_id, ref text, .. })
            if item_id == "r1" && text == "step 1. "
    ));
    assert!(driver.push_reasoning("r1", "step 1. ", false).is_none());
    assert!(matches!(
        driver.push_reasoning("r1", "step 1. step 2.", false),
        Some(ProviderEvent::ReasoningDelta { ref text, .. }) if text == "step 2."
    ));
    assert!(
        driver
            .push_reasoning("r1", "completely different", false)
            .is_none()
    );
    assert!(matches!(
        driver.complete_reasoning("r1"),
        Some(ProviderEvent::ReasoningCompleted { ref item_id, .. }) if item_id == "r1"
    ));
    assert!(driver.complete_reasoning("r1").is_none());
}

/// Verifies tool call start/update/complete deduplication, late update/output rejection,
/// and bounded cumulative vs incremental output snapshot diffing.
#[test]
fn tool_call_track_deduplicates_lifecycle_and_diffs_output_snapshots() {
    let mut driver = TurnDriver::<()>::new(Uuid::new_v4());

    let start = sample_start("call-1", "cargo test");
    assert!(matches!(
        driver.start_tool(start.clone()),
        Some(ProviderEvent::ToolCallStarted { ref call_id, .. }) if call_id == "call-1"
    ));
    assert!(driver.start_tool(start).is_none());

    assert!(matches!(
        driver.start_or_update_tool(sample_start("call-1", "cargo test --all")),
        Some(ProviderEvent::ToolCallUpdated { ref title, .. })
            if title.as_deref() == Some("cargo test --all")
    ));
    assert_eq!(
        driver.tracked_tool("call-1").unwrap().title,
        "cargo test --all"
    );
    assert!(driver.update_tool(title_update("call-1", None)).is_none());

    let big = "出".repeat(12_000); // 36,000 bytes (3 bytes/char)
    assert!(matches!(
        driver.push_tool_output_snapshot("call-1", &big),
        Some(ProviderEvent::ToolCallOutputDelta { ref chunk, .. }) if chunk == &big
    ));
    let bigger = format!("{big}{big}"); // 72,000 bytes > 64 KiB
    assert!(matches!(
        driver.push_tool_output_snapshot("call-1", &bigger),
        Some(ProviderEvent::ToolCallOutputDelta { ref chunk, .. }) if chunk == &big
    ));
    let tracked = driver.tracked_tool("call-1").unwrap();
    assert_eq!(
        tracked.emitted_output_prefix().len(),
        (MAX_TOOL_OUTPUT_TRACK_BYTES / 3) * 3
    );
    assert_eq!(tracked.emitted_output_bytes(), 72_000);
    assert!(
        driver
            .push_tool_output_snapshot("call-1", &bigger)
            .is_none()
    );
    let with_tail = format!("{bigger}done\n");
    assert!(matches!(
        driver.push_tool_output_snapshot("call-1", &with_tail),
        Some(ProviderEvent::ToolCallOutputDelta { ref chunk, .. }) if chunk == "done\n"
    ));
    // A stale/shorter cumulative snapshot past the 64 KiB prefix cap must be ignored rather than re-emitted.
    assert!(
        driver
            .push_tool_output_snapshot("call-1", &bigger)
            .is_none()
    );
    assert!(matches!(
        driver.push_tool_output_snapshot("call-1", "separate-line\n"),
        Some(ProviderEvent::ToolCallOutputDelta { ref chunk, .. }) if chunk == "separate-line\n"
    ));

    let completion = ToolCallCompletion {
        call_id: "call-1".into(),
        status: ToolCallStatus::Completed,
        output: Some("ok".into()),
        result: None,
        exit_code: Some(0),
        error: None,
    };
    assert!(matches!(
        driver.complete_tool(completion.clone()),
        Some(ProviderEvent::ToolCallCompleted { ref call_id, status: ToolCallStatus::Completed, .. })
            if call_id == "call-1"
    ));
    assert!(driver.complete_tool(completion).is_none());
    assert!(
        driver
            .update_tool(title_update("call-1", Some("late")))
            .is_none()
    );
    assert!(driver.push_tool_output_delta("call-1", "late").is_none());
    assert!(driver.push_tool_output_snapshot("call-1", "late").is_none());

    let orphan = ToolCallCompletion {
        call_id: "call-orphan".into(),
        status: ToolCallStatus::Failed,
        output: None,
        result: None,
        exit_code: None,
        error: Some("failed".into()),
    };
    assert!(driver.complete_tool(orphan.clone()).is_some());
    assert!(driver.complete_tool(orphan).is_none());
}

/// Verifies pending interaction registration, predicate lookup, and single-consumption take.
#[test]
fn turn_driver_tracks_open_find_and_take_requests() {
    let mut driver = TurnDriver::<String>::new(Uuid::new_v4());
    let (req_a, req_b) = (Uuid::new_v4(), Uuid::new_v4());
    driver.open_request(req_a, "native-a".into());
    driver.open_request(req_b, "native-b".into());
    assert_eq!(driver.find_request_where(|p| p == "native-b"), Some(req_b));
    assert_eq!(driver.find_request_where(|p| p == "missing"), None);
    assert_eq!(driver.take_request(req_a).as_deref(), Some("native-a"));
    assert_eq!(driver.take_request(req_a), None);
    assert_eq!(driver.find_request_where(|p| p == "native-a"), None);
}

/// Verifies stopping precedence over native outcomes and structured failure detail propagation.
#[test]
fn turn_driver_enforces_stopping_precedence_and_failure_propagation() {
    let failure = ProviderFailure {
        category: FailureCategory::RateLimit,
        code: Some("rate_limit_exceeded".into()),
        retryable: true,
        summary: "too many requests".into(),
        detail: None,
        reset_at_ms: None,
        retry_after_ms: None,
    };

    let mut stopping = TurnDriver::<()>::new(Uuid::new_v4());
    assert!(stopping.mark_stopping());
    assert!(!stopping.mark_stopping());
    assert!(stopping.is_stopping());
    assert!(matches!(
        stopping.finish_with_failure(NativeOutcome::Failed("boom".into()), Some(failure.clone())),
        ProviderEvent::TurnFinished {
            status: TurnStatus::Interrupted,
            error: None,
            failure: None,
            ..
        }
    ));

    let failing = TurnDriver::<()>::new(Uuid::new_v4());
    assert!(matches!(
        failing.finish_with_failure(NativeOutcome::Failed("too many requests".into()), Some(failure)),
        ProviderEvent::TurnFinished {
            status: TurnStatus::Failed,
            error: Some(ref msg),
            failure: Some(ref f),
            ..
        } if msg == "too many requests"
            && f.category == FailureCategory::RateLimit
            && f.code.as_deref() == Some("rate_limit_exceeded")
    ));

    let completed = TurnDriver::<()>::new(Uuid::new_v4());
    assert!(matches!(
        completed.finish(NativeOutcome::Completed),
        ProviderEvent::TurnFinished {
            status: TurnStatus::Completed,
            error: None,
            failure: None,
            ..
        }
    ));

    // Duplicate begin_compaction during an active cycle must keep captured post-compaction usage.
    let mut dup = TurnDriver::<()>::new(Uuid::new_v4());
    let turn_id = dup.id();
    assert!(matches!(
        dup.begin_compaction(),
        Some(ProviderEvent::CompactionStarted { .. })
    ));
    assert!(
        dup.record_compaction_context_usage(pamu_provider_api::ContextUsage {
            used_tokens: 4200,
            max_tokens: Some(128_000),
        })
        .is_none()
    );
    assert!(dup.begin_compaction().is_none());
    let settled = dup.complete_compaction(None, None);
    assert_eq!(settled.len(), 1);
    assert!(matches!(
        settled[0],
        ProviderEvent::CompactionCompleted {
            turn_id: id,
            usage: Some(pamu_provider_api::ContextUsage { used_tokens: 4200, .. }),
            ..
        } if id == turn_id
    ));

    // Explicit fail_compaction must still emit CompactionFailed even without an earlier start frame.
    let mut startless = TurnDriver::<()>::new(Uuid::new_v4());
    assert!(matches!(
        startless.fail_compaction("upstream compaction rejected"),
        Some(ProviderEvent::CompactionFailed { .. })
    ));
    assert!(startless.fail_compaction("duplicate failure").is_none());
}

/// Verifies `session_channels` allocates working command and event channels with standard capacities.
#[tokio::test]
async fn session_channels_wires_command_and_event_pipes() {
    let (mut session, mut input, output) = session_channels();
    assert_eq!(
        session.commands.capacity(),
        DEFAULT_COMMAND_CHANNEL_CAPACITY
    );
    assert_eq!(output.capacity(), DEFAULT_EVENT_CHANNEL_CAPACITY);

    session
        .commands
        .send(ProviderCommand::Shutdown)
        .await
        .unwrap();
    assert!(matches!(
        input.recv().await,
        Some(ProviderCommand::Shutdown)
    ));

    emit(
        &output,
        "Test",
        ProviderEvent::Disconnected {
            reason: "done".into(),
        },
    )
    .await
    .unwrap();
    assert!(matches!(
        session.events.recv().await,
        Some(ProviderEvent::Disconnected { reason }) if reason == "done"
    ));
}

/// Verifies correlated NDJSON requests preserve interleaved notifications in FIFO order
/// while replying to and discarding out-of-turn server reverse requests.
#[tokio::test]
async fn ndjson_channel_buffers_interleaved_notifications_and_replies_to_reverse_requests() {
    let transport = MockTransport::new(vec![
        json!({ "method": "turn/started", "params": { "seq": 1 } }),
        json!({ "id": "srv-9", "method": "item/approval", "params": {} }),
        json!({ "method": "item/delta", "params": { "seq": 2 } }),
        json!({ "id": 42, "result": { "ok": true } }),
        json!({ "method": "turn/completed", "params": { "seq": 3 } }),
    ]);
    let mut channel = NdjsonChannel::new(transport);

    let result = channel
        .request_within(
            &json!({ "id": 42, "method": "thread/resume" }),
            Duration::from_secs(2),
            "eof",
            "timeout",
            |frame| {
                if frame.get("method").is_none() && frame["id"].as_u64() == Some(42) {
                    CorrelationAction::Matched(Ok(frame["result"].clone()))
                } else if let Some(id) = frame.get("id").filter(|_| frame.get("method").is_some()) {
                    CorrelationAction::ReplyAndDiscard(json!({
                        "id": id,
                        "error": { "code": -32601 }
                    }))
                } else {
                    CorrelationAction::Buffer
                }
            },
        )
        .await
        .unwrap();

    assert_eq!(result, json!({ "ok": true }));
    assert_eq!(channel.buffered_len(), 2);
    assert_eq!(channel.dropped_buffered_count(), 0);

    // Next reads replay the 2 buffered notifications in exact arrival order before live frames.
    assert_eq!(
        channel.next_frame().await.unwrap(),
        Some(json!({ "method": "turn/started", "params": { "seq": 1 } }))
    );
    assert_eq!(
        channel.next_frame().await.unwrap(),
        Some(json!({ "method": "item/delta", "params": { "seq": 2 } }))
    );
    assert_eq!(
        channel.next_frame().await.unwrap(),
        Some(json!({ "method": "turn/completed", "params": { "seq": 3 } }))
    );
    assert_eq!(channel.next_frame().await.unwrap(), None);

    // Verify the initial request and reverse-request rejection were both sent.
    let inner = channel.into_inner();
    assert_eq!(inner.sent.len(), 2);
    assert_eq!(inner.sent[0]["method"], "thread/resume");
    assert_eq!(inner.sent[1]["id"], "srv-9");
    assert_eq!(inner.sent[1]["error"]["code"], -32601);
}

/// Verifies the notification buffer enforces its upper bound by evicting the oldest frames FIFO
/// when hitting the exact limit and overflowing past it.
#[tokio::test]
async fn ndjson_channel_enforces_bounded_buffer_with_oldest_eviction() {
    let mut frames: Vec<Value> = (0..5)
        .map(|seq| json!({ "type": "notice", "seq": seq }))
        .collect();
    frames.push(json!({ "type": "response", "id": "req-1", "data": "ready" }));

    let mut channel = NdjsonChannel::with_max_buffered(MockTransport::new(frames), 3);
    let response = channel
        .request_within(
            &json!({ "type": "get_state", "id": "req-1" }),
            Duration::from_secs(2),
            "eof",
            "timeout",
            |frame| {
                if frame["type"] == "response" && frame["id"] == "req-1" {
                    CorrelationAction::Matched(Ok(frame["data"].clone()))
                } else {
                    CorrelationAction::Buffer
                }
            },
        )
        .await
        .unwrap();

    assert_eq!(response, json!("ready"));
    assert_eq!(channel.buffered_len(), 3);
    assert_eq!(channel.dropped_buffered_count(), 2);

    // Oldest frames (seq 0, 1) were evicted; newest 3 (seq 2, 3, 4) remain in order.
    assert_eq!(channel.next_frame().await.unwrap().unwrap()["seq"], 2);
    assert_eq!(channel.next_frame().await.unwrap().unwrap()["seq"], 3);
    assert_eq!(channel.next_frame().await.unwrap().unwrap()["seq"], 4);
    assert_eq!(channel.next_frame().await.unwrap(), None);
}

/// Verifies EOF and timeout failures propagate their configured error messages cleanly.
#[tokio::test]
async fn ndjson_channel_reports_eof_and_timeout_errors() {
    let mut eof_channel = NdjsonChannel::new(MockTransport::new(vec![]));
    let err = eof_channel
        .request_within(
            &json!({ "id": 1 }),
            Duration::from_secs(1),
            "process exited",
            "timed out",
            |_| CorrelationAction::<Result<Value, String>>::Buffer,
        )
        .await
        .unwrap_err();
    assert_eq!(err, "process exited");

    let mut stalling = MockTransport::new(vec![]);
    stalling.stall_on_empty = true;
    let mut timeout_channel = NdjsonChannel::new(stalling);
    let err = timeout_channel
        .request_within(
            &json!({ "id": 2 }),
            Duration::from_millis(20),
            "process exited",
            "rpc timed out",
            |_| CorrelationAction::<Result<Value, String>>::Buffer,
        )
        .await
        .unwrap_err();
    assert_eq!(err, "rpc timed out");
}

/// Verifies `prepare_prompt_attachments` enforces single/total caps, marks overflowed and
/// non-image files as path references, and preserves leading `/command` prefixes.
#[test]
fn prepares_inline_images_within_caps_and_marks_fallbacks() {
    let dir = std::env::temp_dir().join(format!("pamu-att-test-{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let img1 = dir.join("a.png");
    let img2 = dir.join("b.png");
    let pdf = dir.join("doc.pdf");
    fs::write(&img1, b"12345").unwrap();
    fs::write(&img2, b"67890").unwrap();
    fs::write(&pdf, b"%PDF").unwrap();

    let attachments = vec![
        attachment_meta("1", "a.png", "image/png", 5, &img1.to_string_lossy()),
        attachment_meta("2", "b.png", "image/png", 5, &img2.to_string_lossy()),
        attachment_meta("3", "doc.pdf", "application/pdf", 4, &pdf.to_string_lossy()),
    ];

    // Total cap 8 bytes: `a.png` (5B) inlines, `b.png` (5B) overflows -> path reference, `doc.pdf` -> path reference.
    let prepared = prepare_prompt_attachments("/review inspect", &attachments, true, 10, 8);
    assert_eq!(prepared.inline_images.len(), 1);
    assert_eq!(prepared.inline_images[0].file_name, "a.png");
    assert_eq!(
        prepared.inline_images[0].data_uri(),
        format!("data:image/png;base64,{}", encode_base64(b"12345"))
    );
    assert!(
        prepared
            .prompt_text
            .starts_with("/review inspect\n\nAttached files:\n")
    );
    let a_line = prepared
        .prompt_text
        .lines()
        .find(|line| line.contains("a.png"))
        .unwrap();
    let b_line = prepared
        .prompt_text
        .lines()
        .find(|line| line.contains("b.png"))
        .unwrap();
    let pdf_line = prepared
        .prompt_text
        .lines()
        .find(|line| line.contains("doc.pdf"))
        .unwrap();
    assert!(!a_line.ends_with("(path reference)"));
    assert!(b_line.ends_with("(path reference)"));
    assert!(pdf_line.ends_with("(path reference)"));

    // When `allow_inline` is false, all images fall back to path references.
    let no_inline = prepare_prompt_attachments("hello", &attachments, false, 100, 100);
    assert!(no_inline.inline_images.is_empty());
    assert_eq!(no_inline.prompt_text.matches("(path reference)").count(), 3);

    let _ = fs::remove_dir_all(&dir);
}

/// Verifies `prepare_prompt_attachments_async` offloads raster reads cleanly and fast-paths empty lists.
#[tokio::test]
async fn prepares_prompt_attachments_async_off_worker() {
    let empty = prepare_prompt_attachments_async("plain".into(), Vec::new(), true, 10, 10).await;
    assert_eq!(empty.prompt_text, "plain");
    assert!(empty.inline_images.is_empty());

    let dir = std::env::temp_dir().join(format!("pamu-att-async-{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let img = dir.join("shot.png");
    fs::write(&img, b"hello").unwrap();
    let attachments = vec![attachment_meta(
        "1",
        "shot.png",
        "image/png",
        5,
        &img.to_string_lossy(),
    )];
    let prepared =
        prepare_prompt_attachments_async("inspect".into(), attachments, true, 10, 10).await;
    assert_eq!(prepared.inline_images.len(), 1);
    assert_eq!(prepared.inline_images[0].base64, encode_base64(b"hello"));
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn rate_limit_timing_extracts_json_and_text_resets_and_retry_after() {
    use pamu_adapter_support::failure::{
        build_provider_failure_with_hint, extract_rate_limit_timing,
    };
    use serde_json::json;

    let hint = json!({
        "resetsAt": 1_760_000_500_i64,
        "retryAfter": 45
    });
    let (reset, retry) = extract_rate_limit_timing("HTTP 429 rate limit", Some(&hint));
    assert_eq!(reset, Some(1_760_000_500_000));
    assert_eq!(retry, Some(45_000));

    let failure = build_provider_failure_with_hint(
        Some("rate_limit_exceeded".into()),
        Some(429),
        "Too many requests. Try again in 2m 15s (at 2026-06-01T12:00:00Z).",
        None,
        None,
    );
    assert_eq!(failure.category, FailureCategory::RateLimit);
    assert_eq!(failure.retry_after_ms, Some(135_000));
    assert!(failure.reset_at_ms.is_some());

    // Codex human-readable `Try again at ...` fallback parsing resolves naive wall-clock times in local timezone.
    let expected_local_ms = jiff::tz::TimeZone::system()
        .to_ambiguous_timestamp(jiff::civil::date(2026, 12, 7).at(15, 45, 0, 0))
        .compatible()
        .unwrap()
        .as_millisecond();
    let (codex_human, _) = extract_rate_limit_timing(
        "You've hit your usage limit. Try again at Dec 7, 2026, 3:45 PM.",
        None,
    );
    assert_eq!(codex_human, Some(expected_local_ms));
    let (codex_ymd, _) =
        extract_rate_limit_timing("Rate limit reached. Try again at 2026-12-07 15:45:00", None);
    assert_eq!(codex_ymd, Some(expected_local_ms));
    let (explicit_utc, _) = extract_rate_limit_timing(
        "Rate limit reached. Try again at 2026-12-07T15:45:00Z",
        None,
    );
    assert_eq!(explicit_utc, Some(1_796_658_300_000));

    let (no_space_pm, _) = extract_rate_limit_timing(
        "You've hit your usage limit. Try again at Dec 7, 2026, 3:45PM UTC.",
        None,
    );
    assert_eq!(no_space_pm, Some(1_796_658_300_000));
}

#[test]
fn auth_json_and_failure_status_code_boundaries_ignore_empty_and_substrings() {
    use pamu_adapter_support::{auth::read_auth_json_providers, failure::build_provider_failure};

    let dir = std::env::temp_dir().join(format!("pamu-auth-test-{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let auth_path = dir.join("auth.json");
    fs::write(
        &auth_path,
        r#"{
            "$schema": "https://example.com/schema.json",
            "empty_obj": {},
            "blank_nested": { "api_key": "   ", "enabled": false, "$note": "ignored" },
            "valid_nested": { "tokens": { "access": "tok-123" } }
        }"#,
    )
    .unwrap();
    assert_eq!(
        read_auth_json_providers(&auth_path),
        Some(vec!["valid_nested".to_string()])
    );
    let _ = fs::remove_dir_all(&dir);

    let false_pos_4290 = build_provider_failure(None, None, "Bind failed on port 4290", None);
    assert_eq!(false_pos_4290.category, FailureCategory::Provider);

    let false_pos_4012 = build_provider_failure(None, None, "Record id_4012 rejected", None);
    assert_eq!(false_pos_4012.category, FailureCategory::Provider);

    let real_429 = build_provider_failure(None, None, "HTTP 429 rate limited", None);
    assert_eq!(real_429.category, FailureCategory::RateLimit);

    let real_401 = build_provider_failure(None, None, "HTTP 401 unauthorized request", None);
    assert_eq!(real_401.category, FailureCategory::Auth);

    let real_403 = build_provider_failure(None, None, "Error [403] forbidden", None);
    assert_eq!(real_403.category, FailureCategory::Auth);
}

/// Verifies `ToolCallTrack::complete` immediately releases the 64 KiB `emitted_output_prefix`
/// allocation and enforces LRU caps on `calls` and `completed`.
#[test]
fn tool_call_track_enforces_memory_bounds_and_releases_completed_prefix() {
    use pamu_adapter_support::turn::{MAX_COMPLETED_TOOL_CALLS, MAX_TRACKED_TOOL_CALLS};

    let mut driver = TurnDriver::<()>::new(Uuid::new_v4());
    assert!(
        driver
            .start_tool(sample_start("big-call", "cat log"))
            .is_some()
    );
    let payload = "x".repeat(MAX_TOOL_OUTPUT_TRACK_BYTES);
    assert!(
        driver
            .push_tool_output_snapshot("big-call", &payload)
            .is_some()
    );
    assert_eq!(
        driver
            .tracked_tool("big-call")
            .unwrap()
            .emitted_output_prefix()
            .len(),
        MAX_TOOL_OUTPUT_TRACK_BYTES
    );
    assert!(
        driver
            .complete_tool(ToolCallCompletion {
                call_id: "big-call".into(),
                status: ToolCallStatus::Completed,
                output: None,
                result: None,
                exit_code: Some(0),
                error: None,
            })
            .is_some()
    );
    let settled = driver.tracked_tool("big-call").unwrap();
    assert!(settled.is_completed());
    assert!(settled.emitted_output_prefix().is_empty());
    assert!(driver.push_tool_output_delta("big-call", "late").is_none());

    let mut tool_driver = TurnDriver::<()>::new(Uuid::new_v4());
    for idx in 0..MAX_TRACKED_TOOL_CALLS {
        let id = format!("call-{idx}");
        assert!(tool_driver.start_tool(sample_start(&id, "echo")).is_some());
    }
    assert_eq!(tool_driver.tools().tracked_len(), MAX_TRACKED_TOOL_CALLS);
    assert!(
        tool_driver
            .start_tool(sample_start("call-overflow", "echo"))
            .is_some()
    );
    assert_eq!(tool_driver.tools().tracked_len(), MAX_TRACKED_TOOL_CALLS);
    assert!(tool_driver.tracked_tool("call-0").is_none());
    assert!(tool_driver.tracked_tool("call-overflow").is_some());

    for idx in 0..=MAX_COMPLETED_TOOL_CALLS {
        let id = format!("done-{idx}");
        assert!(
            tool_driver
                .complete_tool(ToolCallCompletion {
                    call_id: id,
                    status: ToolCallStatus::Completed,
                    output: None,
                    result: None,
                    exit_code: Some(0),
                    error: None,
                })
                .is_some()
        );
    }
    assert_eq!(
        tool_driver.tools().completed_len(),
        MAX_COMPLETED_TOOL_CALLS
    );
}

/// Verifies `TurnDriver` enforces LRU caps on text blocks, reasoning items, and pending requests.
#[test]
fn turn_driver_enforces_lru_bounds_on_blocks_reasoning_and_requests() {
    use pamu_adapter_support::turn::{
        MAX_PENDING_INTERACTION_REQUESTS, MAX_TRACKED_REASONING_ITEMS, MAX_TRACKED_TEXT_BLOCKS,
    };

    let mut driver = TurnDriver::<u32>::new(Uuid::new_v4());
    for idx in 0..MAX_TRACKED_TEXT_BLOCKS {
        assert!(driver.push_text(&format!("blk-{idx}"), "a", true).is_some());
    }
    assert_eq!(driver.tracked_text_block_count(), MAX_TRACKED_TEXT_BLOCKS);
    assert!(driver.push_text("blk-overflow", "b", true).is_some());
    assert_eq!(driver.tracked_text_block_count(), MAX_TRACKED_TEXT_BLOCKS);

    for idx in 0..MAX_TRACKED_REASONING_ITEMS {
        assert!(
            driver
                .push_reasoning(&format!("rsn-{idx}"), "think", true)
                .is_some()
        );
    }
    assert_eq!(
        driver.tracked_reasoning_count(),
        MAX_TRACKED_REASONING_ITEMS
    );
    assert!(
        driver
            .push_reasoning("rsn-overflow", "think", true)
            .is_some()
    );
    assert_eq!(
        driver.tracked_reasoning_count(),
        MAX_TRACKED_REASONING_ITEMS
    );
    assert!(driver.complete_reasoning("rsn-0").is_none());

    let mut first_req = None;
    for idx in 0..MAX_PENDING_INTERACTION_REQUESTS {
        let id = Uuid::new_v4();
        if first_req.is_none() {
            first_req = Some(id);
        }
        driver.open_request(id, idx as u32);
    }
    assert_eq!(
        driver.pending_request_count(),
        MAX_PENDING_INTERACTION_REQUESTS
    );
    let overflow_req = Uuid::new_v4();
    driver.open_request(overflow_req, 999);
    assert_eq!(
        driver.pending_request_count(),
        MAX_PENDING_INTERACTION_REQUESTS
    );
    assert!(driver.take_request(first_req.unwrap()).is_none());
    assert_eq!(driver.take_request(overflow_req), Some(999));
}

/// Verifies completed tool calls do not promote to MRU so they evict before active calls past 512.
#[test]
fn completed_tools_evict_before_active_calls() {
    use pamu_adapter_support::turn::MAX_TRACKED_TOOL_CALLS;

    let mut driver = TurnDriver::<()>::new(Uuid::new_v4());
    // Insert `done-first`, complete it (must stay LRU via `peek_mut`), then insert active calls to overflow.
    assert!(
        driver
            .start_tool(sample_start("done-first", "echo first"))
            .is_some()
    );
    for idx in 1..MAX_TRACKED_TOOL_CALLS {
        assert!(
            driver
                .start_tool(sample_start(&format!("active-{idx}"), "work"))
                .is_some()
        );
    }
    assert!(
        driver
            .complete_tool(ToolCallCompletion {
                call_id: "done-first".into(),
                status: ToolCallStatus::Completed,
                output: None,
                result: None,
                exit_code: Some(0),
                error: None,
            })
            .is_some()
    );
    assert!(
        driver
            .start_tool(sample_start("active-overflow", "work"))
            .is_some()
    );
    assert!(
        driver.tracked_tool("done-first").is_none(),
        "completing a call must not promote it over active calls in the LRU"
    );
    assert!(driver.tracked_tool("active-1").is_some());
    assert!(driver.tracked_tool("active-overflow").is_some());
}

/// Verifies `completed` deduplicates up to exact `MAX_COMPLETED_TOOL_CALLS` (2048) before evicting at 2049.
#[test]
fn completed_tool_dedup_cap_exact_boundaries() {
    use pamu_adapter_support::turn::MAX_COMPLETED_TOOL_CALLS;

    let mut cap_driver = TurnDriver::<()>::new(Uuid::new_v4());
    for idx in 0..MAX_COMPLETED_TOOL_CALLS {
        assert!(
            cap_driver
                .complete_tool(ToolCallCompletion {
                    call_id: format!("done-{idx}"),
                    status: ToolCallStatus::Completed,
                    output: None,
                    result: None,
                    exit_code: Some(0),
                    error: None,
                })
                .is_some()
        );
    }
    assert_eq!(cap_driver.tools().completed_len(), MAX_COMPLETED_TOOL_CALLS);
    assert!(
        cap_driver
            .complete_tool(ToolCallCompletion {
                call_id: "done-0".into(),
                status: ToolCallStatus::Completed,
                output: None,
                result: None,
                exit_code: Some(0),
                error: None,
            })
            .is_none(),
        "done-0 must still be deduplicated at exact MAX_COMPLETED_TOOL_CALLS"
    );
    assert!(
        cap_driver
            .complete_tool(ToolCallCompletion {
                call_id: format!("done-{MAX_COMPLETED_TOOL_CALLS}"),
                status: ToolCallStatus::Completed,
                output: None,
                result: None,
                exit_code: Some(0),
                error: None,
            })
            .is_some()
    );
    assert_eq!(cap_driver.tools().completed_len(), MAX_COMPLETED_TOOL_CALLS);
    assert!(
        cap_driver
            .complete_tool(ToolCallCompletion {
                call_id: "done-1".into(),
                status: ToolCallStatus::Completed,
                output: None,
                result: None,
                exit_code: Some(0),
                error: None,
            })
            .is_none(),
        "second-oldest completed ID must remain deduplicated after one overflow"
    );
    assert!(
        cap_driver
            .complete_tool(ToolCallCompletion {
                call_id: "done-0".into(),
                status: ToolCallStatus::Completed,
                output: None,
                result: None,
                exit_code: Some(0),
                error: None,
            })
            .is_some(),
        "oldest unaccessed completed ID must be evicted after overflowing past MAX_COMPLETED_TOOL_CALLS"
    );
}
