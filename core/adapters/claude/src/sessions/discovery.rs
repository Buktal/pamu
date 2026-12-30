//! Claude Code native session discovery and read-only history orchestration combining bounded
//! local pre-reads with bundled SDK bridge RPC enrichment.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    time::Duration,
};

use pamu_adapter_support::sessions::{self, DEFAULT_SCAN_MAX_TOTAL, DEFAULT_SCAN_PAGE_SIZE};
use pamu_provider_api::{
    NativeSessionHistory, NativeSessionListPage, NativeSessionListRequest, NativeSessionOpError,
    NativeSessionSummary, ResolvedProviderLaunch,
};

use super::{bridge_rpc, local_scan};

/// Maximum wall-clock budget for fallback local Claude JSONL session history parsing.
const CLAUDE_HISTORY_READ_TIMEOUT: Duration = Duration::from_secs(15);

/// Lists discoverable Claude Code native sessions combining fast bounded local pre-reading
/// (16 lines / 64 KiB, excluding `subagents`/`worktrees`/`isSidechain`) with SDK `listSessions`.
pub(crate) async fn run_list_native_sessions(
    bridge: &Path,
    request: NativeSessionListRequest,
    launch: ResolvedProviderLaunch,
) -> Result<NativeSessionListPage, NativeSessionOpError> {
    let config_dir = local_scan::resolve_claude_config_dir(&launch);
    let locks_fut = async {
        if let Some(dir) = config_dir.clone() {
            tokio::task::spawn_blocking(move || local_scan::scan_active_external_locks(&dir))
                .await
                .unwrap_or_default()
        } else {
            HashMap::new()
        }
    };
    let local_fut = async {
        if let Some(dir) = config_dir.as_deref() {
            local_scan::scan_local_claude_sessions(dir, request.workspace.as_deref()).await
        } else {
            (Vec::new(), HashSet::new(), false)
        }
    };
    let bridge_fut =
        bridge_rpc::query_bridge_list_sessions(bridge, request.workspace.as_deref(), &launch);

    let (locks, (local_summaries, excluded_ids, local_truncated), sdk_result) =
        tokio::join!(locks_fut, local_fut, bridge_fut);

    let mut by_id: HashMap<String, NativeSessionSummary> = local_summaries
        .into_iter()
        .map(|mut summary| {
            if let Some((pid, _)) = locks.get(&summary.native_session_id) {
                summary.external_lock_pid = Some(*pid);
            }
            (summary.native_session_id.clone(), summary)
        })
        .collect();

    // Enrich with SDK `listSessions` when Claude CLI + Node 24+ bridge are available.
    if let Ok(sdk_entries) = sdk_result {
        merge_sdk_session_entries(
            &mut by_id,
            sdk_entries,
            &excluded_ids,
            request.workspace.as_deref(),
            &locks,
        )
        .await;
    }

    let limit = if request.limit == 0 {
        DEFAULT_SCAN_PAGE_SIZE
    } else {
        request.limit
    };
    let mut page = sessions::paginate_summaries(
        by_id.into_values().collect(),
        limit,
        request.cursor.as_deref(),
        DEFAULT_SCAN_MAX_TOTAL,
    );
    if local_truncated {
        page.truncated = true;
    }
    Ok(page)
}

/// Merges SDK `listSessions` summaries into the local pre-read map while honoring exclusion and lock maps.
async fn merge_sdk_session_entries(
    by_id: &mut HashMap<String, NativeSessionSummary>,
    sdk_entries: Vec<NativeSessionSummary>,
    excluded_ids: &HashSet<String>,
    workspace_filter: Option<&Path>,
    locks: &HashMap<String, (u32, Option<String>)>,
) {
    let eligible: Vec<NativeSessionSummary> = sdk_entries
        .into_iter()
        .filter(|summary| !excluded_ids.contains(&summary.native_session_id))
        .collect();
    let filtered = sessions::filter_by_workspace(eligible, workspace_filter, |summary| {
        summary.workspace_path.as_deref()
    })
    .await;
    for mut summary in filtered {
        if let Some((pid, _)) = locks.get(&summary.native_session_id) {
            summary.external_lock_pid = Some(*pid);
        }
        by_id
            .entry(summary.native_session_id.clone())
            .and_modify(|existing| {
                if summary.title.is_some() {
                    existing.title = summary.title.clone();
                }
                if summary.preview.is_some() && existing.preview.is_none() {
                    existing.preview = summary.preview.clone();
                }
                if summary.workspace_path.is_some() && existing.workspace_path.is_none() {
                    existing.workspace_path = summary.workspace_path.clone();
                }
                if summary.updated_at > existing.updated_at {
                    existing.updated_at = summary.updated_at;
                }
                if existing.external_lock_pid.is_none() {
                    existing.external_lock_pid = summary.external_lock_pid;
                }
            })
            .or_insert(summary);
    }
}

/// Reads bounded read-only conversation history for one Claude native session via SDK
/// `getSessionMessages`, falling back to direct local project JSONL parsing if unavailable.
pub(crate) async fn run_read_native_session_history(
    bridge: &Path,
    native_session_id: String,
    workspace: Option<PathBuf>,
    launch: ResolvedProviderLaunch,
) -> Result<NativeSessionHistory, NativeSessionOpError> {
    let trimmed = native_session_id.trim().to_string();
    if trimmed.is_empty() {
        return Err(NativeSessionOpError::NotFound(
            "Missing a valid Claude native session ID".into(),
        ));
    }

    let trimmed_for_scan = trimmed.clone();
    let launch_for_scan = launch.clone();
    let local_fut = async move {
        tokio::task::spawn_blocking(move || {
            let file = local_scan::resolve_local_session_file(&trimmed_for_scan, &launch_for_scan);
            let perm = file
                .as_deref()
                .and_then(local_scan::detect_local_permission_mode);
            (file, perm)
        })
        .await
        .unwrap_or((None, None))
    };
    let bridge_fut =
        bridge_rpc::query_bridge_read_history(bridge, &trimmed, workspace.as_deref(), &launch);

    let ((local_file, local_permission), bridge_result) = tokio::join!(local_fut, bridge_fut);

    if let Ok(mut history) = bridge_result
        && (!history.turns.is_empty() || local_file.is_none())
    {
        if history.source_permission_mode.is_none() {
            history.source_permission_mode = local_permission;
        }
        return Ok(history);
    }

    let Some(path) = local_file else {
        return Err(NativeSessionOpError::NotFound(format!(
            "Claude native session not found: {trimmed}"
        )));
    };
    let trimmed_for_parse = trimmed.clone();
    let deadline = std::time::Instant::now() + CLAUDE_HISTORY_READ_TIMEOUT;
    match tokio::time::timeout(
        CLAUDE_HISTORY_READ_TIMEOUT,
        tokio::task::spawn_blocking(move || {
            local_scan::parse_local_claude_jsonl_history_with_deadline(
                &path,
                &trimmed_for_parse,
                Some(deadline),
            )
        }),
    )
    .await
    {
        Ok(Ok(res)) => res,
        Ok(Err(err)) => Err(NativeSessionOpError::Io(format!(
            "Claude local history scan task failed: {err}"
        ))),
        Err(_) => Err(NativeSessionOpError::Timeout(
            "Timed out reading local Claude native session history".into(),
        )),
    }
}
