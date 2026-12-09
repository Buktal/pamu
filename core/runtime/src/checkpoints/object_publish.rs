//! Atomic object publication from a disposable checkpoint private object store
//! (`GIT_OBJECT_DIRECTORY` / `GIT_QUARANTINE_PATH`) into the repository's shared `.git/objects`.
//! Publishes loose fanout objects via hard-link (with rename fallback) and guarantees pack
//! metadata (`.keep`, `.promisor`, `.rev`, `.idx`) is published strictly before `.pack`.

use std::{collections::HashSet, fs, io::ErrorKind, path::Path, time::Duration};

use crate::{
    RuntimeError,
    error::{GitError, StorageError},
};

use super::git_exec::{
    CheckpointGitCall, CheckpointGitRunner, durable_write_args, index_isolation_args,
};

/// Commit trailer recording the `HEAD` reflog mark observed immediately before staging.
pub(crate) const HEAD_MARK_TRAILER: &str = "Pamu-Head-Moved-At";

/// Atomically publishes objects from the disposable private store into the shared `.git/objects` store.
/// Publishes pack metadata (`.keep`, `.promisor`, `.rev`, `.idx`) strictly before `.pack`.
pub(crate) fn publish_private_objects(
    private_objects: &Path,
    shared_objects: &Path,
) -> Result<(), RuntimeError> {
    let entries = fs::read_dir(private_objects)?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let is_pack = name_str == "pack";
        let is_fanout = name_str.len() == 2 && name_str.bytes().all(|b| b.is_ascii_hexdigit());
        if !is_pack && !is_fanout {
            continue;
        }
        let source_dir = entry.path();
        if !source_dir.is_dir() {
            continue;
        }
        let dest_dir = shared_objects.join(&name);
        if !dest_dir.exists()
            && let Err(err) = fs::create_dir(&dest_dir)
            && err.kind() != ErrorKind::AlreadyExists
        {
            return Err(RuntimeError::Storage(StorageError::Io(err)));
        }
        if is_pack {
            publish_pack_dir(&source_dir, &dest_dir)?;
        } else {
            publish_loose_fanout_dir(&source_dir, &dest_dir)?;
        }
    }
    Ok(())
}

/// Links or moves loose object files from one `[0-9a-f]{2}` fanout bucket into `dest_dir`.
fn publish_loose_fanout_dir(source_dir: &Path, dest_dir: &Path) -> Result<(), RuntimeError> {
    for entry in fs::read_dir(source_dir)?.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let valid_len = name_str.len() == 38 || name_str.len() == 62;
        if !valid_len || !name_str.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        link_or_rename_object(&entry.path(), &dest_dir.join(&name))?;
    }
    Ok(())
}

/// Links or moves pack files, publishing `.keep`/`.promisor`/`.rev`/`.idx` strictly before `.pack`.
fn publish_pack_dir(source_dir: &Path, dest_dir: &Path) -> Result<(), RuntimeError> {
    let mut names = HashSet::new();
    for entry in fs::read_dir(source_dir)?.flatten() {
        names.insert(entry.file_name().to_string_lossy().into_owned());
    }
    for name in &names {
        let Some(base) = name.strip_suffix(".pack") else {
            continue;
        };
        if !base.starts_with("pack-") || !names.contains(&format!("{base}.idx")) {
            continue;
        }
        for ext in [".keep", ".promisor", ".rev", ".idx", ".pack"] {
            let file_name = format!("{base}{ext}");
            if names.contains(&file_name) {
                link_or_rename_object(&source_dir.join(&file_name), &dest_dir.join(&file_name))?;
            }
        }
    }
    Ok(())
}

/// Publishes one immutable Git object file via hard-link with rename fallback, ignoring races.
fn link_or_rename_object(from: &Path, to: &Path) -> Result<(), RuntimeError> {
    match fs::hard_link(from, to) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == ErrorKind::AlreadyExists => Ok(()),
        Err(_) => {
            if to.exists() {
                return Ok(());
            }
            match fs::rename(from, to) {
                Ok(()) => Ok(()),
                Err(_) if to.exists() => Ok(()),
                Err(rename_err) => Err(RuntimeError::Storage(StorageError::Io(rename_err))),
            }
        }
    }
}

/// Writes the isolated scratch index out as a Git tree object inside the private object store.
pub(crate) fn write_tree(
    runner: &CheckpointGitRunner<'_>,
    cwd: &Path,
    commit_env: &[(&str, &str)],
    timeout: Duration,
) -> Result<String, RuntimeError> {
    let mut args: Vec<&str> = index_isolation_args().to_vec();
    args.extend(durable_write_args());
    args.push("write-tree");
    let out = runner.run(CheckpointGitCall {
        cwd,
        args: &args,
        stdin: None,
        extra_env: commit_env,
        timeout,
        max_stdout_bytes: 4_096,
    })?;
    if !out.succeeded() {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            out.stderr.trim().to_string(),
        )));
    }
    let tree_oid = out.stdout_lossy().trim().to_string();
    if tree_oid.is_empty() {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            "git write-tree returned empty tree oid".into(),
        )));
    }
    Ok(tree_oid)
}

/// Input parameters for creating a checkpoint commit from a written tree object.
pub(crate) struct CommitTreeInput<'a> {
    pub cwd: &'a Path,
    pub tree_oid: &'a str,
    pub head_oid: Option<&'a str>,
    pub checkpoint_ref: &'a str,
    pub head_mark: Option<&'a str>,
    pub commit_env: &'a [(&'a str, &'a str)],
    pub timeout: Duration,
}

/// Creates a checkpoint commit pointing to `input.tree_oid` (parented by `input.head_oid` when present).
pub(crate) fn commit_tree(
    runner: &CheckpointGitRunner<'_>,
    input: &CommitTreeInput<'_>,
) -> Result<String, RuntimeError> {
    let message = match input.head_mark {
        Some(mark) => format!(
            "pamu checkpoint ref={}\n\n{HEAD_MARK_TRAILER}: {mark}",
            input.checkpoint_ref
        ),
        None => format!("pamu checkpoint ref={}", input.checkpoint_ref),
    };
    let mut args: Vec<&str> = durable_write_args().to_vec();
    args.push("commit-tree");
    args.push(input.tree_oid);
    if let Some(head) = input.head_oid {
        args.push("-p");
        args.push(head);
    }
    args.push("-m");
    args.push(&message);

    let out = runner.run(CheckpointGitCall {
        cwd: input.cwd,
        args: &args,
        stdin: None,
        extra_env: input.commit_env,
        timeout: input.timeout,
        max_stdout_bytes: 4_096,
    })?;
    if !out.succeeded() {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            out.stderr.trim().to_string(),
        )));
    }
    let commit_oid = out.stdout_lossy().trim().to_string();
    if commit_oid.is_empty() {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            "git commit-tree returned empty commit oid".into(),
        )));
    }
    Ok(commit_oid)
}

/// Publishes `commit_oid` to hidden `checkpoint_ref` with durable fsync flags.
pub(crate) fn update_hidden_ref(
    runner: &CheckpointGitRunner<'_>,
    cwd: &Path,
    checkpoint_ref: &str,
    commit_oid: &str,
    timeout: Duration,
) -> Result<(), RuntimeError> {
    let mut args: Vec<&str> = durable_write_args().to_vec();
    args.extend(["update-ref", checkpoint_ref, commit_oid]);
    let out = runner.run(CheckpointGitCall {
        cwd,
        args: &args,
        stdin: None,
        extra_env: &[],
        timeout,
        max_stdout_bytes: 4_096,
    })?;
    if !out.succeeded() {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            out.stderr.trim().to_string(),
        )));
    }
    Ok(())
}
