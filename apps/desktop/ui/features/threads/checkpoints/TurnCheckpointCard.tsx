/**
 * Turn-end workspace checkpoint summary card mounted at the bottom of `AssistantMessageRow`.
 * Defaults to a compact `h-10` collapsible header showing file count, tabular `+X -Y` counts,
 * calm status badge, and ghost `Restore` action; expands to show changed files with clickable
 * source links, right-pane `Review` diff tabs (`D`), and a converged `OpenSplitButton` (`Open ⌄`).
 */
import type {
  CheckpointFileSummary,
  HostPlatform,
  TurnCheckpointSummary,
  TurnStatus,
} from "@pamu/contracts";
import { cn } from "cn";
import type { TFunction } from "i18next";
import {
  ChevronRight,
  Code2,
  Copy,
  ExternalLink,
  FolderOpen,
  Globe,
  Undo2,
} from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { WorkspaceFileIcon } from "@/components/file-icon";
import {
  type MarkdownWorkspaceContextValue,
  openWorkspaceHtmlInBrowser,
  openWorkspaceLinkTarget,
  openWorkspaceTargetExternal,
  revealWorkspaceTargetInFileManager,
  useMarkdownWorkspaceContext,
} from "@/components/markdown";
import {
  Collapsible,
  CollapsibleTrigger,
  SmoothCollapsibleContent,
} from "@/components/motion";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import {
  OpenSplitButton,
  type OpenSplitButtonMenuItem,
} from "@/components/open-split-button";
import { StatusBadge } from "@/components/StatusBadge";
import { isHtmlWorkspacePath } from "@/lib/browser-preview";
import { writeClipboardText } from "@/lib/clipboard";
import { resolveRevealInFileManagerKey } from "@/lib/executionRoot";
import type { WorkspaceMarkdownTarget } from "@/lib/markdown-links";
import { appToast, useLayoutStore, useSettingsStore } from "@/state";
import {
  type CheckpointRestoreContext,
  getCheckpointFileKindBadge,
  isCheckpointCardVisible,
  resolveCheckpointEmptyDetail,
  resolveCheckpointRestoreAvailability,
  resolveCheckpointStatusBadge,
  splitCheckpointPath,
} from "./checkpointModel";
import {
  openCheckpointRestoreDialog,
  useCheckpointRestoreDialogStore,
} from "./checkpointRestoreDialogStore";

export interface TurnCheckpointCardProps {
  threadId: string;
  turnId: string;
  turnStatus: TurnStatus;
  checkpoint: TurnCheckpointSummary | null | undefined;
  restoreContext?: CheckpointRestoreContext;
  /** Optional initial expansion state (defaults to collapsed `false`). */
  defaultOpen?: boolean;
  /** Optional override invoked when the user clicks Restore (defaults to opening `checkpointRestoreDialogStore`). */
  onRequestRestore?: (checkpoint: TurnCheckpointSummary) => void;
}

// Builds split-menu actions for opening a changed file's source, HTML preview, editor, or path.
// Keeps `view-source` ahead of `preview-html` because checkpoint rows inspect changed source by default.
function buildFileRowOpenItems(params: {
  file: CheckpointFileSummary;
  fileName: string;
  ctx: MarkdownWorkspaceContextValue | null;
  t: TFunction;
  platform: HostPlatform;
}): { primaryAction?: () => void; items: OpenSplitButtonMenuItem[] } {
  const { file, fileName, ctx, t, platform } = params;
  const isDeleted = file.kind === "deleted";
  const target: WorkspaceMarkdownTarget = {
    relativePath: file.path,
    basename: fileName,
    explicitDirectory: false,
  };
  const openSource = () => {
    if (!ctx || isDeleted) return;
    void openWorkspaceLinkTarget(ctx, target, { preferSourcePreview: true });
  };
  const items: OpenSplitButtonMenuItem[] = [];
  if (ctx && !isDeleted) {
    items.push({
      id: "view-source",
      label: t("markdown.viewSource"),
      icon: <Code2 />,
      onSelect: openSource,
    });
    if (isHtmlWorkspacePath(file.path)) {
      items.push({
        id: "preview-html",
        label: t("markdown.previewHtmlInBrowser"),
        icon: <Globe />,
        onSelect: () =>
          openWorkspaceHtmlInBrowser({
            workspaceId: ctx.workspaceId,
            relativePath: file.path,
            worktreePath: ctx.worktreePath,
            title: fileName,
          }),
      });
    }
    items.push({
      id: "open-external",
      label: t("markdown.openInExternalEditor"),
      icon: <ExternalLink />,
      separatorBefore: true,
      onSelect: () => void openWorkspaceTargetExternal(ctx, target),
    });
    items.push({
      id: "reveal",
      label: t(resolveRevealInFileManagerKey(platform)),
      icon: <FolderOpen />,
      onSelect: () => void revealWorkspaceTargetInFileManager(ctx, target),
    });
  }
  items.push({
    id: "copy-path",
    label: t("markdown.copyRelativePath"),
    icon: <Copy />,
    separatorBefore: items.length > 0,
    onSelect: () => {
      void writeClipboardText(file.path).then((ok) => {
        if (ok) appToast.info(t("markdown.copiedRelativePath"));
      });
    },
  });
  return {
    primaryAction: ctx && !isDeleted ? openSource : undefined,
    items,
  };
}

// Renders trailing kind letter, tabular line counts, Review action, and converged Open split menu.
function CheckpointFileRowActions({
  file,
  fileName,
  pruned,
  ctx,
  onReview,
}: {
  file: CheckpointFileSummary;
  fileName: string;
  pruned: boolean;
  ctx: MarkdownWorkspaceContextValue | null;
  onReview: (file: CheckpointFileSummary) => void;
}) {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const kindBadge = getCheckpointFileKindBadge(file.kind);
  const { primaryAction, items } = buildFileRowOpenItems({
    file,
    fileName,
    ctx,
    t,
    platform,
  });

  const reviewButton = (
    <Button
      type="button"
      variant="outline"
      size="xs"
      disabled={pruned}
      aria-label={
        pruned
          ? `${t("checkpoints.reviewAction")}: ${t("checkpoints.reviewPrunedTooltip")}`
          : undefined
      }
      data-testid={`turn-checkpoint-review-${file.path}`}
      onClick={() => onReview(file)}
      className="h-6 shrink-0 rounded-md px-2 text-sm"
    >
      {t("checkpoints.reviewAction")}
    </Button>
  );

  return (
    <div className="flex shrink-0 items-center gap-2">
      <span
        data-testid={`turn-checkpoint-file-kind-${file.kind}`}
        title={t(kindBadge.labelKey)}
        className={cn(
          "w-3.5 text-center font-mono text-xs font-semibold",
          kindBadge.colorClass,
        )}
      >
        {kindBadge.letter}
      </span>

      <span className="inline-flex min-w-14 items-center justify-end gap-1.5 font-mono text-xs tabular-nums">
        {file.isBinary ? (
          <span className="text-subtle-foreground">
            {t("checkpoints.binaryShort")}
          </span>
        ) : (
          <>
            <span className="text-git-added">+{file.additions}</span>
            <span className="text-git-deleted">-{file.deletions}</span>
          </>
        )}
      </span>

      {pruned ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <span className="inline-flex shrink-0">{reviewButton}</span>
            }
          />
          <AppTooltipContent side="top">
            <span className="text-sm">
              {t("checkpoints.reviewPrunedTooltip")}
            </span>
          </AppTooltipContent>
        </Tooltip>
      ) : (
        reviewButton
      )}

      <OpenSplitButton
        label={t("previewCards.openAction")}
        items={items}
        primaryAction={primaryAction}
        primaryDisabled={!primaryAction}
        size="xs"
        stopPropagation
        menuTriggerAriaLabel={t("previewCards.moreOpenOptions")}
        testId={`turn-checkpoint-open-${file.path}`}
      />
    </div>
  );
}

// Renders one changed file row inside the expanded checkpoint card with clickable source filename.
function CheckpointFileRow({
  file,
  pruned,
  ctx,
  onReview,
}: {
  file: CheckpointFileSummary;
  pruned: boolean;
  ctx: MarkdownWorkspaceContextValue | null;
  onReview: (file: CheckpointFileSummary) => void;
}) {
  const { t } = useTranslation();
  const { fileName, parentDir } = splitCheckpointPath(file.path);
  const canOpenSource = ctx !== null && file.kind !== "deleted";

  const handleOpenSource = () => {
    if (!ctx || !canOpenSource) return;
    void openWorkspaceLinkTarget(
      ctx,
      {
        relativePath: file.path,
        basename: fileName,
        explicitDirectory: false,
      },
      { preferSourcePreview: true },
    );
  };

  return (
    <div
      data-testid={`turn-checkpoint-file-${file.path}`}
      title={file.oldPath ? `${file.oldPath} -> ${file.path}` : file.path}
      className="flex min-w-0 items-center justify-between gap-3 px-3 py-1.5 transition-colors hover:bg-surface-hover"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <WorkspaceFileIcon
          name={fileName}
          kind="file"
          className="size-4 shrink-0"
        />
        <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
          {canOpenSource ? (
            <Pressable
              type="button"
              data-testid={`turn-checkpoint-source-${file.path}`}
              onClick={handleOpenSource}
              className="truncate rounded-sm text-left text-sm font-medium text-foreground hover:underline focus-visible:ring-1 focus-visible:ring-ring"
            >
              {fileName}
            </Pressable>
          ) : (
            <span className="truncate text-sm font-medium text-foreground">
              {fileName}
            </span>
          )}
          {parentDir && (
            <span className="min-w-0 truncate font-mono text-xs text-subtle-foreground">
              {parentDir}
            </span>
          )}
          {file.oldPath && (
            <span className="hidden min-w-0 truncate font-mono text-xs text-subtle-foreground sm:inline">
              {t("checkpoints.renamedFrom", { oldPath: file.oldPath })}
            </span>
          )}
        </div>
      </div>

      <CheckpointFileRowActions
        file={file}
        fileName={fileName}
        pruned={pruned}
        ctx={ctx}
        onReview={onReview}
      />
    </div>
  );
}

// Renders the right-aligned ghost Restore button, wrapped in an explanatory Tooltip when disabled.
function CheckpointRestoreAction({
  canRestore,
  disabledReason,
  tooltipText,
  onRestore,
}: {
  canRestore: boolean;
  disabledReason: string | null;
  tooltipText: string | null;
  onRestore: () => void;
}) {
  const { t } = useTranslation();

  if (canRestore) {
    return (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid="turn-checkpoint-restore-button"
        onClick={onRestore}
        className="h-7 shrink-0 gap-1.5 rounded-lg px-2 text-muted-foreground hover:text-foreground"
      >
        <Undo2 />
        <span>{t("checkpoints.restoreAction")}</span>
      </Button>
    );
  }

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            data-testid="turn-checkpoint-restore-disabled-trigger"
            data-disabled-reason={disabledReason ?? undefined}
            className="inline-flex shrink-0"
          >
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled
              aria-label={
                tooltipText
                  ? `${t("checkpoints.restoreAction")}: ${tooltipText}`
                  : undefined
              }
              data-testid="turn-checkpoint-restore-button"
              className="h-7 shrink-0 gap-1.5 rounded-lg px-2 text-subtle-foreground"
            >
              <Undo2 />
              <span>{t("checkpoints.restoreAction")}</span>
            </Button>
          </span>
        }
      />
      {tooltipText && (
        <AppTooltipContent side="top">
          <span className="text-sm">{tooltipText}</span>
        </AppTooltipContent>
      )}
    </Tooltip>
  );
}

// Renders the expanded body of a turn checkpoint card: truncation banner, file rows, or capture diagnostic detail.
function CheckpointExpandedBody({
  checkpoint,
  ctx,
  onReviewFile,
}: {
  checkpoint: TurnCheckpointSummary;
  ctx: MarkdownWorkspaceContextValue | null;
  onReviewFile: (file: CheckpointFileSummary) => void;
}) {
  const { t } = useTranslation();
  const showTruncatedBanner =
    checkpoint.filesTruncated || checkpoint.fileCount > checkpoint.files.length;
  const pruned = checkpoint.status === "pruned";

  if (checkpoint.files.length === 0) {
    const detailText = resolveCheckpointEmptyDetail(checkpoint, t);

    return (
      <div
        data-testid="turn-checkpoint-empty-detail"
        className="border-t border-border-subtle px-3 py-2 text-sm text-muted-foreground"
      >
        {detailText}
      </div>
    );
  }

  return (
    <div
      data-testid="turn-checkpoint-file-list"
      className="border-t border-border-subtle"
    >
      {checkpoint.headChanged && (
        <div
          data-testid="turn-checkpoint-head-changed"
          className="border-b border-border-subtle bg-surface px-3 py-1.5 text-xs text-muted-foreground"
        >
          {t("checkpoints.headChangedNotice")}
        </div>
      )}
      {checkpoint.concurrentSiblingTurn && (
        <div
          data-testid="turn-checkpoint-concurrent-notice"
          className="border-b border-border-subtle bg-surface px-3 py-1.5 text-xs text-muted-foreground"
        >
          {t("checkpoints.concurrentSiblingNotice")}
        </div>
      )}
      {showTruncatedBanner && (
        <div
          data-testid="turn-checkpoint-files-truncated"
          className="border-b border-border-subtle bg-surface px-3 py-1.5 text-xs text-muted-foreground"
        >
          {t("checkpoints.filesTruncatedNotice", {
            shown: checkpoint.files.length,
            total: checkpoint.fileCount,
          })}
        </div>
      )}
      <div className="max-h-72 divide-y divide-border-subtle overflow-y-auto">
        {checkpoint.files.map((file) => (
          <CheckpointFileRow
            key={file.path}
            file={file}
            pruned={pruned}
            ctx={ctx}
            onReview={onReviewFile}
          />
        ))}
      </div>
    </div>
  );
}

// Renders the left-aligned collapsible summary trigger with chevron, file count, +/- stats, and status pill.
function CheckpointHeaderTrigger({
  open,
  checkpoint,
}: {
  open: boolean;
  checkpoint: TurnCheckpointSummary;
}) {
  const { t } = useTranslation();
  const statusBadge = resolveCheckpointStatusBadge(checkpoint.status);
  const hasFileSummary = checkpoint.fileCount > 0;
  const headerLabel = hasFileSummary
    ? checkpoint.fileCount === 1
      ? t("checkpoints.filesChangedOne")
      : t("checkpoints.filesChanged", { count: checkpoint.fileCount })
    : t("checkpoints.notCapturedLabel");

  return (
    <CollapsibleTrigger
      render={
        <Pressable
          type="button"
          data-testid="turn-checkpoint-toggle"
          aria-label={t(
            open ? "checkpoints.collapseCard" : "checkpoints.expandCard",
          )}
          className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg px-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
      }
    >
      <ChevronRight
        aria-hidden="true"
        className={cn(
          "size-3.5 shrink-0 text-subtle-foreground transition-transform duration-150",
          open ? "rotate-90" : "rotate-0",
        )}
      />
      <span
        className={cn(
          "min-w-0 truncate text-sm font-medium",
          hasFileSummary ? "text-foreground" : "text-muted-foreground",
        )}
      >
        {headerLabel}
      </span>
      {hasFileSummary && (
        <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-xs tabular-nums">
          <span className="text-git-added">+{checkpoint.additionCount}</span>
          <span className="text-git-deleted">-{checkpoint.deletionCount}</span>
        </span>
      )}
      {checkpoint.concurrentSiblingTurn && (
        <StatusBadge
          tone="info"
          data-testid="turn-checkpoint-concurrent-badge"
          className="shrink-0"
        >
          {t("checkpoints.concurrentSiblingBadge")}
        </StatusBadge>
      )}
      {statusBadge && (
        <StatusBadge
          tone={statusBadge.tone}
          data-testid="turn-checkpoint-status-badge"
          className="shrink-0"
        >
          {t(statusBadge.labelKey)}
        </StatusBadge>
      )}
    </CollapsibleTrigger>
  );
}

// Renders a compact collapsible workspace checkpoint card at the end of a settled assistant turn.
export function TurnCheckpointCard({
  threadId,
  turnId,
  turnStatus,
  checkpoint,
  restoreContext,
  defaultOpen = false,
  onRequestRestore,
}: TurnCheckpointCardProps) {
  const { t } = useTranslation();
  const ctx = useMarkdownWorkspaceContext();
  const [open, setOpen] = useState(defaultOpen);
  const storeRestoreInProgress = useCheckpointRestoreDialogStore(
    (state) => state.restoreInProgress,
  );

  const effectiveContext = useMemo<CheckpointRestoreContext>(
    () => ({
      ...restoreContext,
      restoreInProgress:
        Boolean(restoreContext?.restoreInProgress) || storeRestoreInProgress,
    }),
    [restoreContext, storeRestoreInProgress],
  );

  const handleRequestRestore = useCallback(() => {
    if (!checkpoint) return;
    if (onRequestRestore) {
      onRequestRestore(checkpoint);
      return;
    }
    openCheckpointRestoreDialog({
      threadId,
      turnId,
      checkpoint,
      executionRoot: checkpoint.executionRoot,
    });
  }, [checkpoint, onRequestRestore, threadId, turnId]);

  const handleReviewFile = useCallback(
    (file: CheckpointFileSummary) => {
      useLayoutStore.getState().openDiffTab({ threadId, turnId, file });
    },
    [threadId, turnId],
  );

  if (!isCheckpointCardVisible(turnStatus, checkpoint)) {
    return null;
  }

  const availability = resolveCheckpointRestoreAvailability(
    checkpoint,
    effectiveContext,
  );
  const disabledTooltip = availability.tooltipKey
    ? t(availability.tooltipKey)
    : null;

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      data-testid="turn-checkpoint-card"
      data-checkpoint-status={checkpoint.status}
      className="overflow-hidden rounded-xl border border-border-subtle bg-panel"
    >
      <div className="flex h-10 items-center justify-between gap-3 px-2 transition-colors hover:bg-surface-hover">
        <CheckpointHeaderTrigger open={open} checkpoint={checkpoint} />

        <CheckpointRestoreAction
          canRestore={availability.canRestore}
          disabledReason={availability.disabledReason}
          tooltipText={disabledTooltip}
          onRestore={handleRequestRestore}
        />
      </div>

      <SmoothCollapsibleContent>
        <CheckpointExpandedBody
          checkpoint={checkpoint}
          ctx={ctx}
          onReviewFile={handleReviewFile}
        />
      </SmoothCollapsibleContent>
    </Collapsible>
  );
}
