//! Unit tests for workspace canonicalization, identity normalization, and Git probing.

use std::fs;
#[cfg(windows)]
use std::path::PathBuf;

use super::{
    MAX_PREVIOUS_WORKTREE_DIRS, WORKTREE_CREATE_TIMEOUT_SECS, canonical::WorkspaceProbe,
    canonicalize_local_workspace, inspect_workspace, is_managed_worktree_layout,
    managed_worktree_roots_union, normalize_and_validate_worktrees_directory,
    verify_linked_git_worktree, worktree_roots::MAX_WORKTREE_DIRECTORY_CHARS,
};

/// Verifies ordinary non-Git directories report available without a Git branch.
#[test]
fn inspects_plain_and_missing_directories() {
    let dir = tempfile::tempdir().unwrap();
    let probe = inspect_workspace(dir.path());
    assert_eq!(
        probe,
        WorkspaceProbe {
            available: true,
            is_git_repo: false,
            git_branch: None,
        }
    );

    let missing = dir.path().join("moved-away");
    assert_eq!(inspect_workspace(&missing), WorkspaceProbe::default());
}

/// Verifies Git repositories, nested subdirectories, detached HEADs, and linked worktree `.git` files.
#[test]
fn inspects_git_repo_subdir_detached_head_and_worktree_gitfile() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    let nested = repo.join("src").join("nested");
    fs::create_dir_all(repo.join(".git")).unwrap();
    fs::create_dir_all(&nested).unwrap();
    fs::write(
        repo.join(".git").join("HEAD"),
        "ref: refs/heads/feature/workspace-probe\n",
    )
    .unwrap();

    let repo_probe = inspect_workspace(&repo);
    assert!(repo_probe.available);
    assert!(repo_probe.is_git_repo);
    assert_eq!(
        repo_probe.git_branch.as_deref(),
        Some("feature/workspace-probe")
    );

    let nested_probe = inspect_workspace(&nested);
    assert!(nested_probe.is_git_repo);
    assert_eq!(
        nested_probe.git_branch.as_deref(),
        Some("feature/workspace-probe")
    );

    fs::write(
        repo.join(".git").join("HEAD"),
        "f1fee7a1234567890abcdef1234567890abcdef0\n",
    )
    .unwrap();
    assert_eq!(
        inspect_workspace(&repo).git_branch.as_deref(),
        Some("f1fee7a")
    );

    let worktree = dir.path().join("wt");
    let worktree_gitdir = repo.join(".git").join("worktrees").join("wt");
    fs::create_dir_all(&worktree).unwrap();
    fs::create_dir_all(&worktree_gitdir).unwrap();
    fs::write(worktree_gitdir.join("HEAD"), "ref: refs/heads/wt-branch\n").unwrap();
    fs::write(worktree.join(".git"), "gitdir: ../repo/.git/worktrees/wt\n").unwrap();
    let wt_probe = inspect_workspace(&worktree);
    assert!(wt_probe.available);
    assert!(wt_probe.is_git_repo);
    assert_eq!(wt_probe.git_branch.as_deref(), Some("wt-branch"));
}

/// Verifies equivalent paths to the same physical directory canonicalize to the same identity key.
#[test]
fn canonicalizes_equivalent_paths_to_same_identity() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("MyRepo");
    let child = target.join("sub");
    fs::create_dir_all(&child).unwrap();

    let direct = canonicalize_local_workspace(&target).unwrap();
    let via_parent = canonicalize_local_workspace(&child.join("..")).unwrap();
    assert_eq!(direct.path, via_parent.path);
    assert_eq!(direct.identity_key, via_parent.identity_key);
    assert_eq!(direct.name, "MyRepo");

    #[cfg(windows)]
    {
        let lower = PathBuf::from(target.to_string_lossy().to_lowercase());
        let via_lower = canonicalize_local_workspace(&lower).unwrap();
        assert_eq!(direct.identity_key, via_lower.identity_key);
    }
}

/// Verifies ADR 0011 managed worktree safety bounds are exposed as exact single-source constants.
#[test]
fn exposes_authoritative_managed_worktree_bounds() {
    assert_eq!(WORKTREE_CREATE_TIMEOUT_SECS, 120);
    assert_eq!(MAX_PREVIOUS_WORKTREE_DIRS, 16);
    assert_eq!(MAX_WORKTREE_DIRECTORY_CHARS, 1_024);
}

/// Verifies custom worktrees directory validation accepts clean absolute directories and rejects
/// relative paths, control/NUL characters, oversized paths, traversal segments, and filesystem roots.
#[test]
fn validates_custom_worktrees_directory_paths() {
    let dir = tempfile::tempdir().unwrap();
    let valid_path = dir.path().join("custom-worktrees");
    let valid_str = valid_path.to_string_lossy().into_owned();

    // Blank/None resets to default.
    assert_eq!(
        normalize_and_validate_worktrees_directory(None).unwrap(),
        None
    );
    assert_eq!(
        normalize_and_validate_worktrees_directory(Some("   ")).unwrap(),
        None
    );
    assert_eq!(
        normalize_and_validate_worktrees_directory(Some("\"\"")).unwrap(),
        None
    );

    // Valid absolute path with outer quotes and trailing separator normalizes cleanly.
    let quoted = format!("\"{valid_str}/\"");
    assert_eq!(
        normalize_and_validate_worktrees_directory(Some(&quoted)).unwrap(),
        Some(valid_str.clone())
    );

    // Reject relative paths, traversal, NUL/control chars, oversized values, and filesystem roots.
    assert!(normalize_and_validate_worktrees_directory(Some("relative/worktrees")).is_err());
    assert!(normalize_and_validate_worktrees_directory(Some("./worktrees")).is_err());
    assert!(normalize_and_validate_worktrees_directory(Some("../worktrees")).is_err());
    assert!(
        normalize_and_validate_worktrees_directory(Some(&format!("{valid_str}\0evil"))).is_err()
    );
    assert!(
        normalize_and_validate_worktrees_directory(Some(&format!("{valid_str}\nline2"))).is_err()
    );
    let too_long = format!("{valid_str}/{}", "a".repeat(MAX_WORKTREE_DIRECTORY_CHARS));
    assert!(normalize_and_validate_worktrees_directory(Some(&too_long)).is_err());
    let with_parent = format!("{valid_str}/sub/../other");
    assert!(normalize_and_validate_worktrees_directory(Some(&with_parent)).is_err());

    #[cfg(windows)]
    {
        assert!(normalize_and_validate_worktrees_directory(Some(r"C:\")).is_err());
        assert!(normalize_and_validate_worktrees_directory(Some("C:/")).is_err());
        assert!(normalize_and_validate_worktrees_directory(Some("C:")).is_err());
        assert!(normalize_and_validate_worktrees_directory(Some("C:relative")).is_err());
        assert!(normalize_and_validate_worktrees_directory(Some(r"\root-relative")).is_err());
        assert!(normalize_and_validate_worktrees_directory(Some(r"\\server\share")).is_err());
        assert!(normalize_and_validate_worktrees_directory(Some(r"\\server\share\")).is_err());
    }
    #[cfg(not(windows))]
    {
        assert!(normalize_and_validate_worktrees_directory(Some("/")).is_err());
        assert!(normalize_and_validate_worktrees_directory(Some("///")).is_err());
    }
}

/// Verifies managed worktree roots union deduplicates default, configured, and previous roots
/// and enforces strict 2-level `<root>/<bucket>/<repoName>` layout matching.
#[test]
fn checks_managed_roots_union_and_two_level_layout() {
    let dir = tempfile::tempdir().unwrap();
    let default_root = dir.path().join("default-wt");
    let custom_root = dir.path().join("custom-wt");
    let old_root = dir.path().join("old-wt");
    fs::create_dir_all(&default_root).unwrap();
    fs::create_dir_all(&custom_root).unwrap();
    fs::create_dir_all(&old_root).unwrap();

    let union = managed_worktree_roots_union(
        &default_root,
        Some(&custom_root.to_string_lossy()),
        &[
            old_root.to_string_lossy().into_owned(),
            default_root.to_string_lossy().into_owned(),
            custom_root.to_string_lossy().into_owned(),
        ],
    );
    assert_eq!(union.len(), 3);

    let two_level = custom_root.join("a1b2c3d4").join("pamu");
    let two_level_old = old_root.join("deadbeef").join("pamu");
    let one_level = custom_root.join("a1b2c3d4");
    let three_level = custom_root.join("a1b2c3d4").join("pamu").join("nested");
    let outside = dir.path().join("external").join("a1b2c3d4").join("pamu");
    fs::create_dir_all(&two_level).unwrap();
    fs::create_dir_all(&two_level_old).unwrap();
    fs::create_dir_all(&three_level).unwrap();
    fs::create_dir_all(&outside).unwrap();

    assert!(is_managed_worktree_layout(&two_level, &union));
    assert!(is_managed_worktree_layout(&two_level_old, &union));
    assert!(!is_managed_worktree_layout(&custom_root, &union));
    assert!(!is_managed_worktree_layout(&one_level, &union));
    assert!(!is_managed_worktree_layout(&three_level, &union));
    assert!(!is_managed_worktree_layout(&outside, &union));
}

/// Verifies bidirectional Git linked-worktree verification accepts legitimate worktrees pointing
/// to the same `git-common-dir` and rejects forged `.git` files, unrelated repos, and plain dirs.
#[test]
fn verifies_bidirectional_linked_git_worktree_ownership() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    let other_repo = dir.path().join("other-repo");
    let plain_dir = dir.path().join("plain");
    let wt_valid = dir.path().join("managed").join("1234abcd").join("repo");
    let wt_forged = dir.path().join("managed").join("9999eeee").join("repo");

    fs::create_dir_all(repo.join(".git").join("worktrees").join("wt1")).unwrap();
    fs::create_dir_all(other_repo.join(".git")).unwrap();
    fs::create_dir_all(&plain_dir).unwrap();
    fs::create_dir_all(&wt_valid).unwrap();
    fs::create_dir_all(&wt_forged).unwrap();

    let canonical_repo = dunce::canonicalize(&repo).unwrap();
    let canonical_wt_valid = dunce::canonicalize(&wt_valid).unwrap();
    let canonical_wt_forged = dunce::canonicalize(&wt_forged).unwrap();
    let wt1_admin = canonical_repo.join(".git").join("worktrees").join("wt1");

    // Legitimate linked worktree: bidirectional `.git` -> `worktrees/wt1` -> `commondir` & `gitdir` backlink.
    fs::write(wt1_admin.join("commondir"), "../..\n").unwrap();
    fs::write(
        wt1_admin.join("gitdir"),
        format!("{}\n", canonical_wt_valid.join(".git").display()),
    )
    .unwrap();
    fs::write(wt1_admin.join("HEAD"), "ref: refs/heads/pamu/1234abcd\n").unwrap();
    fs::write(
        canonical_wt_valid.join(".git"),
        format!("gitdir: {}\n", wt1_admin.display()),
    )
    .unwrap();

    // Forged worktree: points `.git` at `wt1_admin` without matching backlink in `wt1_admin/gitdir`.
    fs::write(
        canonical_wt_forged.join(".git"),
        format!("gitdir: {}\n", wt1_admin.display()),
    )
    .unwrap();

    let verified = verify_linked_git_worktree(&canonical_repo, &canonical_wt_valid).unwrap();
    assert_eq!(verified.worktree_toplevel, canonical_wt_valid);
    assert_eq!(verified.execution_path, canonical_wt_valid);

    assert!(verify_linked_git_worktree(&canonical_repo, &canonical_wt_forged).is_none());
    assert!(verify_linked_git_worktree(&canonical_repo, &other_repo).is_none());
    assert!(verify_linked_git_worktree(&canonical_repo, &plain_dir).is_none());
    assert!(verify_linked_git_worktree(&canonical_repo, &canonical_repo).is_none());
}

/// Verifies `resolve_canonical_repo_root_key` resolves the main repository, nested subdirectories,
/// and linked Git worktrees to the exact same canonical repository root key.
#[test]
fn canonical_repo_root_key_is_shared_across_worktrees_and_subdirs() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("my-repo");
    let subdir = repo.join("crates").join("runtime");
    let worktree = dir.path().join("worktrees").join("wt-feature");
    let plain = dir.path().join("standalone");

    fs::create_dir_all(repo.join(".git").join("worktrees").join("wt-feature")).unwrap();
    fs::create_dir_all(&subdir).unwrap();
    fs::create_dir_all(&worktree).unwrap();
    fs::create_dir_all(&plain).unwrap();

    let canonical_repo = dunce::canonicalize(&repo).unwrap();
    let wt_admin = canonical_repo
        .join(".git")
        .join("worktrees")
        .join("wt-feature");
    fs::write(wt_admin.join("commondir"), "../..\n").unwrap();
    fs::write(
        worktree.join(".git"),
        format!("gitdir: {}\n", wt_admin.display()),
    )
    .unwrap();

    let main_key = crate::resolve_canonical_repo_root_key(&repo);
    let subdir_key = crate::resolve_canonical_repo_root_key(&subdir);
    let worktree_key = crate::resolve_canonical_repo_root_key(&worktree);
    let plain_key = crate::resolve_canonical_repo_root_key(&plain);

    assert_eq!(main_key, subdir_key);
    assert_eq!(main_key, worktree_key);
    assert_ne!(main_key, plain_key);
}

/// Verifies `normalize_identity_key` strips Windows extended prefixes (`\\?\UNC\...` and `\\?\C:\...`)
/// so WSL2 and local workspaces deduplicate consistently regardless of verbatim prefix form.
#[test]
fn normalize_identity_key_unifies_extended_wsl_and_drive_prefixes() {
    use super::normalize_identity_key;

    assert_eq!(
        normalize_identity_key(r"\\?\UNC\wsl.localhost\Ubuntu\home\dev\repo"),
        normalize_identity_key(r"\\wsl.localhost\Ubuntu\home\dev\repo")
    );
    assert_eq!(
        normalize_identity_key(r"\\?\UNC\wsl.localhost\Ubuntu\home\dev\repo\"),
        normalize_identity_key("//wsl.localhost/Ubuntu/home/dev/repo")
    );
    assert_eq!(
        normalize_identity_key(r"\\?\unc\WSL$\Debian\src"),
        normalize_identity_key(r"\\WSL$\Debian\src")
    );
    assert_eq!(
        normalize_identity_key(r"\\?\C:\Projects\pamu\"),
        normalize_identity_key(r"C:\Projects\pamu")
    );
}

/// Verifies `canonicalize_local_workspace` fails fast with `InvalidPath` on unknown SMB/WebDAV
/// and spoofed WSL UNC paths without probing the network.
#[test]
fn canonicalize_local_workspace_rejects_unknown_smb_unc_paths() {
    use std::path::Path;

    for blocked in [
        r"\\server.invalid\share\repo",
        r"\\wsl.evil.com\Ubuntu\repo",
        r"\\wsl.localhost\",
        r"\\.\UNC\wsl.localhost\Ubuntu\repo",
        r"\\?\GLOBALROOT\Device\Mup\wsl.localhost\Ubuntu\repo",
    ] {
        let err = canonicalize_local_workspace(Path::new(blocked)).unwrap_err();
        assert!(
            matches!(
                err,
                crate::RuntimeError::Core(crate::error::RuntimeCoreError::InvalidPath)
            ),
            "expected InvalidPath for blocked UNC {blocked}, got {err:?}"
        );
    }
}
