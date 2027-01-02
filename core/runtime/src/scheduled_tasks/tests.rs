//! Unit tests for `jiff`-backed schedule validation, interval stepping,
//! weekday filtering, IANA timezone resolution, and DST transitions.

use std::time::Duration;

use super::{
    MIN_SCHEDULE_INTERVAL_MS, SCHEDULED_TASK_GATE_OUTPUT_MAX_BYTES, ScheduledTaskError,
    TaskSchedule, compute_next_run_at, normalize_and_validate_gate_command,
    normalize_and_validate_schedule, normalize_and_validate_task_title, run_gate_command,
    validate_task_prompt,
};

#[test]
fn validates_once_schedule_future_and_paused_rules() {
    let now_ms = 1_700_000_000_000;
    let past = TaskSchedule::Once {
        run_at_ms: now_ms - 1_000,
    };
    let future = TaskSchedule::Once {
        run_at_ms: now_ms + 60_000,
    };
    assert_eq!(
        normalize_and_validate_schedule(&past, now_ms, true),
        Err(ScheduledTaskError::PastOnceTime)
    );
    assert!(normalize_and_validate_schedule(&past, now_ms, false).is_ok());
    assert!(normalize_and_validate_schedule(&future, now_ms, true).is_ok());
    assert_eq!(
        compute_next_run_at(&future, now_ms).unwrap(),
        Some(now_ms + 60_000)
    );
    assert_eq!(compute_next_run_at(&future, now_ms + 60_000).unwrap(), None);
}

#[test]
fn rejects_short_intervals_and_steps_without_drift() {
    let now_ms = 1_700_000_000_000;
    let too_short = TaskSchedule::Interval {
        every_ms: MIN_SCHEDULE_INTERVAL_MS - 1,
        anchor_ms: now_ms,
    };
    assert_eq!(
        normalize_and_validate_schedule(&too_short, now_ms, true),
        Err(ScheduledTaskError::InvalidSchedule)
    );

    let anchored = TaskSchedule::Interval {
        every_ms: 300_000,
        anchor_ms: 1_000_000,
    };
    assert!(normalize_and_validate_schedule(&anchored, 1_000_000, true).is_ok());
    // When multiple intervals elapse while offline, next slot stays aligned to anchor_ms + k * every_ms.
    assert_eq!(
        compute_next_run_at(&anchored, 1_750_000).unwrap(),
        Some(1_900_000)
    );
    assert_eq!(
        compute_next_run_at(&anchored, 1_000_000).unwrap(),
        Some(1_300_000)
    );
    assert_eq!(
        compute_next_run_at(&anchored, 500_000).unwrap(),
        Some(1_000_000)
    );
}

#[test]
fn validates_and_deduplicates_fixed_time_weekdays_and_timezone() {
    let now_ms = 1_700_000_000_000;
    let bad_days = TaskSchedule::FixedTime {
        hour: 9,
        minute: 0,
        weekdays: vec![],
        timezone: None,
    };
    assert_eq!(
        normalize_and_validate_schedule(&bad_days, now_ms, true),
        Err(ScheduledTaskError::InvalidSchedule)
    );

    let out_of_range = TaskSchedule::FixedTime {
        hour: 9,
        minute: 0,
        weekdays: vec![0],
        timezone: None,
    };
    assert_eq!(
        normalize_and_validate_schedule(&out_of_range, now_ms, true),
        Err(ScheduledTaskError::InvalidSchedule)
    );

    let bad_tz = TaskSchedule::FixedTime {
        hour: 9,
        minute: 0,
        weekdays: vec![1],
        timezone: Some("Mars/Olympus".to_string()),
    };
    assert_eq!(
        normalize_and_validate_schedule(&bad_tz, now_ms, true),
        Err(ScheduledTaskError::InvalidSchedule)
    );

    let valid = TaskSchedule::FixedTime {
        hour: 9,
        minute: 30,
        weekdays: vec![5, 1, 5, 3],
        timezone: Some("UTC".to_string()),
    };
    let normalized = normalize_and_validate_schedule(&valid, now_ms, true).unwrap();
    assert_eq!(
        normalized,
        TaskSchedule::FixedTime {
            hour: 9,
            minute: 30,
            weekdays: vec![1, 3, 5],
            timezone: Some("UTC".to_string()),
        }
    );
}

#[test]
fn computes_fixed_time_weekday_rollover_and_dst_spring_forward() {
    // 2025-03-09 is US spring-forward DST day in America/New_York (02:00 jumps to 03:00 EDT).
    let before_dst: jiff::Timestamp = "2025-03-09T06:00:00Z".parse().unwrap();
    let dst_schedule = TaskSchedule::FixedTime {
        hour: 2,
        minute: 30,
        weekdays: vec![7],
        timezone: Some("America/New_York".to_string()),
    };
    let next_ms = compute_next_run_at(&dst_schedule, before_dst.as_millisecond())
        .unwrap()
        .unwrap();
    // jiff `compatible()` resolves non-existent 02:30 EST -> 03:30 EDT (07:30 UTC).
    let expected: jiff::Timestamp = "2025-03-09T07:30:00Z".parse().unwrap();
    assert_eq!(next_ms, expected.as_millisecond());

    // Friday after 09:00 UTC skips weekend to Monday 09:00 UTC when weekdays = Mon..Fri.
    let fri_after: jiff::Timestamp = "2025-03-07T10:00:00Z".parse().unwrap();
    let weekday_schedule = TaskSchedule::FixedTime {
        hour: 9,
        minute: 0,
        weekdays: vec![1, 2, 3, 4, 5],
        timezone: Some("UTC".to_string()),
    };
    let next_weekday = compute_next_run_at(&weekday_schedule, fri_after.as_millisecond())
        .unwrap()
        .unwrap();
    let expected_mon: jiff::Timestamp = "2025-03-10T09:00:00Z".parse().unwrap();
    assert_eq!(next_weekday, expected_mon.as_millisecond());
}

#[test]
fn normalizes_title_prompt_and_gate_command_boundaries() {
    assert_eq!(
        normalize_and_validate_task_title("  Morning\nSummary  ").unwrap(),
        "Morning Summary"
    );
    assert_eq!(
        normalize_and_validate_task_title("   "),
        Err(ScheduledTaskError::EmptyTitle)
    );
    assert_eq!(
        normalize_and_validate_task_title(&"a".repeat(121)),
        Err(ScheduledTaskError::TitleTooLong)
    );
    assert!(validate_task_prompt("", true).is_ok());
    assert!(validate_task_prompt("", false).is_err());
    assert!(validate_task_prompt(&"x".repeat(262_145), false).is_err());
    assert_eq!(
        normalize_and_validate_gate_command(Some("   ")).unwrap(),
        None
    );
    assert_eq!(
        normalize_and_validate_gate_command(Some("git status")).unwrap(),
        Some("git status".to_string())
    );
    assert_eq!(
        normalize_and_validate_gate_command(Some("echo\0bad")),
        Err(ScheduledTaskError::InvalidGateCommand)
    );
}

#[tokio::test]
async fn gate_command_bounds_output_at_and_above_max_bytes() {
    let dir = tempfile::tempdir().unwrap();
    let at_bound_script = if cfg!(windows) {
        "for /l %i in (1,1,1024) do @echo 123456"
    } else {
        "i=0; while [ $i -lt 1024 ]; do printf '1234567\\n'; i=$((i+1)); done"
    };
    let at_bound = run_gate_command(
        at_bound_script,
        dir.path(),
        Duration::from_secs(30),
        SCHEDULED_TASK_GATE_OUTPUT_MAX_BYTES,
        &tokio_util::sync::CancellationToken::new(),
    )
    .await;
    assert!(at_bound.passed);
    assert_eq!(at_bound.failure_message, None);
    let at_text = at_bound.output.expect("at-bound output should be captured");
    assert!(at_text.len() <= SCHEDULED_TASK_GATE_OUTPUT_MAX_BYTES);
    assert_eq!(at_text.lines().count(), 1024);

    let over_bound_script = if cfg!(windows) {
        "(for /l %i in (1,1,1200) do @echo 12345678) & (for /l %i in (1,1,100) do @echo err12345 1>&2)"
    } else {
        "i=0; while [ $i -lt 1200 ]; do echo 12345678; i=$((i+1)); done; j=0; while [ $j -lt 100 ]; do echo err12345 >&2; j=$((j+1)); done"
    };
    let over_bound = run_gate_command(
        over_bound_script,
        dir.path(),
        Duration::from_secs(30),
        SCHEDULED_TASK_GATE_OUTPUT_MAX_BYTES,
        &tokio_util::sync::CancellationToken::new(),
    )
    .await;
    assert!(over_bound.passed);
    assert_eq!(over_bound.failure_message, None);
    let over_text = over_bound
        .output
        .expect("over-bound output should be captured");
    assert!(!over_text.is_empty());
    assert!(over_text.len() <= SCHEDULED_TASK_GATE_OUTPUT_MAX_BYTES);
}

#[tokio::test]
async fn gate_command_executes_multiline_scripts_without_truncation_and_scrubs_output() {
    let dir = tempfile::tempdir().unwrap();
    let pass_script = "echo line-one\necho line-two";
    let passed = run_gate_command(
        pass_script,
        dir.path(),
        Duration::from_secs(15),
        SCHEDULED_TASK_GATE_OUTPUT_MAX_BYTES,
        &tokio_util::sync::CancellationToken::new(),
    )
    .await;
    assert!(passed.passed, "multiline pass script failed: {passed:?}");
    assert_eq!(passed.exit_code, Some(0));
    let out = passed.output.expect("multiline output should be captured");
    assert!(out.contains("line-one"), "missing first line: {out}");
    assert!(out.contains("line-two"), "missing second line: {out}");

    let fail_script = if cfg!(windows) {
        "echo before-fail\necho api_key=synthetic-gate-secret-token\nexit /b 9"
    } else {
        "echo before-fail\necho api_key=synthetic-gate-secret-token\nexit 9"
    };
    let failed = run_gate_command(
        fail_script,
        dir.path(),
        Duration::from_secs(15),
        SCHEDULED_TASK_GATE_OUTPUT_MAX_BYTES,
        &tokio_util::sync::CancellationToken::new(),
    )
    .await;
    assert!(!failed.passed);
    assert_eq!(failed.exit_code, Some(9));
    let fail_out = failed.output.expect("failed multiline output expected");
    assert!(
        fail_out.contains("before-fail"),
        "missing first line: {fail_out}"
    );
    assert!(
        !fail_out.contains("synthetic-gate-secret-token"),
        "secret must be scrubbed: {fail_out}"
    );
}

/// Verifies `extract_skills_from_rich_prompt_json` deduplicates case-insensitively, caps to
/// `MAX_TURN_SKILLS`, and stops cleanly beyond max recursion depth.
#[test]
fn extract_skills_from_rich_prompt_json_deduplicates_caps_and_guards_depth() {
    use pamu_provider_api::MAX_TURN_SKILLS;
    use serde_json::json;

    let mut children = vec![
        json!({
            "type": "skill-mention",
            "name": "deploy",
            "path": ".claude/skills/deploy/SKILL.md",
            "userInvocationOnly": true
        }),
        json!({
            "type": "skill-mention",
            "name": "DEPLOY",
            "path": ".codex/skills/deploy/SKILL.md"
        }),
    ];
    for idx in 1..=(MAX_TURN_SKILLS + 4) {
        children.push(json!({
            "type": "skill-mention",
            "name": format!("skill-{idx:02}")
        }));
    }
    let payload = json!({ "root": { "children": children } }).to_string();
    let extracted = super::runner::extract_skills_from_rich_prompt_json(Some(&payload));
    assert_eq!(extracted.len(), MAX_TURN_SKILLS);
    assert_eq!(extracted[0].name, "deploy");
    assert_eq!(
        extracted[0].path.as_deref(),
        Some(".claude/skills/deploy/SKILL.md")
    );
    assert!(extracted[0].user_invocation_only);

    // Nesting deeper than 32 levels must not stack-overflow or extract buried nodes.
    let mut node = json!({
        "type": "skill-mention",
        "name": "too-deep"
    });
    for _ in 0..40 {
        node = json!({ "children": [node] });
    }
    let deep_payload = json!({ "root": node }).to_string();
    assert!(super::runner::extract_skills_from_rich_prompt_json(Some(&deep_payload)).is_empty());
    assert!(super::runner::extract_skills_from_rich_prompt_json(Some("{invalid-json")).is_empty());
    assert!(super::runner::extract_skills_from_rich_prompt_json(None).is_empty());
}

/// Verifies Run #1's post-write cleanup (`release_claim`) cannot evict Run #2's active claim
/// or cancel token when Run #2 claims the task right after Run #1 releases on the writer thread.
#[tokio::test]
async fn stale_run_cleanup_cannot_evict_subsequent_active_claim_or_cancel_token() {
    use uuid::Uuid;

    use crate::RuntimeBuilder;

    let dir = tempfile::tempdir().unwrap();
    let services = RuntimeBuilder::new(dir.path().join("aba.sqlite3"), Vec::new())
        .build_services()
        .unwrap();
    let service = services.scheduled_tasks;

    let task_id = Uuid::new_v4();
    let workspace_id = Uuid::new_v4();
    let run_id_1 = Uuid::new_v4();
    let run_id_2 = Uuid::new_v4();

    let cancel_1 = service
        .try_claim_task(task_id, workspace_id, run_id_1)
        .expect("Run #1 claim must succeed");
    assert!(service.is_task_active(task_id));

    // Simulate Run #1 releasing on the exclusive SQLite writer thread before Run #1's spawned task exits.
    assert!(service.inner.release_claim(task_id, run_id_1));
    assert!(!service.is_task_active(task_id));

    // Run #2 immediately claims the same task with a new run_id and cancel token.
    let cancel_2 = service
        .try_claim_task(task_id, workspace_id, run_id_2)
        .expect("Run #2 claim must succeed once Run #1 released");
    assert!(service.is_task_active(task_id));

    // Run #1's post-write cleanup fires with stale run_id_1 and MUST NOT evict Run #2.
    assert!(
        !service.inner.release_claim(task_id, run_id_1),
        "stale Run #1 cleanup must not remove Run #2's active claim"
    );
    assert!(
        service.is_task_active(task_id),
        "Run #2 must remain active after Run #1's post-write cleanup"
    );
    assert!(
        service
            .try_claim_task(task_id, workspace_id, Uuid::new_v4())
            .is_none(),
        "Run #3 must be rejected while Run #2 is still active"
    );

    // Cancelling the task must still signal Run #2's live cancel token (not Run #1's).
    service.cancel_active_task(task_id);
    assert!(
        cancel_2.is_cancelled(),
        "Run #2's cancel token must still be reachable and cancelled"
    );
    assert!(
        !cancel_1.is_cancelled(),
        "Run #1's detached token must remain unaffected"
    );

    // Only Run #2's matching run_id can release Run #2's claim.
    assert!(service.inner.release_claim(task_id, run_id_2));
    assert!(!service.is_task_active(task_id));
}

/// Verifies `cancel_and_drain_workspace_tasks` enables its `Notify` waiter before checking
/// `active_tasks` so an immediate post-cancel `release_claim` never causes a lost wakeup.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_and_drain_workspace_tasks_never_loses_wakeup_on_immediate_settle() {
    use std::time::{Duration, Instant};

    use uuid::Uuid;

    use crate::RuntimeBuilder;

    let dir = tempfile::tempdir().unwrap();
    let services = RuntimeBuilder::new(dir.path().join("aba.sqlite3"), Vec::new())
        .build_services()
        .unwrap();
    let service = services.scheduled_tasks;
    let workspace_id = Uuid::new_v4();

    for _ in 0..25 {
        let task_id = Uuid::new_v4();
        let run_id = Uuid::new_v4();
        let cancel = service
            .try_claim_task(task_id, workspace_id, run_id)
            .expect("claim must succeed");
        let inner = std::sync::Arc::clone(&service.inner);
        let worker = tokio::spawn(async move {
            cancel.cancelled().await;
            inner.release_claim(task_id, run_id);
        });

        let started = Instant::now();
        super::service::cancel_and_drain_workspace_tasks(&service.inner, workspace_id).await;
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "workspace task drain lost wakeup and stalled toward timeout"
        );
        worker.await.unwrap();
        assert!(!service.is_task_active(task_id));
    }
}
