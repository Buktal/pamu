//! Unit tests for stateless Git/PR text generation context collection, bounds, prompt JSON parsing,
//! cancellation, and concurrency limits.
#![expect(
    clippy::disallowed_methods,
    reason = "test fixtures invoke std::process::Command directly to initialize temporary git repos"
)]

use super::{
    GIT_AI_DIFF_MAX_BYTES, MAX_GENERATED_COMMIT_MESSAGE_BYTES, MAX_GENERATED_PR_BODY_BYTES,
    MAX_GENERATED_PR_TITLE_CHARS,
    git_context::truncate_with_marker,
    prompts::{
        commit_message_json_schema, parse_commit_message_output, parse_pr_draft_output,
        pr_draft_json_schema,
    },
};

#[test]
fn truncate_with_marker_respects_utf8_boundaries_and_cap() {
    let exact = "a".repeat(32);
    assert_eq!(truncate_with_marker(&exact, 32), exact);

    let multi = "你好世界".repeat(10);
    let cut = truncate_with_marker(&multi, 32);
    assert!(cut.len() <= 32);
    assert!(cut.ends_with("\n[truncated]"));
}

#[test]
fn parse_commit_message_handles_json_fences_plain_text_and_bounds() {
    let json_raw = r#"```json
{"subject": "feat(git): add conflict handoff", "body": "- wire conflict button\n- add tests"}
```"#;
    let parsed = parse_commit_message_output(json_raw).expect("parse fenced JSON");
    assert_eq!(
        parsed.message,
        "feat(git): add conflict handoff\n\n- wire conflict button\n- add tests"
    );

    let subject_only =
        parse_commit_message_output(r#"{"subject":"fix: trim newline\n","body":""}"#)
            .expect("parse subject-only");
    assert_eq!(subject_only.message, "fix: trim newline");

    let plain = parse_commit_message_output("chore: plain fallback").expect("plain fallback");
    assert_eq!(plain.message, "chore: plain fallback");

    assert!(parse_commit_message_output("   ").is_err());

    let huge = format!(
        r#"{{"subject":"feat: cap","body":"{}"}}"#,
        "x".repeat(MAX_GENERATED_COMMIT_MESSAGE_BYTES + 256)
    );
    let clamped = parse_commit_message_output(&huge).expect("clamped commit");
    assert!(clamped.message.len() <= MAX_GENERATED_COMMIT_MESSAGE_BYTES);
}

#[test]
fn parse_pr_draft_handles_json_extraction_and_output_caps() {
    let raw = format!(
        "Here is the draft:\n```json\n{{\"title\":\"{}\",\"body\":\"{}\"}}\n```",
        "t".repeat(MAX_GENERATED_PR_TITLE_CHARS + 50),
        "b".repeat(MAX_GENERATED_PR_BODY_BYTES + 256),
    );
    let parsed = parse_pr_draft_output(&raw).expect("parse PR draft");
    assert_eq!(parsed.title.chars().count(), MAX_GENERATED_PR_TITLE_CHARS);
    assert!(parsed.body.len() <= MAX_GENERATED_PR_BODY_BYTES);

    assert!(parse_pr_draft_output(r#"{"title":"   ","body":"ok"}"#).is_err());
    assert!(serde_json::from_str::<serde_json::Value>(&commit_message_json_schema()).is_ok());
    assert!(serde_json::from_str::<serde_json::Value>(&pr_draft_json_schema()).is_ok());
    const { assert!(GIT_AI_DIFF_MAX_BYTES > 0) };
}

/// Initializes a real temporary Git repository with one committed file and one staged change.
fn init_temp_git_repo(dir: &std::path::Path) {
    let run = |args: &[&str]| {
        let status = std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .status()
            .expect("spawn git");
        assert!(status.success(), "git {args:?} failed");
    };
    run(&["init", "-b", "main"]);
    run(&["config", "user.name", "Test"]);
    run(&["config", "user.email", "test@example.com"]);
    std::fs::write(dir.join("hello.txt"), "v1\n").unwrap();
    run(&["add", "hello.txt"]);
    run(&["commit", "-m", "chore: init"]);
    std::fs::write(dir.join("hello.txt"), "v2\n").unwrap();
    run(&["add", "hello.txt"]);
}

/// Blocking fake provider adapter for testing concurrency caps, cancellation, and fallback hygiene.
struct BlockingTextGenAdapter {
    id: &'static str,
    started_tx: tokio::sync::mpsc::UnboundedSender<()>,
    release: std::sync::Arc<tokio::sync::Notify>,
    recorded_models: std::sync::Arc<std::sync::Mutex<Vec<Option<String>>>>,
}

impl pamu_provider_api::ProviderAdapter for BlockingTextGenAdapter {
    fn description(&self) -> pamu_provider_api::ProviderDescription {
        pamu_provider_api::ProviderDescription {
            id: self.id,
            name: self.id,
            capabilities: pamu_provider_api::ProviderCapabilities::default(),
            supports_server_url: false,
        }
    }

    fn probe(
        &self,
        _launch: pamu_provider_api::ResolvedProviderLaunch,
    ) -> pamu_provider_api::ProviderFuture<pamu_provider_api::ProviderStatus> {
        Box::pin(async { pamu_provider_api::ProviderStatus::unavailable("test") })
    }

    fn connect(
        &self,
        _context: pamu_provider_api::SessionContext,
    ) -> pamu_provider_api::ProviderFuture<
        Result<pamu_provider_api::ProviderSession, pamu_provider_api::ProviderError>,
    > {
        Box::pin(async {
            Err(pamu_provider_api::ProviderError::ConnectionFailed(
                "unused".into(),
            ))
        })
    }

    fn generate_text(
        &self,
        request: pamu_provider_api::TextGenerationRequest,
        _launch: pamu_provider_api::ResolvedProviderLaunch,
    ) -> pamu_provider_api::ProviderFuture<
        Result<pamu_provider_api::TextGenerationResult, pamu_provider_api::ProviderError>,
    > {
        let started_tx = self.started_tx.clone();
        let release = std::sync::Arc::clone(&self.release);
        let recorded = std::sync::Arc::clone(&self.recorded_models);
        Box::pin(async move {
            recorded.lock().unwrap().push(request.model_id);
            let _ = started_tx.send(());
            release.notified().await;
            Ok(pamu_provider_api::TextGenerationResult {
                text: r#"{"subject":"feat: update hello","body":""}"#.into(),
            })
        })
    }
}

/// Verifies `TextGenerationService` enforces `MAX_CONCURRENT_TEXT_GENERATIONS` (4 active, 5th
/// rejected), cancels in-flight requests with `TextGenerationCancelled`, and clears `model_id`
/// when falling back from a missing/disabled `instance_id`.
#[tokio::test]
async fn text_generation_service_enforces_concurrency_cap_cancellation_and_fallback_hygiene() {
    use std::sync::{Arc, Mutex};
    use tokio::sync::Notify;
    use uuid::Uuid;

    use crate::{
        RuntimeBuilder, RuntimeError,
        error::RuntimeCoreError,
        text_generation::{GenerateCommitMessageRequest, MAX_CONCURRENT_TEXT_GENERATIONS},
    };

    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    init_temp_git_repo(&repo);

    let (started_tx, mut started_rx) = tokio::sync::mpsc::unbounded_channel();
    let release = Arc::new(Notify::new());
    let recorded_models = Arc::new(Mutex::new(Vec::new()));
    let adapter: Arc<dyn pamu_provider_api::ProviderAdapter> = Arc::new(BlockingTextGenAdapter {
        id: "fake-gen",
        started_tx,
        release: Arc::clone(&release),
        recorded_models: Arc::clone(&recorded_models),
    });
    let services = RuntimeBuilder::new(dir.path().join("test.sqlite3"), vec![adapter])
        .build_services()
        .unwrap();
    let ws_id = services.runtime.register_workspace(repo).await.unwrap().id;
    let text_gen = services.text_generation.clone();

    let make_req = move |req_id: Uuid, instance_id: Option<&str>, model_id: Option<&str>| {
        GenerateCommitMessageRequest {
            request_id: req_id,
            workspace_id: ws_id,
            worktree_path: None,
            include_unstaged: false,
            amend: false,
            instance_id: instance_id.map(ToOwned::to_owned),
            model_id: model_id.map(ToOwned::to_owned),
            reasoning_effort: Some("high".into()),
        }
    };

    // Saturate all MAX_CONCURRENT_TEXT_GENERATIONS slots.
    let mut handles = Vec::new();
    let mut ids = Vec::new();
    for _ in 0..MAX_CONCURRENT_TEXT_GENERATIONS {
        let id = Uuid::new_v4();
        ids.push(id);
        let svc = text_gen.clone();
        handles.push(tokio::spawn(async move {
            svc.generate_commit_message(make_req(id, Some("missing-inst"), Some("foreign-model")))
                .await
        }));
    }
    for _ in 0..MAX_CONCURRENT_TEXT_GENERATIONS {
        started_rx.recv().await.expect("adapter entered");
    }

    // 5th concurrent call must fail immediately at the concurrency bound.
    let overflow = text_gen
        .generate_commit_message(make_req(Uuid::new_v4(), None, None))
        .await
        .unwrap_err();
    assert!(matches!(
        overflow,
        RuntimeError::Git(crate::error::GitError::CommandFailed(_))
    ));

    // Cancelling one active request returns TextGenerationCancelled and frees its slot.
    text_gen.cancel(ids[0]);
    let cancelled = handles.remove(0).await.unwrap().unwrap_err();
    assert!(matches!(
        cancelled,
        RuntimeError::Core(RuntimeCoreError::TextGenerationCancelled)
    ));

    // Release remaining requests and verify fallback cleared the foreign model_id.
    release.notify_waiters();
    for handle in handles {
        let generated = handle.await.unwrap().unwrap();
        assert_eq!(generated.message, "feat: update hello");
    }
    let models = recorded_models.lock().unwrap();
    assert_eq!(models.len(), MAX_CONCURRENT_TEXT_GENERATIONS);
    assert!(
        models.iter().all(Option::is_none),
        "fallback to default instance must clear foreign model_id"
    );
}

/// Verifies `validate_git_ref_arg` rejects empty, leading-dash flag injections, whitespace, and control chars.
#[test]
fn validate_git_ref_arg_blocks_flag_injection_and_invalid_chars() {
    use super::git_context::validate_git_ref_arg;

    assert!(validate_git_ref_arg("base branch", "main").is_ok());
    assert!(validate_git_ref_arg("base branch", "release/v1.0").is_ok());
    assert!(validate_git_ref_arg("base branch", "").is_err());
    assert!(validate_git_ref_arg("base branch", "--output=/tmp/evil").is_err());
    assert!(validate_git_ref_arg("target remote", "-origin").is_err());
    assert!(validate_git_ref_arg("base branch", "main --stat").is_err());
    assert!(validate_git_ref_arg("base branch", "main\nHEAD").is_err());
}

/// Runs a `git` command in `dir` and asserts that it exits successfully.
fn run_git(dir: &std::path::Path, args: &[&str]) {
    let status = std::process::Command::new("git")
        .args(args)
        .current_dir(dir)
        .status()
        .expect("spawn git");
    assert!(status.success(), "git {args:?} failed");
}

/// Initializes a temporary Git repository on `main` with two commits and returns `(tempdir, ws_id, roots, cli)`.
fn setup_git_context_fixture() -> (
    tempfile::TempDir,
    uuid::Uuid,
    crate::workspace::WorkspaceRoots,
    crate::git::cli::GitCli,
) {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    run_git(&repo, &["init", "-b", "main"]);
    run_git(&repo, &["config", "user.name", "Test"]);
    run_git(&repo, &["config", "user.email", "test@example.com"]);
    std::fs::write(repo.join("base.txt"), "base-v1\n").unwrap();
    run_git(&repo, &["add", "base.txt"]);
    run_git(&repo, &["commit", "-m", "chore: initial commit"]);
    std::fs::write(repo.join("head.txt"), "head-v1\n").unwrap();
    run_git(&repo, &["add", "head.txt"]);
    run_git(
        &repo,
        &["commit", "-m", "feat: add head file\n\nDetailed body."],
    );
    let ws_id = uuid::Uuid::new_v4();
    let roots = crate::workspace::WorkspaceRoots::in_memory([(ws_id, repo)]);
    let cli = crate::git::cli::GitCli::new(crate::git::cli::GitBinaryPolicy::Auto);
    (dir, ws_id, roots, cli)
}

/// Constructs a `GenerateCommitMessageRequest` with the requested scope flags.
fn commit_context_request(
    workspace_id: uuid::Uuid,
    include_unstaged: bool,
    amend: bool,
) -> super::GenerateCommitMessageRequest {
    super::GenerateCommitMessageRequest {
        request_id: uuid::Uuid::new_v4(),
        workspace_id,
        worktree_path: None,
        include_unstaged,
        amend,
        instance_id: None,
        model_id: None,
        reasoning_effort: None,
    }
}

/// Constructs a `GeneratePullRequestDraftRequest` targeting `base_branch`.
fn pr_context_request(
    workspace_id: uuid::Uuid,
    base_branch: &str,
) -> super::GeneratePullRequestDraftRequest {
    super::GeneratePullRequestDraftRequest {
        request_id: uuid::Uuid::new_v4(),
        workspace_id,
        worktree_path: None,
        base_branch: base_branch.to_string(),
        target_remote: None,
        instance_id: None,
        model_id: None,
        reasoning_effort: None,
        locale: None,
    }
}

/// Verifies `collect_commit_context` handles empty diffs, staged-only, unstaged + untracked,
/// and amend scopes while preserving exact `HEAD -> staged -> unstaged -> untracked` ordering.
#[tokio::test]
async fn collect_commit_context_preserves_field_ordering_and_empty_error() {
    use super::git_context::collect_commit_context;
    use crate::{RuntimeError, error::GitError};
    use tokio_util::sync::CancellationToken;

    let (dir, ws_id, roots, cli) = setup_git_context_fixture();
    let repo = dir.path().join("repo");
    let cancel = CancellationToken::new();

    // Clean tree with no staged changes must fail with a command error.
    let empty_err = collect_commit_context(
        &roots,
        &cli,
        &commit_context_request(ws_id, false, false),
        &cancel,
    )
    .await
    .unwrap_err();
    assert!(matches!(
        empty_err,
        RuntimeError::Git(GitError::CommandFailed(_))
    ));

    // Stage one file and verify staged-only scope.
    std::fs::write(repo.join("staged.txt"), "staged-line\n").unwrap();
    run_git(&repo, &["add", "staged.txt"]);
    let staged = collect_commit_context(
        &roots,
        &cli,
        &commit_context_request(ws_id, false, false),
        &cancel,
    )
    .await
    .unwrap();
    assert_eq!(staged.branch.as_deref(), Some("main"));
    assert_eq!(
        staged.recent_subjects,
        vec!["feat: add head file", "chore: initial commit"]
    );
    assert_eq!(staged.amend_previous_message, None);
    assert!(staged.diff_stat.contains("staged.txt"));
    assert!(staged.diff_patch.contains("+staged-line"));

    // Add an unstaged modification and an untracked file.
    std::fs::write(repo.join("base.txt"), "base-v2\n").unwrap();
    std::fs::write(repo.join("untracked.txt"), "untracked-body\n").unwrap();
    let unstaged = collect_commit_context(
        &roots,
        &cli,
        &commit_context_request(ws_id, true, false),
        &cancel,
    )
    .await
    .unwrap();
    let stat_staged = unstaged.diff_stat.find("staged.txt").unwrap();
    let stat_unstaged = unstaged.diff_stat.find("base.txt").unwrap();
    assert!(
        stat_staged < stat_unstaged,
        "staged stat must precede unstaged stat"
    );
    let patch_staged = unstaged.diff_patch.find("+staged-line").unwrap();
    let patch_unstaged = unstaged.diff_patch.find("+base-v2").unwrap();
    let patch_untracked = unstaged.diff_patch.find("+++ b/untracked.txt").unwrap();
    assert!(patch_staged < patch_unstaged && patch_unstaged < patch_untracked);

    // Enable amend and verify HEAD -> staged -> unstaged -> untracked ordering.
    let amend = collect_commit_context(
        &roots,
        &cli,
        &commit_context_request(ws_id, true, true),
        &cancel,
    )
    .await
    .unwrap();
    assert_eq!(
        amend.amend_previous_message.as_deref(),
        Some("feat: add head file\n\nDetailed body.")
    );
    let stat_head = amend.diff_stat.find("head.txt").unwrap();
    let stat_staged = amend.diff_stat.find("staged.txt").unwrap();
    let stat_unstaged = amend.diff_stat.find("base.txt").unwrap();
    assert!(stat_head < stat_staged && stat_staged < stat_unstaged);
    let patch_head = amend.diff_patch.find("+head-v1").unwrap();
    let patch_staged = amend.diff_patch.find("+staged-line").unwrap();
    let patch_unstaged = amend.diff_patch.find("+base-v2").unwrap();
    let patch_untracked = amend.diff_patch.find("+++ b/untracked.txt").unwrap();
    assert!(
        patch_head < patch_staged
            && patch_staged < patch_unstaged
            && patch_unstaged < patch_untracked
    );
}

/// Verifies `collect_pr_context` collects commit log, diff stat, lockfile-filtered patch, and PR
/// template, and returns typed errors on empty diffs and detached `HEAD`.
#[tokio::test]
async fn collect_pr_context_collects_fields_and_handles_empty_and_detached_head() {
    use super::git_context::collect_pr_context;
    use crate::{RuntimeError, error::GitError};
    use tokio_util::sync::CancellationToken;

    let (dir, ws_id, roots, cli) = setup_git_context_fixture();
    let repo = dir.path().join("repo");
    let cancel = CancellationToken::new();

    std::fs::create_dir_all(repo.join(".github")).unwrap();
    std::fs::write(
        repo.join(".github/pull_request_template.md"),
        "## Summary\n- fill me in\n",
    )
    .unwrap();
    run_git(&repo, &["add", ".github/pull_request_template.md"]);
    run_git(&repo, &["commit", "-m", "docs: add pr template"]);

    // On `main` with no diff against `main`, PR context must return a command error.
    let empty_err = collect_pr_context(&roots, &cli, &pr_context_request(ws_id, "main"), &cancel)
        .await
        .unwrap_err();
    assert!(matches!(
        empty_err,
        RuntimeError::Git(GitError::CommandFailed(_))
    ));

    // Create a feature branch with both a code change and a lockfile change.
    run_git(&repo, &["checkout", "-b", "feat/parallel-git"]);
    std::fs::write(repo.join("feature.rs"), "pub fn ready() -> bool { true }\n").unwrap();
    std::fs::write(repo.join("Cargo.lock"), "# lockfile noise\n").unwrap();
    run_git(&repo, &["add", "feature.rs", "Cargo.lock"]);
    run_git(&repo, &["commit", "-m", "feat: add parallel collector"]);

    let pr = collect_pr_context(&roots, &cli, &pr_context_request(ws_id, "main"), &cancel)
        .await
        .unwrap();
    assert_eq!(pr.head_branch, "feat/parallel-git");
    assert_eq!(pr.base_branch, "main");
    assert!(pr.commit_log.contains("feat: add parallel collector"));
    assert!(pr.diff_stat.contains("feature.rs"));
    assert!(pr.diff_stat.contains("Cargo.lock"));
    assert!(pr.diff_patch.contains("pub fn ready()"));
    assert!(!pr.diff_patch.contains("# lockfile noise"));
    assert_eq!(pr.pr_template.as_deref(), Some("## Summary\n- fill me in"));

    // Detached HEAD must fail with `GitError::DetachedHead`.
    run_git(&repo, &["checkout", "--detach", "HEAD"]);
    let detached_err =
        collect_pr_context(&roots, &cli, &pr_context_request(ws_id, "main"), &cancel)
            .await
            .unwrap_err();
    assert!(matches!(
        detached_err,
        RuntimeError::Git(GitError::DetachedHead)
    ));
}

/// Verifies cancelling `CancellationToken` aborts both commit and PR context collection cleanly.
#[tokio::test]
async fn collect_context_respects_cancellation_token() {
    use super::git_context::{collect_commit_context, collect_pr_context};
    use crate::{RuntimeError, error::RuntimeCoreError};
    use tokio_util::sync::CancellationToken;

    let (_dir, ws_id, roots, cli) = setup_git_context_fixture();
    let cancel = CancellationToken::new();
    cancel.cancel();

    let commit_err = collect_commit_context(
        &roots,
        &cli,
        &commit_context_request(ws_id, true, true),
        &cancel,
    )
    .await
    .unwrap_err();
    assert!(matches!(
        commit_err,
        RuntimeError::Core(RuntimeCoreError::TextGenerationCancelled)
    ));

    let pr_err = collect_pr_context(&roots, &cli, &pr_context_request(ws_id, "main"), &cancel)
        .await
        .unwrap_err();
    assert!(matches!(
        pr_err,
        RuntimeError::Core(RuntimeCoreError::TextGenerationCancelled)
    ));
}

/// Multi-file repository test exercising full amend + unstaged commit context and PR context
/// collection; also serves as the latency benchmark target under `PAMU_GIT_BINARY` wrappers.
#[tokio::test]
async fn collect_context_multi_file_repo_latency_probe() {
    use super::git_context::{collect_commit_context, collect_pr_context};
    use std::time::Instant;
    use tokio_util::sync::CancellationToken;

    let (dir, ws_id, roots, cli) = setup_git_context_fixture();
    let repo = dir.path().join("repo");
    let cancel = CancellationToken::new();

    std::fs::create_dir_all(repo.join(".github")).unwrap();
    std::fs::write(
        repo.join(".github/pull_request_template.md"),
        "## Changes\n- summary\n",
    )
    .unwrap();
    run_git(&repo, &["add", ".github/pull_request_template.md"]);
    run_git(&repo, &["commit", "-m", "docs: add template"]);

    run_git(&repo, &["checkout", "-b", "feat/multi-file"]);
    for idx in 0..8 {
        std::fs::write(
            repo.join(format!("mod_{idx}.rs")),
            format!("pub fn f{idx}() -> usize {{ {idx} }}\n"),
        )
        .unwrap();
    }
    run_git(&repo, &["add", "."]);
    run_git(&repo, &["commit", "-m", "feat: add multi-file modules"]);

    std::fs::write(repo.join("mod_0.rs"), "pub fn f0() -> usize { 100 }\n").unwrap();
    run_git(&repo, &["add", "mod_0.rs"]);
    std::fs::write(repo.join("mod_1.rs"), "pub fn f1() -> usize { 101 }\n").unwrap();
    std::fs::write(repo.join("scratch.txt"), "untracked preview\n").unwrap();

    // Warm repository geometry cache so timing reflects only context-collection queries.
    let _ = cli.resolve_repository_async(&repo).await.unwrap();

    let commit_start = Instant::now();
    let commit_ctx = collect_commit_context(
        &roots,
        &cli,
        &commit_context_request(ws_id, true, true),
        &cancel,
    )
    .await
    .unwrap();
    let commit_elapsed = commit_start.elapsed();
    assert!(commit_ctx.diff_patch.contains("+++ b/scratch.txt"));

    let pr_start = Instant::now();
    let pr_ctx = collect_pr_context(&roots, &cli, &pr_context_request(ws_id, "main"), &cancel)
        .await
        .unwrap();
    let pr_elapsed = pr_start.elapsed();
    assert_eq!(pr_ctx.head_branch, "feat/multi-file");
    assert!(pr_ctx.pr_template.is_some());

    eprintln!(
        "git_context latency probe: commit_ms={}, pr_ms={}",
        commit_elapsed.as_millis(),
        pr_elapsed.as_millis()
    );
}

/// Recording fake provider adapter capturing prompts sent to `ProviderAdapter::generate_text`.
struct RecordingTextGenAdapter {
    id: &'static str,
    response_text: String,
    recorded_prompts: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
}

impl pamu_provider_api::ProviderAdapter for RecordingTextGenAdapter {
    fn description(&self) -> pamu_provider_api::ProviderDescription {
        pamu_provider_api::ProviderDescription {
            id: self.id,
            name: self.id,
            capabilities: pamu_provider_api::ProviderCapabilities::default(),
            supports_server_url: false,
        }
    }

    fn probe(
        &self,
        _launch: pamu_provider_api::ResolvedProviderLaunch,
    ) -> pamu_provider_api::ProviderFuture<pamu_provider_api::ProviderStatus> {
        Box::pin(async { pamu_provider_api::ProviderStatus::unavailable("test") })
    }

    fn connect(
        &self,
        _context: pamu_provider_api::SessionContext,
    ) -> pamu_provider_api::ProviderFuture<
        Result<pamu_provider_api::ProviderSession, pamu_provider_api::ProviderError>,
    > {
        Box::pin(async {
            Err(pamu_provider_api::ProviderError::ConnectionFailed(
                "unused".into(),
            ))
        })
    }

    fn generate_text(
        &self,
        request: pamu_provider_api::TextGenerationRequest,
        _launch: pamu_provider_api::ResolvedProviderLaunch,
    ) -> pamu_provider_api::ProviderFuture<
        Result<pamu_provider_api::TextGenerationResult, pamu_provider_api::ProviderError>,
    > {
        let recorded = std::sync::Arc::clone(&self.recorded_prompts);
        let response_text = self.response_text.clone();
        Box::pin(async move {
            recorded.lock().unwrap().push(request.user_prompt);
            Ok(pamu_provider_api::TextGenerationResult {
                text: response_text,
            })
        })
    }
}

/// Stages > 512 KiB of multi-byte UTF-8 content (far beyond OS pipe buffers so `git diff` blocks
/// on write during overflow instead of finishing early) and returns `(temp, repo)`.
fn init_large_utf8_staged_repo() -> (tempfile::TempDir, std::path::PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    init_temp_git_repo(&repo);

    let mut big_content = String::new();
    for idx in 0..8_000 {
        big_content.push_str(&format!(
            "line-{idx:04}: 你好世界_跨字节边界测试_payload_content_padding_text\n"
        ));
    }
    assert!(big_content.len() > 512 * 1024);
    std::fs::write(repo.join("large_utf8.txt"), &big_content).unwrap();
    let status = std::process::Command::new("git")
        .args(["add", "large_utf8.txt"])
        .current_dir(&repo)
        .status()
        .expect("spawn git");
    assert!(status.success());
    (dir, repo)
}

/// Verifies commit diff context exceeding the 40 KiB stdout capture cap retains a valid UTF-8
/// prefix marked with `[truncated]` instead of silently returning empty context.
#[tokio::test]
async fn oversized_commit_diff_retains_utf8_prefix_with_truncated_marker() {
    use std::sync::{Arc, Mutex};
    use uuid::Uuid;

    use crate::{RuntimeBuilder, text_generation::GenerateCommitMessageRequest};

    let (dir, repo) = init_large_utf8_staged_repo();
    let commit_prompts = Arc::new(Mutex::new(Vec::new()));
    let commit_adapter: Arc<dyn pamu_provider_api::ProviderAdapter> =
        Arc::new(RecordingTextGenAdapter {
            id: "fake-commit-gen",
            response_text: r#"{"subject":"feat: add large utf8 file","body":""}"#.into(),
            recorded_prompts: Arc::clone(&commit_prompts),
        });
    let services = RuntimeBuilder::new(dir.path().join("commit.sqlite3"), vec![commit_adapter])
        .build_services()
        .unwrap();
    let ws_id = services.runtime.register_workspace(repo).await.unwrap().id;

    let generated = services
        .text_generation
        .generate_commit_message(GenerateCommitMessageRequest {
            request_id: Uuid::new_v4(),
            workspace_id: ws_id,
            worktree_path: None,
            include_unstaged: false,
            amend: false,
            instance_id: None,
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .expect("oversized > 40 KiB commit diff must retain truncated prefix");
    assert_eq!(generated.message, "feat: add large utf8 file");

    let prompt = commit_prompts
        .lock()
        .unwrap()
        .pop()
        .expect("prompt recorded");
    assert!(prompt.contains("large_utf8.txt"));
    assert!(prompt.contains("[truncated]"));
    assert!(!prompt.contains('\u{FFFD}'));
}

/// Verifies PR commit log (> 16 KiB) and diff (> 40 KiB) retain valid UTF-8 prefixes marked with
/// `[truncated]`, while real non-zero Git failures surface as errors.
#[tokio::test]
async fn oversized_pr_context_retains_utf8_prefixes_and_surfaces_nonzero_failure() {
    use std::sync::{Arc, Mutex};
    use uuid::Uuid;

    use crate::{
        RuntimeBuilder, RuntimeError, error::GitError,
        text_generation::GeneratePullRequestDraftRequest,
    };

    let (dir, repo) = init_large_utf8_staged_repo();
    let run = |args: &[&str]| {
        let status = std::process::Command::new("git")
            .args(args)
            .current_dir(&repo)
            .status()
            .expect("spawn git");
        assert!(status.success(), "git {args:?} failed");
    };
    run(&["checkout", "-b", "feat/large-pr"]);
    let huge_body = format!(
        "feat: huge commit\n\n{}",
        "详细变更说明_multi_byte_log_line\n".repeat(600)
    );
    let msg_file = dir.path().join("commit-msg.txt");
    std::fs::write(&msg_file, &huge_body).unwrap();
    run(&["commit", "-F", msg_file.to_str().unwrap()]);

    let pr_prompts = Arc::new(Mutex::new(Vec::new()));
    let pr_adapter: Arc<dyn pamu_provider_api::ProviderAdapter> =
        Arc::new(RecordingTextGenAdapter {
            id: "fake-pr-gen",
            response_text: r###"{"title":"feat: huge pr","body":"## Summary\n- large change"}"###
                .into(),
            recorded_prompts: Arc::clone(&pr_prompts),
        });
    let services = RuntimeBuilder::new(dir.path().join("pr.sqlite3"), vec![pr_adapter])
        .build_services()
        .unwrap();
    let ws_id = services.runtime.register_workspace(repo).await.unwrap().id;

    let pr_draft = services
        .text_generation
        .generate_pull_request_draft(GeneratePullRequestDraftRequest {
            request_id: Uuid::new_v4(),
            workspace_id: ws_id,
            worktree_path: None,
            base_branch: "main".into(),
            target_remote: None,
            instance_id: None,
            model_id: None,
            reasoning_effort: None,
            locale: None,
        })
        .await
        .expect("oversized > 40 KiB PR diff and > 16 KiB log must retain truncated prefixes");
    assert_eq!(pr_draft.title, "feat: huge pr");

    let prompt = pr_prompts
        .lock()
        .unwrap()
        .pop()
        .expect("PR prompt recorded");
    assert!(prompt.contains("feat: huge commit"));
    assert!(prompt.contains("large_utf8.txt"));
    assert!(prompt.matches("[truncated]").count() >= 2);
    assert!(!prompt.contains('\u{FFFD}'));

    let err = services
        .text_generation
        .generate_pull_request_draft(GeneratePullRequestDraftRequest {
            request_id: Uuid::new_v4(),
            workspace_id: ws_id,
            worktree_path: None,
            base_branch: "nonexistent-base-branch".into(),
            target_remote: None,
            instance_id: None,
            model_id: None,
            reasoning_effort: None,
            locale: None,
        })
        .await
        .expect_err("non-zero git failure must not be swallowed");
    assert!(matches!(err, RuntimeError::Git(GitError::CommandFailed(_))));
}

/// Verifies a failing Git command that exited non-zero after overflowing stdout is never mistaken
/// for a truncated success.
#[test]
fn truncated_git_output_with_nonzero_exit_code_fails_instead_of_truncating_as_success() {
    use crate::git::cli::GitOutput;

    let failed_overflow = GitOutput {
        exit_code: Some(128),
        stdout: vec![b'x'; 1024],
        stderr: "fatal: bad object".into(),
        truncated: true,
        timed_out: false,
        cancelled: false,
        total_stdout_bytes: 50_000,
    };
    let err = super::git_context::decode_required_git_output("git diff", &failed_overflow, 512)
        .expect_err("non-zero exit code with truncated stdout must surface failure");
    assert!(
        err.to_string().contains("bad object"),
        "real stderr failure must be preserved, got: {err}"
    );
}
