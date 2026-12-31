/**
 * Shell-level Native Session Import wizard modal mounted in `ShellDialogsHost`.
 * Pairs a left vertical rail of enabled `listNativeSessions`-capable Provider instances with
 * workspace scope / time range / keyword filters, paginated multi-select session cards,
 * Claude external-lock copy import, and a three-state (`imported / skipped / failed`) report.
 */

import type {
  ImportNativeSessionsResult,
  NativeSessionImportCandidate,
} from "@pamu/contracts";
import { AlertCircle, Download, Info } from "lucide-react";
import { useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import { ScrollFadeViewport } from "@/components/motion";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { Dialog } from "@/components/ui/dialog";
import {
  type ProviderInstanceState,
  useProviderInstances,
} from "@/features/providers";
import {
  useNavigationStore,
  useThreadsQuery,
  useWorkspacesQuery,
} from "@/state";
import { NativeSessionImportReportView } from "./NativeSessionImportReportView";
import {
  ImportCandidatesList,
  ImportFilterToolbar,
  ImportListSelectionBar,
  ImportSelectionFooter,
  ProviderInstanceRail,
} from "./NativeSessionImportSections";
import { useSessionImportDialogStore } from "./sessionImportDialogStore";
import {
  filterEligibleImportInstances,
  filterNativeSessionCandidates,
  isCandidateDirectlySelectable,
  type SessionImportScope,
  type SessionImportTimeRange,
} from "./sessionImportModel";

export interface NativeSessionImportDialogBodyProps {
  eligibleInstances: readonly ProviderInstanceState[];
  selectedInstanceId: string | null;
  scopedWorkspaceName: string | null;
  hasWorkspaceScope: boolean;
  scope: SessionImportScope;
  timeRange: SessionImportTimeRange;
  keyword: string;
  sessions: readonly NativeSessionImportCandidate[];
  nextCursor: string | null;
  truncated: boolean;
  loading: boolean;
  loadingMore: boolean;
  loadError: string | null;
  loadMoreError?: string | null;
  selectedIds: readonly string[];
  importing: boolean;
  importingCount: number;
  importingCopySessionId: string | null;
  importError: string | null;
  report: ImportNativeSessionsResult | null;
  locale: string;
  nowMs?: number;
  onSelectInstance: (instanceId: string) => void;
  onChangeScope: (scope: SessionImportScope) => void;
  onChangeTimeRange: (timeRange: SessionImportTimeRange) => void;
  onChangeKeyword: (keyword: string) => void;
  onReload: () => void;
  onLoadMore: () => void;
  onToggleSelect: (nativeSession: string) => void;
  onSelectAllVisible: (nativeSessions: readonly string[]) => void;
  onDeselectVisible?: (nativeSessions: readonly string[]) => void;
  onClearSelection: () => void;
  onImportSelected: () => void;
  onImportAsCopy: (candidate: NativeSessionImportCandidate) => void;
  onJumpToThread: (threadId: string, workspaceId: string | null) => void;
  onBackToList: () => void;
  onClose: () => void;
}

// Renders the filter toolbar, status banners, and scrollable candidate list.
function ImportScanWorkspacePane({
  props,
  visibleCandidates,
  visibleSelectableIds,
  visibleSelectedCount,
  selectedSet,
}: {
  props: NativeSessionImportDialogBodyProps;
  visibleCandidates: readonly NativeSessionImportCandidate[];
  visibleSelectableIds: readonly string[];
  visibleSelectedCount: number;
  selectedSet: ReadonlySet<string>;
}) {
  const { t } = useTranslation();

  return (
    <>
      <ImportFilterToolbar
        hasWorkspaceScope={props.hasWorkspaceScope}
        scopedWorkspaceName={props.scopedWorkspaceName}
        scope={props.scope}
        timeRange={props.timeRange}
        keyword={props.keyword}
        loading={props.loading}
        importing={props.importing}
        onChangeScope={props.onChangeScope}
        onChangeTimeRange={props.onChangeTimeRange}
        onChangeKeyword={props.onChangeKeyword}
        onReload={props.onReload}
      />

      {props.importError && (
        <StatusAlert
          tone="destructive"
          flush={true}
          icon={<AlertCircle />}
          title={props.importError}
          className="px-4 py-2.5"
        />
      )}

      {props.truncated && props.nextCursor === null && (
        <StatusAlert
          tone="info"
          flush={true}
          icon={<Info />}
          title={t("sessionImport.truncatedBannerTitle")}
          description={t("sessionImport.truncatedBannerDescription", {
            count: props.sessions.length,
          })}
          className="px-4 py-2.5"
        />
      )}

      <ImportListSelectionBar
        visibleCount={visibleCandidates.length}
        visibleSelectableIds={visibleSelectableIds}
        visibleSelectedCount={visibleSelectedCount}
        hiddenSelectedCount={Math.max(
          0,
          props.selectedIds.length - visibleSelectedCount,
        )}
        loading={props.loading}
        loadError={props.loadError}
        importing={props.importing}
        onSelectAllVisible={props.onSelectAllVisible}
        onDeselectVisible={props.onDeselectVisible}
        onClearSelection={props.onClearSelection}
      />

      <ScrollFadeViewport className="flex min-h-0 flex-1 flex-col [scrollbar-gutter:auto]">
        <ImportCandidatesList
          visibleCandidates={visibleCandidates}
          selectedSet={selectedSet}
          nextCursor={props.nextCursor}
          loading={props.loading}
          loadingMore={props.loadingMore}
          loadError={props.loadError}
          loadMoreError={props.loadMoreError}
          importing={props.importing}
          importingCopySessionId={props.importingCopySessionId}
          locale={props.locale}
          onReload={props.onReload}
          onLoadMore={props.onLoadMore}
          onToggleSelect={props.onToggleSelect}
          onJumpToThread={props.onJumpToThread}
          onImportAsCopy={props.onImportAsCopy}
        />
      </ScrollFadeViewport>
    </>
  );
}

// Pure dialog body rendering the master-detail scan list and three-state report (exported for SSR tests).
export function NativeSessionImportDialogBody(
  props: NativeSessionImportDialogBodyProps,
) {
  const { t } = useTranslation();
  const visibleCandidates = useMemo(
    () =>
      filterNativeSessionCandidates(props.sessions, {
        timeRange: props.timeRange,
        keyword: props.keyword,
        nowMs: props.nowMs,
      }),
    [props.keyword, props.nowMs, props.sessions, props.timeRange],
  );
  const selectedSet = useMemo(
    () => new Set(props.selectedIds),
    [props.selectedIds],
  );
  const visibleSelectableIds = useMemo(
    () =>
      visibleCandidates
        .filter(isCandidateDirectlySelectable)
        .map((item) => item.nativeSessionId),
    [visibleCandidates],
  );
  const visibleSelectedCount = useMemo(
    () => visibleSelectableIds.filter((id) => selectedSet.has(id)).length,
    [selectedSet, visibleSelectableIds],
  );
  const sessionCounts = useMemo(
    () =>
      props.selectedInstanceId && !props.loading && !props.loadError
        ? {
            [props.selectedInstanceId]:
              props.nextCursor !== null || props.truncated
                ? `${props.sessions.length}+`
                : String(props.sessions.length),
          }
        : undefined,
    [
      props.loadError,
      props.loading,
      props.nextCursor,
      props.selectedInstanceId,
      props.sessions.length,
      props.truncated,
    ],
  );

  if (props.eligibleInstances.length === 0) {
    return (
      <div
        data-testid="native-session-import-empty-instances"
        className="flex min-h-0 flex-1 flex-col"
      >
        <div className="flex flex-1 flex-col items-center justify-center px-6 py-10">
          <EmptyState
            icon={<Download className="size-5" />}
            title={t("sessionImport.noEligibleInstancesTitle")}
            description={t("sessionImport.noEligibleInstancesDescription")}
          />
        </div>
        <AppDialogFooter flush={false} className="shrink-0">
          <Button
            type="button"
            variant="outline"
            size="default"
            onClick={props.onClose}
          >
            {t("sessionImport.closeAction")}
          </Button>
        </AppDialogFooter>
      </div>
    );
  }

  if (props.report !== null) {
    return (
      <NativeSessionImportReportView
        report={props.report}
        onJumpToThread={props.onJumpToThread}
        onBackToList={props.onBackToList}
        onClose={props.onClose}
      />
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <ProviderInstanceRail
          instances={props.eligibleInstances}
          selectedInstanceId={props.selectedInstanceId}
          sessionCounts={sessionCounts}
          disabled={props.importing}
          onSelectInstance={props.onSelectInstance}
        />

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <ImportScanWorkspacePane
            props={props}
            visibleCandidates={visibleCandidates}
            visibleSelectableIds={visibleSelectableIds}
            visibleSelectedCount={visibleSelectedCount}
            selectedSet={selectedSet}
          />
        </div>
      </div>

      <ImportSelectionFooter
        visibleSelectedCount={visibleSelectedCount}
        totalSelectedCount={props.selectedIds.length}
        visibleSelectableIds={visibleSelectableIds}
        importing={props.importing}
        importingCount={props.importingCount}
        onImportSelected={props.onImportSelected}
        onClose={props.onClose}
      />
    </div>
  );
}

// Connected shell-level modal host for the Native Session Import wizard.
export function NativeSessionImportDialog() {
  const { t, i18n } = useTranslation();
  const state = useSessionImportDialogStore();
  const { instances } = useProviderInstances();
  const { workspaces } = useWorkspacesQuery();
  const { threads } = useThreadsQuery();
  const selectThread = useNavigationStore((nav) => nav.selectThread);
  const setActiveView = useNavigationStore((nav) => nav.setActiveView);

  const eligibleInstances = useMemo(
    () => filterEligibleImportInstances(instances),
    [instances],
  );

  // Auto-select the first eligible Provider instance whenever the dialog opens without one.
  useEffect(() => {
    if (!state.open || eligibleInstances.length === 0) return;
    const stillValid = eligibleInstances.some(
      (entry) => entry.instance.id === state.selectedInstanceId,
    );
    if (!stillValid) {
      const firstId = eligibleInstances[0]?.instance.id;
      if (firstId) {
        void useSessionImportDialogStore.getState().selectInstance(firstId);
      }
    }
  }, [eligibleInstances, state.open, state.selectedInstanceId]);

  const scopedWorkspace = useMemo(
    () =>
      workspaces.find((ws) => ws.id === state.scopedWorkspaceId) ??
      workspaces.find((ws) => ws.path === state.scopedWorkspacePath) ??
      null,
    [state.scopedWorkspaceId, state.scopedWorkspacePath, workspaces],
  );

  // Navigates straight into an imported or pre-existing thread and closes the modal.
  const handleJumpToThread = (threadId: string, workspaceId: string | null) => {
    const resolvedWorkspaceId =
      workspaceId ??
      threads.find((item) => item.id === threadId)?.workspaceId ??
      (state.scope === "current" ? state.scopedWorkspaceId : null) ??
      null;
    setActiveView("home");
    selectThread(threadId, resolvedWorkspaceId);
    state.closeDialog();
  };

  return (
    <Dialog
      open={state.open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) state.closeDialog();
      }}
    >
      <AppDialogContent
        showCloseButton={!state.importing}
        data-testid="native-session-import-dialog"
        className={
          eligibleInstances.length === 0
            ? "flex max-h-[85dvh] max-w-4xl flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl"
            : "flex h-[min(82vh,680px)] max-w-4xl flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl"
        }
      >
        <AppDialogHeader flush={true} className="shrink-0 gap-1">
          <AppDialogTitle>{t("sessionImport.dialogTitle")}</AppDialogTitle>
          <AppDialogDescription>
            {t("sessionImport.dialogDescription")}
          </AppDialogDescription>
        </AppDialogHeader>

        <NativeSessionImportDialogBody
          eligibleInstances={eligibleInstances}
          selectedInstanceId={state.selectedInstanceId}
          scopedWorkspaceName={scopedWorkspace?.name ?? null}
          hasWorkspaceScope={Boolean(state.scopedWorkspacePath)}
          scope={state.scope}
          timeRange={state.timeRange}
          keyword={state.keyword}
          sessions={state.sessions}
          nextCursor={state.nextCursor}
          truncated={state.truncated}
          loading={state.loading}
          loadingMore={state.loadingMore}
          loadError={state.loadError}
          loadMoreError={state.loadMoreError}
          selectedIds={state.selectedIds}
          importing={state.importing}
          importingCount={state.importingCount}
          importingCopySessionId={state.importingCopySessionId}
          importError={state.importError}
          report={state.report}
          locale={i18n.language}
          onSelectInstance={(id) => void state.selectInstance(id)}
          onChangeScope={(next) => void state.setScope(next)}
          onChangeTimeRange={state.setTimeRange}
          onChangeKeyword={state.setKeyword}
          onReload={() => void state.reload()}
          onLoadMore={() => void state.loadMore()}
          onToggleSelect={state.toggleSelectCandidate}
          onSelectAllVisible={state.selectAllCandidates}
          onDeselectVisible={state.deselectCandidates}
          onClearSelection={state.clearSelection}
          onImportSelected={() => void state.importSelected()}
          onImportAsCopy={(candidate) =>
            void state.importCandidateAsCopy(candidate)
          }
          onJumpToThread={handleJumpToThread}
          onBackToList={() => void state.returnToList()}
          onClose={state.closeDialog}
        />
      </AppDialogContent>
    </Dialog>
  );
}
