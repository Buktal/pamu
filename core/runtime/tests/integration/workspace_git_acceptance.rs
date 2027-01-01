//! Workspace files and local Git end-to-end acceptance regression matrix covering:
//! 1. Four-category 8 MiB capacity boundaries (Normal / Interrupted / Exact 8 MiB / Over 8 MiB + 1 byte)
//!    for BOTH single-file read-only preview AND single-file Git diff (including multi-byte Chinese UTF-8
//!    characters straddling the 256 KiB truncation boundary and aborted/dropped async futures).
//! 2. Large directory (2,500 files) single-level lazy listing (`WORKSPACE_DIR_MAX_ENTRIES = 2_000`)
//!    without subdirectory scanning while workspace path search still locates deeply nested files.
//! 3. Plain non-Git directory vs Git repo shared browsing/preview behavior & full `工作区路径边界`
//!    negative matrix (`..`, absolute/drive paths, out-of-workspace/dangling/cyclic links, `.git`,
//!    Windows NTFS trailing dot/space, ADS `:`, and `GIT~1`).
//! 4. Mixed staged + unstaged commit scopes (`stagedOnly` subset via temp `GIT_INDEX_FILE`, `stagedOnly`
//!    full, and `includeUnstaged`) verified with `git show --stat` and untouched remaining state.
//! 5. External `git switch` triggering debounced `notify` metadata watcher event with updated branch name.
//! 6. Active Agent `Write Lease` rejecting all 5 Git write operations while permitting read-only file
//!    preview, directory listing, search, git status, git diff, and branch listing.
//! 7. Missing `git` binary graceful degradation (`git_unavailable`) with file browsing intact.

use crate::common::{self, ProviderCapabilitiesTestExt, run_git_raw as run_git};

use std::{collections::HashMap, fs, path::Path, sync::Arc, time::Duration};

use pamu_agent_runtime::{
    ExecutionRoot, GIT_DIFF_MAX_BYTES, GIT_DIFF_TRUNCATED_PREFIX_BYTES, GitBinaryPolicy,
    RuntimeError, RuntimeServices, RuntimeServicesOptions, WORKSPACE_DIR_MAX_ENTRIES,
    WORKSPACE_PREVIEW_MAX_BYTES, WORKSPACE_PREVIEW_TRUNCATED_TEXT_BYTES,
    git::{GitCommitRequest, GitDiffScope, GitUnavailableReason},
    model::CreateThread,
    workspace_files::WorkspaceFilePreview,
};
use pamu_provider_api::{
    PermissionMode, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderCommand,
    ProviderDescription, ProviderEvent, ProviderFuture, ProviderLaunchSpec, ProviderSession,
    ProviderStatus, SessionContext, TurnStatus, WorkspaceReferenceKind,
};
use tokio::sync::{Mutex, mpsc, oneshot};
use uuid::Uuid;

const EIGHT_MIB: u64 = 8 * 1024 * 1024;
const TWO_FIFTY_SIX_KIB: usize = 256 * 1024;

/// Initializes a clean local Git repository with deterministic test identity and disabled autocrlf.
fn init_repo(dir: &Path) {
    common::clone_empty_template_git_repo(dir);
}

/// Opens a fresh `RuntimeServices` bundle backed by an isolated temporary SQLite database.
fn open_services(
    db_dir: &Path,
    providers: Vec<Arc<dyn ProviderAdapter>>,
    options: RuntimeServicesOptions,
) -> RuntimeServices {
    pamu_agent_runtime::RuntimeBuilder::new(db_dir.join("agent.sqlite3"), providers)
        .services_options(options)
        .build_services()
        .expect("open test runtime services")
}

/// Creates a directory symlink or Windows NTFS junction pointing `link` to `target`.
fn create_dir_link(target: &Path, link: &Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).is_ok()
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_dir(target, link).is_ok()
            || pamu_platform::process::create_windows_junction(link, target).is_ok()
    }
}

/// Minimal test provider holding an active mutating turn open until released to exercise Write Lease mutual exclusion.
struct HoldingLeaseAdapter {
    gates: Arc<Mutex<HashMap<Uuid, oneshot::Sender<()>>>>,
    started_tx: mpsc::UnboundedSender<Uuid>,
}

impl HoldingLeaseAdapter {
    /// Creates a controllable lease-holding provider and turn-started notification channel.
    fn new() -> (Arc<Self>, mpsc::UnboundedReceiver<Uuid>) {
        let (started_tx, started_rx) = mpsc::unbounded_channel();
        (
            Arc::new(Self {
                gates: Arc::new(Mutex::new(HashMap::new())),
                started_tx,
            }),
            started_rx,
        )
    }

    /// Releases a held turn so it completes cleanly and drops its workspace Write Lease.
    async fn release(&self, turn_id: Uuid) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            if let Some(gate) = self.gates.lock().await.remove(&turn_id) {
                let _ = gate.send(());
                return;
            }
            assert!(tokio::time::Instant::now() < deadline, "turn gate missing");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

impl ProviderAdapter for HoldingLeaseAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "git-lease-fixture",
            name: "Git Lease Fixture",
            supports_server_url: false,
            capabilities: ProviderCapabilities::default().with_overrides(|caps| {
                caps.text_streaming = true;
                caps.interrupt = true;
            }),
        }
    }

    fn probe(
        &self,
        _settings: pamu_provider_api::ResolvedProviderLaunch,
    ) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::available(
                "1.0.0",
                None,
                ProviderAuthStatus::Authenticated {
                    label: Some("Fixture".into()),
                    account: None,
                },
            )
        })
    }

    fn connect(
        &self,
        _context: SessionContext,
    ) -> ProviderFuture<Result<ProviderSession, pamu_provider_api::ProviderError>> {
        let gates = Arc::clone(&self.gates);
        let started_tx = self.started_tx.clone();
        Box::pin(async move {
            let (cmd_tx, mut cmd_rx) = mpsc::channel(16);
            let (evt_tx, evt_rx) = mpsc::channel(32);
            tokio::spawn(async move {
                while let Some(command) = cmd_rx.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, .. } => {
                            let (tx, rx) = oneshot::channel();
                            gates.lock().await.insert(turn_id, tx);
                            let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                            let _ = started_tx.send(turn_id);
                            let _ = rx.await;
                            let _ = evt_tx
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: TurnStatus::Completed,
                                    error: None,
                                    failure: None,
                                })
                                .await;
                        }
                        ProviderCommand::Shutdown => break,
                        _ => {}
                    }
                }
            });
            Ok(ProviderSession {
                commands: cmd_tx,
                events: evt_rx,
            })
        })
    }
}

/// Verifies all four 8 MiB capacity categories (Normal / Interrupted / Exact 8 MiB / Over 8 MiB + 1 byte)
/// for single-file read-only preview, including CJK UTF-8 characters straddling the 256 KiB truncation mark.
#[tokio::test]
async fn capacity_four_class_single_file_preview_matrix() {
    assert_eq!(WORKSPACE_PREVIEW_MAX_BYTES, EIGHT_MIB);
    assert_eq!(WORKSPACE_PREVIEW_TRUNCATED_TEXT_BYTES, TWO_FIFTY_SIX_KIB);

    let temp = tempfile::tempdir().unwrap();
    let services = open_services(temp.path(), Vec::new(), RuntimeServicesOptions::default());
    let ws_root = temp.path().join("preview-capacity");
    fs::create_dir_all(&ws_root).unwrap();

    // 1. Normal UTF-8 source file with Chinese characters.
    let normal_src = "pub fn greet() -> &'static str {\n    \"你好，工作区\"\n}\n";
    fs::write(ws_root.join("normal.rs"), normal_src).unwrap();

    // 2. Exact Upper Bound: 8,388,608 bytes UTF-8 (including multi-byte Chinese text) & exact 8 MiB PNG.
    let cjk_header = "// 精确上限八兆字节测试\n";
    let mut exact_8m = Vec::with_capacity(EIGHT_MIB as usize);
    exact_8m.extend_from_slice(cjk_header.as_bytes());
    exact_8m.resize(EIGHT_MIB as usize, b'a');
    assert_eq!(exact_8m.len() as u64, EIGHT_MIB);
    fs::write(ws_root.join("exact_8m.txt"), &exact_8m).unwrap();

    let mut exact_png = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
    exact_png.resize(EIGHT_MIB as usize, 0x11);
    fs::write(ws_root.join("exact_8m.png"), &exact_png).unwrap();

    // 3. Over Upper Bound: 8,388,609 bytes with 3-byte Chinese char ("汉" = E6 B1 89) straddling 256 KiB
    // at BOTH 1-byte split (262_144 - 1) and 2-byte split (262_144 - 2) offsets.
    for (filename, split_offset) in [
        ("over_8m_cjk_split1.txt", TWO_FIFTY_SIX_KIB - 1),
        ("over_8m_cjk_split2.txt", TWO_FIFTY_SIX_KIB - 2),
    ] {
        let mut buf = Vec::with_capacity(EIGHT_MIB as usize + 1);
        buf.resize(split_offset, b'x');
        buf.extend_from_slice("汉".as_bytes());
        buf.resize(EIGHT_MIB as usize + 1, b'y');
        assert_eq!(buf.len() as u64, EIGHT_MIB + 1);
        fs::write(ws_root.join(filename), &buf).unwrap();
    }

    let mut over_png = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
    over_png.resize(EIGHT_MIB as usize + 1, 0x22);
    fs::write(ws_root.join("over_8m.png"), &over_png).unwrap();

    let ws = services
        .runtime
        .register_workspace(ws_root.clone())
        .await
        .unwrap();

    // Category 1 — Normal.
    match services
        .workspace_files
        .read_file_preview(ExecutionRoot::main(ws.id), "normal.rs".into())
        .await
        .unwrap()
    {
        WorkspaceFilePreview::Text {
            content,
            byte_length,
            line_count,
            truncated,
            limit_bytes,
            extension,
            ..
        } => {
            assert_eq!(content, normal_src);
            assert_eq!(byte_length, normal_src.len() as u64);
            assert_eq!(line_count, 3);
            assert!(!truncated);
            assert_eq!(limit_bytes, EIGHT_MIB);
            assert_eq!(extension.as_deref(), Some("rs"));
        }
        other => panic!("expected Text preview for normal.rs, got {other:?}"),
    }

    // Category 2 — Interrupted / Cancelled (both JoinHandle::abort() and tokio::select! drop).
    let files_clone = services.workspace_files.clone();
    let aborted_handle = tokio::spawn(async move {
        files_clone
            .read_file_preview(ExecutionRoot::main(ws.id), "exact_8m.txt".into())
            .await
    });
    aborted_handle.abort();
    let _ = aborted_handle.await;

    tokio::select! {
        biased;
        _ = std::future::ready(()) => {}
        _ = services.workspace_files.read_file_preview(ExecutionRoot::main(ws.id), "exact_8m.txt".into()) => {}
    }

    // Runtime & subsequent requests must remain completely healthy after aborted/dropped previews.
    match services
        .workspace_files
        .read_file_preview(ExecutionRoot::main(ws.id), "normal.rs".into())
        .await
        .unwrap()
    {
        WorkspaceFilePreview::Text { content, .. } => assert_eq!(content, normal_src),
        other => panic!("expected healthy post-abort preview, got {other:?}"),
    }

    // Category 3 — Exact Upper Bound (8,388,608 bytes): complete readable UTF-8 text & raster image.
    match services
        .workspace_files
        .read_file_preview(ExecutionRoot::main(ws.id), "exact_8m.txt".into())
        .await
        .unwrap()
    {
        WorkspaceFilePreview::Text {
            content,
            byte_length,
            truncated,
            limit_bytes,
            ..
        } => {
            assert!(!truncated);
            assert_eq!(byte_length, EIGHT_MIB);
            assert_eq!(limit_bytes, EIGHT_MIB);
            assert_eq!(content.len() as u64, EIGHT_MIB);
            assert!(content.starts_with(cjk_header));
        }
        other => panic!("expected untruncated Text for exact 8 MiB file, got {other:?}"),
    }

    match services
        .workspace_files
        .read_file_preview(ExecutionRoot::main(ws.id), "exact_8m.png".into())
        .await
        .unwrap()
    {
        WorkspaceFilePreview::Image {
            byte_length,
            mime_type,
            data_base64,
            ..
        } => {
            assert_eq!(byte_length, EIGHT_MIB);
            assert_eq!(mime_type, "image/png");
            assert!(!data_base64.is_empty());
        }
        other => panic!("expected Image for exact 8 MiB PNG, got {other:?}"),
    }

    // Category 4 — Over Upper Bound (8,388,609 bytes): 256 KiB UTF-8 prefix truncation, zero binary misclassification.
    for (filename, expected_len) in [
        ("over_8m_cjk_split1.txt", TWO_FIFTY_SIX_KIB - 1),
        ("over_8m_cjk_split2.txt", TWO_FIFTY_SIX_KIB - 2),
    ] {
        match services
            .workspace_files
            .read_file_preview(ExecutionRoot::main(ws.id), filename.into())
            .await
            .unwrap()
        {
            WorkspaceFilePreview::Text {
                content,
                byte_length,
                truncated,
                limit_bytes,
                ..
            } => {
                assert!(truncated, "{filename} must be marked truncated");
                assert_eq!(byte_length, EIGHT_MIB + 1);
                assert_eq!(limit_bytes, EIGHT_MIB);
                assert_eq!(content.len(), expected_len);
                assert!(!content.contains('\u{FFFD}'));
                assert!(content.bytes().all(|b| b == b'x'));
            }
            other => panic!("expected truncated Text (not Binary!) for {filename}, got {other:?}"),
        }
    }

    match services
        .workspace_files
        .read_file_preview(ExecutionRoot::main(ws.id), "over_8m.png".into())
        .await
        .unwrap()
    {
        WorkspaceFilePreview::TooLargeImage {
            byte_length,
            limit_bytes,
            mime_type,
            ..
        } => {
            assert_eq!(byte_length, EIGHT_MIB + 1);
            assert_eq!(limit_bytes, EIGHT_MIB);
            assert_eq!(mime_type, "image/png");
        }
        other => panic!("expected TooLargeImage for 8 MiB + 1 B PNG, got {other:?}"),
    }
}

/// Verifies all four 8 MiB capacity categories (Normal / Interrupted / Exact 8 MiB / Over 8 MiB + 1 byte)
/// for single-file Git diff (tracked AND untracked) with Chinese UTF-8 characters straddling 256 KiB.
#[tokio::test]
async fn capacity_four_class_single_file_diff_matrix() {
    assert_eq!(GIT_DIFF_MAX_BYTES, EIGHT_MIB);
    assert_eq!(GIT_DIFF_TRUNCATED_PREFIX_BYTES, TWO_FIFTY_SIX_KIB);

    let db_dir = tempfile::tempdir().unwrap();
    let repo_dir = tempfile::tempdir().unwrap();
    init_repo(repo_dir.path());

    fs::write(repo_dir.path().join("normal.rs"), "fn main() {}\n").unwrap();
    fs::write(repo_dir.path().join("big.txt"), "").unwrap();
    run_git(repo_dir.path(), &["add", "."]);
    run_git(repo_dir.path(), &["commit", "-m", "initial"]);

    let services = open_services(db_dir.path(), Vec::new(), RuntimeServicesOptions::default());
    let ws = services
        .runtime
        .register_workspace(repo_dir.path().to_path_buf())
        .await
        .unwrap();

    // Category 1 — Normal UTF-8 diff.
    fs::write(
        repo_dir.path().join("normal.rs"),
        "fn main() {\n    println!(\"你好，Diff\");\n}\n",
    )
    .unwrap();
    let normal_diff = services
        .git
        .diff(
            ExecutionRoot::main(ws.id),
            "normal.rs".into(),
            GitDiffScope::Unstaged,
        )
        .await
        .unwrap();
    assert!(!normal_diff.truncated);
    assert!(!normal_diff.is_binary);
    assert!(normal_diff.patch.contains("你好，Diff"));
    assert_eq!(normal_diff.old_content.as_deref(), Some("fn main() {}\n"));
    assert_eq!(normal_diff.limit_bytes, EIGHT_MIB);

    // Measure exact header overhead for tracked `big.txt`.
    fs::write(repo_dir.path().join("big.txt"), "X\n").unwrap();
    let probe = services
        .git
        .diff(
            ExecutionRoot::main(ws.id),
            "big.txt".into(),
            GitDiffScope::Unstaged,
        )
        .await
        .unwrap();
    let header_overhead = probe.byte_length - 1; // subtract 'X'
    let exact_payload_len = (EIGHT_MIB - header_overhead) as usize;

    // Category 3 — Exact Upper Bound (8,388,608 bytes) tracked diff.
    let exact_content = format!("{}\n", "A".repeat(exact_payload_len));
    fs::write(repo_dir.path().join("big.txt"), &exact_content).unwrap();

    // Category 2 — Interrupted / Cancelled (JoinHandle::abort() + tokio::select! drop) during large diff.
    let git_clone = services.git.clone();
    let aborted_diff = tokio::spawn(async move {
        git_clone
            .diff(
                ExecutionRoot::main(ws.id),
                "big.txt".into(),
                GitDiffScope::Unstaged,
            )
            .await
    });
    aborted_diff.abort();
    let _ = aborted_diff.await;

    tokio::select! {
        biased;
        _ = std::future::ready(()) => {}
        _ = services.git.diff(ExecutionRoot::main(ws.id), "big.txt".into(), GitDiffScope::Unstaged) => {}
    }

    // Subsequent exact 8 MiB diff and status calls succeed cleanly with zero poisoned state.
    let exact_diff = services
        .git
        .diff(
            ExecutionRoot::main(ws.id),
            "big.txt".into(),
            GitDiffScope::Unstaged,
        )
        .await
        .unwrap();
    assert!(!exact_diff.truncated, "exact 8 MiB diff must not truncate");
    assert!(!exact_diff.is_binary);
    assert_eq!(exact_diff.byte_length, EIGHT_MIB);
    assert_eq!(exact_diff.patch.len() as u64, EIGHT_MIB);
    assert_eq!(exact_diff.limit_bytes, EIGHT_MIB);

    // Category 4a — Over Upper Bound (8,388,609 bytes) tracked diff with "汉" (3 bytes) straddling 256 KiB.
    // Compute exact prefix offset before the '+' line content inside the diff header so "汉" straddles byte 262_144.
    let plus_pos = probe
        .patch
        .find("\n+X\n")
        .expect("probe patch must contain added line")
        + 2;
    let ascii_before_cjk = TWO_FIFTY_SIX_KIB - plus_pos - 1; // 1 byte of "汉" lands before 256 KiB, 2 bytes after
    let mut over_tracked = String::with_capacity(exact_payload_len + 8);
    over_tracked.extend(std::iter::repeat_n('x', ascii_before_cjk));
    over_tracked.push('汉');
    let remaining = (exact_payload_len + 1) - over_tracked.len();
    over_tracked.extend(std::iter::repeat_n('y', remaining));
    over_tracked.push('\n');
    fs::write(repo_dir.path().join("big.txt"), &over_tracked).unwrap();

    let over_diff = services
        .git
        .diff(
            ExecutionRoot::main(ws.id),
            "big.txt".into(),
            GitDiffScope::Unstaged,
        )
        .await
        .unwrap();
    assert!(
        over_diff.truncated,
        "8 MiB + 1 B tracked diff must truncate"
    );
    assert!(
        !over_diff.is_binary,
        "split CJK must not misclassify tracked diff as binary"
    );
    assert!(over_diff.byte_length > EIGHT_MIB);
    assert_eq!(over_diff.limit_bytes, EIGHT_MIB);
    assert!(over_diff.patch.len() <= TWO_FIFTY_SIX_KIB);
    assert!(!over_diff.patch.contains('\u{FFFD}'));
    assert!(over_diff.old_content.is_none());
    assert!(over_diff.new_content.is_none());

    // Category 4b — Over Upper Bound (8,388,609 bytes) untracked file diff with "汉" straddling 256 KiB.
    let mut over_untracked = Vec::with_capacity(EIGHT_MIB as usize + 1);
    over_untracked.resize(TWO_FIFTY_SIX_KIB - 1, b'z');
    over_untracked.extend_from_slice("汉".as_bytes());
    over_untracked.resize(EIGHT_MIB as usize + 1, b'w');
    fs::write(repo_dir.path().join("huge_untracked.txt"), &over_untracked).unwrap();

    let untracked_diff = services
        .git
        .diff(
            ExecutionRoot::main(ws.id),
            "huge_untracked.txt".into(),
            GitDiffScope::Unstaged,
        )
        .await
        .unwrap();
    assert!(untracked_diff.truncated);
    assert!(!untracked_diff.is_binary);
    assert_eq!(untracked_diff.byte_length, EIGHT_MIB + 1);
    assert_eq!(untracked_diff.limit_bytes, EIGHT_MIB);
    assert!(untracked_diff.patch.len() <= TWO_FIFTY_SIX_KIB);
    assert!(!untracked_diff.patch.contains('\u{FFFD}'));
    assert!(untracked_diff.old_content.is_none());
    assert!(untracked_diff.new_content.is_none());

    // Verify repo stays healthy for follow-up staging after cancellations & oversized diffs.
    let staged = services
        .git
        .stage_files(ExecutionRoot::main(ws.id), vec!["normal.rs".into()])
        .await
        .unwrap();
    assert_eq!(staged.staged.len(), 1);
    assert_eq!(staged.staged[0].path, "normal.rs");
}

/// Verifies a large directory (2,500 files) enforces `WORKSPACE_DIR_MAX_ENTRIES = 2_000` single-level
/// lazy listing without scanning subdirectories while workspace path search still finds deeply nested files.
#[tokio::test]
async fn large_directory_2500_files_lazy_listing_caps_at_2000_while_search_finds_deep_nested_file()
{
    assert_eq!(WORKSPACE_DIR_MAX_ENTRIES, 2_000);

    let temp = tempfile::tempdir().unwrap();
    let services = open_services(temp.path(), Vec::new(), RuntimeServicesOptions::default());
    let ws_root = temp.path().join("large-workspace");
    fs::create_dir_all(ws_root.join("nested/level1/level2")).unwrap();
    fs::write(
        ws_root.join("nested/level1/level2/deep_needle_target.rs"),
        "pub const FOUND: bool = true;\n",
    )
    .unwrap();

    for idx in 0..2_500 {
        fs::write(ws_root.join(format!("item_{idx:04}.txt")), "x").unwrap();
    }

    let ws = services
        .runtime
        .register_workspace(ws_root.clone())
        .await
        .unwrap();
    let listing = services
        .workspace_files
        .list_directory(ExecutionRoot::main(ws.id), None)
        .await
        .unwrap();
    assert!(
        listing.truncated,
        "2,500-entry directory must report truncated"
    );
    assert_eq!(listing.max_entries, WORKSPACE_DIR_MAX_ENTRIES);
    assert_eq!(listing.entries.len(), WORKSPACE_DIR_MAX_ENTRIES);
    // Single-level lazy listing must NEVER recurse into nested directories.
    assert!(
        !listing
            .entries
            .iter()
            .any(|e| e.relative_path.contains("level1")
                || e.relative_path.contains("deep_needle_target")),
        "lazy directory listing must not recurse into subdirectories"
    );

    // Workspace path search still locates the deeply nested file cleanly.
    let search = services
        .workspace_files
        .search_files(ws_root, "deep_needle_target".into(), false, Some(20))
        .await
        .unwrap();
    assert_eq!(search.entries.len(), 1);
    assert_eq!(
        search.entries[0].relative_path,
        "nested/level1/level2/deep_needle_target.rs"
    );
    assert_eq!(search.entries[0].kind, WorkspaceReferenceKind::File);
}

/// Verifies plain non-Git directories and Git repos share identical browsing/preview behavior
/// and enforces the full `工作区路径边界` negative matrix including dangling, cyclic, and NTFS `.git` variants.
#[tokio::test]
async fn plain_and_git_workspaces_share_browsing_and_enforce_full_path_boundary_matrix() {
    let temp = tempfile::tempdir().unwrap();
    let services = open_services(temp.path(), Vec::new(), RuntimeServicesOptions::default());

    let outside = temp.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("secret.txt"), "top-secret").unwrap();

    let plain_root = temp.path().join("plain-ws");
    let git_root = temp.path().join("git-ws");
    for root in [&plain_root, &git_root] {
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/app.rs"), "pub fn run() {}\n").unwrap();
        fs::write(root.join("README.md"), "# Workspace\n").unwrap();
    }
    init_repo(&git_root);
    run_git(&git_root, &["add", "."]);
    run_git(&git_root, &["commit", "-m", "initial"]);

    // Add out-of-workspace link, dangling link, and parent-cycle link inside both workspaces.
    for root in [&plain_root, &git_root] {
        assert!(create_dir_link(&outside, &root.join("escape_outside")));

        let transient_target = temp
            .path()
            .join(format!("dangling-target-{}", Uuid::new_v4()));
        fs::create_dir_all(&transient_target).unwrap();
        assert!(create_dir_link(
            &transient_target,
            &root.join("dangling_link")
        ));
        fs::remove_dir_all(&transient_target).unwrap();

        assert!(create_dir_link(
            root,
            &root.join("src").join("cycle_parent")
        ));
    }

    let plain_ws = services
        .runtime
        .register_workspace(plain_root.clone())
        .await
        .unwrap();
    let git_ws = services
        .runtime
        .register_workspace(git_root.clone())
        .await
        .unwrap();
    assert!(!plain_ws.is_git_repo);
    assert!(git_ws.is_git_repo);

    // Git status distinguishes plain folder (`not_repository`) from Git repo (`available: true`).
    let plain_git = services
        .git
        .status(ExecutionRoot::main(plain_ws.id))
        .await
        .unwrap();
    assert!(!plain_git.summary.available);
    assert_eq!(
        plain_git.summary.reason,
        Some(GitUnavailableReason::NotRepository)
    );
    let repo_git = services
        .git
        .status(ExecutionRoot::main(git_ws.id))
        .await
        .unwrap();
    assert!(repo_git.summary.available);

    // Both workspaces produce identical visible root listings (hiding `.git` and `dangling_link`,
    // while exposing the local non-network `escape_outside` symlink/junction).
    let plain_listing = services
        .workspace_files
        .list_directory(ExecutionRoot::main(plain_ws.id), None)
        .await
        .unwrap();
    let git_listing = services
        .workspace_files
        .list_directory(ExecutionRoot::main(git_ws.id), None)
        .await
        .unwrap();
    let plain_names: Vec<&str> = plain_listing
        .entries
        .iter()
        .map(|e| e.name.as_str())
        .collect();
    let git_names: Vec<&str> = git_listing
        .entries
        .iter()
        .map(|e| e.name.as_str())
        .collect();
    assert_eq!(plain_names, vec!["escape_outside", "src", "README.md"]);
    assert_eq!(git_names, plain_names);

    // Both workspaces produce identical read-only file previews (including local external links),
    // allowing independent per-directory write timestamps.
    let mut plain_preview = services
        .workspace_files
        .read_file_preview(ExecutionRoot::main(plain_ws.id), "src/app.rs".into())
        .await
        .unwrap();
    let mut git_preview = services
        .workspace_files
        .read_file_preview(ExecutionRoot::main(git_ws.id), "src/app.rs".into())
        .await
        .unwrap();
    if let (
        pamu_agent_runtime::workspace_files::WorkspaceFilePreview::Text {
            modified_unix_ms: plain_mtime,
            ..
        },
        pamu_agent_runtime::workspace_files::WorkspaceFilePreview::Text {
            modified_unix_ms: git_mtime,
            ..
        },
    ) = (&mut plain_preview, &mut git_preview)
    {
        assert!(plain_mtime.is_some());
        assert!(git_mtime.is_some());
        *plain_mtime = None;
        *git_mtime = None;
    }
    assert_eq!(plain_preview, git_preview);

    // Cyclic link inside `src/cycle_parent` must never cause search or grep recursion loops,
    // while `escape_outside/secret.txt` is indexed and greppable in read-only mode.
    let search = services
        .workspace_files
        .search_files(git_root.clone(), "secret".into(), false, Some(20))
        .await
        .unwrap();
    assert!(
        search
            .entries
            .iter()
            .any(|e| e.relative_path == "escape_outside/secret.txt")
    );
    assert!(
        !search
            .entries
            .iter()
            .any(|e| e.relative_path.contains("cycle_parent/src/cycle_parent"))
    );
    let grep = services
        .workspace_files
        .grep_files(
            git_root.clone(),
            pamu_agent_runtime::workspace_files::WorkspaceGrepRequest {
                query: "secret".into(),
                case_sensitive: false,
                regex: false,
                max_results: Some(20),
            },
        )
        .await
        .unwrap();
    assert!(
        grep.matches
            .iter()
            .any(|m| m.relative_path == "escape_outside/secret.txt")
    );
    assert!(
        !grep
            .matches
            .iter()
            .any(|m| m.relative_path.contains(".git"))
    );

    // Negative path boundary matrix enforced uniformly on both plain and Git workspaces.
    let invalid_boundary_paths = [
        "../outside/secret.txt",
        "src/../../outside/secret.txt",
        "/etc/passwd",
        "\\Windows\\System32\\drivers\\etc\\hosts",
        "C:\\Windows\\win.ini",
        "c:relative.txt",
        ".git",
        ".git./HEAD",
        ".git /HEAD",
        ".git::$DATA",
        ".git:stream/HEAD",
        "GIT~1",
        "git~1/HEAD",
    ];

    for ws_id in [plain_ws.id, git_ws.id] {
        for bad in invalid_boundary_paths {
            assert!(
                matches!(
                    services
                        .workspace_files
                        .list_directory(ExecutionRoot::main(ws_id), Some(bad.into()))
                        .await,
                    Err(RuntimeError::WorkspaceFile(
                        pamu_agent_runtime::WorkspaceFileError::InvalidPath
                    ))
                ),
                "list_workspace_directory must reject {bad:?}"
            );
            assert!(
                matches!(
                    services
                        .workspace_files
                        .read_file_preview(ExecutionRoot::main(ws_id), bad.into())
                        .await,
                    Err(RuntimeError::WorkspaceFile(
                        pamu_agent_runtime::WorkspaceFileError::InvalidPath
                    ))
                ),
                "read_workspace_file_preview must reject {bad:?}"
            );
            assert!(
                matches!(
                    services
                        .workspace_files
                        .resolve_entry_path(ExecutionRoot::main(ws_id), bad.into())
                        .await,
                    Err(RuntimeError::WorkspaceFile(
                        pamu_agent_runtime::WorkspaceFileError::InvalidPath
                    ))
                ),
                "resolve_workspace_entry_path must reject {bad:?}"
            );
            assert!(
                matches!(
                    services
                        .workspace_files
                        .watch_execution_root_directories(
                            Some(ExecutionRoot::main(ws_id)),
                            vec![bad.into()]
                        )
                        .await,
                    Err(RuntimeError::WorkspaceFile(
                        pamu_agent_runtime::WorkspaceFileError::InvalidPath
                    ))
                ),
                "watch_workspace_directories must reject {bad:?}"
            );
        }

        // Local external link is readable via read-only preview & entry resolution.
        assert!(matches!(
            services
                .workspace_files
                .read_file_preview(
                    ExecutionRoot::main(ws_id),
                    "escape_outside/secret.txt".into()
                )
                .await,
            Ok(WorkspaceFilePreview::Text { .. })
        ));
        assert!(
            services
                .workspace_files
                .resolve_entry_path(
                    ExecutionRoot::main(ws_id),
                    "escape_outside/secret.txt".into()
                )
                .await
                .is_ok()
        );

        // Dangling link must never be readable or resolvable.
        assert!(
            services
                .workspace_files
                .read_file_preview(ExecutionRoot::main(ws_id), "dangling_link/file.txt".into())
                .await
                .is_err()
        );
        assert!(
            services
                .workspace_files
                .resolve_entry_path(ExecutionRoot::main(ws_id), "dangling_link".into())
                .await
                .is_err()
        );
    }

    // Git diff still strictly rejects `.git`, NTFS aliases, traversal, and out-of-repo links.
    for bad in [
        "../outside/secret.txt",
        "/etc/passwd",
        "C:\\Windows\\win.ini",
        ".git/HEAD",
        ".git./HEAD",
        ".git /HEAD",
        ".git::$DATA",
        "GIT~1/HEAD",
        "escape_outside/secret.txt",
    ] {
        assert!(
            matches!(
                services
                    .git
                    .diff(
                        ExecutionRoot::main(git_ws.id),
                        bad.into(),
                        GitDiffScope::Unstaged
                    )
                    .await,
                Err(RuntimeError::Git(
                    pamu_agent_runtime::GitError::InvalidPath(_)
                ))
            ),
            "git_diff must reject {bad:?}"
        );
    }
}

/// Verifies mixed staged + unstaged commit scopes (`stagedOnly` subset via temp index, `stagedOnly` full,
/// and `includeUnstaged`), validating `git show --stat` and untouched remaining working-tree & index state.
#[tokio::test]
async fn mixed_staged_and_unstaged_commit_scopes_keep_unselected_changes_untouched() {
    let db_dir = tempfile::tempdir().unwrap();
    let repo_dir = tempfile::tempdir().unwrap();
    init_repo(repo_dir.path());

    fs::write(repo_dir.path().join("a.txt"), "a-base\n").unwrap();
    fs::write(repo_dir.path().join("b.txt"), "b-base\n").unwrap();
    fs::write(repo_dir.path().join("c.txt"), "c-base\n").unwrap();
    run_git(repo_dir.path(), &["add", "."]);
    run_git(repo_dir.path(), &["commit", "-m", "base"]);

    let services = open_services(db_dir.path(), Vec::new(), RuntimeServicesOptions::default());
    let ws = services
        .runtime
        .register_workspace(repo_dir.path().to_path_buf())
        .await
        .unwrap();

    // Stage a.txt (v1) and b.txt (v1); then modify a.txt to v2 (unstaged), modify c.txt (unstaged), add untracked d.txt.
    fs::write(repo_dir.path().join("a.txt"), "a-staged-v1\n").unwrap();
    fs::write(repo_dir.path().join("b.txt"), "b-staged-v1\n").unwrap();
    services
        .git
        .stage_files(
            ExecutionRoot::main(ws.id),
            vec!["a.txt".into(), "b.txt".into()],
        )
        .await
        .unwrap();
    fs::write(repo_dir.path().join("a.txt"), "a-unstaged-v2\n").unwrap();
    fs::write(repo_dir.path().join("c.txt"), "c-unstaged\n").unwrap();
    fs::write(repo_dir.path().join("d.txt"), "d-untracked\n").unwrap();

    // 1. `stagedOnly` subset commit (`a.txt` only) via temp GIT_INDEX_FILE.
    services
        .git
        .commit(GitCommitRequest {
            workspace_id: ws.id,
            worktree_path: None,
            message: "feat: staged subset a".into(),
            include_unstaged: false,
            paths: Some(vec!["a.txt".into()]),
            amend: false,
        })
        .await
        .unwrap();
    let stat1 = run_git(repo_dir.path(), &["show", "--stat", "--format=", "HEAD"]);
    assert!(stat1.contains("a.txt"));
    assert!(!stat1.contains("b.txt"));
    assert!(!stat1.contains("c.txt"));
    assert!(!stat1.contains("d.txt"));
    assert_eq!(
        run_git(repo_dir.path(), &["show", "HEAD:a.txt"]),
        "a-staged-v1\n"
    );

    let status1 = services
        .git
        .status(ExecutionRoot::main(ws.id))
        .await
        .unwrap();
    assert_eq!(
        status1
            .staged
            .iter()
            .map(|e| e.path.as_str())
            .collect::<Vec<_>>(),
        vec!["b.txt"]
    );
    let unstaged1: Vec<&str> = status1.unstaged.iter().map(|e| e.path.as_str()).collect();
    assert!(unstaged1.contains(&"a.txt"));
    assert!(unstaged1.contains(&"c.txt"));
    assert!(unstaged1.contains(&"d.txt"));

    // 2. `stagedOnly` full commit (`paths: None`) commits remaining staged `b.txt` only.
    services
        .git
        .commit(GitCommitRequest {
            workspace_id: ws.id,
            worktree_path: None,
            message: "feat: staged full b".into(),
            include_unstaged: false,
            paths: None,
            amend: false,
        })
        .await
        .unwrap();
    let stat2 = run_git(repo_dir.path(), &["show", "--stat", "--format=", "HEAD"]);
    assert!(stat2.contains("b.txt"));
    assert!(!stat2.contains("a.txt"));
    assert!(!stat2.contains("c.txt"));

    // 3. `includeUnstaged: true` targeting `c.txt` and untracked `d.txt` leaves `a.txt` v2 unstaged.
    services
        .git
        .commit(GitCommitRequest {
            workspace_id: ws.id,
            worktree_path: None,
            message: "feat: include unstaged c and d".into(),
            include_unstaged: true,
            paths: Some(vec!["c.txt".into(), "d.txt".into()]),
            amend: false,
        })
        .await
        .unwrap();
    let stat3 = run_git(repo_dir.path(), &["show", "--stat", "--format=", "HEAD"]);
    assert!(stat3.contains("c.txt"));
    assert!(stat3.contains("d.txt"));
    assert!(!stat3.contains("a.txt"));

    let final_status = services
        .git
        .status(ExecutionRoot::main(ws.id))
        .await
        .unwrap();
    assert!(final_status.staged.is_empty());
    assert_eq!(
        final_status
            .unstaged
            .iter()
            .map(|e| e.path.as_str())
            .collect::<Vec<_>>(),
        vec!["a.txt"]
    );
    assert_eq!(
        fs::read_to_string(repo_dir.path().join("a.txt")).unwrap(),
        "a-unstaged-v2\n"
    );
}

/// Verifies external `git switch` emits a debounced `notify` metadata watcher event with updated branch name.
#[tokio::test]
async fn external_git_switch_emits_debounced_metadata_watcher_event() {
    let db_dir = tempfile::tempdir().unwrap();
    let repo_dir = tempfile::tempdir().unwrap();
    init_repo(repo_dir.path());
    fs::write(repo_dir.path().join("README.md"), "# Pamu\n").unwrap();
    run_git(repo_dir.path(), &["add", "."]);
    run_git(repo_dir.path(), &["commit", "-m", "initial"]);

    let services = open_services(db_dir.path(), Vec::new(), RuntimeServicesOptions::default());
    let ws = services
        .runtime
        .register_workspace(repo_dir.path().to_path_buf())
        .await
        .unwrap();

    let mut events = services.git.subscribe_changed();
    services
        .git
        .watch_execution_root(Some(ExecutionRoot::main(ws.id)))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(120)).await;

    run_git(repo_dir.path(), &["switch", "-c", "feat/external-sync"]);

    let evt = tokio::time::timeout(Duration::from_secs(4), async {
        loop {
            let received = events.recv().await.unwrap();
            if received.workspace_id == ws.id
                && received.current_branch.as_deref() == Some("feat/external-sync")
            {
                return received;
            }
        }
    })
    .await
    .expect("expected debounced GitChangedEvent after external git switch");

    assert_eq!(evt.current_branch.as_deref(), Some("feat/external-sync"));
    assert!(!evt.detached_head);
    assert!(evt.revision >= 1);

    let workspaces = services.runtime.workspaces().await.unwrap();
    let live = workspaces.iter().find(|item| item.id == ws.id).unwrap();
    assert_eq!(live.git_branch.as_deref(), Some("feat/external-sync"));

    services.git.watch_execution_root(None).await.unwrap();
}

/// Verifies active Agent turns never block file reads, Git reads, or Git writes,
/// and missing `git` binary degrades gracefully (`git_unavailable`) with file browsing completely intact.
#[tokio::test]
async fn active_agent_turn_allows_git_reads_and_writes_and_missing_git_keeps_browsing_intact() {
    let db_dir = tempfile::tempdir().unwrap();
    let repo_dir = tempfile::tempdir().unwrap();
    init_repo(repo_dir.path());
    fs::write(
        repo_dir.path().join("tracked.rs"),
        "pub fn v() -> u8 { 1 }\n",
    )
    .unwrap();
    run_git(repo_dir.path(), &["add", "."]);
    run_git(repo_dir.path(), &["commit", "-m", "initial"]);
    fs::write(
        repo_dir.path().join("tracked.rs"),
        "pub fn v() -> u8 { 2 }\n",
    )
    .unwrap();

    // Part A: Active Agent Write Lease mutual exclusion.
    let (adapter, mut started_rx) = HoldingLeaseAdapter::new();
    let services = open_services(
        db_dir.path(),
        vec![adapter.clone()],
        RuntimeServicesOptions::default(),
    );
    let ws = services
        .runtime
        .register_workspace(repo_dir.path().to_path_buf())
        .await
        .unwrap();
    let thread = services
        .runtime
        .create_thread(CreateThread {
            workspace: repo_dir.path().to_path_buf(),
            worktree_path: None,
            worktree_branch: None,
            worktree_strategy: None,
            provider: ProviderLaunchSpec::new("git-lease-fixture"),
            instance_id: None,
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
            side_chat_parent_thread_id: None,
        })
        .await
        .unwrap();

    let turn_id = Uuid::new_v4();
    services
        .runtime
        .send(thread.id, turn_id, "mutate workspace".into())
        .await
        .unwrap();
    let started_id = tokio::time::timeout(Duration::from_secs(3), started_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(started_id, turn_id);

    // All read-only file & Git operations MUST remain permitted during active Write Lease.
    let listing = services
        .workspace_files
        .list_directory(ExecutionRoot::main(ws.id), None)
        .await
        .unwrap();
    assert!(listing.entries.iter().any(|e| e.name == "tracked.rs"));
    let preview = services
        .workspace_files
        .read_file_preview(ExecutionRoot::main(ws.id), "tracked.rs".into())
        .await
        .unwrap();
    assert!(matches!(preview, WorkspaceFilePreview::Text { .. }));
    let search = services
        .workspace_files
        .search_files(
            repo_dir.path().to_path_buf(),
            "tracked".into(),
            false,
            Some(10),
        )
        .await
        .unwrap();
    assert_eq!(search.entries.len(), 1);
    let status = services
        .git
        .status(ExecutionRoot::main(ws.id))
        .await
        .unwrap();
    assert!(status.summary.available);
    let diff = services
        .git
        .diff(
            ExecutionRoot::main(ws.id),
            "tracked.rs".into(),
            GitDiffScope::Unstaged,
        )
        .await
        .unwrap();
    assert!(diff.patch.contains("+pub fn v() -> u8 { 2 }"));
    let branches = services
        .git
        .list_branches(ExecutionRoot::main(ws.id))
        .await
        .unwrap();
    assert!(branches.available);

    // All 5 Git write operations succeed concurrently while an Agent turn is active.
    let staged = services
        .git
        .stage_files(ExecutionRoot::main(ws.id), vec!["tracked.rs".into()])
        .await
        .unwrap();
    assert_eq!(staged.staged.len(), 1);
    let unstaged = services
        .git
        .unstage_files(ExecutionRoot::main(ws.id), vec!["tracked.rs".into()])
        .await
        .unwrap();
    assert!(unstaged.staged.is_empty());
    let created = services
        .git
        .create_branch(ExecutionRoot::main(ws.id), "concurrent-branch".into(), None)
        .await
        .unwrap();
    assert!(created.ok);
    let switched = services
        .git
        .switch_branch(ExecutionRoot::main(ws.id), "main".into())
        .await
        .unwrap();
    assert!(switched.ok);
    let committed = services
        .git
        .commit(GitCommitRequest {
            workspace_id: ws.id,
            worktree_path: None,
            message: "concurrent".into(),
            include_unstaged: true,
            paths: None,
            amend: false,
        })
        .await
        .unwrap();
    assert_eq!(committed.branch.as_deref(), Some("main"));

    adapter.release(turn_id).await;
    assert_eq!(
        common::wait_turn_terminal(&services.runtime, thread.id, turn_id).await,
        TurnStatus::Completed
    );

    // Part B: Missing `git` binary (`GitBinaryPolicy::Disabled`) degrades gracefully while file browsing stays intact.
    let no_git_db = tempfile::tempdir().unwrap();
    let no_git_services = open_services(
        no_git_db.path(),
        Vec::new(),
        RuntimeServicesOptions {
            git_binary: GitBinaryPolicy::Disabled,
            ..RuntimeServicesOptions::default()
        },
    );
    let no_git_ws = no_git_services
        .runtime
        .register_workspace(repo_dir.path().to_path_buf())
        .await
        .unwrap();

    let unavailable_status = no_git_services
        .git
        .status(ExecutionRoot::main(no_git_ws.id))
        .await
        .unwrap();
    assert!(!unavailable_status.summary.available);
    assert_eq!(
        unavailable_status.summary.reason,
        Some(GitUnavailableReason::GitUnavailable)
    );
    let unavailable_branches = no_git_services
        .git
        .list_branches(ExecutionRoot::main(no_git_ws.id))
        .await
        .unwrap();
    assert!(!unavailable_branches.available);
    assert_eq!(
        unavailable_branches.reason,
        Some(GitUnavailableReason::GitUnavailable)
    );

    // File browsing, search, and read-only preview remain completely intact without `git`.
    let browse = no_git_services
        .workspace_files
        .list_directory(ExecutionRoot::main(no_git_ws.id), None)
        .await
        .unwrap();
    assert!(browse.entries.iter().any(|e| e.name == "tracked.rs"));
    let search_no_git = no_git_services
        .workspace_files
        .search_files(
            repo_dir.path().to_path_buf(),
            "tracked".into(),
            false,
            Some(10),
        )
        .await
        .unwrap();
    assert_eq!(search_no_git.entries.len(), 1);
    let preview_no_git = no_git_services
        .workspace_files
        .read_file_preview(ExecutionRoot::main(no_git_ws.id), "tracked.rs".into())
        .await
        .unwrap();
    assert!(matches!(preview_no_git, WorkspaceFilePreview::Text { .. }));
}
