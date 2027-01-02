//! Paginated archive listing, workspace/orphan count aggregation, and batch ID resolution
//! with cross-platform Windows case/separator normalization and orphan-to-workspace matching.

use rusqlite::{OptionalExtension, ToSql, params_from_iter};
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{
        ArchivedThreadSort, ArchivedThreadsPage, ArchivedThreadsQuery, ArchivedWorkspaceCount,
        DEFAULT_ARCHIVED_THREADS_PAGE_SIZE, MAX_ARCHIVED_BATCH_IDS, MAX_ARCHIVED_THREADS_PAGE_SIZE,
        Thread,
    },
    storage::Store,
};

use super::records::{ARCHIVED_THREAD_SELECT, read_archived_thread};

/// Normalizes an execution root path into a separator- and Windows-case-insensitive key
/// matching `normalizeExecutionRootPathKey` in `apps/desktop/ui/lib/executionRoot.ts`.
fn normalize_archive_root_key(raw: &str) -> String {
    let trimmed = raw.trim();
    let without_verbatim = pamu_platform::paths::strip_windows_extended_prefix_for_compare(trimmed);
    let unified = without_verbatim.replace('\\', "/");
    if unified.is_empty() {
        return String::new();
    }
    if unified.bytes().all(|b| b == b'/') {
        return "/".to_string();
    }
    let bytes = unified.as_bytes();
    let is_windows_drive = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    if is_windows_drive && (bytes.len() == 2 || unified[2..].bytes().all(|b| b == b'/')) {
        return format!("{}:/", (bytes[0] as char).to_ascii_lowercase());
    }
    let stripped = unified.trim_end_matches('/');
    if is_windows_drive || stripped.starts_with("//") {
        stripped.to_lowercase()
    } else {
        stripped.to_string()
    }
}

/// Escapes SQL `LIKE` wildcards (`%`, `_`) and the escape character (`\`) for literal substring matching.
fn escape_sql_like_pattern(needle: &str) -> String {
    let mut escaped = String::with_capacity(needle.len() + 2);
    escaped.push('%');
    for ch in needle.chars() {
        match ch {
            '\\' | '%' | '_' => {
                escaped.push('\\');
                escaped.push(ch);
            }
            _ => escaped.push(ch),
        }
    }
    escaped.push('%');
    escaped
}

/// Normalizes an optional archive search keyword into an escaped lowercase SQL `LIKE` pattern.
fn archive_keyword_like_pattern(query: &ArchivedThreadsQuery) -> Option<String> {
    query
        .query
        .as_deref()
        .map(str::trim)
        .filter(|q| !q.is_empty())
        .map(|q| escape_sql_like_pattern(&q.to_lowercase()))
}

/// Workspace scope applied to archived thread SQL filter clauses.
enum ArchivedWorkspaceScope {
    All,
    Workspace {
        id: Uuid,
        orphan_roots: Vec<String>,
        workspace_name: Option<String>,
    },
    UnassignedRoots(Vec<String>),
}

/// Shared SQL filter clauses and owned bind values for archived thread list, count, and ID queries.
struct ArchivedFilterSql {
    join_clause: &'static str,
    where_clause: String,
    scope: ArchivedWorkspaceScope,
    like_pattern: Option<String>,
}

impl ArchivedFilterSql {
    /// Collects the ordered `ToSql` references matching the positional `?1..?N` placeholders.
    fn bound_params(&self) -> Vec<&dyn ToSql> {
        let mut out: Vec<&dyn ToSql> = Vec::new();
        match &self.scope {
            ArchivedWorkspaceScope::All => {}
            ArchivedWorkspaceScope::Workspace {
                id, orphan_roots, ..
            } => {
                out.push(id);
                for root in orphan_roots {
                    out.push(root);
                }
            }
            ArchivedWorkspaceScope::UnassignedRoots(roots) => {
                for root in roots {
                    out.push(root);
                }
            }
        }
        if let Some(pat) = &self.like_pattern {
            out.push(pat);
            if let ArchivedWorkspaceScope::Workspace {
                workspace_name: Some(name),
                ..
            } = &self.scope
            {
                out.push(name);
            }
        }
        out
    }
}

/// Formats `count` consecutive positional SQL placeholders (`?k, ?k+1, ...`) advancing `next_idx`.
fn format_in_placeholders(next_idx: &mut usize, count: usize) -> String {
    let mut placeholders = Vec::with_capacity(count);
    for _ in 0..count {
        placeholders.push(format!("?{}", *next_idx));
        *next_idx += 1;
    }
    placeholders.join(", ")
}

/// Builds the SQL `JOIN` and `WHERE` clauses shared by archive listing, counting, and ID queries.
fn build_archive_filter_sql(
    scope: ArchivedWorkspaceScope,
    like_pattern: Option<String>,
) -> ArchivedFilterSql {
    let has_keyword = like_pattern.is_some();
    let join_clause = if has_keyword {
        "LEFT JOIN workspaces w ON w.id = t.workspace_id"
    } else {
        ""
    };
    let mut where_clause =
        String::from("WHERE t.archived_at IS NOT NULL AND t.side_chat_parent_thread_id IS NULL");
    let mut next_idx = 1usize;

    match &scope {
        ArchivedWorkspaceScope::All => {}
        ArchivedWorkspaceScope::Workspace { orphan_roots, .. } => {
            let ws_idx = next_idx;
            next_idx += 1;
            if orphan_roots.is_empty() {
                where_clause.push_str(&format!(" AND t.workspace_id = ?{ws_idx}"));
            } else {
                let in_list = format_in_placeholders(&mut next_idx, orphan_roots.len());
                where_clause.push_str(&format!(
                    " AND (t.workspace_id = ?{ws_idx} \
                     OR (t.workspace_id IS NULL AND t.execution_root_path IN ({in_list})))"
                ));
            }
        }
        ArchivedWorkspaceScope::UnassignedRoots(roots) => {
            let in_list = format_in_placeholders(&mut next_idx, roots.len());
            where_clause.push_str(&format!(
                " AND t.workspace_id IS NULL AND t.execution_root_path IN ({in_list})"
            ));
        }
    }

    if has_keyword {
        let pat_idx = next_idx;
        next_idx += 1;
        let ws_name_expr = if matches!(
            &scope,
            ArchivedWorkspaceScope::Workspace {
                workspace_name: Some(_),
                ..
            }
        ) {
            let name_idx = next_idx;
            format!("COALESCE(w.name, ?{name_idx}, '')")
        } else {
            "COALESCE(w.name, '')".to_string()
        };
        where_clause.push_str(&format!(
            " AND (LOWER(COALESCE(t.title, '')) LIKE ?{pat_idx} ESCAPE '\\' \
             OR LOWER(t.provider_id) LIKE ?{pat_idx} ESCAPE '\\' \
             OR LOWER(t.execution_root_path) LIKE ?{pat_idx} ESCAPE '\\' \
             OR LOWER({ws_name_expr}) LIKE ?{pat_idx} ESCAPE '\\')"
        ));
    }

    ArchivedFilterSql {
        join_clause,
        where_clause,
        scope,
        like_pattern,
    }
}

/// Returns the deterministic `ORDER BY` clause aligned with `idx_threads_archived_updated` / `idx_threads_archived_created`.
fn archive_order_by_clause(sort: ArchivedThreadSort) -> &'static str {
    match sort {
        ArchivedThreadSort::UpdatedAt => {
            "ORDER BY t.updated_at DESC, t.archived_at DESC, t.id DESC"
        }
        ArchivedThreadSort::CreatedAt => {
            "ORDER BY t.created_at DESC, t.archived_at DESC, t.id DESC"
        }
    }
}

impl Store {
    /// Finds all distinct raw `execution_root_path` strings among archived orphan threads
    /// (`workspace_id IS NULL`) whose normalized key matches `target_key`.
    fn find_archived_orphan_roots_matching(
        &self,
        target_key: &str,
    ) -> Result<Vec<String>, RuntimeError> {
        if target_key.is_empty() {
            return Ok(Vec::new());
        }
        let mut stmt = self.connection.prepare_cached(
            "SELECT DISTINCT execution_root_path FROM threads
             WHERE archived_at IS NOT NULL
               AND side_chat_parent_thread_id IS NULL
               AND workspace_id IS NULL",
        )?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<String>, _>>()?;
        Ok(rows
            .into_iter()
            .filter(|path| normalize_archive_root_key(path) == target_key)
            .collect())
    }

    /// Resolves `query`'s workspace or normalized unassigned-root scope into a parameterized SQL filter.
    /// Returns `Ok(None)` when `unassigned_execution_root` matches zero archived orphan threads.
    fn resolve_archive_filter(
        &self,
        query: &ArchivedThreadsQuery,
    ) -> Result<Option<ArchivedFilterSql>, RuntimeError> {
        let like_pattern = archive_keyword_like_pattern(query);
        let scope = if let Some(ws_id) = query.workspace_id {
            let ws_meta: Option<(String, String)> = self
                .connection
                .query_row(
                    "SELECT path, name FROM workspaces WHERE id = ?1",
                    [ws_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?;
            let (orphan_roots, workspace_name) = match ws_meta {
                Some((ws_path, ws_name)) => {
                    let target_key = normalize_archive_root_key(&ws_path);
                    let roots = self.find_archived_orphan_roots_matching(&target_key)?;
                    (roots, Some(ws_name))
                }
                None => (Vec::new(), None),
            };
            ArchivedWorkspaceScope::Workspace {
                id: ws_id,
                orphan_roots,
                workspace_name,
            }
        } else if let Some(raw_root) = query
            .unassigned_execution_root
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let target_key = normalize_archive_root_key(raw_root);
            let roots = self.find_archived_orphan_roots_matching(&target_key)?;
            if roots.is_empty() {
                return Ok(None);
            }
            ArchivedWorkspaceScope::UnassignedRoots(roots)
        } else {
            ArchivedWorkspaceScope::All
        };
        Ok(Some(build_archive_filter_sql(scope, like_pattern)))
    }

    /// Lists a bounded page of archived threads filtered by optional workspace (including
    /// path-matched orphan threads) or normalized unassigned root and SQL keyword,
    /// returning page items alongside total and per-workspace counts.
    pub fn list_archived_threads(
        &self,
        query: &ArchivedThreadsQuery,
    ) -> Result<ArchivedThreadsPage, RuntimeError> {
        let Some(filter) = self.resolve_archive_filter(query)? else {
            return Ok(ArchivedThreadsPage {
                items: Vec::new(),
                total_count: 0,
                has_more: false,
                workspace_counts: Vec::new(),
            });
        };
        let workspace_counts = self.query_archived_workspace_counts(&filter)?;
        let total_count: u64 = workspace_counts.iter().map(|entry| entry.count).sum();
        let limit = query
            .limit
            .unwrap_or(DEFAULT_ARCHIVED_THREADS_PAGE_SIZE)
            .min(MAX_ARCHIVED_THREADS_PAGE_SIZE);
        let offset = query.offset.unwrap_or(0);
        if limit == 0 || total_count <= u64::from(offset) {
            return Ok(ArchivedThreadsPage {
                items: Vec::new(),
                total_count,
                has_more: total_count > u64::from(offset),
                workspace_counts,
            });
        }
        let order_by = archive_order_by_clause(query.sort);
        let items = self.query_archived_thread_page(
            &filter,
            order_by,
            i64::from(limit),
            i64::from(offset),
        )?;
        let has_more = u64::from(offset).saturating_add(items.len() as u64) < total_count;
        Ok(ArchivedThreadsPage {
            items,
            total_count,
            has_more,
            workspace_counts,
        })
    }

    /// Lists up to `MAX_ARCHIVED_BATCH_IDS` archived thread IDs matching `query` in deterministic
    /// sort order for batch/group actions, including Windows case/separator variants and
    /// path-matched orphan threads.
    pub fn list_archived_thread_ids(
        &self,
        query: &ArchivedThreadsQuery,
    ) -> Result<Vec<Uuid>, RuntimeError> {
        let Some(filter) = self.resolve_archive_filter(query)? else {
            return Ok(Vec::new());
        };
        let order_by = archive_order_by_clause(query.sort);
        let sql = format!(
            "SELECT t.id FROM threads t {} {} {order_by} LIMIT {MAX_ARCHIVED_BATCH_IDS}",
            filter.join_clause, filter.where_clause
        );
        let mut stmt = self.connection.prepare(&sql)?;
        let rows = stmt
            .query_map(params_from_iter(filter.bound_params()), |row| row.get(0))?
            .collect::<Result<Vec<Uuid>, _>>()?;
        Ok(rows)
    }

    /// Aggregates per-workspace (and per-unassigned execution root) archived thread counts.
    fn query_archived_workspace_counts(
        &self,
        filter: &ArchivedFilterSql,
    ) -> Result<Vec<ArchivedWorkspaceCount>, RuntimeError> {
        let sql = format!(
            "SELECT t.workspace_id, \
                    CASE WHEN t.workspace_id IS NULL THEN t.execution_root_path ELSE NULL END AS unassigned_root, \
                    COUNT(*) \
             FROM threads t {} {} \
             GROUP BY t.workspace_id, unassigned_root",
            filter.join_clause, filter.where_clause
        );
        let mut stmt = self.connection.prepare(&sql)?;
        let counts = stmt
            .query_map(params_from_iter(filter.bound_params()), |row| {
                let count: i64 = row.get(2)?;
                Ok(ArchivedWorkspaceCount {
                    workspace_id: row.get(0)?,
                    execution_root_path: row.get(1)?,
                    count: count.max(0) as u64,
                })
            })?
            .collect::<Result<_, _>>()?;
        Ok(counts)
    }

    /// Queries one bounded page of compact archived thread rows without decoding `instance_config_json`.
    fn query_archived_thread_page(
        &self,
        filter: &ArchivedFilterSql,
        order_by: &str,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<Thread>, RuntimeError> {
        let mut bind = filter.bound_params();
        let limit_idx = bind.len() + 1;
        let offset_idx = bind.len() + 2;
        bind.push(&limit);
        bind.push(&offset);
        let sql = format!(
            "{ARCHIVED_THREAD_SELECT} {} {} {order_by} LIMIT ?{limit_idx} OFFSET ?{offset_idx}",
            filter.join_clause, filter.where_clause
        );
        let mut stmt = self.connection.prepare(&sql)?;
        let mut rows: Vec<Thread> = stmt
            .query_map(params_from_iter(bind), read_archived_thread)?
            .collect::<Result<_, _>>()?;
        self.attach_tags_to_threads(&mut rows)?;
        Ok(rows)
    }
}
