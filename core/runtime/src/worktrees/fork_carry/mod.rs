//! Thread fork worktree orchestration and lossless two-tree uncommitted-changes carry:
//! pre-flight validation (active Git operations, unmerged conflicts, dirty submodules, HEAD match),
//! isolated temporary `GIT_INDEX_FILE` capture (`staged_tree` + `working_tree`) with zero mutation
//! of the source working tree, index, or stash, hook-suppressed LFS-safe materialization via
//! `read-tree`, and atomic rollback of worktree, bucket directory, and temporary branch on failure.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

use uuid::Uuid;

use crate::{
    RuntimeError,
    error::{GitError, SessionOpsError, WorktreeError},
    git::cli::{
        DEFAULT_GIT_METADATA_MAX_BYTES, GitCli, detect_operation_in_progress, map_git_command_error,
    },
    runtime::ForkWorktreeDestination,
    session_ops::{ForkThreadRequest, ForkThreadResult, ForkThreadTarget},
    workspace::{GitHeadState, read_git_head_state},
    worktrees::{
        git_ops::{SourceRepo, resolve_source_repo},
        service::ManagedWorktreeService,
        types::{CreateManagedWorktreeRequest, WorktreeBootstrapSummary, WorktreeStartHead},
    },
};

/// Git config flags isolating scratch index operations from user fsmonitor/split-index/CRLF state.
const INDEX_ISOLATION_ARGS: &[&str] = &[
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.untrackedCache=false",
    "-c",
    "sparse.expectFilesOutsideOfPatterns=false",
    "-c",
    "core.splitIndex=false",
    "-c",
    "splitIndex.sharedIndexExpire=never",
    "-c",
    "core.ignorestat=false",
    "-c",
    "core.safecrlf=false",
];

/// Allocated managed worktree destination plus rollback and bootstrap metadata.
pub(crate) struct AllocatedWorktree {
    pub(crate) workspace_path: PathBuf,
    pub(crate) destination: ForkWorktreeDestination,
    pub(crate) bootstrap: WorktreeBootstrapSummary,
}

/// Captured two-tree snapshot of a source execution root's staged and working-tree states.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct CarriedWorktreeTrees {
    pub(crate) staged_tree: String,
    pub(crate) working_tree: String,
}

/// Pre-flight validated carry plan pairing the source HEAD start ref with its captured trees.
struct PreparedCarryPlan {
    start_ref: String,
    trees: CarriedWorktreeTrees,
}

/// Pre-flight carry blocker detected from `git status --porcelain=v2 -z --ignore-submodules=none`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CarryStatusBlocker {
    UnmergedConflict,
    DirtySubmodule,
}

/// Classifies unmerged index conflicts and dirty submodules from `git status --porcelain=v2 -z`.
fn classify_porcelain_v2_z_carry_blockers(raw: &[u8]) -> Option<CarryStatusBlocker> {
    let mut dirty_submodule = false;
    let mut tokens = raw.split(|&b| b == 0).peekable();
    while let Some(entry) = tokens.next() {
        if entry.is_empty() {
            continue;
        }
        // Rename/copy (`2 `) records emit `<origPath>` as the immediately following NUL token.
        if entry.starts_with(b"2 ") {
            let _ = tokens.next();
        }
        if entry.starts_with(b"u ") {
            return Some(CarryStatusBlocker::UnmergedConflict);
        }
        if entry.starts_with(b"1 ") || entry.starts_with(b"2 ") {
            // Fields: `<tag> <XY> <sub> ...`; `<sub>` begins with `S` for any submodule change.
            let mut fields = entry.split(|&b| b == b' ');
            let _tag = fields.next();
            let _xy = fields.next();
            if let Some(sub) = fields.next()
                && sub.starts_with(b"S")
            {
                dirty_submodule = true;
            }
        }
    }
    dirty_submodule.then_some(CarryStatusBlocker::DirtySubmodule)
}

/// Copies `source_index` to `temp_index` with best-effort mtime preservation for racy-git
/// detection. Returns `Ok(false)` only when `source_index` does not exist; propagates real I/O
/// errors fail-fast instead of silently discarding staged changes.
pub(super) fn copy_index_preserving_mtime(
    source_index: &Path,
    temp_index: &Path,
) -> Result<bool, RuntimeError> {
    let meta = match fs::metadata(source_index) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(err) => {
            return Err(RuntimeError::Git(GitError::CommandFailed(format!(
                "failed to inspect source git index: {err}"
            ))));
        }
    };
    if !meta.is_file() {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            "source git index is not a regular file".into(),
        )));
    }
    let mtime = meta.modified().ok();
    if let Err(err) = fs::copy(source_index, temp_index) {
        let _ = fs::remove_file(temp_index);
        return Err(RuntimeError::Git(GitError::CommandFailed(format!(
            "failed to copy source git index: {err}"
        ))));
    }
    if let Some(mtime) = mtime {
        let _ = fs::OpenOptions::new()
            .write(true)
            .open(temp_index)
            .and_then(|file| file.set_modified(mtime));
    }
    Ok(true)
}

/// Checks whether sparse checkout is enabled in `source` without spawning when absent.
fn is_sparse_checkout(cli: &GitCli, source: &SourceRepo, env: &[(&str, &str)]) -> bool {
    if !source.git_dir.join("info/sparse-checkout").exists()
        && !source.git_common_dir.join("info/sparse-checkout").exists()
    {
        return false;
    }
    cli.run(
        &source.checkout_root,
        &["config", "--bool", "--get", "core.sparseCheckout"],
        env,
        256,
        None,
    )
    .is_ok_and(|out| out.succeeded() && out.stdout_lossy().trim().eq_ignore_ascii_case("true"))
}

/// Validates source HEAD orientation and optional explicit `worktree_start_head` alignment.
fn resolve_carry_start_ref(
    cli: &GitCli,
    source: &SourceRepo,
    env: &[(&str, &str)],
    requested_start_head: Option<&WorktreeStartHead>,
) -> Result<(String, String), RuntimeError> {
    let head_out = cli.run(
        &source.checkout_root,
        &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
        env,
        4_096,
        None,
    )?;
    let head_oid = head_out.stdout_lossy().trim().to_string();
    if !head_out.succeeded() || head_oid.is_empty() {
        return Err(RuntimeError::Worktree(WorktreeError::InvalidStartRef));
    }

    if let Some(req_head) = requested_start_head {
        let candidate = req_head
            .branch
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| req_head.oid.trim());
        if candidate.is_empty() {
            return Err(RuntimeError::Worktree(WorktreeError::InvalidStartRef));
        }
        let spec = format!("{candidate}^{{commit}}");
        let resolved = cli.run(
            &source.checkout_root,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                "--end-of-options",
                &spec,
            ],
            env,
            4_096,
            None,
        )?;
        if !resolved.succeeded() || resolved.stdout_lossy().trim() != head_oid {
            return Err(RuntimeError::Worktree(WorktreeError::InvalidStartRef));
        }
    }

    let start_ref = match read_git_head_state(&source.git_dir) {
        GitHeadState::Branch(branch) => {
            let spec = format!("refs/heads/{branch}^{{commit}}");
            let check = cli.run(
                &source.checkout_root,
                &["rev-parse", "--verify", "--quiet", &spec],
                env,
                4_096,
                None,
            )?;
            if check.succeeded() && check.stdout_lossy().trim() == head_oid {
                branch
            } else {
                head_oid.clone()
            }
        }
        _ => head_oid.clone(),
    };
    Ok((head_oid, start_ref))
}

/// Validates merge/rebase/conflict and dirty-submodule guards on `source`.
fn verify_source_ready_for_carry(
    cli: &GitCli,
    source: &SourceRepo,
    env: &[(&str, &str)],
) -> Result<(), RuntimeError> {
    if detect_operation_in_progress(&source.git_dir).is_some() {
        return Err(RuntimeError::SessionOps(
            SessionOpsError::ForkGitOperationInProgress,
        ));
    }
    let status = cli.run(
        &source.checkout_root,
        &[
            "-c",
            "status.showUntrackedFiles=normal",
            "status",
            "--porcelain=v2",
            "-z",
            "--ignore-submodules=none",
        ],
        env,
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !status.succeeded() {
        return Err(map_git_command_error("git status", &status));
    }
    match classify_porcelain_v2_z_carry_blockers(&status.stdout) {
        Some(CarryStatusBlocker::UnmergedConflict) => Err(RuntimeError::SessionOps(
            SessionOpsError::ForkGitOperationInProgress,
        )),
        Some(CarryStatusBlocker::DirtySubmodule) => Err(RuntimeError::SessionOps(
            SessionOpsError::ForkDirtySubmodulesBlocked,
        )),
        None => Ok(()),
    }
}

/// Runs `git write-tree` against the isolated temporary index specified in `env`.
fn write_temp_index_tree(
    cli: &GitCli,
    checkout_root: &Path,
    env: &[(&str, &str)],
) -> Result<String, RuntimeError> {
    let mut args = INDEX_ISOLATION_ARGS.to_vec();
    args.push("write-tree");
    let out = cli.run(checkout_root, &args, env, 4_096, None)?;
    if !out.succeeded() {
        return Err(map_git_command_error("git write-tree", &out));
    }
    let oid = out.stdout_lossy().trim().to_string();
    if oid.is_empty() {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            "git write-tree returned empty tree oid".into(),
        )));
    }
    Ok(oid)
}

/// Validates pre-flight guards and captures `(staged_tree, working_tree)` via an isolated temp index
/// without ever modifying the source working tree, source `.git/index`, or `git stash`.
fn capture_carry_plan_blocking(
    cli: &GitCli,
    source: &SourceRepo,
    requested_start_head: Option<&WorktreeStartHead>,
) -> Result<PreparedCarryPlan, RuntimeError> {
    let git_dir_str = source.git_dir.to_string_lossy().into_owned();
    let work_tree_str = source.checkout_root.to_string_lossy().into_owned();
    let base_env = [
        ("GIT_DIR", git_dir_str.as_str()),
        ("GIT_WORK_TREE", work_tree_str.as_str()),
    ];

    verify_source_ready_for_carry(cli, source, &base_env)?;
    let (head_oid, start_ref) =
        resolve_carry_start_ref(cli, source, &base_env, requested_start_head)?;

    let temp_dir = tempfile::Builder::new()
        .prefix("pamu-fork-carry-idx-")
        .tempdir()
        .map_err(|err| RuntimeError::Git(GitError::CommandFailed(err.to_string())))?;
    let temp_index = temp_dir.path().join("index");
    let temp_index_str = temp_index.to_string_lossy().into_owned();
    let idx_env = [
        ("GIT_DIR", git_dir_str.as_str()),
        ("GIT_WORK_TREE", work_tree_str.as_str()),
        ("GIT_INDEX_FILE", temp_index_str.as_str()),
    ];

    // Step 1: copy source `.git/index` preserving mtime (or seed from HEAD when index is absent) and write `staged_tree`.
    let source_index = source.git_dir.join("index");
    if !copy_index_preserving_mtime(&source_index, &temp_index)? {
        let mut seed_args = INDEX_ISOLATION_ARGS.to_vec();
        seed_args.extend(["read-tree", &head_oid]);
        let seeded = cli.run(
            &source.checkout_root,
            &seed_args,
            &idx_env,
            DEFAULT_GIT_METADATA_MAX_BYTES,
            None,
        )?;
        if !seeded.succeeded() {
            return Err(map_git_command_error("git read-tree", &seeded));
        }
    }
    let staged_tree = write_temp_index_tree(cli, &source.checkout_root, &idx_env)?;

    // Step 2: stage full working tree (staged + unstaged + untracked) into the same temp index.
    let sparse = is_sparse_checkout(cli, source, &base_env);
    let mut add_args = INDEX_ISOLATION_ARGS.to_vec();
    add_args.push("add");
    if sparse {
        add_args.push("--sparse");
    }
    add_args.extend(["-A", "--", "."]);
    let added = cli.run(
        &source.checkout_root,
        &add_args,
        &idx_env,
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !added.succeeded() {
        return Err(map_git_command_error("git add -A", &added));
    }
    let working_tree = write_temp_index_tree(cli, &source.checkout_root, &idx_env)?;

    Ok(PreparedCarryPlan {
        start_ref,
        trees: CarriedWorktreeTrees {
            staged_tree,
            working_tree,
        },
    })
}

/// Checks out `working_tree` into `worktree_path` with repository hooks suppressed via `empty_hooks_dir`
/// while preserving Git LFS pointers offline (hydrating locally cached LFS objects without network fetches),
/// then resets the new worktree index to `staged_tree`.
pub(crate) fn apply_carried_trees_to_worktree(
    cli: &GitCli,
    worktree_path: &Path,
    git_common_dir: &Path,
    trees: &CarriedWorktreeTrees,
    empty_hooks_dir: &Path,
) -> Result<(), RuntimeError> {
    let hooks_cfg = format!("core.hooksPath={}", empty_hooks_dir.to_string_lossy());
    // Skip network LFS smudges during tree checkout so un-fetched LFS pointers never trigger
    // remote downloads or fail offline, then hydrate locally cached LFS objects offline below.
    let checkout_out = cli.run(
        worktree_path,
        &[
            "-c",
            &hooks_cfg,
            "-c",
            "core.longpaths=true",
            "-c",
            "core.safecrlf=false",
            "read-tree",
            "--reset",
            "-u",
            &trees.working_tree,
        ],
        &[("GIT_LFS_SKIP_SMUDGE", "1")],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !checkout_out.succeeded() {
        return Err(map_git_command_error(
            "git read-tree --reset -u",
            &checkout_out,
        ));
    }

    // Hydrate any locally cached LFS objects strictly from `<git_common_dir>/lfs/objects` (zero network).
    if git_common_dir.join("lfs").join("objects").is_dir() {
        let _ = cli.run(
            worktree_path,
            &[
                "-c",
                &hooks_cfg,
                "-c",
                "core.longpaths=true",
                "lfs",
                "checkout",
            ],
            &[],
            DEFAULT_GIT_METADATA_MAX_BYTES,
            None,
        );
    }

    let index_out = cli.run(
        worktree_path,
        &[
            "-c",
            &hooks_cfg,
            "-c",
            "core.longpaths=true",
            "read-tree",
            "--reset",
            &trees.staged_tree,
        ],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !index_out.succeeded() {
        return Err(map_git_command_error("git read-tree --reset", &index_out));
    }

    // Best-effort stat-cache refresh (exit code 1 is expected when unstaged diffs exist).
    let _ = cli.run(
        worktree_path,
        &[
            "-c",
            &hooks_cfg,
            "-c",
            "core.longpaths=true",
            "update-index",
            "--refresh",
            "-q",
        ],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    );
    Ok(())
}

impl ManagedWorktreeService {
    /// Resolves/registers the source workspace and creates a managed Git worktree, optionally
    /// materializing a two-tree uncommitted-changes snapshot without mutating the source root.
    async fn allocate_worktree_internal(
        &self,
        source_workspace_id: Option<Uuid>,
        source_workspace_path: PathBuf,
        start_ref: Option<String>,
        worktree_branch_name: Option<String>,
        carried_trees: Option<CarriedWorktreeTrees>,
    ) -> Result<AllocatedWorktree, RuntimeError> {
        let (workspace_id, workspace_path) = match source_workspace_id {
            Some(id) => (id, self.inner.runtime.workspace_path(id).await?),
            None => {
                let registered = self
                    .inner
                    .runtime
                    .register_workspace(source_workspace_path)
                    .await?;
                (registered.id, registered.path)
            }
        };
        let req = CreateManagedWorktreeRequest {
            workspace_id,
            operation_id: None,
            start_ref,
            branch_name: worktree_branch_name,
        };
        let created = match carried_trees {
            Some(trees) => self.create_with_carried_trees(req, trees).await?,
            None => self.create(req).await?,
        };
        Ok(AllocatedWorktree {
            workspace_path,
            destination: ForkWorktreeDestination {
                worktree_toplevel: PathBuf::from(&created.worktree.path),
                execution_path: PathBuf::from(&created.worktree.execution_path),
                branch: created.worktree.branch,
            },
            bootstrap: created.bootstrap,
        })
    }

    /// Resolves/registers the source workspace, trims `worktree_start_head`, and creates a managed
    /// Git worktree returning its destination, workspace root, and bootstrap summary.
    pub(crate) async fn allocate_new_worktree(
        &self,
        source_workspace_id: Option<Uuid>,
        source_workspace_path: PathBuf,
        worktree_start_head: Option<&WorktreeStartHead>,
        worktree_branch_name: Option<String>,
    ) -> Result<AllocatedWorktree, RuntimeError> {
        let start_ref = worktree_start_head.and_then(|head| {
            head.branch
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .or_else(|| {
                    let oid = head.oid.trim();
                    (!oid.is_empty()).then_some(oid)
                })
                .map(str::to_string)
        });
        self.allocate_worktree_internal(
            source_workspace_id,
            source_workspace_path,
            start_ref,
            worktree_branch_name,
            None,
        )
        .await
    }

    /// Pre-flight validates and captures `(staged_tree, working_tree)` from `source_exec_root`
    /// under shared `read_common_dir` before any new worktree or branch is allocated.
    async fn prepare_carry_plan(
        &self,
        source_exec_root: &Path,
        requested_start_head: Option<&WorktreeStartHead>,
    ) -> Result<PreparedCarryPlan, RuntimeError> {
        let cli_resolve = Arc::clone(&self.inner.cli);
        let root_buf = source_exec_root.to_path_buf();
        let source = self
            .run_blocking("worktree carry resolve repo failed", move || {
                resolve_source_repo(&cli_resolve, &root_buf)
            })
            .await?;

        let _common_read = self.read_common_dir(&source.git_common_dir_key).await;
        let cli = Arc::clone(&self.inner.cli);
        let req_head = requested_start_head.cloned();
        self.run_blocking("worktree carry two-tree capture failed", move || {
            capture_carry_plan_blocking(&cli, &source, req_head.as_ref())
        })
        .await
    }

    /// Forks an existing thread either on its current execution root (`CurrentRoot`) or inside a
    /// freshly created managed Git worktree (`NewWorktree`), optionally carrying uncommitted changes
    /// via two-tree temp-index capture. Atomically rolls back the new worktree, bucket, and branch
    /// if native session forking times out or fails so zero residue remains on disk or in SQLite.
    pub async fn fork_thread(
        &self,
        request: ForkThreadRequest,
    ) -> Result<ForkThreadResult, RuntimeError> {
        let plan = self.inner.runtime.prepare_fork_plan(&request).await?;
        match request.target {
            ForkThreadTarget::CurrentRoot => {
                self.inner.runtime.execute_prepared_fork(plan, None).await
            }
            ForkThreadTarget::NewWorktree => {
                let allocated = if request.carry_uncommitted_changes {
                    let source_exec_root = plan.source_thread.execution_root().to_path_buf();
                    let carry = self
                        .prepare_carry_plan(&source_exec_root, request.worktree_start_head.as_ref())
                        .await?;
                    self.allocate_worktree_internal(
                        plan.source_thread.workspace_id,
                        plan.source_thread.workspace.clone(),
                        Some(carry.start_ref),
                        request.worktree_branch_name.clone(),
                        Some(carry.trees),
                    )
                    .await?
                } else {
                    self.allocate_new_worktree(
                        plan.source_thread.workspace_id,
                        plan.source_thread.workspace.clone(),
                        request.worktree_start_head.as_ref(),
                        request.worktree_branch_name.clone(),
                    )
                    .await?
                };

                let wt_path = allocated
                    .destination
                    .worktree_toplevel
                    .to_string_lossy()
                    .into_owned();
                let branch = allocated.destination.branch.clone();
                match self
                    .inner
                    .runtime
                    .execute_prepared_fork(plan, Some(allocated.destination))
                    .await
                {
                    Ok(mut result) => {
                        result.worktree_bootstrap = Some(allocated.bootstrap);
                        Ok(result)
                    }
                    Err(err) => {
                        self.rollback_new_worktree(
                            &allocated.workspace_path,
                            &wt_path,
                            branch.as_deref(),
                        )
                        .await;
                        Err(err)
                    }
                }
            }
        }
    }
}
