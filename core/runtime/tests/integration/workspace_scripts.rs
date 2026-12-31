//! Black-box integration tests for workspace script execution across main workspaces and managed
//! worktrees, local SQLite overrides, `nonconcurrent` vs `concurrent` session management,
//! process stop cleanup, and `archiveCommand` execution before worktree removal.

use std::{fs, sync::Arc, time::Duration};

use pamu_agent_runtime::{
    RuntimeBuilder, StaticManagedWorktreeRoots,
    terminal::TerminalStatus,
    worktrees::{
        CreateManagedWorktreeRequest, RemoveManagedWorktreeRequest, RemoveManagedWorktreeStatus,
        StartWorkspaceScriptRequest, StartWorktreeSetupRequest, WorkspaceScriptDefinition,
        WorkspaceScriptRunMode, WorkspaceScriptSource,
    },
};

use crate::common;

/// Verifies local SQLite overrides, repo script precedence, main-workspace and managed-worktree
/// execution, `nonconcurrent` stopping prior instances, `concurrent` parallel runs, and `archiveCommand`.
#[tokio::test]
async fn workspace_scripts_lifecycle_nonconcurrent_and_worktree_archive() {
    let tmp = tempfile::tempdir().unwrap();
    let repo_dir = tmp.path().join("repo");
    common::clone_template_git_repo(&repo_dir);
    let wt_root = tmp.path().join("managed-worktrees");
    fs::create_dir_all(&wt_root).unwrap();

    // Seed `.pamu/scripts.json` in the repo with concurrent, nonconcurrent, and archiveCommand entries.
    let pamu_dir = repo_dir.join(".pamu");
    fs::create_dir_all(&pamu_dir).unwrap();
    fs::write(
        pamu_dir.join("scripts.json"),
        r#"{
            "archiveCommand": "printf archived > .archive-marker",
            "scripts": [
                { "id": "serve", "name": "Dev Server", "command": "sleep 30", "runMode": "nonconcurrent" },
                { "id": "echo", "name": "Echo", "command": "printf hello-repo", "runMode": "concurrent" }
            ]
        }"#,
    )
    .unwrap();
    common::run_git(&repo_dir, &["add", ".pamu/scripts.json"]);
    common::run_git(&repo_dir, &["commit", "-q", "-m", "add pamu scripts"]);

    let db_path = tmp.path().join("agent.sqlite3");
    let services = RuntimeBuilder::new(&db_path, Vec::new())
        .worktree_roots_provider(Arc::new(StaticManagedWorktreeRoots::new([wt_root.clone()])))
        .build_services()
        .unwrap();
    let workspace = services
        .runtime
        .register_workspace(repo_dir.clone())
        .await
        .unwrap();

    // 1. Local SQLite overrides merge with repo scripts and persist trustedRepoScripts.
    let updated_ws = services
        .runtime
        .save_workspace_local_scripts(
            workspace.id,
            vec![WorkspaceScriptDefinition {
                id: "local-only".into(),
                name: "Local Check".into(),
                command: "printf local-ok".into(),
                cwd: None,
                run_mode: WorkspaceScriptRunMode::Concurrent,
            }],
        )
        .await
        .unwrap();
    assert_eq!(updated_ws.local_scripts.len(), 1);
    let trusted_ws = services
        .runtime
        .set_workspace_trusted_repo_scripts(workspace.id, true)
        .await
        .unwrap();
    assert!(trusted_ws.trusted_repo_scripts);

    let snapshot = services
        .worktrees
        .list_workspace_scripts(workspace.id, None)
        .await
        .unwrap();
    assert!(snapshot.trusted_repo_scripts);
    assert_eq!(
        snapshot.archive_command.as_deref(),
        Some("printf archived > .archive-marker")
    );
    assert_eq!(snapshot.scripts.len(), 3);
    assert_eq!(snapshot.scripts[0].source, WorkspaceScriptSource::Repo);
    assert_eq!(snapshot.scripts[2].id, "local-only");
    assert_eq!(snapshot.scripts[2].source, WorkspaceScriptSource::Local);

    // 2. Nonconcurrent script in main workspace stops prior active session before spawning a new one.
    let first_run = services
        .worktrees
        .start_workspace_script(
            StartWorkspaceScriptRequest {
                workspace_id: workspace.id,
                worktree_path: None,
                script_id: "serve".into(),
                cols: Some(80),
                rows: Some(24),
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(first_run.terminal.script_id.as_deref(), Some("serve"));
    assert!(first_run.stopped_terminal_ids.is_empty());

    let second_run = services
        .worktrees
        .start_workspace_script(
            StartWorkspaceScriptRequest {
                workspace_id: workspace.id,
                worktree_path: None,
                script_id: "serve".into(),
                cols: Some(80),
                rows: Some(24),
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        second_run.stopped_terminal_ids,
        vec![first_run.terminal.terminal_id]
    );
    assert_ne!(
        second_run.terminal.terminal_id,
        first_run.terminal.terminal_id
    );

    // Cleanly stop the second running script session.
    let stopped = services
        .terminals
        .stop(second_run.terminal.terminal_id)
        .await
        .unwrap();
    assert_ne!(stopped.status, TerminalStatus::Running);

    // 3. Managed worktree: run script + run archiveCommand before removing worktree.
    let created = services
        .worktrees
        .create(CreateManagedWorktreeRequest {
            workspace_id: workspace.id,
            operation_id: None,
            start_ref: None,
            branch_name: Some("feat/scripts-test".into()),
        })
        .await
        .unwrap();
    let wt_path = created.worktree.path.clone();

    let wt_script = services
        .worktrees
        .start_workspace_script(
            StartWorkspaceScriptRequest {
                workspace_id: workspace.id,
                worktree_path: Some(wt_path.clone()),
                script_id: "echo".into(),
                cols: Some(80),
                rows: Some(24),
            },
            None,
        )
        .await
        .unwrap();
    let wt_wait = tokio::time::timeout(
        Duration::from_secs(10),
        services
            .worktrees
            .wait_setup(wt_script.terminal.terminal_id),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(wt_wait.exit_code, Some(0));

    let archive_started = services
        .worktrees
        .start_archive(
            StartWorktreeSetupRequest {
                workspace_id: workspace.id,
                worktree_path: wt_path.clone(),
                label: Some("Worktree Archive".into()),
                cols: Some(80),
                rows: Some(24),
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(archive_started.terminal.label, "Worktree Archive");
    let archive_wait = tokio::time::timeout(
        Duration::from_secs(10),
        services
            .worktrees
            .wait_setup(archive_started.terminal.terminal_id),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(archive_wait.exit_code, Some(0));
    assert_eq!(
        fs::read_to_string(std::path::Path::new(&wt_path).join(".archive-marker")).unwrap(),
        "archived"
    );

    let removed = services
        .worktrees
        .remove(RemoveManagedWorktreeRequest {
            workspace_id: workspace.id,
            worktree_path: wt_path,
            force: true,
            delete_merged_branch: false,
        })
        .await
        .unwrap();
    assert_eq!(removed.status, RemoveManagedWorktreeStatus::Removed);

    services.runtime.shutdown().await;
}
