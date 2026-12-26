//! Shared test helpers for black-box `pamu-agent-runtime` integration tests under `core/runtime/tests/integration/`.
//! Helpers exercise public runtime behavior and inspect owned fixture files, with one explicit
//! cold-database turn seeder for pagination/export setup before opening a runtime.

use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, RwLock},
    time::Duration,
};

use pamu_agent_runtime::{
    AgentRuntime, CHECKPOINT_BASELINE_TIMEOUT_MS, CHECKPOINT_GIT_OP_TIMEOUT_MS,
    ManagedWorktreeRootsProvider, StaticManagedWorktreeRoots, ThreadSubscription,
    model::{CreateThread, ThreadChange, Turn, TurnItem},
};
use pamu_provider_api::ProviderCapabilities;
use pamu_provider_api::{
    DefaultExternalMcpResolver, ExternalMcpResolver, ExternalMcpServerConfig, ProviderLaunchSpec,
    ResolvedExternalMcpServer, TurnStatus,
};
use rusqlite::{Connection, params};
use tokio::time::timeout;
use uuid::Uuid;

/// Test-only extension trait for constructing `#[non_exhaustive]` capability fixtures without
/// exposing a production override backdoor on `pamu_provider_api::ProviderCapabilities`.
pub trait ProviderCapabilitiesTestExt {
    fn with_overrides(self, apply: impl FnOnce(&mut Self)) -> Self;
}

impl ProviderCapabilitiesTestExt for ProviderCapabilities {
    fn with_overrides(mut self, apply: impl FnOnce(&mut Self)) -> Self {
        apply(&mut self);
        self
    }
}

/// Allows the public baseline-capture budget and dispatch margin before provider entry.
pub const WRITE_TURN_START_TIMEOUT: Duration =
    Duration::from_millis(CHECKPOINT_BASELINE_TIMEOUT_MS + 1_000);

/// Allows post-turn capture and the next baseline before a queued writer enters its provider.
pub const WRITE_TURN_PROMOTION_TIMEOUT: Duration =
    Duration::from_millis(CHECKPOINT_GIT_OP_TIMEOUT_MS + CHECKPOINT_BASELINE_TIMEOUT_MS + 1_000);

/// Lists published snapshot fixture files in descending modification order.
pub fn database_snapshots(data_dir: &Path) -> Vec<PathBuf> {
    let mut snapshots: Vec<_> = std::fs::read_dir(data_dir.join("backups"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| {
            path.extension()
                .is_some_and(|extension| extension == "sqlite3")
        })
        .collect();
    snapshots.sort_by(|left, right| {
        std::fs::metadata(right)
            .unwrap()
            .modified()
            .unwrap()
            .cmp(&std::fs::metadata(left).unwrap().modified().unwrap())
            .then_with(|| right.cmp(left))
    });
    snapshots
}

/// Creates a test thread bound to `workspace` and `provider` through `AgentRuntime::create_thread`.
pub async fn new_thread(runtime: &AgentRuntime, workspace: &Path, provider: &str) -> Uuid {
    runtime
        .create_thread(CreateThread {
            workspace: workspace.to_path_buf(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new(provider),
            instance_id: None,
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap()
        .id
}

/// Waits until `subscription` yields a contiguous event matching `wanted` within `limit`.
pub async fn next_change(
    subscription: &mut ThreadSubscription,
    limit: Duration,
    wanted: impl Fn(&ThreadChange) -> bool,
) -> ThreadChange {
    timeout(limit, async {
        loop {
            let event = subscription.events.recv().await.unwrap();
            assert_eq!(event.seq, subscription.snapshot.seq + 1);
            subscription.snapshot.seq = event.seq;
            if wanted(&event.change) {
                return event.change;
            }
        }
    })
    .await
    .expect("Timed out waiting for runtime event")
}

/// Polls until `turn_id` reaches a terminal status in the latest thread snapshot.
pub async fn wait_turn_terminal(
    runtime: &AgentRuntime,
    thread_id: Uuid,
    turn_id: Uuid,
) -> TurnStatus {
    // Allow sufficient headroom for heavy post-turn checkpoint snapshots (e.g. 500+ files under parallel CI contention).
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        let snap = runtime.snapshot(thread_id).await.unwrap();
        if let Some(turn) = snap.turns.iter().find(|turn| turn.id == turn_id)
            && turn.status.is_terminal()
        {
            return turn.status;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for turn {turn_id} to reach terminal status"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// Returns the serialized UTF-8 JSON byte footprint of one turn for pagination boundary assertions.
pub fn encoded_turn_bytes(turn: &Turn) -> usize {
    serde_json::to_vec(turn)
        .map(|bytes| bytes.len())
        .unwrap_or(0)
}

/// Seeds `count` completed historical turns directly into a closed SQLite database file in one
/// transaction so 200–450 turn boundary tests run quickly without piercing `AgentRuntime` internals.
/// Callers must drop any open `AgentRuntime` holding `db_path` before invoking this helper.
pub fn seed_completed_turns_in_db(
    db_path: &Path,
    thread_id: Uuid,
    count: usize,
    payload_factory: impl Fn(usize) -> (String, String),
) -> Vec<Uuid> {
    let mut conn = Connection::open(db_path).unwrap();
    let mut seq: i64 = conn
        .query_row("SELECT seq FROM threads WHERE id = ?", [thread_id], |row| {
            row.get(0)
        })
        .unwrap();
    let base_ordinal: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(ordinal), 0) FROM turns WHERE thread_id = ?",
            [thread_id],
            |row| row.get(0),
        )
        .unwrap();
    let mut turn_ids = Vec::with_capacity(count);
    let tx = conn.transaction().unwrap();
    {
        let mut insert_turn = tx
            .prepare(
                "INSERT INTO turns (thread_id, id, ordinal, prompt, status, started_at, completed_at)
                 VALUES (?, ?, ?, ?, 'completed', ?, ?)",
            )
            .unwrap();
        let mut insert_item = tx
            .prepare(
                "INSERT INTO turn_items (thread_id, turn_id, item_id, ordinal, kind, status, payload_json, created_at, completed_at)
                 VALUES (?, ?, ?, 0, 'assistant_text', NULL, ?, ?, NULL)",
            )
            .unwrap();
        for index in 0..count {
            let turn_id = Uuid::new_v4();
            let ordinal = base_ordinal + 1 + (index as i64);
            let (prompt, response) = payload_factory(index);
            let started_at = 1_700_000_000_000_i64 + (index as i64) * 1000;
            let completed_at = started_at + 500;
            seq += 2;
            insert_turn
                .execute(params![
                    thread_id,
                    turn_id,
                    ordinal,
                    &prompt,
                    started_at,
                    completed_at
                ])
                .unwrap();
            let item_id = format!("text-{turn_id}-0");
            let item = TurnItem::AssistantText {
                id: item_id.clone(),
                text: response,
                created_at: started_at + 100,
            };
            let payload_json = serde_json::to_string(&item).unwrap();
            insert_item
                .execute(params![
                    thread_id,
                    turn_id,
                    item_id,
                    payload_json,
                    started_at + 100
                ])
                .unwrap();
            turn_ids.push(turn_id);
        }
        tx.execute(
            "UPDATE threads SET seq = MAX(seq, ?) WHERE id = ?",
            params![seq, thread_id],
        )
        .unwrap();
    }
    tx.commit().unwrap();
    turn_ids
}

/// Recursively copies `src` into `dst` (creating `dst` if missing) for fast local Git fixture cloning.
pub fn copy_dir_recursive(src: &Path, dst: &Path) {
    fs::create_dir_all(dst).unwrap();
    for entry in fs::read_dir(src).unwrap() {
        let entry = entry.unwrap();
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        let file_type = entry.file_type().unwrap();
        if file_type.is_dir() {
            copy_dir_recursive(&src_path, &dst_path);
        } else {
            fs::copy(&src_path, &dst_path).unwrap();
        }
    }
}

/// Runs `git` inside `cwd` with deterministic test author/committer identity and returns raw stdout.
#[expect(
    clippy::disallowed_methods,
    reason = "test fixtures and platform command wrappers invoke std::process::Command directly"
)]
pub fn run_git_raw(cwd: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(cwd)
        .args(args)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("LANGUAGE", "C")
        .env("LC_ALL", "C")
        .env("GIT_AUTHOR_NAME", "Pamu Test")
        .env("GIT_AUTHOR_EMAIL", "test@pamu.local")
        .env("GIT_COMMITTER_NAME", "Pamu Test")
        .env("GIT_COMMITTER_EMAIL", "test@pamu.local")
        .output()
        .expect("git executable must be available for integration tests");
    assert!(
        output.status.success(),
        "git {:?} failed in {}: stdout={} stderr={}",
        args,
        cwd.display(),
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );
    String::from_utf8_lossy(&output.stdout).into_owned()
}

/// Runs `git` inside `cwd` with deterministic test author/committer identity and returns trimmed stdout.
pub fn run_git(cwd: &Path, args: &[&str]) -> String {
    run_git_raw(cwd, args).trim().to_string()
}

/// Runs `git` inside `cwd` with deterministic test author/committer identity for template seeding.
fn run_template_git(cwd: &Path, args: &[&str]) {
    let _ = run_git_raw(cwd, args);
}

/// Removes unused `.git/hooks` sample scripts from a template repository to minimize per-test file copies.
fn strip_git_hooks(git_dir: &Path) {
    let hooks_dir = git_dir.join("hooks");
    if hooks_dir.is_dir() {
        let _ = fs::remove_dir_all(&hooks_dir);
    }
}

/// Resolves `<target>/tmp/pamu-git-templates-v1` from `CARGO_TARGET_DIR` or workspace root.
fn resolve_template_cache_root() -> PathBuf {
    let target_dir = std::env::var_os("CARGO_TARGET_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| Path::new(env!("PAMU_WORKSPACE_ROOT")).join("target"));
    target_dir.join("tmp").join("pamu-git-templates-v1")
}

/// Invokes `use_template` with a cross-process read-only Git template directory under
/// `<target>/tmp/pamu-git-templates-v1/<name>`, publishing atomically via rename and keeping any
/// temporary staging directory under RAII `tempfile::TempDir` cleanup so nothing leaks.
fn with_shared_git_template<R>(
    name: &str,
    seed: impl FnOnce(&Path),
    use_template: impl FnOnce(&Path) -> R,
) -> R {
    let cache_root = resolve_template_cache_root();
    fs::create_dir_all(&cache_root).unwrap();
    let target = cache_root.join(name);
    let sentinel = target.join(".ready");
    if sentinel.is_file() {
        return use_template(&target);
    }

    let staging = tempfile::Builder::new()
        .prefix(&format!(".tmp-{name}-"))
        .tempdir_in(&cache_root)
        .unwrap();
    seed(staging.path());
    fs::write(staging.path().join(".ready"), b"ok").unwrap();

    if fs::rename(staging.path(), &target).is_ok() {
        let _ = staging.keep();
        return use_template(&target);
    }

    if sentinel.is_file() {
        drop(staging);
        return use_template(&target);
    }

    // Another process is still renaming or holding a handle on Windows; use our RAII staging
    // directory directly and let `TempDir::drop` remove it cleanly when `use_template` finishes.
    use_template(staging.path())
}

/// Clones a cross-process cached read-only empty Git repository (`main`, zero commits) into `dest`.
pub fn clone_empty_template_git_repo(dest: &Path) {
    with_shared_git_template(
        "empty-main-v1",
        |root| {
            let repo = root.join("repo");
            fs::create_dir_all(&repo).unwrap();
            run_template_git(&repo, &["init", "-b", "main"]);
            run_template_git(&repo, &["config", "user.name", "Pamu Test"]);
            run_template_git(&repo, &["config", "user.email", "test@pamu.local"]);
            run_template_git(&repo, &["config", "core.autocrlf", "false"]);
            strip_git_hooks(&repo.join(".git"));
        },
        |template| {
            copy_dir_recursive(&template.join("repo"), dest);
        },
    );
}

/// Clones a cross-process cached read-only single-commit Git repository (`main` + `README.md`) into `dest`.
pub fn clone_template_git_repo(dest: &Path) {
    with_shared_git_template(
        "single-commit-main-v1",
        |root| {
            let repo = root.join("repo");
            fs::create_dir_all(&repo).unwrap();
            run_template_git(&repo, &["init", "-b", "main"]);
            run_template_git(&repo, &["config", "user.name", "Pamu Test"]);
            run_template_git(&repo, &["config", "user.email", "test@pamu.local"]);
            run_template_git(&repo, &["config", "core.autocrlf", "false"]);
            fs::write(repo.join("README.md"), "base readme\n").unwrap();
            run_template_git(&repo, &["add", "README.md"]);
            run_template_git(&repo, &["commit", "-m", "initial commit"]);
            strip_git_hooks(&repo.join(".git"));
        },
        |template| {
            copy_dir_recursive(&template.join("repo"), dest);
        },
    );
}

/// Clones a cross-process cached bare remote + working repository pair into `root/{remote.git,work}`
/// and rewrites `work/.git/config` to point `origin` at the new bare path (plus optional display fetch URL).
pub fn clone_template_repo_with_bare_remote(
    root: &Path,
    display_fetch_url: Option<&str>,
) -> (PathBuf, PathBuf) {
    const BARE_URL_PLACEHOLDER: &str = "__PAMU_BARE_REMOTE_URL__";
    let bare = root.join("remote.git");
    let work = root.join("work");
    with_shared_git_template(
        "bare-and-work-main-v1",
        |tpl_root| {
            let tpl_bare = tpl_root.join("remote.git");
            let tpl_work = tpl_root.join("work");
            fs::create_dir_all(&tpl_bare).unwrap();
            fs::create_dir_all(&tpl_work).unwrap();
            run_template_git(&tpl_bare, &["init", "--bare", "-b", "main"]);
            run_template_git(&tpl_work, &["init", "-b", "main"]);
            run_template_git(&tpl_work, &["config", "user.name", "Pamu Acceptance"]);
            run_template_git(
                &tpl_work,
                &["config", "user.email", "acceptance@pamu.local"],
            );
            run_template_git(&tpl_work, &["config", "core.autocrlf", "false"]);
            fs::write(tpl_work.join("README.md"), "# Pamu Delivery\n").unwrap();
            run_template_git(&tpl_work, &["add", "README.md"]);
            run_template_git(&tpl_work, &["commit", "-m", "chore: initial commit"]);
            let bare_url = tpl_bare.to_string_lossy().replace('\\', "/");
            run_template_git(&tpl_work, &["remote", "add", "origin", &bare_url]);
            run_template_git(&tpl_work, &["push", "--set-upstream", "origin", "main"]);
            run_template_git(&tpl_work, &["remote", "set-head", "origin", "main"]);
            let cfg_path = tpl_work.join(".git").join("config");
            let cfg = fs::read_to_string(&cfg_path).unwrap();
            fs::write(&cfg_path, cfg.replace(&bare_url, BARE_URL_PLACEHOLDER)).unwrap();
            strip_git_hooks(&tpl_bare);
            strip_git_hooks(&tpl_work.join(".git"));
        },
        |template| {
            copy_dir_recursive(&template.join("remote.git"), &bare);
            copy_dir_recursive(&template.join("work"), &work);
        },
    );

    let new_bare_url = bare.to_string_lossy().replace('\\', "/");
    let config_path = work.join(".git").join("config");
    let config_raw = fs::read_to_string(&config_path).unwrap();
    let updated = match display_fetch_url {
        Some(fetch_url) => config_raw.replace(
            &format!("url = {BARE_URL_PLACEHOLDER}"),
            &format!("url = {fetch_url}\n\tpushurl = {new_bare_url}"),
        ),
        None => config_raw.replace(BARE_URL_PLACEHOLDER, &new_bare_url),
    };
    fs::write(&config_path, updated).unwrap();
    (bare, work)
}

/// Test-only dynamic `ManagedWorktreeRootsProvider` supporting mid-test root migration via `replace`.
pub struct MutableWorktreeRoots {
    inner: RwLock<StaticManagedWorktreeRoots>,
}

impl MutableWorktreeRoots {
    /// Creates a dynamic worktree roots provider initialized with `initial`.
    pub fn new(initial: StaticManagedWorktreeRoots) -> Arc<Self> {
        Arc::new(Self {
            inner: RwLock::new(initial),
        })
    }

    /// Replaces the active managed worktree roots snapshot in place.
    pub fn replace(&self, next: StaticManagedWorktreeRoots) {
        *self.inner.write().expect("lock poisoned") = next;
    }
}

impl ManagedWorktreeRootsProvider for MutableWorktreeRoots {
    fn managed_worktree_roots(&self) -> Vec<PathBuf> {
        self.inner
            .read()
            .expect("lock poisoned")
            .managed_worktree_roots()
    }

    fn active_worktree_root(&self) -> Option<PathBuf> {
        self.inner
            .read()
            .expect("lock poisoned")
            .active_worktree_root()
    }
}

/// Test-only dynamic `ExternalMcpResolver` allowing a test to swap resolver state mid-test.
pub struct MutableExternalMcpResolver {
    inner: RwLock<Arc<dyn ExternalMcpResolver>>,
}

impl MutableExternalMcpResolver {
    /// Creates a dynamic external MCP resolver initialized with `DefaultExternalMcpResolver`.
    pub fn new_default() -> Arc<Self> {
        Arc::new(Self {
            inner: RwLock::new(Arc::new(DefaultExternalMcpResolver)),
        })
    }

    /// Replaces the backing `ExternalMcpResolver` in place.
    pub fn replace(&self, next: Arc<dyn ExternalMcpResolver>) {
        *self.inner.write().expect("lock poisoned") = next;
    }
}

impl ExternalMcpResolver for MutableExternalMcpResolver {
    fn list_configs(&self) -> Vec<ExternalMcpServerConfig> {
        self.inner.read().expect("lock poisoned").list_configs()
    }

    fn resolve_for_connection(
        &self,
        server_id: &str,
    ) -> Result<ResolvedExternalMcpServer, pamu_provider_api::ExternalMcpResolveError> {
        self.inner
            .read()
            .expect("lock poisoned")
            .resolve_for_connection(server_id)
    }

    fn collect_active_secret_values(&self) -> Vec<String> {
        self.inner
            .read()
            .expect("lock poisoned")
            .collect_active_secret_values()
    }
}

/// Creates a directory symlink (Unix) or Windows NTFS junction at `link` pointing to `target`.
pub fn create_dir_link(link: &Path, target: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        pamu_platform::process::create_windows_junction(link, target)
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link)
            .map_err(|err| format!("Failed to create directory symlink: {err}"))
    }
}
