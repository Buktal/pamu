/**
 * Main workspace stage router switching between Scheduled Tasks, active Thread Chat / Call Trace,
 * archived-thread hydration fallback/error recovery, and the Home draft composer.
 */
import type { Thread } from "@pamu/contracts";
import { AlertCircle } from "lucide-react";
import { lazy, type ReactNode, type RefObject, Suspense } from "react";
import { useTranslation } from "react-i18next";
import { threadProjectionStore } from "@/agent/projection";
import { Button } from "@/components/Button";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { ThreadExportMenu } from "@/features/threads/export";
import { ThreadPullRequestsPanel } from "@/features/workspace/pull-requests";
import {
  relocateWorkspaceWithPicker,
  restoreWorkspaceThread,
} from "@/features/workspace/workspaceCommands";
import { rebuildMissingThreadWorktree } from "@/features/workspace/worktree-creation";
import type { CodeReviewCommentTarget } from "@/lib/code-comments";
import { useNavigationStore } from "@/state";
import { HomeView } from "./home";
import type { TitleBarBreadcrumbItem } from "./titlebar/TitleBar";
import type { useAppShellStage } from "./useAppShellStage";

const ThreadView = lazy(() =>
  import("@/features/threads/ThreadView").then((m) => ({
    default: m.ThreadView,
  })),
);
const ThreadTraceView = lazy(() =>
  import("@/features/threads/trace").then((m) => ({
    default: m.ThreadTraceView,
  })),
);
const SchedulesStage = lazy(() =>
  import("./schedules/SchedulesStage").then((m) => ({
    default: m.SchedulesStage,
  })),
);

// Lightweight spinner shown briefly while the lazy ThreadView chunk or archived projection loads.
export function ThreadStageFallback() {
  return (
    <div
      data-testid="thread-stage-loading"
      className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground"
    >
      <AppSpinner className="size-5" />
    </div>
  );
}

// Inline recovery surface shown when an active/archived thread snapshot fails to hydrate or lacks a stream slot.
export function ThreadStageError({
  threadId,
  error,
}: {
  threadId: string;
  error: string | null;
}) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="thread-stage-error"
      className="flex min-h-0 flex-1 items-center justify-center px-6"
    >
      <div className="w-full max-w-md">
        <StatusAlert
          tone="destructive"
          icon={<AlertCircle />}
          description={
            error ?? t("errors.codes.subscription_state_unavailable")
          }
          action={
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="thread-stage-retry"
                onClick={() =>
                  void threadProjectionStore
                    .getState()
                    .retryThreadSubscription(threadId)
                }
              >
                {t("common.retry")}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => useNavigationStore.getState().startNewThread()}
              >
                {t("common.close")}
              </Button>
            </div>
          }
        />
      </div>
    </div>
  );
}

export type DesktopStageSlice = Pick<
  ReturnType<typeof useAppShellStage>,
  | "activeView"
  | "activeThread"
  | "stageThreadId"
  | "activeThreadProjection"
  | "activeThreadHasStream"
  | "projectedActiveThread"
  | "activeThreadWorkspace"
  | "providerCapabilitiesByInstance"
  | "threadStageMode"
>;

export interface DesktopStageContentProps {
  stage: DesktopStageSlice;
  composerGitSlot: ReactNode;
  hasUncommittedChanges?: boolean;
  traceSearchInputRef: RefObject<HTMLInputElement | null>;
  onBreadcrumbChange: (value: readonly TitleBarBreadcrumbItem[] | null) => void;
  onRequestDeleteThread: (thread: Thread) => void;
  onOpenCodeComment: (comment: CodeReviewCommentTarget) => void;
}

// Routes between the schedules stage, active thread chat/trace view, and the Home draft composer.
export function DesktopStageContent({
  stage,
  composerGitSlot,
  hasUncommittedChanges,
  traceSearchInputRef,
  onBreadcrumbChange,
  onRequestDeleteThread,
  onOpenCodeComment,
}: DesktopStageContentProps) {
  if (stage.activeView === "schedules") {
    return (
      <Suspense fallback={<ThreadStageFallback />}>
        <SchedulesStage onBreadcrumbChange={onBreadcrumbChange} />
      </Suspense>
    );
  }
  if (!stage.activeThread) {
    if (stage.stageThreadId !== null) {
      const projection = stage.activeThreadProjection;
      const isHydrating =
        stage.activeThreadHasStream &&
        (projection?.status === "connecting" ||
          projection?.status === "recovering");
      if (!isHydrating) {
        return (
          <ThreadStageError
            threadId={stage.stageThreadId}
            error={projection?.error ?? null}
          />
        );
      }
      return <ThreadStageFallback />;
    }
    return <HomeView />;
  }
  return (
    <Suspense fallback={<ThreadStageFallback />}>
      {stage.threadStageMode === "trace" ? (
        <ThreadTraceView
          key={`trace:${stage.activeThread.id}`}
          thread={stage.projectedActiveThread ?? stage.activeThread}
          searchInputRef={traceSearchInputRef}
        />
      ) : (
        <ThreadView
          key={stage.activeThread.id}
          thread={stage.activeThread}
          workspace={stage.activeThreadWorkspace}
          providerCapabilitiesByInstance={stage.providerCapabilitiesByInstance}
          onRelocateWorkspace={relocateWorkspaceWithPicker}
          onRestoreThread={restoreWorkspaceThread}
          onRequestDeleteThread={onRequestDeleteThread}
          hasUncommittedChanges={hasUncommittedChanges}
          composerGitSlot={composerGitSlot}
          threadPullRequestsSlot={
            <ThreadPullRequestsPanel threadId={stage.activeThread.id} />
          }
          onRebuildWorktree={rebuildMissingThreadWorktree}
          onOpenCodeComment={onOpenCodeComment}
          archivedBannerExtraActions={
            <ThreadExportMenu
              thread={stage.projectedActiveThread ?? stage.activeThread}
              buttonVariant="outline"
              testId="archived-banner-export"
            />
          }
        />
      )}
    </Suspense>
  );
}
