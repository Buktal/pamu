//! Unit tests for local Git service coordination, repository geometry cache, and metadata watcher.
#![expect(
    clippy::disallowed_methods,
    reason = "test fixtures and platform command wrappers invoke std::process::Command directly"
)]
#![expect(
    clippy::too_many_lines,
    reason = "test suites and Tauri IPC builder assemble long declarative fixtures or registrations"
)]

mod service {
    use std::{fs, path::Path, process::Command, sync::Arc, time::Duration};

    use pamu_provider_api::{
        PermissionMode, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderCommand,
        ProviderDescription, ProviderError, ProviderEvent, ProviderFuture, ProviderLaunchSpec,
        ProviderSession, ProviderStatus, ResolvedProviderLaunch, SessionContext, TurnStatus,
    };
    use tokio::sync::mpsc;
    use uuid::Uuid;

    use crate::{RuntimeBuilder, RuntimeServicesOptions, model::CreateThread};

    /// Minimal test provider signaling immediately when a turn starts and finishing cleanly.
    struct NotifyStartAdapter {
        started_tx: mpsc::UnboundedSender<Uuid>,
    }

    impl NotifyStartAdapter {
        /// Creates a fast test provider that notifies `started_rx` the instant a turn begins.
        fn new() -> (Arc<Self>, mpsc::UnboundedReceiver<Uuid>) {
            let (started_tx, started_rx) = mpsc::unbounded_channel();
            (Arc::new(Self { started_tx }), started_rx)
        }
    }

    impl ProviderAdapter for NotifyStartAdapter {
        /// Returns static metadata for the transient-lease fixture provider.
        fn description(&self) -> ProviderDescription {
            let mut capabilities = ProviderCapabilities::default();
            capabilities.text_streaming = true;
            capabilities.interrupt = true;
            ProviderDescription {
                id: "transient-lease-fixture",
                name: "Transient Lease Fixture",
                supports_server_url: false,
                capabilities,
            }
        }

        /// Reports the fixture provider as authenticated and available.
        fn probe(&self, _settings: ResolvedProviderLaunch) -> ProviderFuture<ProviderStatus> {
            Box::pin(async {
                ProviderStatus::available(
                    "1.0.0",
                    None,
                    ProviderAuthStatus::Authenticated {
                        label: Some("Fixture".into()),
                        account: None,
                    },
                )
            })
        }

        /// Spawns a fast mock session notifying `started_tx` immediately upon turn start.
        fn connect(
            &self,
            _context: SessionContext,
        ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
            let started_tx = self.started_tx.clone();
            Box::pin(async move {
                let (cmd_tx, mut cmd_rx) = mpsc::channel(16);
                let (evt_tx, evt_rx) = mpsc::channel(32);
                tokio::spawn(async move {
                    while let Some(command) = cmd_rx.recv().await {
                        match command {
                            ProviderCommand::Start { turn_id, .. } => {
                                let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                                let _ = started_tx.send(turn_id);
                                let _ = evt_tx
                                    .send(ProviderEvent::TurnFinished {
                                        turn_id,
                                        status: TurnStatus::Completed,
                                        error: None,
                                        failure: None,
                                    })
                                    .await;
                            }
                            ProviderCommand::Shutdown => break,
                            _ => {}
                        }
                    }
                });
                Ok(ProviderSession {
                    commands: cmd_tx,
                    events: evt_rx,
                })
            })
        }
    }

    /// Initializes a temporary Git repository for transient lease runtime tests.
    fn init_temp_repo(dir: &Path) {
        let status = Command::new("git")
            .current_dir(dir)
            .args(["init", "-b", "main"])
            .status()
            .expect("git must be installed");
        assert!(status.success());
    }

    /// Verifies local Git writes serialize per repository while remaining decoupled from Agent turns.
    #[tokio::test]
    async fn local_git_write_lock_does_not_queue_agent_turns() {
        let db_dir = tempfile::tempdir().unwrap();
        let repo_dir = tempfile::tempdir().unwrap();
        let app_dir = repo_dir.path().join("packages").join("app");
        let lib_dir = repo_dir.path().join("packages").join("lib");
        fs::create_dir_all(&app_dir).unwrap();
        fs::create_dir_all(&lib_dir).unwrap();
        init_temp_repo(repo_dir.path());

        let (adapter, mut started_rx) = NotifyStartAdapter::new();
        let services = RuntimeBuilder::new(
            db_dir.path().join("agent.sqlite3"),
            vec![adapter as Arc<dyn ProviderAdapter>],
        )
        .services_options(RuntimeServicesOptions::default())
        .build_services()
        .unwrap();

        let lib_ws = services
            .runtime
            .register_workspace(lib_dir.clone())
            .await
            .unwrap();
        let app_thread = services
            .runtime
            .create_thread(CreateThread {
                workspace: app_dir.clone(),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("transient-lease-fixture"),
                instance_id: None,
                permission_mode: Some(PermissionMode::AutoEdit),
                model_id: None,
                reasoning_effort: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap();

        // Holding a short per-repo Git write lock on `packages/lib` must NOT queue Agent turns.
        let (_ws_path, _removal_guard, _repo_guard) = tokio::time::timeout(
            Duration::from_secs(10),
            services
                .git
                .acquire_repo_write_lock(crate::workspace::ExecutionRoot::main(lib_ws.id)),
        )
        .await
        .unwrap()
        .unwrap();

        let turn1 = Uuid::new_v4();
        services
            .runtime
            .send(app_thread.id, turn1, "runs alongside git write".into())
            .await
            .unwrap();

        let started_id = tokio::time::timeout(Duration::from_secs(10), started_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(started_id, turn1);
        drop(_repo_guard);
    }

    /// Verifies `GitService::repo_write_locks` prunes dead weak mutex entries once operations finish.
    #[tokio::test]
    async fn repo_write_locks_prunes_released_entries() {
        let dir = tempfile::tempdir().unwrap();
        let repo_a = dir.path().join("repo-a");
        let repo_b = dir.path().join("repo-b");
        fs::create_dir_all(&repo_a).unwrap();
        fs::create_dir_all(&repo_b).unwrap();
        init_temp_repo(&repo_a);
        init_temp_repo(&repo_b);

        let git = super::super::GitService::new(
            super::super::GitBinaryPolicy::Auto,
            crate::workspace::WorkspaceRoots::in_memory([]),
        );

        let (_common_a, key_a) = git.resolve_git_lock_keys(&repo_a).await;
        let lock_table = super::super::locks::WeakKeyedLocks::default();
        let lock_a = lock_table.get_or_create(&key_a).await;
        let lock_a_same = lock_table.get_or_create(&key_a).await;
        assert!(Arc::ptr_eq(&lock_a, &lock_a_same));
        drop(lock_a_same);
        drop(lock_a);

        // Resolving a different repo prunes the dropped weak entry for `repo_a`.
        let (_common_b, key_b) = git.resolve_git_lock_keys(&repo_b).await;
        let _lock_b = lock_table.get_or_create(&key_b).await;
        let table = lock_table.entries.lock().await;
        assert!(
            !table.contains_key(&key_a),
            "released repo write lock entry must be pruned on subsequent lookups"
        );
        assert_eq!(table.len(), 1);
    }
}

mod repo_cache {
    use std::{
        fs,
        path::{Path, PathBuf},
        process::Command,
    };

    use super::super::cli::ResolvedRepository;
    use super::super::repo_cache::*;
    use crate::git::{
        cli::{GitBinaryPolicy, GitCli},
        types::GitUnavailableReason,
    };

    /// Initializes a temporary Git repository on branch `main`.
    fn init_repo(dir: &Path) {
        let status = Command::new("git")
            .current_dir(dir)
            .args(["init", "-b", "main"])
            .status()
            .expect("git must be installed");
        assert!(status.success());
    }

    /// Verifies `GitCli::resolve_repository` serves repeated lookups from cache without re-running
    /// `git rev-parse`, invalidates immediately when a nested `.git` appears or `.git` is removed,
    /// and never caches negative non-repository lookups.
    #[test]
    fn repo_resolution_cache_hits_and_invalidates_on_structural_changes() {
        let dir = tempfile::tempdir().unwrap();
        let repo_dir = dir.path().join("repo");
        let sub_dir = repo_dir.join("packages").join("app");
        fs::create_dir_all(&sub_dir).unwrap();

        let cli = GitCli::new(GitBinaryPolicy::Auto);

        // Non-repo directory must not be negatively cached.
        assert_eq!(
            cli.resolve_repository(&sub_dir).unwrap_err(),
            GitUnavailableReason::NotRepository
        );
        assert!(cli.repo_cache.lock().unwrap().entries.is_empty());

        // Initializing the enclosing repository immediately resolves and populates the cache.
        init_repo(&repo_dir);
        let first = cli.resolve_repository(&sub_dir).unwrap();
        assert_eq!(first.workspace_prefix.as_deref(), Some("packages/app"));
        let canonical_sub = dunce::canonicalize(&sub_dir).unwrap();
        {
            let mut cache = cli.repo_cache.lock().unwrap();
            let entry = cache
                .entries
                .get_mut(&canonical_sub)
                .expect("resolved repository should be cached");
            entry.repo_root_str = "cached-sentinel".into();
        }

        // Repeated lookups hit cache directly (returning the sentinel without spawning `git rev-parse`).
        let second = cli.resolve_repository(&sub_dir).unwrap();
        assert_eq!(second.repo_root, first.repo_root);
        assert_eq!(second.git_dir, first.git_dir);
        assert_eq!(second.repo_root_str, "cached-sentinel");

        // Initializing a nested repo inside `sub_dir` changes live `find_git_dir` -> invalidates cache.
        init_repo(&sub_dir);
        let nested = cli.resolve_repository(&sub_dir).unwrap();
        assert_eq!(nested.workspace_prefix, None);
        assert_eq!(nested.repo_root, canonical_sub);
        assert_ne!(nested.repo_root_str, "cached-sentinel");

        // Deleting both `.git` directories invalidates cache and returns NotRepository.
        fs::remove_dir_all(sub_dir.join(".git")).unwrap();
        fs::remove_dir_all(repo_dir.join(".git")).unwrap();
        assert_eq!(
            cli.resolve_repository(&sub_dir).unwrap_err(),
            GitUnavailableReason::NotRepository
        );
        assert!(cli.repo_cache.lock().unwrap().entries.is_empty());
    }

    /// Verifies `RepoResolutionCache` enforces `MAX_CACHED_REPOSITORIES` via LRU eviction.
    #[test]
    fn repo_resolution_cache_evicts_oldest_entries_beyond_bound() {
        let mut cache = RepoResolutionCache::default();
        let make_repo = |idx: usize| ResolvedRepository {
            workspace_path: PathBuf::from(format!("/ws/{idx}")),
            repo_root: PathBuf::from(format!("/ws/{idx}")),
            repo_root_str: format!("/ws/{idx}"),
            repo_lock_key: format!("/ws/{idx}"),
            workspace_prefix: None,
            git_dir: PathBuf::from(format!("/ws/{idx}/.git")),
            git_common_dir: PathBuf::from(format!("/ws/{idx}/.git")),
        };

        for idx in 0..MAX_CACHED_REPOSITORIES {
            let repo = make_repo(idx);
            cache.insert(repo.workspace_path.clone(), repo);
        }
        assert_eq!(cache.entries.len(), MAX_CACHED_REPOSITORIES);

        // Touch entry 0 so entry 1 becomes the least-recently-used eviction victim.
        assert!(cache.get(Path::new("/ws/0")).is_some());
        let overflow = make_repo(MAX_CACHED_REPOSITORIES);
        cache.insert(overflow.workspace_path.clone(), overflow);

        assert_eq!(cache.entries.len(), MAX_CACHED_REPOSITORIES);
        assert!(cache.get(Path::new("/ws/0")).is_some());
        assert!(cache.get(Path::new("/ws/1")).is_none());
        assert!(
            cache
                .get(Path::new(&format!("/ws/{MAX_CACHED_REPOSITORIES}")))
                .is_some()
        );
    }

    /// Verifies strict `repo_relative` resolution never shadows root files with subdirectory twins
    /// and resolves deleted root paths strictly from `repo_root`.
    #[test]
    fn strict_repo_relative_does_not_shadow_root_readme_and_resolves_deleted_root_file() {
        let dir = tempfile::tempdir().unwrap();
        let repo_root = dir.path().join("repo");
        let sub_ws = repo_root.join("packages").join("app");
        fs::create_dir_all(&sub_ws).unwrap();
        init_repo(&repo_root);
        fs::write(repo_root.join("README.md"), "root readme\n").unwrap();
        fs::write(sub_ws.join("README.md"), "sub readme\n").unwrap();

        let cli = GitCli::new(GitBinaryPolicy::Auto);
        let repo = cli.resolve_repository(&sub_ws).unwrap();
        assert_eq!(repo.workspace_prefix.as_deref(), Some("packages/app"));

        let validated = validate_and_dedup_repo_paths(&repo, &["README.md".into()]).unwrap();
        assert_eq!(validated, vec!["README.md"]);
        let resolved_existing = validate_and_resolve_repo_path(&repo, "README.md").unwrap();
        assert_eq!(
            resolved_existing, "README.md",
            "root README.md must not be shadowed by packages/app/README.md"
        );
        let resolved_sub = validate_and_resolve_repo_path(&repo, "packages/app/README.md").unwrap();
        assert_eq!(resolved_sub, "packages/app/README.md");
        let resolved_deleted = validate_and_resolve_repo_path(&repo, "GONE.md").unwrap();
        assert_eq!(resolved_deleted, "GONE.md");
        assert_eq!(
            to_workspace_relative_path("README.md", repo.workspace_prefix.as_deref()),
            None
        );
    }

    /// Verifies `unescape_git_c_quoted_path` decodes octal UTF-8 byte sequences, escapes, and tabs.
    #[test]
    fn unescapes_git_c_quoted_paths_including_octal_utf8() {
        use super::super::branch::unescape_git_c_quoted_path;
        assert_eq!(
            unescape_git_c_quoted_path(r#""\344\270\255\346\226\207.txt""#),
            "中文.txt"
        );
        assert_eq!(
            unescape_git_c_quoted_path(r#""a\\b\t\"c\".txt""#),
            "a\\b\t\"c\".txt"
        );
        assert_eq!(unescape_git_c_quoted_path("plain/path.rs"), "plain/path.rs");
    }

    /// Verifies `is_transient_lock_contention` matches only transient `.lock` creation races.
    #[test]
    fn transient_lock_contention_classifier_matches_only_lock_races() {
        use super::super::cli::is_transient_lock_contention;
        assert!(is_transient_lock_contention(
            "fatal: Unable to create '/repo/.git/index.lock': File exists."
        ));
        assert!(is_transient_lock_contention(
            "fatal: Unable to create '/repo/.git/HEAD.lock': Another git process seems to be running in this repository."
        ));
        assert!(!is_transient_lock_contention("error: permission denied"));
        assert!(!is_transient_lock_contention("fatal: file already exists"));
    }
}

mod watcher {
    use std::path::PathBuf;

    use notify_debouncer_full::notify::{
        Event, EventKind,
        event::{AccessKind, CreateKind, ModifyKind},
    };

    use super::super::watcher::*;

    /// Verifies the metadata event filter drops `worktrees/`, `objects/`, `logs/`, `*.lock`, and
    /// read-only access events while admitting `HEAD`, `index`, `refs/`, and linked worktree `git_dir` updates.
    #[test]
    fn filters_noisy_git_metadata_paths_and_allows_ref_updates() {
        let root = PathBuf::from("/repo/.git");
        let roots = vec![root.clone()];

        let make_modify = |path: PathBuf| Event {
            kind: EventKind::Modify(ModifyKind::Any),
            paths: vec![path],
            attrs: Default::default(),
        };

        let check = |rs: &[PathBuf], ev: &Event| should_trigger_watch_refresh(rs, None, ev);
        assert!(!check(&roots, &make_modify(root.join("index.lock"))));
        assert!(!check(&roots, &make_modify(root.join("HEAD.lock"))));
        assert!(!check(
            &roots,
            &make_modify(root.join("worktrees").join("wt-1").join("index"))
        ));
        assert!(!check(
            &roots,
            &make_modify(root.join("objects").join("ab").join("123456"))
        ));
        assert!(!check(&roots, &make_modify(root.join("logs").join("HEAD"))));
        assert!(!check(
            &roots,
            &Event {
                kind: EventKind::Access(AccessKind::Any),
                paths: vec![root.join("HEAD")],
                attrs: Default::default(),
            }
        ));

        assert!(check(&roots, &make_modify(root.join("HEAD"))));
        assert!(check(&roots, &make_modify(root.join("index"))));
        assert!(check(
            &roots,
            &Event {
                kind: EventKind::Create(CreateKind::File),
                paths: vec![root.join("refs").join("heads").join("feature")],
                attrs: Default::default(),
            }
        ));

        // Linked worktree puts its own `git_dir` before `git_common_dir`: own HEAD passes, sibling worktrees stay ignored.
        let linked_git_dir = root.join("worktrees").join("wt-own");
        let linked_roots = vec![linked_git_dir.clone(), root.clone()];
        assert!(check(
            &linked_roots,
            &make_modify(linked_git_dir.join("HEAD"))
        ));
        assert!(!check(
            &linked_roots,
            &make_modify(root.join("worktrees").join("wt-other").join("index"))
        ));
        assert_eq!(GIT_WATCH_MAX_WAIT, std::time::Duration::from_millis(2_000));
    }

    /// Verifies working-tree noise filtering drops build/cache/`.git` segments while preserving
    /// tracked repo `logs/` files, and still ignores `.git/logs/`.
    #[test]
    fn watcher_preserves_repo_logs_and_filters_working_tree_noise() {
        let wt_root = PathBuf::from("/repo");
        let git_root = wt_root.join(".git");
        let roots = vec![git_root.clone()];
        let make_modify = |path: PathBuf| Event {
            kind: EventKind::Modify(ModifyKind::Any),
            paths: vec![path],
            attrs: Default::default(),
        };

        assert!(should_trigger_watch_refresh(
            &roots,
            Some(&wt_root),
            &make_modify(wt_root.join("logs").join("app.log"))
        ));
        assert!(!should_trigger_watch_refresh(
            &roots,
            Some(&wt_root),
            &make_modify(git_root.join("logs").join("HEAD"))
        ));
        assert!(!should_trigger_watch_refresh(
            &roots,
            Some(&wt_root),
            &make_modify(wt_root.join("node_modules").join("pkg").join("index.js"))
        ));
        assert!(!should_trigger_watch_refresh(
            &roots,
            Some(&wt_root),
            &make_modify(wt_root.join("target").join("debug").join("pamu"))
        ));
        assert!(should_trigger_watch_refresh(
            &roots,
            Some(&wt_root),
            &make_modify(wt_root.join("src").join("main.rs"))
        ));
    }

    /// Verifies continuous writes inside `.git/` cannot starve `GitChangedEvent` beyond `GIT_WATCH_MAX_WAIT` (2s).
    #[tokio::test]
    async fn continuous_git_metadata_writes_publish_within_two_second_max_wait() {
        use std::{
            fs,
            process::Command,
            sync::{Arc, RwLock as StdRwLock},
            time::Duration,
        };
        use tokio::sync::broadcast;
        use uuid::Uuid;

        use crate::{
            git::cli::{GitBinaryPolicy, GitCli},
            workspace::ResolvedExecutionRoot,
        };

        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path();
        assert!(
            Command::new("git")
                .args(["init"])
                .current_dir(repo)
                .status()
                .unwrap()
                .success()
        );

        let (events_tx, mut events_rx) = broadcast::channel(16);
        let watcher = GitMetadataWatcher::new(events_tx, Arc::new(StdRwLock::new(None)));
        let cli = Arc::new(GitCli::new(GitBinaryPolicy::default()));
        let workspace_id = Uuid::new_v4();
        let canonical = dunce::canonicalize(repo).unwrap();
        watcher
            .watch(
                Some(ResolvedExecutionRoot {
                    workspace_id,
                    workspace_path: canonical.clone(),
                    worktree_path: None,
                    execution_root_key: canonical.to_string_lossy().into_owned(),
                    execution_path: canonical.clone(),
                }),
                cli,
            )
            .await
            .unwrap();

        let ref_marker = canonical
            .join(".git")
            .join("refs")
            .join("heads")
            .join("churn");
        let writer = tokio::spawn(async move {
            for idx in 0..200 {
                let _ = fs::write(&ref_marker, format!("{idx:040x}\n"));
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        });

        let received = tokio::time::timeout(Duration::from_millis(2_800), events_rx.recv()).await;
        writer.abort();
        let _ = writer.await;
        watcher.stop().await;

        let event = received
            .expect("continuous Git metadata writes must publish within the 2s max-wait ceiling")
            .unwrap();
        assert_eq!(event.workspace_id, workspace_id);
        assert!(event.revision >= 1);
    }
}

mod remote_status_tests {
    use std::{fs, path::Path, process::Command};

    use uuid::Uuid;

    use super::super::{
        cli::{GitBinaryPolicy, GitCli},
        status::{collect_status_for_resolved, parse_status_porcelain_v2},
    };

    /// Runs a git subcommand inside `dir` and asserts exit code 0.
    fn run_git(dir: &Path, args: &[&str]) {
        let output = Command::new("git")
            .current_dir(dir)
            .args(args)
            .output()
            .expect("git must be installed");
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
    }

    /// Verifies porcelain v2 header parser extracts `upstream_branch`, `ahead_count`, and `behind_count`.
    #[test]
    fn parses_porcelain_v2_upstream_and_ahead_behind_headers() {
        let sample = concat!(
            "# branch.oid 0123456789abcdef0123456789abcdef01234567\0",
            "# branch.head feat/delivery\0",
            "# branch.upstream origin/feat/delivery\0",
            "# branch.ab +3 -2\0",
            "? untracked.txt\0",
        );
        let parsed = parse_status_porcelain_v2(sample);
        assert_eq!(parsed.branch_name.as_deref(), Some("feat/delivery"));
        assert!(!parsed.detached_head);
        assert_eq!(
            parsed.upstream_branch.as_deref(),
            Some("origin/feat/delivery")
        );
        assert_eq!(parsed.ahead_count, 3);
        assert_eq!(parsed.behind_count, 2);
        assert_eq!(parsed.entries.len(), 1);
    }

    /// Verifies `GitStatusSummary` reports local remotes, `default_branch` via `refs/remotes/origin/HEAD`
    /// and fallback, tracked upstream ahead/behind counts, and pure-local `ahead_count` without upstream.
    #[test]
    fn collects_remote_status_upstream_default_branch_and_local_ahead_without_network() {
        let root = tempfile::tempdir().unwrap();
        let bare = root.path().join("origin.git");
        let work = root.path().join("work");
        fs::create_dir_all(&bare).unwrap();
        fs::create_dir_all(&work).unwrap();

        run_git(&bare, &["init", "--bare", "-b", "main"]);
        run_git(&work, &["init", "-b", "main"]);
        run_git(&work, &["config", "user.name", "Pamu Tester"]);
        run_git(&work, &["config", "user.email", "tester@pamu.local"]);

        fs::write(work.join("README.md"), "initial\n").unwrap();
        run_git(&work, &["add", "."]);
        run_git(&work, &["commit", "-m", "init"]);

        run_git(&work, &["remote", "add", "origin", bare.to_str().unwrap()]);
        run_git(&work, &["push", "-u", "origin", "main"]);
        run_git(
            &work,
            &[
                "symbolic-ref",
                "refs/remotes/origin/HEAD",
                "refs/remotes/origin/main",
            ],
        );

        // 1. Tracked branch with 2 local commits ahead of origin/main.
        fs::write(work.join("a.txt"), "one\n").unwrap();
        run_git(&work, &["add", "a.txt"]);
        run_git(&work, &["commit", "-m", "commit 1"]);
        fs::write(work.join("b.txt"), "two\n").unwrap();
        run_git(&work, &["add", "b.txt"]);
        run_git(&work, &["commit", "-m", "commit 2"]);

        let cli = GitCli::new(GitBinaryPolicy::Auto);
        let resolved = cli.resolve_repository(&work).unwrap();
        let snap = collect_status_for_resolved(&cli, Uuid::new_v4(), &resolved).unwrap();
        assert_eq!(snap.summary.current_branch.as_deref(), Some("main"));
        assert_eq!(snap.summary.upstream_branch.as_deref(), Some("origin/main"));
        assert_eq!(snap.summary.ahead_count, 2);
        assert_eq!(snap.summary.behind_count, 0);
        assert_eq!(snap.summary.default_branch.as_deref(), Some("main"));
        assert_eq!(snap.summary.remotes, vec!["origin"]);

        // 2. New unpushed feature branch without upstream calculates `ahead_count` against `pamu-merge-base`.
        run_git(&work, &["checkout", "-b", "feat/local-only"]);
        run_git(
            &work,
            &["config", "branch.feat/local-only.pamu-merge-base", "main"],
        );
        fs::write(work.join("c.txt"), "three\n").unwrap();
        run_git(&work, &["add", "c.txt"]);
        run_git(&work, &["commit", "-m", "feature commit"]);

        let feat_snap = collect_status_for_resolved(&cli, Uuid::new_v4(), &resolved).unwrap();
        assert_eq!(
            feat_snap.summary.current_branch.as_deref(),
            Some("feat/local-only")
        );
        assert_eq!(feat_snap.summary.upstream_branch, None);
        assert_eq!(feat_snap.summary.ahead_count, 1);
        assert_eq!(feat_snap.summary.behind_count, 0);
        assert_eq!(feat_snap.summary.default_branch.as_deref(), Some("main"));
    }
}

mod remote_push_tests {
    use std::{
        fs,
        path::Path,
        process::Command,
        sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        },
        time::Duration,
    };

    use uuid::Uuid;

    use crate::{
        CommandFailureCode, GitError, RuntimeError, RuntimeServices, RuntimeServicesOptions,
        git::{
            GitPushBounds, classify_git_push_failure,
            remote_delivery::runner::format_redacted_output_excerpt,
        },
        git_delivery::{
            GIT_PUSH_PREVIEW_MAX_COMMITS, GitDeliveryKind, GitPushBranchRequest,
            GitPushFailureKind, GitPushPreviewRequest,
        },
    };

    /// Runs a host `git` command in `dir` and panics with stderr on failure.
    fn run_git(dir: &Path, args: &[&str]) -> String {
        let output = Command::new("git")
            .current_dir(dir)
            .args(args)
            .output()
            .expect("spawn git");
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    /// Initializes a temporary bare remote + working repository from a cross-process shared template.
    fn setup_repo_with_bare_remote() -> (tempfile::TempDir, std::path::PathBuf, std::path::PathBuf)
    {
        const BARE_URL_PLACEHOLDER: &str = "__PAMU_GIT_TEST_BARE_URL__";
        let root = tempfile::tempdir().unwrap();
        let bare = root.path().join("origin.git");
        let work = root.path().join("work");
        crate::tests::git_template::with_shared_git_template(
            "unit-git-bare-v1",
            |staging| {
                let tpl_bare = staging.join("origin.git");
                let tpl_work = staging.join("work");
                fs::create_dir_all(&tpl_bare).unwrap();
                fs::create_dir_all(&tpl_work).unwrap();
                run_git(&tpl_bare, &["init", "--bare", "-b", "main"]);
                run_git(&tpl_work, &["init", "-b", "main"]);
                run_git(&tpl_work, &["config", "user.name", "Pamu Tester"]);
                run_git(&tpl_work, &["config", "user.email", "tester@pamu.local"]);
                fs::write(tpl_work.join("README.md"), "init\n").unwrap();
                run_git(&tpl_work, &["add", "."]);
                run_git(&tpl_work, &["commit", "-m", "initial commit"]);
                let bare_url = tpl_bare.to_string_lossy().replace('\\', "/");
                run_git(&tpl_work, &["remote", "add", "origin", &bare_url]);
                run_git(&tpl_work, &["push", "-u", "origin", "main"]);
                run_git(
                    &tpl_work,
                    &[
                        "symbolic-ref",
                        "refs/remotes/origin/HEAD",
                        "refs/remotes/origin/main",
                    ],
                );
                let cfg_path = tpl_work.join(".git").join("config");
                let cfg = fs::read_to_string(&cfg_path).unwrap();
                fs::write(&cfg_path, cfg.replace(&bare_url, BARE_URL_PLACEHOLDER)).unwrap();
                let _ = fs::remove_dir_all(tpl_bare.join("hooks"));
                let _ = fs::remove_dir_all(tpl_work.join(".git").join("hooks"));
            },
            |tpl_dir| {
                crate::tests::git_template::copy_dir_recursive(&tpl_dir.join("origin.git"), &bare);
                crate::tests::git_template::copy_dir_recursive(&tpl_dir.join("work"), &work);
            },
        );
        let new_bare_url = bare.to_string_lossy().replace('\\', "/");
        let cfg_path = work.join(".git").join("config");
        let cfg = fs::read_to_string(&cfg_path).unwrap();
        fs::write(&cfg_path, cfg.replace(BARE_URL_PLACEHOLDER, &new_bare_url)).unwrap();
        (root, bare, work)
    }

    /// Opens `RuntimeServices` in `dir` and registers `work` as a workspace, returning `(services, workspace_id)`.
    async fn open_services_with_workspace(dir: &Path, work: &Path) -> (RuntimeServices, Uuid) {
        let services = crate::RuntimeBuilder::new(dir.join("agent.sqlite3"), [])
            .services_options(RuntimeServicesOptions::default())
            .build_services()
            .unwrap();
        let ws = services
            .runtime
            .register_workspace(work.to_path_buf())
            .await
            .unwrap();
        (services, ws.id)
    }

    /// Verifies remote push resolution precedence (`pushRemote` -> `pushDefault` -> `branch.<n>.remote` -> `origin` -> first),
    /// `remote_override`, alias guard preventing pushes to `origin/main`, and embedded URL credential redaction.
    #[tokio::test]
    async fn preview_honors_remote_precedence_alias_guard_and_redacts_credentials() {
        let (root, _bare, work) = setup_repo_with_bare_remote();
        run_git(
            &work,
            &[
                "remote",
                "add",
                "fork",
                "https://alice:top_secret_pat@github.com/alice/pamu.git",
            ],
        );
        run_git(
            &work,
            &[
                "remote",
                "add",
                "backup",
                "https://ghp_backup_token@github.com/backup/pamu.git",
            ],
        );
        // Create a feature branch tracking `origin/main` (alias upstream trap).
        run_git(
            &work,
            &["checkout", "-b", "feat/safe-push", "--track", "origin/main"],
        );
        fs::write(work.join("feature.txt"), "hello\n").unwrap();
        run_git(&work, &["add", "feature.txt"]);
        run_git(&work, &["commit", "-m", "add feature"]);

        let (services, ws_id) = open_services_with_workspace(root.path(), &work).await;

        // 1. Default precedence picks `origin` (`branch.<n>.remote`), guards against `origin/main` alias.
        let p_origin = services
            .git
            .preview_git_push(GitPushPreviewRequest {
                workspace_id: ws_id,
                worktree_path: None,
                remote_override: None,
            })
            .await
            .unwrap();
        assert!(p_origin.available);
        assert_eq!(p_origin.remote_name.as_deref(), Some("origin"));
        assert_eq!(p_origin.local_branch.as_deref(), Some("feat/safe-push"));
        assert_eq!(p_origin.target_branch.as_deref(), Some("feat/safe-push"));
        assert!(p_origin.set_upstream);
        assert!(!p_origin.is_default_branch);
        assert_eq!(p_origin.ahead_count, 1);

        // 2. `remote.pushDefault` overrides `branch.<n>.remote` and redacts embedded credentials.
        run_git(&work, &["config", "remote.pushDefault", "backup"]);
        let p_default = services
            .git
            .preview_git_push(GitPushPreviewRequest {
                workspace_id: ws_id,
                worktree_path: None,
                remote_override: None,
            })
            .await
            .unwrap();
        assert_eq!(p_default.remote_name.as_deref(), Some("backup"));
        let backup_url = p_default.remote_url.as_deref().unwrap();
        assert!(!backup_url.contains("ghp_backup_token"));
        assert_eq!(backup_url, "https://[REDACTED]@github.com/backup/pamu.git");

        // 3. `branch.<n>.pushRemote` beats `remote.pushDefault`.
        run_git(
            &work,
            &["config", "branch.feat/safe-push.pushRemote", "fork"],
        );
        let p_push_remote = services
            .git
            .preview_git_push(GitPushPreviewRequest {
                workspace_id: ws_id,
                worktree_path: None,
                remote_override: None,
            })
            .await
            .unwrap();
        assert_eq!(p_push_remote.remote_name.as_deref(), Some("fork"));
        let fork_url = p_push_remote.remote_url.as_deref().unwrap();
        assert!(!fork_url.contains("top_secret_pat"));
        assert_eq!(fork_url, "https://[REDACTED]@github.com/alice/pamu.git");

        // 4. Explicit `remote_override` beats configured precedence.
        let p_override = services
            .git
            .preview_git_push(GitPushPreviewRequest {
                workspace_id: ws_id,
                worktree_path: None,
                remote_override: Some("origin".into()),
            })
            .await
            .unwrap();
        assert_eq!(p_override.remote_name.as_deref(), Some("origin"));
    }

    /// Appends `count` empty commits onto `branch` via a single `git fast-import` invocation.
    fn fast_import_empty_commits(repo: &Path, branch: &str, count: usize) {
        use std::io::Write;
        let base_oid = run_git(repo, &["rev-parse", "HEAD"]);
        let mut script = String::new();
        for i in 1..=count {
            let msg = format!("commit #{i}\n");
            let ts = 1_700_000_000 + i;
            script.push_str(&format!(
                "commit refs/heads/{branch}\n\
                 mark :{i}\n\
                 author Pamu Tester <tester@pamu.local> {ts} +0000\n\
                 committer Pamu Tester <tester@pamu.local> {ts} +0000\n\
                 data {}\n{msg}",
                msg.len(),
            ));
            if i == 1 {
                script.push_str(&format!("from {base_oid}\n"));
            }
        }
        script.push_str("done\n");
        let mut child = std::process::Command::new("git")
            .current_dir(repo)
            .args(["fast-import", "--quiet", "--done"])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .expect("spawn git fast-import");
        child
            .stdin
            .take()
            .unwrap()
            .write_all(script.as_bytes())
            .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "git fast-import failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    /// Verifies 50 vs 51 pending commits boundary in `preview_git_push`.
    #[tokio::test]
    async fn preview_truncates_pending_commits_at_50_boundary() {
        let (root, _bare, work) = setup_repo_with_bare_remote();
        run_git(&work, &["checkout", "-b", "feat/many-commits"]);

        fast_import_empty_commits(&work, "feat/many-commits", GIT_PUSH_PREVIEW_MAX_COMMITS);

        let (services, ws_id) = open_services_with_workspace(root.path(), &work).await;

        // Exactly 50 commits: at ceiling, NOT truncated.
        let at_cap = services
            .git
            .preview_git_push(GitPushPreviewRequest {
                workspace_id: ws_id,
                worktree_path: None,
                remote_override: None,
            })
            .await
            .unwrap();
        assert_eq!(at_cap.ahead_count, GIT_PUSH_PREVIEW_MAX_COMMITS as u32);
        assert_eq!(at_cap.commits.len(), GIT_PUSH_PREVIEW_MAX_COMMITS);
        assert!(!at_cap.commits_truncated);

        // 51 commits: over ceiling, truncated to 50 with accurate `ahead_count = 51`.
        run_git(&work, &["commit", "--allow-empty", "-m", "commit #51"]);
        let over_cap = services
            .git
            .preview_git_push(GitPushPreviewRequest {
                workspace_id: ws_id,
                worktree_path: None,
                remote_override: None,
            })
            .await
            .unwrap();
        assert_eq!(
            over_cap.ahead_count,
            (GIT_PUSH_PREVIEW_MAX_COMMITS + 1) as u32
        );
        assert_eq!(over_cap.commits.len(), GIT_PUSH_PREVIEW_MAX_COMMITS);
        assert!(over_cap.commits_truncated);
        assert_eq!(over_cap.commits[0].subject, "commit #51");
    }

    /// Verifies real bare-remote first publish (`--set-upstream`), default-branch confirmation gate,
    /// `non-fast-forward` rejection, and post-push invalidation callback.
    #[tokio::test]
    async fn push_real_bare_remote_enforces_default_branch_gate_and_classifies_non_fast_forward() {
        let (root, bare, work) = setup_repo_with_bare_remote();
        let (services, ws_id) = open_services_with_workspace(root.path(), &work).await;
        let invalidated = Arc::new(AtomicUsize::new(0));
        let invalidated_hook = Arc::clone(&invalidated);
        services.git.set_push_succeeded_hook(Arc::new(move |_| {
            invalidated_hook.fetch_add(1, Ordering::SeqCst);
        }));

        // 1. Default branch push without confirmation MUST be rejected.
        fs::write(work.join("main.txt"), "direct\n").unwrap();
        run_git(&work, &["add", "main.txt"]);
        run_git(&work, &["commit", "-m", "main change"]);

        let denied = services
            .git
            .push_git_branch(GitPushBranchRequest {
                workspace_id: ws_id,
                worktree_path: None,
                operation_id: None,
                expected_branch: "main".into(),
                remote_name: None,
                set_upstream: false,
                confirm_default_branch: false,
            })
            .await
            .expect_err("default branch push must require confirmation");
        assert!(matches!(
            denied,
            RuntimeError::Git(GitError::PushDefaultBranchConfirmationRequired)
        ));
        assert_eq!(
            denied.code(),
            CommandFailureCode::GitPushDefaultBranchConfirmationRequired
        );

        // 2. First publish of a feature branch with `--set-upstream` succeeds and updates bare remote.
        run_git(&work, &["checkout", "-b", "feat/delivery"]);
        let published = services
            .git
            .push_git_branch(GitPushBranchRequest {
                workspace_id: ws_id,
                worktree_path: None,
                operation_id: Some("op-publish-1".into()),
                expected_branch: "feat/delivery".into(),
                remote_name: None,
                set_upstream: true,
                confirm_default_branch: false,
            })
            .await
            .unwrap();
        assert!(published.ok);
        assert_eq!(published.operation_id, "op-publish-1");
        assert_eq!(
            published.upstream_branch.as_deref(),
            Some("origin/feat/delivery")
        );
        assert_eq!(published.summary.ahead_count, 0);
        assert_eq!(invalidated.load(Ordering::SeqCst), 1);

        // 3. Advance the bare remote from a second clone so `work` becomes non-fast-forward.
        let other = root.path().join("other");
        run_git(
            root.path(),
            &[
                "clone",
                "-b",
                "feat/delivery",
                bare.to_str().unwrap(),
                other.to_str().unwrap(),
            ],
        );
        run_git(&other, &["config", "user.name", "Other Dev"]);
        run_git(&other, &["config", "user.email", "other@pamu.local"]);
        fs::write(other.join("remote_ahead.txt"), "remote\n").unwrap();
        run_git(&other, &["add", "remote_ahead.txt"]);
        run_git(&other, &["commit", "-m", "remote ahead commit"]);
        run_git(&other, &["push", "origin", "feat/delivery"]);

        fs::write(work.join("local_diverged.txt"), "local\n").unwrap();
        run_git(&work, &["add", "local_diverged.txt"]);
        run_git(&work, &["commit", "-m", "local diverged commit"]);

        let rejected = services
            .git
            .push_git_branch(GitPushBranchRequest {
                workspace_id: ws_id,
                worktree_path: None,
                operation_id: None,
                expected_branch: "feat/delivery".into(),
                remote_name: None,
                set_upstream: false,
                confirm_default_branch: false,
            })
            .await
            .unwrap();
        assert!(!rejected.ok);
        assert_eq!(
            rejected.failure_kind,
            Some(GitPushFailureKind::NonFastForward)
        );
        assert_eq!(invalidated.load(Ordering::SeqCst), 1);
    }

    /// Verifies `classify_git_push_failure` and `format_redacted_output_excerpt` across all failure
    /// categories without leaking embedded URL tokens or passwords.
    #[test]
    fn classifies_push_stderr_without_credential_leakage() {
        let auth_stderr = "remote: Invalid username or token.\nfatal: Authentication failed for 'https://x-access-token:ghp_SuperSecret999@github.com/Buktal/pamu.git/'";
        assert_eq!(
            classify_git_push_failure(auth_stderr).0,
            GitPushFailureKind::AuthFailed
        );
        let excerpt = format_redacted_output_excerpt("", auth_stderr).unwrap();
        assert!(!excerpt.contains("ghp_SuperSecret999"));
        assert!(excerpt.contains("https://[REDACTED]@github.com/Buktal/pamu.git/"));

        assert_eq!(
            classify_git_push_failure(
                "Host key verification failed.\nfatal: Could not read from remote repository."
            )
            .0,
            GitPushFailureKind::HostKeyUnverified
        );
        assert_eq!(
            classify_git_push_failure(
                "remote: Permission to Buktal/pamu.git denied to bob.\nfatal: unable to access 'https://github.com/Buktal/pamu.git/': The requested URL returned error: 403"
            )
            .0,
            GitPushFailureKind::PermissionDenied
        );
        assert_eq!(
            classify_git_push_failure(
                " ! [rejected]        main -> main (non-fast-forward)\nerror: failed to push some refs to 'origin'"
            )
            .0,
            GitPushFailureKind::NonFastForward
        );
        assert_eq!(
            classify_git_push_failure(
                " ! [remote rejected] main -> main (protected branch hook declined)\nerror: failed to push some refs to 'origin'"
            )
            .0,
            GitPushFailureKind::RemoteRejected
        );
        assert_eq!(
            classify_git_push_failure(
                "fatal: unable to access 'https://github.com/Buktal/pamu.git/': Could not resolve host: github.com"
            )
            .0,
            GitPushFailureKind::RemoteUnreachable
        );
        assert_eq!(
            classify_git_push_failure(
                "lint failed in pre-push check\nerror: failed to push some refs to 'origin'"
            )
            .0,
            GitPushFailureKind::HookFailed
        );
    }

    /// Verifies a slow `pre-push` hook registers in `RuntimeExitSummary.active_git_deliveries`,
    /// can be cancelled via `cancel_git_push` (reclaiming its process tree), and also honors output bounds.
    #[tokio::test]
    async fn cancels_slow_pre_push_hook_tracks_exit_barrier_and_truncates_output_cap() {
        let (root, _bare, work) = setup_repo_with_bare_remote();
        run_git(&work, &["checkout", "-b", "feat/slow-hook"]);
        run_git(&work, &["commit", "--allow-empty", "-m", "trigger hook"]);

        // Install a slow `pre-push` hook that records readiness and sleeps 20s unless killed.
        let hooks_dir = work.join(".git").join("hooks");
        fs::create_dir_all(&hooks_dir).unwrap();
        let hook_marker = work.join(".git").join("hook-started");
        let hook_path = hooks_dir.join("pre-push");
        fs::write(
            &hook_path,
            "#!/bin/sh\necho ready > .git/hook-started\necho hook-running >&2\nsleep 20\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&hook_path, fs::Permissions::from_mode(0o755)).unwrap();
        }

        let (services, ws_id) = open_services_with_workspace(root.path(), &work).await;
        let git_for_push = services.git.clone();
        let op_id = "op-slow-hook-cancel".to_string();
        let push_handle = tokio::spawn(async move {
            git_for_push
                .push_git_branch(GitPushBranchRequest {
                    workspace_id: ws_id,
                    worktree_path: None,
                    operation_id: Some(op_id),
                    expected_branch: "feat/slow-hook".into(),
                    remote_name: None,
                    set_upstream: true,
                    confirm_default_branch: false,
                })
                .await
        });

        // Wait until `RuntimeExitSummary.active_git_deliveries` exposes the in-flight push
        // and the `pre-push` hook has actually started executing before cancelling.
        let mut saw_delivery = false;
        for _ in 0..120 {
            let summary = services.runtime.exit_summary().await;
            if let Some(active) = summary.active_git_deliveries.first() {
                assert_eq!(active.operation_id, "op-slow-hook-cancel");
                assert_eq!(active.kind, GitDeliveryKind::Push);
                assert_eq!(active.branch_name.as_deref(), Some("feat/slow-hook"));
                assert!(summary.has_pending_work());
                if hook_marker.exists() {
                    saw_delivery = true;
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(
            saw_delivery,
            "expected active push in exit_summary() and running pre-push hook"
        );

        assert!(services.git.cancel_git_push("op-slow-hook-cancel"));

        let cancelled = tokio::time::timeout(Duration::from_secs(5), push_handle)
            .await
            .expect("cancelled push must terminate promptly")
            .unwrap()
            .unwrap();
        assert!(!cancelled.ok);
        assert_eq!(cancelled.failure_kind, Some(GitPushFailureKind::Cancelled));
        assert!(
            services
                .runtime
                .exit_summary()
                .await
                .active_git_deliveries
                .is_empty()
        );

        // Replace hook with a noisy failing hook exceeding a tight 64-byte output cap to verify truncation.
        fs::write(
            &hook_path,
            "#!/bin/sh\necho 01234567890123456789012345678901234567890123456789012345678901234567890123456789 >&2\nexit 1\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&hook_path, fs::Permissions::from_mode(0o755)).unwrap();
        }
        services.git.set_push_bounds(GitPushBounds {
            timeout: Duration::from_secs(15),
            max_output_bytes: 64,
        });
        let noisy = services
            .git
            .push_git_branch(GitPushBranchRequest {
                workspace_id: ws_id,
                worktree_path: None,
                operation_id: None,
                expected_branch: "feat/slow-hook".into(),
                remote_name: None,
                set_upstream: true,
                confirm_default_branch: false,
            })
            .await
            .unwrap();
        assert!(!noisy.ok);
        assert!(noisy.output_truncated);

        // Reinstall slow hook and verify `AgentRuntime::shutdown()` cancels in-flight pushes and drains cleanly.
        fs::write(&hook_path, "#!/bin/sh\nsleep 20\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&hook_path, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let git_for_shutdown = services.git.clone();
        let shutdown_push = tokio::spawn(async move {
            git_for_shutdown
                .push_git_branch(GitPushBranchRequest {
                    workspace_id: ws_id,
                    worktree_path: None,
                    operation_id: Some("op-shutdown-cancel".into()),
                    expected_branch: "feat/slow-hook".into(),
                    remote_name: None,
                    set_upstream: true,
                    confirm_default_branch: false,
                })
                .await
        });

        let mut saw_second = false;
        for _ in 0..80 {
            if !services
                .runtime
                .exit_summary()
                .await
                .active_git_deliveries
                .is_empty()
            {
                saw_second = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(saw_second, "expected second slow push in exit_summary()");

        let outcome = services.runtime.shutdown().await;
        assert!(outcome.graceful);
        let after_shutdown = tokio::time::timeout(Duration::from_secs(5), shutdown_push)
            .await
            .expect("shutdown must cancel and reclaim in-flight push promptly")
            .unwrap()
            .unwrap();
        assert!(!after_shutdown.ok);
        assert_eq!(
            after_shutdown.failure_kind,
            Some(GitPushFailureKind::Cancelled)
        );
    }

    /// Regression (S4): Verifies post-push invalidation targets include both distinct fetch/push
    /// remote URLs (`remote.origin.pushurl`) and both `local_branch` and `target_branch` when a
    /// branch tracks a differently named remote branch via `branch.<name>.merge`.
    #[tokio::test]
    async fn push_reports_both_fetch_and_push_urls_and_local_and_target_branches_for_invalidation()
    {
        let (root, bare, work) = setup_repo_with_bare_remote();
        // Configure a slash-bearing remote (`mirror/team`) with distinct fetch URL and local bare
        // `pushurl` so `team/feat/x` resolves as an upstream alias of `mirror/team/feat/x`,
        // producing distinct `local_branch` ("team/feat/x") and `target_branch` ("feat/x").
        run_git(
            &work,
            &[
                "remote",
                "add",
                "mirror/team",
                "https://github.com/Buktal/pamu.git",
            ],
        );
        run_git(
            &work,
            &[
                "remote",
                "set-url",
                "--push",
                "mirror/team",
                &bare.to_string_lossy(),
            ],
        );

        run_git(&work, &["checkout", "-b", "team/feat/x"]);
        fs::write(work.join("s4.txt"), "s4\n").unwrap();
        run_git(&work, &["add", "s4.txt"]);
        run_git(&work, &["commit", "-m", "s4 change"]);
        run_git(
            &work,
            &["config", "branch.team/feat/x.remote", "mirror/team"],
        );
        run_git(
            &work,
            &["config", "branch.team/feat/x.merge", "refs/heads/feat/x"],
        );
        run_git(
            &work,
            &["update-ref", "refs/remotes/mirror/team/feat/x", "HEAD~1"],
        );

        let (services, ws_id) = open_services_with_workspace(root.path(), &work).await;
        let captured = Arc::new(std::sync::Mutex::new(None));
        let captured_hook = Arc::clone(&captured);
        services
            .git
            .set_push_succeeded_hook(Arc::new(move |targets| {
                *captured_hook.lock().unwrap() = Some(targets.clone());
            }));

        let pushed = services
            .git
            .push_git_branch(GitPushBranchRequest {
                workspace_id: ws_id,
                worktree_path: None,
                operation_id: Some("op-s4-invalidation".into()),
                expected_branch: "team/feat/x".into(),
                remote_name: None,
                set_upstream: false,
                confirm_default_branch: false,
            })
            .await
            .unwrap();
        assert!(pushed.ok, "push failed: {:?}", pushed.message);

        let targets = captured
            .lock()
            .unwrap()
            .clone()
            .expect("push succeeded hook must fire");
        assert!(
            targets
                .remote_urls
                .iter()
                .any(|u| u == "https://github.com/Buktal/pamu.git"),
            "expected fetch URL in invalidation targets: {:?}",
            targets.remote_urls
        );
        assert!(
            targets
                .remote_urls
                .iter()
                .any(|u| u == &bare.to_string_lossy()),
            "expected push URL in invalidation targets: {:?}",
            targets.remote_urls
        );
        assert!(
            targets.branches.iter().any(|b| b == "team/feat/x"),
            "expected local_branch in invalidation targets: {:?}",
            targets.branches
        );
        assert!(
            targets.branches.iter().any(|b| b == "feat/x"),
            "expected target_branch in invalidation targets: {:?}",
            targets.branches
        );
    }

    /// Verifies `discard_files` restores tracked working-tree edits and deletes untracked files,
    /// and verifies `stash_push` + `stash_pop` roundtrip cleanly on a real Git repository.
    #[tokio::test]
    async fn discard_files_and_stash_push_pop_roundtrip() {
        let (root, _bare, work) = setup_repo_with_bare_remote();
        let (services, ws_id) = open_services_with_workspace(root.path(), &work).await;
        let exec_root = crate::ExecutionRoot::new(ws_id, None);

        // Modify a tracked file and add an untracked file.
        let tracked = work.join("README.md");
        let original = fs::read_to_string(&tracked).unwrap();
        fs::write(&tracked, "modified content\n").unwrap();
        fs::write(work.join("scratch.tmp"), "untracked\n").unwrap();

        let after_discard = services
            .git
            .discard_files(
                exec_root.clone(),
                vec!["README.md".into(), "scratch.tmp".into()],
            )
            .await
            .unwrap();
        assert!(after_discard.unstaged.is_empty());
        assert_eq!(
            fs::read_to_string(&tracked).unwrap().trim(),
            original.trim()
        );
        assert!(!work.join("scratch.tmp").exists());

        // Now stash tracked + untracked changes and pop them back.
        fs::write(&tracked, "stashed edit\n").unwrap();
        fs::write(work.join("wip.txt"), "wip\n").unwrap();

        let after_stash = services
            .git
            .stash_push(exec_root.clone(), Some("quick wip".into()), true)
            .await
            .unwrap();
        assert!(after_stash.unstaged.is_empty());
        assert_eq!(
            fs::read_to_string(&tracked).unwrap().trim(),
            original.trim()
        );
        assert!(!work.join("wip.txt").exists());

        let after_pop = services.git.stash_pop(exec_root).await.unwrap();
        assert!(!after_pop.unstaged.is_empty());
        assert_eq!(fs::read_to_string(&tracked).unwrap().trim(), "stashed edit");
        assert_eq!(
            fs::read_to_string(work.join("wip.txt")).unwrap().trim(),
            "wip"
        );
    }

    /// Verifies `fetch_remote` updates behind counts and `pull_remote` fast-forwards new commits from origin.
    #[tokio::test]
    async fn fetch_and_pull_fast_forward_updates_from_bare_remote() {
        let (root, bare, work) = setup_repo_with_bare_remote();
        let peer = root.path().join("peer");
        run_git(
            root.path(),
            &["clone", bare.to_str().unwrap(), peer.to_str().unwrap()],
        );
        run_git(&peer, &["config", "user.name", "Peer"]);
        run_git(&peer, &["config", "user.email", "peer@example.com"]);
        fs::write(peer.join("upstream.txt"), "from peer\n").unwrap();
        run_git(&peer, &["add", "upstream.txt"]);
        run_git(&peer, &["commit", "-m", "peer upstream commit"]);
        run_git(&peer, &["push", "origin", "HEAD"]);

        let (services, ws_id) = open_services_with_workspace(root.path(), &work).await;
        let fetched = services
            .git
            .fetch_remote(crate::git::GitRemoteFetchRequest {
                workspace_id: ws_id,
                worktree_path: None,
                operation_id: None,
            })
            .await
            .unwrap();
        assert!(fetched.ok);
        assert_eq!(fetched.status, crate::git::GitRemoteSyncStatus::Ok);
        assert_eq!(fetched.summary.behind_count, 1);
        assert!(!work.join("upstream.txt").exists());

        let pulled = services
            .git
            .pull_remote(crate::git::GitRemotePullRequest {
                workspace_id: ws_id,
                worktree_path: None,
                operation_id: None,
                strategy: crate::git::GitPullStrategy::FfOnly,
            })
            .await
            .unwrap();
        assert!(pulled.ok);
        assert_eq!(pulled.status, crate::git::GitRemoteSyncStatus::Ok);
        assert_eq!(pulled.summary.behind_count, 0);
        assert_eq!(
            fs::read_to_string(work.join("upstream.txt"))
                .unwrap()
                .trim(),
            "from peer"
        );
    }

    /// Verifies `discard_files` treats bracketed filenames literally via `:(top,literal)` so
    /// discarding `file[a-z].txt` never deletes sibling `filea.txt`, and `map_git_command_error`
    /// redacts embedded credentials in remote URLs.
    #[tokio::test]
    async fn discard_files_uses_literal_pathspecs_and_redacts_remote_url_credentials() {
        let (root, _bare, work) = setup_repo_with_bare_remote();
        let (services, ws_id) = open_services_with_workspace(root.path(), &work).await;
        let exec_root = crate::ExecutionRoot::new(ws_id, None);

        fs::write(work.join("file[a-z].txt"), "literal\n").unwrap();
        fs::write(work.join("filea.txt"), "keep-me\n").unwrap();

        services
            .git
            .discard_files(exec_root, vec!["file[a-z].txt".into()])
            .await
            .unwrap();
        assert!(!work.join("file[a-z].txt").exists());
        assert!(
            work.join("filea.txt").is_file(),
            "literal pathspec must not glob-match sibling files"
        );

        let fake_out = crate::git::cli::GitOutput {
            exit_code: Some(128),
            stdout: Vec::new(),
            stderr: "fatal: repository 'https://alice:ghp_secret123@github.com/org/repo.git/' not found\n".into(),
            truncated: false,
            total_stdout_bytes: 0,
            timed_out: false,
            cancelled: false,
        };
        let err = crate::git::cli::map_git_command_error("git push", &fake_out);
        let msg = err.to_string();
        assert!(!msg.contains("ghp_secret123"), "secret leaked: {msg}");
        assert!(msg.contains("https://[REDACTED]@github.com/org/repo.git/"));
    }

    /// Verifies `:(top,literal)` pathspecs and single-stdin temp-index commit handling for bracketed paths
    /// (`app/[id]/page.tsx`) plus `HEAD:<old_path>` lookup on staged renames.
    #[tokio::test]
    async fn literal_pathspecs_temp_index_commit_and_staged_rename_old_content() {
        let (root, _bare, work) = setup_repo_with_bare_remote();
        fs::create_dir_all(work.join("old")).unwrap();
        fs::write(
            work.join("old/a.txt"),
            "line1\nline2\nline3\nbefore-rename\n",
        )
        .unwrap();
        run_git(&work, &["add", "old/a.txt"]);
        run_git(&work, &["commit", "-m", "add old/a.txt"]);

        let (services, ws_id) = open_services_with_workspace(root.path(), &work).await;
        let exec_root = crate::ExecutionRoot::new(ws_id, None);

        fs::create_dir_all(work.join("app/[id]")).unwrap();
        fs::create_dir_all(work.join("app/i")).unwrap();
        fs::write(work.join("app/[id]/page.tsx"), "export default 1;\n").unwrap();
        fs::write(work.join("app/i/page.tsx"), "sibling-untouched\n").unwrap();
        fs::write(work.join("unrelated.txt"), "keep-staged\n").unwrap();

        let unstaged = services
            .git
            .diff(
                exec_root.clone(),
                "app/[id]/page.tsx".into(),
                crate::git::GitDiffScope::Unstaged,
            )
            .await
            .unwrap();
        assert_eq!(unstaged.new_content.as_deref(), Some("export default 1;\n"));

        services
            .git
            .stage_files(
                exec_root.clone(),
                vec!["app/[id]/page.tsx".into(), "unrelated.txt".into()],
            )
            .await
            .unwrap();
        let staged = services
            .git
            .diff(
                exec_root.clone(),
                "app/[id]/page.tsx".into(),
                crate::git::GitDiffScope::Staged,
            )
            .await
            .unwrap();
        assert_eq!(staged.new_content.as_deref(), Some("export default 1;\n"));

        services
            .git
            .commit(crate::git::GitCommitRequest {
                workspace_id: ws_id,
                worktree_path: None,
                message: "commit bracketed path only".into(),
                include_unstaged: false,
                paths: Some(vec!["app/[id]/page.tsx".into()]),
            })
            .await
            .unwrap();
        let post_commit = services.git.status(exec_root.clone()).await.unwrap();
        assert!(
            post_commit
                .staged
                .iter()
                .any(|entry| entry.path == "unrelated.txt"),
            "temp-index commit must keep unrelated staged file staged"
        );
        assert!(
            post_commit
                .unstaged
                .iter()
                .any(|entry| entry.path == "app/i/page.tsx"),
            "literal pathspec must not glob-touch app/i/page.tsx"
        );

        // Clean unrelated/untracked noise and verify staged rename `old/a.txt -> new/[id].txt` loads `HEAD:old/a.txt`.
        run_git(&work, &["reset", "HEAD", "--", "unrelated.txt"]);
        fs::remove_file(work.join("unrelated.txt")).unwrap();
        fs::create_dir_all(work.join("new")).unwrap();
        run_git(&work, &["mv", "old/a.txt", "new/[id].txt"]);
        fs::write(
            work.join("new/[id].txt"),
            "line1\nline2\nline3\nafter-rename\n",
        )
        .unwrap();
        run_git(&work, &["add", "new/[id].txt"]);

        let rename_diff = services
            .git
            .diff(
                exec_root,
                "new/[id].txt".into(),
                crate::git::GitDiffScope::Staged,
            )
            .await
            .unwrap();
        assert_eq!(
            rename_diff.old_content.as_deref(),
            Some("line1\nline2\nline3\nbefore-rename\n"),
            "staged rename must load old_content from HEAD:<old_path>"
        );
        assert_eq!(
            rename_diff.new_content.as_deref(),
            Some("line1\nline2\nline3\nafter-rename\n")
        );
    }

    /// Verifies `watcher::should_trigger_watch_refresh` strips Windows `\\?\` verbatim prefixes properly,
    /// distinguishes nested non-noisy segments under `.git`, and rejects noisy `.git/logs` churn.
    #[test]
    fn watcher_filter_handles_verbatim_prefix_and_noisy_git_subdirs() {
        use notify_debouncer_full::notify::{self, Event, EventKind};
        use std::path::PathBuf;

        let watch_root = if cfg!(windows) {
            PathBuf::from(r"\\?\C:\work\repo\.git")
        } else {
            PathBuf::from("/work/repo/.git")
        };
        let roots = vec![watch_root];

        let nested_non_noisy = Event {
            kind: EventKind::Modify(notify::event::ModifyKind::Data(
                notify::event::DataChange::Any,
            )),
            paths: vec![if cfg!(windows) {
                PathBuf::from(r"C:\work\repo\.git\refs\objects\keep")
            } else {
                PathBuf::from("/work/repo/.git/refs/objects/keep")
            }],
            attrs: Default::default(),
        };
        assert!(
            crate::git::watcher::should_trigger_watch_refresh(&roots, None, &nested_non_noisy),
            "stripping \\\\?\\ root prefix must keep refs/objects/keep non-noisy"
        );

        let noisy_logs = Event {
            kind: EventKind::Modify(notify::event::ModifyKind::Data(
                notify::event::DataChange::Any,
            )),
            paths: vec![if cfg!(windows) {
                PathBuf::from(r"C:\work\repo\.git\logs\HEAD")
            } else {
                PathBuf::from("/work/repo/.git/logs/HEAD")
            }],
            attrs: Default::default(),
        };
        assert!(
            !crate::git::watcher::should_trigger_watch_refresh(&roots, None, &noisy_logs),
            "top-level .git/logs events must be filtered out"
        );
    }

    /// Verifies `list_branches` resolves branch orientation without scanning untracked files and
    /// `push_git_branch` emits strictly monotonically increasing non-zero `GitChangedEvent.revision` values.
    #[tokio::test]
    async fn list_branches_handles_detached_head_and_push_emits_monotonic_revision() {
        let (root, _bare, work) = setup_repo_with_bare_remote();
        run_git(&work, &["checkout", "-b", "feat/monotonic"]);
        fs::write(work.join("a.txt"), "v1\n").unwrap();
        run_git(&work, &["add", "a.txt"]);
        run_git(&work, &["commit", "-m", "v1"]);

        let (services, ws_id) = open_services_with_workspace(root.path(), &work).await;
        let exec_root = crate::workspace::ExecutionRoot::main(ws_id);

        // Push twice and confirm strictly increasing revisions > 0.
        let mut rx = services.git.subscribe_changed();
        let push_1 = services
            .git
            .push_git_branch(crate::git_delivery::GitPushBranchRequest {
                workspace_id: ws_id,
                worktree_path: None,
                operation_id: None,
                remote_name: Some("origin".into()),
                expected_branch: "feat/monotonic".into(),
                set_upstream: true,
                confirm_default_branch: false,
            })
            .await
            .unwrap();
        assert!(push_1.ok);
        let ev1 = rx.recv().await.unwrap();
        assert!(ev1.revision > 0, "first push revision must be > 0");

        fs::write(work.join("a.txt"), "v2\n").unwrap();
        run_git(&work, &["add", "a.txt"]);
        run_git(&work, &["commit", "-m", "v2"]);
        let push_2 = services
            .git
            .push_git_branch(crate::git_delivery::GitPushBranchRequest {
                workspace_id: ws_id,
                worktree_path: None,
                operation_id: None,
                remote_name: Some("origin".into()),
                expected_branch: "feat/monotonic".into(),
                set_upstream: false,
                confirm_default_branch: false,
            })
            .await
            .unwrap();
        assert!(push_2.ok);
        let ev2 = rx.recv().await.unwrap();
        assert!(
            ev2.revision > ev1.revision,
            "second push revision ({}) must strictly exceed first ({})",
            ev2.revision,
            ev1.revision
        );

        // Verify `list_branches` works cleanly with untracked files and in detached HEAD state.
        fs::write(work.join("untracked-noise.bin"), "ignored by list_branches").unwrap();
        let branches = services.git.list_branches(exec_root.clone()).await.unwrap();
        assert!(branches.available);
        assert!(!branches.detached_head);
        assert_eq!(branches.current_branch.as_deref(), Some("feat/monotonic"));
        assert!(
            branches
                .branches
                .iter()
                .any(|b| b.name == "feat/monotonic" && b.is_current)
        );

        run_git(&work, &["checkout", "--detach", "HEAD"]);
        let detached = services.git.list_branches(exec_root).await.unwrap();
        assert!(detached.available);
        assert!(detached.detached_head);
        assert!(detached.branches.iter().all(|b| !b.is_current));
    }

    /// Deterministically verifies that a stdout overflow occurring before `wait_managed_child`
    /// registers its waiter is retained via `notify_one()` and reclaims the sleeping child tree.
    #[tokio::test]
    async fn wait_managed_child_retains_early_stdout_overflow_permit_and_cancels_cleanly() {
        let Ok(node) = pamu_platform::process::resolve_executable(
            "node",
            None,
            pamu_platform::process::native_entry,
        ) else {
            return;
        };

        // 1. Overflow before `wait_managed_child` begins polling must still trigger kill_tree().
        let mut flood_cmd = pamu_platform::process::command(&node);
        flood_cmd
            .args([
                "-e",
                "process.stdout.write('x'.repeat(8192)); setTimeout(() => {}, 30000);",
            ])
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let mut child = pamu_platform::process::ManagedChild::spawn(flood_cmd).unwrap();
        let stdout_pipe = child.take_stdout().unwrap();
        let overflow_notify = std::sync::Arc::new(tokio::sync::Notify::new());
        let notify_task = std::sync::Arc::clone(&overflow_notify);
        let stdout_task = tokio::spawn(async move {
            crate::git::cli::read_bounded_stdout_async(stdout_pipe, 1024, None, notify_task).await
        });
        let (_, truncated, _) =
            tokio::time::timeout(std::time::Duration::from_secs(2), stdout_task)
                .await
                .expect("stdout reader must hit cap quickly")
                .expect("stdout task join")
                .expect("stdout read");
        assert!(truncated, "stdout reader must detect overflow");
        let outcome = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            crate::git::cli::wait_managed_child(&mut child, None, &overflow_notify, None),
        )
        .await
        .expect("early overflow permit must wake wait_managed_child immediately")
        .expect("wait_managed_child");
        assert!(matches!(
            outcome,
            crate::git::cli::ManagedWaitOutcome::Overflowed
        ));

        // 2. Cancelling a live sleeping subprocess via CancellationToken returns Cancelled promptly.
        let mut sleep_cmd = pamu_platform::process::command(&node);
        sleep_cmd
            .args(["-e", "setTimeout(() => {}, 30000);"])
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let mut sleep_child = pamu_platform::process::ManagedChild::spawn(sleep_cmd).unwrap();
        let no_overflow = tokio::sync::Notify::new();
        let cancel = tokio_util::sync::CancellationToken::new();
        let trigger = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            trigger.cancel();
        });
        let cancel_outcome = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            crate::git::cli::wait_managed_child(
                &mut sleep_child,
                None,
                &no_overflow,
                Some(&cancel),
            ),
        )
        .await
        .expect("cancellation must reclaim sleeping child immediately")
        .expect("wait_managed_child");
        assert!(matches!(
            cancel_outcome,
            crate::git::cli::ManagedWaitOutcome::Cancelled
        ));
    }

    /// Verifies `drain_push_streams_bounded` aborts a hung stdout reader within the timeout while
    /// preserving completed stderr diagnostics so failure classification stays accurate.
    #[tokio::test]
    async fn drain_push_streams_bounded_aborts_hung_streams_within_timeout() {
        use std::time::{Duration, Instant};
        use tokio_util::task::AbortOnDropHandle;

        let hung_stdout = AbortOnDropHandle::new(tokio::spawn(async {
            std::future::pending::<crate::git::remote_delivery::runner::BoundedStreamResult>().await
        }));
        let fast_stderr = AbortOnDropHandle::new(tokio::spawn(async {
            crate::git::remote_delivery::runner::BoundedStreamResult {
                text: "done".into(),
                truncated: false,
            }
        }));

        let started = Instant::now();
        let (out, err) = crate::git::remote_delivery::runner::drain_remote_streams_bounded(
            hung_stdout,
            fast_stderr,
            Duration::from_millis(80),
        )
        .await;
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "hung push pipe must abort within bounded drain timeout"
        );
        assert!(out.text.is_empty());
        assert_eq!(err.text, "done");
    }

    /// Verifies zero-diff all-ours merge completion succeeds, `prepared_commit_message` strips `#`
    /// comment lines, partial merge commits are rejected, and rebase/bisect block normal commits.
    #[tokio::test]
    async fn merge_zero_diff_completion_prepared_message_and_rejected_ops() {
        let (root, _bare, work) = setup_repo_with_bare_remote();
        run_git(&work, &["checkout", "-b", "side"]);
        fs::write(work.join("side.txt"), "side\n").unwrap();
        run_git(&work, &["add", "side.txt"]);
        run_git(&work, &["commit", "-m", "side commit"]);
        run_git(&work, &["checkout", "main"]);
        run_git(&work, &["merge", "-s", "ours", "--no-commit", "side"]);
        fs::write(
            work.join(".git").join("MERGE_MSG"),
            "Merge branch 'side'\n\n# Conflicts:\n#   README.md\n",
        )
        .unwrap();

        let (services, ws_id) = open_services_with_workspace(root.path(), &work).await;
        let exec_root = crate::ExecutionRoot::new(ws_id, None);
        let status = services.git.status(exec_root.clone()).await.unwrap();
        assert_eq!(
            status.summary.prepared_commit_message.as_deref(),
            Some("Merge branch 'side'")
        );

        let partial_err = services
            .git
            .commit(crate::git::GitCommitRequest {
                workspace_id: ws_id,
                worktree_path: None,
                message: "partial merge".into(),
                include_unstaged: false,
                paths: Some(vec!["README.md".into()]),
            })
            .await
            .expect_err("partial path commit during merge must fail");
        assert!(partial_err.to_string().contains("Partial commits"));

        let merged = services
            .git
            .commit(crate::git::GitCommitRequest {
                workspace_id: ws_id,
                worktree_path: None,
                message: "Merge branch 'side'".into(),
                include_unstaged: false,
                paths: None,
            })
            .await
            .expect("zero-diff merge completion commit must succeed");
        assert!(!merged.commit_oid.is_empty());
        assert_eq!(merged.summary.operation_in_progress, None);

        // Active rebase/bisect state rejects normal commit creation.
        fs::create_dir_all(work.join(".git").join("rebase-merge")).unwrap();
        let rebase_err = services
            .git
            .commit(crate::git::GitCommitRequest {
                workspace_id: ws_id,
                worktree_path: None,
                message: "blocked during rebase".into(),
                include_unstaged: false,
                paths: None,
            })
            .await
            .expect_err("commit during rebase must fail");
        assert!(rebase_err.to_string().contains("rebase/bisect"));
        fs::remove_dir_all(work.join(".git").join("rebase-merge")).unwrap();

        fs::write(work.join(".git").join("BISECT_LOG"), "git bisect start\n").unwrap();
        let bisect_err = services
            .git
            .commit(crate::git::GitCommitRequest {
                workspace_id: ws_id,
                worktree_path: None,
                message: "blocked during bisect".into(),
                include_unstaged: false,
                paths: None,
            })
            .await
            .expect_err("commit during bisect must fail");
        assert!(bisect_err.to_string().contains("rebase/bisect"));
        fs::remove_file(work.join(".git").join("BISECT_LOG")).unwrap();
    }

    /// Verifies two-phase `pull_remote` reports `Diverged` on non-fast-forward `FfOnly`, succeeds
    /// with `Merge`, reports `Conflict` on overlapping edits, and supports `cancel_git_remote_sync`.
    #[tokio::test]
    async fn two_phase_pull_reports_diverged_conflict_and_supports_cancel() {
        let (root, bare, work) = setup_repo_with_bare_remote();
        let peer = root.path().join("peer");
        run_git(
            root.path(),
            &["clone", bare.to_str().unwrap(), peer.to_str().unwrap()],
        );
        run_git(&peer, &["config", "user.name", "Peer"]);
        run_git(&peer, &["config", "user.email", "peer@example.com"]);
        fs::write(peer.join("peer.txt"), "peer\n").unwrap();
        run_git(&peer, &["add", "peer.txt"]);
        run_git(&peer, &["commit", "-m", "peer commit"]);
        run_git(&peer, &["push", "origin", "HEAD"]);

        fs::write(work.join("local.txt"), "local\n").unwrap();
        run_git(&work, &["add", "local.txt"]);
        run_git(&work, &["commit", "-m", "local commit"]);

        let (services, ws_id) = open_services_with_workspace(root.path(), &work).await;
        let diverged = services
            .git
            .pull_remote(crate::git::GitRemotePullRequest {
                workspace_id: ws_id,
                worktree_path: None,
                operation_id: None,
                strategy: crate::git::GitPullStrategy::FfOnly,
            })
            .await
            .unwrap();
        assert!(!diverged.ok);
        assert_eq!(diverged.status, crate::git::GitRemoteSyncStatus::Diverged);
        assert_eq!(
            diverged.failure_kind,
            Some(GitPushFailureKind::NonFastForward)
        );

        let merged = services
            .git
            .pull_remote(crate::git::GitRemotePullRequest {
                workspace_id: ws_id,
                worktree_path: None,
                operation_id: None,
                strategy: crate::git::GitPullStrategy::Merge,
            })
            .await
            .unwrap();
        assert!(merged.ok);
        assert_eq!(merged.status, crate::git::GitRemoteSyncStatus::Ok);
        assert!(work.join("peer.txt").exists());

        // Trigger a merge conflict on `shared.txt`.
        fs::write(peer.join("shared.txt"), "peer version\n").unwrap();
        run_git(&peer, &["add", "shared.txt"]);
        run_git(&peer, &["commit", "-m", "peer shared"]);
        run_git(&peer, &["push", "origin", "HEAD"]);
        fs::write(work.join("shared.txt"), "local version\n").unwrap();
        run_git(&work, &["add", "shared.txt"]);
        run_git(&work, &["commit", "-m", "local shared"]);

        let conflicted = services
            .git
            .pull_remote(crate::git::GitRemotePullRequest {
                workspace_id: ws_id,
                worktree_path: None,
                operation_id: None,
                strategy: crate::git::GitPullStrategy::Merge,
            })
            .await
            .unwrap();
        assert!(!conflicted.ok);
        assert_eq!(conflicted.status, crate::git::GitRemoteSyncStatus::Conflict);
        assert!(conflicted.summary.conflicted_count > 0);
        assert!(!services.git.cancel_git_remote_sync("missing-op"));

        let _guard = services.git.delivery_registry().register(
            crate::git_delivery::ActiveGitDeliveryEntry {
                operation_id: "active-sync".into(),
                kind: GitDeliveryKind::Fetch,
                workspace_id: ws_id,
                execution_root: work.to_string_lossy().into_owned(),
                branch_name: None,
                remote_name: None,
            },
        );
        assert!(services.git.cancel_git_remote_sync("active-sync"));
    }

    /// Verifies watcher ignores `.git/*.lock` metadata files while refreshing on working-tree lockfiles.
    #[test]
    fn watcher_refreshes_on_working_tree_lockfiles_and_ignores_git_metadata_locks() {
        use std::path::PathBuf;

        use notify_debouncer_full::notify::{Event, EventKind, event::ModifyKind};

        let dir = tempfile::tempdir().unwrap();
        let wt = dunce::canonicalize(dir.path()).unwrap();
        let git_dir = wt.join(".git");
        fs::create_dir_all(&git_dir).unwrap();
        let watch_roots = vec![git_dir.clone()];

        let make_modify = |path: PathBuf| Event {
            kind: EventKind::Modify(ModifyKind::Any),
            paths: vec![path],
            attrs: Default::default(),
        };
        assert!(!crate::git::watcher::should_trigger_watch_refresh(
            &watch_roots,
            Some(&wt),
            &make_modify(git_dir.join("index.lock")),
        ));
        for lock_name in ["Cargo.lock", "bun.lock", "yarn.lock"] {
            assert!(
                crate::git::watcher::should_trigger_watch_refresh(
                    &watch_roots,
                    Some(&wt),
                    &make_modify(wt.join(lock_name)),
                ),
                "working-tree {lock_name} must trigger git status refresh"
            );
        }
    }

    /// Verifies `Merge`, `CherryPick`, and `Revert` reject partial commits and allow zero-diff completion commits.
    #[tokio::test]
    async fn completion_commits_allow_zero_diff_and_block_partial_paths_for_merge_cherry_pick_revert()
     {
        let root = tempfile::tempdir().unwrap();
        let work = root.path().join("repo");
        fs::create_dir_all(&work).unwrap();
        run_git(&work, &["init", "-b", "main"]);
        run_git(&work, &["config", "user.name", "Tester"]);
        run_git(&work, &["config", "user.email", "tester@example.com"]);
        fs::write(work.join("base.txt"), "base\n").unwrap();
        run_git(&work, &["add", "base.txt"]);
        run_git(&work, &["commit", "-m", "base"]);

        // Create branch `side` with identical content to test zero-diff cherry-pick/revert completion.
        run_git(&work, &["checkout", "-b", "side"]);
        fs::write(work.join("side.txt"), "same\n").unwrap();
        run_git(&work, &["add", "side.txt"]);
        run_git(&work, &["commit", "-m", "side commit"]);
        let side_oid = String::from_utf8_lossy(
            &std::process::Command::new("git")
                .args(["rev-parse", "HEAD"])
                .current_dir(&work)
                .output()
                .unwrap()
                .stdout,
        )
        .trim()
        .to_string();

        run_git(&work, &["checkout", "-"]);
        fs::write(work.join("side.txt"), "same\n").unwrap();
        run_git(&work, &["add", "side.txt"]);
        run_git(&work, &["commit", "-m", "main identical side"]);

        let (services, ws_id) = open_services_with_workspace(root.path(), &work).await;
        let git_dir = work.join(".git");

        for (label, marker_file, marker_val) in [
            ("merge", "MERGE_HEAD", side_oid.as_str()),
            ("cherry-pick", "CHERRY_PICK_HEAD", side_oid.as_str()),
            ("revert", "REVERT_HEAD", side_oid.as_str()),
        ] {
            fs::write(git_dir.join(marker_file), format!("{marker_val}\n")).unwrap();
            let partial_err = services
                .git
                .commit(crate::git::GitCommitRequest {
                    workspace_id: ws_id,
                    worktree_path: None,
                    message: format!("partial {label}"),
                    include_unstaged: false,
                    paths: Some(vec!["base.txt".into()]),
                })
                .await
                .expect_err("partial commit during completion op must fail");
            assert!(
                partial_err.to_string().contains("Partial commits"),
                "unexpected error for {label}: {partial_err}"
            );

            let completed = services
                .git
                .commit(crate::git::GitCommitRequest {
                    workspace_id: ws_id,
                    worktree_path: None,
                    message: format!("complete {label}"),
                    include_unstaged: false,
                    paths: None,
                })
                .await
                .unwrap_or_else(|e| panic!("zero-diff {label} completion commit failed: {e}"));
            assert!(!completed.commit_oid.is_empty());
            let _ = fs::remove_file(git_dir.join(marker_file));
        }
    }

    /// Verifies `read_prepared_commit_message` enforces `MAX_PREPARED_COMMIT_MSG_BYTES` (at/over cap),
    /// falls back to `SQUASH_MSG`, and rejects symlinks.
    #[tokio::test]
    async fn prepared_commit_message_enforces_size_cap_squash_fallback_and_symlink_rejection() {
        let (root, _bare, work) = setup_repo_with_bare_remote();
        let (services, ws_id) = open_services_with_workspace(root.path(), &work).await;
        let git_dir = work.join(".git");
        let side_oid = run_git(&work, &["rev-parse", "HEAD"]);
        fs::write(git_dir.join("MERGE_HEAD"), format!("{side_oid}\n")).unwrap();

        let exec_root = crate::ExecutionRoot {
            workspace_id: ws_id,
            worktree_path: None,
        };
        let cap = 16 * 1024;
        fs::write(git_dir.join("MERGE_MSG"), "a".repeat(cap)).unwrap();
        let at_cap = services
            .git
            .status(exec_root.clone())
            .await
            .unwrap()
            .summary
            .prepared_commit_message;
        assert_eq!(at_cap.as_deref().map(str::len), Some(cap));

        fs::write(git_dir.join("MERGE_MSG"), "a".repeat(cap + 1)).unwrap();
        fs::write(git_dir.join("SQUASH_MSG"), "# comment\nSquash body\n").unwrap();
        let over_cap = services
            .git
            .status(exec_root.clone())
            .await
            .unwrap()
            .summary
            .prepared_commit_message;
        assert_eq!(over_cap.as_deref(), Some("Squash body"));

        let ext = root.path().join("ext-msg");
        fs::write(&ext, "leaked secret").unwrap();
        let _ = fs::remove_file(git_dir.join("MERGE_MSG"));
        let _ = fs::remove_file(git_dir.join("SQUASH_MSG"));
        #[cfg(unix)]
        std::os::unix::fs::symlink(&ext, git_dir.join("MERGE_MSG")).unwrap();
        #[cfg(windows)]
        let _ = std::os::windows::fs::symlink_file(&ext, git_dir.join("MERGE_MSG"));
        if fs::symlink_metadata(git_dir.join("MERGE_MSG")).is_ok() {
            let sym_msg = services
                .git
                .status(exec_root)
                .await
                .unwrap()
                .summary
                .prepared_commit_message;
            assert!(sym_msg.is_none());
        }
    }
}

mod metadata_batching_tests {
    use std::{
        fs,
        path::Path,
        process::Command,
        sync::{Arc, Mutex},
        time::Instant,
    };

    use uuid::Uuid;

    use super::super::{
        branch::{create_workspace_branch, switch_workspace_branch},
        cli::{GitBinaryPolicy, GitCli, InvocationObserver},
        commit::commit_workspace_changes,
        remote_status::{
            parse_for_each_ref_snapshot, read_default_branch, read_local_remotes,
            resolve_default_branch_from_refs, resolve_primary_remote_from_config,
        },
        status::{
            collect_status_for_resolved, normalize_git_config_key, parse_git_config_list_null,
        },
    };

    /// Runs a host `git` command in `dir` and panics on failure.
    fn run_git(dir: &Path, args: &[&str]) {
        let output = Command::new("git")
            .current_dir(dir)
            .args(args)
            .output()
            .expect("git must be installed");
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
    }

    /// Creates a `GitCli` wired to an invocation recorder returning captured argument vectors.
    fn observed_cli() -> (GitCli, Arc<Mutex<Vec<Vec<String>>>>) {
        let log: Arc<Mutex<Vec<Vec<String>>>> = Arc::new(Mutex::new(Vec::new()));
        let log_clone = Arc::clone(&log);
        let mut cli = GitCli::new(GitBinaryPolicy::Auto);
        cli.invocation_observer = Some(InvocationObserver(Arc::new(move |args| {
            log_clone
                .lock()
                .expect("lock poisoned")
                .push(args.iter().map(|s| (*s).to_string()).collect());
        })));
        (cli, log)
    }

    /// Verifies batched `git config --list --null` parsing honors last-value-wins precedence,
    /// valueless keys, multiline values, case-insensitive sections/keys with case-sensitive
    /// subsections (including dots), and remote discovery from `url`/`fetch`/`vcs`.
    #[test]
    fn batched_config_parser_handles_precedence_valueless_multiline_and_case() {
        assert_eq!(normalize_git_config_key("User.Name"), "user.name");
        assert_eq!(
            normalize_git_config_key("Branch.Release/v1.2.3.PushRemote"),
            "branch.Release/v1.2.3.pushremote"
        );
        assert_eq!(
            normalize_git_config_key("Remote.My.Origin.URL"),
            "remote.My.Origin.url"
        );

        let raw = concat!(
            "user.name\nFirst Author\0",
            "USER.NAME\nSecond Author\0",
            "user.email\nauthor@example.com\0",
            "core.bare\0",
            "user.override\nwas-set\0",
            "user.override\0",
            "commit.template\nline one\nline two\nline three\0",
            "branch.Feature/ABC.pushRemote\nUpstream\0",
            "branch.feature/abc.pushRemote\norigin\0",
            "branch.release/1.2.3.remote\nMy.Origin\0",
            "remote.origin.url\nhttps://example.com/origin.git\0",
            "remote.Upstream.fetch\n+refs/heads/*:refs/remotes/Upstream/*\0",
            "remote.LegacyVcs.vcs\nhg\0",
            "remote.My.Origin.URL\nhttps://example.com/my.git\0",
            "remote.origin.fetch\n+refs/heads/*:refs/remotes/origin/*\0",
        );

        let snap = parse_git_config_list_null(raw);
        // Last-value-wins precedence
        assert_eq!(
            snap.get_non_empty("user.name").as_deref(),
            Some("Second Author")
        );
        assert_eq!(
            snap.get_non_empty("USER.EMAIL").as_deref(),
            Some("author@example.com")
        );
        // Valueless keys (and value overridden by valueless key)
        assert_eq!(snap.get_non_empty("core.bare"), None);
        assert_eq!(snap.get_non_empty("user.override"), None);
        // Multiline value preserved under `--null`
        assert_eq!(
            snap.get_non_empty("commit.template").as_deref(),
            Some("line one\nline two\nline three")
        );
        // Case-sensitive subsections with case-insensitive section/variable
        assert_eq!(
            snap.get_non_empty("branch.Feature/ABC.pushRemote")
                .as_deref(),
            Some("Upstream")
        );
        assert_eq!(
            snap.get_non_empty("BRANCH.Feature/ABC.PUSHREMOTE")
                .as_deref(),
            Some("Upstream")
        );
        assert_eq!(
            snap.get_non_empty("branch.feature/abc.pushRemote")
                .as_deref(),
            Some("origin")
        );
        assert_eq!(
            snap.get_non_empty("branch.release/1.2.3.remote").as_deref(),
            Some("My.Origin")
        );
        // Remote discovery preserves encounter order and deduplicates across url/fetch/vcs
        let remotes = snap.configured_remotes();
        assert_eq!(
            remotes,
            vec!["origin", "Upstream", "LegacyVcs", "My.Origin"]
        );
        assert_eq!(
            resolve_primary_remote_from_config(&snap, Some("Feature/ABC"), &remotes).as_deref(),
            Some("Upstream")
        );
        assert_eq!(
            resolve_primary_remote_from_config(&snap, Some("release/1.2.3"), &remotes).as_deref(),
            Some("My.Origin")
        );
    }

    /// Verifies non-empty legacy `.git/remotes` and `.git/branches` directories trigger `git remote`
    /// fallback and match `read_local_remotes` output, while normal repos (including repos with an
    /// empty `.git/branches` template directory created by Git < 2.48) derive remotes from batched config.
    #[test]
    fn legacy_remotes_dir_falls_back_to_git_remote() {
        let root = tempfile::tempdir().unwrap();
        let work = root.path().join("work");
        fs::create_dir_all(&work).unwrap();
        run_git(&work, &["init", "-b", "main"]);
        run_git(
            &work,
            &["remote", "add", "origin", "https://example.com/origin.git"],
        );

        let (cli, log) = observed_cli();
        let resolved = cli.resolve_repository(&work).unwrap();

        // Normal repo (even with an empty `.git/branches` template dir from Git < 2.48) derives
        // remotes from batched config without spawning `git remote`.
        fs::create_dir_all(work.join(".git").join("branches")).unwrap();
        fs::create_dir_all(work.join(".git").join("remotes")).unwrap();
        log.lock().expect("lock poisoned").clear();
        let normal_snap = collect_status_for_resolved(&cli, Uuid::new_v4(), &resolved).unwrap();
        assert_eq!(normal_snap.summary.remotes, vec!["origin"]);
        assert!(
            !log.lock()
                .expect("lock poisoned")
                .iter()
                .any(|args| args.first().map(String::as_str) == Some("remote")),
            "normal repo with empty legacy dirs should not spawn git remote"
        );

        // Populated legacy `.git/remotes/<name>` file triggers `git remote` fallback and matches `read_local_remotes`.
        fs::write(
            work.join(".git").join("remotes").join("legacy"),
            "URL: https://example.com/legacy.git\n",
        )
        .unwrap();
        log.lock().expect("lock poisoned").clear();
        let legacy_snap = collect_status_for_resolved(&cli, Uuid::new_v4(), &resolved).unwrap();
        let calls = log.lock().expect("lock poisoned").clone();
        assert!(
            calls
                .iter()
                .any(|args| args.first().map(String::as_str) == Some("remote")),
            "expected git remote fallback when .git/remotes has entries, got {calls:?}"
        );
        assert_eq!(legacy_snap.summary.remotes, read_local_remotes(&cli, &work));
    }

    /// Verifies batched `for-each-ref` parsing and default-branch resolution across symrefs,
    /// `main`/`master` fallbacks, prefix collisions, and `pamu-merge-base` ahead counts.
    #[test]
    fn batched_for_each_ref_matches_default_branch_and_merge_base_semantics() {
        let parsed = parse_for_each_ref_snapshot(concat!(
            "refs/remotes/origin/HEAD\0origin/release/v2\n",
            "refs/remotes/origin/main\0\n",
            "refs/heads/main/nested\0\n",
        ));
        assert_eq!(
            resolve_default_branch_from_refs(&parsed, Some("origin")).as_deref(),
            Some("release/v2")
        );
        // Prefix-collision `refs/heads/main/nested` must not falsely match `refs/heads/main`.
        assert_eq!(resolve_default_branch_from_refs(&parsed, None), None);

        let fallback_master = parse_for_each_ref_snapshot("refs/remotes/origin/master\0\n");
        assert_eq!(
            resolve_default_branch_from_refs(&fallback_master, Some("origin")).as_deref(),
            Some("master")
        );

        let local_main = parse_for_each_ref_snapshot("refs/heads/main\0\nrefs/heads/master\0\n");
        assert_eq!(
            resolve_default_branch_from_refs(&local_main, Some("origin")).as_deref(),
            Some("main")
        );

        // Live repository test for `read_default_branch` and `pamu-merge-base` without upstream.
        let (_root, work) = setup_representative_repo();
        let cli = GitCli::new(GitBinaryPolicy::Auto);
        let resolved = cli.resolve_repository(&work).unwrap();
        assert_eq!(
            read_default_branch(&cli, &work, Some("origin")).as_deref(),
            Some("main")
        );

        run_git(&work, &["checkout", "-b", "feat/batched"]);
        run_git(
            &work,
            &["config", "branch.feat/batched.pamu-merge-base", "main"],
        );
        fs::write(work.join("extra.txt"), "new\n").unwrap();
        run_git(&work, &["add", "extra.txt"]);
        run_git(&work, &["commit", "-m", "feat commit"]);

        let snap = collect_status_for_resolved(&cli, Uuid::new_v4(), &resolved).unwrap();
        assert_eq!(snap.summary.upstream_branch, None);
        assert_eq!(snap.summary.default_branch.as_deref(), Some("main"));
        assert_eq!(snap.summary.ahead_count, 1);
    }

    /// Regression test enforcing subprocess budgets across clean status, untracked-only status,
    /// dirty status, commit, branch switch, and branch create flows.
    #[test]
    fn subprocess_count_regressions_stay_within_budget() {
        let (_root, work) = setup_representative_repo();
        let (cli, log) = observed_cli();
        let ws_id = Uuid::new_v4();
        let resolved = cli.resolve_repository(&work).unwrap();

        // 1. Clean status with upstream: <= 3 spawns, zero `git diff` calls.
        log.lock().expect("lock poisoned").clear();
        let clean = collect_status_for_resolved(&cli, ws_id, &resolved).unwrap();
        assert!(!clean.summary.dirty);
        {
            let calls = log.lock().expect("lock poisoned");
            assert!(
                calls.len() <= 3,
                "clean status with upstream exceeded 3 spawns: {calls:?}"
            );
            assert!(
                !calls
                    .iter()
                    .any(|args| args.first().map(String::as_str) == Some("diff")),
                "clean status must not run git diff --numstat: {calls:?}"
            );
        }

        // 2. Untracked-only status: <= 3 spawns, zero `git diff` calls.
        fs::write(work.join("untracked.txt"), "hello\nworld\n").unwrap();
        log.lock().expect("lock poisoned").clear();
        let untracked = collect_status_for_resolved(&cli, ws_id, &resolved).unwrap();
        assert_eq!(untracked.unstaged.len(), 1);
        assert_eq!(untracked.unstaged[0].additions, 2);
        {
            let calls = log.lock().expect("lock poisoned");
            assert!(
                calls.len() <= 3,
                "untracked-only status with upstream exceeded 3 spawns: {calls:?}"
            );
            assert!(
                !calls
                    .iter()
                    .any(|args| args.first().map(String::as_str) == Some("diff")),
                "untracked-only status must not run git diff --numstat: {calls:?}"
            );
        }
        fs::remove_file(work.join("untracked.txt")).unwrap();

        // 3. Dirty status (staged + unstaged): <= 5 spawns.
        fs::write(work.join("file_0.txt"), "staged\n").unwrap();
        run_git(&work, &["add", "file_0.txt"]);
        fs::write(work.join("file_1.txt"), "unstaged\n").unwrap();
        log.lock().expect("lock poisoned").clear();
        let dirty = collect_status_for_resolved(&cli, ws_id, &resolved).unwrap();
        assert_eq!(dirty.staged.len(), 1);
        assert_eq!(dirty.unstaged.len(), 1);
        {
            let calls = log.lock().expect("lock poisoned");
            assert!(
                calls.len() <= 5,
                "dirty status with upstream exceeded 5 spawns: {calls:?}"
            );
        }
        run_git(&work, &["checkout", "--", "file_1.txt"]);

        // 4. Commit success path runs `git status` at most once (single post-commit snapshot).
        log.lock().expect("lock poisoned").clear();
        let commit_res =
            commit_workspace_changes(&cli, ws_id, &work, "regression commit", false, None).unwrap();
        assert!(!commit_res.commit_oid.is_empty());
        {
            let calls = log.lock().expect("lock poisoned");
            let status_calls = calls
                .iter()
                .filter(|args| args.first().map(String::as_str) == Some("status"))
                .count();
            assert_eq!(
                status_calls, 1,
                "commit success path should collect full status once, got {calls:?}"
            );
        }

        // 5. Branch switch success path runs `git status` at most once.
        log.lock().expect("lock poisoned").clear();
        let switch_res = switch_workspace_branch(&cli, ws_id, &work, "topic").unwrap();
        assert!(switch_res.ok && switch_res.did_change);
        {
            let calls = log.lock().expect("lock poisoned");
            let status_calls = calls
                .iter()
                .filter(|args| args.first().map(String::as_str) == Some("status"))
                .count();
            assert_eq!(
                status_calls, 1,
                "branch switch success path should collect full status once, got {calls:?}"
            );
        }

        // 6. Branch create success path runs `git status` at most once.
        log.lock().expect("lock poisoned").clear();
        let create_res =
            create_workspace_branch(&cli, ws_id, &work, "feat/new-branch", None).unwrap();
        assert!(create_res.ok && create_res.created && create_res.did_change);
        {
            let calls = log.lock().expect("lock poisoned");
            let status_calls = calls
                .iter()
                .filter(|args| args.first().map(String::as_str) == Some("status"))
                .count();
            assert_eq!(
                status_calls, 1,
                "branch create success path should collect full status once, got {calls:?}"
            );
        }
    }

    /// Initializes a representative repository with an upstream `origin/main` and a second branch `topic`.
    fn setup_representative_repo() -> (tempfile::TempDir, std::path::PathBuf) {
        let root = tempfile::tempdir().unwrap();
        let bare = root.path().join("origin.git");
        let work = root.path().join("work");
        fs::create_dir_all(&bare).unwrap();
        fs::create_dir_all(&work).unwrap();

        run_git(&bare, &["init", "--bare", "-b", "main"]);
        run_git(&work, &["init", "-b", "main"]);
        run_git(&work, &["config", "user.name", "Pamu Tester"]);
        run_git(&work, &["config", "user.email", "tester@pamu.local"]);

        for i in 0..10 {
            fs::write(work.join(format!("file_{i}.txt")), format!("line {i}\n")).unwrap();
        }
        run_git(&work, &["add", "."]);
        run_git(&work, &["commit", "-m", "initial commit"]);
        run_git(&work, &["remote", "add", "origin", bare.to_str().unwrap()]);
        run_git(&work, &["push", "-u", "origin", "main"]);
        run_git(
            &work,
            &[
                "symbolic-ref",
                "refs/remotes/origin/HEAD",
                "refs/remotes/origin/main",
            ],
        );
        run_git(&work, &["branch", "topic"]);
        (root, work)
    }

    /// Computes median (p50) milliseconds from a non-empty slice of durations.
    fn median_ms(samples: &mut [f64]) -> f64 {
        samples.sort_by(|a, b| a.total_cmp(b));
        samples[samples.len() / 2]
    }

    /// Measures subprocess counts and p50 wall-clock duration across clean status, dirty status,
    /// commit, and branch switch on a representative local Git repository.
    #[test]
    fn benchmark_git_metadata_and_preflight_flows() {
        const ITERATIONS: usize = 9;
        let (_root, work) = setup_representative_repo();
        let (cli, log) = observed_cli();
        let ws_id = Uuid::new_v4();
        let resolved = cli.resolve_repository(&work).unwrap();

        // 1. Clean status with upstream
        let mut clean_ms = Vec::with_capacity(ITERATIONS);
        let mut clean_spawns = 0usize;
        for _ in 0..ITERATIONS {
            log.lock().expect("lock poisoned").clear();
            let start = Instant::now();
            let snap = collect_status_for_resolved(&cli, ws_id, &resolved).unwrap();
            clean_ms.push(start.elapsed().as_secs_f64() * 1000.0);
            assert!(!snap.summary.dirty);
            clean_spawns = log.lock().expect("lock poisoned").len();
        }

        // 2. Dirty status (staged + unstaged) with upstream
        fs::write(work.join("file_0.txt"), "staged change\n").unwrap();
        run_git(&work, &["add", "file_0.txt"]);
        fs::write(work.join("file_1.txt"), "unstaged change\n").unwrap();
        let mut dirty_ms = Vec::with_capacity(ITERATIONS);
        let mut dirty_spawns = 0usize;
        for _ in 0..ITERATIONS {
            log.lock().expect("lock poisoned").clear();
            let start = Instant::now();
            let snap = collect_status_for_resolved(&cli, ws_id, &resolved).unwrap();
            dirty_ms.push(start.elapsed().as_secs_f64() * 1000.0);
            assert!(snap.summary.dirty);
            dirty_spawns = log.lock().expect("lock poisoned").len();
        }
        run_git(&work, &["checkout", "--", "file_1.txt"]);
        run_git(&work, &["reset", "HEAD", "file_0.txt"]);
        run_git(&work, &["checkout", "--", "file_0.txt"]);

        // 3. Commit flow
        let mut commit_ms = Vec::with_capacity(ITERATIONS);
        let mut commit_spawns = 0usize;
        for i in 0..ITERATIONS {
            fs::write(work.join("file_2.txt"), format!("commit iter {i}\n")).unwrap();
            run_git(&work, &["add", "file_2.txt"]);
            log.lock().expect("lock poisoned").clear();
            let start = Instant::now();
            let res = commit_workspace_changes(
                &cli,
                ws_id,
                &work,
                &format!("bench commit {i}"),
                false,
                None,
            )
            .unwrap();
            commit_ms.push(start.elapsed().as_secs_f64() * 1000.0);
            assert!(!res.commit_oid.is_empty());
            commit_spawns = log.lock().expect("lock poisoned").len();
        }

        // 4. Branch switch flow
        let mut switch_ms = Vec::with_capacity(ITERATIONS);
        let mut switch_spawns = 0usize;
        for i in 0..ITERATIONS {
            let target = if i % 2 == 0 { "topic" } else { "main" };
            log.lock().expect("lock poisoned").clear();
            let start = Instant::now();
            let res = switch_workspace_branch(&cli, ws_id, &work, target).unwrap();
            switch_ms.push(start.elapsed().as_secs_f64() * 1000.0);
            assert!(res.ok && res.did_change);
            switch_spawns = log.lock().expect("lock poisoned").len();
        }

        // 5. Branch create flow
        let _ = create_workspace_branch(&cli, ws_id, &work, "bench-created", None).unwrap();

        eprintln!(
            "BENCHMARK clean_status: spawns={clean_spawns} p50={:.2}ms | dirty_status: spawns={dirty_spawns} p50={:.2}ms | commit: spawns={commit_spawns} p50={:.2}ms | branch_switch: spawns={switch_spawns} p50={:.2}ms",
            median_ms(&mut clean_ms),
            median_ms(&mut dirty_ms),
            median_ms(&mut commit_ms),
            median_ms(&mut switch_ms),
        );
    }
}
