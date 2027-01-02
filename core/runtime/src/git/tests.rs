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

        let empty_tracked = std::collections::HashSet::new();
        let check =
            |rs: &[PathBuf], ev: &Event| should_trigger_watch_refresh(rs, None, &empty_tracked, ev);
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

        let empty_tracked = std::collections::HashSet::new();
        assert!(should_trigger_watch_refresh(
            &roots,
            Some(&wt_root),
            &empty_tracked,
            &make_modify(wt_root.join("logs").join("app.log"))
        ));
        assert!(!should_trigger_watch_refresh(
            &roots,
            Some(&wt_root),
            &empty_tracked,
            &make_modify(git_root.join("logs").join("HEAD"))
        ));
        assert!(!should_trigger_watch_refresh(
            &roots,
            Some(&wt_root),
            &empty_tracked,
            &make_modify(wt_root.join("node_modules").join("pkg").join("index.js"))
        ));
        assert!(!should_trigger_watch_refresh(
            &roots,
            Some(&wt_root),
            &empty_tracked,
            &make_modify(wt_root.join("target").join("debug").join("pamu"))
        ));
        assert!(should_trigger_watch_refresh(
            &roots,
            Some(&wt_root),
            &empty_tracked,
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
                amend: false,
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
        let empty_tracked = std::collections::HashSet::new();
        assert!(
            crate::git::watcher::should_trigger_watch_refresh(
                &roots,
                None,
                &empty_tracked,
                &nested_non_noisy,
            ),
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
            !crate::git::watcher::should_trigger_watch_refresh(
                &roots,
                None,
                &empty_tracked,
                &noisy_logs,
            ),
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
                amend: false,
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
                amend: false,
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
                amend: false,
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
                amend: false,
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
        let empty_tracked = std::collections::HashSet::new();
        assert!(!crate::git::watcher::should_trigger_watch_refresh(
            &watch_roots,
            Some(&wt),
            &empty_tracked,
            &make_modify(git_dir.join("index.lock")),
        ));
        for lock_name in ["Cargo.lock", "bun.lock", "yarn.lock"] {
            assert!(
                crate::git::watcher::should_trigger_watch_refresh(
                    &watch_roots,
                    Some(&wt),
                    &empty_tracked,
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
                    amend: false,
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
                    amend: false,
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
    use std::{fs, path::Path, process::Command, time::Instant};

    use uuid::Uuid;

    use super::super::{
        branch::{create_workspace_branch, switch_workspace_branch},
        cli::{GitBinaryPolicy, GitCli},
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

        let cli = GitCli::new(GitBinaryPolicy::Auto);
        let resolved = cli.resolve_repository(&work).unwrap();

        // Normal repo (even with an empty `.git/branches` template dir from Git < 2.48) derives
        // remotes from batched config.
        fs::create_dir_all(work.join(".git").join("branches")).unwrap();
        fs::create_dir_all(work.join(".git").join("remotes")).unwrap();
        let normal_snap = collect_status_for_resolved(&cli, Uuid::new_v4(), &resolved).unwrap();
        assert_eq!(normal_snap.summary.remotes, vec!["origin"]);

        // Populated legacy `.git/remotes/<name>` file triggers `git remote` fallback and matches `read_local_remotes`.
        fs::write(
            work.join(".git").join("remotes").join("legacy"),
            "URL: https://example.com/legacy.git\n",
        )
        .unwrap();
        let legacy_snap = collect_status_for_resolved(&cli, Uuid::new_v4(), &resolved).unwrap();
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

    /// Verifies batched status collection and lightweight commit/branch preflights preserve semantics.
    #[test]
    fn batched_status_and_lightweight_preflights_preserve_semantics() {
        let (_root, work) = setup_representative_repo();
        let cli = GitCli::new(GitBinaryPolicy::Auto);
        let ws_id = Uuid::new_v4();
        let resolved = cli.resolve_repository(&work).unwrap();

        // 1. Clean status with upstream.
        let clean = collect_status_for_resolved(&cli, ws_id, &resolved).unwrap();
        assert!(!clean.summary.dirty);

        // 2. Untracked-only status.
        fs::write(work.join("untracked.txt"), "hello\nworld\n").unwrap();
        let untracked = collect_status_for_resolved(&cli, ws_id, &resolved).unwrap();
        assert_eq!(untracked.unstaged.len(), 1);
        assert_eq!(untracked.unstaged[0].additions, 2);
        fs::remove_file(work.join("untracked.txt")).unwrap();

        // 3. Dirty status (staged + unstaged).
        fs::write(work.join("file_0.txt"), "staged\n").unwrap();
        run_git(&work, &["add", "file_0.txt"]);
        fs::write(work.join("file_1.txt"), "unstaged\n").unwrap();
        let dirty = collect_status_for_resolved(&cli, ws_id, &resolved).unwrap();
        assert_eq!(dirty.staged.len(), 1);
        assert_eq!(dirty.unstaged.len(), 1);
        run_git(&work, &["checkout", "--", "file_1.txt"]);

        // 4. Commit success path.
        let commit_res =
            commit_workspace_changes(&cli, ws_id, &work, "regression commit", false, None, false)
                .unwrap();
        assert!(!commit_res.commit_oid.is_empty());

        // 5. Branch switch success path.
        let switch_res = switch_workspace_branch(&cli, ws_id, &work, "topic").unwrap();
        assert!(switch_res.ok && switch_res.did_change);

        // 6. Branch create success path.
        let create_res =
            create_workspace_branch(&cli, ws_id, &work, "feat/new-branch", None).unwrap();
        assert!(create_res.ok && create_res.created && create_res.did_change);
    }

    /// Verifies Git status refresh enforces an explicit cumulative read-byte budget across untracked
    /// files, counting exact-fit files up to 8 MiB and skipping line counting for remaining files.
    #[test]
    fn git_status_enforces_cumulative_byte_budget_for_untracked_line_counting() {
        let (_root, work) = setup_representative_repo();
        let cli = GitCli::new(GitBinaryPolicy::Auto);
        let ws_id = Uuid::new_v4();
        let resolved = cli.resolve_repository(&work).unwrap();

        // Each file is exactly 1 MiB (1024 lines of 1023 'a' + '\n'); 8 files fit the 8 MiB budget exactly.
        let one_mib_line = format!("{}\n", "a".repeat(1023));
        let one_mib_payload = one_mib_line.repeat(1024);
        assert_eq!(one_mib_payload.len(), 1024 * 1024);

        for idx in 0..8 {
            fs::write(work.join(format!("u_{idx:02}.txt")), &one_mib_payload).unwrap();
        }
        // 9th and 10th untracked files exceed the cumulative 8 MiB read budget and must skip counting.
        fs::write(work.join("u_08.txt"), "line1\nline2\nline3\n").unwrap();
        fs::write(work.join("u_09.txt"), "extra1\nextra2\n").unwrap();

        let status = collect_status_for_resolved(&cli, ws_id, &resolved).unwrap();
        assert_eq!(status.unstaged.len(), 10);

        let by_path: std::collections::HashMap<&str, &crate::git::GitChangeEntry> = status
            .unstaged
            .iter()
            .map(|entry| (entry.path.as_str(), entry))
            .collect();
        for idx in 0..8 {
            let name = format!("u_{idx:02}.txt");
            let entry = by_path[name.as_str()];
            assert_eq!(
                entry.additions, 1024,
                "{name} within 8 MiB cumulative budget must be counted"
            );
            assert!(!entry.is_binary);
        }
        for skipped in ["u_08.txt", "u_09.txt"] {
            let entry = by_path[skipped];
            assert_eq!(
                entry.additions, 0,
                "{skipped} beyond 8 MiB cumulative budget must skip line counting"
            );
            assert!(!entry.is_binary);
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

    /// Measures p50 wall-clock duration across clean status, dirty status,
    /// commit, and branch switch on a representative local Git repository.
    #[test]
    fn benchmark_git_metadata_and_preflight_flows() {
        const ITERATIONS: usize = 9;
        let (_root, work) = setup_representative_repo();
        let cli = GitCli::new(GitBinaryPolicy::Auto);
        let ws_id = Uuid::new_v4();
        let resolved = cli.resolve_repository(&work).unwrap();

        // 1. Clean status with upstream
        let mut clean_ms = Vec::with_capacity(ITERATIONS);
        for _ in 0..ITERATIONS {
            let start = Instant::now();
            let snap = collect_status_for_resolved(&cli, ws_id, &resolved).unwrap();
            clean_ms.push(start.elapsed().as_secs_f64() * 1000.0);
            assert!(!snap.summary.dirty);
        }

        // 2. Dirty status (staged + unstaged) with upstream
        fs::write(work.join("file_0.txt"), "staged change\n").unwrap();
        run_git(&work, &["add", "file_0.txt"]);
        fs::write(work.join("file_1.txt"), "unstaged change\n").unwrap();
        let mut dirty_ms = Vec::with_capacity(ITERATIONS);
        for _ in 0..ITERATIONS {
            let start = Instant::now();
            let snap = collect_status_for_resolved(&cli, ws_id, &resolved).unwrap();
            dirty_ms.push(start.elapsed().as_secs_f64() * 1000.0);
            assert!(snap.summary.dirty);
        }
        run_git(&work, &["checkout", "--", "file_1.txt"]);
        run_git(&work, &["reset", "HEAD", "file_0.txt"]);
        run_git(&work, &["checkout", "--", "file_0.txt"]);

        // 3. Commit flow
        let mut commit_ms = Vec::with_capacity(ITERATIONS);
        for i in 0..ITERATIONS {
            fs::write(work.join("file_2.txt"), format!("commit iter {i}\n")).unwrap();
            run_git(&work, &["add", "file_2.txt"]);
            let start = Instant::now();
            let res = commit_workspace_changes(
                &cli,
                ws_id,
                &work,
                &format!("bench commit {i}"),
                false,
                None,
                false,
            )
            .unwrap();
            commit_ms.push(start.elapsed().as_secs_f64() * 1000.0);
            assert!(!res.commit_oid.is_empty());
        }

        // 4. Branch switch flow
        let mut switch_ms = Vec::with_capacity(ITERATIONS);
        for i in 0..ITERATIONS {
            let target = if i % 2 == 0 { "topic" } else { "main" };
            let start = Instant::now();
            let res = switch_workspace_branch(&cli, ws_id, &work, target).unwrap();
            switch_ms.push(start.elapsed().as_secs_f64() * 1000.0);
            assert!(res.ok && res.did_change);
        }

        // 5. Branch create flow
        let _ = create_workspace_branch(&cli, ws_id, &work, "bench-created", None).unwrap();

        eprintln!(
            "BENCHMARK clean_status: p50={:.2}ms | dirty_status: p50={:.2}ms | commit: p50={:.2}ms | branch_switch: p50={:.2}ms",
            median_ms(&mut clean_ms),
            median_ms(&mut dirty_ms),
            median_ms(&mut commit_ms),
            median_ms(&mut switch_ms),
        );
    }
}

mod git_v1_1_tests {
    use std::{fs, path::Path, process::Command};

    use uuid::Uuid;

    use crate::{
        ExecutionRoot, RuntimeBuilder, RuntimeServices, RuntimeServicesOptions,
        git::{GitBranchMutationKind, GitChangeKind, GitCommitRequest},
    };

    use super::super::{
        cli::{GitBinaryPolicy, GitCli},
        history::{collect_commit_file_diff, collect_commit_files, collect_commit_log},
    };

    fn run_git(dir: &Path, args: &[&str]) -> String {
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
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    fn init_repo(dir: &Path) {
        fs::create_dir_all(dir).unwrap();
        run_git(dir, &["init", "-b", "main"]);
        run_git(dir, &["config", "user.name", "Pamu Tester"]);
        run_git(dir, &["config", "user.email", "tester@pamu.local"]);
    }

    async fn open_services_with_workspace(root: &Path, work: &Path) -> (RuntimeServices, Uuid) {
        let services = RuntimeBuilder::new(root.join("agent.sqlite3"), [])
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

    #[test]
    fn commit_history_log_pagination_files_and_diff() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("repo");
        init_repo(&repo);
        let cli = GitCli::new(GitBinaryPolicy::Auto);

        // Unborn repository returns empty page cleanly.
        let unborn = collect_commit_log(&cli, &repo, None, Some(10)).unwrap();
        assert!(unborn.commits.is_empty());
        assert!(!unborn.has_more);
        assert!(unborn.next_cursor.is_none());

        // Commit 1 (root commit): add alpha.txt and bin.dat
        fs::write(repo.join("alpha.txt"), "line1\nline2\n").unwrap();
        fs::write(repo.join("bin.dat"), [0u8, 1, 2, 3, 255]).unwrap();
        run_git(&repo, &["add", "."]);
        run_git(&repo, &["commit", "-m", "feat: initial commit"]);
        let c1 = run_git(&repo, &["rev-parse", "HEAD"]);

        // Commit 2: modify alpha.txt and add beta.txt
        fs::write(repo.join("alpha.txt"), "line1\nline2-edited\nline3\n").unwrap();
        fs::write(repo.join("beta.txt"), "beta\n").unwrap();
        run_git(&repo, &["add", "."]);
        run_git(&repo, &["commit", "-m", "fix: update alpha and add beta"]);
        let c2 = run_git(&repo, &["rev-parse", "HEAD"]);

        // Commit 3: rename beta.txt -> gamma.txt
        run_git(&repo, &["mv", "beta.txt", "gamma.txt"]);
        run_git(&repo, &["commit", "-m", "refactor: rename beta to gamma"]);
        let c3 = run_git(&repo, &["rev-parse", "HEAD"]);

        // Page 1 (limit 2): c3, c2 with next_cursor == c2
        let page1 = collect_commit_log(&cli, &repo, None, Some(2)).unwrap();
        assert_eq!(page1.commits.len(), 2);
        assert_eq!(page1.commits[0].oid, c3);
        assert_eq!(page1.commits[0].subject, "refactor: rename beta to gamma");
        assert_eq!(page1.commits[1].oid, c2);
        assert!(page1.has_more);
        assert_eq!(page1.next_cursor.as_deref(), Some(c2.as_str()));

        // Page 2 (cursor c2): c1, has_more == false
        let page2 = collect_commit_log(&cli, &repo, page1.next_cursor.as_deref(), Some(2)).unwrap();
        assert_eq!(page2.commits.len(), 1);
        assert_eq!(page2.commits[0].oid, c1);
        assert!(!page2.has_more);
        assert!(page2.next_cursor.is_none());

        // Root commit files & diffs (text + binary)
        let c1_files = collect_commit_files(&cli, &repo, &c1).unwrap();
        assert_eq!(c1_files.files.len(), 2);
        let alpha_diff = collect_commit_file_diff(&cli, &repo, &c1, "alpha.txt").unwrap();
        assert!(!alpha_diff.is_binary);
        assert_eq!(alpha_diff.old_content.as_deref(), Some(""));
        assert_eq!(alpha_diff.new_content.as_deref(), Some("line1\nline2\n"));
        let bin_diff = collect_commit_file_diff(&cli, &repo, &c1, "bin.dat").unwrap();
        assert!(bin_diff.is_binary);

        // Commit 2 diff shows old and new contents
        let c2_diff = collect_commit_file_diff(&cli, &repo, &c2, "alpha.txt").unwrap();
        assert_eq!(c2_diff.old_content.as_deref(), Some("line1\nline2\n"));
        assert_eq!(
            c2_diff.new_content.as_deref(),
            Some("line1\nline2-edited\nline3\n")
        );

        // Commit 3 files detect rename
        let c3_files = collect_commit_files(&cli, &repo, &c3).unwrap();
        assert_eq!(c3_files.files.len(), 1);
        assert_eq!(c3_files.files[0].kind, GitChangeKind::Renamed);
        assert_eq!(c3_files.files[0].path, "gamma.txt");
        assert_eq!(c3_files.files[0].original_path.as_deref(), Some("beta.txt"));
    }

    #[tokio::test]
    async fn commit_amend_supports_message_only_staged_unstaged_and_blocks_invalid_states() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("repo");
        init_repo(&repo);
        let (services, reg_ws_id) = open_services_with_workspace(temp.path(), &repo).await;
        let target = ExecutionRoot::new(reg_ws_id, None);

        // Unborn HEAD cannot amend.
        let unborn_err = services
            .git
            .commit(GitCommitRequest {
                workspace_id: reg_ws_id,
                worktree_path: None,
                message: "amend unborn".into(),
                include_unstaged: false,
                paths: None,
                amend: true,
            })
            .await
            .expect_err("amend on unborn HEAD must fail");
        assert!(unborn_err.to_string().contains("no commits yet"));

        // Create initial commit.
        fs::write(repo.join("a.txt"), "v1\n").unwrap();
        run_git(&repo, &["add", "a.txt"]);
        run_git(&repo, &["commit", "-m", "initial subject\n\ninitial body"]);
        let orig_oid = run_git(&repo, &["rev-parse", "HEAD"]);

        let status = services.git.status(target.clone()).await.unwrap();
        assert_eq!(
            status.summary.head_commit_message.as_deref(),
            Some("initial subject\n\ninitial body")
        );

        // Partial path amend is rejected.
        let partial_err = services
            .git
            .commit(GitCommitRequest {
                workspace_id: reg_ws_id,
                worktree_path: None,
                message: "partial amend".into(),
                include_unstaged: false,
                paths: Some(vec!["a.txt".to_string()]),
                amend: true,
            })
            .await
            .expect_err("partial amend must fail");
        assert!(partial_err.to_string().contains("Partial commits"));

        // Message-only amend with clean working tree succeeds and rewrites HEAD.
        let mut rx = services.git.subscribe_changed();
        let msg_only = services
            .git
            .commit(GitCommitRequest {
                workspace_id: reg_ws_id,
                worktree_path: None,
                message: "amended message only".into(),
                include_unstaged: false,
                paths: None,
                amend: true,
            })
            .await
            .unwrap();
        assert_ne!(msg_only.commit_oid, orig_oid);
        assert_eq!(
            msg_only.summary.head_commit_message.as_deref(),
            Some("amended message only")
        );
        let ev = rx
            .try_recv()
            .expect("commit amend must emit GitChangedEvent");
        assert_eq!(ev.workspace_id, reg_ws_id);

        // Amend with include_unstaged folds unstaged file into HEAD.
        fs::write(repo.join("b.txt"), "extra\n").unwrap();
        let with_unstaged = services
            .git
            .commit(GitCommitRequest {
                workspace_id: reg_ws_id,
                worktree_path: None,
                message: "amended with unstaged".into(),
                include_unstaged: true,
                paths: None,
                amend: true,
            })
            .await
            .unwrap();
        assert!(!with_unstaged.summary.dirty);
        let files = services
            .git
            .commit_files(target.clone(), with_unstaged.commit_oid.clone())
            .await
            .unwrap();
        assert!(files.files.iter().any(|f| f.path == "b.txt"));

        // Active merge blocks amend.
        let head = run_git(&repo, &["rev-parse", "HEAD"]);
        fs::write(repo.join(".git/MERGE_HEAD"), format!("{head}\n")).unwrap();
        let merge_err = services
            .git
            .commit(GitCommitRequest {
                workspace_id: reg_ws_id,
                worktree_path: None,
                message: "amend during merge".into(),
                include_unstaged: false,
                paths: None,
                amend: true,
            })
            .await
            .expect_err("amend during merge must fail");
        assert!(merge_err.to_string().contains("Cannot amend"));
        let _ = fs::remove_file(repo.join(".git/MERGE_HEAD"));
    }

    #[tokio::test]
    async fn delete_branch_enforces_safe_force_current_and_worktree_guards() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("repo");
        init_repo(&repo);

        fs::write(repo.join("base.txt"), "base\n").unwrap();
        run_git(&repo, &["add", "."]);
        run_git(&repo, &["commit", "-m", "base"]);

        // Merged branch.
        run_git(&repo, &["branch", "merged-br"]);

        // Unmerged branch with unique commit.
        run_git(&repo, &["checkout", "-b", "unmerged-br"]);
        fs::write(repo.join("u.txt"), "u\n").unwrap();
        run_git(&repo, &["add", "."]);
        run_git(&repo, &["commit", "-m", "unmerged commit"]);
        run_git(&repo, &["checkout", "main"]);

        // Branch checked out in linked worktree.
        let wt_dir = temp.path().join("linked-wt");
        run_git(
            &repo,
            &["worktree", "add", "-b", "wt-br", wt_dir.to_str().unwrap()],
        );

        let (services, reg_ws_id) = open_services_with_workspace(temp.path(), &repo).await;
        let target = ExecutionRoot::new(reg_ws_id, None);

        // 1. Current branch cannot be deleted.
        let cur = services
            .git
            .delete_branch(target.clone(), "main".into(), false)
            .await
            .unwrap();
        assert!(!cur.ok);
        assert_eq!(cur.kind, GitBranchMutationKind::CannotDeleteCurrentBranch);

        // 2. Missing branch returns TargetBranchNotFound.
        let missing = services
            .git
            .delete_branch(target.clone(), "does-not-exist".into(), false)
            .await
            .unwrap();
        assert!(!missing.ok);
        assert_eq!(missing.kind, GitBranchMutationKind::TargetBranchNotFound);

        // 3. Linked worktree branch returns BranchInOtherWorktree (even with force).
        let in_wt = services
            .git
            .delete_branch(target.clone(), "wt-br".into(), true)
            .await
            .unwrap();
        assert!(!in_wt.ok);
        assert_eq!(in_wt.kind, GitBranchMutationKind::BranchInOtherWorktree);

        // 4. Unmerged branch blocked with -d (BranchNotMerged), succeeds with -D via GitService.
        let unmerged = services
            .git
            .delete_branch(target.clone(), "unmerged-br".into(), false)
            .await
            .unwrap();
        assert!(!unmerged.ok);
        assert_eq!(unmerged.kind, GitBranchMutationKind::BranchNotMerged);

        let mut rx = services.git.subscribe_changed();
        let forced = services
            .git
            .delete_branch(target.clone(), "unmerged-br".into(), true)
            .await
            .unwrap();
        assert!(forced.ok && forced.did_change);
        let ev = rx
            .try_recv()
            .expect("delete_branch must emit GitChangedEvent");
        assert_eq!(ev.workspace_id, reg_ws_id);

        // 5. Merged branch succeeds with -d.
        let merged = services
            .git
            .delete_branch(target, "merged-br".into(), false)
            .await
            .unwrap();
        assert!(merged.ok && merged.did_change);
    }

    /// Verifies `GitCli` exit-code mapping and `wait_managed_child` preserve real non-zero exit
    /// codes when a failing `git` command overflows stdout and exits before kill reclamation, while
    /// mapping `Overflowed`, `TimedOut`, and `Cancelled` to `None`.
    #[tokio::test]
    async fn git_cli_preserves_nonzero_exit_code_on_truncated_stdout() {
        use std::time::Duration;
        use tempfile::TempDir;

        use super::super::cli::{
            ManagedWaitOutcome, read_bounded_stdout_async, resolve_git_exit_code,
            wait_managed_child,
        };

        assert_eq!(
            resolve_git_exit_code(&ManagedWaitOutcome::Exited(Some(0))),
            Some(0)
        );
        assert_eq!(
            resolve_git_exit_code(&ManagedWaitOutcome::Exited(Some(128))),
            Some(128)
        );
        assert_eq!(resolve_git_exit_code(&ManagedWaitOutcome::Overflowed), None);
        assert_eq!(resolve_git_exit_code(&ManagedWaitOutcome::TimedOut), None);
        assert_eq!(resolve_git_exit_code(&ManagedWaitOutcome::Cancelled), None);

        let temp = TempDir::new().unwrap();
        let repo = temp.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        fs::write(repo.join("big.txt"), "payload_line_0123456789\n".repeat(80)).unwrap();
        run_git(&repo, &["add", "big.txt"]);

        let cli = GitCli::new(GitBinaryPolicy::Auto);
        let git_bin = cli.resolve_binary().expect("git binary");
        let mut cmd = pamu_platform::process::command(&git_bin);
        cmd.current_dir(&repo)
            .args(["diff", "--cached", "--exit-code", "--no-color"])
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let mut child = pamu_platform::process::ManagedChild::spawn(cmd).unwrap();
        let stdout_pipe = child.take_stdout().unwrap();
        let stderr_pipe = child.take_stderr().unwrap();
        let overflow_notify = std::sync::Arc::new(tokio::sync::Notify::new());
        let notify_task = std::sync::Arc::clone(&overflow_notify);

        // Wait for the failing `git diff --cached --exit-code` (writing ~2 KiB into the OS pipe
        // buffer and exiting with status 1) before draining stdout past the 512 B cap — matching
        // the production sequence where `child.wait()` completes with `Exited(Some(1))` and
        // `stdout_task` subsequently reports `truncated = true`.
        let outcome = tokio::time::timeout(
            Duration::from_secs(5),
            wait_managed_child(&mut child, None, &overflow_notify, None),
        )
        .await
        .expect("wait_managed_child completes promptly")
        .unwrap();
        let (prefix, truncated, _) =
            read_bounded_stdout_async(stdout_pipe, 512, Some(256), notify_task)
                .await
                .unwrap();
        let _ = pamu_platform::process::read_bounded_utf8_lossy(Some(stderr_pipe), 4096).await;
        assert!(truncated, "stdout exceeded max_stdout_bytes");
        assert_eq!(prefix.len(), 256);
        assert_eq!(
            resolve_git_exit_code(&outcome),
            Some(1),
            "exited failing git command must preserve exit code 1 despite truncated stdout"
        );
    }

    /// Verifies `create_branch`, `switch_branch`, and `delete_branch` use `read_common_dir -> branch -> git_dir`
    /// without acquiring exclusive `write_common_dir`, preventing repository-wide write starvation.
    #[tokio::test]
    async fn branch_mutations_do_not_require_exclusive_common_dir_write_lock() {
        use std::time::Duration;

        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        run_git(&repo, &["init", "-b", "main"]);
        run_git(&repo, &["config", "user.name", "Pamu Test"]);
        run_git(&repo, &["config", "user.email", "test@pamu.local"]);
        fs::write(repo.join("a.txt"), "base\n").unwrap();
        run_git(&repo, &["add", "."]);
        run_git(&repo, &["commit", "-m", "init"]);

        let (services, reg_ws_id) = open_services_with_workspace(temp.path(), &repo).await;
        let target = ExecutionRoot::new(reg_ws_id, None);
        let (common_dir_key, _) = services.git.resolve_git_lock_keys(&repo).await;

        // Hold a shared `read_common_dir` guard; if any branch mutation took `write_common_dir` it would block/timeout.
        let _common_read = services
            .git
            .inner
            .locks
            .read_common_dir(&common_dir_key)
            .await;

        let created = tokio::time::timeout(
            Duration::from_secs(5),
            services
                .git
                .create_branch(target.clone(), "feat/no-write-lock".into(), None),
        )
        .await
        .expect("create_branch must not block on read_common_dir")
        .unwrap();
        assert!(created.ok && created.did_change);

        let switched = tokio::time::timeout(
            Duration::from_secs(5),
            services.git.switch_branch(target.clone(), "main".into()),
        )
        .await
        .expect("switch_branch must not block on read_common_dir")
        .unwrap();
        assert!(switched.ok && switched.did_change);

        let deleted = tokio::time::timeout(
            Duration::from_secs(5),
            services
                .git
                .delete_branch(target, "feat/no-write-lock".into(), false),
        )
        .await
        .expect("delete_branch must not block on read_common_dir")
        .unwrap();
        assert!(deleted.ok && deleted.did_change);
    }

    /// Verifies Git CLI env uses `LANGUAGE=C` + `LC_MESSAGES=C` instead of `LC_ALL=C`/`LANG=C`,
    /// forwarding a parent UTF-8 `LC_ALL` into `LC_CTYPE` when `LC_CTYPE` and `LANG` are unset.
    #[test]
    fn git_cli_env_preserves_utf8_locale_without_lc_all() {
        use super::super::cli::{
            HARDENED_GIT_ENV_OVERRIDES, INTERACTIVE_REMOTE_GIT_ENV_OVERRIDES,
            neutralize_lc_all_preserving_ctype,
        };

        for table in [
            HARDENED_GIT_ENV_OVERRIDES,
            INTERACTIVE_REMOTE_GIT_ENV_OVERRIDES,
        ] {
            assert!(table.contains(&("LANGUAGE", "C")));
            assert!(table.contains(&("LC_MESSAGES", "C")));
            assert!(!table.iter().any(|(k, _)| *k == "LC_ALL" || *k == "LANG"));
        }

        // When parent only set `LC_ALL=en_US.UTF-8`, remove `LC_ALL` and preserve UTF-8 via `LC_CTYPE`.
        let mut cmd = tokio::process::Command::new("git");
        neutralize_lc_all_preserving_ctype(&mut cmd, |k| match k {
            "LC_ALL" => Some("en_US.UTF-8".into()),
            _ => None,
        });
        let envs: std::collections::HashMap<_, _> = cmd
            .as_std()
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|s| s.to_string_lossy().into_owned()),
                )
            })
            .collect();
        assert_eq!(envs.get("LC_ALL"), Some(&None));
        assert_eq!(envs.get("LC_CTYPE"), Some(&Some("en_US.UTF-8".to_string())));

        // When `LANG` is already set, do not override `LC_CTYPE`.
        let mut cmd_with_lang = tokio::process::Command::new("git");
        neutralize_lc_all_preserving_ctype(&mut cmd_with_lang, |k| match k {
            "LC_ALL" => Some("en_US.UTF-8".into()),
            "LANG" => Some("zh_CN.UTF-8".into()),
            _ => None,
        });
        let envs2: std::collections::HashMap<_, _> = cmd_with_lang
            .as_std()
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|s| s.to_string_lossy().into_owned()),
                )
            })
            .collect();
        assert_eq!(envs2.get("LC_ALL"), Some(&None));
        assert!(!envs2.contains_key("LC_CTYPE"));
    }

    /// Verifies creating a branch on a 0-commit (unborn) repository succeeds and preserves staged files.
    #[tokio::test]
    async fn create_branch_succeeds_in_unborn_zero_commit_repo_preserving_staged_files() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("unborn");
        fs::create_dir_all(&repo).unwrap();
        run_git(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("draft.txt"), "hello unborn\n").unwrap();
        run_git(&repo, &["add", "draft.txt"]);

        let (services, ws_id) = open_services_with_workspace(temp.path(), &repo).await;
        let created = services
            .git
            .create_branch(ExecutionRoot::new(ws_id, None), "feat/first".into(), None)
            .await
            .unwrap();
        assert!(created.ok, "unexpected failure: {:?}", created.detail);
        assert!(created.created && created.did_change);
        assert_eq!(created.branch_name.as_deref(), Some("feat/first"));
        assert_eq!(
            created.summary.current_branch.as_deref(),
            Some("feat/first")
        );
        assert_eq!(created.summary.staged_count, 1);

        let status = services
            .git
            .status(ExecutionRoot::new(ws_id, None))
            .await
            .unwrap();
        assert_eq!(status.summary.current_branch.as_deref(), Some("feat/first"));
        assert!(
            status.staged.iter().any(|entry| entry.path == "draft.txt"),
            "staged file must survive unborn branch creation"
        );
    }

    /// Verifies pushing a branch with a renamed non-default upstream (`origin/team-feature`) preserves
    /// the remote target mapping while still guarding branches tracking `pamu-merge-base`.
    #[tokio::test]
    async fn push_preserves_renamed_non_default_upstream_mapping_and_guards_merge_base() {
        use crate::git_delivery::{GitPushBranchRequest, GitPushPreviewRequest};

        let root = tempfile::tempdir().unwrap();
        let bare = root.path().join("remote.git");
        let work = root.path().join("work");
        fs::create_dir_all(&bare).unwrap();
        fs::create_dir_all(&work).unwrap();
        run_git(&bare, &["init", "--bare", "-b", "main"]);
        run_git(&work, &["init", "-b", "main"]);
        run_git(&work, &["config", "user.name", "Test"]);
        run_git(&work, &["config", "user.email", "test@example.com"]);
        fs::write(work.join("README.md"), "init\n").unwrap();
        run_git(&work, &["add", "README.md"]);
        run_git(&work, &["commit", "-m", "init"]);
        run_git(&work, &["remote", "add", "origin", bare.to_str().unwrap()]);
        run_git(&work, &["push", "-u", "origin", "main"]);

        // Publish `team-feature` on origin, then check it out locally under a different branch name.
        run_git(&work, &["checkout", "-b", "team-feature"]);
        fs::write(work.join("base.txt"), "v1\n").unwrap();
        run_git(&work, &["add", "base.txt"]);
        run_git(&work, &["commit", "-m", "seed team feature"]);
        run_git(&work, &["push", "-u", "origin", "team-feature"]);

        run_git(
            &work,
            &[
                "checkout",
                "-b",
                "feat/local-alias",
                "--track",
                "origin/team-feature",
            ],
        );
        fs::write(work.join("work.txt"), "v2\n").unwrap();
        run_git(&work, &["add", "work.txt"]);
        run_git(&work, &["commit", "-m", "local work on renamed upstream"]);

        let (services, ws_id) = open_services_with_workspace(root.path(), &work).await;
        let preview = services
            .git
            .preview_git_push(GitPushPreviewRequest {
                workspace_id: ws_id,
                worktree_path: None,
                remote_override: None,
            })
            .await
            .unwrap();
        assert!(preview.available);
        assert_eq!(preview.local_branch.as_deref(), Some("feat/local-alias"));
        assert_eq!(preview.target_branch.as_deref(), Some("team-feature"));
        assert!(!preview.set_upstream);
        assert_eq!(preview.ahead_count, 1);

        let pushed = services
            .git
            .push_git_branch(GitPushBranchRequest {
                workspace_id: ws_id,
                worktree_path: None,
                remote_name: None,
                expected_branch: "feat/local-alias".into(),
                set_upstream: false,
                confirm_default_branch: false,
                operation_id: Some("op-renamed-upstream".into()),
            })
            .await
            .unwrap();
        assert!(pushed.ok, "push failed: {:?}", pushed.message);
        assert_eq!(pushed.target_branch.as_deref(), Some("team-feature"));

        // Confirm bare remote updated `refs/heads/team-feature` and did NOT create `feat/local-alias`.
        let bare_refs = Command::new("git")
            .current_dir(&bare)
            .args(["for-each-ref", "refs/heads", "--format=%(refname:short)"])
            .output()
            .unwrap();
        let ref_list = String::from_utf8_lossy(&bare_refs.stdout);
        assert!(ref_list.lines().any(|line| line == "team-feature"));
        assert!(!ref_list.lines().any(|line| line == "feat/local-alias"));

        // Guard check: when `pamu-merge-base` equals the tracked upstream (`origin/team-feature`),
        // push must NOT overwrite the merge base and must publish under `feat/local-alias`.
        run_git(
            &work,
            &[
                "config",
                "branch.feat/local-alias.pamu-merge-base",
                "origin/team-feature",
            ],
        );
        let guarded = services
            .git
            .preview_git_push(GitPushPreviewRequest {
                workspace_id: ws_id,
                worktree_path: None,
                remote_override: None,
            })
            .await
            .unwrap();
        assert_eq!(guarded.target_branch.as_deref(), Some("feat/local-alias"));
        assert!(guarded.set_upstream);
    }

    /// Verifies watcher disables symlink following, refreshes tracked `build`/`dist`/`target` dirs,
    /// keeps untracked build artifacts ignored, and enforces `MAX_TRACKED_BUILD_DIRS` (512).
    #[test]
    fn watcher_disables_symlink_following_and_allows_only_tracked_build_dirs() {
        use super::super::watcher::{
            MAX_TRACKED_BUILD_DIRS, collect_tracked_build_dirs, parse_tracked_build_dirs,
            should_trigger_watch_refresh,
        };
        use crate::support::observed_debouncer::build_watcher_notify_config;
        use notify_debouncer_full::notify::{Event, EventKind, EventKindMask, event::ModifyKind};
        use std::path::PathBuf;

        let notify_cfg = build_watcher_notify_config();
        assert!(!notify_cfg.follow_symlinks());
        assert_eq!(notify_cfg.event_kinds(), EventKindMask::CORE);

        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("tracked-dirs");
        fs::create_dir_all(repo.join("build")).unwrap();
        fs::create_dir_all(repo.join("packages").join("app").join("dist")).unwrap();
        fs::create_dir_all(repo.join("crates").join("foo").join("src").join("target")).unwrap();
        fs::create_dir_all(repo.join("target").join("debug")).unwrap();
        run_git(&repo, &["init", "-b", "main"]);
        fs::write(
            repo.join("build").join("config.ts"),
            "export const a = 1;\n",
        )
        .unwrap();
        fs::write(
            repo.join("packages")
                .join("app")
                .join("dist")
                .join("index.d.ts"),
            "export {};\n",
        )
        .unwrap();
        fs::write(
            repo.join("crates")
                .join("foo")
                .join("src")
                .join("target")
                .join("arch.rs"),
            "pub const ARCH: &str = \"x86_64\";\n",
        )
        .unwrap();
        fs::write(repo.join("target").join("debug").join("pamu"), "bin").unwrap();
        run_git(
            &repo,
            &[
                "add",
                "build/config.ts",
                "packages/app/dist/index.d.ts",
                "crates/foo/src/target/arch.rs",
            ],
        );

        let cli = GitCli::default();
        let tracked = collect_tracked_build_dirs(&cli, &repo);
        assert!(tracked.contains("build"));
        assert!(tracked.contains("packages/app/dist"));
        assert!(tracked.contains("crates/foo/src/target"));
        assert!(!tracked.contains("target"));

        let watch_roots = vec![repo.join(".git")];
        let make_modify = |path: PathBuf| Event {
            kind: EventKind::Modify(ModifyKind::Any),
            paths: vec![path],
            attrs: Default::default(),
        };
        assert!(should_trigger_watch_refresh(
            &watch_roots,
            Some(&repo),
            &tracked,
            &make_modify(repo.join("build").join("config.ts")),
        ));
        assert!(should_trigger_watch_refresh(
            &watch_roots,
            Some(&repo),
            &tracked,
            &make_modify(
                repo.join("packages")
                    .join("app")
                    .join("dist")
                    .join("index.d.ts")
            ),
        ));
        assert!(should_trigger_watch_refresh(
            &watch_roots,
            Some(&repo),
            &tracked,
            &make_modify(
                repo.join("crates")
                    .join("foo")
                    .join("src")
                    .join("target")
                    .join("arch.rs")
            ),
        ));
        // Untracked root `target/debug/pamu` and `build/node_modules/x.js` must remain ignored.
        assert!(!should_trigger_watch_refresh(
            &watch_roots,
            Some(&repo),
            &tracked,
            &make_modify(repo.join("target").join("debug").join("pamu")),
        ));
        assert!(!should_trigger_watch_refresh(
            &watch_roots,
            Some(&repo),
            &tracked,
            &make_modify(
                repo.join("build")
                    .join("node_modules")
                    .join("pkg")
                    .join("a.js")
            ),
        ));

        // Explicit bound test: 513 distinct tracked `build` directories are capped at MAX_TRACKED_BUILD_DIRS (512).
        let over_limit = (0..=MAX_TRACKED_BUILD_DIRS)
            .map(|idx| format!("pkg-{idx}/build/file.ts"))
            .collect::<Vec<_>>()
            .join("\0");
        let bounded = parse_tracked_build_dirs(&over_limit);
        assert_eq!(bounded.len(), MAX_TRACKED_BUILD_DIRS);
    }

    /// Verifies Git watcher prefix matching normalizes `\\?\UNC\wsl.localhost\...` roots
    /// against `\\wsl.localhost\...` watch event paths so `.lock` and `node_modules` noise are filtered.
    #[test]
    fn watcher_filters_wsl_unc_extended_roots_against_standard_unc_events() {
        use std::collections::HashSet;
        use std::path::PathBuf;

        use notify_debouncer_full::notify::{Event, EventKind, event::ModifyKind};

        use crate::git::watcher::should_trigger_watch_refresh;

        let make_modify = |path: &str| Event {
            kind: EventKind::Modify(ModifyKind::Any),
            paths: vec![PathBuf::from(path)],
            attrs: Default::default(),
        };

        let watch_roots = vec![PathBuf::from(r"\\?\UNC\wsl.localhost\Ubuntu\repo\.git")];
        let wt_root = PathBuf::from(r"\\?\UNC\wsl.localhost\Ubuntu\repo");
        let tracked = HashSet::new();

        assert!(!should_trigger_watch_refresh(
            &watch_roots,
            Some(&wt_root),
            &tracked,
            &make_modify(r"\\wsl.localhost\Ubuntu\repo\.git\index.lock"),
        ));
        assert!(should_trigger_watch_refresh(
            &watch_roots,
            Some(&wt_root),
            &tracked,
            &make_modify(r"\\wsl.localhost\Ubuntu\repo\.git\HEAD"),
        ));
        assert!(!should_trigger_watch_refresh(
            &watch_roots,
            Some(&wt_root),
            &tracked,
            &make_modify(r"\\wsl.localhost\Ubuntu\repo\node_modules\pkg\index.js"),
        ));
        assert!(should_trigger_watch_refresh(
            &watch_roots,
            Some(&wt_root),
            &tracked,
            &make_modify(r"\\wsl.localhost\Ubuntu\repo\src\main.rs"),
        ));
    }

    /// Verifies PR target-remote matching and push preview forge inference resolve custom
    /// `~/.ssh/config` host aliases asynchronously instead of falling back to `origin`/`Unknown`.
    #[tokio::test]
    async fn pr_context_and_push_preview_resolve_ssh_host_aliases_async() {
        use std::sync::Arc;

        use crate::git_delivery::{
            GitPushPreviewRequest, ParsedRemoteRepository, PullRequestForgeKind,
            parse_remote_repository,
        };
        use crate::workspace::ExecutionRoot;

        use super::super::{
            remote::{preview_workspace_push, resolve_push_preview_forge_kind_with},
            remote_status::{
                finish_local_pr_git_context, prepare_local_pr_git_context,
                resolve_pr_target_remote_with,
            },
        };

        let root = tempfile::tempdir().unwrap();
        let repo = root.path().join("alias-fork");
        fs::create_dir_all(&repo).unwrap();
        run_git(&repo, &["init", "-b", "main"]);
        run_git(&repo, &["config", "user.name", "Pamu Tester"]);
        run_git(&repo, &["config", "user.email", "tester@pamu.local"]);
        fs::write(repo.join("README.md"), "base\n").unwrap();
        run_git(&repo, &["add", "README.md"]);
        run_git(&repo, &["commit", "-m", "initial commit"]);
        run_git(&repo, &["update-ref", "refs/remotes/upstream/main", "HEAD"]);
        run_git(
            &repo,
            &["remote", "add", "origin", "git@work-gh:fork/pamu.git"],
        );
        run_git(
            &repo,
            &[
                "remote",
                "add",
                "upstream",
                "https://github.com/org/pamu.git",
            ],
        );
        run_git(&repo, &["checkout", "-b", "feat/ssh-alias"]);
        fs::write(repo.join("feature.txt"), "hello\n").unwrap();
        run_git(&repo, &["add", "feature.txt"]);
        run_git(&repo, &["commit", "-m", "feat: add ssh alias test"]);

        let cli = Arc::new(GitCli::default());
        let resolve_with_ssh_alias = |url: String| async move {
            if let Some(rest) = url.strip_prefix("git@work-gh:") {
                return parse_remote_repository(&format!("git@github.com:{rest}"));
            }
            if let Some(rest) = url.strip_prefix("git@work-gl:") {
                return parse_remote_repository(&format!("git@gitlab.com:{rest}"));
            }
            parse_remote_repository(&url)
        };

        // Confirm sync parsing alone cannot match `work-gh` against `github.com`.
        let cli_a = Arc::clone(&cli);
        let repo_a = repo.clone();
        let prelim_sync = tokio::task::spawn_blocking(move || {
            prepare_local_pr_git_context(&cli_a, repo_a, None).unwrap()
        })
        .await
        .unwrap();
        let target_without_alias = resolve_pr_target_remote_with(&prelim_sync, |url| async move {
            let parsed: Option<ParsedRemoteRepository> = parse_remote_repository(&url);
            parsed
        })
        .await;
        assert_eq!(target_without_alias.as_deref(), Some("origin"));

        // With async SSH alias resolution, `origin` (`work-gh` -> `github.com`) matches `upstream`.
        let cli_b = Arc::clone(&cli);
        let repo_b = repo.clone();
        let prelim_async = tokio::task::spawn_blocking(move || {
            prepare_local_pr_git_context(&cli_b, repo_b, None).unwrap()
        })
        .await
        .unwrap();
        let target_with_alias =
            resolve_pr_target_remote_with(&prelim_async, resolve_with_ssh_alias).await;
        assert_eq!(target_with_alias.as_deref(), Some("upstream"));
        let cli_c = Arc::clone(&cli);
        let ctx = tokio::task::spawn_blocking(move || {
            finish_local_pr_git_context(&cli_c, prelim_async, target_with_alias)
        })
        .await
        .unwrap();
        assert_eq!(ctx.pr_target_remote.as_deref(), Some("upstream"));
        assert_eq!(
            ctx.pr_target_remote_url.as_deref(),
            Some("https://github.com/org/pamu.git")
        );
        assert_eq!(ctx.commits_since_base.len(), 1);

        // Push preview draft carries raw URLs and resolves `work-gh` -> `GitHub` asynchronously.
        let cli_d = Arc::clone(&cli);
        let repo_d = repo.clone();
        let draft = tokio::task::spawn_blocking(move || {
            preview_workspace_push(&cli_d, &repo_d, None).unwrap()
        })
        .await
        .unwrap();
        assert!(draft.preview.available);
        assert_eq!(draft.preview.forge_kind, PullRequestForgeKind::Unknown);
        assert_eq!(
            draft.raw_remote_url.as_deref(),
            Some("git@work-gh:fork/pamu.git")
        );
        let resolved_forge = resolve_push_preview_forge_kind_with(
            draft.raw_remote_url.as_deref(),
            draft.raw_fetch_url.as_deref(),
            draft.preview.forge_kind,
            resolve_with_ssh_alias,
        )
        .await;
        assert_eq!(resolved_forge, PullRequestForgeKind::GitHub);

        // When push URL is unmapped but fetch URL uses an SSH alias, fall back to fetch URL.
        run_git(
            &repo,
            &["remote", "set-url", "origin", "git@work-gl:team/pamu.git"],
        );
        run_git(
            &repo,
            &[
                "remote",
                "set-url",
                "--push",
                "origin",
                "git@unmapped-push:team/pamu.git",
            ],
        );
        let cli_e = Arc::clone(&cli);
        let repo_e = repo.clone();
        let fallback_draft = tokio::task::spawn_blocking(move || {
            preview_workspace_push(&cli_e, &repo_e, None).unwrap()
        })
        .await
        .unwrap();
        assert_eq!(
            fallback_draft.raw_remote_url.as_deref(),
            Some("git@unmapped-push:team/pamu.git")
        );
        assert_eq!(
            fallback_draft.raw_fetch_url.as_deref(),
            Some("git@work-gl:team/pamu.git")
        );
        let fallback_forge = resolve_push_preview_forge_kind_with(
            fallback_draft.raw_remote_url.as_deref(),
            fallback_draft.raw_fetch_url.as_deref(),
            fallback_draft.preview.forge_kind,
            resolve_with_ssh_alias,
        )
        .await;
        assert_eq!(fallback_forge, PullRequestForgeKind::GitLab);

        // End-to-end async `GitService::preview_git_push` and `collect_pr_git_context` succeed on SSH remotes.
        run_git(
            &repo,
            &[
                "remote",
                "set-url",
                "--delete",
                "--push",
                "origin",
                "git@unmapped-push:team/pamu.git",
            ],
        );
        run_git(
            &repo,
            &[
                "remote",
                "set-url",
                "origin",
                "git@github.com-work:fork/pamu.git",
            ],
        );
        let (services, ws_id) = open_services_with_workspace(root.path(), &repo).await;
        let preview = services
            .git
            .preview_git_push(GitPushPreviewRequest {
                workspace_id: ws_id,
                worktree_path: None,
                remote_override: None,
            })
            .await
            .unwrap();
        assert!(preview.available);
        assert_eq!(preview.forge_kind, PullRequestForgeKind::GitHub);
        let (_, pr_ctx_res) = services
            .git
            .collect_pr_git_context(ExecutionRoot::new(ws_id, None), None)
            .await
            .unwrap();
        let pr_ctx = pr_ctx_res.unwrap();
        assert_eq!(pr_ctx.pr_target_remote.as_deref(), Some("upstream"));
    }
}
