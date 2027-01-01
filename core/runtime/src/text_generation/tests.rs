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
    assert!(cut.ends_with("\n[...truncated]"));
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
