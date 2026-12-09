/**
 * Inline conflict Diff view mounted inside `WorkspaceFilePreviewPane` when the user toggles
 * "View Diff" on a conflicted file tab. Reuses the unified `@pierre/diffs` `<CodeView>` Diff
 * engine to compare the authoritative disk version against the user's unsaved editor buffer,
 * with graceful semantic fallback cards when disk became binary, >2 MiB, or text-identical.
 */

import type { WorkspaceLineEnding } from "@pamu/contracts";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Columns2,
  FileCode2,
  Rows2,
} from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { CodeView } from "@/components/code-view";
import { EmptyState } from "@/components/EmptyState";
import { StatusBadge } from "@/components/StatusBadge";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";
import type { FileTabConflictState } from "../file-editor/fileEditorModel";
import { formatFileByteSize } from "../file-preview/filePreviewModel";
import { buildConflictDiffModel } from "./fileConflictDiff";

export interface WorkspaceFileConflictDiffViewProps {
  relativePath: string;
  conflict: FileTabConflictState;
  draftContent: string;
  baseHasUtf8Bom: boolean;
  baseLineEnding: WorkspaceLineEnding;
  wrapLines: boolean;
  onCloseDiff: () => void;
}

// Renders the inline `<CodeView>` conflict diff (or non-diffable fallback card) comparing disk vs local unsaved text.
export function WorkspaceFileConflictDiffView({
  relativePath,
  conflict,
  draftContent,
  baseHasUtf8Bom,
  baseLineEnding,
  wrapLines,
  onCloseDiff,
}: WorkspaceFileConflictDiffViewProps) {
  const { t } = useTranslation();
  const [diffStyle, setDiffStyle] = useState<"unified" | "split">("unified");

  const classified = useMemo(
    () =>
      buildConflictDiffModel({
        relativePath,
        conflict,
        draftContent,
        baseHasUtf8Bom,
        baseLineEnding,
      }),
    [baseHasUtf8Bom, baseLineEnding, conflict, draftContent, relativePath],
  );

  return (
    <div
      data-testid="workspace-file-conflict-diff-view"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
    >
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-panel px-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-ui-xs font-medium text-muted-foreground">
            {t("files.conflictDiffLegend")}
          </span>
          {classified.kind === "code_diff" && classified.highLineMode && (
            <StatusBadge tone="neutral" className="shrink-0 font-normal">
              {t("files.plainTextHighLineBadge")}
            </StatusBadge>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {classified.kind === "code_diff" && (
            <ToggleGroup
              value={[diffStyle]}
              onValueChange={(next) => {
                const chosen = next[0];
                if (chosen === "unified" || chosen === "split") {
                  setDiffStyle(chosen);
                }
              }}
              spacing={0}
              className="rounded-md border border-border-subtle bg-surface p-0.5"
            >
              <ToggleGroupItem
                value="unified"
                aria-label={t("files.conflictDiffUnified")}
                className={cn(
                  "h-6 gap-1 rounded-sm px-2 text-ui-xs font-medium text-muted-foreground hover:text-foreground",
                  diffStyle === "unified" && "bg-selected text-foreground",
                )}
              >
                <Rows2 className="size-3" />
                <span>{t("files.conflictDiffUnified")}</span>
              </ToggleGroupItem>
              <ToggleGroupItem
                value="split"
                aria-label={t("files.conflictDiffSplit")}
                className={cn(
                  "h-6 gap-1 rounded-sm px-2 text-ui-xs font-medium text-muted-foreground hover:text-foreground",
                  diffStyle === "split" && "bg-selected text-foreground",
                )}
              >
                <Columns2 className="size-3" />
                <span>{t("files.conflictDiffSplit")}</span>
              </ToggleGroupItem>
            </ToggleGroup>
          )}

          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="workspace-file-conflict-back-to-editor"
            onClick={onCloseDiff}
            className="text-muted-foreground"
          >
            <ArrowLeft />
            <span>{t("files.conflictDiffBackToEditor")}</span>
          </Button>
        </div>
      </div>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {classified.kind === "binary" ? (
          <div
            data-testid="workspace-file-conflict-diff-binary"
            className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-8"
          >
            <EmptyState
              compact
              icon={<FileCode2 className="size-4 text-warning" />}
              title={t("files.conflictDiffBinaryTitle")}
              description={t("files.conflictDiffBinaryDescription", {
                size: formatFileByteSize(classified.byteLength),
              })}
              className="w-full max-w-md flex-none rounded-xl border border-border-subtle bg-panel p-6"
            />
          </div>
        ) : classified.kind === "too_large" ? (
          <div
            data-testid="workspace-file-conflict-diff-too-large"
            className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-8"
          >
            <EmptyState
              compact
              icon={<AlertTriangle className="size-4 text-warning" />}
              title={t("files.conflictDiffTooLargeTitle")}
              description={t("files.conflictDiffTooLargeDescription", {
                size: formatFileByteSize(classified.byteLength),
                limit: formatFileByteSize(classified.limitBytes),
              })}
              className="w-full max-w-md flex-none rounded-xl border border-border-subtle bg-panel p-6"
            />
          </div>
        ) : classified.kind === "identical" ? (
          <div
            data-testid="workspace-file-conflict-diff-identical"
            className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-8"
          >
            <EmptyState
              compact
              icon={<CheckCircle2 className="size-4 text-success" />}
              title={t("files.conflictDiffIdenticalTitle")}
              description={t("files.conflictDiffIdenticalDescription")}
              className="w-full max-w-md flex-none rounded-xl border border-border-subtle bg-panel p-6"
            />
          </div>
        ) : (
          <CodeView
            type="diff"
            fileDiff={classified.fileDiff}
            patch={classified.fallbackPatch}
            diffStyle={diffStyle}
            wrapLines={wrapLines}
            showFileHeader={false}
          />
        )}
      </div>
    </div>
  );
}
