/**
 * Full-stage Call Trace workbench container.
 * Hosts the tonal overview/waterfall header and responsive 40%/60% hairline-divided
 * master-detail tree and step inspector, with honest loading, error, and empty states.
 */

import type { Thread } from "@pamu/contracts";
import { AlertCircle, SearchX, Waypoints } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { TraceOverviewHeader } from "./TraceOverviewHeader";
import { TraceStepInspector } from "./TraceStepInspector";
import { TraceStepTree } from "./TraceStepTree";
import { useThreadTraceState } from "./useThreadTraceState";

interface ThreadTraceViewProps {
  thread: Thread;
}

// Renders the complete Call Trace workbench for one active or archived thread.
export function ThreadTraceView({ thread }: ThreadTraceViewProps) {
  const { t } = useTranslation();
  const state = useThreadTraceState(thread.id);
  const displayThread = state.activeThread ?? thread;

  const selectedIndex = state.selectedStepId
    ? state.filtered.visibleSteps.findIndex(
        (step) => step.id === state.selectedStepId,
      )
    : -1;
  const previousStep =
    selectedIndex > 0 ? state.filtered.visibleSteps[selectedIndex - 1] : null;
  const nextStep =
    selectedIndex >= 0 && selectedIndex < state.filtered.visibleSteps.length - 1
      ? state.filtered.visibleSteps[selectedIndex + 1]
      : null;

  return (
    <div
      data-testid="thread-trace-view"
      className="@container/trace flex min-h-0 flex-1 flex-col bg-background text-foreground"
    >
      <TraceOverviewHeader
        metrics={state.model.metrics}
        waterfall={state.waterfall}
        searchQuery={state.searchInput}
        onSearchQueryChange={state.handleSearchInputChange}
        onSearchCompositionChange={state.handleSearchCompositionChange}
        searchInputRef={state.searchInputRef}
        onlyAnomalies={state.onlyAnomalies}
        onToggleAnomalies={() => state.setOnlyAnomalies((prev) => !prev)}
        selectedStepId={state.selectedStepId}
        onSelectStep={state.revealAndSelectStep}
        nativeSession={state.nativeSession}
        loading={state.loading}
        refreshing={state.refreshing}
        onRefresh={state.refresh}
      />

      {state.error && state.model.groups.length > 0 && (
        <div className="shrink-0 px-3.5 pt-2">
          <StatusAlert
            tone="warning"
            density="compact"
            icon={<AlertCircle />}
            description={state.error}
            action={
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={state.retry}
              >
                {t("trace.retry")}
              </Button>
            }
          />
        </div>
      )}

      {state.loading && state.model.groups.length === 0 ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 text-muted-foreground">
          <AppSpinner className="size-4" />
          <span className="text-sm">{t("trace.loading")}</span>
        </div>
      ) : state.error && state.model.groups.length === 0 ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          <div className="w-full max-w-md">
            <StatusAlert
              tone="destructive"
              icon={<AlertCircle />}
              title={t("trace.loadErrorTitle")}
              description={state.error}
              action={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={state.retry}
                >
                  {t("trace.retry")}
                </Button>
              }
            />
          </div>
        </div>
      ) : state.model.groups.length === 0 ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          <EmptyState
            icon={<Waypoints className="size-5" />}
            title={t("trace.emptyTitle")}
            description={t("trace.emptyDescription")}
          />
        </div>
      ) : state.filtered.groups.length === 0 ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          <EmptyState
            icon={<SearchX className="size-5" />}
            title={t("trace.noMatchesTitle")}
            description={t("trace.noMatchesDescription")}
            action={
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="trace-clear-filters"
                onClick={state.clearFilters}
              >
                {t("trace.clearFilters")}
              </Button>
            }
          />
        </div>
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(10rem,40%)_minmax(0,1fr)] divide-y divide-border @[720px]/trace:grid-cols-[clamp(16rem,34%,23rem)_minmax(0,1fr)] @[720px]/trace:grid-rows-1 @[720px]/trace:divide-x @[720px]/trace:divide-y-0">
          <TraceStepTree
            groups={state.filtered.groups}
            selectedStepId={state.selectedStepId}
            collapsedTurns={state.collapsedTurns}
            focusedNodeKey={state.focusedNodeKey}
            omittedOlderTurnCount={state.omittedOlderTurnCount}
            onToggleTurn={state.toggleTurn}
            onSelectStep={state.revealAndSelectStep}
            onFocusNode={state.setFocusedNodeKey}
            onKeyDown={state.handleTreeKeyDown}
          />
          {state.selectedStep ? (
            <TraceStepInspector
              thread={displayThread}
              step={state.selectedStep}
              totalActiveMs={state.waterfall.totalActiveMs}
              totalTurnCount={state.totalTurnCount}
              stepPosition={
                selectedIndex >= 0
                  ? {
                      index: selectedIndex + 1,
                      total: state.filtered.visibleSteps.length,
                    }
                  : undefined
              }
              onSelectPreviousStep={
                previousStep
                  ? () => state.revealAndSelectStep(previousStep.id)
                  : undefined
              }
              onSelectNextStep={
                nextStep
                  ? () => state.revealAndSelectStep(nextStep.id)
                  : undefined
              }
            />
          ) : (
            <div className="min-h-0 min-w-0 flex-1 bg-background" />
          )}
        </div>
      )}
    </div>
  );
}
