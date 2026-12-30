/**
 * Execution-root read-only file preview pane for top-level side-pane tabs.
 * Supports code, Markdown, SVG, image, and document previews without a nested tab bar.
 */
import { FileCode2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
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

// Renders the active file tab's breadcrumb header, read-only or quick-edit body, and discard prompt.
function ActiveFilePreview({ model }: { model: ActivePreviewPaneModel }) {
  const { t } = useTranslation();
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

  return (
    <section
      data-testid="workspace-file-preview"
      aria-label={t("files.previewAriaLabel", { path: activePath })}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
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
        loading={tab.status.kind === "loading" || tab.status.kind === "evicted"}
        error={tab.status.kind === "error" ? tab.status.error : null}
        classified={classified}
        viewMode={tab.viewMode}
        wrapLines={tab.wrapLines}
        editState={tab.edit}
        targetLine={tab.targetLine ?? null}
        reviewComment={tab.reviewComment ?? null}
        onDismissReviewComment={() =>
          actions.clearTabReviewComment(rootKey, activePath)
        }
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
