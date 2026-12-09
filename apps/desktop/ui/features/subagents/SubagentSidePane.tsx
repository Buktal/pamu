/**
 * Surface 3: read-only multi-tab Subagent inspector mounted inside the right
 * sibling `WorkspaceSidePane`.
 * Displays open subagent tabs, collapsible prompt preview, read-only reasoning/tool/plan/text
 * trace items, truncation/pruned notices, and individual stop controls for active subagents.
 */

import type {
  SubagentDetailItem,
  ThreadSubagentSummary,
} from "@pamu/contracts";
import {
  AlertCircle,
  AlertTriangle,
  Bot,
  Brain,
  ChevronDown,
  ChevronRight,
  ListTodo,
  RefreshCw,
  Square,
  Wrench,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useThreadProjection } from "@/agent/projection";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import { MarkdownContent } from "@/components/markdown";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { SubagentStatusAvatar } from "./SubagentSummaryRow";
import {
  isSubagentActiveStatus,
  type SubagentDetailEntry,
  subagentCacheKey,
  useSubagentStore,
} from "./subagentStore";

export interface SubagentSidePaneProps {
  threadId: string | null;
}

export interface SubagentSidePaneBodyProps {
  threadId: string | null;
  subagents: readonly ThreadSubagentSummary[];
  openTabs: readonly string[];
  activeTabId: string | null;
  detailsByKey: Record<string, SubagentDetailEntry>;
  cancellingByKey: Record<string, boolean>;
  onSelectTab: (threadId: string, subagentId: string) => void;
  onCloseTab: (threadId: string, subagentId: string) => void;
  onRetryLoad: (threadId: string, subagentId: string) => void;
  onCancelSubagent: (threadId: string, subagentId: string) => void;
}

// Renders one read-only trace entry inside a subagent detail stream (text, reasoning, tool, plan, or failure).
function SubagentTraceItemRow({ item }: { item: SubagentDetailItem }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);

  if (item.kind === "assistant_text") {
    return (
      <div
        data-testid="subagent-trace-text"
        className="text-ui-reading leading-relaxed text-foreground"
      >
        <MarkdownContent content={item.text ?? ""} />
      </div>
    );
  }

  if (item.kind === "reasoning") {
    return (
      <div
        data-testid="subagent-trace-reasoning"
        className="flex flex-col gap-1"
      >
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-1 py-0.5 text-left text-ui-sm text-muted-foreground hover:bg-surface hover:text-foreground"
        >
          <Brain className="size-3.5 shrink-0" />
          <span>{t("subagents.reasoningLabel")}</span>
          {expanded ? (
            <ChevronDown className="ml-auto size-3.5 shrink-0" />
          ) : (
            <ChevronRight className="ml-auto size-3.5 shrink-0" />
          )}
        </button>
        {expanded && item.text && (
          <div className="ml-5 rounded-xl border border-border-subtle bg-surface px-3 py-2 text-ui-sm whitespace-pre-wrap break-words text-muted-foreground">
            {item.text}
          </div>
        )}
      </div>
    );
  }

  if (item.kind === "plan_update") {
    return (
      <div
        data-testid="subagent-trace-plan"
        className="flex flex-col gap-1 rounded-xl border border-border-subtle bg-surface px-3 py-2 text-ui-sm"
      >
        <div className="flex items-center gap-1.5 font-medium text-foreground">
          <ListTodo className="size-3.5 shrink-0 text-muted-foreground" />
          <span>{item.title || t("subagents.planLabel")}</span>
        </div>
        {item.text && (
          <pre className="whitespace-pre-wrap break-words font-sans text-ui-sm text-muted-foreground">
            {item.text}
          </pre>
        )}
      </div>
    );
  }

  if (item.kind === "failure") {
    return (
      <StatusAlert
        tone="destructive"
        icon={<AlertCircle />}
        title={item.title || t("subagents.failureLabel")}
        description={item.error || item.text || undefined}
        className="rounded-xl px-3 py-2"
      />
    );
  }

  const isFailed = item.status === "failed";
  const isRunning = item.status === "running";
  const hasDetail = Boolean(item.inputPreview || item.output || item.error);
  return (
    <div
      data-testid="subagent-trace-tool"
      className="flex flex-col gap-1 rounded-xl border border-border-subtle bg-surface px-2.5 py-2"
    >
      <button
        type="button"
        disabled={!hasDetail}
        onClick={() => hasDetail && setExpanded((prev) => !prev)}
        className={cn(
          "flex w-full min-w-0 items-center gap-2 text-left text-ui-sm",
          hasDetail && "cursor-pointer",
        )}
      >
        <Wrench className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">
          {item.title || item.toolName || t("subagents.toolFallbackLabel")}
        </span>
        {item.status && (
          <StatusBadge
            tone={
              isFailed
                ? "destructive"
                : isRunning
                  ? "info"
                  : item.status === "completed"
                    ? "success"
                    : "neutral"
            }
          >
            {isFailed
              ? t("subagents.toolStatusFailed")
              : isRunning
                ? t("subagents.toolStatusRunning")
                : t("subagents.toolStatusCompleted")}
          </StatusBadge>
        )}
        {hasDetail &&
          (expanded ? (
            <ChevronDown className="size-3.5 shrink-0 text-subtle-foreground" />
          ) : (
            <ChevronRight className="size-3.5 shrink-0 text-subtle-foreground" />
          ))}
      </button>

      {expanded && hasDetail && (
        <div className="flex flex-col gap-1.5 border-t border-border-subtle pt-1.5 font-mono text-ui-xs text-muted-foreground">
          {item.inputPreview && (
            <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-md bg-card p-2">
              {item.inputPreview}
            </pre>
          )}
          {item.output && (
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-card p-2 text-foreground">
              {item.output}
            </pre>
          )}
          {item.outputTruncated && (
            <span className="text-warning">
              {t("subagents.outputTruncatedHint")}
            </span>
          )}
          {item.error && (
            <pre className="whitespace-pre-wrap break-words rounded-md bg-destructive-surface p-2 text-destructive-surface-foreground">
              {item.error}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

// Renders the pure multi-tab Subagent detail body from explicit state props for deterministic testing and reuse.
export function SubagentSidePaneBody({
  threadId,
  subagents,
  openTabs,
  activeTabId,
  detailsByKey,
  cancellingByKey,
  onSelectTab,
  onCloseTab,
  onRetryLoad,
  onCancelSubagent,
}: SubagentSidePaneBodyProps) {
  const { t } = useTranslation();
  const [promptExpanded, setPromptExpanded] = useState(false);

  const effectiveTabId = activeTabId ?? openTabs[0] ?? null;
  const activeKey =
    threadId && effectiveTabId
      ? subagentCacheKey(threadId, effectiveTabId)
      : null;
  const detailEntry = activeKey ? detailsByKey[activeKey] : undefined;
  const summaryFromList =
    effectiveTabId !== null
      ? (subagents.find((entry) => entry.id === effectiveTabId) ?? null)
      : null;
  const activeSummary = detailEntry?.detail?.subagent ?? summaryFromList;

  if (!threadId || openTabs.length === 0 || !effectiveTabId) {
    return (
      <EmptyState
        compact
        data-testid="subagent-side-pane-empty"
        icon={<Bot className="size-4" />}
        title={t("subagents.emptySidePaneTitle")}
        description={t("subagents.emptySidePaneDescription")}
        className="min-h-0 flex-1"
      />
    );
  }

  const active = activeSummary
    ? isSubagentActiveStatus(activeSummary.status)
    : false;
  const cancelling = activeKey ? Boolean(cancellingByKey[activeKey]) : false;

  return (
    <div
      data-testid="subagent-side-pane"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <div
        role="tablist"
        aria-label={t("subagents.sidePaneTab")}
        className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border-subtle px-2 py-1.5"
      >
        {openTabs.map((tabId) => {
          const tabKey = subagentCacheKey(threadId, tabId);
          const tabSummary =
            detailsByKey[tabKey]?.detail?.subagent ??
            subagents.find((entry) => entry.id === tabId) ??
            null;
          const isSelected = tabId === effectiveTabId;
          const tabTitle =
            tabSummary?.taskTitle || tabSummary?.name || tabId.slice(0, 8);
          return (
            <div
              key={tabId}
              data-testid="subagent-side-pane-tab"
              data-subagent-id={tabId}
              data-active={isSelected ? "true" : "false"}
              className={cn(
                "flex max-w-44 shrink-0 items-center gap-1.5 rounded-lg border px-2 py-1 text-ui-sm transition-colors",
                isSelected
                  ? "border-border bg-selected text-foreground"
                  : "border-transparent bg-surface text-muted-foreground hover:bg-surface-hover hover:text-foreground",
              )}
            >
              <button
                type="button"
                role="tab"
                aria-selected={isSelected}
                onClick={() => onSelectTab(threadId, tabId)}
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left focus-visible:outline-none"
              >
                <SubagentStatusAvatar
                  status={tabSummary?.status ?? "running"}
                  className="size-4"
                />
                <span className="truncate">{tabTitle}</span>
              </button>
              <button
                type="button"
                aria-label={t("subagents.closeTab")}
                data-testid="subagent-tab-close"
                onClick={() => onCloseTab(threadId, tabId)}
                className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-subtle-foreground hover:bg-surface-hover hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            </div>
          );
        })}
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3.5">
        {activeSummary && (
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 flex-col gap-0.5">
              <div className="flex items-center gap-2">
                <span className="truncate text-ui-base font-semibold text-foreground">
                  {activeSummary.taskTitle || activeSummary.name}
                </span>
                {activeSummary.role && (
                  <StatusBadge tone="neutral">{activeSummary.role}</StatusBadge>
                )}
              </div>
              {activeSummary.currentStepSummary && (
                <span className="text-ui-sm text-muted-foreground">
                  {activeSummary.currentStepSummary}
                </span>
              )}
            </div>

            {active && activeSummary.canCancel && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={cancelling}
                onClick={() => onCancelSubagent(threadId, activeSummary.id)}
                className="shrink-0 gap-1"
              >
                <Square className="size-3" />
                <span>
                  {cancelling
                    ? t("subagents.stoppingAction")
                    : t("subagents.stopAction")}
                </span>
              </Button>
            )}
          </div>
        )}

        {activeSummary?.promptPreview && (
          <div className="rounded-xl border border-border-subtle bg-card p-3">
            <button
              type="button"
              onClick={() => setPromptExpanded((prev) => !prev)}
              className="flex w-full cursor-pointer items-center justify-between gap-2 text-left text-ui-xs font-medium text-muted-foreground"
            >
              <span>{t("subagents.promptLabel")}</span>
              {promptExpanded ? (
                <ChevronDown className="size-3.5 shrink-0" />
              ) : (
                <ChevronRight className="size-3.5 shrink-0" />
              )}
            </button>
            <p
              className={cn(
                "mt-1.5 text-ui-sm whitespace-pre-wrap break-words text-foreground",
                !promptExpanded && "line-clamp-3",
              )}
            >
              {activeSummary.promptPreview}
            </p>
          </div>
        )}

        {activeSummary?.detailsPruned && (
          <StatusAlert
            tone="warning"
            icon={<AlertTriangle />}
            title={t("subagents.detailsPrunedNotice")}
            className="rounded-xl px-3 py-2"
          />
        )}

        {activeSummary?.itemsTruncated && (
          <StatusAlert
            tone="info"
            icon={<AlertCircle />}
            title={t("subagents.itemsTruncatedNotice")}
            className="rounded-xl px-3 py-2"
          />
        )}

        {detailEntry?.status === "loading" && !detailEntry.detail && (
          <div className="flex items-center justify-center gap-2 py-8 text-ui-sm text-muted-foreground">
            <Spinner className="size-4" />
            <span>{t("subagents.loadingDetail")}</span>
          </div>
        )}

        {detailEntry?.status === "error" && (
          <StatusAlert
            tone="destructive"
            icon={<AlertCircle />}
            title={t("subagents.loadErrorTitle")}
            description={detailEntry.error ?? undefined}
            className="rounded-xl px-3 py-2"
            action={
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => onRetryLoad(threadId, effectiveTabId)}
                className="gap-1"
              >
                <RefreshCw className="size-3" />
                <span>{t("subagents.retryLoad")}</span>
              </Button>
            }
          />
        )}

        {detailEntry?.detail && detailEntry.detail.items.length > 0 ? (
          <div className="flex flex-col gap-2.5">
            {detailEntry.detail.items.map((item) => (
              <SubagentTraceItemRow key={item.itemId} item={item} />
            ))}
          </div>
        ) : (
          detailEntry?.status === "loaded" &&
          !activeSummary?.detailsPruned && (
            <p className="py-4 text-center text-ui-sm text-subtle-foreground">
              {t("subagents.noTraceItems")}
            </p>
          )
        )}

        {active && (
          <div className="flex items-center gap-2 pt-1 text-ui-sm text-muted-foreground pamu-shimmer-text">
            <Spinner className="size-3.5" />
            <span>
              {activeSummary?.currentStepSummary ||
                t("subagents.workingFooter")}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

// Store-connected multi-tab Subagent pane hosted inside `WorkspaceSidePane`.
export function SubagentSidePane({ threadId }: SubagentSidePaneProps) {
  const projection = useThreadProjection(threadId);
  const subagents: readonly ThreadSubagentSummary[] =
    projection?.snapshot?.subagents ?? [];
  const openTabs = useSubagentStore((state) =>
    threadId ? (state.openTabsByThread[threadId] ?? []) : [],
  );
  const activeTabId = useSubagentStore((state) =>
    threadId ? (state.activeTabByThread[threadId] ?? null) : null,
  );
  const selectSubagentTab = useSubagentStore(
    (state) => state.selectSubagentTab,
  );
  const closeSubagentTab = useSubagentStore((state) => state.closeSubagentTab);
  const loadSubagentDetail = useSubagentStore(
    (state) => state.loadSubagentDetail,
  );
  const cancelSubagent = useSubagentStore((state) => state.cancelSubagent);
  const cancellingByKey = useSubagentStore((state) => state.cancellingByKey);
  const detailsByKey = useSubagentStore((state) => state.detailsByKey);

  const effectiveTabId = activeTabId ?? openTabs[0] ?? null;
  const activeKey =
    threadId && effectiveTabId
      ? subagentCacheKey(threadId, effectiveTabId)
      : null;
  const detailEntry = activeKey ? detailsByKey[activeKey] : undefined;

  useEffect(() => {
    if (!threadId || !effectiveTabId) return;
    if (!detailEntry) {
      void loadSubagentDetail(threadId, effectiveTabId);
    }
  }, [detailEntry, effectiveTabId, loadSubagentDetail, threadId]);

  return (
    <SubagentSidePaneBody
      threadId={threadId}
      subagents={subagents}
      openTabs={openTabs}
      activeTabId={activeTabId}
      detailsByKey={detailsByKey}
      cancellingByKey={cancellingByKey}
      onSelectTab={selectSubagentTab}
      onCloseTab={closeSubagentTab}
      onRetryLoad={(tid, sid) =>
        void loadSubagentDetail(tid, sid, { force: true })
      }
      onCancelSubagent={(tid, sid) => void cancelSubagent(tid, sid)}
    />
  );
}
