/**
 * Turn-end workspace checkpoint summary card mounted at the bottom of
 * `AssistantMessageRow`. Defaults to a compact `h-10` collapsible header showing file count,
 * tabular `+X -Y` counts, calm status badge, and ghost `Restore` action with disabled-state
 * tooltips; expands to show changed files and per-file unified `<CodeView>` diff review.
 */
import type {
  CheckpointFileSummary,
  TurnCheckpointSummary,
  TurnStatus,
} from "@pamu/contracts";
import { ChevronRight, Undo2 } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { StatusBadge } from "@/components/StatusBadge";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { CheckpointDiffDialog } from "./CheckpointDiffDialog";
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

// Renders the trailing kind letter, tabular line counts, and Review button for one changed file row.
function CheckpointFileRowActions({
  file,
  pruned,
  onReview,
}: {
  file: CheckpointFileSummary;
  pruned: boolean;
  onReview: (file: CheckpointFileSummary) => void;
}) {
  const { t } = useTranslation();
  const kindBadge = getCheckpointFileKindBadge(file.kind);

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
      className="h-6 shrink-0 rounded-md px-2 text-ui-xs"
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
          "w-3.5 text-center font-mono text-ui-xs font-semibold",
          kindBadge.colorClass,
        )}
      >
        {kindBadge.letter}
      </span>

      <span className="inline-flex min-w-14 items-center justify-end gap-1.5 font-mono text-ui-xs tabular-nums">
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
          <TooltipContent side="top">
            <span className="text-ui-sm">
              {t("checkpoints.reviewPrunedTooltip")}
            </span>
          </TooltipContent>
        </Tooltip>
      ) : (
        reviewButton
      )}
    </div>
  );
}

// Renders one changed file row inside the expanded checkpoint card with icon, path, diff stats, and Review action.
function CheckpointFileRow({
  file,
  pruned,
  onReview,
}: {
  file: CheckpointFileSummary;
  pruned: boolean;
  onReview: (file: CheckpointFileSummary) => void;
}) {
  const { t } = useTranslation();
  const { fileName, parentDir } = splitCheckpointPath(file.path);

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
          <span className="truncate text-ui-control font-medium text-foreground">
            {fileName}
          </span>
          {parentDir && (
            <span className="min-w-0 truncate font-mono text-ui-xs text-subtle-foreground">
              {parentDir}
            </span>
          )}
          {file.oldPath && (
            <span className="hidden min-w-0 truncate font-mono text-ui-xs text-subtle-foreground sm:inline">
              {t("checkpoints.renamedFrom", { oldPath: file.oldPath })}
            </span>
          )}
        </div>
      </div>

      <CheckpointFileRowActions
        file={file}
        pruned={pruned}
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
        <TooltipContent side="top">
          <span className="text-ui-sm">{tooltipText}</span>
        </TooltipContent>
      )}
    </Tooltip>
  );
}

// Renders the expanded body of a turn checkpoint card: truncation banner, file rows, or capture diagnostic detail.
function CheckpointExpandedBody({
  checkpoint,
  onReviewFile,
}: {
  checkpoint: TurnCheckpointSummary;
  onReviewFile: (file: CheckpointFileSummary) => void;
}) {
  const { t } = useTranslation();
  const showTruncatedBanner =
    checkpoint.filesTruncated ||
    checkpoint.totalFiles > checkpoint.files.length;
  const pruned = checkpoint.status === "pruned";

  if (checkpoint.files.length === 0) {
    const detailText = resolveCheckpointEmptyDetail(checkpoint, t);

    return (
      <div
        data-testid="turn-checkpoint-empty-detail"
        className="border-t border-border-subtle px-3 py-2 text-ui-sm text-muted-foreground"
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
          className="border-b border-border-subtle bg-surface px-3 py-1.5 text-ui-xs text-muted-foreground"
        >
          {t("checkpoints.headChangedNotice")}
        </div>
      )}
      {showTruncatedBanner && (
        <div
          data-testid="turn-checkpoint-files-truncated"
          className="border-b border-border-subtle bg-surface px-3 py-1.5 text-ui-xs text-muted-foreground"
        >
          {t("checkpoints.filesTruncatedNotice", {
            shown: checkpoint.files.length,
            total: checkpoint.totalFiles,
          })}
        </div>
      )}
      <div className="max-h-72 divide-y divide-border-subtle overflow-y-auto">
        {checkpoint.files.map((file) => (
          <CheckpointFileRow
            key={file.path}
            file={file}
            pruned={pruned}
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
  const hasFileSummary = checkpoint.totalFiles > 0;
  const headerLabel = hasFileSummary
    ? checkpoint.totalFiles === 1
      ? t("checkpoints.filesChangedOne")
      : t("checkpoints.filesChanged", { count: checkpoint.totalFiles })
    : t("checkpoints.notCapturedLabel");

  return (
    <CollapsibleTrigger
      render={
        <button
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
          "min-w-0 truncate text-ui-control font-medium",
          hasFileSummary ? "text-foreground" : "text-muted-foreground",
        )}
      >
        {headerLabel}
      </span>
      {hasFileSummary && (
        <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-ui-xs tabular-nums">
          <span className="text-git-added">+{checkpoint.totalAdditions}</span>
          <span className="text-git-deleted">-{checkpoint.totalDeletions}</span>
        </span>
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
  const [open, setOpen] = useState(defaultOpen);
  const [reviewFile, setReviewFile] = useState<CheckpointFileSummary | null>(
    null,
  );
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
    <>
      <Collapsible
        open={open}
        onOpenChange={setOpen}
        data-testid="turn-checkpoint-card"
        data-checkpoint-status={checkpoint.status}
        className="overflow-hidden rounded-xl border border-border bg-card"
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

        <CollapsibleContent>
          {open && (
            <CheckpointExpandedBody
              checkpoint={checkpoint}
              onReviewFile={setReviewFile}
            />
          )}
        </CollapsibleContent>
      </Collapsible>

      <CheckpointDiffDialog
        open={reviewFile !== null}
        threadId={threadId}
        turnId={turnId}
        file={reviewFile}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setReviewFile(null);
        }}
      />
    </>
  );
}
