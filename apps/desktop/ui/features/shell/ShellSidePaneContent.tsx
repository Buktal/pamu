/**
 * Shell-level side-pane content assembly wiring lazy domain tab views and resolving each
 * top-level file tab against its own workspace/worktree root rather than only the active thread.
 */
import type { ProviderCapabilities, Thread } from "@pamu/contracts";
import { lazy, Suspense } from "react";
import {
  MarkdownWorkspaceContext,
  type MarkdownWorkspaceContextValue,
} from "@/components/markdown";
import { AppSpinner } from "@/components/Spinner";
import type { HeaderReservedLeftSlot } from "@/components/shell-chrome";
import { SubagentSidePaneTabIcon } from "@/features/threads/subagents/SubagentSummaryRow";
import { openWorkspaceFileTabInSidePane } from "@/features/workspace/file-preview";
import type { useWorkspaceGitSync } from "@/features/workspace/git";
import type { CodeReviewCommentTarget } from "@/lib/code-comments";
import {
  deriveCommandTargetExecutionRoot,
  type ExecutionRootContext,
} from "@/lib/executionRoot";
import { appToast, useWorkspacesQuery } from "@/state";
import { useDiffReviewSubmission } from "./useDiffReviewSubmission";

const WorkspaceSidePane = lazy(() =>
  import("@/features/workspace/pane/WorkspaceSidePane").then((m) => ({
    default: m.WorkspaceSidePane,
  })),
);
const WorkspaceFilesPane = lazy(() =>
  import("@/features/workspace/pane/WorkspaceFilesPane").then((m) => ({
    default: m.WorkspaceFilesPane,
  })),
);
const WorkspaceFilePreviewPane = lazy(() =>
  import("@/features/workspace/file-preview/WorkspaceFilePreviewPane").then(
    (m) => ({ default: m.WorkspaceFilePreviewPane }),
  ),
);
const SidePaneNewTabLauncher = lazy(() =>
  import("@/features/workspace/pane/SidePaneNewTabLauncher").then((m) => ({
    default: m.SidePaneNewTabLauncher,
  })),
);
const WorkspaceChangesPane = lazy(() =>
  import("@/features/workspace/changes/WorkspaceChangesPane").then((m) => ({
    default: m.WorkspaceChangesPane,
  })),
);
const DiffWorkerPoolProvider = lazy(() =>
  import("@/components/code-view/DiffWorkerPoolProvider").then((m) => ({
    default: m.DiffWorkerPoolProvider,
  })),
);
const SubagentDetailPane = lazy(() =>
  import("@/features/threads/subagents/SubagentDetailPane").then((m) => ({
    default: m.SubagentDetailPane,
  })),
);
const SubagentDirectoryPane = lazy(() =>
  import("@/features/threads/subagents").then((m) => ({
    default: m.SubagentDirectoryPane,
  })),
);
const CheckpointDiffPane = lazy(() =>
  import("@/features/threads/checkpoints").then((m) => ({
    default: m.CheckpointDiffPane,
  })),
);
const SideChatPane = lazy(() =>
  import("@/features/threads/side-chat").then((m) => ({
    default: m.SideChatPane,
  })),
);
const BrowserPreviewPane = lazy(() =>
  import("@/features/workspace/browser/BrowserPreviewPane").then((m) => ({
    default: m.BrowserPreviewPane,
  })),
);

// Lightweight spinner shown while a lazy-loaded side-pane tab chunk resolves.
function SidePaneChunkFallback() {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
      <AppSpinner className="size-4" />
    </div>
  );
}

export interface SidePaneCanvasContentProps {
  showRightSidePane: boolean;
  sidePaneReservedLeftSlot?: HeaderReservedLeftSlot;
  sidePaneReservedRightSlot: "none" | "toggle" | "window-controls" | "both";
  activeExecutionRoot: ExecutionRootContext | null;
  activeThread: Thread | null;
  providerCapabilitiesByInstance?: Readonly<
    Record<string, ProviderCapabilities | undefined>
  >;
  gitStatusByPath: ReturnType<typeof useWorkspaceGitSync>["gitStatusByPath"];
  sidePaneMarkdownCtx: MarkdownWorkspaceContextValue | null;
  onOpenCodeComment?: (comment: CodeReviewCommentTarget) => void;
}

// Renders the mounted right sibling side pane wired to lazy domain tab views.
export function SidePaneCanvasContent({
  showRightSidePane,
  sidePaneReservedLeftSlot = "none",
  sidePaneReservedRightSlot,
  activeExecutionRoot,
  activeThread,
  providerCapabilitiesByInstance,
  gitStatusByPath,
  sidePaneMarkdownCtx,
  onOpenCodeComment,
}: SidePaneCanvasContentProps) {
  const { workspaces } = useWorkspacesQuery();
  const {
    submittingDiffReview,
    canSendDiffReviewNow,
    handleSubmitDiffReview,
    handleAddDiffReviewToDraft,
    handleQuoteLineSelection,
    handleAddSingleCommentToDraft,
    handleSendSingleCommentNow,
  } = useDiffReviewSubmission({
    activeExecutionRoot,
    activeThread,
  });
  const openWorkspaceFileTab = (relativePath: string) => {
    if (!activeExecutionRoot) return;
    openWorkspaceFileTabInSidePane(activeExecutionRoot, relativePath);
  };

  return (
    <div
      aria-hidden={!showRightSidePane}
      inert={!showRightSidePane || undefined}
      className="flex h-full min-h-0 w-full min-w-0 flex-1"
    >
      <Suspense fallback={<SidePaneChunkFallback />}>
        <DiffWorkerPoolProvider>
          <MarkdownWorkspaceContext value={sidePaneMarkdownCtx}>
            <WorkspaceSidePane
              executionRoot={activeExecutionRoot}
              showCloseButton={false}
              showWindowControls={false}
              reservedLeftSlot={sidePaneReservedLeftSlot}
              reservedRightSlot={sidePaneReservedRightSlot}
              filesSlot={
                <Suspense fallback={<SidePaneChunkFallback />}>
                  <WorkspaceFilesPane
                    executionRoot={activeExecutionRoot}
                    gitStatusByPath={gitStatusByPath}
                  />
                </Suspense>
              }
              changesSlot={
                <Suspense fallback={<SidePaneChunkFallback />}>
                  <WorkspaceChangesPane
                    executionRoot={activeExecutionRoot}
                    submittingDiffReview={submittingDiffReview}
                    canSendDiffReviewNow={canSendDiffReviewNow}
                    onSubmitDiffReview={(scopeKey) =>
                      handleSubmitDiffReview(scopeKey)
                    }
                    onAddDiffReviewToDraft={(scopeKey) =>
                      handleAddDiffReviewToDraft(scopeKey)
                    }
                    onQuoteLineSelection={(quote) =>
                      handleQuoteLineSelection(quote)
                    }
                    onAddSingleCommentToDraft={(comment) =>
                      handleAddSingleCommentToDraft(comment)
                    }
                    onSendSingleCommentNow={(comment) =>
                      handleSendSingleCommentNow(comment)
                    }
                  />
                </Suspense>
              }
              renderFileTabPane={(tab) => {
                const tabRoot =
                  activeExecutionRoot?.rootKey === tab.rootKey
                    ? activeExecutionRoot
                    : deriveCommandTargetExecutionRoot(
                        {
                          workspaceId: tab.workspaceId,
                          worktreePath: tab.worktreePath,
                          rootKey: tab.rootKey,
                        },
                        workspaces,
                      );
                return (
                  <Suspense fallback={<SidePaneChunkFallback />}>
                    <WorkspaceFilePreviewPane
                      key={tab.tabId}
                      executionRoot={tabRoot}
                      relativePath={tab.relativePath}
                      submittingDiffReview={submittingDiffReview}
                      canSendDiffReviewNow={canSendDiffReviewNow}
                      onSubmitDiffReview={() =>
                        handleSubmitDiffReview(tabRoot.rootKey, tabRoot)
                      }
                      onAddDiffReviewToDraft={() =>
                        handleAddDiffReviewToDraft(tabRoot.rootKey, tabRoot)
                      }
                      onQuoteLineSelection={(quote) =>
                        handleQuoteLineSelection(quote, tabRoot)
                      }
                      onAddSingleCommentToDraft={(comment) =>
                        handleAddSingleCommentToDraft(comment, tabRoot)
                      }
                      onSendSingleCommentNow={(comment) =>
                        handleSendSingleCommentNow(comment, tabRoot)
                      }
                      onNotice={appToast.info}
                      onError={appToast.error}
                    />
                  </Suspense>
                );
              }}
              renderDiffTabPane={(tab) => (
                <Suspense fallback={<SidePaneChunkFallback />}>
                  <CheckpointDiffPane
                    key={tab.tabId}
                    tab={tab}
                    executionRoot={activeExecutionRoot}
                    submittingDiffReview={submittingDiffReview}
                    canSendDiffReviewNow={canSendDiffReviewNow}
                    onSubmitDiffReview={(scopeKey) =>
                      handleSubmitDiffReview(scopeKey)
                    }
                    onAddDiffReviewToDraft={(scopeKey) =>
                      handleAddDiffReviewToDraft(scopeKey)
                    }
                    onQuoteLineSelection={(quote) =>
                      handleQuoteLineSelection(quote)
                    }
                    onAddSingleCommentToDraft={(comment) =>
                      handleAddSingleCommentToDraft(comment)
                    }
                    onSendSingleCommentNow={(comment) =>
                      handleSendSingleCommentNow(comment)
                    }
                    onOpenSource={openWorkspaceFileTab}
                  />
                </Suspense>
              )}
              renderNewTabLauncher={() => (
                <Suspense fallback={<SidePaneChunkFallback />}>
                  <SidePaneNewTabLauncher
                    executionRoot={activeExecutionRoot}
                    activeThreadId={activeThread?.id ?? null}
                    onOpenFile={openWorkspaceFileTab}
                  />
                </Suspense>
              )}
              renderSubagentTabIcon={(tab) => (
                <SubagentSidePaneTabIcon tab={tab} />
              )}
              renderSubagentDetailPane={(tab) => (
                <Suspense fallback={<SidePaneChunkFallback />}>
                  <SubagentDetailPane
                    key={tab.tabId}
                    tab={tab}
                    executionPath={activeExecutionRoot?.executionPath ?? null}
                    onOpenCodeComment={onOpenCodeComment}
                  />
                </Suspense>
              )}
              renderSubagentDirectoryPane={(threadId) => (
                <Suspense fallback={<SidePaneChunkFallback />}>
                  <SubagentDirectoryPane threadId={threadId} />
                </Suspense>
              )}
              renderSideChatPane={(tab) => (
                <Suspense fallback={<SidePaneChunkFallback />}>
                  <SideChatPane
                    key={tab.tabId}
                    tab={tab}
                    parentThread={activeThread}
                    providerCapabilitiesByInstance={
                      providerCapabilitiesByInstance
                    }
                  />
                </Suspense>
              )}
              renderBrowserPane={(tab) => (
                <Suspense fallback={<SidePaneChunkFallback />}>
                  <BrowserPreviewPane key={tab.tabId} tab={tab} />
                </Suspense>
              )}
            />
          </MarkdownWorkspaceContext>
        </DiffWorkerPoolProvider>
      </Suspense>
    </div>
  );
}
