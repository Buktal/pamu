/**
 * Right-pane single-file turn checkpoint diff viewer powered by the unified `@pierre/diffs`
 * `<CodeView>`. Fetches bounded (`<= 8 MiB`) turn diffs via `agent_get_checkpoint_diff(mode: "turn")`
 * and supports unified/split toggling, line wrap, and converged `OpenSplitButton` source actions.
 */
import type {
  CheckpointDiffResult,
  CheckpointFileSummary,
} from "@pamu/contracts";
import type { DiffLineAnnotation, SelectedLineRange } from "@pierre/diffs";
import type { CodeViewHandle } from "@pierre/diffs/react";
import { cn } from "cn";
import {
  Code2,
  Columns2,
  Copy,
  ExternalLink,
  FolderOpen,
  Globe,
  Rows3,
  WrapText,
} from "lucide-react";
import {
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { getCheckpointDiff } from "@/agent/client";
import { openInExternalEditor, revealWorkspacePath } from "@/agent/shell";
import { Button } from "@/components/Button";
import {
  type CodeViewDiffAnnotation,
  DiffLineCommentTrigger,
  DiffLinePickerDialog,
  DiffReviewBar,
  renderDiffCommentAnnotation,
  useDiffLineComments,
} from "@/components/code-view";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { openWorkspaceHtmlInBrowser } from "@/components/markdown";
import {
  OpenSplitButton,
  type OpenSplitButtonMenuItem,
} from "@/components/open-split-button";
import { SegmentedControl } from "@/components/SegmentedControl";
import { StatusBadge } from "@/components/StatusBadge";
import { extractErrorMessage } from "@/i18n";
import { isHtmlWorkspacePath } from "@/lib/browser-preview";
import { writeClipboardText } from "@/lib/clipboard";
import {
  type ExecutionRootContext,
  resolveRevealInFileManagerKey,
} from "@/lib/executionRoot";
import { appToast, type DiffSidePaneTab, useSettingsStore } from "@/state";
import { CheckpointDiffContent } from "./CheckpointDiffContent";
import {
  classifyCheckpointDiff,
  getCheckpointFileKindBadge,
  splitCheckpointPath,
} from "./checkpointModel";

export interface CheckpointDiffPaneBodyProps {
  rootKey?: string | null;
  paneRef?: RefObject<HTMLElement | null>;
  file: CheckpointFileSummary;
  diff: CheckpointDiffResult | null;
  loading: boolean;
  error: string | null;
  diffStyle: "unified" | "split";
  wrapLines: boolean;
  submittingDiffReview?: boolean;
  onSubmitDiffReview?: () => void;
  openMenuItems?: readonly OpenSplitButtonMenuItem[];
  onPrimaryOpen?: () => void;
  onDiffStyleChange: (style: "unified" | "split") => void;
  onToggleWrapLines: () => void;
  onRetry: () => void;
  diffAnnotations?: readonly DiffLineAnnotation<CodeViewDiffAnnotation>[];
  renderDiffAnnotation?: (
    annotation: DiffLineAnnotation<CodeViewDiffAnnotation>,
  ) => ReactNode;
  selectedLineRange?: SelectedLineRange | null;
  enableLineComments?: boolean;
  onDiffLineCommentTrigger?: (range: SelectedLineRange) => void;
  onOpenLineCommentPicker?: (invoker?: HTMLElement | null) => void;
  codeViewerRef?: Ref<
    CodeViewHandle<CodeViewDiffAnnotation | undefined, undefined>
  >;
  reviewBar?: ReactNode;
  linePickerDialog?: ReactNode;
}

export interface CheckpointDiffPaneProps {
  tab: DiffSidePaneTab;
  executionRoot?: ExecutionRootContext | null;
  submittingDiffReview?: boolean;
  onSubmitDiffReview?: () => void;
  onOpenSource?: (relativePath: string) => void;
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

// Renders the compact toolbar header for a right-pane checkpoint diff tab.
function CheckpointDiffPaneHeader({
  file,
  fileName,
  parentDir,
  classified,
  diffStyle,
  wrapLines,
  lineCommentsEnabled = false,
  onOpenLineCommentPicker,
  openMenuItems,
  onPrimaryOpen,
  onDiffStyleChange,
  onToggleWrapLines,
}: {
  file: CheckpointFileSummary;
  fileName: string;
  parentDir: string | null;
  classified: ReturnType<typeof classifyCheckpointDiff> | null;
  diffStyle: "unified" | "split";
  wrapLines: boolean;
  lineCommentsEnabled?: boolean;
  onOpenLineCommentPicker?: (invoker?: HTMLElement | null) => void;
  openMenuItems?: readonly OpenSplitButtonMenuItem[];
  onPrimaryOpen?: () => void;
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
  const highLineMode = Boolean(
    classified?.kind === "code_diff" && classified.highLineMode,
  );

  return (
    <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-2.5">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <WorkspaceFileIcon
          name={fileName}
          kind="file"
          className="size-4 shrink-0"
        />
        <span className="truncate text-sm font-medium text-foreground">
          {fileName}
        </span>
        {parentDir && (
          <span className="min-w-0 truncate font-mono text-xs text-subtle-foreground">
            {parentDir}
          </span>
        )}
        <span
          title={t(kindBadge.labelKey)}
          className={cn(
            "shrink-0 font-mono text-xs font-semibold",
            kindBadge.colorClass,
          )}
        >
          {kindBadge.letter}
        </span>
        <span className="inline-flex shrink-0 items-center gap-1 font-mono text-xs tabular-nums">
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

      <div className="flex shrink-0 items-center gap-1.5">
        {lineCommentsEnabled && onOpenLineCommentPicker && (
          <DiffLineCommentTrigger
            size="xs"
            onClick={onOpenLineCommentPicker}
            testId="checkpoint-diff-add-comment"
          />
        )}
        {highLineMode && (
          <StatusBadge tone="neutral" className="font-normal">
            {t("checkpoints.diffHighLineBadge")}
          </StatusBadge>
        )}
        {showLayoutToggle && (
          <SegmentedControl
            value={diffStyle}
            onValueChange={onDiffStyleChange}
            size="xs"
            testId="checkpoint-diff-style-toggle"
            ariaLabel={t("checkpoints.diffDialogDescription")}
            options={[
              {
                value: "unified",
                label: t("checkpoints.diffStyleUnified"),
                ariaLabel: t("checkpoints.diffStyleUnified"),
                icon: <Rows3 />,
              },
              {
                value: "split",
                label: t("checkpoints.diffStyleSplit"),
                ariaLabel: t("checkpoints.diffStyleSplit"),
                icon: <Columns2 />,
              },
            ]}
          />
        )}
        {showWrapToggle && (
          <Button
            type="button"
            variant={wrapLines ? "secondary" : "ghost"}
            size="icon-sm"
            aria-label={t("checkpoints.diffWrapLines")}
            aria-pressed={wrapLines}
            data-testid="checkpoint-diff-wrap-toggle"
            onClick={onToggleWrapLines}
          >
            <WrapText />
          </Button>
        )}
        {openMenuItems && openMenuItems.length > 0 && (
          <OpenSplitButton
            label={t("previewCards.openAction")}
            items={openMenuItems}
            primaryAction={onPrimaryOpen}
            primaryDisabled={!onPrimaryOpen}
            size="xs"
            menuTriggerAriaLabel={t("previewCards.moreOpenOptions")}
            testId="checkpoint-diff-open"
          />
        )}
      </div>
    </header>
  );
}

// Pure diff pane body exported for deterministic SSR and unit testing.
export function CheckpointDiffPaneBody({
  paneRef,
  file,
  diff,
  loading,
  error,
  diffStyle,
  wrapLines,
  openMenuItems,
  onPrimaryOpen,
  onDiffStyleChange,
  onToggleWrapLines,
  onRetry,
  diffAnnotations,
  renderDiffAnnotation,
  selectedLineRange,
  enableLineComments,
  onDiffLineCommentTrigger,
  onOpenLineCommentPicker,
  codeViewerRef,
  reviewBar,
  linePickerDialog,
}: CheckpointDiffPaneBodyProps) {
  const { fileName, parentDir } = splitCheckpointPath(file.path);
  const classified = useMemo(
    () =>
      diff && !loading && !error ? classifyCheckpointDiff(diff, file) : null,
    [diff, error, file, loading],
  );

  return (
    <section
      ref={paneRef}
      tabIndex={-1}
      data-testid="checkpoint-diff-pane"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background outline-none"
    >
      <CheckpointDiffPaneHeader
        file={file}
        fileName={fileName}
        parentDir={parentDir}
        classified={classified}
        diffStyle={diffStyle}
        wrapLines={wrapLines}
        lineCommentsEnabled={Boolean(enableLineComments)}
        onOpenLineCommentPicker={onOpenLineCommentPicker}
        openMenuItems={openMenuItems}
        onPrimaryOpen={onPrimaryOpen}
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
          diffAnnotations={diffAnnotations}
          renderDiffAnnotation={renderDiffAnnotation}
          selectedLineRange={selectedLineRange}
          enableLineComments={enableLineComments}
          onDiffLineCommentTrigger={onDiffLineCommentTrigger}
          codeViewerRef={codeViewerRef}
        />
      </div>
      {reviewBar}
      {linePickerDialog}
    </section>
  );
}

// Connected right-pane tab fetching and presenting a single file's turn checkpoint diff.
export function CheckpointDiffPane({
  tab,
  executionRoot = null,
  submittingDiffReview = false,
  onSubmitDiffReview,
  onOpenSource,
}: CheckpointDiffPaneProps) {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const paneRef = useRef<HTMLElement | null>(null);
  const codeViewerRef = useRef<CodeViewHandle<
    CodeViewDiffAnnotation | undefined,
    undefined
  > | null>(null);
  const [diff, setDiff] = useState<CheckpointDiffResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [diffStyle, setDiffStyle] = useState<"unified" | "split">("unified");
  const [wrapLines, setWrapLines] = useState(false);
  const requestIdRef = useRef(0);

  const filePath = tab.file.path;
  const isBinary = tab.file.isBinary;
  const isDeleted = tab.file.kind === "deleted";
  const isHtml = isHtmlWorkspacePath(filePath);

  const loadDiff = useCallback(() => {
    requestIdRef.current += 1;
    const activeRequestId = requestIdRef.current;

    if (isBinary) {
      setLoading(false);
      setError(null);
      setDiff({
        threadId: tab.threadId,
        turnId: tab.turnId,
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

    void fetchTurnCheckpointDiff({
      threadId: tab.threadId,
      turnId: tab.turnId,
      path: filePath,
    }).then(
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
  }, [filePath, isBinary, tab.threadId, tab.turnId]);

  useEffect(() => {
    loadDiff();
    return () => {
      requestIdRef.current += 1;
    };
  }, [loadDiff]);

  const openMenuItems = useMemo<OpenSplitButtonMenuItem[]>(() => {
    const items: OpenSplitButtonMenuItem[] = [];
    // Keeps `view-source` ahead of `preview-html` because checkpoint diff tabs inspect source changes by default.
    if (!isDeleted && onOpenSource) {
      items.push({
        id: "view-source",
        label: t("markdown.viewSource"),
        icon: <Code2 />,
        onSelect: () => onOpenSource(filePath),
      });
    }
    if (!isDeleted && executionRoot && isHtml) {
      items.push({
        id: "preview-html",
        label: t("markdown.previewHtmlInBrowser"),
        icon: <Globe />,
        onSelect: () =>
          openWorkspaceHtmlInBrowser({
            workspaceId: executionRoot.workspaceId,
            relativePath: filePath,
            worktreePath: executionRoot.worktreePath,
          }),
      });
    }
    if (!isDeleted && executionRoot) {
      items.push({
        id: "open-external",
        label: t("markdown.openInExternalEditor"),
        icon: <ExternalLink />,
        separatorBefore: items.length > 0,
        onSelect: () => {
          void openInExternalEditor({
            workspaceId: executionRoot.workspaceId,
            worktreePath: executionRoot.worktreePath,
            relativePath: filePath,
          }).catch((err) => {
            appToast.errorFromUnknown(err, "errors.openExternalEditorFailed");
          });
        },
      });
      items.push({
        id: "reveal",
        label: t(resolveRevealInFileManagerKey(platform)),
        icon: <FolderOpen />,
        onSelect: () => {
          void revealWorkspacePath({
            workspaceId: executionRoot.workspaceId,
            worktreePath: executionRoot.worktreePath,
            relativePath: filePath,
          }).catch((err) => {
            appToast.errorFromUnknown(err, "errors.revealPathFailed");
          });
        },
      });
    }
    items.push({
      id: "copy-path",
      label: t("markdown.copyRelativePath"),
      icon: <Copy />,
      separatorBefore: items.length > 0,
      onSelect: () => {
        void writeClipboardText(filePath).then((ok) => {
          if (ok) appToast.info(t("markdown.copiedRelativePath"));
        });
      },
    });
    return items;
  }, [executionRoot, filePath, isDeleted, isHtml, onOpenSource, platform, t]);

  const primaryOpen =
    !isDeleted && onOpenSource ? () => onOpenSource(filePath) : undefined;
  const classified = useMemo(
    () =>
      diff && !loading && !error
        ? classifyCheckpointDiff(diff, tab.file)
        : null,
    [diff, error, loading, tab.file],
  );
  const activeFileDiffs =
    classified?.kind === "code_diff" ? classified.fileDiffs : null;
  const lineCommentsEnabled = Boolean(
    executionRoot?.rootKey && activeFileDiffs,
  );
  const diffComments = useDiffLineComments({
    rootKey: executionRoot?.rootKey ?? null,
    filePath,
    fileDiffs: activeFileDiffs,
    enabled: lineCommentsEnabled,
    paneRef,
    codeViewerRef,
    submitting: submittingDiffReview,
    onSubmitReview: onSubmitDiffReview,
  });
  const renderAnnotation = useCallback(
    (annotation: DiffLineAnnotation<CodeViewDiffAnnotation>) =>
      renderDiffCommentAnnotation(annotation, {
        onSave: diffComments.handleSaveComment,
        onCancel: diffComments.handleCancelComposer,
        onEdit: diffComments.handleEditComment,
        onDelete: diffComments.handleDeleteComment,
      }),
    [
      diffComments.handleCancelComposer,
      diffComments.handleDeleteComment,
      diffComments.handleEditComment,
      diffComments.handleSaveComment,
    ],
  );

  return (
    <CheckpointDiffPaneBody
      paneRef={paneRef}
      file={tab.file}
      diff={diff}
      loading={loading}
      error={error}
      diffStyle={diffStyle}
      wrapLines={wrapLines}
      openMenuItems={openMenuItems}
      onPrimaryOpen={primaryOpen}
      onDiffStyleChange={setDiffStyle}
      onToggleWrapLines={() => setWrapLines((prev) => !prev)}
      onRetry={loadDiff}
      diffAnnotations={diffComments.diffAnnotations}
      renderDiffAnnotation={renderAnnotation}
      selectedLineRange={diffComments.selectedLineRange}
      enableLineComments={lineCommentsEnabled}
      onDiffLineCommentTrigger={diffComments.handleLineCommentTrigger}
      onOpenLineCommentPicker={diffComments.openLinePicker}
      codeViewerRef={codeViewerRef}
      reviewBar={
        onSubmitDiffReview ? (
          <DiffReviewBar
            totalCount={diffComments.totalCommentCount}
            fileCount={diffComments.fileCount}
            outdatedCount={diffComments.outdatedCount}
            submitting={submittingDiffReview}
            onClear={diffComments.handleClearAll}
            onSubmit={onSubmitDiffReview}
          />
        ) : undefined
      }
      linePickerDialog={
        lineCommentsEnabled ? (
          <DiffLinePickerDialog
            open={diffComments.isLinePickerOpen}
            onOpenChange={diffComments.setLinePickerOpen}
            filePath={filePath}
            fileDiffs={activeFileDiffs}
            onConfirm={diffComments.handleLinePickerConfirm}
          />
        ) : undefined
      }
    />
  );
}
