/**
 * Execution-root read-only file tabs with code, Markdown, SVG, and image previews.
 * Shares bounded preview state with filesystem synchronization while retaining local image dimensions.
 */
import { FileCode2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { StoreApi, UseBoundStore } from "zustand";
import { EmptyState } from "@/components/EmptyState";
import { FileTreeToggleButton } from "@/features/workspace/file-tree/FileTreeToggleButton";
import { useWorkspacePathActions } from "@/features/workspace/pane/useWorkspacePathActions";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import {
  classifyWorkspaceFilePreview,
  splitBreadcrumbSegments,
} from "./filePreviewModel";
import {
  getExecutionRootFilePreviewSlice,
  useWorkspaceFilePreviewStore,
  type WorkspaceFilePreviewStoreState,
  type WorkspaceFilePreviewTab,
} from "./filePreviewStore";
import { WorkspaceFilePreviewBody } from "./WorkspaceFilePreviewBody";
import { WorkspaceFilePreviewHeader } from "./WorkspaceFilePreviewHeader";
import { WorkspaceFileTabBar } from "./WorkspaceFileTabBar";

export interface WorkspaceFilePreviewPaneProps {
  executionRoot: ExecutionRootContext;
  previewStore?: UseBoundStore<StoreApi<WorkspaceFilePreviewStoreState>>;
  onNotice?: (message: string) => void;
  onError?: (message: string) => void;
}

// Retains copy feedback briefly and clears its timer when the preview pane unmounts.
function useCopyPreview(
  onNotice?: (message: string) => void,
  onError?: (message: string) => void,
) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  return {
    copied,
    copy: async (content: string) => {
      try {
        await navigator.clipboard.writeText(content);
        setCopied(true);
        onNotice?.(t("files.copiedContent"));
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), 1_500);
      } catch {
        onError?.(t("files.copyFailed"));
      }
    },
  };
}

// Derives display controls from the current preview without storing redundant metadata.
function describeActivePreview(
  tab: WorkspaceFilePreviewTab,
  classified: ReturnType<typeof classifyWorkspaceFilePreview> | null,
) {
  const segments = splitBreadcrumbSegments(tab.relativePath);
  return {
    segments,
    fileName: segments[segments.length - 1],
    content: classified && "content" in classified ? classified.content : null,
    modeToggle:
      (classified?.kind === "markdown" && !classified.truncated) ||
      (classified?.kind === "svg" && classified.safeDataUrl !== null),
    codeView:
      classified?.kind === "code" ||
      ((classified?.kind === "markdown" || classified?.kind === "svg") &&
        tab.viewMode === "source"),
  };
}

// Binds shared preview state and root-scoped path actions to local image dimensions.
function usePreviewPaneModel({
  executionRoot,
  previewStore = useWorkspaceFilePreviewStore,
  onNotice,
  onError,
}: WorkspaceFilePreviewPaneProps) {
  const byRoot = previewStore((state) => state.byRoot);
  const fileTreeCollapsed = previewStore((state) => state.fileTreeCollapsed);
  const actions = previewStore.getState();
  const { rootKey } = executionRoot;
  const slice = getExecutionRootFilePreviewSlice(byRoot, rootKey);
  const activeTab = slice.tabs.find(
    (tab) => tab.relativePath === slice.activeTabPath,
  );
  const preview =
    activeTab?.status.kind === "ready" ? activeTab.status.preview : null;
  const classified = useMemo(
    () => (preview ? classifyWorkspaceFilePreview(preview) : null),
    [preview],
  );
  const [imageDimensions, setImageDimensions] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const paths = useWorkspacePathActions({ executionRoot, onNotice, onError });
  const toggleTree = () => actions.setFileTreeCollapsed(!fileTreeCollapsed);

  // biome-ignore lint/correctness/useExhaustiveDependencies: preview identity resets dimensions from the previous image.
  useEffect(() => {
    setImageDimensions(null);
  }, [preview, rootKey]);

  return {
    rootKey,
    slice,
    actions,
    classified,
    fileTreeCollapsed,
    toggleTree,
    paths,
    imageDimensions,
    setImageDimensions,
    onNotice,
    onError,
    active: activeTab
      ? {
          tab: activeTab,
          display: describeActivePreview(activeTab, classified),
        }
      : null,
  };
}

type PreviewPaneModel = ReturnType<typeof usePreviewPaneModel>;
type ActivePreviewPaneModel = PreviewPaneModel & {
  active: NonNullable<PreviewPaneModel["active"]>;
};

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
