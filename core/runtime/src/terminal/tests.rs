//! Unit tests for integrated terminal backpressure, live PTY handling, manager limits, scrollback, and shell resolution.

#![expect(
    clippy::too_many_lines,
    reason = "test suites and Tauri IPC builder assemble long declarative fixtures or registrations"
)]

mod backpressure {
    use std::time::Duration;

    use uuid::Uuid;

    use super::super::backpressure::*;
    use crate::terminal::model::{
        TERMINAL_BACKPRESSURE_HIGH_WATER_BYTES, TERMINAL_BACKPRESSURE_LOW_WATER_BYTES,
        TERMINAL_BACKPRESSURE_PAUSE_MAX_MS, TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES,
        TerminalSessionInfo, TerminalSnapshot, TerminalStatus, TerminalStreamEvent,
    };

    impl ReaderBackpressure {
        /// Returns whether the backpressure gate is currently throttling PTY reads.
        fn is_throttled(&self) -> bool {
            let (lock, _) = &*self.state;
            let guard = lock.lock().expect("lock poisoned");
            guard.throttled && !guard.closed
        }
    }

    /// Builds a dummy terminal snapshot for backpressure unit tests.
    fn sample_snapshot(terminal_id: Uuid) -> TerminalSnapshot {
        TerminalSnapshot {
            session: TerminalSessionInfo {
                terminal_id,
                workspace_id: Uuid::new_v4(),
                worktree_path: None,
                execution_root_key: String::new(),
                cwd: "/tmp".into(),
                shell: "sh".into(),
                label: "term".into(),
                status: TerminalStatus::Running,
                pid: Some(1),
                exit_code: None,
                exit_signal: None,
                cols: 80,
                rows: 24,
                error: None,
                created_at: 0,
                updated_at: 0,
            },
            seq: 0,
            scrollback: String::new(),
            truncated: false,
        }
    }

    /// Verifies exact 256 KiB queued output delivers cleanly without resync, while 256 KiB + 1 byte
    /// drops stale backlog and emits `ResyncRequired`.
    #[tokio::test]
    async fn enforces_exact_256kib_pending_cap_and_triggers_resync_on_overflow() {
        let terminal_id = Uuid::new_v4();
        let hub = SubscriberHub::new(
            TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES,
            TERMINAL_BACKPRESSURE_HIGH_WATER_BYTES,
            TERMINAL_BACKPRESSURE_LOW_WATER_BYTES,
            Duration::from_millis(TERMINAL_BACKPRESSURE_PAUSE_MAX_MS),
        );

        // Exact 256 KiB fits without triggering resync.
        let mut exact_sub = hub.subscribe(sample_snapshot(terminal_id));
        let half = "x".repeat(TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES / 2);
        hub.publish(TerminalStreamEvent::Output {
            terminal_id,
            seq: 1,
            data: half.clone(),
        });
        hub.publish(TerminalStreamEvent::Output {
            terminal_id,
            seq: 2,
            data: half,
        });
        let ev1 = exact_sub.recv().await.unwrap();
        let ev2 = exact_sub.recv().await.unwrap();
        assert!(matches!(ev1, TerminalStreamEvent::Output { seq: 1, .. }));
        assert!(matches!(ev2, TerminalStreamEvent::Output { seq: 2, .. }));

        // 256 KiB + 1 byte overflows and drops stale backlog into a single ResyncRequired frame.
        let mut slow_sub = hub.subscribe(sample_snapshot(terminal_id));
        hub.publish(TerminalStreamEvent::Output {
            terminal_id,
            seq: 3,
            data: "y".repeat(TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES),
        });
        hub.publish(TerminalStreamEvent::Output {
            terminal_id,
            seq: 4,
            data: "!".into(),
        });
        // Subsequent chunks while resync is pending coalesce into dropped_bytes without growing memory.
        hub.publish(TerminalStreamEvent::Output {
            terminal_id,
            seq: 5,
            data: "more".into(),
        });

        let overflow = slow_sub.recv().await.unwrap();
        match overflow {
            TerminalStreamEvent::ResyncRequired {
                terminal_id: id,
                seq,
                dropped_bytes,
            } => {
                assert_eq!(id, terminal_id);
                assert_eq!(seq, 5);
                assert_eq!(dropped_bytes, TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES + 1 + 4);
            }
            other => panic!("expected ResyncRequired, got {other:?}"),
        }
    }

    /// Verifies PTY reader high/low watermark hysteresis: enters throttling at high water, stays
    /// throttled between low and high water, releases at low water, and never stays stuck on overflow.
    #[tokio::test]
    async fn reader_backpressure_follows_high_low_watermarks_and_releases_on_overflow() {
        let terminal_id = Uuid::new_v4();
        let hub = SubscriberHub::new(256, 128, 32, Duration::from_millis(10));
        let gate = hub.reader_backpressure();
        let mut sub = hub.subscribe(sample_snapshot(terminal_id));

        assert!(!gate.is_throttled());
        hub.publish(TerminalStreamEvent::Output {
            terminal_id,
            seq: 1,
            data: "a".repeat(64),
        });
        assert!(!gate.is_throttled());

        // Reaching high watermark (128 bytes) throttles the reader.
        hub.publish(TerminalStreamEvent::Output {
            terminal_id,
            seq: 2,
            data: "b".repeat(64),
        });
        assert!(gate.is_throttled());

        // Consuming one 64-byte chunk leaves 64 bytes (> 32 low water), so hysteresis keeps throttling.
        let _ = sub.recv().await.unwrap();
        assert!(gate.is_throttled());

        // Consuming the second chunk drops pending to 0 (<= 32 low water) and releases throttling.
        let _ = sub.recv().await.unwrap();
        assert!(!gate.is_throttled());

        // Entering overflow (`ResyncRequired`) immediately stops throttling the PTY reader.
        hub.publish(TerminalStreamEvent::Output {
            terminal_id,
            seq: 3,
            data: "c".repeat(160),
        });
        assert!(gate.is_throttled());
        hub.publish(TerminalStreamEvent::Output {
            terminal_id,
            seq: 4,
            data: "d".repeat(160),
        });
        assert!(!gate.is_throttled());
    }

    /// Verifies `SubscriberQueue` preserves non-`Output` control frames across output overflows
    /// and updates the existing `ResyncRequired` marker even when subsequent control frames follow it.
    #[tokio::test]
    async fn overflow_preserves_control_frames_and_coalesces_subsequent_output() {
        let terminal_id = Uuid::new_v4();
        let hub = SubscriberHub::new(256, 128, 32, Duration::from_millis(10));
        let mut sub = hub.subscribe(sample_snapshot(terminal_id));

        hub.publish(TerminalStreamEvent::Output {
            terminal_id,
            seq: 1,
            data: "a".repeat(100),
        });
        hub.publish(TerminalStreamEvent::StateChanged {
            session: sample_snapshot(terminal_id).session,
            seq: 2,
        });
        hub.publish(TerminalStreamEvent::Output {
            terminal_id,
            seq: 3,
            data: "b".repeat(200),
        });
        hub.publish(TerminalStreamEvent::Cleared {
            terminal_id,
            seq: 4,
        });
        hub.publish(TerminalStreamEvent::Output {
            terminal_id,
            seq: 5,
            data: "0123456789".into(),
        });

        let ev1 = sub.recv().await.unwrap();
        let ev2 = sub.recv().await.unwrap();
        let ev3 = sub.recv().await.unwrap();
        assert!(matches!(
            ev1,
            TerminalStreamEvent::StateChanged { seq: 2, .. }
        ));
        assert!(matches!(
            ev2,
            TerminalStreamEvent::ResyncRequired {
                seq: 5,
                dropped_bytes: 310,
                ..
            }
        ));
        assert!(matches!(ev3, TerminalStreamEvent::Cleared { seq: 4, .. }));
    }

    /// Verifies `SubscriberQueue` stays latched after popping `ResyncRequired`, dropping all subsequent
    /// dirty output chunks and staying excluded from reader throttling until replaced by a fresh subscription.
    #[tokio::test]
    async fn latches_resync_required_after_pop_and_drops_dirty_output_until_replaced() {
        let terminal_id = Uuid::new_v4();
        let hub = SubscriberHub::new(256, 128, 32, Duration::from_millis(10));
        let gate = hub.reader_backpressure();
        let mut slow_sub = hub.subscribe(sample_snapshot(terminal_id));

        // Trigger overflow and consume the emitted ResyncRequired frame.
        hub.publish(TerminalStreamEvent::Output {
            terminal_id,
            seq: 1,
            data: "a".repeat(200),
        });
        hub.publish(TerminalStreamEvent::Output {
            terminal_id,
            seq: 2,
            data: "b".repeat(100),
        });
        let first = slow_sub.recv().await.unwrap();
        assert!(matches!(
            first,
            TerminalStreamEvent::ResyncRequired {
                seq: 2,
                dropped_bytes: 300,
                ..
            }
        ));
        assert!(!gate.is_throttled());

        // Subsequent output on the overflowed subscription MUST be dropped without re-throttling or pushing dirty frames.
        hub.publish(TerminalStreamEvent::Output {
            terminal_id,
            seq: 3,
            data: "dirty-chunk-1".into(),
        });
        hub.publish(TerminalStreamEvent::Output {
            terminal_id,
            seq: 4,
            data: "c".repeat(200),
        });
        assert!(!gate.is_throttled());

        // Control frames (such as Closed) still pass while dirty output never appears.
        hub.publish(TerminalStreamEvent::Closed {
            terminal_id,
            seq: 5,
        });
        let next = slow_sub.recv().await.unwrap();
        assert!(
            matches!(next, TerminalStreamEvent::Closed { seq: 5, .. }),
            "expected latched queue to drop dirty output and deliver Closed directly, got {next:?}"
        );
        assert!(slow_sub.recv().await.is_none());

        // A freshly attached replacement subscription receives clean output normally.
        let mut replacement = hub.subscribe(sample_snapshot(terminal_id));
        hub.publish(TerminalStreamEvent::Output {
            terminal_id,
            seq: 6,
            data: "clean-after-resync".into(),
        });
        assert!(matches!(
            replacement.recv().await,
            Some(TerminalStreamEvent::Output { seq: 6, data, .. }) if data == "clean-after-resync"
        ));
    }
}

mod live_pty {
    use std::io;

    use pamu_platform::process::ManagedProcessGuard;
    use portable_pty::{ChildKiller, PtySize, native_pty_system};

    use super::super::live_pty::*;

    /// Inert `ChildKiller` double used solely to exercise `LivePty` process-guard lifecycle transitions.
    #[derive(Debug)]
    struct DummyKiller;

    impl ChildKiller for DummyKiller {
        fn kill(&mut self) -> io::Result<()> {
            Ok(())
        }
        fn clone_killer(&self) -> Box<dyn ChildKiller + Send + Sync> {
            Box::new(DummyKiller)
        }
    }

    /// Builds a `LivePty` attached to the provided `ManagedProcessGuard` without spawning a child shell.
    fn dummy_live_pty(guard: ManagedProcessGuard) -> LivePty {
        let pair = native_pty_system()
            .openpty(PtySize::default())
            .expect("openpty must succeed for LivePty guard lifecycle test");
        let writer = pair.master.take_writer().expect("take_writer must succeed");
        LivePty::new(
            1,
            pair.master,
            writer,
            Box::new(DummyKiller),
            Some(guard),
            None,
        )
    }

    /// Verifies natural shell exit (`stop_requested == false`) preserves the Windows Job Object
    /// guard for session-level reclamation while reaping the numeric Unix PGID immediately, and
    /// explicit stop terminates and reaps the guard immediately on every platform.
    #[test]
    fn natural_exit_retains_guard_until_explicit_reclamation_while_stop_reaps_immediately() {
        // Attach to a non-existent high PID so no live OS process is affected while exercising guard state.
        let natural_guard = ManagedProcessGuard::attach_pid(u32::MAX - 1).unwrap();
        let natural_live = dummy_live_pty(natural_guard);
        let retained = natural_live.release_guard_after_exit();
        #[cfg(windows)]
        {
            let retained = retained.expect(
                "Windows natural exit must return the active Job Object guard for session-level retention",
            );
            assert!(!retained.is_reaped());
            retained.mark_reaped();
            assert!(retained.is_reaped());
        }
        #[cfg(not(windows))]
        assert!(
            retained.is_none(),
            "Unix natural exit must reap the numeric PGID guard immediately after child wait"
        );

        let stopped_guard = ManagedProcessGuard::attach_pid(u32::MAX - 2).unwrap();
        let stopped_live = dummy_live_pty(stopped_guard);
        stopped_live.initiate_graceful_stop();
        assert!(
            stopped_live.release_guard_after_exit().is_none(),
            "explicit stop must terminate and reap the guard immediately on exit"
        );
    }

    /// Verifies `ConptyInitialDsrFilter` strips `\x1b[6n` once across startup VT sequences and split
    /// reads, flushes partial trailing escape prefixes cleanly on EOF, and permanently disarms after
    /// the first normal printable output or short startup timeout so later TUI queries pass through.
    #[test]
    fn conpty_initial_dsr_filter_strips_split_probe_once_and_disarms_on_printable_or_timeout() {
        use std::time::{Duration, Instant};

        let t0 = Instant::now();
        let mut filter = ConptyInitialDsrFilter::new_at(t0, CONPTY_INITIAL_DSR_TIMEOUT);
        // Startup CSI/OSC sequences and whitespace keep the filter armed until initial DSR arrives.
        assert_eq!(
            filter.feed_at(b"\x1b[?25l\x1b]0;pwsh\x07 \x1b[", t0),
            (b"\x1b[?25l\x1b]0;pwsh\x07 ".to_vec(), false)
        );
        assert_eq!(
            filter.feed_at(b"6nok", t0 + Duration::from_millis(10)),
            (b"ok".to_vec(), true)
        );
        // Subsequent TUI DSR query passes straight through untouched.
        assert_eq!(
            filter.feed_at(b"\x1b[6n", t0 + Duration::from_millis(20)),
            (b"\x1b[6n".to_vec(), false)
        );
        assert!(filter.flush().is_empty());

        // Partial trailing prefix flushes cleanly on EOF while still armed.
        let mut eof_filter = ConptyInitialDsrFilter::new_at(t0, CONPTY_INITIAL_DSR_TIMEOUT);
        assert_eq!(
            eof_filter.feed_at(b"\x1b[?25l\x1b[", t0),
            (b"\x1b[?25l".to_vec(), false)
        );
        assert_eq!(eof_filter.flush(), b"\x1b[");

        // First normal printable output permanently disarms before any DSR arrives.
        let mut printable_filter = ConptyInitialDsrFilter::new_at(t0, CONPTY_INITIAL_DSR_TIMEOUT);
        assert_eq!(
            printable_filter.feed_at(b"\x1b[?25lPS C:\\> ", t0),
            (b"\x1b[?25lPS C:\\> ".to_vec(), false)
        );
        assert_eq!(
            printable_filter.feed_at(b"\x1b[6n", t0 + Duration::from_millis(5)),
            (b"\x1b[6n".to_vec(), false)
        );

        // Printable text followed by a TUI DSR inside the same read never swallows the TUI DSR.
        let mut same_chunk_filter = ConptyInitialDsrFilter::new_at(t0, CONPTY_INITIAL_DSR_TIMEOUT);
        assert_eq!(
            same_chunk_filter.feed_at(b"ready\x1b[6n", t0),
            (b"ready\x1b[6n".to_vec(), false)
        );

        // Short startup timeout permanently disarms and flushes any held partial prefix untouched.
        let mut timeout_filter = ConptyInitialDsrFilter::new_at(t0, Duration::from_millis(500));
        assert_eq!(
            timeout_filter.feed_at(b"\x1b[?25l\x1b[", t0 + Duration::from_millis(100)),
            (b"\x1b[?25l".to_vec(), false)
        );
        assert_eq!(
            timeout_filter.feed_at(b"6n", t0 + Duration::from_millis(600)),
            (b"\x1b[6n".to_vec(), false)
        );
    }
}

mod manager {
    use std::fs;

    use uuid::Uuid;

    use super::super::manager::*;
    use crate::{
        RuntimeError,
        terminal::model::{
            CreateTerminalInput, MAX_ACTIVE_TERMINALS_GLOBAL, TerminalPolicy, TerminalStatus,
        },
        workspace::WorkspaceRoots,
    };

    /// Returns a fast deterministic local shell for concurrency regression tests.
    fn test_shell() -> String {
        if cfg!(windows) {
            "cmd.exe".to_string()
        } else {
            "/bin/sh".to_string()
        }
    }

    /// Verifies concurrent `restart()` + `create()` at `cap - 1` active PTYs never exceeds the global cap,
    /// and concurrent `restart()` calls on the same session serialize cleanly without leaking PTYs.
    #[tokio::test]
    async fn concurrent_restart_and_create_enforce_global_cap_and_serialize_same_session() {
        assert_eq!(MAX_ACTIVE_TERMINALS_GLOBAL, 64);
        let root = tempfile::tempdir().unwrap();
        let ws1_dir = root.path().join("ws1");
        let ws2_dir = root.path().join("ws2");
        let ws3_dir = root.path().join("ws3");
        fs::create_dir_all(&ws1_dir).unwrap();
        fs::create_dir_all(&ws2_dir).unwrap();
        fs::create_dir_all(&ws3_dir).unwrap();

        let ws1 = Uuid::new_v4();
        let ws2 = Uuid::new_v4();
        let ws3 = Uuid::new_v4();
        let roots = WorkspaceRoots::in_memory([
            (ws1, ws1_dir.clone()),
            (ws2, ws2_dir.clone()),
            (ws3, ws3_dir.clone()),
        ]);
        let test_cap = 8;
        let manager = TerminalManager::new(
            TerminalPolicy {
                max_global_active: test_cap,
                ..TerminalPolicy::default()
            },
            roots,
        );

        // Spawn 8 active PTYs across 2 workspaces, then stop 1 so exactly 7 are active and 1 is Exited.
        let mut ws1_ids = Vec::new();
        for _ in 0..4 {
            let info = manager
                .create(
                    CreateTerminalInput {
                        workspace_id: ws1,
                        worktree_path: None,
                        cwd: None,
                        shell: Some(test_shell()),
                        label: None,
                        cols: None,
                        rows: None,
                    },
                    None,
                )
                .await
                .unwrap();
            ws1_ids.push(info.terminal_id);
        }
        for _ in 0..4 {
            let _ = manager
                .create(
                    CreateTerminalInput {
                        workspace_id: ws2,
                        worktree_path: None,
                        cwd: None,
                        shell: Some(test_shell()),
                        label: None,
                        cols: None,
                        rows: None,
                    },
                    None,
                )
                .await
                .unwrap();
        }
        let stopped = manager.stop(ws1_ids[0]).await.unwrap();
        assert_eq!(stopped.status, TerminalStatus::Exited);

        // Race `restart(ws1_ids[0])` against `create(ws3)` at 7 active PTYs: strictly 1 succeeds, 1 hits global cap.
        let (restart_res, create_res) = tokio::join!(
            manager.restart(ws1_ids[0], None),
            manager.create(
                CreateTerminalInput {
                    workspace_id: ws3,
                    worktree_path: None,
                    cwd: None,
                    shell: Some(test_shell()),
                    label: None,
                    cols: None,
                    rows: None,
                },
                None,
            )
        );
        let active_count = manager
            .list(None)
            .into_iter()
            .filter(|info| info.status.is_active_pty())
            .count();
        assert_eq!(
            active_count, test_cap,
            "active PTYs must never exceed configured global cap"
        );
        assert_eq!(
            usize::from(restart_res.is_ok()) + usize::from(create_res.is_ok()),
            1,
            "exactly one of concurrent restart() and create() at 7 active PTYs may succeed"
        );
        if let Err(err) = restart_res {
            assert!(matches!(
                err,
                RuntimeError::Terminal(crate::error::TerminalError::GlobalLimitReached)
            ));
        }
        if let Err(err) = create_res {
            assert!(matches!(
                err,
                RuntimeError::Terminal(crate::error::TerminalError::GlobalLimitReached)
            ));
        }

        // Now free a slot and fire two concurrent `restart()` calls on the same session:
        // both must serialize cleanly, leaving a single running PID and no leaked generation.
        manager.close(ws1_ids[1]).await.unwrap();
        let target_id = ws1_ids[2];
        let (r1, r2) = tokio::join!(
            manager.restart(target_id, None),
            manager.restart(target_id, None),
        );
        let info1 = r1.expect("first serialized restart must succeed");
        let info2 = r2.expect("second serialized restart must succeed");
        assert_eq!(info1.status, TerminalStatus::Running);
        assert_eq!(info2.status, TerminalStatus::Running);
        assert!(info1.pid.is_some());
        assert!(info2.pid.is_some());

        manager.shutdown_all().await;
        assert!(manager.list(None).is_empty());
    }

    /// Verifies `SessionRegistry` hides closing sessions from `sessions` immediately while counting
    /// active in-flight closing sessions against the global active PTY cap until `finish_close`.
    #[test]
    fn session_registry_counts_in_flight_closing_active_ptys_toward_global_cap() {
        use super::super::pty_session::{SessionHandle, SessionSpawnSpec};
        use super::super::registry::SessionRegistry;

        let mut registry = SessionRegistry::default();
        let id = Uuid::new_v4();
        let session = SessionHandle::new(SessionSpawnSpec {
            terminal_id: id,
            workspace_id: Uuid::new_v4(),
            worktree_path: None,
            execution_root_key: "root".into(),
            cwd: "/tmp".into(),
            relative_cwd: None,
            shell: "sh".into(),
            explicit_shell: None,
            label: "term".into(),
            cols: 80,
            rows: 24,
            policy: TerminalPolicy::default(),
        });
        registry.sessions.insert(id, session);
        assert_eq!(registry.active_pty_count(), 1);
        assert!(registry.check_global_active_cap(1).is_err());

        // Moving into `closing` removes it from open `sessions` while still counting its active slot.
        let _closing = registry.begin_close(id).unwrap();
        assert!(!registry.sessions.contains_key(&id));
        assert_eq!(registry.active_pty_count(), 1);
        assert!(matches!(
            registry.check_global_active_cap(1),
            Err(RuntimeError::Terminal(
                crate::error::TerminalError::GlobalLimitReached
            ))
        ));

        // Finishing reclamation frees the global active slot immediately.
        registry.finish_close(id);
        assert_eq!(registry.active_pty_count(), 0);
        assert!(registry.check_global_active_cap(1).is_ok());
    }
}

mod scrollback {
    use super::super::scrollback::*;

    /// Verifies exact 10,000-line retention and 10,001-line oldest-line eviction.
    #[test]
    fn enforces_exact_line_bound_and_evicts_oldest_on_overflow() {
        let mut buf = ScrollbackBuffer::new(10_000, 4 * 1024 * 1024);
        for i in 1..=10_000 {
            buf.push(&format!("line-{i}\n"));
        }
        assert_eq!(buf.line_count(), 10_000);
        assert!(!buf.truncated());
        let (exact_snap, exact_trunc) = buf.snapshot();
        assert!(!exact_trunc);
        assert!(exact_snap.starts_with("line-1\n"));
        assert!(exact_snap.ends_with("line-10000\n"));

        // Pushing line 10,001 evicts line 1 and marks truncated.
        buf.push("line-10001\n");
        assert_eq!(buf.line_count(), 10_000);
        assert!(buf.truncated());
        let (over_snap, over_trunc) = buf.snapshot();
        assert!(over_trunc);
        assert!(over_snap.starts_with("line-2\n"));
        assert!(over_snap.ends_with("line-10001\n"));
    }

    /// Verifies exact 4 MiB byte retention and +1 byte eviction aligned to multi-byte UTF-8 boundaries.
    #[test]
    fn enforces_exact_byte_bound_and_preserves_multibyte_utf8_on_eviction() {
        let limit = 4 * 1024 * 1024;
        let mut buf = ScrollbackBuffer::new(10_000, limit);
        let chunk = "a".repeat(1024);
        for _ in 0..(limit / 1024) {
            buf.push(&chunk);
        }
        assert_eq!(buf.len_bytes(), limit);
        assert!(!buf.truncated());

        // Now test tight multi-byte CJK boundary eviction: "中" is 3 bytes.
        let mut cjk = ScrollbackBuffer::new(100, 10);
        cjk.push("中文测试"); // 12 bytes -> must drop at least 2 bytes, advancing past the full 3-byte '中'.
        assert!(cjk.truncated());
        assert!(cjk.len_bytes() <= 10);
        let (snap, _) = cjk.snapshot();
        assert_eq!(snap, "文测试");
    }

    /// Verifies front eviction skips broken leading CSI and OSC sequences without stripping normal text.
    #[test]
    fn skips_broken_leading_csi_and_osc_sequences_on_byte_eviction() {
        // Cut lands inside `\x1b[38;5;196m` -> entire broken CSI tail must be skipped so replay starts at "hello".
        let mut csi_buf = ScrollbackBuffer::new(100, 14);
        csi_buf.push("xxxx\x1b[38;5;196mhello");
        let (snap, truncated) = csi_buf.snapshot();
        assert!(truncated);
        assert_eq!(snap, "hello");

        // Cut lands inside OSC title `\x1b]0;Window Title\x07` -> skips through BEL to "ok".
        let mut osc_bel = ScrollbackBuffer::new(100, 12);
        osc_bel.push("aaaa\x1b]0;Window Title\x07ok");
        let (snap, truncated) = osc_bel.snapshot();
        assert!(truncated);
        assert_eq!(snap, "ok");

        // Cut lands inside OSC terminated by ST (`\x1b\\`) -> skips through ST to "done".
        let mut osc_st = ScrollbackBuffer::new(100, 14);
        osc_st.push("bbbb\x1b]0;My Title\x1b\\done");
        let (snap, truncated) = osc_st.snapshot();
        assert!(truncated);
        assert_eq!(snap, "done");

        // Normal text starting with `[info]` (not preceded by ESC) must NOT be falsely stripped.
        let mut plain = ScrollbackBuffer::new(100, 11);
        plain.push("01234[info] hi");
        let (snap, _) = plain.snapshot();
        assert_eq!(snap, "34[info] hi");
    }

    /// Verifies `tail_snapshot` bounds reconnect replay to `max_bytes` while aligning UTF-8 and `vte` escape sequences.
    #[test]
    fn tail_snapshot_caps_size_and_skips_split_escape_or_cjk_sequences() {
        let mut buf = ScrollbackBuffer::new(10_000, 4 * 1024 * 1024);
        buf.push(&"P".repeat(200_000));
        buf.push("\x1b[38;5;196m中文尾部\x1b[0m\n");
        let (tail, truncated) = buf.tail_snapshot(128 * 1024);
        assert!(truncated);
        assert!(tail.len() <= 128 * 1024);
        assert!(!tail.contains('\u{FFFD}'));
        assert!(tail.ends_with("\x1b[38;5;196m中文尾部\x1b[0m\n"));

        // Cut landing directly inside a CSI sequence in `tail_snapshot` skips cleanly to "hello".
        let mut tight = ScrollbackBuffer::new(100, 1024);
        tight.push("xxxx\x1b[38;5;196mhello");
        let (tight_tail, tight_trunc) = tight.tail_snapshot(14);
        assert!(tight_trunc);
        assert_eq!(tight_tail, "hello");

        // Cut landing directly inside a DCS sequence skips cleanly through ST (`\x1b\\`).
        let mut dcs = ScrollbackBuffer::new(100, 1024);
        dcs.push("aaaa\x1bP1$rpayload\x1b\\after");
        let (dcs_tail, dcs_trunc) = dcs.tail_snapshot(16);
        assert!(dcs_trunc);
        assert_eq!(dcs_tail, "after");
    }

    /// Verifies incremental UTF-8 decoder reassembles multi-byte CJK characters split across raw reads.
    #[test]
    fn incremental_utf8_decoder_reassembles_split_multibyte_chars() {
        let mut decoder = IncrementalUtf8Decoder::default();
        let bytes = "你好世界".as_bytes();
        // Split right through the middle of the first and second CJK characters.
        let p1 = decoder.decode(&bytes[..2]);
        let p2 = decoder.decode(&bytes[2..5]);
        let p3 = decoder.decode(&bytes[5..]);
        assert_eq!(format!("{p1}{p2}{p3}"), "你好世界");
        assert_eq!(decoder.finish(), "");
    }
}

mod shell {
    use super::super::shell::*;
    use crate::terminal::model::{
        MAX_TERMINAL_SHELL_CHARS, TERMINAL_SHELL_ENV_VAR, TerminalShellSource,
    };

    /// Verifies 3-tier precedence: `PAMU_TERMINAL_SHELL` > `terminalShell` > platform auto-detection.
    #[test]
    fn resolves_three_tier_shell_precedence_deterministically() {
        // 1. Env override beats settings and auto-detect.
        let env_wins = resolve_terminal_shell_with(
            Some("/custom/bash"),
            |key| (key == TERMINAL_SHELL_ENV_VAR).then(|| "/env/zsh".into()),
            |_| true,
            false,
        );
        assert_eq!(env_wins.effective_shell, "/env/zsh");
        assert_eq!(env_wins.source, TerminalShellSource::EnvOverride);
        assert_eq!(env_wins.env_override.as_deref(), Some("/env/zsh"));
        assert_eq!(env_wins.configured_shell.as_deref(), Some("/custom/bash"));

        // 2. Settings beats auto-detect when env override is absent or blank.
        let settings_wins = resolve_terminal_shell_with(
            Some(r"C:\Program Files\Git\bin\bash.exe"),
            |key| (key == TERMINAL_SHELL_ENV_VAR).then(|| "   ".into()),
            |candidate| candidate == "pwsh",
            true,
        );
        assert_eq!(
            settings_wins.effective_shell,
            r"C:\Program Files\Git\bin\bash.exe"
        );
        assert_eq!(settings_wins.source, TerminalShellSource::Settings);
        assert_eq!(settings_wins.env_override, None);
        assert_eq!(settings_wins.auto_detected_shell, "pwsh");

        // 3. Windows auto-detect order: pwsh -> powershell.exe -> cmd.exe.
        let win_ps = resolve_terminal_shell_with(
            None,
            |_| None,
            |candidate| candidate == "powershell.exe" || candidate == "cmd.exe",
            true,
        );
        assert_eq!(win_ps.effective_shell, "powershell.exe");
        assert_eq!(win_ps.source, TerminalShellSource::AutoDetected);

        let win_cmd = resolve_terminal_shell_with(None, |_| None, |_| false, true);
        assert_eq!(win_cmd.effective_shell, "cmd.exe");

        // 4. Unix auto-detect order: $SHELL -> /bin/zsh -> /bin/bash.
        let unix_shell = resolve_terminal_shell_with(
            None,
            |key| (key == "SHELL").then(|| "/opt/homebrew/bin/fish".into()),
            |candidate| candidate == "/opt/homebrew/bin/fish",
            false,
        );
        assert_eq!(unix_shell.effective_shell, "/opt/homebrew/bin/fish");

        let unix_zsh = resolve_terminal_shell_with(
            None,
            |key| (key == "SHELL").then(|| "/missing/shell".into()),
            |candidate| candidate == "/bin/zsh" || candidate == "/bin/bash",
            false,
        );
        assert_eq!(unix_zsh.effective_shell, "/bin/zsh");

        let unix_bash = resolve_terminal_shell_with(
            None,
            |_| None,
            |candidate| candidate == "/bin/bash",
            false,
        );
        assert_eq!(unix_bash.effective_shell, "/bin/bash");
    }

    /// Verifies terminal shell validation enforces length <= 1,024 and rejects NUL/CR/LF.
    #[test]
    fn validates_and_normalizes_terminal_shell_inputs() {
        assert_eq!(
            normalize_terminal_shell_input(Some(r#"  "C:\Tools\pwsh.exe"  "#)),
            Ok(Some(r"C:\Tools\pwsh.exe".into()))
        );
        assert_eq!(normalize_terminal_shell_input(Some("   ")), Ok(None));
        assert_eq!(normalize_terminal_shell_input(None), Ok(None));

        let exact = "a".repeat(MAX_TERMINAL_SHELL_CHARS);
        assert!(is_valid_terminal_shell(&exact));
        assert_eq!(
            normalize_terminal_shell_input(Some(&exact)),
            Ok(Some(exact))
        );

        let over = "a".repeat(MAX_TERMINAL_SHELL_CHARS + 1);
        assert!(!is_valid_terminal_shell(&over));
        assert!(normalize_terminal_shell_input(Some(&over)).is_err());

        for bad in ["pwsh\0exe", "pwsh\n", "pwsh\r\n", "  \n  "] {
            assert!(!is_valid_terminal_shell(bad));
            assert!(normalize_terminal_shell_input(Some(bad)).is_err());
        }
        assert!(!is_valid_terminal_shell(""));
        assert!(!is_valid_terminal_shell(" pwsh "));
    }

    /// Verifies `apply_clean_terminal_env` forwards global custom outbound proxy settings onto PTY processes.
    #[test]
    fn apply_clean_terminal_env_applies_custom_proxy_overrides() {
        use std::ffi::OsStr;

        use pamu_platform::http::{
            OutboundProxyConfig, OutboundProxyMode, configure_outbound_proxy,
            current_outbound_proxy,
        };

        let prev = current_outbound_proxy();
        configure_outbound_proxy(OutboundProxyConfig {
            mode: OutboundProxyMode::Custom,
            custom_url: Some("http://127.0.0.1:8888".into()),
            no_proxy: Some("localhost,127.0.0.1".into()),
            custom_ca_cert_path: None,
        })
        .unwrap();

        let mut cmd =
            portable_pty::CommandBuilder::new(if cfg!(windows) { "cmd.exe" } else { "sh" });
        apply_clean_terminal_env(&mut cmd);
        configure_outbound_proxy(prev).unwrap();

        assert_eq!(
            cmd.get_env("HTTP_PROXY"),
            Some(OsStr::new("http://127.0.0.1:8888"))
        );
        assert_eq!(
            cmd.get_env("HTTPS_PROXY"),
            Some(OsStr::new("http://127.0.0.1:8888"))
        );
        assert_eq!(
            cmd.get_env("NO_PROXY"),
            Some(OsStr::new("localhost,127.0.0.1,::1"))
        );
    }

    /// Verifies login args are added strictly for allowlisted POSIX shells on Unix and never on Windows or custom shells.
    #[test]
    fn interactive_shell_args_allowlists_posix_shells_on_unix_only() {
        for allowed in ["/bin/zsh", "/bin/bash", "/bin/sh", "/usr/bin/dash", "ksh"] {
            assert_eq!(
                interactive_shell_args(allowed, false),
                vec!["-l".to_string()],
                "expected -l for Unix POSIX shell {allowed}"
            );
        }
        for disallowed in [
            "/usr/bin/fish",
            "/usr/local/bin/nu",
            "pwsh",
            "/opt/custom/my-shell",
            "elvish",
            "tcsh",
        ] {
            assert!(
                interactive_shell_args(disallowed, false).is_empty(),
                "expected no login args for non-POSIX/custom shell {disallowed}"
            );
        }
        for win_shell in [
            "pwsh.exe",
            "powershell.exe",
            "cmd.exe",
            r"C:\Program Files\Git\bin\bash.exe",
        ] {
            assert!(
                interactive_shell_args(win_shell, true).is_empty(),
                "expected no login args on Windows for {win_shell}"
            );
        }
    }

    /// Verifies safe UTF-8 locale injection preserves user UTF-8 locales, avoids missing-locale warnings
    /// on Linux via `C.UTF-8`, uses `en_US.UTF-8` + `LC_CTYPE=UTF-8` on macOS, and neutralizes `LC_ALL=C`.
    #[test]
    fn apply_utf8_terminal_env_injects_platform_safe_fallbacks_without_clobbering_user_locales() {
        use std::ffi::OsStr;

        // Linux with missing locale -> C.UTF-8.
        let mut linux_empty = portable_pty::CommandBuilder::new("sh");
        apply_utf8_terminal_env_with(&mut linux_empty, |_| None, "linux");
        assert_eq!(linux_empty.get_env("LANG"), Some(OsStr::new("C.UTF-8")));

        // Linux with LC_ALL=C and LANG=POSIX -> removes LC_ALL and injects C.UTF-8.
        let mut linux_c = portable_pty::CommandBuilder::new("sh");
        linux_c.env("LC_ALL", "C");
        apply_utf8_terminal_env_with(
            &mut linux_c,
            |key| match key {
                "LC_ALL" => Some("C".into()),
                "LANG" => Some("POSIX".into()),
                "LC_CTYPE" => Some("C".into()),
                _ => None,
            },
            "linux",
        );
        assert_eq!(linux_c.get_env("LC_ALL"), None);
        assert_eq!(linux_c.get_env("LANG"), Some(OsStr::new("C.UTF-8")));
        assert_eq!(linux_c.get_env("LC_CTYPE"), Some(OsStr::new("C.UTF-8")));

        // Existing UTF-8 locale is preserved untouched.
        let mut linux_zh = portable_pty::CommandBuilder::new("sh");
        linux_zh.env("LANG", "zh_CN.UTF-8");
        apply_utf8_terminal_env_with(
            &mut linux_zh,
            |key| (key == "LANG").then(|| "zh_CN.UTF-8".into()),
            "linux",
        );
        assert_eq!(linux_zh.get_env("LANG"), Some(OsStr::new("zh_CN.UTF-8")));

        // macOS with missing locale -> LANG=en_US.UTF-8 and LC_CTYPE=UTF-8.
        let mut mac_empty = portable_pty::CommandBuilder::new("zsh");
        apply_utf8_terminal_env_with(&mut mac_empty, |_| None, "macos");
        assert_eq!(mac_empty.get_env("LANG"), Some(OsStr::new("en_US.UTF-8")));
        assert_eq!(mac_empty.get_env("LC_CTYPE"), Some(OsStr::new("UTF-8")));

        // Windows leaves POSIX LANG/LC_* untouched.
        let mut win = portable_pty::CommandBuilder::new("cmd.exe");
        win.env_remove("LANG");
        apply_utf8_terminal_env_with(&mut win, |_| None, "windows");
        assert_eq!(win.get_env("LANG"), None);
    }

    /// Verifies closing a terminal session whose PTY already settled never flips `cancelled` to `true`.
    #[tokio::test]
    async fn close_after_natural_exit_preserves_not_cancelled() {
        let handle = super::super::pty_session::SessionHandle::new(
            super::super::pty_session::SessionSpawnSpec {
                terminal_id: uuid::Uuid::new_v4(),
                workspace_id: uuid::Uuid::new_v4(),
                worktree_path: None,
                execution_root_key: "root".into(),
                cwd: "/tmp".into(),
                relative_cwd: None,
                shell: "sh".into(),
                explicit_shell: None,
                label: "setup".into(),
                cols: 80,
                rows: 24,
                policy: crate::terminal::model::TerminalPolicy::default(),
            },
        );
        handle.mark_error("exited".into());
        handle.close().await;
        let (_info, cancelled) = handle.wait_settled().await;
        assert!(
            !cancelled,
            "closing an already-settled session must not report cancelled = true"
        );
    }
}

mod setup {
    use std::time::Duration;

    use uuid::Uuid;

    use crate::{
        RuntimeError,
        error::TerminalError,
        terminal::{
            manager::TerminalManager,
            model::{TerminalPolicy, TerminalStatus},
            setup::{
                SETUP_TERMINAL_EXECUTION_ROOT_KEY, SetupCommandSpec, SetupShellKind,
                resolve_setup_home_dir, validate_setup_command,
            },
        },
        workspace::WorkspaceRoots,
    };

    fn test_spec(command: &str) -> SetupCommandSpec {
        SetupCommandSpec {
            command: command.to_string(),
            shell_kind: if cfg!(windows) {
                SetupShellKind::PowerShell
            } else {
                SetupShellKind::PosixSh
            },
        }
    }

    fn test_shell() -> String {
        if cfg!(windows) {
            "powershell.exe".to_string()
        } else {
            "/bin/sh".to_string()
        }
    }

    #[test]
    fn validate_setup_command_rejects_empty_and_control_characters() {
        assert!(validate_setup_command("claude auth login"));
        assert!(validate_setup_command("  npm install -g @openai/codex  "));
        assert!(validate_setup_command(
            "curl -fsSL https://claude.ai/install.sh | bash"
        ));

        for bad in [
            "",
            "   ",
            "claude\nauth",
            "claude\rlogin",
            "claude\0",
            "a\x1bb",
        ] {
            assert!(
                !validate_setup_command(bad),
                "expected setup command rejection for {bad:?}"
            );
        }
    }

    #[test]
    fn round13_windows_wsl_bash_shim_rejects_system32_and_sysnative() {
        use crate::terminal::setup::is_windows_wsl_bash_shim;

        assert!(is_windows_wsl_bash_shim(r"C:\Windows\System32\bash.exe"));
        assert!(is_windows_wsl_bash_shim(r"c:/windows/sysnative/bash.exe"));
        assert!(!is_windows_wsl_bash_shim(
            r"C:\Program Files\Git\bin\bash.exe"
        ));
    }

    #[tokio::test]
    async fn create_setup_session_runs_without_workspace_in_home_dir_and_exits() {
        let roots = WorkspaceRoots::in_memory(std::iter::empty::<(Uuid, std::path::PathBuf)>());
        let manager = TerminalManager::new(TerminalPolicy::default(), roots);
        let expected_home = resolve_setup_home_dir().expect("home dir must resolve");

        let info = manager
            .create_setup_session(
                &test_spec("echo pamu-setup-ok"),
                Some("Setup Test".into()),
                Some(80),
                Some(24),
                Some(test_shell()),
            )
            .await
            .expect("setup session must spawn without registered workspaces");

        assert_eq!(info.workspace_id, Uuid::nil());
        assert_eq!(info.execution_root_key, SETUP_TERMINAL_EXECUTION_ROOT_KEY);
        assert_eq!(info.cwd, expected_home.to_string_lossy());
        assert_eq!(info.label, "Setup Test");

        // Setup sessions must not leak into workspace-scoped terminal lists.
        let random_ws = Uuid::new_v4();
        assert!(
            manager
                .list_for_execution_root(Some(random_ws), None)
                .is_empty()
        );

        // Wait for natural command exit and verify scrollback captured output.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let mut final_status = info.status;
        while final_status == TerminalStatus::Running && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
            let sub = manager
                .attach(info.terminal_id)
                .expect("attach must succeed");
            final_status = sub.snapshot.session.status;
            let _ = manager.detach(info.terminal_id, sub.subscription_id);
        }
        assert_eq!(final_status, TerminalStatus::Exited);
        let sub = manager
            .attach(info.terminal_id)
            .expect("attach must succeed");
        assert!(
            sub.snapshot.scrollback.contains("pamu-setup-ok"),
            "expected setup command output in scrollback, got: {:?}",
            sub.snapshot.scrollback
        );
        let _ = manager.detach(info.terminal_id, sub.subscription_id);

        manager
            .close(info.terminal_id)
            .await
            .expect("close must succeed");
        manager.shutdown_all().await;
    }

    #[tokio::test]
    async fn create_setup_session_rejects_control_chars_and_enforces_global_cap() {
        let roots = WorkspaceRoots::in_memory(std::iter::empty::<(Uuid, std::path::PathBuf)>());
        let policy = TerminalPolicy {
            max_global_active: 1,
            ..TerminalPolicy::default()
        };
        let manager = TerminalManager::new(policy, roots);

        let err = manager
            .create_setup_session(
                &test_spec("echo hi\nwhoami"),
                None,
                None,
                None,
                Some(test_shell()),
            )
            .await
            .expect_err("control characters must be rejected");
        assert!(matches!(
            err,
            RuntimeError::Terminal(TerminalError::SpawnFailed(_))
        ));

        let long_cmd = if cfg!(windows) {
            "ping -n 30 127.0.0.1 >nul"
        } else {
            "sleep 30"
        };
        let first = manager
            .create_setup_session(&test_spec(long_cmd), None, None, None, Some(test_shell()))
            .await
            .expect("first setup session must succeed within cap");

        let cap_err = manager
            .create_setup_session(&test_spec(long_cmd), None, None, None, Some(test_shell()))
            .await
            .expect_err("second concurrent setup session must hit global active cap");
        assert!(matches!(
            cap_err,
            RuntimeError::Terminal(TerminalError::GlobalLimitReached)
        ));

        manager
            .close(first.terminal_id)
            .await
            .expect("close must succeed");
        manager.shutdown_all().await;
    }

    #[test]
    fn resolve_setup_shell_filters_incompatible_overrides_and_prefers_compatible_env() {
        use crate::terminal::setup::{SetupShellKind, resolve_setup_shell_with};

        // Incompatible env overrides never block compatible configured or detected shells.
        let ps_shell = resolve_setup_shell_with(
            SetupShellKind::PowerShell,
            Some("pwsh.exe"),
            Some("cmd.exe"),
            |candidate| (candidate == "pwsh.exe").then(|| "/usr/bin/pwsh.exe".to_string()),
        );
        assert_eq!(ps_shell.ok().as_deref(), Some("/usr/bin/pwsh.exe"));

        // Missing compatible override falls back to an installed compatible shell.
        let fallback_ps = resolve_setup_shell_with(
            SetupShellKind::PowerShell,
            Some("/missing/pwsh"),
            Some("/missing/env-pwsh"),
            |candidate| (candidate == "powershell.exe").then(|| "/win/powershell.exe".to_string()),
        );
        assert_eq!(fallback_ps.ok().as_deref(), Some("/win/powershell.exe"));

        // Compatible env override takes precedence over compatible configured_shell.
        let env_first = resolve_setup_shell_with(
            SetupShellKind::PosixSh,
            Some("/bin/bash"),
            Some("/bin/sh"),
            |candidate| Some(candidate.to_string()),
        );
        assert_eq!(env_first.ok().as_deref(), Some("/bin/sh"));

        // Incompatible configured_shell is ignored instead of causing a dialect mismatch.
        let incompatible = "cmd.exe";
        let resolved = resolve_setup_shell_with(
            SetupShellKind::PowerShell,
            Some(incompatible),
            None,
            |candidate| {
                (candidate == "pwsh" || candidate == incompatible)
                    .then(|| format!("/resolved/{candidate}"))
            },
        );
        assert_eq!(resolved.ok().as_deref(), Some("/resolved/pwsh"));
    }

    #[test]
    fn executable_exists_rejects_relative_and_multi_segment_candidates() {
        assert!(!crate::terminal::shell::executable_exists("./pwsh"));
        assert!(!crate::terminal::shell::executable_exists("sub/bash"));
        assert!(!crate::terminal::shell::executable_exists("../sh"));
    }

    #[test]
    fn round9_setup_shell_rejects_windows_cmd_shim_resolution() {
        use crate::terminal::setup::{SetupShellKind, resolve_setup_shell_with};
        let resolved = resolve_setup_shell_with(
            SetupShellKind::PowerShell,
            Some("pwsh"),
            None,
            |candidate| match candidate {
                "pwsh" => Some(r"C:\shims\pwsh.cmd".to_string()),
                "powershell.exe" => Some(r"C:\Windows\System32\powershell.exe".to_string()),
                _ => None,
            },
        );
        assert_eq!(
            resolved.ok().as_deref(),
            Some(r"C:\Windows\System32\powershell.exe")
        );
    }

    /// Verifies `begin_close_matching` returns already-closing sessions matching the predicate
    /// so `close_for_execution_root` blocks until in-flight PTY reclamation completes.
    #[tokio::test]
    async fn close_for_execution_root_awaits_already_closing_session_reclamation() {
        use std::sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        };

        use super::super::{
            model::CreateTerminalInput,
            pty_session::{SessionHandle, SessionSpawnSpec},
            registry::SessionRegistry,
        };

        // 1. Deterministic registry-level barrier check: already-closing matching sessions are
        //    returned by `begin_close_matching` and block on `wait_reclaimed()` until `close()` finishes.
        let ws_id = Uuid::new_v4();
        let root_key = "test-exec-root".to_string();
        let tid_closing = Uuid::new_v4();
        let tid_other = Uuid::new_v4();
        let handle_closing = SessionHandle::new(SessionSpawnSpec {
            terminal_id: tid_closing,
            workspace_id: ws_id,
            worktree_path: None,
            execution_root_key: root_key.clone(),
            cwd: "/tmp".into(),
            relative_cwd: None,
            shell: "sh".into(),
            explicit_shell: None,
            label: "closing".into(),
            cols: 80,
            rows: 24,
            policy: TerminalPolicy::default(),
        });
        let handle_other = SessionHandle::new(SessionSpawnSpec {
            terminal_id: tid_other,
            workspace_id: ws_id,
            worktree_path: None,
            execution_root_key: "other-root".into(),
            cwd: "/tmp".into(),
            relative_cwd: None,
            shell: "sh".into(),
            explicit_shell: None,
            label: "other".into(),
            cols: 80,
            rows: 24,
            policy: TerminalPolicy::default(),
        });
        let mut registry = SessionRegistry::default();
        registry
            .sessions
            .insert(tid_closing, Arc::clone(&handle_closing));
        registry
            .sessions
            .insert(tid_other, Arc::clone(&handle_other));
        let _ = registry.begin_close(tid_closing).expect("begin_close");

        let matched = registry.begin_close_matching(|session| {
            session.workspace_id() == ws_id && session.execution_root_key() == root_key
        });
        assert!(matched.newly_closed.is_empty());
        assert_eq!(matched.already_closing.len(), 1);
        assert!(Arc::ptr_eq(&matched.already_closing[0], &handle_closing));

        let reclaimed_finished = Arc::new(AtomicBool::new(false));
        let waited = tokio::spawn({
            let session = Arc::clone(&matched.already_closing[0]);
            let flag = Arc::clone(&reclaimed_finished);
            async move {
                session.wait_reclaimed().await;
                flag.store(true, Ordering::Release);
            }
        });
        tokio::task::yield_now().await;
        assert!(
            !reclaimed_finished.load(Ordering::Acquire),
            "wait_reclaimed must remain pending while closing session has not finished reclaiming"
        );
        handle_closing.close().await;
        tokio::time::timeout(Duration::from_secs(2), waited)
            .await
            .expect("wait_reclaimed must unblock once close completes")
            .expect("wait task must not panic");
        assert!(reclaimed_finished.load(Ordering::Acquire));

        // 2. End-to-end public-seam check via `TerminalManager`: concurrent `close()` moves a live
        //    PTY into `closing`; `close_for_execution_root` must wait until the OS process is gone.
        let dir = tempfile::tempdir().expect("tempdir");
        let live_ws_id = Uuid::new_v4();
        let roots = WorkspaceRoots::in_memory([(live_ws_id, dir.path().to_path_buf())]);
        let manager = TerminalManager::new(
            TerminalPolicy {
                stop_grace_timeout: Duration::from_millis(250),
                ..TerminalPolicy::default()
            },
            roots,
        );
        let created = manager
            .create(
                CreateTerminalInput {
                    workspace_id: live_ws_id,
                    worktree_path: None,
                    cwd: None,
                    shell: Some(test_shell()),
                    label: Some("in-flight-close".into()),
                    cols: Some(80),
                    rows: Some(24),
                },
                None,
            )
            .await
            .expect("live terminal must spawn");

        let close_task = tokio::spawn({
            let mgr = manager.clone();
            let id = created.terminal_id;
            async move { mgr.close(id).await }
        });
        let wait_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while !manager.list(Some(live_ws_id)).is_empty()
            && tokio::time::Instant::now() < wait_deadline
        {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(
            manager.list(Some(live_ws_id)).is_empty(),
            "session should be moved into closing before close_for_execution_root runs"
        );

        let _ = manager
            .close_for_execution_root(live_ws_id, &created.execution_root_key)
            .await;
        if let Some(pid) = created.pid {
            assert!(
                !pamu_platform::process::is_process_alive(pid),
                "PTY process {pid} must be reclaimed before close_for_execution_root returns"
            );
        }
        close_task
            .await
            .expect("close task join")
            .expect("close must succeed");
        manager.shutdown_all().await;
    }
}
