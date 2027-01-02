/**
 * Execution-root read-only file preview pane for top-level side-pane tabs.
 * Supports code, Markdown, SVG, image, and document previews plus unified inline line comments
 * and three-state review bar actions without a nested tab bar.
 */
import type { LineAnnotation } from "@pierre/diffs";
import { FileCode2 } from "lucide-react";
import { useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import {
  type CodeViewDiffAnnotation,
  DiffReviewBar,
  renderDiffCommentAnnotation,
  useDiffLineComments,
} from "@/components/code-view";
import { EmptyState } from "@/components/EmptyState";
import { openWorkspaceHtmlInBrowser } from "@/components/markdown";
import { isHtmlWorkspacePath } from "@/lib/browser-preview";
import {
  type ActivePreviewPaneModel,
  useCopyPreview,
  usePreviewPaneModel,
  type WorkspaceFilePreviewPaneProps,
} from "./useWorkspaceFilePreviewPane";
import { WorkspaceFilePreviewBody } from "./WorkspaceFilePreviewBody";
import { WorkspaceFilePreviewHeader } from "./WorkspaceFilePreviewHeader";

export type { WorkspaceFilePreviewPaneProps };

// Renders the empty preview placeholder when no file tab payload is active.
function EmptyFilePreview() {
  const { t } = useTranslation();
  return (
    <section
      data-testid="workspace-file-preview-empty"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
    >
      <EmptyState
        compact
        icon={<FileCode2 className="size-4" />}
        title={t("files.previewEmptyTitle")}
        description={t("files.previewEmptyDescription")}
        className="min-h-0 flex-1"
      />
    </section>
  );
}

// Renders the active file tab's breadcrumb header, read-only or quick-edit body, inline comments, and review bar.
function ActiveFilePreview({ model }: { model: ActivePreviewPaneModel }) {
  const { t } = useTranslation();
  const paneRef = useRef<HTMLElement | null>(null);
  const { tab, display } = model.active;
  const { rootKey, actions, classified } = model;
  const activePath = tab.relativePath;
  const copy = useCopyPreview(model.onNotice, model.onError);
  const reveal = () => model.paths.revealPathInFileManager(activePath);
  const open = () => model.paths.openPathExternal(activePath);
  const previewInBrowser = isHtmlWorkspacePath(activePath)
    ? () =>
        openWorkspaceHtmlInBrowser({
          workspaceId: model.workspaceId,
          relativePath: activePath,
          worktreePath: model.worktreePath,
          title: display.fileName,
        })
    : undefined;

  const loading =
    tab.status.kind === "loading" || tab.status.kind === "evicted";
  const error = tab.status.kind === "error" ? tab.status.error : null;
  const showingCodePreview =
    !loading &&
    !error &&
    tab.edit === null &&
    classified !== null &&
    (classified.kind === "code" ||
      (classified.kind === "markdown" && tab.viewMode !== "rendered") ||
      (classified.kind === "svg" &&
        (tab.viewMode !== "rendered" || !classified.safeDataUrl)));
  const fileContent =
    showingCodePreview && classified && "content" in classified
      ? classified.content
      : null;
  const lineCommentsEnabled = Boolean(
    showingCodePreview && fileContent !== null && rootKey,
  );

  const fileComments = useDiffLineComments({
    rootKey,
    filePath: activePath,
    fileContent,
    enabled: lineCommentsEnabled,
    paneRef,
    submitting: model.submittingDiffReview,
    onSubmitReview: model.onSubmitDiffReview,
    onQuoteSelection: model.onQuoteLineSelection,
    onAddCommentToDraft: model.onAddSingleCommentToDraft,
    onSendCommentNow: model.onSendSingleCommentNow,
  });

  const renderFileAnnotation = useCallback(
    (annotation: LineAnnotation<CodeViewDiffAnnotation>) =>
      renderDiffCommentAnnotation(annotation, {
        onSave: fileComments.handleSaveComment,
        onCancel: fileComments.handleCancelComposer,
        onEdit: fileComments.handleEditComment,
        onDelete: fileComments.handleDeleteComment,
        onQuoteSelection: fileComments.handleQuoteSelection,
        onAddToDraft: fileComments.handleAddCommentToDraft,
        onSendNow: fileComments.handleSendCommentNow,
        canSendNow: model.canSendDiffReviewNow,
      }),
    [
      fileComments.handleAddCommentToDraft,
      fileComments.handleCancelComposer,
      fileComments.handleDeleteComment,
      fileComments.handleEditComment,
      fileComments.handleQuoteSelection,
      fileComments.handleSaveComment,
      fileComments.handleSendCommentNow,
      model.canSendDiffReviewNow,
    ],
  );

  const commentSelectedLineRange = fileComments.selectedLineRange
    ? {
        start: fileComments.selectedLineRange.start,
        end: fileComments.selectedLineRange.end,
      }
    : null;

  return (
    <section
      ref={paneRef}
      tabIndex={-1}
      data-testid="workspace-file-preview"
      aria-label={t("files.previewAriaLabel", { path: activePath })}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background outline-none"
    >
      <WorkspaceFilePreviewHeader
        fileName={display.fileName}
        segments={display.segments}
        highLineMode={classified?.kind === "code" && classified.highLineMode}
        supportsModeToggle={display.modeToggle}
        viewMode={tab.viewMode}
        showingCodeView={display.codeView}
        wrapLines={tab.wrapLines}
        canCopyContent={display.content !== null}
        copied={copy.copied}
        canEdit={model.canEdit}
        editDisabledReason={model.editDisabledReason}
        isEditing={tab.edit !== null}
        isDirty={model.isDirty}
        isSaving={Boolean(tab.edit?.saving)}
        hasConflict={Boolean(tab.edit?.conflict)}
        onViewModeChange={(mode) =>
          actions.setTabViewMode(rootKey, activePath, mode)
        }
        onToggleWrapLines={() =>
          actions.toggleTabWrapLines(rootKey, activePath)
        }
        onCopyContent={() => {
          if (display.content !== null) void copy.copy(display.content);
        }}
        onEnterEdit={() => actions.enterEditMode(rootKey, activePath)}
        onSave={() => void model.saveEdit(false)}
        onCancelEdit={model.requestCancelEdit}
        onPreviewInBrowser={previewInBrowser}
        onRevealInFileManager={reveal}
        onOpenExternal={open}
      />
      <WorkspaceFilePreviewBody
        fileName={display.fileName}
        loading={loading}
        error={error}
        classified={classified}
        viewMode={tab.viewMode}
        wrapLines={tab.wrapLines}
        editState={tab.edit}
        targetLine={tab.targetLine ?? null}
        reviewComment={tab.reviewComment ?? null}
        onDismissReviewComment={() =>
          actions.clearTabReviewComment(rootKey, activePath)
        }
        fileAnnotations={fileComments.fileAnnotations}
        renderFileAnnotation={renderFileAnnotation}
        commentSelectedLineRange={commentSelectedLineRange}
        enableLineComments={lineCommentsEnabled}
        onFileLineCommentTrigger={fileComments.handleLineCommentTrigger}
        imageDimensions={model.imageDimensions}
        onImageDimensionsChange={model.setImageDimensions}
        onChangeDraft={(content) =>
          actions.updateDraftContent(rootKey, activePath, content)
        }
        onSaveEdit={() => void model.saveEdit(false)}
        onOverwriteEdit={() => void model.saveEdit(true)}
        onDiscardAndReload={() =>
          void actions.discardAndReloadTab(rootKey, activePath)
        }
        onRequestCancelEdit={model.requestCancelEdit}
        onRevealInFileManager={reveal}
        onOpenExternal={open}
        onRetry={() => void actions.refreshExecutionRoot(rootKey, [activePath])}
      />
      {(model.onSubmitDiffReview || model.onAddDiffReviewToDraft) && (
        <DiffReviewBar
          totalCount={fileComments.totalCommentCount}
          fileCount={fileComments.fileCount}
          outdatedCount={fileComments.outdatedCount}
          submitting={model.submittingDiffReview}
          canSendNow={
            Boolean(model.onSubmitDiffReview) && model.canSendDiffReviewNow
          }
          onClear={fileComments.handleClearAll}
          onAddToDraft={model.onAddDiffReviewToDraft}
          onSubmit={model.onSubmitDiffReview ?? (() => {})}
        />
      )}
      <ConfirmDialog
        open={model.discardConfirmOpen}
        onOpenChange={model.setDiscardConfirmOpen}
        tone="warning"
        contentTestId="file-preview-discard-dialog"
        title={t("files.discardChangesTitle")}
        description={t("files.discardChangesDescription", {
          name: display.fileName,
        })}
        footer={
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => model.setDiscardConfirmOpen(false)}
            >
              {t("files.keepEditing")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid="file-preview-discard-confirm"
              onClick={model.confirmDiscardEdit}
            >
              {t("files.discardChangesConfirm")}
            </Button>
          </>
        }
      />
    </section>
  );
}

// Mounts one top-level read-only file preview tab inside the right side pane.
export function WorkspaceFilePreviewPane(props: WorkspaceFilePreviewPaneProps) {
  const model = usePreviewPaneModel(props);
  if (!model.active) return <EmptyFilePreview />;
  return (
    <ActiveFilePreview
      key={`${model.rootKey}:${model.active.tab.relativePath}`}
      model={{ ...model, active: model.active }}
    />
  );
}
