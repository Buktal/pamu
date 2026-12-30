//! Checkpoint FIFO retention pruning and thread/workspace hidden Git ref cleanup helpers.

use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::Arc,
};

use uuid::Uuid;

use crate::{
    storage::StoredCheckpointRef, support::now_epoch_millis, workspace::normalize_identity_key,
};

use super::{
    diff_ops::{delete_checkpoint_refs, list_checkpoint_refs},
    service::{CheckpointService, collect_fifo_prune_batches},
    types::{TurnCheckpointSummary, thread_ref_prefix},
};

impl CheckpointService {
    /// Enforces FIFO checkpoint pruning per repository so SQLite only marks pruned those turns
    /// whose Git hidden refs actually succeeded in deleting (avoiding multi-repo DB/Git desync).
    pub(super) async fn prune_thread_checkpoints_if_needed(
        &self,
        thread_id: Uuid,
    ) -> Vec<(Uuid, TurnCheckpointSummary)> {
        let all_rows = match self.inner.runtime.list_thread_checkpoints(thread_id).await {
            Ok(rows) => rows,
            Err(err) => {
                log::warn!(target: "pamu::checkpoints", "checkpoint FIFO list failed: {err}");
                return Vec::new();
            }
        };
        let plan =
            collect_fifo_prune_batches(&all_rows, self.inner.policy.max_checkpoints_per_thread);
        if plan.db_only_turn_ids.is_empty() && plan.repo_batches.is_empty() {
            return Vec::new();
        }

        let mut prunable_turn_ids = plan.db_only_turn_ids;
        let fallback_workspaces = self
            .resolve_fallback_workspaces_if_missing(
                plan.repo_batches.keys().any(|repo| !repo.is_dir()),
            )
            .await;
        let cli = Arc::clone(&self.inner.cli);
        let repo_batches = plan.repo_batches;
        let deleted_repo_turn_ids = match self
            .run_blocking("checkpoint fifo prune refs", move || {
                let mut deleted_turn_ids = Vec::new();
                for (repo_root, batch) in repo_batches {
                    if repo_root.is_dir() {
                        match delete_checkpoint_refs(&cli, &repo_root, &batch.refs) {
                            Ok(_) => deleted_turn_ids.extend_from_slice(&batch.turn_ids),
                            Err(err) => log::warn!(
                                target: "pamu::checkpoints",
                                "checkpoint FIFO ref delete failed for {}: {err}",
                                repo_root.display()
                            ),
                        }
                    } else {
                        let mut all_ok = true;
                        for ws_path in &fallback_workspaces {
                            if !ws_path.join(".git").exists() {
                                continue;
                            }
                            if let Err(err) = delete_checkpoint_refs(&cli, ws_path, &batch.refs) {
                                log::warn!(
                                    target: "pamu::checkpoints",
                                    "checkpoint FIFO fallback ref delete failed for {}: {err}",
                                    ws_path.display()
                                );
                                all_ok = false;
                            }
                        }
                        if all_ok {
                            deleted_turn_ids.extend_from_slice(&batch.turn_ids);
                        }
                    }
                }
                Ok(deleted_turn_ids)
            })
            .await
        {
            Ok(ids) => ids,
            Err(err) => {
                log::warn!(target: "pamu::checkpoints", "checkpoint FIFO prune task failed: {err}");
                return Vec::new();
            }
        };

        prunable_turn_ids.extend(deleted_repo_turn_ids);
        if prunable_turn_ids.is_empty() {
            return Vec::new();
        }
        match self
            .inner
            .runtime
            .mark_turn_checkpoints_pruned(thread_id, &prunable_turn_ids, now_epoch_millis())
            .await
        {
            Ok(summaries) => summaries,
            Err(err) => {
                log::warn!(target: "pamu::checkpoints", "checkpoint FIFO DB prune update failed: {err}");
                Vec::new()
            }
        }
    }

    /// Lists live workspace paths as fallback Git roots when a linked worktree directory was deleted.
    async fn resolve_fallback_workspaces_if_missing(&self, has_missing_repo: bool) -> Vec<PathBuf> {
        if !has_missing_repo {
            return Vec::new();
        }
        self.inner
            .runtime
            .workspaces()
            .await
            .unwrap_or_default()
            .into_iter()
            .map(|ws| ws.path)
            .filter(|path| path.is_dir())
            .collect()
    }

    /// Batch-deletes all hidden Git refs owned by `thread_ids`.
    pub(super) async fn handle_cleanup_threads(
        &self,
        thread_ids: Vec<Uuid>,
        collected_refs: Vec<StoredCheckpointRef>,
    ) {
        self.cancel_and_wait_in_flight_after(&thread_ids).await;
        let fallback_workspaces = self
            .resolve_fallback_workspaces_if_missing(
                collected_refs
                    .iter()
                    .any(|item| !std::path::Path::new(&item.repo_root).is_dir()),
            )
            .await;
        let cli = Arc::clone(&self.inner.cli);
        let _ = self
            .run_blocking("checkpoint thread cleanup", move || {
                let mut refs_by_repo: HashMap<PathBuf, HashSet<String>> = HashMap::new();
                for item in collected_refs {
                    let repo = PathBuf::from(item.repo_root);
                    if repo.is_dir() {
                        refs_by_repo.entry(repo).or_default().insert(item.ref_name);
                    } else {
                        for ws in &fallback_workspaces {
                            refs_by_repo
                                .entry(ws.clone())
                                .or_default()
                                .insert(item.ref_name.clone());
                        }
                    }
                }
                for (repo_root, mut refs) in refs_by_repo {
                    for &thread_id in &thread_ids {
                        if let Ok(extra) =
                            list_checkpoint_refs(&cli, &repo_root, &thread_ref_prefix(thread_id))
                        {
                            refs.extend(extra);
                        }
                    }
                    let ref_list: Vec<String> = refs.into_iter().collect();
                    let _ = delete_checkpoint_refs(&cli, &repo_root, &ref_list);
                }
                Ok(())
            })
            .await;
    }

    /// Clears timeout backoff entries and batch-deletes any hidden Git refs owned by a removed workspace.
    pub(super) async fn handle_cleanup_workspace(
        &self,
        workspace_path: PathBuf,
        collected_refs: Vec<StoredCheckpointRef>,
    ) {
        let workspace_key = normalize_identity_key(&workspace_path.to_string_lossy());
        self.clear_timeout_backoff_for_root_key(&workspace_key);
        if collected_refs.is_empty() {
            return;
        }
        let cli = Arc::clone(&self.inner.cli);
        let _ = self
            .run_blocking("checkpoint workspace cleanup", move || {
                let mut refs_by_repo: HashMap<PathBuf, Vec<String>> = HashMap::new();
                for item in collected_refs {
                    let target = PathBuf::from(item.repo_root);
                    let resolved = if target.is_dir() {
                        target
                    } else if workspace_path.is_dir() {
                        workspace_path.clone()
                    } else {
                        continue;
                    };
                    refs_by_repo
                        .entry(resolved)
                        .or_default()
                        .push(item.ref_name);
                }
                for (repo_root, refs) in refs_by_repo {
                    let _ = delete_checkpoint_refs(&cli, &repo_root, &refs);
                }
                Ok(())
            })
            .await;
    }
}
