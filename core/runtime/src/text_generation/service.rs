//! Bounded, cancellable `TextGenerationService` orchestrating stateless Git commit message and
//! PR draft generation through Pamu's configured `ProviderAdapter::generate_text` seam.

use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex as StdMutex, Weak,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use pamu_provider_api::{
    ProviderAdapter, ResolvedProviderLaunch, TEXT_GENERATION_TIMEOUT_MS, TextGenerationRequest,
};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{
    RuntimeError,
    error::{GitError, PullRequestError, RuntimeCoreError},
    git::cli::GitCli,
    runtime::AgentRuntime,
    workspace::WorkspaceRoots,
};

use super::{
    GenerateCommitMessageRequest, GeneratePullRequestDraftRequest, GeneratedCommitMessage,
    GeneratedPullRequestDraft, MAX_CONCURRENT_TEXT_GENERATIONS,
    git_context::{collect_commit_context, collect_pr_context},
    prompts::{
        build_commit_prompts, build_pr_prompts, commit_message_json_schema,
        parse_commit_message_output, parse_pr_draft_output, pr_draft_json_schema,
    },
};

/// Shared internal state for [`TextGenerationService`].
struct TextGenerationInner {
    runtime: AgentRuntime,
    roots: WorkspaceRoots,
    git_cli: Arc<GitCli>,
    slots: Arc<Semaphore>,
    next_gen: AtomicU64,
    active_cancels: StdMutex<HashMap<Uuid, (u64, CancellationToken)>>,
}

/// RAII cleanup removing a request's cancellation token when generation exits or is dropped,
/// guarding against removing a newer replacement token sharing the same `request_id`.
struct ActiveTokenGuard {
    inner: Arc<TextGenerationInner>,
    request_id: Uuid,
    generation: u64,
}

impl Drop for ActiveTokenGuard {
    fn drop(&mut self) {
        let mut map = self.inner.active_cancels.lock().expect("lock poisoned");
        if map
            .get(&self.request_id)
            .is_some_and(|(entry_gen, _)| *entry_gen == self.generation)
        {
            map.remove(&self.request_id);
        }
    }
}

/// Sibling runtime service executing bounded, cancellable stateless AI text generation.
#[derive(Clone)]
pub struct TextGenerationService {
    inner: Arc<TextGenerationInner>,
}

impl TextGenerationService {
    /// Constructs a new `TextGenerationService` sharing `runtime`, `roots`, and `git_cli`.
    pub(crate) fn new(runtime: AgentRuntime, roots: WorkspaceRoots, git_cli: Arc<GitCli>) -> Self {
        Self {
            inner: Arc::new(TextGenerationInner {
                runtime,
                roots,
                git_cli,
                slots: Arc::new(Semaphore::new(MAX_CONCURRENT_TEXT_GENERATIONS)),
                next_gen: AtomicU64::new(1),
                active_cancels: StdMutex::new(HashMap::new()),
            }),
        }
    }

    /// Returns a weak shutdown callback cancelling all in-flight generation tokens on app exit.
    pub(crate) fn weak_shutdown_callback(&self) -> impl Fn() + Send + Sync + 'static {
        let weak: Weak<TextGenerationInner> = Arc::downgrade(&self.inner);
        move || {
            if let Some(inner) = weak.upgrade() {
                let tokens: Vec<CancellationToken> = inner
                    .active_cancels
                    .lock()
                    .expect("lock poisoned")
                    .drain()
                    .map(|(_, (_, tok))| tok)
                    .collect();
                for token in tokens {
                    token.cancel();
                }
            }
        }
    }

    /// Cancels an active generation request by `request_id` if still running.
    pub fn cancel(&self, request_id: Uuid) {
        let token = self
            .inner
            .active_cancels
            .lock()
            .expect("lock poisoned")
            .get(&request_id)
            .map(|(_, tok)| tok.clone());
        if let Some(token) = token {
            token.cancel();
        }
    }

    /// Registers a cancellation token for `request_id` and acquires one bounded concurrency slot.
    async fn begin_request(
        &self,
        request_id: Uuid,
    ) -> Result<
        (
            tokio::sync::OwnedSemaphorePermit,
            CancellationToken,
            ActiveTokenGuard,
        ),
        RuntimeError,
    > {
        let permit = self.inner.slots.clone().try_acquire_owned().map_err(|_| {
            RuntimeError::Git(GitError::CommandFailed(
                "Too many concurrent AI generation requests; wait for one to finish".into(),
            ))
        })?;
        let token = CancellationToken::new();
        let generation = self.inner.next_gen.fetch_add(1, Ordering::Relaxed);
        {
            let mut map = self.inner.active_cancels.lock().expect("lock poisoned");
            if let Some((_, prev)) = map.insert(request_id, (generation, token.clone())) {
                prev.cancel();
            }
        }
        let guard = ActiveTokenGuard {
            inner: Arc::clone(&self.inner),
            request_id,
            generation,
        };
        Ok((permit, token, guard))
    }

    /// Resolves `(adapter, launch, fell_back)` via `AgentRuntime`'s provider instance resolver.
    async fn resolve_provider(
        &self,
        workspace_id: Uuid,
        requested_instance_id: Option<&str>,
    ) -> Result<(Arc<dyn ProviderAdapter>, ResolvedProviderLaunch, bool), RuntimeError> {
        self.inner
            .runtime
            .resolve_text_generation_provider(workspace_id, requested_instance_id)
            .await
    }

    /// Executes one stateless provider generation call under cancellation and timeout bounds.
    async fn run_provider_generation(
        &self,
        adapter: Arc<dyn ProviderAdapter>,
        launch: ResolvedProviderLaunch,
        request: TextGenerationRequest,
        cancel: &CancellationToken,
        is_pr: bool,
    ) -> Result<String, RuntimeError> {
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(RuntimeError::Core(RuntimeCoreError::TextGenerationCancelled)),
            res = adapter.generate_text(request, launch) => {
                res.map(|r| r.text).map_err(|err| {
                    if is_pr {
                        RuntimeError::PullRequest(PullRequestError::CommandFailed(err.to_string()))
                    } else {
                        RuntimeError::Git(GitError::CommandFailed(err.to_string()))
                    }
                })
            }
        }
    }

    /// Generates a Git commit message for the requested workspace/worktree scope.
    pub async fn generate_commit_message(
        &self,
        request: GenerateCommitMessageRequest,
    ) -> Result<GeneratedCommitMessage, RuntimeError> {
        let (_permit, cancel, _guard) = self.begin_request(request.request_id).await?;
        let ctx = collect_commit_context(&self.inner.roots, &self.inner.git_cli, &request, &cancel)
            .await?;
        let (adapter, launch, fell_back) = self
            .resolve_provider(request.workspace_id, request.instance_id.as_deref())
            .await?;
        let (system_prompt, user_prompt) = build_commit_prompts(&ctx);
        let raw = self
            .run_provider_generation(
                adapter,
                launch,
                TextGenerationRequest {
                    system_prompt,
                    user_prompt,
                    model_id: if fell_back { None } else { request.model_id },
                    reasoning_effort: if fell_back {
                        None
                    } else {
                        request.reasoning_effort
                    },
                    json_schema: Some(commit_message_json_schema()),
                    timeout: Duration::from_millis(TEXT_GENERATION_TIMEOUT_MS),
                },
                &cancel,
                false,
            )
            .await?;
        parse_commit_message_output(&raw)
            .map_err(|msg| RuntimeError::Git(GitError::CommandFailed(msg)))
    }

    /// Generates a pull request title and body from the branch's commits and diff.
    pub async fn generate_pull_request_draft(
        &self,
        request: GeneratePullRequestDraftRequest,
    ) -> Result<GeneratedPullRequestDraft, RuntimeError> {
        let (_permit, cancel, _guard) = self.begin_request(request.request_id).await?;
        let ctx =
            collect_pr_context(&self.inner.roots, &self.inner.git_cli, &request, &cancel).await?;
        let (adapter, launch, fell_back) = self
            .resolve_provider(request.workspace_id, request.instance_id.as_deref())
            .await?;
        let (system_prompt, user_prompt) = build_pr_prompts(&ctx, request.locale.as_deref());
        let raw = self
            .run_provider_generation(
                adapter,
                launch,
                TextGenerationRequest {
                    system_prompt,
                    user_prompt,
                    model_id: if fell_back { None } else { request.model_id },
                    reasoning_effort: if fell_back {
                        None
                    } else {
                        request.reasoning_effort
                    },
                    json_schema: Some(pr_draft_json_schema()),
                    timeout: Duration::from_millis(TEXT_GENERATION_TIMEOUT_MS),
                },
                &cancel,
                true,
            )
            .await?;
        parse_pr_draft_output(&raw)
            .map_err(|msg| RuntimeError::PullRequest(PullRequestError::CommandFailed(msg)))
    }
}
