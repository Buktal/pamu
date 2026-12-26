/**
 * Execution-root read-only file tabs with code, Markdown, SVG, and image previews.
 * Shares bounded preview state with filesystem synchronization while retaining local image dimensions.
 */
import { FileCode2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { EmptyState } from "@/components/EmptyState";
import { openWorkspaceHtmlInBrowser } from "@/components/markdown/links/workspaceLinkOpener";
import { FileTreeToggleButton } from "@/features/workspace/file-tree/FileTreeToggleButton";
import { isHtmlWorkspacePath } from "@/lib/browser-preview";
import {
  type ActivePreviewPaneModel,
  useCopyPreview,
  usePreviewPaneModel,
  type WorkspaceFilePreviewPaneProps,
} from "./useWorkspaceFilePreviewPane";
import { WorkspaceFilePreviewBody } from "./WorkspaceFilePreviewBody";
import { WorkspaceFilePreviewHeader } from "./WorkspaceFilePreviewHeader";
import { WorkspaceFileTabBar } from "./WorkspaceFileTabBar";

export type { WorkspaceFilePreviewPaneProps };

// Renders the empty preview selection with its file-tree control.
function EmptyFilePreview({
  collapsed,
  onToggle,
}: {
  collapsed: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  return (
    <section
      data-testid="workspace-file-preview-empty"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
    >
      <header className="flex h-10 shrink-0 items-center border-b border-border-subtle px-2.5">
        <FileTreeToggleButton collapsed={collapsed} onToggle={onToggle} />
      </header>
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

// Renders the active tab's read-only controls and body with file-scoped copy feedback.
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
      <WorkspaceFileTabBar
        tabs={model.slice.tabs}
        activeTabPath={activePath}
        onSelectTab={(path) => void actions.selectFileTab(rootKey, path)}
        onCloseTab={(path) => actions.closeFileTab(rootKey, path)}
      />
      <WorkspaceFilePreviewHeader
        fileName={display.fileName}
        segments={display.segments}
        fileTreeCollapsed={model.fileTreeCollapsed}
        onToggleFileTree={model.toggleTree}
        highLineMode={classified?.kind === "code" && classified.highLineMode}
        supportsModeToggle={display.modeToggle}
        viewMode={tab.viewMode}
        showingCodeView={display.codeView}
        wrapLines={tab.wrapLines}
        canCopyContent={display.content !== null}
        copied={copy.copied}
        onViewModeChange={(mode) =>
          actions.setTabViewMode(rootKey, activePath, mode)
        }
        onToggleWrapLines={() =>
          actions.toggleTabWrapLines(rootKey, activePath)
        }
        onCopyContent={() => {
          if (display.content !== null) void copy.copy(display.content);
        }}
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
        targetLine={tab.targetLine ?? null}
        reviewComment={tab.reviewComment ?? null}
        onDismissReviewComment={() =>
          actions.clearTabReviewComment(rootKey, activePath)
        }
        imageDimensions={model.imageDimensions}
        onImageDimensionsChange={model.setImageDimensions}
        onRevealInFileManager={reveal}
        onOpenExternal={open}
        onRetry={() => void actions.refreshExecutionRoot(rootKey, [activePath])}
      />
    </section>
  );
}

// Mounts one execution root's persistent tab strip and active read-only preview.
export function WorkspaceFilePreviewPane(props: WorkspaceFilePreviewPaneProps) {
  const model = usePreviewPaneModel(props);
  if (!model.active)
    return (
      <EmptyFilePreview
        collapsed={model.fileTreeCollapsed}
        onToggle={model.toggleTree}
      />
    );
  return (
    <ActiveFilePreview
      key={`${model.rootKey}:${model.active.tab.relativePath}`}
      model={{ ...model, active: model.active }}
    />
  );
}
