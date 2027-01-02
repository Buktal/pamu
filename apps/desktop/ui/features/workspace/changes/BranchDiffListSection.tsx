/**
 * Branch vs Base list section, branch-diff summary header, and shared hidden-test-files
 * restore bar used across both working-tree and Branch vs Base views.
 */
import type { GitChangeEntry } from "@pamu/contracts";
import { FlaskConicalOff, GitCompareArrows } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { GitChangeList } from "./GitChangeList";
import type { GitBranchDiffState } from "./useGitBranchDiff";
import {
  ChangesAllTestsHiddenState,
  ChangesBranchDiffEmptyState,
  ChangesBranchDiffErrorState,
  ChangesBranchDiffLoadingState,
  ChangesBranchDiffUnavailableState,
} from "./WorkspaceChangesEmptyStates";

// Renders a quiet strip displaying hidden test file count with a one-click restore button.
export function HiddenTestFilesBar({
  hiddenCount,
  onShowTestFiles,
}: {
  hiddenCount: number;
  onShowTestFiles: () => void;
}) {
  const { t } = useTranslation();
  if (hiddenCount <= 0) return null;
  return (
    <div
      data-testid="git-changes-hidden-tests-bar"
      className="flex min-h-8 shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-surface/50 px-2.5 py-1 text-xs text-muted-foreground"
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <FlaskConicalOff className="size-3.5 shrink-0 text-subtle-foreground" />
        <span className="truncate">
          {t("git.hiddenTestFilesSummary", { count: hiddenCount })}
        </span>
      </span>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        data-testid="git-changes-show-tests-button"
        onClick={onShowTestFiles}
        className="shrink-0 text-xs text-foreground"
      >
        {t("git.showTestFilesAction")}
      </Button>
    </div>
  );
}

// Renders a compact read-only metadata strip summarizing the resolved base ref, commit count, and diff totals.
function BranchDiffSummaryBar({
  baseRef,
  commitCount,
  totalAdditions,
  totalDeletions,
}: {
  baseRef: string | null;
  commitCount: number;
  totalAdditions: number;
  totalDeletions: number;
}) {
  const { t } = useTranslation();
  if (!baseRef) return null;
  return (
    <div
      data-testid="git-branch-diff-summary-bar"
      className="flex min-h-8 shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-surface/40 px-2.5 py-1 text-xs text-muted-foreground"
    >
      <span className="flex min-w-0 items-center gap-1.5 overflow-hidden">
        <GitCompareArrows className="size-3.5 shrink-0 text-subtle-foreground" />
        <span
          title={baseRef}
          className="min-w-0 truncate font-mono text-foreground"
        >
          {baseRef}
        </span>
        {commitCount > 0 && (
          <span className="shrink-0 tabular-nums text-subtle-foreground">
            {t("git.branchDiffCommitsCount", { count: commitCount })}
          </span>
        )}
      </span>
      {(totalAdditions > 0 || totalDeletions > 0) && (
        <span className="flex shrink-0 items-center gap-1 font-mono tabular-nums">
          {totalAdditions > 0 && (
            <span className="text-git-added">+{totalAdditions}</span>
          )}
          {totalDeletions > 0 && (
            <span className="text-git-deleted">-{totalDeletions}</span>
          )}
        </span>
      )}
    </div>
  );
}

// Renders the Branch vs Base file list panel with loading, error, unavailable, empty, and test-filter states.
export function BranchDiffListSection({
  branchDiff,
  fallbackCurrentBranch,
  commentCountByPath,
  onShowTestFiles,
  onToggleStageEntry,
  onRevealInTree,
  onRevealInFileManager,
  onCopyRelativePath,
  onCopyAbsolutePath,
}: {
  branchDiff: GitBranchDiffState;
  fallbackCurrentBranch: string | null;
  commentCountByPath: Readonly<Record<string, number>>;
  onShowTestFiles: () => void;
  onToggleStageEntry: (entry: GitChangeEntry) => void;
  onRevealInTree: (entry: GitChangeEntry) => void;
  onRevealInFileManager: (entry: GitChangeEntry) => void;
  onCopyRelativePath: (entry: GitChangeEntry) => void;
  onCopyAbsolutePath: (entry: GitChangeEntry) => void;
}) {
  if (branchDiff.loading && !branchDiff.result) {
    return <ChangesBranchDiffLoadingState />;
  }
  if (branchDiff.error && !branchDiff.result) {
    return (
      <ChangesBranchDiffErrorState
        error={branchDiff.error}
        onRetry={branchDiff.refresh}
      />
    );
  }
  if (branchDiff.result && !branchDiff.result.available) {
    return (
      <ChangesBranchDiffUnavailableState reason={branchDiff.result.reason} />
    );
  }
  if (branchDiff.files.length === 0) {
    return (
      <ChangesBranchDiffEmptyState
        currentBranch={
          branchDiff.result?.currentBranch ?? fallbackCurrentBranch
        }
        baseRef={branchDiff.result?.baseRef ?? null}
      />
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <BranchDiffSummaryBar
        baseRef={branchDiff.result?.baseRef ?? null}
        commitCount={branchDiff.result?.commitCount ?? 0}
        totalAdditions={branchDiff.result?.totalAdditions ?? 0}
        totalDeletions={branchDiff.result?.totalDeletions ?? 0}
      />
      {branchDiff.visibleFiles.length === 0 &&
      branchDiff.hiddenTestCount > 0 ? (
        <ChangesAllTestsHiddenState
          hiddenCount={branchDiff.hiddenTestCount}
          onShowTestFiles={onShowTestFiles}
        />
      ) : (
        <>
          <HiddenTestFilesBar
            hiddenCount={branchDiff.hiddenTestCount}
            onShowTestFiles={onShowTestFiles}
          />
          <GitChangeList
            scope="branch_vs_base"
            readOnly
            entries={branchDiff.visibleFiles}
            selectedPath={branchDiff.selectedPath}
            mutating={false}
            commentCountByPath={commentCountByPath}
            onSelectEntry={branchDiff.selectFile}
            onToggleStageEntry={onToggleStageEntry}
            onRevealInTree={onRevealInTree}
            onRevealInFileManager={onRevealInFileManager}
            onCopyRelativePath={onCopyRelativePath}
            onCopyAbsolutePath={onCopyAbsolutePath}
          />
        </>
      )}
    </div>
  );
}
