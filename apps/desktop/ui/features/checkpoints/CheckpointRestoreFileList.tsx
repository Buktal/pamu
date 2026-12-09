/**
 * Grouped selectable file list and expandable preview row components for `CheckpointRestoreDialog`.
 * Renders `safe` (checked by default), `conflicts` (`external_modified` / `unsaved_in_editor`,
 * unchecked by default), and `unavailable` (disabled) file sections with action badges, explicit
 * conflict reasons, and embedded dual-mode `<CheckpointRestoreInlineDiff>` panels.
 */
import type {
  CheckpointDiffMode,
  CheckpointDiffResult,
  CheckpointRestorePreviewFile,
  CheckpointRestoreScope,
} from "@pamu/contracts";
import { AlertTriangle, ChevronRight } from "lucide-react";
import type * as React from "react";
import { useTranslation } from "react-i18next";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { StatusBadge } from "@/components/StatusBadge";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";
import { CheckpointRestoreInlineDiff } from "./CheckpointRestoreInlineDiff";
import { splitCheckpointPath } from "./checkpointModel";
import { buildInlineDiffCacheKey } from "./checkpointRestoreDialogStore";
import {
  getRestoreActionBadge,
  getRestoreFileReasonKey,
  isConflictClassification,
} from "./checkpointRestoreModel";

export interface RestorePreviewFileRowProps {
  file: CheckpointRestorePreviewFile;
  scope: CheckpointRestoreScope;
  checked: boolean;
  submitting: boolean;
  expanded: boolean;
  inlineDiffMode: CheckpointDiffMode;
  inlineDiffCache: Record<string, CheckpointDiffResult>;
  inlineDiffLoading: boolean;
  inlineDiffError: string | null;
  onToggleFile: (path: string) => void;
  onToggleExpandedDiff: (path: string) => void;
  onInlineDiffModeChange: (mode: CheckpointDiffMode) => void;
  onRetryInlineDiff: () => void;
}

export interface RestoreFileGroupSectionProps {
  testId: string;
  title: string;
  hint: string;
  tone: "neutral" | "warning";
  files: readonly CheckpointRestorePreviewFile[];
  headerAction?: React.ReactNode;
  renderRow: (file: CheckpointRestorePreviewFile) => React.ReactNode;
}

// Renders trailing classification badges, restore action badge, and tabular line stats for one preview row.
function RestoreFileRowTrailingBadges({
  file,
  conflict,
  unavailable,
}: {
  file: CheckpointRestorePreviewFile;
  conflict: boolean;
  unavailable: boolean;
}) {
  const { t } = useTranslation();
  const actionBadge = getRestoreActionBadge(file.kind);

  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {conflict && (
        <StatusBadge tone="warning" className="font-normal">
          {file.classification === "unsaved_in_editor"
            ? t("checkpoints.restoreClassificationUnsaved")
            : t("checkpoints.restoreClassificationExternal")}
        </StatusBadge>
      )}
      {!unavailable && (
        <StatusBadge tone={actionBadge.tone} className="font-normal">
          {t(actionBadge.labelKey)}
        </StatusBadge>
      )}
      <span className="inline-flex min-w-12 items-center justify-end gap-1 font-mono text-ui-xs tabular-nums">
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
    </div>
  );
}

// Renders the expandable file summary button with icon, path, rename source, and conflict/unavailability reason.
function RestoreFileRowSummaryButton({
  file,
  expanded,
  conflict,
  unavailable,
  onToggleExpandedDiff,
}: {
  file: CheckpointRestorePreviewFile;
  expanded: boolean;
  conflict: boolean;
  unavailable: boolean;
  onToggleExpandedDiff: (path: string) => void;
}) {
  const { t } = useTranslation();
  const { fileName, parentDir } = splitCheckpointPath(file.path);
  const reasonKey = getRestoreFileReasonKey(file.classification, file.reason);

  return (
    <button
      type="button"
      data-testid={`checkpoint-restore-expand-${file.path}`}
      aria-expanded={expanded}
      disabled={unavailable}
      onClick={() => onToggleExpandedDiff(file.path)}
      className={cn(
        "flex min-w-0 flex-1 flex-col gap-1 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        unavailable ? "cursor-default" : "cursor-pointer",
      )}
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {!unavailable && (
            <ChevronRight
              aria-hidden="true"
              className={cn(
                "size-3.5 shrink-0 text-subtle-foreground transition-transform duration-150",
                expanded ? "rotate-90" : "rotate-0",
              )}
            />
          )}
          <WorkspaceFileIcon
            name={fileName}
            kind="file"
            className="size-4 shrink-0"
          />
          <span
            className={cn(
              "truncate text-ui-control font-medium",
              unavailable ? "text-muted-foreground" : "text-foreground",
            )}
          >
            {fileName}
          </span>
          {parentDir && (
            <span className="min-w-0 truncate font-mono text-ui-xs text-subtle-foreground">
              {parentDir}
            </span>
          )}
        </div>
        <RestoreFileRowTrailingBadges
          file={file}
          conflict={conflict}
          unavailable={unavailable}
        />
      </div>

      {file.oldPath && (
        <span className="truncate pl-5 font-mono text-ui-xs text-subtle-foreground">
          {t("checkpoints.renamedFrom", { oldPath: file.oldPath })}
        </span>
      )}
      {reasonKey && (
        <span
          className={cn(
            "text-ui-xs",
            !unavailable && "pl-5",
            conflict ? "text-warning" : "text-muted-foreground",
          )}
        >
          {t(reasonKey)}
        </span>
      )}
    </button>
  );
}

// Renders one selectable or disabled file row with action/conflict badges and optional inline diff panel.
export function RestorePreviewFileRow({
  file,
  scope,
  checked,
  submitting,
  expanded,
  inlineDiffMode,
  inlineDiffCache,
  inlineDiffLoading,
  inlineDiffError,
  onToggleFile,
  onToggleExpandedDiff,
  onInlineDiffModeChange,
  onRetryInlineDiff,
}: RestorePreviewFileRowProps) {
  const unavailable = file.classification === "unavailable";
  const conflict = isConflictClassification(file.classification);
  const diffCacheKey = buildInlineDiffCacheKey(
    scope,
    inlineDiffMode,
    file.path,
  );
  const activeDiff = inlineDiffCache[diffCacheKey] ?? null;

  return (
    <div
      data-testid={`checkpoint-restore-file-${file.path}`}
      data-classification={file.classification}
      className="flex flex-col"
    >
      <div
        className={cn(
          "flex min-w-0 items-start gap-2.5 px-3 py-2 transition-colors",
          !unavailable && "hover:bg-surface-hover",
          expanded && "bg-surface",
        )}
      >
        <div className="pt-0.5">
          <Checkbox
            data-testid={`checkpoint-restore-checkbox-${file.path}`}
            checked={unavailable ? false : checked}
            disabled={unavailable || submitting}
            aria-label={file.path}
            onCheckedChange={() => onToggleFile(file.path)}
          />
        </div>

        <RestoreFileRowSummaryButton
          file={file}
          expanded={expanded}
          conflict={conflict}
          unavailable={unavailable}
          onToggleExpandedDiff={onToggleExpandedDiff}
        />
      </div>

      {expanded && !unavailable && (
        <CheckpointRestoreInlineDiff
          file={file}
          mode={inlineDiffMode}
          diff={activeDiff}
          loading={inlineDiffLoading}
          error={inlineDiffError}
          onModeChange={onInlineDiffModeChange}
          onRetry={onRetryInlineDiff}
        />
      )}
    </div>
  );
}

// Renders one grouped file section (`safe`, `conflicts`, or `unavailable`) inside the dialog body.
export function RestoreFileGroupSection({
  testId,
  title,
  hint,
  tone,
  files,
  headerAction,
  renderRow,
}: RestoreFileGroupSectionProps) {
  if (files.length === 0) return null;
  return (
    <section data-testid={testId} className="flex flex-col gap-1.5">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex items-center gap-1.5">
            {tone === "warning" && (
              <AlertTriangle className="size-3.5 shrink-0 text-warning" />
            )}
            <h3 className="text-ui-control font-medium text-foreground">
              {title}
            </h3>
          </div>
          <p className="text-ui-xs text-muted-foreground">{hint}</p>
        </div>
        {headerAction}
      </div>
      <div className="divide-y divide-border-subtle overflow-hidden rounded-xl border border-border-subtle bg-card">
        {files.map(renderRow)}
      </div>
    </section>
  );
}
