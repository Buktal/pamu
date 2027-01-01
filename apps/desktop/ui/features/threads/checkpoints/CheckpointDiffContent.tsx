/**
 * Shared diff content presentation component and IEC byte-size formatter used by both
 * `CheckpointDiffDialog` and `CheckpointRestoreInlineDiff`. Handles loading, retryable
 * errors, binary notices, 8 MiB truncation warnings, empty diffs, raw fallback, and `<CodeView>`.
 */
import type {
  CheckpointDiffResult,
  CheckpointFileSummary,
} from "@pamu/contracts";
import type { DiffLineAnnotation, SelectedLineRange } from "@pierre/diffs";
import { cn } from "cn";
import { AlertCircle, AlertTriangle, RefreshCw } from "lucide-react";
import { type ReactNode, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { CodeView, type CodeViewDiffAnnotation } from "@/components/code-view";
import { EmptyState } from "@/components/EmptyState";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { ScrollableRegion } from "@/components/scrollable-region";
import { formatByteSize } from "@/lib/format";
import { classifyCheckpointDiff } from "./checkpointModel";

export interface CheckpointDiffContentProps {
  fileName: string;
  file: Pick<CheckpointFileSummary, "isBinary" | "path">;
  diff: CheckpointDiffResult | null;
  loading: boolean;
  error: string | null;
  diffStyle?: "unified" | "split";
  wrapLines?: boolean;
  variant: "dialog" | "inline";
  testIdPrefix: string;
  onRetry: () => void;
  diffAnnotations?: readonly DiffLineAnnotation<CodeViewDiffAnnotation>[];
  renderDiffAnnotation?: (
    annotation: DiffLineAnnotation<CodeViewDiffAnnotation>,
  ) => ReactNode;
  selectedLineRange?: SelectedLineRange | null;
  enableLineComments?: boolean;
  onDiffLineCommentTrigger?: (range: SelectedLineRange) => void;
}

// Formats a byte count using binary IEC units (`B`, `KiB`, `MiB`) with clean integer MiB labels when exact.
export function formatCheckpointDiffBytes(bytes: number): string {
  const mib = 1024 * 1024;
  if (bytes >= mib && bytes % mib === 0) {
    return `${bytes / mib} MiB`;
  }
  return formatByteSize(bytes, { maxUnit: "M" });
}

// Renders the binary-file notice when textual diff comparison is unsupported.
function CheckpointDiffBinaryView({
  fileName,
  variant,
  testIdPrefix,
}: {
  fileName: string;
  variant: "dialog" | "inline";
  testIdPrefix: string;
}) {
  const { t } = useTranslation();
  const isDialog = variant === "dialog";
  return (
    <div
      data-testid={`${testIdPrefix}-binary`}
      className={
        isDialog
          ? "flex min-h-56 flex-1 items-center justify-center p-6"
          : "px-4 py-4"
      }
    >
      <EmptyState
        compact
        icon={
          <WorkspaceFileIcon
            name={fileName}
            kind="file"
            className={isDialog ? "size-5" : "size-4"}
          />
        }
        title={t("checkpoints.diffBinaryTitle")}
        description={t("checkpoints.diffBinaryDescription", { name: fileName })}
        className={isDialog ? "w-full max-w-md flex-none p-6" : "p-4"}
      />
    </div>
  );
}

// Renders the 8 MiB truncation warning banner and safe monospace preview for oversized diffs.
function CheckpointDiffTruncatedView({
  fileName,
  previewText,
  totalBytes,
  limitBytes,
  wrapLines,
  variant,
  testIdPrefix,
}: {
  fileName: string;
  previewText: string;
  totalBytes: number;
  limitBytes: number;
  wrapLines: boolean;
  variant: "dialog" | "inline";
  testIdPrefix: string;
}) {
  const { t } = useTranslation();
  const isDialog = variant === "dialog";
  return (
    <div
      data-testid={`${testIdPrefix}-truncated`}
      className={
        isDialog
          ? "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          : "flex flex-col"
      }
    >
      <div
        className={
          isDialog
            ? "shrink-0 border-b border-border-subtle p-3"
            : "border-b border-border-subtle p-2.5"
        }
      >
        <StatusAlert
          tone="warning"
          icon={<AlertTriangle />}
          title={t("checkpoints.diffTruncatedTitle")}
          description={t("checkpoints.diffTruncatedDescription", {
            size: formatCheckpointDiffBytes(totalBytes),
            limit: formatCheckpointDiffBytes(limitBytes),
          })}
        />
      </div>
      <ScrollableRegion
        label={t("checkpoints.diffDialogAriaLabel", { path: fileName })}
        observeDeps={[previewText, wrapLines]}
        className={
          isDialog
            ? "pamu-code-body min-h-0 flex-1 overflow-auto bg-surface-recessed px-3.5 py-2.5 font-mono text-foreground"
            : "pamu-code-body max-h-64 overflow-auto bg-surface-recessed px-3 py-2 font-mono text-foreground"
        }
      >
        <pre
          data-testid={`${testIdPrefix}-truncated-preview`}
          className={cn(
            "m-0 font-mono",
            wrapLines ? "whitespace-pre-wrap break-words" : "whitespace-pre",
          )}
        >
          {previewText}
        </pre>
      </ScrollableRegion>
    </div>
  );
}

// Renders the classified checkpoint diff body across loading, error, binary, truncated, empty, and `<CodeView>` states.
export function CheckpointDiffContent({
  fileName,
  file,
  diff,
  loading,
  error,
  diffStyle = "unified",
  wrapLines = false,
  variant,
  testIdPrefix,
  onRetry,
  diffAnnotations,
  renderDiffAnnotation,
  selectedLineRange,
  enableLineComments,
  onDiffLineCommentTrigger,
}: CheckpointDiffContentProps) {
  const { t } = useTranslation();
  const isDialog = variant === "dialog";
  const classified = useMemo(
    () => (diff ? classifyCheckpointDiff(diff, file) : null),
    [diff, file],
  );

  if (loading) {
    return (
      <div
        data-testid={`${testIdPrefix}-loading`}
        className={
          isDialog
            ? "flex min-h-56 flex-1 items-center justify-center gap-2 text-sm text-muted-foreground"
            : "flex items-center justify-center gap-2 px-4 py-6 text-sm text-muted-foreground"
        }
      >
        <AppSpinner className={isDialog ? "size-4" : "size-3.5"} />
        <span>{t("checkpoints.diffLoading")}</span>
      </div>
    );
  }

  if (error) {
    return (
      <EmptyState
        compact
        data-testid={`${testIdPrefix}-error`}
        icon={
          <AlertCircle className="size-4 text-destructive-surface-foreground" />
        }
        title={t("checkpoints.diffErrorTitle")}
        description={error}
        action={
          <Button
            type="button"
            variant="outline"
            size={isDialog ? "sm" : "xs"}
            data-testid={`${testIdPrefix}-retry`}
            onClick={onRetry}
          >
            <RefreshCw />
            <span>{t("checkpoints.diffRetry")}</span>
          </Button>
        }
        className={isDialog ? "min-h-56 flex-1" : "py-5"}
      />
    );
  }

  if (!classified) return null;
  if (classified.kind === "binary") {
    return (
      <CheckpointDiffBinaryView
        fileName={fileName}
        variant={variant}
        testIdPrefix={testIdPrefix}
      />
    );
  }
  if (classified.kind === "truncated") {
    return (
      <CheckpointDiffTruncatedView
        fileName={fileName}
        previewText={classified.previewText}
        totalBytes={classified.totalBytes}
        limitBytes={classified.limitBytes}
        wrapLines={wrapLines}
        variant={variant}
        testIdPrefix={testIdPrefix}
      />
    );
  }
  if (classified.kind === "empty") {
    return (
      <EmptyState
        compact
        data-testid={`${testIdPrefix}-empty`}
        title={t("checkpoints.diffEmptyTitle")}
        description={t("checkpoints.diffEmptyDescription")}
        className={isDialog ? "min-h-56 flex-1" : "py-5"}
      />
    );
  }

  const isCodeDiff = classified.kind === "code_diff";
  const codeView = (
    <CodeView
      type="diff"
      fileDiffs={isCodeDiff ? classified.fileDiffs : undefined}
      patch={isCodeDiff ? classified.rawPatch : classified.text}
      diffStyle={diffStyle}
      wrapLines={wrapLines}
      showFileHeader={false}
      diffAnnotations={isCodeDiff ? diffAnnotations : undefined}
      renderDiffAnnotation={isCodeDiff ? renderDiffAnnotation : undefined}
      selectedLineRange={isCodeDiff ? selectedLineRange : undefined}
      enableLineComments={isCodeDiff ? enableLineComments : false}
      onDiffLineCommentTrigger={
        isCodeDiff ? onDiffLineCommentTrigger : undefined
      }
    />
  );

  return isDialog ? (
    codeView
  ) : (
    <ScrollableRegion
      label={t("checkpoints.diffDialogAriaLabel", { path: fileName })}
      className="max-h-72 overflow-auto"
    >
      {codeView}
    </ScrollableRegion>
  );
}
