/**
 * Priority-ordered top status coordinator for `ThreadView`.
 * Collects stream errors, missing workspace warnings, visible provider notices,
 * pending worktree setup prompts, and imported-thread origin strips into one single-slot
 * primary banner with a compact `+N alerts` expandable dropdown card.
 */
import type { ProviderNotice, Thread, Workspace } from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertCircle,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Download,
  RefreshCw,
  Settings,
  Terminal,
  X,
} from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { providerDisplayLabel } from "@/lib/providerDescriptors";
import { type PendingWorktreeSetup, useLifecycleStore } from "@/state";
import {
  formatProviderNotice,
  isExternalMcpSettingsNotice,
  openExternalMcpSettings,
} from "./ProviderNoticeBanner";
import {
  buildThreadStatusQueue,
  executePendingWorktreeSetup,
  hasElevatedTopAlert,
  resolveOverflowTriggerToneClass,
  type ThreadStatusAlertItem,
} from "./threadStatusModel";

export interface ThreadStatusCoordinatorProps {
  threadId: string;
  thread: Thread;
  providerLabel: string;
  workspaceMissing: boolean;
  workspace: Workspace | null;
  streamError: string | null;
  notices: readonly ProviderNotice[] | undefined;
  onRelocateWorkspace: (workspaceId: string) => void;
  onRetryStream: () => void;
  /** Optional initial overflow expansion state for static-markup tests. */
  defaultOverflowOpen?: boolean;
}

interface AlertRenderHandlers {
  onRelocateWorkspace: (workspaceId: string) => void;
  onRetryStream: () => void;
  onDismissProviderNotice: (noticeKey: string) => void;
  onDismissImportedOrigin: () => void;
  onRunWorktreeSetup: (
    setup: PendingWorktreeSetup,
    rememberAutoRun: boolean,
  ) => void;
  onSkipWorktreeSetup: (threadId: string) => void;
  runningSetup: boolean;
}

// Renders the thread-scoped pending worktree setup alert with Run, Always run, and Skip actions.
function PendingWorktreeSetupAlert({
  setup,
  density,
  cardClass,
  overflowToggle,
  handlers,
}: {
  setup: PendingWorktreeSetup;
  density: "default" | "compact";
  cardClass: string;
  overflowToggle?: ReactNode;
  handlers: AlertRenderHandlers;
}) {
  const { t } = useTranslation();
  return (
    <StatusAlert
      tone="info"
      density={density}
      data-testid="thread-status-worktree-setup"
      icon={<Terminal />}
      title={t("thread.worktreeSetupTitle")}
      description={
        <span className="font-mono text-xs break-words [overflow-wrap:anywhere]">
          {setup.command}
        </span>
      }
      className={cardClass}
      action={
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="default"
            data-testid="worktree-setup-inline-run"
            disabled={handlers.runningSetup}
            onClick={() => handlers.onRunWorktreeSetup(setup, false)}
            className="gap-1.5"
          >
            {handlers.runningSetup ? (
              <>
                <AppSpinner className="size-3" />
                <span>{t("thread.worktreeSetupRunningAction")}</span>
              </>
            ) : (
              <span>{t("thread.worktreeSetupRunAction")}</span>
            )}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="worktree-setup-inline-always-run"
            disabled={handlers.runningSetup}
            onClick={() => handlers.onRunWorktreeSetup(setup, true)}
          >
            {t("thread.worktreeSetupAlwaysRunAction")}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            data-testid="worktree-setup-inline-skip"
            disabled={handlers.runningSetup}
            onClick={() => handlers.onSkipWorktreeSetup(setup.threadId)}
          >
            {t("thread.worktreeSetupSkipAction")}
          </Button>
          {overflowToggle}
        </div>
      }
    />
  );
}

// Renders one queued status alert item as either the primary top banner or a compact overflow row.
function ThreadStatusAlertCard({
  item,
  variant,
  overflowToggle,
  handlers,
}: {
  item: ThreadStatusAlertItem;
  variant: "primary" | "overflow";
  overflowToggle?: ReactNode;
  handlers: AlertRenderHandlers;
}) {
  const { t } = useTranslation();
  const isOverflow = variant === "overflow";
  const cardClass = isOverflow
    ? "rounded-lg px-3 py-2"
    : "rounded-xl px-4 py-2.5";
  const density = isOverflow ? "compact" : "default";
  const actionSize = isOverflow ? "xs" : "sm";

  switch (item.kind) {
    case "stream_error":
      return (
        <StatusAlert
          tone="destructive"
          density={density}
          data-testid="thread-status-stream-error"
          icon={<AlertCircle />}
          title={t("thread.streamErrorTitle")}
          description={item.message.length > 0 ? item.message : undefined}
          className={cardClass}
          action={
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                size={actionSize}
                variant="outline"
                data-testid="thread-status-retry-stream"
                onClick={handlers.onRetryStream}
                className="gap-1.5"
              >
                <RefreshCw />
                <span>{t("thread.streamRetryAction")}</span>
              </Button>
              {overflowToggle}
            </div>
          }
        />
      );
    case "workspace_missing":
      return (
        <StatusAlert
          tone="warning"
          density={density}
          data-testid="thread-status-workspace-missing"
          icon={<AlertTriangle />}
          title={t("thread.workspaceMissingTitle")}
          description={t("thread.workspaceMissingDescription", {
            path: item.workspace.path,
          })}
          className={cardClass}
          action={
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                size={actionSize}
                variant="outline"
                data-testid="thread-status-relocate-workspace"
                onClick={() => handlers.onRelocateWorkspace(item.workspace.id)}
                className="gap-1.5"
              >
                <RefreshCw />
                <span>{t("thread.relocateAction")}</span>
              </Button>
              {overflowToggle}
            </div>
          }
        />
      );
    case "provider_notice": {
      const { title, description } = formatProviderNotice(item.notice, t);
      return (
        <StatusAlert
          tone="warning"
          density={density}
          data-testid={`provider-notice-${item.notice.kind}`}
          icon={<AlertTriangle />}
          title={title}
          description={description}
          className={cardClass}
          action={
            <div className="flex shrink-0 items-center gap-1.5">
              {isExternalMcpSettingsNotice(item.notice) && (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-testid="provider-notice-open-mcp-settings"
                  onClick={openExternalMcpSettings}
                  className="gap-1.5"
                >
                  <Settings />
                  <span>
                    {t("thread.providerNoticeOpenExternalMcpSettings")}
                  </span>
                </Button>
              )}
              {overflowToggle}
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                data-testid={`dismiss-provider-notice-${item.notice.kind}`}
                aria-label={t("thread.providerNoticeDismissAction")}
                onClick={() => handlers.onDismissProviderNotice(item.noticeKey)}
              >
                <X />
              </Button>
            </div>
          }
        />
      );
    }
    case "pending_worktree_setup":
      return (
        <PendingWorktreeSetupAlert
          setup={item.setup}
          density={density}
          cardClass={cardClass}
          overflowToggle={overflowToggle}
          handlers={handlers}
        />
      );
    case "imported_origin": {
      const originLabel = t("sessionImport.threadOriginBanner", {
        provider: item.thread.importSourceProviderId
          ? providerDisplayLabel(item.thread.importSourceProviderId)
          : item.providerLabel,
      });
      const fullText = item.thread.isImportHistoryTruncated
        ? `${originLabel} ${t("sessionImport.threadOriginTruncatedHint")}`
        : originLabel;
      return (
        <StatusAlert
          tone="neutral"
          density="compact"
          data-testid="imported-thread-origin-banner"
          icon={<Download />}
          description={fullText}
          className={cardClass}
          action={
            <div className="flex shrink-0 items-center gap-1.5">
              {overflowToggle}
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                data-testid="dismiss-imported-origin-banner"
                aria-label={t("errors.dismiss")}
                onClick={handlers.onDismissImportedOrigin}
                className="text-muted-foreground hover:text-foreground"
              >
                <X />
              </Button>
            </div>
          }
        />
      );
    }
  }
}

export interface ThreadStatusCoordinatorBodyProps {
  queue: readonly ThreadStatusAlertItem[];
  handlers: AlertRenderHandlers;
  /** Optional initial overflow expansion state for static-markup tests and visual checks. */
  defaultOverflowOpen?: boolean;
}

// Presentational single-slot top status banner with expandable `+N alerts` overflow dropdown.
export function ThreadStatusCoordinatorBody({
  queue,
  handlers,
  defaultOverflowOpen = false,
}: ThreadStatusCoordinatorBodyProps) {
  const { t } = useTranslation();
  const [overflowOpen, setOverflowOpen] = useState(defaultOverflowOpen);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const overflowMenuId = useId();

  const overflowItems = queue.slice(1);
  const showOverflowMenu = overflowOpen && overflowItems.length > 0;

  useEffect(() => {
    if (!showOverflowMenu) return;
    const handlePointerDown = (event: MouseEvent) => {
      const root = containerRef.current;
      if (
        root &&
        event.target instanceof Node &&
        !root.contains(event.target)
      ) {
        setOverflowOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOverflowOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [showOverflowMenu]);

  const primary = queue[0];
  if (!primary) return null;

  const overflowToggle =
    overflowItems.length > 0 ? (
      <Button
        type="button"
        variant="outline"
        size="xs"
        data-testid="thread-status-overflow-toggle"
        aria-expanded={showOverflowMenu}
        aria-controls={overflowMenuId}
        aria-label={t("thread.statusOverflowAria", {
          count: overflowItems.length,
        })}
        onClick={() => setOverflowOpen((prev) => !prev)}
        className={cn(
          "gap-1 bg-background/80 tabular-nums",
          resolveOverflowTriggerToneClass(primary.tone),
        )}
      >
        <span>
          {overflowItems.length === 1
            ? t("thread.statusOverflowToggleOne")
            : t("thread.statusOverflowToggle", {
                count: overflowItems.length,
              })}
        </span>
        {showOverflowMenu ? (
          <ChevronUp className="size-3.5" />
        ) : (
          <ChevronDown className="size-3.5" />
        )}
      </Button>
    ) : null;

  return (
    <div data-testid="thread-status-coordinator" className="shrink-0 px-6 pt-3">
      <div ref={containerRef} className="relative mx-auto w-full max-w-4xl">
        <ThreadStatusAlertCard
          item={primary}
          variant="primary"
          overflowToggle={overflowToggle}
          handlers={handlers}
        />

        {showOverflowMenu && (
          <div
            id={overflowMenuId}
            data-testid="thread-status-overflow-menu"
            className="absolute top-full right-0 z-20 mt-2 flex w-full max-w-md flex-col gap-1.5 rounded-xl border border-border bg-popover p-2 shadow-md"
          >
            {overflowItems.map((item) => (
              <ThreadStatusAlertCard
                key={item.id}
                item={item}
                variant="overflow"
                handlers={handlers}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// Coordinated single-slot top status banner connected to `useLifecycleStore`.
export function ThreadStatusCoordinator({
  threadId,
  thread,
  providerLabel,
  workspaceMissing,
  workspace,
  streamError,
  notices,
  onRelocateWorkspace,
  onRetryStream,
  defaultOverflowOpen = false,
}: ThreadStatusCoordinatorProps) {
  const [runningSetup, setRunningSetup] = useState(false);

  const dismissedProviderNoticeKeys = useLifecycleStore(
    (state) => state.dismissedProviderNoticeKeys,
  );
  const dismissedImportedOriginThreadIds = useLifecycleStore(
    (state) => state.dismissedImportedOriginThreadIds,
  );
  const pendingWorktreeSetup = useLifecycleStore(
    (state) => state.pendingWorktreeSetupByThreadId[threadId] ?? null,
  );
  const dismissProviderNotice = useLifecycleStore(
    (state) => state.dismissProviderNotice,
  );
  const dismissImportedOrigin = useLifecycleStore(
    (state) => state.dismissImportedOrigin,
  );
  const clearPendingWorktreeSetup = useLifecycleStore(
    (state) => state.clearPendingWorktreeSetup,
  );
  const setThreadTopAlertElevated = useLifecycleStore(
    (state) => state.setThreadTopAlertElevated,
  );

  const queue = useMemo(
    () =>
      buildThreadStatusQueue({
        threadId,
        thread,
        providerLabel,
        workspaceMissing,
        workspace,
        streamError,
        notices,
        dismissedProviderNoticeKeys,
        dismissedImportedOriginThreadIds,
        pendingWorktreeSetup,
      }),
    [
      dismissedImportedOriginThreadIds,
      dismissedProviderNoticeKeys,
      notices,
      pendingWorktreeSetup,
      providerLabel,
      streamError,
      thread,
      threadId,
      workspace,
      workspaceMissing,
    ],
  );

  const elevated = hasElevatedTopAlert(queue);
  useEffect(() => {
    setThreadTopAlertElevated(threadId, elevated);
    return () => {
      setThreadTopAlertElevated(threadId, false);
    };
  }, [elevated, setThreadTopAlertElevated, threadId]);

  const handleRunWorktreeSetup = useCallback(
    (setup: PendingWorktreeSetup, rememberAutoRun: boolean) => {
      if (runningSetup) return;
      setRunningSetup(true);
      void executePendingWorktreeSetup(setup, { rememberAutoRun }).finally(
        () => {
          setRunningSetup(false);
        },
      );
    },
    [runningSetup],
  );

  const handlers: AlertRenderHandlers = {
    onRelocateWorkspace,
    onRetryStream,
    onDismissProviderNotice: (noticeKey) =>
      dismissProviderNotice(threadId, noticeKey),
    onDismissImportedOrigin: () => dismissImportedOrigin(threadId),
    onRunWorktreeSetup: handleRunWorktreeSetup,
    onSkipWorktreeSetup: clearPendingWorktreeSetup,
    runningSetup,
  };

  return (
    <ThreadStatusCoordinatorBody
      queue={queue}
      handlers={handlers}
      defaultOverflowOpen={defaultOverflowOpen}
    />
  );
}
