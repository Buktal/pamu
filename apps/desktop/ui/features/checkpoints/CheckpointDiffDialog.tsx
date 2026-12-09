/**
 * Modal single-file turn diff reviewer powered by the unified `@pierre/diffs` `<CodeView>`.
 * Fetches bounded (`<= 8 MiB`) turn diffs via `agent_get_checkpoint_diff(mode: "turn")`,
 * handles loading, retryable errors, binary notices, 8 MiB truncation warnings, and unified/split toggling.
 */
import type {
  CheckpointDiffResult,
  CheckpointFileSummary,
} from "@pamu/contracts";
import { Columns2, Rows2, WrapText } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { getCheckpointDiff } from "@/agent/client";
import { Button } from "@/components/Button";
import { WorkspaceFileIcon } from "@/components/file-icon";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogTitle,
} from "@/components/Overlays";
import { StatusBadge } from "@/components/StatusBadge";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { extractErrorMessage } from "@/i18n";
import { cn } from "@/lib/utils";
import { CheckpointDiffContent } from "./CheckpointDiffContent";
import {
  classifyCheckpointDiff,
  getCheckpointFileKindBadge,
  splitCheckpointPath,
} from "./checkpointModel";

export interface CheckpointDiffDialogBodyProps {
  file: CheckpointFileSummary;
  diff: CheckpointDiffResult | null;
  loading: boolean;
  error: string | null;
  diffStyle: "unified" | "split";
  wrapLines: boolean;
  onDiffStyleChange: (style: "unified" | "split") => void;
  onToggleWrapLines: () => void;
  onRetry: () => void;
  onClose: () => void;
}

export interface CheckpointDiffDialogProps {
  open: boolean;
  threadId: string;
  turnId: string;
  file: CheckpointFileSummary | null;
  onOpenChange: (open: boolean) => void;
}

// Fetches one file's bounded `before -> after` turn checkpoint diff via the runtime transport seam.
export function fetchTurnCheckpointDiff(params: {
  threadId: string;
  turnId: string;
  path: string;
}): Promise<CheckpointDiffResult> {
  return getCheckpointDiff({
    threadId: params.threadId,
    turnId: params.turnId,
    mode: "turn",
    scope: "turn",
    path: params.path,
  });
}

// Renders the toolbar controls for switching unified/split diff layout and line wrapping.
function CheckpointDiffToolbar({
  showLayoutToggle,
  showWrapToggle,
  highLineMode,
  diffStyle,
  wrapLines,
  onDiffStyleChange,
  onToggleWrapLines,
}: {
  showLayoutToggle: boolean;
  showWrapToggle: boolean;
  highLineMode: boolean;
  diffStyle: "unified" | "split";
  wrapLines: boolean;
  onDiffStyleChange: (style: "unified" | "split") => void;
  onToggleWrapLines: () => void;
}) {
  const { t } = useTranslation();
  if (!showLayoutToggle && !showWrapToggle && !highLineMode) return null;

  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {highLineMode && (
        <StatusBadge tone="neutral" className="font-normal">
          {t("checkpoints.diffHighLineBadge")}
        </StatusBadge>
      )}
      {showLayoutToggle && (
        <ToggleGroup
          data-testid="checkpoint-diff-style-toggle"
          value={[diffStyle]}
          onValueChange={(next) => {
            const chosen = next[0];
            if (chosen === "unified" || chosen === "split") {
              onDiffStyleChange(chosen);
            }
          }}
          spacing={0}
          className="rounded-lg border border-border-subtle bg-surface p-0.5"
        >
          <ToggleGroupItem
            value="unified"
            aria-label={t("checkpoints.diffStyleUnified")}
            className={cn(
              "h-6 gap-1 rounded-md px-2 text-ui-xs font-medium text-muted-foreground hover:text-foreground",
              diffStyle === "unified" && "bg-selected text-foreground",
            )}
          >
            <Rows2 className="size-3" />
            <span>{t("checkpoints.diffStyleUnified")}</span>
          </ToggleGroupItem>
          <ToggleGroupItem
            value="split"
            aria-label={t("checkpoints.diffStyleSplit")}
            className={cn(
              "h-6 gap-1 rounded-md px-2 text-ui-xs font-medium text-muted-foreground hover:text-foreground",
              diffStyle === "split" && "bg-selected text-foreground",
            )}
          >
            <Columns2 className="size-3" />
            <span>{t("checkpoints.diffStyleSplit")}</span>
          </ToggleGroupItem>
        </ToggleGroup>
      )}
      {showWrapToggle && (
        <Button
          type="button"
          variant={wrapLines ? "secondary" : "ghost"}
          size="xs"
          aria-pressed={wrapLines}
          data-testid="checkpoint-diff-wrap-toggle"
          onClick={onToggleWrapLines}
          className="gap-1"
        >
          <WrapText className="size-3" />
          <span>{t("checkpoints.diffWrapLines")}</span>
        </Button>
      )}
    </div>
  );
}

// Renders the diff dialog header with file icon, path, change stats, and layout/wrap toolbar.
function CheckpointDiffHeader({
  file,
  fileName,
  parentDir,
  classified,
  diffStyle,
  wrapLines,
  onDiffStyleChange,
  onToggleWrapLines,
}: {
  file: CheckpointFileSummary;
  fileName: string;
  parentDir: string | null;
  classified: ReturnType<typeof classifyCheckpointDiff> | null;
  diffStyle: "unified" | "split";
  wrapLines: boolean;
  onDiffStyleChange: (style: "unified" | "split") => void;
  onToggleWrapLines: () => void;
}) {
  const { t } = useTranslation();
  const kindBadge = getCheckpointFileKindBadge(file.kind);
  const showLayoutToggle = classified?.kind === "code_diff";
  const showWrapToggle =
    classified?.kind === "code_diff" ||
    classified?.kind === "raw_fallback" ||
    classified?.kind === "truncated";

  return (
    <DialogHeader className="shrink-0 gap-1 border-b border-border-subtle px-5 py-4 pr-12">
      <div className="flex min-w-0 items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <WorkspaceFileIcon
            name={fileName}
            kind="file"
            className="size-4 shrink-0"
          />
          <AppDialogTitle className="truncate text-ui-lg font-semibold">
            {fileName}
          </AppDialogTitle>
          {parentDir && (
            <span className="min-w-0 truncate font-mono text-ui-xs text-muted-foreground">
              {parentDir}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2 font-mono text-ui-xs tabular-nums">
          <span
            title={t(kindBadge.labelKey)}
            className={cn("font-semibold", kindBadge.colorClass)}
          >
            {kindBadge.letter}
          </span>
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
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <AppDialogDescription className="truncate">
          {file.oldPath
            ? `${t("checkpoints.diffDialogDescription")} · ${t("checkpoints.renamedFrom", { oldPath: file.oldPath })}`
            : t("checkpoints.diffDialogDescription")}
        </AppDialogDescription>
        <CheckpointDiffToolbar
          showLayoutToggle={showLayoutToggle}
          showWrapToggle={showWrapToggle}
          highLineMode={Boolean(
            classified?.kind === "code_diff" && classified.highLineMode,
          )}
          diffStyle={diffStyle}
          wrapLines={wrapLines}
          onDiffStyleChange={onDiffStyleChange}
          onToggleWrapLines={onToggleWrapLines}
        />
      </div>
    </DialogHeader>
  );
}

// Pure dialog body for reviewing one turn checkpoint file diff, exported for deterministic unit/SSR testing.
export function CheckpointDiffDialogBody({
  file,
  diff,
  loading,
  error,
  diffStyle,
  wrapLines,
  onDiffStyleChange,
  onToggleWrapLines,
  onRetry,
  onClose,
}: CheckpointDiffDialogBodyProps) {
  const { t } = useTranslation();
  const { fileName, parentDir } = splitCheckpointPath(file.path);
  const classified = useMemo(
    () =>
      diff && !loading && !error ? classifyCheckpointDiff(diff, file) : null,
    [diff, error, file, loading],
  );

  return (
    <div
      data-testid="checkpoint-diff-dialog-body"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <CheckpointDiffHeader
        file={file}
        fileName={fileName}
        parentDir={parentDir}
        classified={classified}
        diffStyle={diffStyle}
        wrapLines={wrapLines}
        onDiffStyleChange={onDiffStyleChange}
        onToggleWrapLines={onToggleWrapLines}
      />

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
        <CheckpointDiffContent
          fileName={fileName}
          file={file}
          diff={diff}
          loading={loading}
          error={error}
          diffStyle={diffStyle}
          wrapLines={wrapLines}
          variant="dialog"
          testIdPrefix="checkpoint-diff"
          onRetry={onRetry}
        />
      </div>

      <div className="flex shrink-0 items-center justify-end border-t border-border-subtle bg-panel px-5 py-3">
        <Button type="button" variant="outline" size="sm" onClick={onClose}>
          {t("checkpoints.diffClose")}
        </Button>
      </div>
    </div>
  );
}

// Controlled modal dialog fetching and rendering a single file's turn checkpoint diff on demand.
export function CheckpointDiffDialog({
  open,
  threadId,
  turnId,
  file,
  onOpenChange,
}: CheckpointDiffDialogProps) {
  const { t } = useTranslation();
  const [diff, setDiff] = useState<CheckpointDiffResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [diffStyle, setDiffStyle] = useState<"unified" | "split">("unified");
  const [wrapLines, setWrapLines] = useState(false);
  const requestIdRef = useRef(0);

  const filePath = file?.path ?? null;
  const isBinary = file?.isBinary ?? false;

  const loadDiff = useCallback(() => {
    if (!open || !filePath) return;
    requestIdRef.current += 1;
    const activeRequestId = requestIdRef.current;

    if (isBinary) {
      setLoading(false);
      setError(null);
      setDiff({
        threadId,
        turnId,
        mode: "turn",
        path: filePath,
        diff: "",
        truncated: false,
        totalBytes: 0,
      });
      return;
    }

    setLoading(true);
    setError(null);
    setDiff(null);

    void fetchTurnCheckpointDiff({ threadId, turnId, path: filePath }).then(
      (result) => {
        if (requestIdRef.current !== activeRequestId) return;
        setDiff(result);
        setLoading(false);
      },
      (loadError: unknown) => {
        if (requestIdRef.current !== activeRequestId) return;
        setError(extractErrorMessage(loadError) ?? String(loadError));
        setLoading(false);
      },
    );
  }, [filePath, isBinary, open, threadId, turnId]);

  useEffect(() => {
    loadDiff();
    return () => {
      requestIdRef.current += 1;
    };
  }, [loadDiff]);

  const handleRetry = useCallback(() => {
    loadDiff();
  }, [loadDiff]);

  if (!file) return null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <AppDialogContent
        aria-label={t("checkpoints.diffDialogAriaLabel", { path: file.path })}
        className="flex h-[min(80vh,46rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl"
      >
        <CheckpointDiffDialogBody
          file={file}
          diff={diff}
          loading={loading}
          error={error}
          diffStyle={diffStyle}
          wrapLines={wrapLines}
          onDiffStyleChange={setDiffStyle}
          onToggleWrapLines={() => setWrapLines((prev) => !prev)}
          onRetry={handleRetry}
          onClose={() => onOpenChange(false)}
        />
      </AppDialogContent>
    </Dialog>
  );
}
