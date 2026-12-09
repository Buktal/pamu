/**
 * Shared unsaved-file summary list with semantic status badges (`modified`, `conflict`, `missing`).
 * Reused by `UnsavedChangesDialog` (tab-close / workspace navigation guards) and
 * `ExitPendingWorkSummary` (desktop quit & auto-update confirmation dialogs).
 */

import type { UnsavedFileBufferSummary } from "@pamu/contracts";
import { cva } from "class-variance-authority";
import { FilePenLine } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { extractPathBasename } from "@/features/workspaces";
import type { TranslationKey } from "@/i18n";

const unsavedFileBadgeVariants = cva(
  "h-5 shrink-0 rounded-md border px-1.5 text-ui-xs font-normal",
  {
    variants: {
      tone: {
        modified:
          "border-warning bg-warning-surface text-warning-surface-foreground",
        alert:
          "border-destructive bg-destructive-surface text-destructive-surface-foreground",
      },
    },
  },
);

export interface UnsavedFileListProps {
  files: readonly UnsavedFileBufferSummary[];
  headingText: string;
  statusKeys: {
    modified: TranslationKey;
    conflict: TranslationKey;
    missing: TranslationKey;
  };
  sectionTestId: string;
  getItemTestId: (file: UnsavedFileBufferSummary) => string;
  fallbackWorkspaceId?: boolean;
  className?: string;
}

// Renders a heading and scannable list of unsaved workspace files with conflict/missing badges.
export function UnsavedFileList({
  files,
  headingText,
  statusKeys,
  sectionTestId,
  getItemTestId,
  fallbackWorkspaceId = false,
  className,
}: UnsavedFileListProps) {
  const { t } = useTranslation();

  return (
    <section data-testid={sectionTestId} className={className}>
      <div className="flex items-center gap-1.5">
        <FilePenLine className="size-3.5 text-warning" />
        <span className="text-ui-xs font-medium text-muted-foreground">
          {headingText}
        </span>
      </div>

      <div className="flex flex-col gap-1.5">
        {files.map((file) => {
          const statusTone =
            file.hasConflict || file.missingOnDisk ? "alert" : "modified";
          const statusKey = file.hasConflict
            ? statusKeys.conflict
            : file.missingOnDisk
              ? statusKeys.missing
              : statusKeys.modified;
          const workspaceLabel = fallbackWorkspaceId
            ? (file.workspaceName ?? file.workspaceId)
            : file.workspaceName;
          const worktreeSuffix = file.worktreePath
            ? extractPathBasename(file.worktreePath)
            : null;
          const locationLabel =
            workspaceLabel && worktreeSuffix
              ? `${workspaceLabel} · ${worktreeSuffix}`
              : (workspaceLabel ?? worktreeSuffix);
          const rootScopeKey =
            file.executionRootKey ?? file.worktreePath ?? "main";
          return (
            <div
              key={`${file.workspaceId}:${rootScopeKey}:${file.relativePath}`}
              data-testid={getItemTestId(file)}
              className="flex items-center justify-between gap-2 rounded-xl border border-border-subtle bg-card px-3 py-2"
            >
              <div className="flex min-w-0 flex-col gap-0.5">
                <span
                  title={file.relativePath}
                  className="truncate font-mono text-ui-control font-medium text-card-foreground"
                >
                  {file.relativePath}
                </span>
                {locationLabel && (
                  <span
                    title={file.worktreePath ?? undefined}
                    className="truncate text-ui-xs text-muted-foreground"
                  >
                    {locationLabel}
                  </span>
                )}
              </div>
              <Badge
                variant="secondary"
                className={unsavedFileBadgeVariants({ tone: statusTone })}
              >
                {t(statusKey)}
              </Badge>
            </div>
          );
        })}
      </div>
    </section>
  );
}
