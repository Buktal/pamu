//! Unit and integration tests for `InstallerEngine`: serial execution, manual-only downgrade,
//! cancellation, bounded `MAX_QUEUED_TASKS` enforcement, 64 KiB log eviction, and exit barriers.

use std::sync::atomic::{AtomicUsize, Ordering};

use pamu_adapter_support::process as support_process;
use pamu_agent_runtime::model::ProviderAuthStatus;
use tokio::time::timeout;

use super::{
    super::{
        process::DEFAULT_INSTALL_TIMEOUT,
        progress::{MAX_LINE_CHARS, MAX_LOG_BYTES, OUTPUT_THROTTLE},
    },
    *,
};

/// Fake resolver executing custom Node.js scripts per driver for deterministic queue tests.
struct ScriptPlanResolver {
    scripts: Mutex<std::collections::HashMap<BuiltinDriver, ResolvedExecution>>,
}

impl ScriptPlanResolver {
    fn new(entries: Vec<(BuiltinDriver, ResolvedExecution)>) -> Self {
        Self {
            scripts: Mutex::new(entries.into_iter().collect()),
        }
    }
}

impl TaskPlanResolver for ScriptPlanResolver {
    fn resolve(
        &self,
        driver: BuiltinDriver,
        _action: InstallAction,
        _configured_binary: Option<PathBuf>,
    ) -> Pin<Box<dyn Future<Output = Result<ResolvedExecution, String>> + Send>> {
        let plan = self
            .scripts
            .lock()
            .unwrap()
            .get(&driver)
            .cloned()
            .ok_or_else(|| format!("missing test script for {}", driver.as_str()));
        Box::pin(async move { plan })
    }
}

fn node_script_spec(js: &str) -> CommandSpec {
    let node = support_process::resolve_executable("node", None, support_process::native_entry)
        .expect("node must be available in test environment")
        .to_string_lossy()
        .into_owned();
    CommandSpec {
        program: node,
        args: vec!["-e".into(), js.into()],
        env: Vec::new(),
        prepend_path_dir: None,
        display_summary: "test node script".into(),
        requires_node_npm: false,
    }
}

/// Verifies concurrent enqueues run strictly serially (task 1 running, task 2 queued then running)
/// and invokes the post-success hook on each completed task.
#[tokio::test]
async fn executes_concurrent_requests_serially_and_fires_post_success_hook() {
    let resolver = Arc::new(ScriptPlanResolver::new(vec![
        (
            BuiltinDriver::Claude,
            ResolvedExecution::Run(node_script_spec(
                r#"console.log("claude-start"); setTimeout(() => { console.log("claude-done"); }, 220);"#,
            )),
        ),
        (
            BuiltinDriver::Pi,
            ResolvedExecution::Run(node_script_spec(
                r#"console.log("pi-start"); setTimeout(() => { console.log("pi-done"); }, 60);"#,
            )),
        ),
    ]));

    let engine = InstallerEngine::new(
        resolver,
        ProcessRunConfig {
            timeout: Duration::from_secs(10),
            throttle_interval: Duration::from_millis(10),
            max_log_bytes: MAX_LOG_BYTES,
            extra_secrets: Vec::new(),
        },
    );

    let events = Arc::new(Mutex::new(Vec::<ProviderInstallProgressEvent>::new()));
    let events_sink = events.clone();
    engine.set_event_sink(Arc::new(move |ev| {
        events_sink.lock().unwrap().push(ev);
    }));

    let post_calls = Arc::new(AtomicUsize::new(0));
    let post_calls_hook = post_calls.clone();
    engine.set_post_success_hook(Arc::new(move |driver, _inst| {
        let count = post_calls_hook.clone();
        Box::pin(async move {
            count.fetch_add(1, Ordering::SeqCst);
            Some(ProviderStatus::available(
                format!("{}-2.0.0", driver.as_str()),
                None,
                ProviderAuthStatus::Unknown { detail: None },
            ))
        })
    }));

    let h1 = engine
        .enqueue(
            BuiltinDriver::Claude,
            Some("claude".into()),
            InstallAction::Install,
            None,
        )
        .unwrap();
    let h2 = engine
        .enqueue(
            BuiltinDriver::Pi,
            Some("pi".into()),
            InstallAction::Upgrade,
            None,
        )
        .unwrap();

    assert_eq!(h1.stage, InstallStage::Running);
    assert_eq!(h1.queue_position, 0);
    assert_eq!(h2.stage, InstallStage::Queued);
    assert_eq!(h2.queue_position, 1);

    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let snap = engine.snapshot();
        if snap.active.is_none() && snap.queued.is_empty() && post_calls.load(Ordering::SeqCst) == 2
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "serial queue timed out"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    let recorded = events.lock().unwrap();
    let first_done_idx = recorded
        .iter()
        .position(|e| e.task_id == h1.task_id && e.stage == InstallStage::Succeeded)
        .expect("task 1 must succeed");
    let second_queued_idx = recorded
        .iter()
        .position(|e| e.task_id == h2.task_id && e.stage == InstallStage::Queued)
        .expect("task 2 must emit queued");
    let second_running_idx = recorded
        .iter()
        .position(|e| e.task_id == h2.task_id && e.stage == InstallStage::Running)
        .expect("task 2 must transition to running");
    let second_done_idx = recorded
        .iter()
        .position(|e| e.task_id == h2.task_id && e.stage == InstallStage::Succeeded)
        .expect("task 2 must succeed");

    assert!(second_queued_idx < second_running_idx);
    assert!(
        first_done_idx < second_running_idx,
        "task 2 must not start running until task 1 completes"
    );
    assert!(second_running_idx < second_done_idx);
    assert!(recorded[first_done_idx].refreshed_status.is_some());
    assert!(recorded[second_done_idx].refreshed_status.is_some());
    assert_eq!(post_calls.load(Ordering::SeqCst), 2);
}

/// Verifies `InstallerEngine` enforces `MAX_QUEUED_TASKS` (16): accepts the 16th task cleanly
/// and rejects the 17th task with an explicit cap error without corrupting queued jobs.
#[tokio::test]
async fn enforces_max_queued_tasks_at_limit_16_and_rejects_17th() {
    assert_eq!(MAX_QUEUED_TASKS, 16);
    let resolver = Arc::new(ScriptPlanResolver::new(vec![(
        BuiltinDriver::Claude,
        ResolvedExecution::Run(node_script_spec(r#"setInterval(() => {}, 30000);"#)),
    )]));
    let engine = InstallerEngine::new(
        resolver,
        ProcessRunConfig {
            timeout: Duration::from_secs(30),
            throttle_interval: Duration::from_millis(20),
            max_log_bytes: MAX_LOG_BYTES,
            extra_secrets: Vec::new(),
        },
    );

    // At-limit: exactly 16 pending tasks succeed.
    for idx in 0..MAX_QUEUED_TASKS {
        let res = engine.enqueue(
            BuiltinDriver::Claude,
            Some(format!("claude-{idx}")),
            InstallAction::Install,
            None,
        );
        assert!(res.is_ok(), "expected enqueue #{idx} to succeed: {res:?}");
    }

    // Over-limit: 17th task is rejected with an explicit structured cap message.
    let overflow = engine.enqueue(
        BuiltinDriver::Claude,
        Some("claude-overflow".into()),
        InstallAction::Install,
        None,
    );
    let err = overflow.expect_err("expected 17th enqueue beyond MAX_QUEUED_TASKS to fail");
    assert!(
        err.contains("16"),
        "expected error mentioning 16-task cap, got: {err}"
    );

    engine.cancel_all_and_wait(Duration::from_secs(4)).await;
    let snap = engine.snapshot();
    assert!(snap.active.is_none());
    assert!(snap.queued.is_empty());
}

/// Verifies manual-only fallback returns `ManualUpdateGuidance` without invoking post-success hook.
#[tokio::test]
async fn manual_only_plan_emits_guidance_and_skips_post_success() {
    let guidance = ManualUpdateGuidance {
        manager: "Nix".into(),
        command: "nix profile upgrade 'claude'".into(),
        reason: "Managed by Nix".into(),
    };
    let resolver = Arc::new(ScriptPlanResolver::new(vec![(
        BuiltinDriver::Claude,
        ResolvedExecution::ManualOnly(guidance.clone()),
    )]));
    let engine = InstallerEngine::new(resolver, ProcessRunConfig::default());
    let events = Arc::new(Mutex::new(Vec::<ProviderInstallProgressEvent>::new()));
    let sink = events.clone();
    engine.set_event_sink(Arc::new(move |ev| sink.lock().unwrap().push(ev)));

    let post_calls = Arc::new(AtomicUsize::new(0));
    let post_calls_hook = post_calls.clone();
    engine.set_post_success_hook(Arc::new(move |_, _| {
        post_calls_hook.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { None })
    }));

    let handle = engine
        .enqueue(BuiltinDriver::Claude, None, InstallAction::Upgrade, None)
        .unwrap();

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let snap = engine.snapshot();
        if snap.active.is_none() && snap.recent.is_some() {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let recorded = events.lock().unwrap();
    let terminal = recorded
        .iter()
        .find(|e| e.task_id == handle.task_id && e.stage == InstallStage::Failed)
        .expect("expected failed terminal event with manual guidance");
    assert_eq!(terminal.manual_fallback, Some(guidance));
    assert_eq!(post_calls.load(Ordering::SeqCst), 0);
}

/// Verifies the exit barrier cancels queued tasks, terminates the active process tree cleanly,
/// waits for settlement, and rejects new enqueues afterward.
#[tokio::test]
async fn exit_barrier_cancels_active_and_queued_tasks_without_orphans() {
    let long_script = r#"
const { spawn } = require("node:child_process");
const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 30000);"], { stdio: "ignore" });
console.log("READY:" + process.pid + ":" + grand.pid);
setInterval(() => {}, 30000);
"#;
    let resolver = Arc::new(ScriptPlanResolver::new(vec![
        (
            BuiltinDriver::Codex,
            ResolvedExecution::Run(node_script_spec(long_script)),
        ),
        (
            BuiltinDriver::OpenCode,
            ResolvedExecution::Run(node_script_spec(long_script)),
        ),
    ]));
    let engine = InstallerEngine::new(
        resolver,
        ProcessRunConfig {
            timeout: Duration::from_secs(30),
            throttle_interval: Duration::from_millis(10),
            max_log_bytes: MAX_LOG_BYTES,
            extra_secrets: Vec::new(),
        },
    );

    let (ready_tx, ready_rx) = oneshot::channel::<(u32, u32)>();
    let ready_tx = Arc::new(Mutex::new(Some(ready_tx)));
    let events = Arc::new(Mutex::new(Vec::<ProviderInstallProgressEvent>::new()));
    let events_sink = events.clone();

    engine.set_event_sink(Arc::new(move |ev| {
        if let Some(ref msg) = ev.message
            && let Some(rest) = msg.strip_prefix("READY:")
        {
            let mut parts = rest.split(':');
            if let (Some(p1), Some(p2)) = (parts.next(), parts.next())
                && let (Ok(c), Ok(g)) = (p1.parse::<u32>(), p2.parse::<u32>())
                && let Some(tx) = ready_tx.lock().unwrap().take()
            {
                let _ = tx.send((c, g));
            }
        }
        events_sink.lock().unwrap().push(ev);
    }));

    let h1 = engine
        .enqueue(BuiltinDriver::Codex, None, InstallAction::Install, None)
        .unwrap();
    let h2 = engine
        .enqueue(BuiltinDriver::OpenCode, None, InstallAction::Install, None)
        .unwrap();

    let (child_pid, grand_pid) = timeout(Duration::from_secs(5), ready_rx)
        .await
        .expect("active task never became ready")
        .unwrap();

    engine.cancel_all_and_wait(Duration::from_secs(4)).await;

    let snap = engine.snapshot();
    assert!(snap.active.is_none());
    assert!(snap.queued.is_empty());

    assert!(
        engine
            .enqueue(BuiltinDriver::Pi, None, InstallAction::Install, None)
            .is_err()
    );

    {
        let recorded = events.lock().unwrap();
        assert!(
            recorded
                .iter()
                .any(|e| e.task_id == h1.task_id && e.stage == InstallStage::Cancelled)
        );
        assert!(
            recorded
                .iter()
                .any(|e| e.task_id == h2.task_id && e.stage == InstallStage::Cancelled)
        );
    }

    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while (super::super::process::is_pid_alive(child_pid)
        || super::super::process::is_pid_alive(grand_pid))
        && tokio::time::Instant::now() < deadline
    {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(!super::super::process::is_pid_alive(child_pid));
    assert!(!super::super::process::is_pid_alive(grand_pid));
}

/// Verifies cancelling a queued task removes it immediately without disrupting the active task,
/// and cancelling an active task terminates it and advances the next queued task.
#[tokio::test]
async fn cancels_queued_and_active_tasks_independently() {
    let resolver = Arc::new(ScriptPlanResolver::new(vec![
        (
            BuiltinDriver::Claude,
            ResolvedExecution::Run(node_script_spec(
                r#"console.log("t1-running"); setInterval(() => {}, 30000);"#,
            )),
        ),
        (
            BuiltinDriver::Codex,
            ResolvedExecution::Run(node_script_spec(r#"console.log("t2-should-not-run");"#)),
        ),
        (
            BuiltinDriver::Pi,
            ResolvedExecution::Run(node_script_spec(r#"console.log("t3-ran");"#)),
        ),
    ]));
    let engine = InstallerEngine::new(
        resolver,
        ProcessRunConfig {
            timeout: Duration::from_secs(10),
            throttle_interval: Duration::from_millis(10),
            max_log_bytes: MAX_LOG_BYTES,
            extra_secrets: Vec::new(),
        },
    );

    let (t1_ready_tx, t1_ready_rx) = oneshot::channel::<()>();
    let t1_ready_tx = Arc::new(Mutex::new(Some(t1_ready_tx)));
    let events = Arc::new(Mutex::new(Vec::<ProviderInstallProgressEvent>::new()));
    let sink = events.clone();
    engine.set_event_sink(Arc::new(move |ev| {
        if ev.message.as_deref() == Some("t1-running")
            && let Some(tx) = t1_ready_tx.lock().unwrap().take()
        {
            let _ = tx.send(());
        }
        sink.lock().unwrap().push(ev);
    }));

    let h1 = engine
        .enqueue(BuiltinDriver::Claude, None, InstallAction::Install, None)
        .unwrap();
    let h2 = engine
        .enqueue(BuiltinDriver::Codex, None, InstallAction::Install, None)
        .unwrap();
    let h3 = engine
        .enqueue(BuiltinDriver::Pi, None, InstallAction::Install, None)
        .unwrap();

    timeout(Duration::from_secs(5), t1_ready_rx)
        .await
        .expect("task 1 did not start")
        .unwrap();

    assert!(engine.cancel(&h2.task_id));
    assert!(!engine.cancel(&h2.task_id));
    assert!(engine.cancel(&h1.task_id));

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let snap = engine.snapshot();
        if snap.active.is_none()
            && snap.queued.is_empty()
            && snap
                .recent
                .as_ref()
                .is_some_and(|r| r.task_id == h3.task_id && r.stage == InstallStage::Succeeded)
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "task 3 did not complete"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    {
        let recorded = events.lock().unwrap();
        assert!(
            recorded
                .iter()
                .any(|e| e.task_id == h1.task_id && e.stage == InstallStage::Cancelled)
        );
        assert!(
            recorded
                .iter()
                .any(|e| e.task_id == h2.task_id && e.stage == InstallStage::Cancelled)
        );
        assert!(
            !recorded
                .iter()
                .any(|e| e.task_id == h2.task_id && e.stage == InstallStage::Running)
        );
        assert!(
            recorded
                .iter()
                .any(|e| e.task_id == h3.task_id && e.stage == InstallStage::Succeeded)
        );
    }
}

/// Installer boundary sample: locks production constants (20-min timeout, 200-char cap,
/// 64 KiB log cap, 150 ms throttle, 16-task queue cap), verifies 64 KiB rolling eviction & secret
/// redaction across `InstallerSnapshot` + progress events, and verifies timeout process-tree cleanup.
#[tokio::test]
async fn installer_bounds_constants_64kib_eviction_and_timeout_recovery() {
    assert_eq!(DEFAULT_INSTALL_TIMEOUT, Duration::from_secs(20 * 60));
    assert_eq!(MAX_LINE_CHARS, 200);
    assert_eq!(MAX_LOG_BYTES, 64 * 1024);
    assert_eq!(OUTPUT_THROTTLE, Duration::from_millis(150));
    assert_eq!(MAX_QUEUED_TASKS, 16);

    let custom_secret = "ProviderInstallerVaultSecret9988";
    let burst_script = format!(
        r#"
console.log("exact200:" + "a".repeat(191));
console.log("over200:" + "b".repeat(240));
console.log("OPENAI_API_KEY=sk-proj-installerleak1234567890 vault={custom_secret}");
for (let i = 0; i < 650; i++) {{
  console.log("burst-" + String(i).padStart(4, "0") + "-" + "x".repeat(120));
}}
"#
    );
    let hang_script = r#"
const { spawn } = require("node:child_process");
const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 30000);"], { stdio: "ignore" });
console.log("HANG_PIDS:" + process.pid + ":" + grand.pid);
setInterval(() => {}, 30000);
"#;

    let resolver = Arc::new(ScriptPlanResolver::new(vec![
        (
            BuiltinDriver::Claude,
            ResolvedExecution::Run(node_script_spec(&burst_script)),
        ),
        (
            BuiltinDriver::Codex,
            ResolvedExecution::Run(node_script_spec(hang_script)),
        ),
    ]));

    let engine = InstallerEngine::new(
        resolver,
        ProcessRunConfig {
            timeout: Duration::from_secs(10),
            throttle_interval: OUTPUT_THROTTLE,
            max_log_bytes: MAX_LOG_BYTES,
            extra_secrets: vec![custom_secret.into()],
        },
    );
    let events = Arc::new(Mutex::new(Vec::<ProviderInstallProgressEvent>::new()));
    let sink = events.clone();
    engine.set_event_sink(Arc::new(move |ev| sink.lock().unwrap().push(ev)));

    let h_burst = engine
        .enqueue(
            BuiltinDriver::Claude,
            Some("claude".into()),
            InstallAction::Install,
            None,
        )
        .unwrap();

    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let snap = loop {
        let s = engine.snapshot();
        if s.active.is_none()
            && s.recent
                .as_ref()
                .is_some_and(|r| r.task_id == h_burst.task_id && r.stage == InstallStage::Succeeded)
        {
            break s;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "burst install timed out"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    };

    assert!(snap.log_truncated, "650+ 130B lines must exceed 64 KiB cap");
    let total_bytes: usize = snap.log_lines.iter().map(String::len).sum();
    assert!(total_bytes <= MAX_LOG_BYTES);
    for line in &snap.log_lines {
        assert!(line.chars().count() <= MAX_LINE_CHARS);
        assert!(!line.contains("sk-proj-installerleak1234567890"));
        assert!(!line.contains(custom_secret));
    }
    {
        let emitted = events.lock().unwrap();
        for ev in emitted.iter() {
            let serialized = serde_json::to_string(ev).unwrap();
            assert!(!serialized.contains("sk-proj-installerleak1234567890"));
            assert!(!serialized.contains(custom_secret));
        }
    }

    let timeout_resolver = Arc::new(ScriptPlanResolver::new(vec![(
        BuiltinDriver::Codex,
        ResolvedExecution::Run(node_script_spec(hang_script)),
    )]));
    let timeout_engine = InstallerEngine::new(
        timeout_resolver,
        ProcessRunConfig {
            timeout: Duration::from_millis(650),
            throttle_interval: Duration::from_millis(10),
            max_log_bytes: MAX_LOG_BYTES,
            extra_secrets: Vec::new(),
        },
    );
    let pids = Arc::new(Mutex::new(None::<(u32, u32)>));
    let pids_sink = pids.clone();
    let timeout_events = Arc::new(Mutex::new(Vec::<ProviderInstallProgressEvent>::new()));
    let timeout_sink = timeout_events.clone();
    timeout_engine.set_event_sink(Arc::new(move |ev| {
        if let Some(ref msg) = ev.message
            && let Some(rest) = msg.strip_prefix("HANG_PIDS:")
        {
            let mut parts = rest.split(':');
            if let (Some(p1), Some(p2)) = (parts.next(), parts.next())
                && let (Ok(c), Ok(g)) = (p1.parse::<u32>(), p2.parse::<u32>())
            {
                *pids_sink.lock().unwrap() = Some((c, g));
            }
        }
        timeout_sink.lock().unwrap().push(ev);
    }));

    let h_timeout = timeout_engine
        .enqueue(BuiltinDriver::Codex, None, InstallAction::Upgrade, None)
        .unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(6);
    loop {
        let s = timeout_engine.snapshot();
        if s.active.is_none()
            && s.recent
                .as_ref()
                .is_some_and(|r| r.task_id == h_timeout.task_id && r.stage == InstallStage::Failed)
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timeout test did not settle"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let terminal = timeout_events
        .lock()
        .unwrap()
        .iter()
        .find(|e| e.task_id == h_timeout.task_id && e.stage == InstallStage::Failed)
        .cloned()
        .expect("expected Failed terminal event on timeout");
    assert!(
        terminal.error.as_deref().unwrap_or("").contains("超时"),
        "expected timeout explanation, got: {:?}",
        terminal.error
    );
    let captured_pids = *pids.lock().unwrap();
    if let Some((child_pid, grand_pid)) = captured_pids {
        let cleanup_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while (super::super::process::is_pid_alive(child_pid)
            || super::super::process::is_pid_alive(grand_pid))
            && tokio::time::Instant::now() < cleanup_deadline
        {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(!super::super::process::is_pid_alive(child_pid));
        assert!(!super::super::process::is_pid_alive(grand_pid));
    }
}
