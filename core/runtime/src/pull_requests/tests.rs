//! Unit tests for remote URL parsing, credential redaction, compare URL generation,
//! CI check deduplication/rollup/sorting, `gh` CLI JSON/text parsing, and bounded subprocess execution.
#![expect(
    clippy::disallowed_methods,
    reason = "test fixtures and platform command wrappers invoke std::process::Command directly"
)]
#![expect(
    clippy::too_many_lines,
    reason = "test suites and Tauri IPC builder assemble long declarative fixtures or registrations"
)]

use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use pamu_provider_api::redaction::{UrlRedactionPolicy, redact_url};

use crate::{CommandFailureCode, PullRequestError, RuntimeError};

use super::{
    GhBinaryPolicy, GhCliRunner, PullRequestCheck, PullRequestCheckGroup, PullRequestCheckStatus,
    PullRequestChecksState, PullRequestForgeKind, PullRequestMergeability,
    PullRequestReviewDecision, PullRequestReviewerState, PullRequestState, RawPullRequestCheck,
    build_compare_url, check_group_for_status, classify_gh_cli_failure, dedupe_and_sort_checks,
    parse_gh_auth_status_json, parse_gh_auth_status_text, parse_gh_pr_list_json,
    parse_gh_pr_view_json, parse_gh_version_output, parse_remote_repository, rollup_check_statuses,
};

/// Verifies HTTPS, SSH, SCP, port-bearing, and GitHub SSH-alias remote URLs parse accurately while local paths fail safely.
#[test]
fn parses_remote_urls_across_forges_and_rejects_local_paths() {
    let https = parse_remote_repository("https://github.com/Buktal/pamu.git").unwrap();
    assert_eq!(https.host, "github.com");
    assert_eq!(https.repository_key, "Buktal/pamu");
    assert_eq!(https.forge_kind, PullRequestForgeKind::GitHub);

    let scp = parse_remote_repository("git@github.com:Buktal/pamu.git").unwrap();
    assert_eq!(scp, https);

    let ssh_alias = parse_remote_repository("git@github.com-work:Buktal/pamu.git").unwrap();
    assert_eq!(ssh_alias.host, "github.com");
    assert_eq!(ssh_alias.forge_kind, PullRequestForgeKind::GitHub);

    let ssh_scheme =
        parse_remote_repository("ssh://git@gitlab.example.com:2222/team/sub/service.git").unwrap();
    assert_eq!(ssh_scheme.host, "gitlab.example.com");
    assert_eq!(ssh_scheme.repository_key, "team/sub/service");
    assert_eq!(ssh_scheme.forge_kind, PullRequestForgeKind::GitLab);

    let ported_gitlab =
        parse_remote_repository("https://gitlab.example.com:8443/team/sub/service.git").unwrap();
    assert_eq!(ported_gitlab.host, "gitlab.example.com:8443");
    assert_eq!(ported_gitlab.repository_key, "team/sub/service");
    assert_eq!(ported_gitlab.forge_kind, PullRequestForgeKind::GitLab);

    let default_port_gitlab =
        parse_remote_repository("https://gitlab.com:443/team/sub/service.git").unwrap();
    assert_eq!(default_port_gitlab.host, "gitlab.com");
    assert_eq!(default_port_gitlab.forge_kind, PullRequestForgeKind::GitLab);

    let ported_custom =
        parse_remote_repository("https://code.corp.internal:8443/org/sub/app.git").unwrap();
    assert_eq!(ported_custom.host, "code.corp.internal:8443");
    assert_eq!(ported_custom.repository_key, "org/sub/app");
    assert_eq!(ported_custom.forge_kind, PullRequestForgeKind::Unknown);

    let gitea = parse_remote_repository("https://codeberg.org/alice/demo").unwrap();
    assert_eq!(gitea.forge_kind, PullRequestForgeKind::Gitea);

    let bitbucket = parse_remote_repository("git@bitbucket.org:org/repo.git").unwrap();
    assert_eq!(bitbucket.forge_kind, PullRequestForgeKind::Bitbucket);

    let ghe = parse_remote_repository("https://ghe.corp.internal/org/repo.git").unwrap();
    assert_eq!(ghe.host, "ghe.corp.internal");
    assert_eq!(ghe.forge_kind, PullRequestForgeKind::Unknown);

    assert!(parse_remote_repository(r"C:\Repos\pamu.git").is_none());
    assert!(parse_remote_repository("D:/Repos/bare.git").is_none());
    assert!(parse_remote_repository("/tmp/local-bare.git").is_none());
    assert!(parse_remote_repository("./relative/repo").is_none());
}

/// Verifies compare/new-PR browser URLs are constructed with percent-encoded branch names per forge.
#[test]
fn builds_compare_urls_for_github_gitlab_gitea_and_bitbucket() {
    let gh = parse_remote_repository("git@github.com:Buktal/pamu.git").unwrap();
    assert_eq!(
        build_compare_url(&gh, Some("main"), "feat/git delivery").as_deref(),
        Some("https://github.com/Buktal/pamu/compare/main...feat/git%20delivery?expand=1")
    );

    let gl = parse_remote_repository("https://gitlab.com/org/sub/app.git").unwrap();
    assert_eq!(
        build_compare_url(&gl, Some("main"), "feat/pr").as_deref(),
        Some(
            "https://gitlab.com/org/sub/app/-/merge_requests/new?merge_request%5Bsource_branch%5D=feat%2Fpr&merge_request%5Btarget_branch%5D=main"
        )
    );

    let gitea = parse_remote_repository("https://codeberg.org/alice/demo.git").unwrap();
    assert_eq!(
        build_compare_url(&gitea, Some("main"), "fix/bug").as_deref(),
        Some("https://codeberg.org/alice/demo/compare/main...fix/bug")
    );

    let bb = parse_remote_repository("https://bitbucket.org/org/repo.git").unwrap();
    assert_eq!(
        build_compare_url(&bb, Some("main"), "feat/x").as_deref(),
        Some("https://bitbucket.org/org/repo/pull-requests/new?source=feat%2Fx&dest=main")
    );
}

/// Verifies embedded credentials in HTTP(S)/SSH URLs are redacted across standalone URLs and stderr prose
/// while leaving credential-free HTTPS and standard `ssh://git@` URLs intact.
#[test]
fn redacts_embedded_credentials_in_urls_and_multiline_stderr() {
    assert_eq!(
        redact_url(
            "https://ghp_secretToken123@github.com/Buktal/pamu.git",
            UrlRedactionPolicy::GitRemote,
        ),
        "https://[REDACTED]@github.com/Buktal/pamu.git"
    );
    assert_eq!(
        redact_url(
            "https://alice:s3cr3t!@github.com/Buktal/pamu.git",
            UrlRedactionPolicy::GitRemote,
        ),
        "https://[REDACTED]@github.com/Buktal/pamu.git"
    );
    assert_eq!(
        redact_url(
            "remote: Invalid username or token.\nfatal: Authentication failed for 'https://x-access-token:ghs_abc999@github.com/Buktal/pamu.git/'",
            UrlRedactionPolicy::GitRemote,
        ),
        "remote: Invalid username or token.\nfatal: Authentication failed for 'https://[REDACTED]@github.com/Buktal/pamu.git/'"
    );
    assert_eq!(
        redact_url(
            "ssh://alice:topsecret@git.example.com:22/org/repo.git",
            UrlRedactionPolicy::GitRemote,
        ),
        "ssh://[REDACTED]@git.example.com:22/org/repo.git"
    );
    // Clean URLs without embedded secrets remain readable.
    assert_eq!(
        redact_url(
            "https://github.com/Buktal/pamu.git",
            UrlRedactionPolicy::GitRemote,
        ),
        "https://github.com/Buktal/pamu.git"
    );
    assert_eq!(
        redact_url(
            "ssh://git@github.com/Buktal/pamu.git",
            UrlRedactionPolicy::GitRemote,
        ),
        "ssh://git@github.com/Buktal/pamu.git"
    );
}

/// Verifies CI check deduplication keeps only the latest rerun per `(workflowName, name)`,
/// disambiguates duplicate job names across different workflows, rolls up states, and sorts attention-first.
#[test]
fn dedupes_reruns_rolls_up_status_and_sorts_checks_attention_first() {
    let make_raw = |name: &str,
                    workflow: Option<&str>,
                    status: PullRequestCheckStatus,
                    ts: Option<&str>,
                    seq: usize| RawPullRequestCheck {
        check: PullRequestCheck {
            name: name.to_string(),
            workflow_name: workflow.map(str::to_string),
            status,
            group: check_group_for_status(status),
            description: None,
            details_url: None,
            is_required: false,
            started_at: ts.map(str::to_string),
            completed_at: ts.map(str::to_string),
        },
        workflow_name: workflow.map(str::to_string),
        timestamp: ts.map(str::to_string),
        sequence: seq,
    };

    let deduped = dedupe_and_sort_checks(vec![
        // Earlier failure rerun superseded by later success in the same workflow.
        make_raw(
            "test",
            Some("CI"),
            PullRequestCheckStatus::Failure,
            Some("2026-12-01T10:00:00Z"),
            0,
        ),
        make_raw(
            "test",
            Some("CI"),
            PullRequestCheckStatus::Success,
            Some("2026-12-01T10:05:00Z"),
            1,
        ),
        // Same job name `"test"` in a second workflow must NOT collide and gets disambiguated.
        make_raw(
            "test",
            Some("Release"),
            PullRequestCheckStatus::InProgress,
            Some("2026-12-01T10:06:00Z"),
            2,
        ),
        // Attention check should sort first.
        make_raw(
            "lint",
            Some("CI"),
            PullRequestCheckStatus::Failure,
            Some("2026-12-01T10:04:00Z"),
            3,
        ),
        // Equal-second timestamp tie breaks by sequence order.
        make_raw(
            "build",
            Some("CI"),
            PullRequestCheckStatus::Pending,
            Some("2026-12-01T10:01:00Z"),
            4,
        ),
        make_raw(
            "build",
            Some("CI"),
            PullRequestCheckStatus::Skipped,
            Some("2026-12-01T10:01:00Z"),
            5,
        ),
    ]);

    assert_eq!(deduped.len(), 4);
    assert_eq!(deduped[0].name, "lint");
    assert_eq!(deduped[0].group, PullRequestCheckGroup::Attention);
    assert_eq!(deduped[1].name, "Release / test");
    assert_eq!(deduped[1].group, PullRequestCheckGroup::Running);
    assert_eq!(deduped[2].name, "CI / test");
    assert_eq!(deduped[2].status, PullRequestCheckStatus::Success);
    assert_eq!(deduped[2].group, PullRequestCheckGroup::Completed);
    assert_eq!(deduped[3].name, "build");
    assert_eq!(deduped[3].status, PullRequestCheckStatus::Skipped);

    assert_eq!(rollup_check_statuses(&[]), PullRequestChecksState::None);
    assert_eq!(
        rollup_check_statuses(&[
            PullRequestCheckStatus::Success,
            PullRequestCheckStatus::Skipped
        ]),
        PullRequestChecksState::Passing
    );
    assert_eq!(
        rollup_check_statuses(&[
            PullRequestCheckStatus::Success,
            PullRequestCheckStatus::InProgress
        ]),
        PullRequestChecksState::Pending
    );
    assert_eq!(
        rollup_check_statuses(&[
            PullRequestCheckStatus::InProgress,
            PullRequestCheckStatus::TimedOut
        ]),
        PullRequestChecksState::Failing
    );
}

/// Verifies `gh --version` and both JSON and plain-text `gh auth status` parsers extract accounts and hosts.
#[test]
fn parses_gh_version_and_auth_status_json_and_text() {
    assert_eq!(
        parse_gh_version_output("gh version 2.67.0 (2025-02-11)\nhttps://github.com/cli/cli")
            .as_deref(),
        Some("2.67.0")
    );

    let json = r#"{
        "hosts": {
            "github.com": [
                {"state": "success", "active": false, "host": "github.com", "login": "old-user"},
                {"state": "success", "active": true, "host": "github.com", "login": "Buktal"}
            ],
            "ghe.corp.example": [
                {"state": "success", "active": true, "host": "ghe.corp.example", "login": "corp-dev"}
            ]
        }
    }"#;
    let status = parse_gh_auth_status_json(json).unwrap();
    assert_eq!(
        status
            .active_account_for_host("github.com")
            .map(|acc| acc.login.as_str()),
        Some("Buktal")
    );
    let hosts = status.authenticated_hosts();
    assert!(hosts.contains(&"github.com".to_string()));
    assert!(hosts.contains(&"ghe.corp.example".to_string()));

    let text = "github.com\n  ✓ Logged in to github.com account Buktal (keyring)\n  - Active account: true\n";
    let text_status = parse_gh_auth_status_text(text);
    assert_eq!(
        text_status
            .active_account_for_host("github.com")
            .map(|acc| acc.login.as_str()),
        Some("Buktal")
    );
}

/// Verifies `gh pr view` and `gh pr list` JSON parsers hydrate reviews, deduplicated checks, and metadata.
#[test]
fn parses_gh_pr_view_and_list_json_with_checks_and_reviews() {
    let view_json = r#"{
        "number": 42,
        "url": "https://github.com/Buktal/pamu/pull/42",
        "title": "feat: add remote delivery",
        "state": "OPEN",
        "isDraft": false,
        "baseRefName": "main",
        "headRefName": "feat/remote-delivery",
        "author": {"login": "Buktal"},
        "reviewDecision": "APPROVED",
        "reviews": [
            {"author": {"login": "alice", "name": "Alice"}, "state": "COMMENTED", "submittedAt": "2026-12-01T08:00:00Z"},
            {"author": {"login": "alice", "name": "Alice"}, "state": "APPROVED", "submittedAt": "2026-12-01T09:00:00Z"}
        ],
        "statusCheckRollup": [
            {"name": "ci-test", "workflowName": "CI", "status": "COMPLETED", "conclusion": "FAILURE", "completedAt": "2026-12-01T08:10:00Z"},
            {"name": "ci-test", "workflowName": "CI", "status": "COMPLETED", "conclusion": "SUCCESS", "completedAt": "2026-12-01T08:20:00Z", "detailsUrl": "https://github.com/Buktal/pamu/actions/runs/2"},
            {"context": "codecov/patch", "state": "PENDING", "description": "Waiting for coverage", "targetUrl": "https://codecov.io/gh/Buktal/pamu"}
        ],
        "mergeable": "MERGEABLE",
        "mergeStateStatus": "CLEAN",
        "additions": 120,
        "deletions": 15,
        "changedFiles": 6,
        "updatedAt": "2026-12-01T09:05:00Z"
    }"#;

    let pr =
        parse_gh_pr_view_json("github.com", "Buktal/pamu", view_json, 1_764_580_000_000).unwrap();
    assert_eq!(pr.number, 42);
    assert_eq!(pr.state, PullRequestState::Open);
    assert!(!pr.is_draft);
    assert_eq!(pr.review_decision, PullRequestReviewDecision::Approved);
    assert_eq!(pr.mergeability, PullRequestMergeability::Mergeable);
    assert_eq!(pr.reviewers.len(), 1);
    assert_eq!(pr.reviewers[0].login, "alice");
    assert_eq!(pr.reviewers[0].state, PullRequestReviewerState::Approved);
    // Reruns deduped (`ci-test` is now Success), `codecov/patch` is Pending -> rollup Pending, sorted Running before Completed.
    assert_eq!(pr.checks_state, PullRequestChecksState::Pending);
    assert_eq!(pr.checks.len(), 2);
    assert_eq!(pr.checks[0].name, "codecov/patch");
    assert_eq!(pr.checks[0].group, PullRequestCheckGroup::Running);
    assert_eq!(pr.checks[1].name, "ci-test");
    assert_eq!(pr.checks[1].status, PullRequestCheckStatus::Success);

    let list_json = format!("[{view_json}]");
    let listed =
        parse_gh_pr_list_json("github.com", "Buktal/pamu", &list_json, 1_764_580_000_000).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].number, 42);
}

/// Verifies `classify_gh_cli_failure` maps auth/permission failures and strips URL secrets.
#[test]
fn classifies_gh_cli_failures_and_redacts_stderr() {
    assert!(matches!(
        classify_gh_cli_failure("To get started with GitHub CLI, please run: gh auth login"),
        PullRequestError::GhUnauthenticated
    ));
    assert!(matches!(
        classify_gh_cli_failure("HTTP 403: Resource not accessible by integration"),
        PullRequestError::PermissionDenied
    ));
    let other = classify_gh_cli_failure(
        "failed calling https://ghp_leak999@github.com/Buktal/pamu: unexpected 502",
    );
    match other {
        PullRequestError::CommandFailed(msg) => {
            assert!(!msg.contains("ghp_leak999"));
            assert!(msg.contains("[REDACTED]@github.com"));
        }
        other => panic!("expected CommandFailed, got {other:?}"),
    }
}

/// Verifies `GhCliRunner` enforces `Disabled` binary policy, concurrency cap, and timeout reclamation.
#[tokio::test]
async fn gh_cli_runner_enforces_disabled_policy_timeout_and_concurrency_cap() {
    let disabled = GhCliRunner::new(GhBinaryPolicy::Disabled);
    let err = disabled
        .run(None, &["--version"])
        .await
        .expect_err("disabled gh must return GhNotInstalled");
    assert_eq!(err.code(), CommandFailureCode::PullRequestGhNotInstalled);

    // Use the host shell binary to verify timeout reclamation and semaphore concurrency without external `gh`.
    let (shell, sleep_args): (std::path::PathBuf, Vec<&str>) = if cfg!(windows) {
        (
            std::path::PathBuf::from(r"C:\Windows\System32\cmd.exe"),
            vec!["/C", "ping -n 6 127.0.0.1 >NUL"],
        )
    } else {
        (std::path::PathBuf::from("/bin/sh"), vec!["-c", "sleep 5"])
    };

    let fast_timeout = GhCliRunner::with_bounds(
        GhBinaryPolicy::Custom(shell.clone()),
        2,
        Duration::from_millis(150),
    );
    let timeout_err = fast_timeout
        .run(None, &sleep_args)
        .await
        .expect_err("slow child must time out and be reclaimed");
    assert!(matches!(
        timeout_err,
        RuntimeError::PullRequest(PullRequestError::Timeout(_))
    ));
    assert_eq!(timeout_err.code(), CommandFailureCode::PullRequestTimeout);

    // Verify semaphore bounds concurrent runs cleanly (4 tasks with cap 2 all succeed).
    let echo_args: Vec<&str> = if cfg!(windows) {
        vec!["/C", "echo ok"]
    } else {
        vec!["-c", "echo ok"]
    };
    let bounded = Arc::new(GhCliRunner::with_bounds(
        GhBinaryPolicy::Custom(shell),
        2,
        Duration::from_secs(5),
    ));
    let completed = Arc::new(AtomicUsize::new(0));
    let mut handles = Vec::new();
    for _ in 0..4 {
        let runner = Arc::clone(&bounded);
        let done = Arc::clone(&completed);
        let args: Vec<String> = echo_args.iter().map(|s| (*s).to_string()).collect();
        handles.push(tokio::spawn(async move {
            let refs: Vec<&str> = args.iter().map(String::as_str).collect();
            let out = runner.run(None, &refs).await.unwrap();
            assert!(out.succeeded());
            assert!(out.stdout.contains("ok"));
            done.fetch_add(1, Ordering::Relaxed);
        }));
    }
    for handle in handles {
        handle.await.unwrap();
    }
    assert_eq!(completed.load(Ordering::Relaxed), 4);
}

mod service_and_cache_tests {
    use std::{
        fs,
        path::Path,
        process::Command,
        sync::{
            Arc, Mutex as StdMutex,
            atomic::{AtomicI64, AtomicUsize, Ordering},
        },
        time::Duration,
    };

    use pamu_provider_api::{
        ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderDescription,
        ProviderError, ProviderFuture, ProviderLaunchSpec, ProviderSession, ProviderStatus,
        ResolvedProviderLaunch, SessionContext,
    };
    use tokio::sync::Notify;

    /// Minimal test `ProviderAdapter` allowing `AgentRuntime::create_thread` in PR service tests.
    struct DummyProvider;

    impl ProviderAdapter for DummyProvider {
        /// Returns static metadata for the PR test fixture provider.
        fn description(&self) -> ProviderDescription {
            ProviderDescription {
                id: "pr-test-provider",
                name: "PR Test Provider",
                supports_server_url: false,
                capabilities: ProviderCapabilities::default(),
            }
        }

        /// Reports the fixture provider as authenticated.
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

        /// Stub connect (unused by PR service tests).
        fn connect(
            &self,
            _context: SessionContext,
        ) -> ProviderFuture<Result<ProviderSession, ProviderError>> {
            Box::pin(async { Err(ProviderError::ConnectionFailed("unused".into())) })
        }
    }

    use crate::{
        CommandFailureCode, PullRequestError, RuntimeError, RuntimeServicesOptions,
        model::CreateThread,
        pull_requests::{
            BranchPullRequestStatusRequest, CreateProviderPullRequestParams,
            CreatePullRequestOutcome, CreatePullRequestRequest, GitDeliveryKind,
            PR_CACHE_MAX_ENTRIES, PR_CACHE_TTL_MS, PR_FAILURE_BACKOFF_BASE_MS,
            PR_FAILURE_BACKOFF_MAX_MS, PreparePullRequestRequest, ProviderAuthProbe,
            PullRequestBranchRef, PullRequestCache, PullRequestCacheKey, PullRequestCacheLookup,
            PullRequestChecksState, PullRequestForgeKind, PullRequestLinkSource,
            PullRequestLinkedThreadsRequest, PullRequestMergeability, PullRequestProvider,
            PullRequestProviderFuture, PullRequestReviewDecision, PullRequestService,
            PullRequestSnapshot, PullRequestState, PullRequestUnavailableReason,
            compute_pr_failure_backoff_ms,
        },
    };

    /// Runs a host `git` command in `dir` and panics on failure.
    fn run_git(dir: &Path, args: &[&str]) {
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
    }

    /// Builds a sample `PullRequestSnapshot` for deterministic service/cache assertions.
    fn sample_snapshot(
        number: u64,
        head_branch: &str,
        base_branch: &str,
        draft: bool,
    ) -> PullRequestSnapshot {
        PullRequestSnapshot {
            forge_kind: PullRequestForgeKind::GitHub,
            host: "github.com".into(),
            repository_key: "Buktal/pamu".into(),
            number,
            url: format!("https://github.com/Buktal/pamu/pull/{number}"),
            title: format!("PR #{number} for {head_branch}"),
            state: if draft {
                PullRequestState::Draft
            } else {
                PullRequestState::Open
            },
            is_draft: draft,
            head_branch: head_branch.into(),
            head_owner: None,
            is_cross_repository: Some(false),
            base_branch: base_branch.into(),
            author_login: Some("buktal".into()),
            review_decision: PullRequestReviewDecision::Approved,
            reviewers: Vec::new(),
            checks_state: PullRequestChecksState::Passing,
            checks: Vec::new(),
            mergeability: PullRequestMergeability::Mergeable,
            merge_state_status: Some("CLEAN".into()),
            additions: 12,
            deletions: 3,
            changed_files: 2,
            updated_at: "2026-12-03T10:00:00Z".into(),
            fetched_at: 1_000_000,
        }
    }

    /// Programmable in-memory `PullRequestProvider` for deterministic network-free service tests.
    struct FakePullRequestProvider {
        auth_probe: StdMutex<ProviderAuthProbe>,
        open_pr: StdMutex<Option<PullRequestSnapshot>>,
        branch_pr_result: StdMutex<Result<Option<PullRequestSnapshot>, &'static str>>,
        create_error: StdMutex<Option<&'static str>>,
        probe_auth_calls: AtomicUsize,
        find_branch_calls: AtomicUsize,
        create_calls: AtomicUsize,
        last_branch_query: StdMutex<Option<(Option<String>, bool)>>,
        block_create: StdMutex<Option<(Arc<Notify>, Arc<Notify>)>>,
    }

    impl Default for FakePullRequestProvider {
        /// Builds an authenticated GitHub fake provider returning no PR until configured.
        fn default() -> Self {
            Self {
                auth_probe: StdMutex::new(ProviderAuthProbe {
                    installed: true,
                    version: Some("2.67.0".into()),
                    authenticated: true,
                    account: Some("buktal".into()),
                    claimed_hosts: vec!["github.com".into()],
                }),
                open_pr: StdMutex::new(None),
                branch_pr_result: StdMutex::new(Ok(None)),
                create_error: StdMutex::new(None),
                probe_auth_calls: AtomicUsize::new(0),
                find_branch_calls: AtomicUsize::new(0),
                create_calls: AtomicUsize::new(0),
                last_branch_query: StdMutex::new(None),
                block_create: StdMutex::new(None),
            }
        }
    }

    impl PullRequestProvider for FakePullRequestProvider {
        /// Tracks call counts and returns the configured auth probe state.
        fn probe_auth<'a>(
            &'a self,
            _host: &'a str,
        ) -> PullRequestProviderFuture<'a, Result<ProviderAuthProbe, RuntimeError>> {
            self.probe_auth_calls.fetch_add(1, Ordering::SeqCst);
            let probe = self.auth_probe.lock().unwrap().clone();
            Box::pin(async move { Ok(probe) })
        }

        /// Returns the configured open PR snapshot, if any.
        fn find_open_pull_request<'a>(
            &'a self,
            branch: PullRequestBranchRef<'a>,
        ) -> PullRequestProviderFuture<'a, Result<Option<PullRequestSnapshot>, RuntimeError>>
        {
            *self.last_branch_query.lock().unwrap() = Some((
                branch.head_owner.map(str::to_string),
                branch.is_cross_repository,
            ));
            let open = self.open_pr.lock().unwrap().clone();
            Box::pin(async move { Ok(open) })
        }

        /// Tracks call counts and returns the configured branch PR lookup outcome.
        fn find_branch_pull_request<'a>(
            &'a self,
            branch: PullRequestBranchRef<'a>,
        ) -> PullRequestProviderFuture<'a, Result<Option<PullRequestSnapshot>, RuntimeError>>
        {
            self.find_branch_calls.fetch_add(1, Ordering::SeqCst);
            *self.last_branch_query.lock().unwrap() = Some((
                branch.head_owner.map(str::to_string),
                branch.is_cross_repository,
            ));
            let outcome = self.branch_pr_result.lock().unwrap().clone();
            Box::pin(async move {
                match outcome {
                    Ok(snapshot) => Ok(snapshot),
                    Err("timeout") => Err(RuntimeError::PullRequest(PullRequestError::Timeout(
                        "simulated gh timeout".into(),
                    ))),
                    Err("unauth") => Err(RuntimeError::PullRequest(
                        PullRequestError::GhUnauthenticated,
                    )),
                    Err(other) => Err(RuntimeError::PullRequest(PullRequestError::CommandFailed(
                        other.into(),
                    ))),
                }
            })
        }

        /// Returns the open PR snapshot when queried by number.
        fn view_pull_request<'a>(
            &'a self,
            _host: &'a str,
            _repository_key: &'a str,
            pr_number: u64,
        ) -> PullRequestProviderFuture<'a, Result<PullRequestSnapshot, RuntimeError>> {
            let snap = self
                .open_pr
                .lock()
                .unwrap()
                .clone()
                .unwrap_or_else(|| sample_snapshot(pr_number, "feat/demo", "main", false));
            Box::pin(async move { Ok(snap) })
        }

        /// Simulates PR creation (with optional synchronization barrier for exit-summary assertions).
        fn create_pull_request<'a>(
            &'a self,
            params: CreateProviderPullRequestParams,
        ) -> PullRequestProviderFuture<'a, Result<PullRequestSnapshot, RuntimeError>> {
            self.create_calls.fetch_add(1, Ordering::SeqCst);
            let gate = self.block_create.lock().unwrap().clone();
            let err_kind = *self.create_error.lock().unwrap();
            Box::pin(async move {
                if let Some((entered, release)) = gate {
                    entered.notify_one();
                    release.notified().await;
                }
                if let Some(code) = err_kind {
                    if code == "already_exists" {
                        let existing =
                            sample_snapshot(77, &params.head_branch, &params.base_branch, false);
                        *self.open_pr.lock().unwrap() = Some(existing);
                        return Err(RuntimeError::PullRequest(PullRequestError::CommandFailed(
                            "a pull request for branch already exists".into(),
                        )));
                    }
                    return Err(RuntimeError::PullRequest(
                        PullRequestError::PermissionDenied,
                    ));
                }
                let mut created =
                    sample_snapshot(88, &params.head_branch, &params.base_branch, params.draft);
                created.title = params.title;
                *self.open_pr.lock().unwrap() = Some(created.clone());
                *self.branch_pr_result.lock().unwrap() = Ok(Some(created.clone()));
                Ok(created)
            })
        }
    }

    /// Initializes a local Git repository from a cross-process shared template pointing `origin` at `remote_url`.
    fn setup_github_repo(remote_url: &str) -> (tempfile::TempDir, std::path::PathBuf) {
        const PLACEHOLDER_URL: &str = "https://placeholder.pamu.local/org/repo.git";
        let root = tempfile::tempdir().unwrap();
        let work = root.path().join("repo");
        crate::tests::git_template::with_shared_git_template(
            "unit-pr-github-v1",
            |staging| {
                let tpl_work = staging.join("repo");
                fs::create_dir_all(&tpl_work).unwrap();
                run_git(&tpl_work, &["init", "-b", "main"]);
                run_git(&tpl_work, &["config", "user.name", "Pamu Tester"]);
                run_git(&tpl_work, &["config", "user.email", "tester@pamu.local"]);
                fs::write(tpl_work.join("README.md"), "base\n").unwrap();
                run_git(&tpl_work, &["add", "."]);
                run_git(&tpl_work, &["commit", "-m", "initial"]);
                run_git(&tpl_work, &["remote", "add", "origin", PLACEHOLDER_URL]);
                run_git(
                    &tpl_work,
                    &["update-ref", "refs/remotes/origin/main", "HEAD"],
                );
                run_git(
                    &tpl_work,
                    &[
                        "symbolic-ref",
                        "refs/remotes/origin/HEAD",
                        "refs/remotes/origin/main",
                    ],
                );
                let _ = fs::remove_dir_all(tpl_work.join(".git").join("hooks"));
            },
            |tpl_dir| {
                crate::tests::git_template::copy_dir_recursive(&tpl_dir.join("repo"), &work);
            },
        );
        let cfg_path = work.join(".git").join("config");
        let cfg = fs::read_to_string(&cfg_path).unwrap();
        fs::write(&cfg_path, cfg.replace(PLACEHOLDER_URL, remote_url)).unwrap();
        (root, work)
    }

    /// Verifies 128/129 LRU eviction, recency refresh, 60s TTL expiration, exponential failure backoff
    /// (60s -> 120s -> 240s -> 480s -> 900s), and targeted invalidation on `PullRequestCache`.
    #[test]
    fn pr_cache_enforces_128_129_lru_eviction_ttl_and_exponential_backoff() {
        let mut cache = PullRequestCache::default();
        let t0 = 1_000_000_i64;

        // Fill exactly 128 entries (boundary ceiling).
        for idx in 1..=PR_CACHE_MAX_ENTRIES {
            let key =
                PullRequestCacheKey::new("github.com", "Buktal/pamu", &format!("branch-{idx}"));
            cache.record_success(
                key,
                Some(sample_snapshot(
                    idx as u64,
                    &format!("branch-{idx}"),
                    "main",
                    false,
                )),
                t0,
            );
        }
        assert_eq!(cache.len(), PR_CACHE_MAX_ENTRIES);

        // Touch `branch-1` so `branch-2` becomes the least recently used entry.
        let key_1 = PullRequestCacheKey::new("github.com", "buktal/pamu", "branch-1");
        let key_2 = PullRequestCacheKey::new("github.com", "buktal/pamu", "branch-2");
        assert!(matches!(
            cache.lookup(&key_1, t0 + 10_000),
            PullRequestCacheLookup::Hit(Some(_))
        ));

        // Insert 129th entry -> evicts `branch-2` while retaining `branch-1` and `branch-129`.
        let key_129 = PullRequestCacheKey::new("github.com", "buktal/pamu", "branch-129");
        cache.record_success(
            key_129.clone(),
            Some(sample_snapshot(129, "branch-129", "main", false)),
            t0 + 10_000,
        );
        assert_eq!(cache.len(), PR_CACHE_MAX_ENTRIES);
        assert_eq!(
            cache.lookup(&key_2, t0 + 10_000),
            PullRequestCacheLookup::Miss
        );
        assert!(matches!(
            cache.lookup(&key_1, t0 + 10_000),
            PullRequestCacheLookup::Hit(Some(_))
        ));
        assert!(matches!(
            cache.lookup(&key_129, t0 + 10_000),
            PullRequestCacheLookup::Hit(Some(_))
        ));

        // 60s TTL expires cleanly right at `t0 + PR_CACHE_TTL_MS`.
        assert_eq!(
            cache.lookup(&key_1, t0 + PR_CACHE_TTL_MS as i64),
            PullRequestCacheLookup::Miss
        );

        // Verify exponential failure backoff progression (60s -> 120s -> 240s -> 480s -> 900s cap).
        assert_eq!(compute_pr_failure_backoff_ms(1), PR_FAILURE_BACKOFF_BASE_MS);
        assert_eq!(compute_pr_failure_backoff_ms(2), 120_000);
        assert_eq!(compute_pr_failure_backoff_ms(3), 240_000);
        assert_eq!(compute_pr_failure_backoff_ms(4), 480_000);
        assert_eq!(compute_pr_failure_backoff_ms(5), PR_FAILURE_BACKOFF_MAX_MS);
        assert_eq!(compute_pr_failure_backoff_ms(12), PR_FAILURE_BACKOFF_MAX_MS);

        let fail_key = PullRequestCacheKey::new("github.com", "buktal/pamu", "branch-fail");
        let b1 = cache.record_failure(
            fail_key.clone(),
            PullRequestUnavailableReason::GhTimeout,
            "timed out".into(),
            t0,
        );
        assert_eq!(b1, 60_000);
        assert!(matches!(
            cache.lookup(&fail_key, t0 + 30_000),
            PullRequestCacheLookup::Backoff {
                reason: PullRequestUnavailableReason::GhTimeout,
                retry_after_ms: 30_000,
                ..
            }
        ));
        let b2 = cache.record_failure(
            fail_key.clone(),
            PullRequestUnavailableReason::GhTimeout,
            "timed out".into(),
            t0 + 60_000,
        );
        assert_eq!(b2, 120_000);

        // Targeted invalidation clears backoff immediately.
        cache.invalidate("github.com", "buktal/pamu", "branch-fail");
        assert_eq!(
            cache.lookup(&fail_key, t0 + 61_000),
            PullRequestCacheLookup::Miss
        );
    }

    /// Verifies `GhUnauthenticated` and `GhNotInstalled` use a fixed 5–10s short TTL instead of
    /// entering the 60s -> 15m exponential failure backoff schedule.
    #[test]
    fn pr_cache_uses_fixed_short_ttl_for_gh_unauthenticated_and_not_installed() {
        let mut cache = PullRequestCache::default();
        let t0 = 2_000_000_i64;
        let auth_key = PullRequestCacheKey::new("github.com", "buktal/pamu", "branch-unauth");
        let missing_key = PullRequestCacheKey::new("github.com", "buktal/pamu", "branch-missing");

        for attempt in 0..5_i64 {
            let now = t0 + attempt * 10_000;
            let ttl = cache.record_failure(
                auth_key.clone(),
                PullRequestUnavailableReason::GhUnauthenticated,
                "not logged in".into(),
                now,
            );
            assert!(
                (5_000..=10_000).contains(&ttl),
                "GhUnauthenticated must stay in fixed 5-10s TTL, got {ttl}ms on attempt {attempt}"
            );
            assert!(matches!(
                cache.lookup(&auth_key, now + ttl - 1),
                PullRequestCacheLookup::Backoff {
                    reason: PullRequestUnavailableReason::GhUnauthenticated,
                    retry_after_ms: 1,
                    ..
                }
            ));
            assert_eq!(
                cache.lookup(&auth_key, now + ttl),
                PullRequestCacheLookup::Miss
            );

            let missing_ttl = cache.record_failure(
                missing_key.clone(),
                PullRequestUnavailableReason::GhNotInstalled,
                "gh not installed".into(),
                now,
            );
            assert!(
                (5_000..=10_000).contains(&missing_ttl),
                "GhNotInstalled must stay in fixed 5-10s TTL, got {missing_ttl}ms"
            );
            assert_eq!(
                cache.lookup(&missing_key, now + missing_ttl),
                PullRequestCacheLookup::Miss
            );
        }

        // A real transient failure after repeated GhUnauthenticated starts fresh at base 60s backoff.
        let transient_ttl = cache.record_failure(
            auth_key.clone(),
            PullRequestUnavailableReason::GhTimeout,
            "timed out".into(),
            t0 + 100_000,
        );
        assert_eq!(transient_ttl, PR_FAILURE_BACKOFF_BASE_MS);
        let transient_ttl_2 = cache.record_failure(
            auth_key,
            PullRequestUnavailableReason::GhTimeout,
            "timed out again".into(),
            t0 + 160_000,
        );
        assert_eq!(transient_ttl_2, PR_FAILURE_BACKOFF_BASE_MS * 2);
    }

    /// Verifies `prepare_pull_request` (`pamu-merge-base` inheritance, `head == base`, unpushed branch,
    /// `GhNotInstalled`/`GhUnauthenticated`, non-GitHub fallback compare URL), `create_pull_request`
    /// (`opened_existing`, `head == base` rejection, concurrent duplicate race, draft creation + exit barrier),
    /// cache hit/backoff/force-refresh, and PR <-> thread bidirectional linking & deletion exclusion.
    #[tokio::test]
    async fn pull_request_service_covers_prepare_create_cache_backoff_and_linked_threads() {
        let (root, work) = setup_github_repo("https://github.com/Buktal/pamu.git");
        let fake_provider = Arc::new(FakePullRequestProvider::default());
        let services = crate::RuntimeBuilder::new(
            root.path().join("agent.sqlite3"),
            [Arc::new(DummyProvider) as Arc<dyn ProviderAdapter>],
        )
        .services_options(RuntimeServicesOptions::default())
        .pull_request_provider(fake_provider.clone())
        .build_services()
        .unwrap();
        let ws = services
            .runtime
            .register_workspace(work.clone())
            .await
            .unwrap();

        let clock_ms = Arc::new(AtomicI64::new(2_000_000));
        let clock_reader = Arc::clone(&clock_ms);
        let pr_service = PullRequestService::with_cache_config(
            services.runtime.clone(),
            services.git.clone(),
            fake_provider.clone(),
            PR_CACHE_MAX_ENTRIES,
            PR_CACHE_TTL_MS as i64,
            Arc::new(move || clock_reader.load(Ordering::SeqCst)),
        );

        // 1. On `main` (`head == base`): `prepare` flags `head_equals_base` and `create` rejects `HeadEqualsBase`.
        let prep_main = pr_service
            .prepare_pull_request(PreparePullRequestRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: None,
                target_remote: None,
            })
            .await
            .unwrap();
        assert!(!prep_main.ready);
        assert!(prep_main.head_equals_base);
        assert_eq!(prep_main.default_base_branch.as_deref(), Some("main"));

        let same_branch_err = pr_service
            .create_pull_request(CreatePullRequestRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: None,
                target_remote: None,
                base_branch: "main".into(),
                title: "Invalid self PR".into(),
                body: String::new(),
                draft: false,
            })
            .await
            .expect_err("head == base must be rejected");
        assert!(matches!(
            same_branch_err,
            RuntimeError::PullRequest(PullRequestError::HeadEqualsBase)
        ));
        assert_eq!(
            same_branch_err.code(),
            CommandFailureCode::PullRequestHeadEqualsBase
        );

        // 2. Feature branch with `pamu-merge-base = origin/release/v1` inherits `release/v1` over `main`.
        run_git(&work, &["checkout", "-b", "feat/git-pr"]);
        run_git(
            &work,
            &[
                "config",
                "branch.feat/git-pr.pamu-merge-base",
                "origin/release/v1",
            ],
        );
        fs::write(work.join("pr.txt"), "changes\n").unwrap();
        run_git(&work, &["add", "pr.txt"]);
        run_git(&work, &["commit", "-m", "implement PR service"]);

        // Before push: `prepare` reports `branch_pushed = false, ready = false`.
        let prep_unpushed = pr_service
            .prepare_pull_request(PreparePullRequestRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: None,
                target_remote: None,
            })
            .await
            .unwrap();
        assert!(!prep_unpushed.ready);
        assert!(!prep_unpushed.branch_pushed);
        assert_eq!(
            prep_unpushed.default_base_branch.as_deref(),
            Some("release/v1")
        );
        assert_eq!(prep_unpushed.suggested_title, "implement PR service");

        // Simulate pushed remote-tracking ref for `feat/git-pr`.
        run_git(
            &work,
            &["update-ref", "refs/remotes/origin/feat/git-pr", "HEAD"],
        );
        let prep_ready = pr_service
            .prepare_pull_request(PreparePullRequestRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: None,
                target_remote: None,
            })
            .await
            .unwrap();
        assert!(prep_ready.ready);
        assert!(prep_ready.branch_pushed);
        assert!(!prep_ready.head_equals_base);
        assert_eq!(prep_ready.gh_version.as_deref(), Some("2.67.0"));
        assert_eq!(prep_ready.gh_account.as_deref(), Some("buktal"));

        // 3. Create two threads to test PR <-> thread auto-linking and reverse lookup.
        let thread_a = services
            .runtime
            .create_thread(CreateThread {
                workspace: work.clone(),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("pr-test-provider"),
                instance_id: None,
                model_id: None,
                reasoning_effort: None,
                permission_mode: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap();
        services
            .runtime
            .rename_thread(thread_a.id, "Thread A (Creator)".into())
            .await
            .unwrap();
        let thread_b = services
            .runtime
            .create_thread(CreateThread {
                workspace: work.clone(),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderLaunchSpec::new("pr-test-provider"),
                instance_id: None,
                model_id: None,
                reasoning_effort: None,
                permission_mode: None,
                side_chat_parent_thread_id: None,
            })
            .await
            .unwrap();
        services
            .runtime
            .rename_thread(thread_b.id, "Thread B (Discoverer)".into())
            .await
            .unwrap();

        // 4. Create PR with a synchronization gate to prove `active_git_deliveries` blocks exit while in flight.
        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        *fake_provider.block_create.lock().unwrap() =
            Some((Arc::clone(&entered), Arc::clone(&release)));

        let service_for_create = pr_service.clone();
        let create_task = tokio::spawn(async move {
            service_for_create
                .create_pull_request(CreatePullRequestRequest {
                    workspace_id: ws.id,
                    worktree_path: None,
                    thread_id: Some(thread_a.id),
                    target_remote: None,
                    base_branch: "release/v1".into(),
                    title: "Implement PR service".into(),
                    body: "Body text".into(),
                    draft: true,
                })
                .await
        });

        tokio::time::timeout(
            Duration::from_millis(super::super::GH_CLI_TIMEOUT_MS),
            entered.notified(),
        )
        .await
        .expect("provider create should enter");
        let mid_summary = services.runtime.exit_summary().await;
        assert_eq!(mid_summary.active_git_deliveries.len(), 1);
        assert_eq!(
            mid_summary.active_git_deliveries[0].kind,
            GitDeliveryKind::CreatePullRequest
        );
        assert!(mid_summary.has_pending_work());

        release.notify_one();
        *fake_provider.block_create.lock().unwrap() = None;
        let created = create_task.await.unwrap().unwrap();
        assert_eq!(created.outcome, CreatePullRequestOutcome::Created);
        assert_eq!(created.pull_request.number, 88);
        assert!(created.pull_request.is_draft);
        assert_eq!(fake_provider.create_calls.load(Ordering::SeqCst), 1);
        assert!(
            services
                .runtime
                .exit_summary()
                .await
                .active_git_deliveries
                .is_empty()
        );

        // 5. Re-invoking `create_pull_request` on the same branch returns `OpenedExisting` without calling create again.
        let reused = pr_service
            .create_pull_request(CreatePullRequestRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: Some(thread_a.id),
                target_remote: None,
                base_branch: "release/v1".into(),
                title: "Duplicate attempt".into(),
                body: String::new(),
                draft: false,
            })
            .await
            .unwrap();
        assert_eq!(reused.outcome, CreatePullRequestOutcome::OpenedExisting);
        assert_eq!(reused.pull_request.number, 88);
        assert_eq!(fake_provider.create_calls.load(Ordering::SeqCst), 1);

        // 6. `get_branch_pull_request` fetches once, serves cached hit within 60s, and auto-links `thread_b`.
        let first_status = pr_service
            .get_branch_pull_request(BranchPullRequestStatusRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: Some(thread_b.id),
                force_refresh: false,
            })
            .await
            .unwrap();
        assert!(first_status.available);
        assert!(!first_status.from_cache);
        assert_eq!(first_status.pull_request.as_ref().unwrap().number, 88);
        assert_eq!(fake_provider.find_branch_calls.load(Ordering::SeqCst), 1);

        clock_ms.fetch_add(20_000, Ordering::SeqCst);
        let cached_status = pr_service
            .get_branch_pull_request(BranchPullRequestStatusRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: Some(thread_b.id),
                force_refresh: false,
            })
            .await
            .unwrap();
        assert!(cached_status.from_cache);
        assert_eq!(fake_provider.find_branch_calls.load(Ordering::SeqCst), 1);

        // 7. Thread links + reverse lookup + deleted thread exclusion.
        let thread_a_links = pr_service
            .list_thread_pull_requests(thread_a.id)
            .await
            .unwrap();
        assert_eq!(thread_a_links.len(), 1);
        assert_eq!(thread_a_links[0].source, PullRequestLinkSource::Created);

        let linked_threads = pr_service
            .list_pull_request_linked_threads(PullRequestLinkedThreadsRequest {
                workspace_id: Some(ws.id),
                host: "github.com".into(),
                repository_key: "Buktal/pamu".into(),
                pr_number: 88,
            })
            .await
            .unwrap();
        assert_eq!(linked_threads.len(), 2);

        services.runtime.delete_thread(thread_b.id).await.unwrap();
        let after_delete = pr_service
            .list_pull_request_linked_threads(PullRequestLinkedThreadsRequest {
                workspace_id: Some(ws.id),
                host: "github.com".into(),
                repository_key: "Buktal/pamu".into(),
                pr_number: 88,
            })
            .await
            .unwrap();
        assert_eq!(after_delete.len(), 1);
        assert_eq!(after_delete[0].thread_id, thread_a.id);

        // 8. Provider failure enters backoff; non-force returns cached backoff; `force_refresh` bypasses backoff.
        *fake_provider.branch_pr_result.lock().unwrap() = Err("timeout");
        clock_ms.fetch_add(PR_CACHE_TTL_MS as i64, Ordering::SeqCst);
        let failed = pr_service
            .get_branch_pull_request(BranchPullRequestStatusRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: None,
                force_refresh: false,
            })
            .await
            .unwrap();
        assert!(!failed.available);
        assert_eq!(
            failed.unavailable_reason,
            Some(PullRequestUnavailableReason::GhTimeout)
        );
        assert_eq!(failed.retry_after_ms, Some(PR_FAILURE_BACKOFF_BASE_MS));
        let calls_after_fail = fake_provider.find_branch_calls.load(Ordering::SeqCst);

        clock_ms.fetch_add(10_000, Ordering::SeqCst);
        let backoff_hit = pr_service
            .get_branch_pull_request(BranchPullRequestStatusRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: None,
                force_refresh: false,
            })
            .await
            .unwrap();
        assert!(backoff_hit.from_cache);
        assert_eq!(backoff_hit.retry_after_ms, Some(50_000));
        assert_eq!(
            fake_provider.find_branch_calls.load(Ordering::SeqCst),
            calls_after_fail
        );

        // Recovery via `force_refresh` bypasses active backoff.
        *fake_provider.branch_pr_result.lock().unwrap() = Ok(Some(sample_snapshot(
            88,
            "feat/git-pr",
            "release/v1",
            false,
        )));
        let recovered = pr_service
            .get_branch_pull_request(BranchPullRequestStatusRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: None,
                force_refresh: true,
            })
            .await
            .unwrap();
        assert!(recovered.available);
        assert!(!recovered.from_cache);
        assert_eq!(
            fake_provider.find_branch_calls.load(Ordering::SeqCst),
            calls_after_fail + 1
        );

        // 9. Non-GitHub remote (GitLab) returns `UnsupportedHost` with browser `compare_url`.
        let (_gl_root, gl_work) = setup_github_repo("https://gitlab.com/org/demo.git");
        run_git(&gl_work, &["checkout", "-b", "feat/gitlab"]);
        let gl_ws = services.runtime.register_workspace(gl_work).await.unwrap();
        let gl_status = pr_service
            .get_branch_pull_request(BranchPullRequestStatusRequest {
                workspace_id: gl_ws.id,
                worktree_path: None,
                thread_id: None,
                force_refresh: false,
            })
            .await
            .unwrap();
        assert!(!gl_status.available);
        assert_eq!(
            gl_status.unavailable_reason,
            Some(PullRequestUnavailableReason::UnsupportedHost)
        );
        assert_eq!(gl_status.forge_kind, PullRequestForgeKind::GitLab);
        assert!(
            gl_status
                .compare_url
                .as_deref()
                .is_some_and(|url| url.contains("gitlab.com/org/demo/-/merge_requests/new"))
        );

        // 10. Verify `GhNotInstalled` and `GhUnauthenticated` diagnostics in `prepare_pull_request`.
        *fake_provider.auth_probe.lock().unwrap() = ProviderAuthProbe {
            installed: false,
            version: None,
            authenticated: false,
            account: None,
            claimed_hosts: Vec::new(),
        };
        let prep_no_gh = pr_service
            .prepare_pull_request(PreparePullRequestRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: None,
                target_remote: None,
            })
            .await
            .unwrap();
        assert!(!prep_no_gh.ready);
        assert_eq!(
            prep_no_gh.unavailable_reason,
            Some(PullRequestUnavailableReason::GhNotInstalled)
        );

        *fake_provider.auth_probe.lock().unwrap() = ProviderAuthProbe {
            installed: true,
            version: Some("2.67.0".into()),
            authenticated: false,
            account: None,
            claimed_hosts: Vec::new(),
        };
        let prep_unauth = pr_service
            .prepare_pull_request(PreparePullRequestRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: None,
                target_remote: None,
            })
            .await
            .unwrap();
        assert!(!prep_unauth.ready);
        assert_eq!(
            prep_unauth.unavailable_reason,
            Some(PullRequestUnavailableReason::GhUnauthenticated)
        );

        // 11. Verify concurrent duplicate race ("already exists") falls back to `OpenedExisting`.
        *fake_provider.open_pr.lock().unwrap() = None;
        *fake_provider.create_error.lock().unwrap() = Some("already_exists");
        let raced = pr_service
            .create_pull_request(CreatePullRequestRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: Some(thread_a.id),
                target_remote: None,
                base_branch: "release/v1".into(),
                title: "Race test".into(),
                body: String::new(),
                draft: false,
            })
            .await
            .unwrap();
        assert_eq!(raced.outcome, CreatePullRequestOutcome::OpenedExisting);
        assert_eq!(raced.pull_request.number, 77);
    }

    /// Regression (S5): Verifies GHE/custom hosts consult PR cache and backoff windows BEFORE
    /// probing `gh auth status`, avoiding redundant `probe_auth` calls on both cache hits and
    /// active failure backoff windows while still probing on `force_refresh`.
    #[tokio::test]
    async fn ghe_custom_host_cache_hit_and_backoff_skip_probe_auth() {
        let (root, work) = setup_github_repo("https://ghe.corp.example/org/service.git");
        run_git(&work, &["checkout", "-b", "feat/ghe-cache"]);

        let fake_provider = Arc::new(FakePullRequestProvider::default());
        *fake_provider.auth_probe.lock().unwrap() = ProviderAuthProbe {
            installed: true,
            version: Some("2.67.0".into()),
            authenticated: true,
            account: Some("corp-dev".into()),
            claimed_hosts: vec!["ghe.corp.example".into()],
        };
        let mut ghe_pr = sample_snapshot(301, "feat/ghe-cache", "main", false);
        ghe_pr.host = "ghe.corp.example".into();
        ghe_pr.repository_key = "org/service".into();
        *fake_provider.branch_pr_result.lock().unwrap() = Ok(Some(ghe_pr));

        let services = crate::RuntimeBuilder::new(
            root.path().join("agent.sqlite3"),
            [Arc::new(DummyProvider) as Arc<dyn ProviderAdapter>],
        )
        .services_options(RuntimeServicesOptions::default())
        .pull_request_provider(fake_provider.clone())
        .build_services()
        .unwrap();
        let ws = services
            .runtime
            .register_workspace(work.clone())
            .await
            .unwrap();

        let clock_ms = Arc::new(AtomicI64::new(5_000_000));
        let clock_reader = Arc::clone(&clock_ms);
        let pr_service = PullRequestService::with_cache_config(
            services.runtime.clone(),
            services.git.clone(),
            fake_provider.clone(),
            PR_CACHE_MAX_ENTRIES,
            PR_CACHE_TTL_MS as i64,
            Arc::new(move || clock_reader.load(Ordering::SeqCst)),
        );

        // 1. Cold lookup probes auth once and fetches PR once, resolving forge kind as GHE.
        let cold = pr_service
            .get_branch_pull_request(BranchPullRequestStatusRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: None,
                force_refresh: false,
            })
            .await
            .unwrap();
        assert!(cold.available);
        assert!(!cold.from_cache);
        assert_eq!(cold.forge_kind, PullRequestForgeKind::GitHubEnterprise);
        assert_eq!(fake_provider.probe_auth_calls.load(Ordering::SeqCst), 1);
        assert_eq!(fake_provider.find_branch_calls.load(Ordering::SeqCst), 1);

        // 2. Warm cache hit within TTL must NOT call `probe_auth` or `find_branch_pull_request`.
        clock_ms.fetch_add(15_000, Ordering::SeqCst);
        let cached = pr_service
            .get_branch_pull_request(BranchPullRequestStatusRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: None,
                force_refresh: false,
            })
            .await
            .unwrap();
        assert!(cached.available);
        assert!(cached.from_cache);
        assert_eq!(cached.forge_kind, PullRequestForgeKind::GitHubEnterprise);
        assert_eq!(fake_provider.probe_auth_calls.load(Ordering::SeqCst), 1);
        assert_eq!(fake_provider.find_branch_calls.load(Ordering::SeqCst), 1);

        // 3. After TTL expires and host becomes unclaimed (or provider fails), backoff is recorded
        // and subsequent non-force calls during backoff must NOT spawn `probe_auth` again.
        clock_ms.fetch_add(PR_CACHE_TTL_MS as i64, Ordering::SeqCst);
        *fake_provider.auth_probe.lock().unwrap() = ProviderAuthProbe {
            installed: true,
            version: Some("2.67.0".into()),
            authenticated: true,
            account: Some("buktal".into()),
            claimed_hosts: vec!["github.com".into()],
        };
        let unsupported = pr_service
            .get_branch_pull_request(BranchPullRequestStatusRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: None,
                force_refresh: false,
            })
            .await
            .unwrap();
        assert!(!unsupported.available);
        assert_eq!(
            unsupported.unavailable_reason,
            Some(PullRequestUnavailableReason::UnsupportedHost)
        );
        assert_eq!(unsupported.retry_after_ms, Some(PR_FAILURE_BACKOFF_BASE_MS));
        assert_eq!(fake_provider.probe_auth_calls.load(Ordering::SeqCst), 2);

        clock_ms.fetch_add(10_000, Ordering::SeqCst);
        let backoff_hit = pr_service
            .get_branch_pull_request(BranchPullRequestStatusRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: None,
                force_refresh: false,
            })
            .await
            .unwrap();
        assert!(!backoff_hit.available);
        assert!(backoff_hit.from_cache);
        assert_eq!(
            backoff_hit.unavailable_reason,
            Some(PullRequestUnavailableReason::UnsupportedHost)
        );
        assert_eq!(backoff_hit.retry_after_ms, Some(50_000));
        assert_eq!(
            fake_provider.probe_auth_calls.load(Ordering::SeqCst),
            2,
            "active backoff window for custom host must not re-run probe_auth"
        );
    }

    /// Regression (S4): Verifies the post-push invalidation hook clears cached PR entries for BOTH
    /// fetch and push remote URLs and BOTH `local_branch` and `target_branch`.
    #[tokio::test]
    async fn post_push_hook_invalidates_both_fetch_and_push_urls_and_local_and_target_branches() {
        let (root, _work) = setup_github_repo("https://github.com/Buktal/pamu.git");
        let fake_provider = Arc::new(FakePullRequestProvider::default());
        let services = crate::RuntimeBuilder::new(
            root.path().join("agent.sqlite3"),
            [Arc::new(DummyProvider) as Arc<dyn ProviderAdapter>],
        )
        .services_options(RuntimeServicesOptions::default())
        .pull_request_provider(fake_provider.clone())
        .build_services()
        .unwrap();

        let clock_ms = Arc::new(AtomicI64::new(6_000_000));
        let clock_reader = Arc::clone(&clock_ms);
        let pr_service = PullRequestService::with_cache_config(
            services.runtime.clone(),
            services.git.clone(),
            fake_provider,
            PR_CACHE_MAX_ENTRIES,
            PR_CACHE_TTL_MS as i64,
            Arc::new(move || clock_reader.load(Ordering::SeqCst)),
        );

        let keys = [
            PullRequestCacheKey::new("github.com", "Buktal/pamu", "feat/local"),
            PullRequestCacheKey::new("github.com", "Buktal/pamu", "feat/remote"),
            PullRequestCacheKey::new("github.com", "fork-owner/pamu", "feat/local"),
            PullRequestCacheKey::new("github.com", "fork-owner/pamu", "feat/remote"),
        ];
        let untouched = PullRequestCacheKey::new("github.com", "Buktal/pamu", "feat/unrelated");

        {
            let mut cache = pr_service.inner.cache.lock().unwrap();
            for key in &keys {
                cache.record_success(
                    key.clone(),
                    Some(sample_snapshot(400, "feat/local", "main", false)),
                    6_000_000,
                );
            }
            cache.record_success(
                untouched.clone(),
                Some(sample_snapshot(401, "feat/unrelated", "main", false)),
                6_000_000,
            );
        }

        let hook = pr_service.weak_push_succeeded_hook();
        hook(&crate::git_delivery::PushInvalidationTargets {
            remote_urls: vec![
                "https://github.com/Buktal/pamu.git".into(),
                "git@github.com:fork-owner/pamu.git".into(),
            ],
            branches: vec!["feat/local".into(), "feat/remote".into()],
        });

        let mut cache = pr_service.inner.cache.lock().unwrap();
        for key in &keys {
            assert_eq!(
                cache.lookup(key, 6_001_000),
                PullRequestCacheLookup::Miss,
                "expected {key:?} to be invalidated after push"
            );
        }
        assert!(matches!(
            cache.lookup(&untouched, 6_001_000),
            PullRequestCacheLookup::Hit(Some(_))
        ));
    }

    /// Verifies `parse_gh_auth_status_text` handles multi-account `Active account:` flags,
    /// inline host fallbacks without unindented headers, and legacy `gh < 2.40` output.
    #[test]
    fn parses_gh_auth_status_text_multi_account_inline_host_and_legacy() {
        use super::super::github::cli::parse_gh_auth_status_text;
        let multi = "\
github.com
  ✓ Logged in to github.com account inactive-user (keyring)
  - Active account: false
  ✓ Logged in to github.com account active-user (keyring)
  - Active account: true
";
        let multi_status = parse_gh_auth_status_text(multi);
        assert_eq!(
            multi_status
                .active_account_for_host("github.com")
                .map(|acc| acc.login.as_str()),
            Some("active-user")
        );

        let inline = "  ✓ Logged in to ghe.corp.example as alice (oauth_token)\n";
        let inline_status = parse_gh_auth_status_text(inline);
        assert_eq!(
            inline_status
                .active_account_for_host("ghe.corp.example")
                .map(|acc| acc.login.as_str()),
            Some("alice")
        );

        let legacy = "\
github.com
  ✓ Logged in to github.com as first-legacy (token)
  ✓ Logged in to github.com as second-legacy (token)
";
        let legacy_status = parse_gh_auth_status_text(legacy);
        assert_eq!(legacy_status.accounts.len(), 2);
        assert!(legacy_status.accounts[0].active);
        assert!(!legacy_status.accounts[1].active);
    }

    /// Verifies dual-remote cross-repo fork handling: `upstream` target selection, literal `:`
    /// compare URL, fork `main -> upstream:main` allowed, `format_gh_head_arg`, case-insensitive
    /// `head_owner` collision filtering, and upstream cache invalidation on fork push.
    #[tokio::test]
    async fn cross_repo_fork_dual_remote_compare_head_collision_and_invalidation() {
        use super::super::github::provider::{format_gh_head_arg, select_best_branch_pr};

        let (root, work) = setup_github_repo("https://github.com/fork-owner/pamu.git");
        run_git(
            &work,
            &[
                "remote",
                "add",
                "upstream",
                "https://github.com/org/pamu.git",
            ],
        );
        run_git(&work, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
        run_git(&work, &["update-ref", "refs/remotes/upstream/main", "HEAD"]);

        let fake_provider = Arc::new(FakePullRequestProvider::default());
        let services = crate::RuntimeBuilder::new(
            root.path().join("agent.sqlite3"),
            [Arc::new(DummyProvider) as Arc<dyn ProviderAdapter>],
        )
        .services_options(RuntimeServicesOptions::default())
        .pull_request_provider(fake_provider.clone())
        .build_services()
        .unwrap();
        let ws = services
            .runtime
            .register_workspace(work.clone())
            .await
            .unwrap();
        let pr_service = PullRequestService::new(
            services.runtime.clone(),
            services.git.clone(),
            fake_provider,
        );

        let prepared = pr_service
            .prepare_pull_request(PreparePullRequestRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: None,
                target_remote: None,
            })
            .await
            .unwrap();
        assert_eq!(prepared.target_remote_name.as_deref(), Some("upstream"));
        assert_eq!(prepared.push_remote_name.as_deref(), Some("origin"));
        assert!(prepared.is_cross_repo_fork);
        assert_eq!(prepared.head_owner.as_deref(), Some("fork-owner"));
        assert!(
            !prepared.head_equals_base,
            "cross-repo fork main -> upstream:main must not be rejected as head_equals_base"
        );
        assert!(
            prepared
                .compare_url
                .as_deref()
                .is_some_and(|u| u.contains("fork-owner:main") && !u.contains("%3A"))
        );

        assert_eq!(
            format_gh_head_arg("org/pamu", "feat/x", Some("fork-owner")),
            "fork-owner:feat/x"
        );
        assert_eq!(
            format_gh_head_arg("org/pamu", "feat/x", Some("org")),
            "feat/x"
        );

        let mut other = sample_snapshot(10, "feat/x", "main", false);
        other.head_owner = Some("someone-else".into());
        other.is_cross_repository = Some(true);
        let mut ours = sample_snapshot(11, "feat/x", "main", false);
        ours.head_owner = Some("Fork-Owner".into());
        ours.is_cross_repository = Some(true);
        let picked =
            select_best_branch_pr(vec![other, ours], "feat/x", Some("fork-owner"), true, true);
        assert_eq!(picked.map(|pr| pr.number), Some(11));

        // Verify fork push invalidates target `upstream` cache entry too.
        let upstream_key = PullRequestCacheKey::new("github.com", "org/pamu", "main");
        pr_service.inner.cache.lock().unwrap().record_success(
            upstream_key.clone(),
            Some(sample_snapshot(20, "main", "main", false)),
            1_000,
        );
        let hook = pr_service.weak_push_succeeded_hook();
        hook(&crate::git_delivery::PushInvalidationTargets {
            remote_urls: vec![
                "https://github.com/fork-owner/pamu.git".into(),
                "https://github.com/org/pamu.git".into(),
            ],
            branches: vec!["main".into()],
        });
        assert_eq!(
            pr_service
                .inner
                .cache
                .lock()
                .unwrap()
                .lookup(&upstream_key, 1_500),
            PullRequestCacheLookup::Miss
        );
    }

    /// Verifies renamed non-default upstreams mark `branch_pushed = true` with `pushed_remote_branch`,
    /// while tracking `origin/main` keeps `branch_pushed = false`.
    #[tokio::test]
    async fn renamed_non_default_upstream_marks_branch_pushed_while_origin_main_stays_false() {
        let (root, work) = setup_github_repo("https://github.com/Buktal/pamu.git");
        run_git(&work, &["checkout", "-b", "feat/renamed"]);
        run_git(
            &work,
            &["update-ref", "refs/remotes/origin/custom-remote", "HEAD"],
        );
        run_git(&work, &["config", "branch.feat/renamed.remote", "origin"]);
        run_git(
            &work,
            &[
                "config",
                "branch.feat/renamed.merge",
                "refs/heads/custom-remote",
            ],
        );

        let services = crate::RuntimeBuilder::new(
            root.path().join("agent.sqlite3"),
            [Arc::new(DummyProvider) as Arc<dyn ProviderAdapter>],
        )
        .services_options(RuntimeServicesOptions::default())
        .pull_request_provider(Arc::new(FakePullRequestProvider::default()))
        .build_services()
        .unwrap();
        let ws = services
            .runtime
            .register_workspace(work.clone())
            .await
            .unwrap();
        let pr_service = PullRequestService::new(
            services.runtime.clone(),
            services.git.clone(),
            Arc::new(FakePullRequestProvider::default()),
        );

        let renamed = pr_service
            .prepare_pull_request(PreparePullRequestRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: None,
                target_remote: None,
            })
            .await
            .unwrap();
        assert!(renamed.branch_pushed);
        assert_eq!(
            renamed.pushed_remote_branch.as_deref(),
            Some("custom-remote")
        );

        run_git(&work, &["checkout", "-b", "feat/tracks-main", "main"]);
        run_git(
            &work,
            &["config", "branch.feat/tracks-main.remote", "origin"],
        );
        run_git(
            &work,
            &["config", "branch.feat/tracks-main.merge", "refs/heads/main"],
        );
        run_git(&work, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
        let tracks_main = pr_service
            .prepare_pull_request(PreparePullRequestRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: None,
                target_remote: None,
            })
            .await
            .unwrap();
        assert!(!tracks_main.branch_pushed);
        assert!(tracks_main.pushed_remote_branch.is_none());
    }

    /// Verifies fork `upstream/main` tracking does not falsely report pushed to `origin`,
    /// `origin:main -> upstream:main` computes `commits_since_base` from `refs/remotes/upstream/main`,
    /// and `target_remote` override switches `default_branch` / `commits_since_base`.
    #[tokio::test]
    async fn fork_upstream_tracking_and_target_remote_override_compute_accurate_context() {
        let root = tempfile::tempdir().unwrap();
        let origin_bare = root.path().join("origin.git");
        let upstream_bare = root.path().join("upstream.git");
        let work = root.path().join("work");
        run_git(root.path(), &["init", "--bare", "origin.git"]);
        run_git(root.path(), &["init", "--bare", "upstream.git"]);
        run_git(root.path(), &["init", "-b", "main", "work"]);
        run_git(&work, &["config", "user.name", "Tester"]);
        run_git(&work, &["config", "user.email", "tester@example.com"]);
        run_git(
            &work,
            &["remote", "add", "origin", origin_bare.to_str().unwrap()],
        );
        run_git(
            &work,
            &["remote", "add", "upstream", upstream_bare.to_str().unwrap()],
        );
        fs::write(work.join("base.txt"), "base\n").unwrap();
        run_git(&work, &["add", "base.txt"]);
        run_git(&work, &["commit", "-m", "base commit"]);
        run_git(&work, &["push", "upstream", "main"]);
        run_git(
            &work,
            &[
                "symbolic-ref",
                "refs/remotes/upstream/HEAD",
                "refs/remotes/upstream/main",
            ],
        );
        // Create an alternate `develop` branch on `origin` to prove `target_remote` override switches base.
        run_git(&work, &["checkout", "-b", "develop"]);
        fs::write(work.join("dev.txt"), "dev\n").unwrap();
        run_git(&work, &["add", "dev.txt"]);
        run_git(&work, &["commit", "-m", "origin develop base"]);
        run_git(&work, &["push", "origin", "develop"]);
        run_git(
            &work,
            &[
                "symbolic-ref",
                "refs/remotes/origin/HEAD",
                "refs/remotes/origin/develop",
            ],
        );

        // Return to local `main`, track `upstream/main`, and add one local unpushed commit.
        run_git(&work, &["checkout", "main"]);
        run_git(&work, &["config", "branch.main.remote", "upstream"]);
        run_git(&work, &["config", "branch.main.merge", "refs/heads/main"]);
        run_git(&work, &["config", "remote.pushDefault", "origin"]);
        fs::write(work.join("fork.txt"), "fork change\n").unwrap();
        run_git(&work, &["add", "fork.txt"]);
        run_git(&work, &["commit", "-m", "fork unique commit"]);

        let git_cli = std::sync::Arc::new(crate::git::cli::GitCli::new(
            crate::git::cli::GitBinaryPolicy::Auto,
        ));
        let ctx_upstream = crate::git::remote::collect_local_pr_git_context_async(
            std::sync::Arc::clone(&git_cli),
            work.clone(),
            Some("upstream".to_string()),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(
            !ctx_upstream.branch_pushed,
            "upstream/main tracking must not falsely report pushed to origin"
        );
        assert_eq!(ctx_upstream.pr_target_remote.as_deref(), Some("upstream"));
        assert_eq!(ctx_upstream.default_branch.as_deref(), Some("main"));
        assert!(
            ctx_upstream
                .commits_since_base
                .iter()
                .any(|c| c.subject == "fork unique commit"),
            "origin:main -> upstream:main must diff against refs/remotes/upstream/main: {:?}",
            ctx_upstream.commits_since_base
        );

        let ctx_origin = crate::git::remote::collect_local_pr_git_context_async(
            git_cli,
            work,
            Some("origin".to_string()),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(ctx_origin.pr_target_remote.as_deref(), Some("origin"));
        assert_eq!(ctx_origin.default_branch.as_deref(), Some("develop"));
    }

    /// Verifies GraphQL review-thread parsing filters resolved threads and preserves file, line,
    /// outdated flag, author metadata, and truncation state.
    #[test]
    fn parse_gh_review_threads_json_maps_unresolved_threads_and_comments() {
        use super::super::github::feedback::parse_gh_review_threads_json;

        let raw = r#"{
            "data": {
                "repository": {
                    "pullRequest": {
                        "reviewThreads": {
                            "pageInfo": { "hasNextPage": true },
                            "nodes": [
                                {
                                    "id": "PRRT_unresolved_1",
                                    "path": "core/runtime/src/pull_requests/service.rs",
                                    "line": 42,
                                    "originalLine": 40,
                                    "isResolved": false,
                                    "isOutdated": false,
                                    "comments": {
                                        "nodes": [
                                            {
                                                "id": "PRRC_1",
                                                "body": "Please handle empty repository keys.",
                                                "createdAt": "2026-04-10T10:00:00Z",
                                                "url": "https://github.com/Buktal/pamu/pull/42#discussion_r1",
                                                "author": { "login": "alice", "name": "Alice" }
                                            },
                                            {
                                                "id": "PRRC_2",
                                                "body": "Also add a unit test.",
                                                "createdAt": "2026-04-10T10:05:00Z",
                                                "url": "https://github.com/Buktal/pamu/pull/42#discussion_r2",
                                                "author": { "login": "bob" }
                                            }
                                        ]
                                    }
                                },
                                {
                                    "id": "PRRT_resolved_1",
                                    "path": "README.md",
                                    "line": 10,
                                    "originalLine": 10,
                                    "isResolved": true,
                                    "isOutdated": false,
                                    "comments": {
                                        "nodes": [
                                            {
                                                "id": "PRRC_3",
                                                "body": "Already fixed.",
                                                "author": { "login": "carol" }
                                            }
                                        ]
                                    }
                                },
                                {
                                    "id": "PRRT_outdated_1",
                                    "path": "apps/desktop/ui/App.tsx",
                                    "line": null,
                                    "originalLine": 88,
                                    "isResolved": false,
                                    "isOutdated": true,
                                    "comments": {
                                        "nodes": [
                                            {
                                                "id": "PRRC_4",
                                                "body": "Avoid raw button tags.",
                                                "author": null
                                            }
                                        ]
                                    }
                                }
                            ]
                        }
                    }
                }
            }
        }"#;

        let parsed = parse_gh_review_threads_json(raw, 1_700_000_000_000).unwrap();
        assert_eq!(parsed.threads.len(), 2);
        assert_eq!(parsed.total_unresolved_count, 2);
        assert!(parsed.truncated);
        assert_eq!(parsed.fetched_at, 1_700_000_000_000);

        let first = &parsed.threads[0];
        assert_eq!(first.id, "PRRT_unresolved_1");
        assert_eq!(first.path, "core/runtime/src/pull_requests/service.rs");
        assert_eq!(first.line, Some(42));
        assert_eq!(first.original_line, Some(40));
        assert!(!first.is_resolved);
        assert!(!first.is_outdated);
        assert_eq!(first.comments.len(), 2);
        assert_eq!(first.comments[0].author_login, "alice");
        assert_eq!(first.comments[0].author_name.as_deref(), Some("Alice"));
        assert_eq!(first.comments[1].author_login, "bob");

        let second = &parsed.threads[1];
        assert_eq!(second.id, "PRRT_outdated_1");
        assert_eq!(second.line, None);
        assert_eq!(second.original_line, Some(88));
        assert!(second.is_outdated);
        assert_eq!(second.comments[0].author_login, "ghost");
    }

    /// Verifies GitHub Actions run/job extraction and non-Actions URL rejection.
    #[test]
    fn parse_github_actions_target_extracts_run_and_job_ids_and_rejects_external_checks() {
        use super::super::github::feedback::{GitHubActionsTarget, parse_github_actions_target};

        assert_eq!(
            parse_github_actions_target(
                "github.com",
                "Buktal/pamu",
                "https://github.com/Buktal/pamu/actions/runs/123456789/job/987654321?pr=42"
            ),
            Some(GitHubActionsTarget {
                run_id: 123_456_789,
                job_id: Some(987_654_321),
            })
        );
        assert_eq!(
            parse_github_actions_target(
                "ghe.corp.example",
                "org/repo",
                "https://ghe.corp.example/org/repo/actions/runs/555"
            ),
            Some(GitHubActionsTarget {
                run_id: 555,
                job_id: None,
            })
        );
        assert_eq!(
            parse_github_actions_target(
                "github.com",
                "Buktal/pamu",
                "https://vercel.com/team/project/deployments/abc123"
            ),
            None
        );
        assert_eq!(
            parse_github_actions_target(
                "github.com",
                "org/repo",
                "https://ghe.corp.example/org/repo/actions/runs/555/job/999"
            ),
            None
        );
        assert_eq!(
            parse_github_actions_target(
                "",
                "org/repo",
                "https://github.com/org/repo/actions/runs/555"
            ),
            None
        );
        assert_eq!(
            parse_github_actions_target(
                "github.com",
                "org/repo",
                "https://github.com/other/repo/actions/runs/555"
            ),
            None
        );
        assert_eq!(
            parse_github_actions_target(
                "github.com",
                "org/repo",
                "https://github.com/prefix/org/repo/actions/runs/555"
            ),
            None
        );
    }

    /// Verifies CI log tail truncation respects both line and byte bounds on UTF-8 boundaries.
    #[test]
    fn truncate_log_tail_enforces_line_and_byte_caps_safely() {
        use super::super::checks::truncate_log_tail;

        let raw = (1..=10)
            .map(|i| format!("line-{i}: 失败详情"))
            .collect::<Vec<_>>()
            .join("\n");
        let (excerpt, truncated, total_lines) = truncate_log_tail(&raw, 4096, 3);
        assert!(truncated);
        assert_eq!(total_lines, 10);
        assert_eq!(excerpt.lines().count(), 3);
        assert!(excerpt.starts_with("line-8:"));
        assert!(excerpt.ends_with("line-10: 失败详情"));

        let (byte_capped, byte_truncated, _) = truncate_log_tail(&raw, 30, 100);
        assert!(byte_truncated);
        assert!(byte_capped.len() <= 30);
        assert!(byte_capped.ends_with("失败详情"));
    }

    /// Verifies `GitHubCliProvider::get_check_log` degrades cleanly for non-Actions checks without spawning `gh`.
    #[tokio::test]
    async fn github_provider_degrades_non_actions_check_log_without_spawning_gh() {
        use super::super::github::cli::GhBinaryPolicy;
        use super::super::github::provider::GitHubCliProvider;
        use super::super::provider::PullRequestProvider;
        use super::super::types::{
            PullRequestCheckLogRequest, PullRequestCheckLogUnavailableReason,
        };

        let provider = GitHubCliProvider::new(GhBinaryPolicy::Disabled);
        let result = provider
            .get_check_log(PullRequestCheckLogRequest {
                forge_kind: None,
                host: "github.com".into(),
                repository_key: "Buktal/pamu".into(),
                pr_number: 42,
                check_name: "vercel/preview".into(),
                workflow_name: None,
                details_url: Some("https://vercel.com/buktal/pamu/deployments/123".into()),
            })
            .await
            .unwrap();
        assert!(!result.available);
        assert_eq!(
            result.unavailable_reason,
            Some(PullRequestCheckLogUnavailableReason::NonGithubActions)
        );
        assert!(result.excerpt.is_none());
    }

    /// Verifies GitHub host and repository slug validators reject flag injection, traversal, and malformed input.
    #[test]
    fn validates_github_host_and_repository_slugs() {
        use super::super::github::feedback::{
            resolve_gh_cli_hostname, split_repository_owner_and_name, validate_github_host,
        };

        assert_eq!(validate_github_host("GitHub.COM").unwrap(), "github.com");
        assert_eq!(
            validate_github_host("ghe.corp.example:8443").unwrap(),
            "ghe.corp.example:8443"
        );
        assert_eq!(resolve_gh_cli_hostname("github.com:443").unwrap(), None);
        assert_eq!(
            resolve_gh_cli_hostname("ghe.corp.example:443")
                .unwrap()
                .as_deref(),
            Some("ghe.corp.example")
        );
        assert!(resolve_gh_cli_hostname("ghe.corp.example:8443").is_err());
        for bad_host in [
            "-bad.example.com",
            "github.com/evil",
            "user@github.com",
            "github..com",
            "github.com:0",
            "github.com:99999",
            "github.com evil",
        ] {
            assert!(
                validate_github_host(bad_host).is_err(),
                "expected invalid host rejection for {bad_host:?}"
            );
        }

        assert_eq!(
            split_repository_owner_and_name("Buktal/pamu").unwrap(),
            ("Buktal", "pamu")
        );
        for bad_repo in [
            "../evil",
            "Buktal/../evil",
            "-owner/repo",
            "owner/-repo",
            "owner/repo/extra",
            "owner only",
            "owner/re$po",
        ] {
            assert!(
                split_repository_owner_and_name(bad_repo).is_err(),
                "expected invalid repo rejection for {bad_repo:?}"
            );
        }
    }

    /// Verifies `GhCliRunner::run_tail` retains the trailing bytes when stdout exceeds the 4 MiB cap.
    #[tokio::test]
    async fn gh_cli_runner_run_tail_keeps_trailing_bytes() {
        use super::super::github::cli::{GhBinaryPolicy, GhCliRunner};

        let Some(node) = pamu_platform::process::find_executable_in_path("node") else {
            return;
        };
        let runner = GhCliRunner::new(GhBinaryPolicy::Custom(node));
        let script = "process.stdout.write('HEAD_MARKER\\n' + 'x'.repeat(4 * 1024 * 1024 + 512) + '\\nTAIL_MARKER')";
        let out = runner.run_tail(None, &["-e", script]).await.unwrap();
        assert!(out.succeeded());
        assert!(!out.stdout.contains("HEAD_MARKER"));
        assert!(out.stdout.ends_with("TAIL_MARKER"));
    }

    /// Verifies `list_review_threads` passes `query=`, paginates past resolved-only pages, and flags comment truncation.
    #[tokio::test]
    async fn github_provider_list_review_threads_passes_query_prefix_and_paginates() {
        use super::super::github::cli::{GhBinaryPolicy, GhCliRunner};
        use super::super::github::provider::GitHubCliProvider;
        use super::super::provider::PullRequestProvider;

        let temp = tempfile::tempdir().unwrap();
        let argv_log = temp.path().join("argv.log");
        let page1_path = temp.path().join("page1.json");
        let page2_path = temp.path().join("page2.json");

        std::fs::write(
            &page1_path,
            r#"{
                "data": {
                    "repository": {
                        "pullRequest": {
                            "reviewThreads": {
                                "pageInfo": { "hasNextPage": true, "endCursor": "c1" },
                                "nodes": [
                                    {
                                        "id": "PRRT_resolved_p1",
                                        "path": "README.md",
                                        "line": 1,
                                        "originalLine": 1,
                                        "isResolved": true,
                                        "isOutdated": false,
                                        "comments": { "nodes": [{ "id": "C0", "body": "Resolved" }] }
                                    }
                                ]
                            }
                        }
                    }
                }
            }"#,
        )
        .unwrap();
        std::fs::write(
            &page2_path,
            r#"{
                "data": {
                    "repository": {
                        "pullRequest": {
                            "reviewThreads": {
                                "pageInfo": { "hasNextPage": false, "endCursor": null },
                                "nodes": [
                                    {
                                        "id": "PRRT_unresolved_p2",
                                        "path": "src/lib.rs",
                                        "line": 42,
                                        "originalLine": 40,
                                        "isResolved": false,
                                        "isOutdated": false,
                                        "comments": {
                                            "pageInfo": { "hasNextPage": true },
                                            "nodes": [{ "id": "C1", "body": "Fix race.", "author": { "login": "alice" } }]
                                        }
                                    }
                                ]
                            }
                        }
                    }
                }
            }"#,
        )
        .unwrap();

        #[cfg(windows)]
        let stub_path = {
            let bin = temp.path().join("gh.cmd");
            let script = format!(
                "@echo off\r\n\
echo %*>>\"{}\"\r\n\
echo %* | findstr /C:\"cursor=c1\" >NUL\r\n\
if errorlevel 1 (\r\n\
  type \"{}\"\r\n\
) else (\r\n\
  type \"{}\"\r\n\
)\r\n\
exit /b 0\r\n",
                argv_log.display(),
                page1_path.display(),
                page2_path.display()
            );
            std::fs::write(&bin, script).unwrap();
            bin
        };
        #[cfg(unix)]
        let stub_path = {
            use std::os::unix::fs::PermissionsExt;
            let bin = temp.path().join("gh");
            let script = format!(
                "#!/bin/sh\nprintf '%s\\n' \"$*\" >> '{}'\ncase \"$*\" in\n  *cursor=c1*) cat '{}' ;;\n  *) cat '{}' ;;\nesac\n",
                argv_log.display(),
                page2_path.display(),
                page1_path.display()
            );
            std::fs::write(&bin, script).unwrap();
            let mut perms = std::fs::metadata(&bin).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&bin, perms).unwrap();
            bin
        };

        let provider = GitHubCliProvider::from_runner(std::sync::Arc::new(GhCliRunner::new(
            GhBinaryPolicy::Custom(stub_path),
        )));
        let result = provider
            .list_review_threads("github.com", "Buktal/pamu", 42)
            .await
            .unwrap();
        assert_eq!(result.threads.len(), 1);
        assert_eq!(result.threads[0].id, "PRRT_unresolved_p2");
        assert!(result.truncated);

        let recorded = std::fs::read_to_string(&argv_log).unwrap();
        // Windows cmd.exe wrappers preserve double quotes around flag values containing spaces/metacharacters.
        let has_arg = |flag: &str, prefix: &str| {
            recorded.contains(&format!("{flag} {prefix}"))
                || recorded.contains(&format!("{flag} \"{prefix}"))
        };
        assert!(has_arg("-f", "query="), "recorded argv: {recorded}");
        assert!(has_arg("-f", "owner=Buktal"), "recorded argv: {recorded}");
        assert!(has_arg("-f", "name=pamu"), "recorded argv: {recorded}");
        assert!(has_arg("-F", "number=42"), "recorded argv: {recorded}");
        assert!(has_arg("-f", "cursor=c1"), "recorded argv: {recorded}");
    }

    /// Verifies `list_review_threads` stops cleanly with `truncated = true` on repeated `endCursor`.
    #[tokio::test]
    async fn github_provider_list_review_threads_breaks_on_repeated_cursor() {
        use super::super::github::cli::{GhBinaryPolicy, GhCliRunner};
        use super::super::github::provider::GitHubCliProvider;
        use super::super::provider::PullRequestProvider;

        let temp = tempfile::tempdir().unwrap();
        let page_path = temp.path().join("loop.json");
        let calls_log = temp.path().join("calls.log");
        std::fs::write(
            &page_path,
            r#"{
                "data": {
                    "repository": {
                        "pullRequest": {
                            "reviewThreads": {
                                "pageInfo": { "hasNextPage": true, "endCursor": "stuck" },
                                "nodes": [
                                    {
                                        "id": "PRRT_loop",
                                        "path": "src/lib.rs",
                                        "line": 1,
                                        "originalLine": 1,
                                        "isResolved": false,
                                        "isOutdated": false,
                                        "comments": { "nodes": [{ "id": "C1", "body": "Looping" }] }
                                    }
                                ]
                            }
                        }
                    }
                }
            }"#,
        )
        .unwrap();
        #[cfg(windows)]
        let stub_path = {
            let bin = temp.path().join("gh.cmd");
            std::fs::write(
                &bin,
                format!(
                    "@echo off\r\necho x>>\"{}\"\r\ntype \"{}\"\r\nexit /b 0\r\n",
                    calls_log.display(),
                    page_path.display()
                ),
            )
            .unwrap();
            bin
        };
        #[cfg(unix)]
        let stub_path = {
            use std::os::unix::fs::PermissionsExt;
            let bin = temp.path().join("gh");
            std::fs::write(
                &bin,
                format!(
                    "#!/bin/sh\necho x >> '{}'\ncat '{}'\n",
                    calls_log.display(),
                    page_path.display()
                ),
            )
            .unwrap();
            let mut perms = std::fs::metadata(&bin).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&bin, perms).unwrap();
            bin
        };
        let provider = GitHubCliProvider::from_runner(std::sync::Arc::new(GhCliRunner::new(
            GhBinaryPolicy::Custom(stub_path),
        )));
        let result = provider
            .list_review_threads("github.com", "Buktal/pamu", 7)
            .await
            .unwrap();
        assert!(result.truncated);
        assert_eq!(result.threads.len(), 1);
        assert_eq!(result.total_unresolved_count, 1);
        let calls = std::fs::read_to_string(&calls_log).unwrap();
        assert_eq!(calls.lines().count(), 2);
    }

    /// Verifies `build_check_log_excerpt_result` omits `total_lines` when stream-truncated.
    #[test]
    fn build_check_log_excerpt_result_omits_total_lines_when_stream_truncated() {
        use super::super::github::feedback::{GitHubActionsTarget, build_check_log_excerpt_result};

        let target = GitHubActionsTarget {
            run_id: 1,
            job_id: Some(2),
        };
        let res = build_check_log_excerpt_result(&target, "a\nb\nc", true, 123);
        assert!(res.truncated);
        assert_eq!(res.total_lines, None);
    }

    #[test]
    fn round12_parse_gh_review_threads_page_rejects_errors_even_with_non_null_data() {
        use super::super::github::feedback::parse_gh_review_threads_page_json;

        let err = parse_gh_review_threads_page_json(
            r#"{
                "data": { "repository": null },
                "errors": [{ "message": "Could not resolve to a Repository" }]
            }"#,
        )
        .err()
        .expect("GraphQL errors with non-null data must return Err");
        assert!(
            err.to_string()
                .contains("Could not resolve to a Repository"),
            "unexpected error message: {err}"
        );
    }

    /// Verifies multi-forge routing across GitHub, GitLab, ported/unported self-hosted custom domains,
    /// cache-hit `forge_kind` preservation, explicit vs cached feedback routing, and Bitbucket downgrade.
    #[tokio::test]
    async fn multi_forge_router_disambiguates_custom_domains_across_status_create_and_feedback() {
        use super::super::{
            PullRequestCheckLogRequest, PullRequestCheckLogResult, PullRequestProviderRegistry,
            PullRequestReviewThreadsRequest, PullRequestReviewThreadsResult,
        };

        struct TaggedProvider {
            forge: PullRequestForgeKind,
            claimed_hosts: Vec<String>,
            installed: bool,
            authenticated: bool,
            review_calls: AtomicUsize,
            log_calls: AtomicUsize,
            create_calls: AtomicUsize,
            fail_create_mr_exists: StdMutex<bool>,
            open_mr: StdMutex<Option<PullRequestSnapshot>>,
        }

        impl PullRequestProvider for TaggedProvider {
            fn probe_auth<'a>(
                &'a self,
                host: &'a str,
            ) -> PullRequestProviderFuture<'a, Result<ProviderAuthProbe, RuntimeError>>
            {
                let claimed = self
                    .claimed_hosts
                    .iter()
                    .any(|h| h.eq_ignore_ascii_case(host));
                let probe = ProviderAuthProbe {
                    installed: self.installed,
                    version: self.installed.then(|| "1.53.0".into()),
                    authenticated: self.authenticated && claimed,
                    account: (self.authenticated && claimed).then(|| "dev".into()),
                    claimed_hosts: if self.installed {
                        self.claimed_hosts.clone()
                    } else {
                        Vec::new()
                    },
                };
                Box::pin(async move { Ok(probe) })
            }

            fn find_open_pull_request<'a>(
                &'a self,
                _branch: PullRequestBranchRef<'a>,
            ) -> PullRequestProviderFuture<'a, Result<Option<PullRequestSnapshot>, RuntimeError>>
            {
                let mr = self.open_mr.lock().unwrap().clone();
                Box::pin(async move { Ok(mr) })
            }

            fn find_branch_pull_request<'a>(
                &'a self,
                branch: PullRequestBranchRef<'a>,
            ) -> PullRequestProviderFuture<'a, Result<Option<PullRequestSnapshot>, RuntimeError>>
            {
                let mut snap = sample_snapshot(42, branch.head_branch, "main", false);
                snap.forge_kind = self.forge;
                snap.host = branch.host.to_string();
                snap.repository_key = branch.repository_key.to_string();
                snap.url = if self.forge == PullRequestForgeKind::GitLab {
                    format!(
                        "https://{}/{}/-/merge_requests/42",
                        branch.host, branch.repository_key
                    )
                } else {
                    format!("https://{}/{}/pull/42", branch.host, branch.repository_key)
                };
                Box::pin(async move { Ok(Some(snap)) })
            }

            fn view_pull_request<'a>(
                &'a self,
                host: &'a str,
                repository_key: &'a str,
                pr_number: u64,
            ) -> PullRequestProviderFuture<'a, Result<PullRequestSnapshot, RuntimeError>>
            {
                let mut snap = sample_snapshot(pr_number, "feat/custom", "main", false);
                snap.forge_kind = self.forge;
                snap.host = host.to_string();
                snap.repository_key = repository_key.to_string();
                Box::pin(async move { Ok(snap) })
            }

            fn create_pull_request<'a>(
                &'a self,
                params: CreateProviderPullRequestParams,
            ) -> PullRequestProviderFuture<'a, Result<PullRequestSnapshot, RuntimeError>>
            {
                self.create_calls.fetch_add(1, Ordering::SeqCst);
                let should_conflict = *self.fail_create_mr_exists.lock().unwrap();
                Box::pin(async move {
                    if should_conflict {
                        let mut existing =
                            sample_snapshot(99, &params.head_branch, &params.base_branch, false);
                        existing.forge_kind = self.forge;
                        existing.host = params.host;
                        existing.repository_key = params.repository_key;
                        *self.open_mr.lock().unwrap() = Some(existing);
                        return Err(RuntimeError::PullRequest(PullRequestError::CommandFailed(
                            "Another open merge request already exists for this source branch: !99"
                                .into(),
                        )));
                    }
                    let mut snap =
                        sample_snapshot(42, &params.head_branch, &params.base_branch, params.draft);
                    snap.forge_kind = self.forge;
                    snap.host = params.host;
                    snap.repository_key = params.repository_key;
                    Ok(snap)
                })
            }

            fn list_review_threads<'a>(
                &'a self,
                _host: &'a str,
                _repository_key: &'a str,
                _pr_number: u64,
            ) -> PullRequestProviderFuture<'a, Result<PullRequestReviewThreadsResult, RuntimeError>>
            {
                self.review_calls.fetch_add(1, Ordering::SeqCst);
                let count = if self.forge == PullRequestForgeKind::GitLab {
                    2
                } else {
                    1
                };
                Box::pin(async move {
                    Ok(PullRequestReviewThreadsResult {
                        threads: Vec::new(),
                        total_unresolved_count: count,
                        truncated: false,
                        fetched_at: 10,
                    })
                })
            }

            fn get_check_log<'a>(
                &'a self,
                _request: PullRequestCheckLogRequest,
            ) -> PullRequestProviderFuture<'a, Result<PullRequestCheckLogResult, RuntimeError>>
            {
                self.log_calls.fetch_add(1, Ordering::SeqCst);
                let tag = if self.forge == PullRequestForgeKind::GitLab {
                    "gitlab-trace"
                } else {
                    "github-log"
                };
                Box::pin(async move {
                    Ok(PullRequestCheckLogResult {
                        available: true,
                        unavailable_reason: None,
                        message: None,
                        run_id: None,
                        job_id: Some(77),
                        excerpt: Some(tag.into()),
                        truncated: false,
                        total_lines: Some(1),
                        fetched_at: 10,
                    })
                })
            }
        }

        let gh_provider = Arc::new(TaggedProvider {
            forge: PullRequestForgeKind::GitHubEnterprise,
            claimed_hosts: vec!["github.com".into(), "ghe.corp.internal".into()],
            installed: true,
            authenticated: true,
            review_calls: AtomicUsize::new(0),
            log_calls: AtomicUsize::new(0),
            create_calls: AtomicUsize::new(0),
            fail_create_mr_exists: StdMutex::new(false),
            open_mr: StdMutex::new(None),
        });
        let gl_provider = Arc::new(TaggedProvider {
            forge: PullRequestForgeKind::GitLab,
            claimed_hosts: vec![
                "gitlab.com".into(),
                "code.corp.internal".into(),
                "code.corp.internal:8443".into(),
            ],
            installed: true,
            authenticated: true,
            review_calls: AtomicUsize::new(0),
            log_calls: AtomicUsize::new(0),
            create_calls: AtomicUsize::new(0),
            fail_create_mr_exists: StdMutex::new(true),
            open_mr: StdMutex::new(None),
        });

        let registry = PullRequestProviderRegistry::new()
            .with_github(gh_provider.clone())
            .with_gitlab(gl_provider.clone());

        let (root, gl_work) =
            setup_github_repo("https://code.corp.internal:8443/team/sub/service.git");
        run_git(&gl_work, &["checkout", "-b", "feat/self-hosted-gl"]);
        run_git(
            &gl_work,
            &[
                "update-ref",
                "refs/remotes/origin/feat/self-hosted-gl",
                "HEAD",
            ],
        );

        let services = crate::RuntimeBuilder::new(
            root.path().join("agent.sqlite3"),
            [Arc::new(DummyProvider) as Arc<dyn ProviderAdapter>],
        )
        .pull_request_registry(registry.clone())
        .build_services()
        .unwrap();
        let ws = services
            .runtime
            .register_workspace(gl_work.clone())
            .await
            .unwrap();

        let clock_ms = Arc::new(AtomicI64::new(9_000_000));
        let clock_reader = Arc::clone(&clock_ms);
        let pr_service = PullRequestService::with_registry_and_cache(
            services.runtime.clone(),
            services.git.clone(),
            registry,
            PR_CACHE_MAX_ENTRIES,
            PR_CACHE_TTL_MS as i64,
            Arc::new(move || clock_reader.load(Ordering::SeqCst)),
        );

        // 1. Custom ported GitLab domain resolves to GitLab (skipping gh) and preserves forge_kind on cache hit.
        let cold = pr_service
            .get_branch_pull_request(BranchPullRequestStatusRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: None,
                force_refresh: false,
            })
            .await
            .unwrap();
        assert!(cold.available);
        assert_eq!(cold.forge_kind, PullRequestForgeKind::GitLab);
        assert_eq!(
            cold.pull_request.as_ref().map(|pr| pr.forge_kind),
            Some(PullRequestForgeKind::GitLab)
        );
        assert!(cold.compare_url.as_deref().is_some_and(|u| {
            u.contains("code.corp.internal:8443/team/sub/service/-/merge_requests/new")
        }));

        clock_ms.fetch_add(10_000, Ordering::SeqCst);
        let warm = pr_service
            .get_branch_pull_request(BranchPullRequestStatusRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: None,
                force_refresh: false,
            })
            .await
            .unwrap();
        assert!(warm.from_cache);
        assert_eq!(
            warm.forge_kind,
            PullRequestForgeKind::GitLab,
            "warm cache hit on custom self-hosted GitLab domain must keep GitLab forge_kind"
        );

        // 2. Feedback routes via cached host->forge mapping even when explicit forge_kind is omitted.
        let cached_threads = pr_service
            .list_pull_request_review_threads(PullRequestReviewThreadsRequest {
                forge_kind: None,
                host: "code.corp.internal:8443".into(),
                repository_key: "team/sub/service".into(),
                pr_number: 42,
            })
            .await
            .unwrap();
        assert_eq!(cached_threads.total_unresolved_count, 2);
        assert_eq!(gl_provider.review_calls.load(Ordering::SeqCst), 1);
        assert_eq!(gh_provider.review_calls.load(Ordering::SeqCst), 0);

        // 3. Explicit forge_kind unambiguously routes custom GHE vs self-hosted GitLab check logs.
        let gl_log = pr_service
            .get_pull_request_check_log(PullRequestCheckLogRequest {
                forge_kind: Some(PullRequestForgeKind::GitLab),
                host: "code.corp.internal".into(),
                repository_key: "team/sub/service".into(),
                pr_number: 42,
                check_name: "test".into(),
                workflow_name: None,
                details_url: Some("https://code.corp.internal/team/sub/service/-/jobs/77".into()),
            })
            .await
            .unwrap();
        assert_eq!(gl_log.excerpt.as_deref(), Some("gitlab-trace"));

        let ghe_log = pr_service
            .get_pull_request_check_log(PullRequestCheckLogRequest {
                forge_kind: Some(PullRequestForgeKind::GitHubEnterprise),
                host: "ghe.corp.internal".into(),
                repository_key: "org/repo".into(),
                pr_number: 42,
                check_name: "ci".into(),
                workflow_name: None,
                details_url: Some("https://ghe.corp.internal/org/repo/actions/runs/1/job/2".into()),
            })
            .await
            .unwrap();
        assert_eq!(ghe_log.excerpt.as_deref(), Some("github-log"));
        assert_eq!(gl_provider.log_calls.load(Ordering::SeqCst), 1);
        assert_eq!(gh_provider.log_calls.load(Ordering::SeqCst), 1);

        // 4. GitLab duplicate MR 409 conflict maps to `OpenedExisting` without retrying create.
        let raced = pr_service
            .create_pull_request(CreatePullRequestRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: None,
                target_remote: None,
                base_branch: "main".into(),
                title: "feat: race mr".into(),
                body: String::new(),
                draft: false,
            })
            .await
            .unwrap();
        assert_eq!(raced.outcome, CreatePullRequestOutcome::OpenedExisting);
        assert_eq!(raced.pull_request.number, 99);
        assert_eq!(gl_provider.create_calls.load(Ordering::SeqCst), 1);

        // 5. Unsupported forge (Bitbucket) still honestly returns `UnsupportedHost` + compare URL.
        let (_bb_root, bb_work) = setup_github_repo("https://bitbucket.org/org/repo.git");
        run_git(&bb_work, &["checkout", "-b", "feat/bb"]);
        let bb_ws = services.runtime.register_workspace(bb_work).await.unwrap();
        let bb_status = pr_service
            .get_branch_pull_request(BranchPullRequestStatusRequest {
                workspace_id: bb_ws.id,
                worktree_path: None,
                thread_id: None,
                force_refresh: false,
            })
            .await
            .unwrap();
        assert!(!bb_status.available);
        assert_eq!(
            bb_status.unavailable_reason,
            Some(PullRequestUnavailableReason::UnsupportedHost)
        );
        assert_eq!(bb_status.forge_kind, PullRequestForgeKind::Bitbucket);
        assert!(
            bb_status
                .compare_url
                .as_deref()
                .is_some_and(|u| u.contains("bitbucket.org/org/repo/pull-requests/new"))
        );
    }

    /// Verifies GitLab host/port validation, nested subgroup path encoding, `glab auth status`
    /// text parsing (multi-host, ported host, 401 failure), and failure classification with redaction.
    #[test]
    fn gitlab_cli_host_path_auth_and_error_helpers_enforce_invariants() {
        use super::super::gitlab::{
            classify_glab_cli_failure, encode_gitlab_project_path, parse_glab_auth_status_text,
            parse_glab_version_output, validate_gitlab_host, validate_gitlab_repository_key,
        };

        assert_eq!(
            parse_glab_version_output("glab version 1.53.0 (2025-02-11)\n").as_deref(),
            Some("1.53.0")
        );

        let default_host = validate_gitlab_host("GitLab.COM:443").unwrap();
        assert_eq!(default_host.normalized, "gitlab.com");
        assert_eq!(default_host.hostname, "gitlab.com");
        assert_eq!(default_host.port, None);
        assert!(!default_host.uses_env_host());

        let ported_host = validate_gitlab_host("GitLab.Corp.Internal:8443").unwrap();
        assert_eq!(ported_host.normalized, "gitlab.corp.internal:8443");
        assert_eq!(ported_host.hostname, "gitlab.corp.internal");
        assert_eq!(ported_host.port, Some(8443));
        assert!(ported_host.uses_env_host());
        assert_eq!(ported_host.env_host(), Some("gitlab.corp.internal:8443"));

        for bad_host in [
            "",
            "-evil.example.com",
            "gitlab.com/path",
            "gitlab.com:0",
            "gitlab.com:70000",
            "gitlab..com",
        ] {
            assert!(
                validate_gitlab_host(bad_host).is_err(),
                "expected rejection for {bad_host:?}"
            );
        }

        assert_eq!(
            validate_gitlab_repository_key("org/div/team/service").unwrap(),
            "org/div/team/service"
        );
        assert_eq!(
            encode_gitlab_project_path("org/div/team/service").unwrap(),
            "org%2Fdiv%2Fteam%2Fservice"
        );
        for bad_repo in ["single", "../escape", "org/-bad", "org/sub/.."] {
            assert!(
                validate_gitlab_repository_key(bad_repo).is_err(),
                "expected rejection for {bad_repo:?}"
            );
        }

        let auth_text = "\
gitlab.com
  ✓ Logged in to gitlab.com as alice (/home/alice/.config/glab-cli/config.yml)
  ✓ API calls for gitlab.com are made over https protocol
gitlab.corp.internal:8443
  ✓ Logged in to https://gitlab.corp.internal:8443 as corp-dev (GITLAB_TOKEN)
broken.example.com
  x broken.example.com: API call failed: 401 Unauthorized
";
        let auth = parse_glab_auth_status_text(auth_text);
        assert_eq!(
            auth.active_account_for_host("gitlab.com")
                .map(|a| a.login.as_str()),
            Some("alice")
        );
        assert_eq!(
            auth.active_account_for_host("gitlab.corp.internal:8443")
                .map(|a| a.login.as_str()),
            Some("corp-dev")
        );
        assert!(auth.active_account_for_host("broken.example.com").is_none());
        assert_eq!(
            auth.authenticated_hosts(),
            vec![
                "gitlab.com".to_string(),
                "gitlab.corp.internal:8443".to_string()
            ]
        );

        assert!(matches!(
            classify_glab_cli_failure("401 Unauthorized: run glab auth login"),
            PullRequestError::GlabUnauthenticated
        ));
        assert!(matches!(
            classify_glab_cli_failure("403 Forbidden: you are not allowed to merge"),
            PullRequestError::PermissionDenied
        ));
        let leaked = classify_glab_cli_failure(
            "POST https://oauth2:glpat-secret999@gitlab.corp.internal:8443/api/v4 failed",
        );
        match leaked {
            PullRequestError::CommandFailed(msg) => {
                assert!(!msg.contains("glpat-secret999"));
                assert!(msg.contains("[REDACTED]@gitlab.corp.internal:8443"));
            }
            other => panic!("expected CommandFailed, got {other:?}"),
        }
    }

    /// Verifies GitLab unresolved discussion parsing filters resolved/system notes and parses job URLs safely.
    #[test]
    fn gitlab_feedback_parses_unresolved_discussions_and_validates_job_urls() {
        use super::super::gitlab::feedback::{
            GitLabJobTarget, parse_gitlab_discussions_page_json, parse_gitlab_job_target,
        };

        let discussions_json = r#"[
            {
                "id": "disc-unresolved-1",
                "notes": [
                    {
                        "id": 1001,
                        "body": "Please add bounds check here.",
                        "author": { "username": "alice", "name": "Alice" },
                        "created_at": "2026-12-03T10:00:00Z",
                        "system": false,
                        "resolvable": true,
                        "resolved": false,
                        "position": {
                            "new_path": "core/runtime/src/lib.rs",
                            "old_path": "core/runtime/src/lib.rs",
                            "new_line": 55,
                            "old_line": 52
                        }
                    },
                    {
                        "id": 1002,
                        "body": "assigned to @bob",
                        "author": { "username": "alice" },
                        "system": true,
                        "resolvable": false,
                        "resolved": false
                    }
                ]
            },
            {
                "id": "disc-resolved-2",
                "notes": [
                    {
                        "id": 1003,
                        "body": "Already fixed",
                        "author": { "username": "bob" },
                        "system": false,
                        "resolvable": true,
                        "resolved": true
                    }
                ]
            },
            {
                "id": "disc-nonresolvable-3",
                "notes": [
                    {
                        "id": 1004,
                        "body": "General comment",
                        "author": { "username": "carol" },
                        "system": false,
                        "resolvable": false,
                        "resolved": false
                    }
                ]
            }
        ]"#;
        let parsed = parse_gitlab_discussions_page_json(
            "gitlab.corp.internal:8443",
            "team/sub/service",
            17,
            discussions_json,
        )
        .unwrap();
        assert_eq!(parsed.raw_count, 3);
        assert_eq!(parsed.threads.len(), 1);
        assert_eq!(parsed.threads[0].id, "disc-unresolved-1");
        assert_eq!(parsed.threads[0].path, "core/runtime/src/lib.rs");
        assert_eq!(parsed.threads[0].line, Some(55));
        assert_eq!(parsed.threads[0].original_line, Some(52));
        assert_eq!(parsed.threads[0].comments.len(), 1);
        assert_eq!(
            parsed.threads[0].comments[0].url.as_deref(),
            Some(
                "https://gitlab.corp.internal:8443/team/sub/service/-/merge_requests/17#note_1001"
            )
        );

        assert_eq!(
            parse_gitlab_job_target(
                "gitlab.corp.internal:8443",
                "https://gitlab.corp.internal:8443/team/sub/service/-/jobs/98765"
            ),
            Some(GitLabJobTarget {
                project_path: "team/sub/service".into(),
                job_id: 98_765,
            })
        );
        // Multi-project downstream pipeline job on the same host is accepted.
        assert_eq!(
            parse_gitlab_job_target(
                "gitlab.corp.internal:8443",
                "https://gitlab.corp.internal:8443/team/downstream-lib/-/jobs/54321"
            ),
            Some(GitLabJobTarget {
                project_path: "team/downstream-lib".into(),
                job_id: 54_321,
            })
        );
        // Mismatched port or host or external check URL is rejected.
        assert!(
            parse_gitlab_job_target(
                "gitlab.corp.internal:8443",
                "https://gitlab.corp.internal/team/sub/service/-/jobs/98765"
            )
            .is_none()
        );
        assert!(
            parse_gitlab_job_target(
                "gitlab.com",
                "https://evil.example.com/team/sub/service/-/jobs/98765"
            )
            .is_none()
        );
    }

    /// Verifies `GlabCliRunner` enforces `Disabled` policy -> `GlabNotInstalled` and timeout reclamation.
    #[tokio::test]
    async fn glab_cli_runner_enforces_disabled_policy_and_timeout() {
        use super::super::gitlab::{GlabBinaryPolicy, GlabCliRunner};

        let disabled = GlabCliRunner::new(GlabBinaryPolicy::Disabled);
        let err = disabled
            .run_for_host(None, &["--version"])
            .await
            .expect_err("disabled glab must return GlabNotInstalled");
        assert_eq!(err.code(), CommandFailureCode::PullRequestGlabNotInstalled);

        let (shell, sleep_args): (std::path::PathBuf, Vec<&str>) = if cfg!(windows) {
            (
                std::path::PathBuf::from(r"C:\Windows\System32\cmd.exe"),
                vec!["/C", "ping -n 6 127.0.0.1 >NUL"],
            )
        } else {
            (std::path::PathBuf::from("/bin/sh"), vec!["-c", "sleep 5"])
        };
        let fast_timeout = GlabCliRunner::with_bounds(
            GlabBinaryPolicy::Custom(shell),
            2,
            Duration::from_millis(150),
        );
        let timeout_err = fast_timeout
            .run_for_host(None, &sleep_args)
            .await
            .expect_err("slow glab child must time out and be reclaimed");
        assert_eq!(timeout_err.code(), CommandFailureCode::PullRequestTimeout);
    }

    /// Verifies PR/MR reference parsing across shorthands, GitHub/GHE/GitLab URLs, nested subgroups,
    /// ported hosts, and malformed/credential-bearing inputs.
    #[test]
    fn parses_pr_and_mr_references_across_shorthands_urls_and_rejects_malformed_inputs() {
        use super::super::reference::{
            ParsedPullRequestRef, PullRequestRefForgeHint, parse_pull_request_reference,
        };

        assert_eq!(
            parse_pull_request_reference("#123").unwrap(),
            ParsedPullRequestRef::Number {
                number: 123,
                forge_hint: PullRequestRefForgeHint::GitHub,
            }
        );
        assert_eq!(
            parse_pull_request_reference("!45").unwrap(),
            ParsedPullRequestRef::Number {
                number: 45,
                forge_hint: PullRequestRefForgeHint::GitLab,
            }
        );
        assert_eq!(
            parse_pull_request_reference(" 77 ").unwrap(),
            ParsedPullRequestRef::Number {
                number: 77,
                forge_hint: PullRequestRefForgeHint::Auto,
            }
        );
        assert_eq!(
            parse_pull_request_reference("https://github.com/org/repo/pull/88/files#diff-1")
                .unwrap(),
            ParsedPullRequestRef::Url {
                host: "github.com".into(),
                repository_key: "org/repo".into(),
                number: 88,
                forge_hint: PullRequestRefForgeHint::GitHub,
            }
        );
        assert_eq!(
            parse_pull_request_reference(
                "https://gitlab.corp.internal:8443/team/sub1/sub2/repo/-/merge_requests/45/diffs"
            )
            .unwrap(),
            ParsedPullRequestRef::Url {
                host: "gitlab.corp.internal:8443".into(),
                repository_key: "team/sub1/sub2/repo".into(),
                number: 45,
                forge_hint: PullRequestRefForgeHint::GitLab,
            }
        );
        assert_eq!(
            parse_pull_request_reference(
                "https://gitlab.example.com/team/sub/repo/merge_requests/19"
            )
            .unwrap(),
            ParsedPullRequestRef::Url {
                host: "gitlab.example.com".into(),
                repository_key: "team/sub/repo".into(),
                number: 19,
                forge_hint: PullRequestRefForgeHint::GitLab,
            }
        );

        for invalid in [
            "",
            "   ",
            "#0",
            "!0",
            "0",
            "#abc",
            "https://github.com/org/repo/issues/12",
            "https://user:pass@github.com/org/repo/pull/12",
            "ftp://github.com/org/repo/pull/12",
            "https://github.com/org/../repo/pull/12",
            "https://gitlab.com/onlyone/-/merge_requests/12",
        ] {
            let err = parse_pull_request_reference(invalid)
                .expect_err(&format!("expected invalid reference for {invalid:?}"));
            assert!(matches!(err, PullRequestError::InvalidReference));
        }
    }

    /// Verifies `CheckedOutPullRequestRef` Git branch config serialization round-trips safely and
    /// GitHub/GitLab 404 stderr outputs map to `PullRequestError::NotFound`.
    #[test]
    fn round_trips_checked_out_pr_ref_and_classifies_404_not_found() {
        use super::super::github::classify_gh_cli_failure;
        use super::super::gitlab::classify_glab_cli_failure;
        use crate::git_delivery::CheckedOutPullRequestRef;

        let encoded = CheckedOutPullRequestRef {
            forge_kind: PullRequestForgeKind::GitLab,
            host: "gitlab.corp.internal:8443".into(),
            repository_key: "team/sub/service".into(),
            pr_number: 45,
        }
        .format_git_config_value();
        assert_eq!(
            encoded,
            "gitlab|gitlab.corp.internal:8443|team/sub/service|45"
        );
        let decoded = CheckedOutPullRequestRef::parse_git_config_value(&encoded).unwrap();
        assert_eq!(decoded.forge_kind, PullRequestForgeKind::GitLab);
        assert_eq!(decoded.host, "gitlab.corp.internal:8443");
        assert_eq!(decoded.repository_key, "team/sub/service");
        assert_eq!(decoded.pr_number, 45);
        assert!(CheckedOutPullRequestRef::parse_git_config_value("invalid|value").is_none());

        assert!(matches!(
            classify_gh_cli_failure(
                "GraphQL: Could not resolve to a PullRequest with the number of 999."
            ),
            PullRequestError::NotFound
        ));
        assert!(matches!(
            classify_glab_cli_failure("glab: 404 Not Found - Merge Request not found"),
            PullRequestError::NotFound
        ));
    }

    /// Verifies GitLab cross-repo fork and unknown-project MRs refuse `refs/heads/<head_branch>`
    /// checkout fallback while confirmed same-project MRs (`source_project_id == target_project_id`)
    /// allow fallback, and verifies shared host `:port` splitting handles IPv4, domains, and IPv6.
    #[test]
    fn gitlab_checkout_fallback_blocks_cross_repo_forks_and_unknown_projects() {
        use super::super::checkout::can_fallback_to_head_branch;
        use super::super::gitlab::mr_parse::{build_gitlab_snapshot, parse_gitlab_mr_detail_json};
        use crate::git_delivery::split_host_port;

        let same_project_mr = parse_gitlab_mr_detail_json(
            r#"{
                "iid": 12,
                "web_url": "https://gitlab.example.com/team/sub/service/-/merge_requests/12",
                "title": "Same project MR",
                "state": "opened",
                "source_branch": "feat/same-repo",
                "target_branch": "main",
                "source_project_id": 100,
                "target_project_id": 100,
                "updated_at": "2026-12-04T10:00:00Z"
            }"#,
        )
        .unwrap();
        assert!(same_project_mr.is_same_project());
        let same_snap = build_gitlab_snapshot(
            "gitlab.example.com",
            "team/sub/service",
            &same_project_mr,
            None,
            Vec::new(),
            1_000,
        );
        assert_eq!(same_snap.head_owner.as_deref(), Some("team"));
        assert!(can_fallback_to_head_branch(
            PullRequestForgeKind::GitLab,
            "team/sub/service",
            &same_snap,
        ));

        // Cross-repo fork MR (source_project_id != target_project_id, even under same group).
        let fork_mr = parse_gitlab_mr_detail_json(
            r#"{
                "iid": 13,
                "web_url": "https://gitlab.example.com/team/sub/service/-/merge_requests/13",
                "title": "Cross-repo fork MR",
                "state": "opened",
                "source_branch": "main",
                "target_branch": "main",
                "source_project_id": 200,
                "target_project_id": 100,
                "updated_at": "2026-12-04T10:00:00Z"
            }"#,
        )
        .unwrap();
        assert!(!fork_mr.is_same_project());
        let fork_snap = build_gitlab_snapshot(
            "gitlab.example.com",
            "team/sub/service",
            &fork_mr,
            None,
            Vec::new(),
            1_000,
        );
        assert_eq!(fork_snap.head_owner, None);
        assert!(!can_fallback_to_head_branch(
            PullRequestForgeKind::GitLab,
            "team/sub/service",
            &fork_snap,
        ));

        // Unknown project IDs must fail closed on GitLab fallback.
        let unknown_mr = parse_gitlab_mr_detail_json(
            r#"{
                "iid": 14,
                "web_url": "https://gitlab.example.com/team/sub/service/-/merge_requests/14",
                "title": "Missing target_project_id MR",
                "state": "opened",
                "source_branch": "feat/unknown",
                "target_branch": "main",
                "source_project_id": 100,
                "updated_at": "2026-12-04T10:00:00Z"
            }"#,
        )
        .unwrap();
        assert!(!unknown_mr.is_same_project());
        let unknown_snap = build_gitlab_snapshot(
            "gitlab.example.com",
            "team/sub/service",
            &unknown_mr,
            None,
            Vec::new(),
            1_000,
        );
        assert!(!can_fallback_to_head_branch(
            PullRequestForgeKind::GitLab,
            "team/sub/service",
            &unknown_snap,
        ));

        // Shared host `:port` splitter handles standard hosts, ports, IPv6, and malformed brackets.
        assert_eq!(
            split_host_port("gitlab.local:8443"),
            ("gitlab.local", Some("8443"))
        );
        assert_eq!(split_host_port("github.com"), ("github.com", None));
        assert_eq!(split_host_port("[::1]:8443"), ("::1", Some("8443")));
        assert_eq!(split_host_port("[::1]"), ("::1", None));
        assert_eq!(split_host_port("[::1"), ("", None));
    }

    /// Verifies GitLab pipeline expansion propagates server/auth errors on `/jobs` and `/bridges`,
    /// allows 404 fallback on legacy `/bridges`, and emits the originating bridge job when a child
    /// pipeline's `/jobs` returns 404 or an empty job list so failing children never vanish.
    #[tokio::test]
    async fn gitlab_pipeline_expansion_propagates_errors_and_preserves_empty_or_404_child_bridges()
    {
        use super::super::gitlab::{
            cli::{GlabBinaryPolicy, GlabCliRunner, validate_gitlab_host},
            mr_parse::GitLabPipelineRefJson,
            pipelines::fetch_gitlab_pipeline_checks,
        };
        use crate::pull_requests::PullRequestCheckStatus;

        let dir = tempfile::tempdir().unwrap();
        let script_js = dir.path().join("fake_glab_pipelines.cjs");
        let js_body = r#"
const args = process.argv.slice(2);
const endpoint = args[args.length - 1] || "";
const match = endpoint.match(/^projects\/([^/]+)\/pipelines\/(\d+)\/(jobs|bridges)/);
if (!match) {
  process.stderr.write("unexpected endpoint: " + endpoint + "\n");
  process.exit(1);
}
const pipeId = Number(match[2]);
const kind = match[3];
if (pipeId === 100 && kind === "jobs") {
  process.stdout.write(JSON.stringify([
    { id: 1, name: "root-build", stage: "build", status: "success", allow_failure: false }
  ]));
  process.exit(0);
}
if (pipeId === 100 && kind === "bridges") {
  process.stdout.write(JSON.stringify([
    { id: 10, name: "child-404", stage: "deploy", status: "failed", allow_failure: false, downstream_pipeline: { id: 201, project_id: 99 } },
    { id: 11, name: "child-empty", stage: "deploy", status: "failed", allow_failure: false, downstream_pipeline: { id: 202, project_id: 99 } }
  ]));
  process.exit(0);
}
if (pipeId === 201 && kind === "jobs") {
  process.stderr.write("glab: 404 Not Found\n");
  process.exit(1);
}
if (pipeId === 202 && kind === "jobs") {
  process.stdout.write("[]");
  process.exit(0);
}
if (pipeId === 202 && kind === "bridges") {
  process.stderr.write("glab: 404 Not Found\n");
  process.exit(1);
}
if (pipeId === 300 && kind === "jobs") {
  process.stdout.write(JSON.stringify([
    { id: 3, name: "legacy-job", stage: "test", status: "success", allow_failure: false }
  ]));
  process.exit(0);
}
if (pipeId === 300 && kind === "bridges") {
  process.stderr.write("glab: 404 Not Found\n");
  process.exit(1);
}
if (pipeId === 400 && kind === "jobs") {
  process.stderr.write("HTTP 500 Internal Server Error\n");
  process.exit(1);
}
if (pipeId === 500 && kind === "jobs") {
  process.stdout.write("[]");
  process.exit(0);
}
if (pipeId === 500 && kind === "bridges") {
  process.stderr.write("HTTP 502 Bad Gateway\n");
  process.exit(1);
}
if (pipeId === 600 && kind === "jobs") {
  process.stdout.write("[]");
  process.exit(0);
}
if (pipeId === 600 && kind === "bridges") {
  process.stdout.write(JSON.stringify([
    { id: 60, name: "child-500", stage: "deploy", status: "failed", allow_failure: false, downstream_pipeline: { id: 601, project_id: 99 } }
  ]));
  process.exit(0);
}
if (pipeId === 601 && kind === "jobs") {
  process.stderr.write("HTTP 500 Internal Server Error\n");
  process.exit(1);
}
process.stderr.write("unhandled pipeline " + pipeId + " " + kind + "\n");
process.exit(1);
"#;
        fs::write(&script_js, js_body).unwrap();

        let js_runtime = pamu_platform::process::find_executable_in_path("node")
            .or_else(|| pamu_platform::process::find_executable_in_path("bun"))
            .expect("node or bun must be installed in PATH");

        #[cfg(windows)]
        let stub_bin = {
            let bin = dir.path().join("glab.cmd");
            fs::write(
                &bin,
                format!(
                    "@echo off\r\n\"{}\" \"{}\" %*\r\nexit /b %ERRORLEVEL%\r\n",
                    js_runtime.display(),
                    script_js.display()
                ),
            )
            .unwrap();
            bin
        };
        #[cfg(not(windows))]
        let stub_bin = {
            use std::os::unix::fs::PermissionsExt;
            let bin = dir.path().join("glab");
            fs::write(
                &bin,
                format!(
                    "#!/bin/sh\nexec '{}' '{}' \"$@\"\n",
                    js_runtime.display(),
                    script_js.display()
                ),
            )
            .unwrap();
            let mut perms = fs::metadata(&bin).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&bin, perms).unwrap();
            bin
        };

        let runner = Arc::new(GlabCliRunner::new(GlabBinaryPolicy::Custom(stub_bin)));
        let host = validate_gitlab_host("gitlab.com").unwrap();
        let make_ref = |id: u64| GitLabPipelineRefJson {
            id,
            project_id: Some(42),
            status: Some("failed".into()),
            web_url: None,
        };

        // 1. Child bridge pipelines returning 404 or empty jobs emit their originating failed bridges.
        let checks = fetch_gitlab_pipeline_checks(&runner, &host, "org%2Frepo", &make_ref(100))
            .await
            .unwrap();
        let names_and_statuses: Vec<(&str, PullRequestCheckStatus)> =
            checks.iter().map(|c| (c.name.as_str(), c.status)).collect();
        assert!(names_and_statuses.contains(&("root-build", PullRequestCheckStatus::Success)));
        assert!(names_and_statuses.contains(&("child-404", PullRequestCheckStatus::Failure)));
        assert!(names_and_statuses.contains(&("child-empty", PullRequestCheckStatus::Failure)));

        // 2. Legacy GitLab returning 404 on `/bridges` still succeeds with root jobs.
        let legacy = fetch_gitlab_pipeline_checks(&runner, &host, "org%2Frepo", &make_ref(300))
            .await
            .unwrap();
        assert_eq!(legacy.len(), 1);
        assert_eq!(legacy[0].name, "legacy-job");

        // 3. Server errors on root `/jobs`, root `/bridges`, or child `/jobs` propagate instead of swallowing.
        for failing_pipeline in [400, 500, 600] {
            let err = fetch_gitlab_pipeline_checks(
                &runner,
                &host,
                "org%2Frepo",
                &make_ref(failing_pipeline),
            )
            .await
            .expect_err("5xx pipeline API error must propagate fail-fast");
            assert!(matches!(
                err,
                RuntimeError::PullRequest(PullRequestError::CommandFailed(_))
            ));
        }
    }

    /// Verifies same-repo PR lookups always populate `head_owner` and `is_cross_repository = false`,
    /// rejecting external fork PRs that share the same branch name and isolating cache entries by owner/fork.
    #[tokio::test]
    async fn same_repo_pr_lookup_rejects_external_fork_pr_with_same_branch_name() {
        use super::super::{
            cache::PullRequestCache, github::provider::select_best_branch_pr, parse_gh_pr_list_json,
        };

        // 1. Parse `gh pr list` JSON carrying `isCrossRepository` and `headRepositoryOwner`.
        let raw_list = r#"[
            {
                "number": 401,
                "url": "https://github.com/Buktal/pamu/pull/401",
                "title": "External fork fix",
                "state": "OPEN",
                "isDraft": false,
                "headRefName": "fix/login",
                "headRepositoryOwner": { "login": "external-contributor" },
                "isCrossRepository": true,
                "baseRefName": "main",
                "updatedAt": "2026-12-03T12:00:00Z"
            },
            {
                "number": 402,
                "url": "https://github.com/Buktal/pamu/pull/402",
                "title": "Upstream same-repo fix",
                "state": "OPEN",
                "isDraft": false,
                "headRefName": "fix/login",
                "headRepositoryOwner": { "login": "Buktal" },
                "isCrossRepository": false,
                "baseRefName": "main",
                "updatedAt": "2026-12-03T11:00:00Z"
            }
        ]"#;
        let parsed = parse_gh_pr_list_json("github.com", "Buktal/pamu", raw_list, 1_000).unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].is_cross_repository, Some(true));
        assert_eq!(parsed[1].is_cross_repository, Some(false));

        // Same-repo selection must pick #402 even though fork PR #401 has a newer updatedAt.
        let same_repo =
            select_best_branch_pr(parsed.clone(), "fix/login", Some("Buktal"), false, false);
        assert_eq!(same_repo.map(|pr| pr.number), Some(402));

        // If only an external fork PR exists, same-repo lookup must return None instead of hijacking.
        let fork_only = vec![parsed[0].clone()];
        assert!(
            select_best_branch_pr(fork_only.clone(), "fix/login", Some("Buktal"), false, false)
                .is_none()
        );
        // Even if `headRepositoryOwner` was omitted by an older payload, `isCrossRepository: true` still rejects it.
        let mut fork_missing_owner = parsed[0].clone();
        fork_missing_owner.head_owner = None;
        assert!(
            select_best_branch_pr(
                vec![fork_missing_owner],
                "fix/login",
                Some("Buktal"),
                false,
                false,
            )
            .is_none()
        );
        // Meanwhile an explicit cross-repo fork lookup for `external-contributor` still matches #401.
        let fork_match = select_best_branch_pr(
            fork_only,
            "fix/login",
            Some("external-contributor"),
            true,
            false,
        );
        assert_eq!(fork_match.map(|pr| pr.number), Some(401));

        // 2. Service level: same-repo workspace passes `head_owner = Some("Buktal")` and `is_cross_repository = false`
        //    and does not emit `owner:` prefix in same-repo compare URLs.
        let (root, work) = setup_github_repo("https://github.com/Buktal/pamu.git");
        run_git(&work, &["checkout", "-b", "fix/login"]);
        fs::write(work.join("login.txt"), "ok\n").unwrap();
        run_git(&work, &["add", "login.txt"]);
        run_git(&work, &["commit", "-m", "fix login"]);

        let provider = Arc::new(FakePullRequestProvider::default());
        let services = crate::RuntimeBuilder::new(
            root.path().join("agent.sqlite3"),
            [Arc::new(DummyProvider) as Arc<dyn ProviderAdapter>],
        )
        .services_options(RuntimeServicesOptions::default())
        .pull_request_provider(provider.clone())
        .build_services()
        .unwrap();
        let ws = services
            .runtime
            .register_workspace(work.clone())
            .await
            .unwrap();
        let pr_service = PullRequestService::new(
            services.runtime.clone(),
            services.git.clone(),
            provider.clone(),
        );

        let status = pr_service
            .get_branch_pull_request(BranchPullRequestStatusRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: None,
                force_refresh: true,
            })
            .await
            .unwrap();
        assert!(status.available);
        assert_eq!(
            *provider.last_branch_query.lock().unwrap(),
            Some((Some("Buktal".to_string()), false))
        );

        let prepared = pr_service
            .prepare_pull_request(PreparePullRequestRequest {
                workspace_id: ws.id,
                worktree_path: None,
                thread_id: None,
                target_remote: None,
            })
            .await
            .unwrap();
        assert_eq!(prepared.head_owner.as_deref(), Some("Buktal"));
        assert!(!prepared.is_cross_repo_fork);
        assert_eq!(
            prepared.compare_url.as_deref(),
            Some("https://github.com/Buktal/pamu/compare/main...fix/login?expand=1")
        );

        // 3. Cache keys isolate same-repo vs cross-repo fork entries for the same branch and invalidate together.
        let mut cache = PullRequestCache::default();
        let same_key = PullRequestCacheKey::for_branch(
            "github.com",
            "Buktal/pamu",
            Some("Buktal"),
            false,
            "fix/login",
        );
        let fork_key = PullRequestCacheKey::for_branch(
            "github.com",
            "Buktal/pamu",
            Some("external-contributor"),
            true,
            "fix/login",
        );
        cache.record_success(same_key.clone(), Some(parsed[1].clone()), 1_000);
        cache.record_success(fork_key.clone(), Some(parsed[0].clone()), 1_000);
        match cache.lookup(&same_key, 1_100) {
            PullRequestCacheLookup::Hit(Some(pr)) => assert_eq!(pr.number, 402),
            other => panic!("expected fresh same-repo PR #402, got {other:?}"),
        }
        match cache.lookup(&fork_key, 1_100) {
            PullRequestCacheLookup::Hit(Some(pr)) => assert_eq!(pr.number, 401),
            other => panic!("expected fresh fork PR #401, got {other:?}"),
        }
        cache.invalidate("github.com", "Buktal/pamu", "fix/login");
        assert_eq!(cache.lookup(&same_key, 1_100), PullRequestCacheLookup::Miss);
        assert_eq!(cache.lookup(&fork_key, 1_100), PullRequestCacheLookup::Miss);
    }
}
