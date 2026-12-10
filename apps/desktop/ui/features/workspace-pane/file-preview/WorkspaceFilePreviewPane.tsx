/**
 * Execution-root read-only file tabs with code, Markdown, SVG, and image previews.
 * Shares bounded preview state with filesystem synchronization while retaining local image dimensions.
 */
import { FileCode2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { StoreApi, UseBoundStore } from "zustand";
import { EmptyState } from "@/components/EmptyState";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import { FileTreeToggleButton } from "../file-tree/FileTreeToggleButton";
import { useWorkspacePathActions } from "../useWorkspacePathActions";
import {
  classifyWorkspaceFilePreview,
  splitBreadcrumbSegments,
} from "./filePreviewModel";
import {
  getExecutionRootFilePreviewSlice,
  useWorkspaceFilePreviewStore,
  type WorkspaceFilePreviewStoreState,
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

// Mounts one execution root's persistent tab strip and active read-only preview.
export function WorkspaceFilePreviewPane({
  executionRoot,
  previewStore = useWorkspaceFilePreviewStore,
  onNotice,
  onError,
}: WorkspaceFilePreviewPaneProps) {
  const { t } = useTranslation();
  const byRoot = previewStore((state) => state.byRoot);
  const fileTreeCollapsed = previewStore((state) => state.fileTreeCollapsed);
  const actions = previewStore.getState();
  const { rootKey } = executionRoot;
  const slice = getExecutionRootFilePreviewSlice(byRoot, rootKey);
  const activeTab = slice.tabs.find(
    (tab) => tab.relativePath === slice.activeTabPath,
  );
  const activePath = activeTab?.relativePath ?? null;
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
  const copy = useCopyPreview(onNotice, onError);
  const paths = useWorkspacePathActions({ executionRoot, onNotice, onError });
  const toggleTree = () => actions.setFileTreeCollapsed(!fileTreeCollapsed);

  // biome-ignore lint/correctness/useExhaustiveDependencies: preview identity resets dimensions from the previous image.
  useEffect(() => {
    setImageDimensions(null);
  }, [preview, rootKey]);

  if (!activeTab || !activePath) {
    return (
      <section
        data-testid="workspace-file-preview-empty"
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
      >
        <header className="flex h-10 shrink-0 items-center border-b border-border-subtle px-2.5">
          <FileTreeToggleButton
            collapsed={fileTreeCollapsed}
            onToggle={toggleTree}
          />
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
  const segments = splitBreadcrumbSegments(activePath);
  const fileName = segments[segments.length - 1];
  const content =
    classified && "content" in classified ? classified.content : null;
  const modeToggle =
    classified?.kind === "markdown" ||
    (classified?.kind === "svg" && classified.safeDataUrl !== null);
  const codeView =
    classified?.kind === "code" ||
    (modeToggle && activeTab.viewMode === "source");
  const reveal = () => paths.revealPathInFileManager(activePath);
  const open = () => paths.openPathExternal(activePath);

  return (
    <section
      data-testid="workspace-file-preview"
      aria-label={t("files.previewAriaLabel", { path: activePath })}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
    >
      <WorkspaceFileTabBar
        tabs={slice.tabs}
        activeTabPath={activePath}
        onSelectTab={(path) => void actions.selectFileTab(rootKey, path)}
        onCloseTab={(path) => actions.closeFileTab(rootKey, path)}
      />
      <WorkspaceFilePreviewHeader
        fileName={fileName}
        segments={segments}
        fileTreeCollapsed={fileTreeCollapsed}
        onToggleFileTree={toggleTree}
        highLineMode={classified?.kind === "code" && classified.highLineMode}
        supportsModeToggle={modeToggle}
        viewMode={activeTab.viewMode}
        showingCodeView={codeView}
        wrapLines={activeTab.wrapLines}
        canCopyContent={content !== null}
        copied={copy.copied}
        onViewModeChange={(mode) =>
          actions.setTabViewMode(rootKey, activePath, mode)
        }
        onToggleWrapLines={() =>
          actions.toggleTabWrapLines(rootKey, activePath)
        }
        onCopyContent={() => {
          if (content !== null) void copy.copy(content);
        }}
        onRevealInFileManager={reveal}
        onOpenExternal={open}
      />
      <WorkspaceFilePreviewBody
        fileName={fileName}
        loading={
          activeTab.status.kind === "loading" ||
          activeTab.status.kind === "evicted"
        }
        error={
          activeTab.status.kind === "error" ? activeTab.status.error : null
        }
        classified={classified}
        viewMode={activeTab.viewMode}
        wrapLines={activeTab.wrapLines}
        imageDimensions={imageDimensions}
        onImageDimensionsChange={setImageDimensions}
        onRevealInFileManager={reveal}
        onOpenExternal={open}
        onRetry={() => void actions.refreshExecutionRoot(rootKey, [activePath])}
      />
    </section>
  );
}
