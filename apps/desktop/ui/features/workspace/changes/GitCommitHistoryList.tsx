/**
 * Linear commit history list with expandable per-commit changed files
 * and quiet "Load more commits" pagination footer for the History tab.
 */

import type { GitCommitFileEntry, GitCommitSummary } from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  GitCommitHorizontal,
  RefreshCw,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import { AppSpinner } from "@/components/Spinner";
import {
  getGitChangeBadgeMeta,
  splitChangePath,
} from "@/features/workspace/git";
import { formatRelativeTime } from "@/lib/format";
import type { SelectedHistoryFile } from "./useGitHistory";

export interface GitCommitHistoryListProps {
  commits: readonly GitCommitSummary[];
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  loadMoreError?: string | null;
  expandedOid: string | null;
  filesByOid: Readonly<Record<string, GitCommitFileEntry[]>>;
  filesLoadingOid: string | null;
  filesErrorByOid: Readonly<Record<string, string>>;
  selectedFile: SelectedHistoryFile | null;
  onToggleCommit: (commit: GitCommitSummary) => void;
  onSelectFile: (commit: GitCommitSummary, file: GitCommitFileEntry) => void;
  onLoadMore: () => void;
  onRetry: () => void;
}

// Renders one changed file row nested under an expanded commit.
function CommitFileRow({
  commit,
  file,
  selected,
  onSelect,
}: {
  commit: GitCommitSummary;
  file: GitCommitFileEntry;
  selected: boolean;
  onSelect: (commit: GitCommitSummary, file: GitCommitFileEntry) => void;
}) {
  const { t } = useTranslation();
  const badge = getGitChangeBadgeMeta(file.kind);
  const { fileName, parentDir } = splitChangePath(file.path);

  return (
    <Pressable
      type="button"
      data-testid={`git-history-file-${commit.shortOid}-${file.path}`}
      aria-pressed={selected}
      onClick={() => onSelect(commit, file)}
      className={cn(
        "flex w-full items-center gap-2 rounded-md py-1.5 pr-2.5 pl-7 text-left text-xs transition-colors",
        selected
          ? "bg-selected text-foreground"
          : "text-foreground/90 hover:bg-hover",
      )}
    >
      <span
        className={cn(
          "w-3.5 shrink-0 text-center font-mono text-xs font-semibold",
          badge.colorClass,
        )}
      >
        {badge.letter}
      </span>
      <span
        title={file.path}
        className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden"
      >
        <span className="truncate font-mono text-xs text-foreground">
          {fileName}
        </span>
        {parentDir && (
          <span className="truncate font-mono text-xs text-muted-foreground">
            {parentDir}
          </span>
        )}
      </span>
      <span className="flex shrink-0 items-center gap-1 font-mono text-xs tabular-nums">
        {file.isBinary ? (
          <span className="text-muted-foreground">{t("git.binaryShort")}</span>
        ) : (
          <>
            {file.additions > 0 && (
              <span className="text-git-added">+{file.additions}</span>
            )}
            {file.deletions > 0 && (
              <span className="text-git-deleted">-{file.deletions}</span>
            )}
          </>
        )}
      </span>
    </Pressable>
  );
}

// Renders one linear commit row and its collapsible list of changed files.
function CommitHistoryRow({
  commit,
  expanded,
  files,
  filesLoading,
  filesError,
  selectedFile,
  onToggle,
  onSelectFile,
}: {
  commit: GitCommitSummary;
  expanded: boolean;
  files: readonly GitCommitFileEntry[] | undefined;
  filesLoading: boolean;
  filesError: string | undefined;
  selectedFile: SelectedHistoryFile | null;
  onToggle: (commit: GitCommitSummary) => void;
  onSelectFile: (commit: GitCommitSummary, file: GitCommitFileEntry) => void;
}) {
  const { t, i18n } = useTranslation();
  const relTime = formatRelativeTime(commit.authoredAt * 1000, i18n.language);

  return (
    <div
      data-testid={`git-history-commit-${commit.shortOid}`}
      className="border-b border-border-subtle/70 last:border-b-0"
    >
      <Pressable
        type="button"
        aria-expanded={expanded}
        onClick={() => onToggle(commit)}
        className={cn(
          "flex w-full items-start gap-2 px-2.5 py-2 text-left transition-colors hover:bg-hover",
          expanded && "bg-surface-recessed/50",
        )}
      >
        <span className="mt-0.5 shrink-0 text-muted-foreground">
          {expanded ? (
            <ChevronDown className="size-3.5" />
          ) : (
            <ChevronRight className="size-3.5" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline justify-between gap-2">
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
              {commit.subject}
            </span>
            <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
              {relTime}
            </span>
          </div>
          <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
            <span className="rounded bg-surface-recessed px-1.5 py-0.5 font-mono text-xs text-subtle-foreground">
              {commit.shortOid}
            </span>
            <span className="truncate">{commit.authorName}</span>
          </div>
        </div>
      </Pressable>

      {expanded && (
        <section
          aria-label={t("git.historyCommitFilesAria", {
            shortOid: commit.shortOid,
          })}
          className="space-y-0.5 bg-surface-recessed/25 px-1.5 py-1.5"
        >
          {filesLoading && (
            <div className="flex items-center gap-2 px-6 py-2 text-xs text-muted-foreground">
              <AppSpinner className="size-3.5" />
              <span>{t("git.historyFilesLoading")}</span>
            </div>
          )}
          {!filesLoading && filesError && (
            <div className="px-6 py-1.5 text-xs text-destructive-surface-foreground">
              {filesError}
            </div>
          )}
          {!filesLoading && !filesError && files && files.length === 0 && (
            <div className="px-6 py-1.5 text-xs text-muted-foreground">
              {t("git.historyFilesEmpty")}
            </div>
          )}
          {!filesLoading &&
            !filesError &&
            files?.map((file) => (
              <CommitFileRow
                key={`${commit.oid}:${file.path}`}
                commit={commit}
                file={file}
                selected={
                  selectedFile?.commitOid === commit.oid &&
                  selectedFile.file.path === file.path
                }
                onSelect={onSelectFile}
              />
            ))}
        </section>
      )}
    </div>
  );
}

// Renders the scrollable commit history list with loading, error, empty, and pagination states.
export function GitCommitHistoryList({
  commits,
  hasMore,
  loading,
  loadingMore,
  error,
  loadMoreError = null,
  expandedOid,
  filesByOid,
  filesLoadingOid,
  filesErrorByOid,
  selectedFile,
  onToggleCommit,
  onSelectFile,
  onLoadMore,
  onRetry,
}: GitCommitHistoryListProps) {
  const { t } = useTranslation();

  if (loading && commits.length === 0) {
    return (
      <div
        data-testid="git-history-loading"
        className="flex min-h-0 flex-1 items-center justify-center gap-2 text-sm text-muted-foreground"
      >
        <AppSpinner className="size-4" />
        <span>{t("git.historyLoading")}</span>
      </div>
    );
  }

  if (error && commits.length === 0) {
    return (
      <EmptyState
        compact
        data-testid="git-history-error"
        icon={
          <AlertCircle className="size-4 text-destructive-surface-foreground" />
        }
        title={t("git.historyErrorTitle")}
        description={error}
        action={
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            <RefreshCw />
            <span>{t("files.retry")}</span>
          </Button>
        }
        className="min-h-0 flex-1"
      />
    );
  }

  if (commits.length === 0) {
    return (
      <EmptyState
        compact
        data-testid="git-history-empty"
        icon={<GitCommitHorizontal className="size-4" />}
        title={t("git.historyEmptyTitle")}
        description={t("git.historyEmptyDescription")}
        className="min-h-0 flex-1"
      />
    );
  }

  return (
    <div
      data-testid="git-commit-history-list"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto"
    >
      <div className="flex-1">
        {commits.map((commit) => (
          <CommitHistoryRow
            key={commit.oid}
            commit={commit}
            expanded={expandedOid === commit.oid}
            files={filesByOid[commit.oid]}
            filesLoading={filesLoadingOid === commit.oid}
            filesError={filesErrorByOid[commit.oid]}
            selectedFile={selectedFile}
            onToggle={onToggleCommit}
            onSelectFile={onSelectFile}
          />
        ))}
      </div>

      {(loadMoreError || error) && commits.length > 0 && (
        <div
          data-testid="git-history-pagination-error"
          className="flex shrink-0 items-center justify-between gap-2 border-t border-border-subtle px-3 py-2 text-xs text-destructive-surface-foreground"
        >
          <span className="truncate">{loadMoreError ?? error}</span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={loadMoreError ? onLoadMore : onRetry}
          >
            {t("files.retry")}
          </Button>
        </div>
      )}

      {hasMore && (
        <div className="shrink-0 border-t border-border-subtle px-3 py-2 text-center">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="git-history-load-more"
            disabled={loadingMore}
            onClick={onLoadMore}
            className="w-full text-xs text-muted-foreground hover:text-foreground"
          >
            {loadingMore ? (
              <>
                <AppSpinner className="size-3.5" />
                <span>{t("git.historyLoadingMore")}</span>
              </>
            ) : (
              <span>{t("git.historyLoadMore")}</span>
            )}
          </Button>
        </div>
      )}
    </div>
  );
}
