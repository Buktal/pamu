//! Public-interface acceptance for bounded directory subscriptions and refresh latency.

use std::{fs, time::Duration};

use pamu_agent_runtime::{ExecutionRoot, WorkspaceFilesService, WorkspaceRoots};
use uuid::Uuid;

/// Verifies a hot existing file is refreshed before the native quiet period completes.
#[tokio::test]
async fn continuous_changes_publish_within_the_two_second_window() {
    let directory = tempfile::tempdir().unwrap();
    fs::create_dir(directory.path().join("stream")).unwrap();
    let path = directory.path().join("stream/output.txt");
    fs::write(&path, "initial").unwrap();
    let workspace_id = Uuid::new_v4();
    let files = WorkspaceFilesService::new(WorkspaceRoots::in_memory([(
        workspace_id,
        directory.path().to_path_buf(),
    )]));
    let mut events = files.subscribe_directories_changed();
    files
        .watch_execution_root_directories(
            Some(ExecutionRoot::new(workspace_id, None)),
            vec!["stream".into()],
        )
        .await
        .unwrap();

    let writer = tokio::spawn(async move {
        for index in 0..200 {
            fs::write(&path, index.to_string()).unwrap();
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    });
    let event = tokio::time::timeout(Duration::from_millis(2_800), events.recv()).await;
    writer.abort();
    let _ = writer.await;
    let event = event
        .expect("continuous writes must not postpone refresh")
        .unwrap();
    assert_eq!(event.workspace_id, workspace_id);
    assert_eq!(event.relative_dirs, vec!["stream"]);
    files
        .watch_execution_root_directories(None, Vec::new())
        .await
        .unwrap();
}

/// Verifies the first 64 requested directories are watched and overflow is excluded.
#[tokio::test]
async fn directory_subscription_limit_retains_the_first_sixty_four_paths() {
    let directory = tempfile::tempdir().unwrap();
    let requested: Vec<String> = (0..65)
        .map(|index| format!("directory-{index:02}"))
        .collect();
    for name in &requested {
        fs::create_dir(directory.path().join(name)).unwrap();
    }
    let workspace_id = Uuid::new_v4();
    let files = WorkspaceFilesService::new(WorkspaceRoots::in_memory([(
        workspace_id,
        directory.path().to_path_buf(),
    )]));
    let mut events = files.subscribe_directories_changed();
    files
        .watch_execution_root_directories(Some(ExecutionRoot::new(workspace_id, None)), requested)
        .await
        .unwrap();
    fs::write(
        directory.path().join("directory-64/overflow.txt"),
        "overflow",
    )
    .unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(400), events.recv())
            .await
            .is_err()
    );
    fs::write(
        directory.path().join("directory-63/retained.txt"),
        "retained",
    )
    .unwrap();
    let event = tokio::time::timeout(Duration::from_secs(3), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.relative_dirs, vec!["directory-63"]);
    files
        .watch_execution_root_directories(None, Vec::new())
        .await
        .unwrap();
    while events.try_recv().is_ok() {}
    fs::write(
        directory.path().join("directory-63/after-close.txt"),
        "closed",
    )
    .unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(400), events.recv())
            .await
            .is_err()
    );
}

/// Verifies switching execution roots releases the preceding root's subscriptions.
#[tokio::test]
async fn switching_roots_releases_previous_native_watches() {
    let directory = tempfile::tempdir().unwrap();
    let first = directory.path().join("first");
    let second = directory.path().join("second");
    fs::create_dir(&first).unwrap();
    fs::create_dir(&second).unwrap();
    let first_id = Uuid::new_v4();
    let second_id = Uuid::new_v4();
    let files = WorkspaceFilesService::new(WorkspaceRoots::in_memory([
        (first_id, first.clone()),
        (second_id, second.clone()),
    ]));
    let mut events = files.subscribe_directories_changed();
    files
        .watch_execution_root_directories(
            Some(ExecutionRoot::new(first_id, None)),
            vec![String::new()],
        )
        .await
        .unwrap();
    files
        .watch_execution_root_directories(
            Some(ExecutionRoot::new(second_id, None)),
            vec![String::new()],
        )
        .await
        .unwrap();
    fs::write(first.join("released.txt"), "released").unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(400), events.recv())
            .await
            .is_err()
    );
    fs::write(second.join("active.txt"), "active").unwrap();
    let event = tokio::time::timeout(Duration::from_secs(3), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.workspace_id, second_id);
    assert_eq!(event.relative_dirs, vec![""]);
    files
        .watch_execution_root_directories(None, Vec::new())
        .await
        .unwrap();
}

/// Verifies `.git` metadata and transient `.lock` writes do not spuriously refresh watched roots.
#[tokio::test]
async fn git_metadata_and_lock_files_are_ignored_on_watched_root() {
    let directory = tempfile::tempdir().unwrap();
    fs::create_dir(directory.path().join(".git")).unwrap();
    let workspace_id = Uuid::new_v4();
    let files = WorkspaceFilesService::new(WorkspaceRoots::in_memory([(
        workspace_id,
        directory.path().to_path_buf(),
    )]));
    let mut events = files.subscribe_directories_changed();
    files
        .watch_execution_root_directories(
            Some(ExecutionRoot::new(workspace_id, None)),
            vec![String::new()],
        )
        .await
        .unwrap();

    fs::write(directory.path().join(".git/index.lock"), "lock").unwrap();
    fs::write(directory.path().join(".temp.lock"), "lock").unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(500), events.recv())
            .await
            .is_err(),
        "transient .git and hidden .*.lock writes must not trigger directory refresh events"
    );

    // Project lockfiles like `Cargo.lock` must still trigger watched-root refreshes.
    fs::write(directory.path().join("Cargo.lock"), "version = 4\n").unwrap();
    let lock_event = tokio::time::timeout(Duration::from_secs(3), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(lock_event.workspace_id, workspace_id);
    assert_eq!(lock_event.relative_dirs, vec![""]);

    fs::write(directory.path().join("visible.txt"), "ok").unwrap();
    let event = tokio::time::timeout(Duration::from_secs(3), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.workspace_id, workspace_id);
    assert_eq!(event.relative_dirs, vec![""]);
    files
        .watch_execution_root_directories(None, Vec::new())
        .await
        .unwrap();
}
