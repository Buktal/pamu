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
import {
  AlertCircle,
  AlertTriangle,
  Download,
  Info,
  RefreshCw,
  Search,
} from "lucide-react";
import { useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogTitle,
} from "@/components/Overlays";
import {
  SegmentedControl,
  type SegmentedControlOption,
} from "@/components/SegmentedControl";
import { StatusAlert } from "@/components/StatusAlert";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import {
  type ProviderInstanceState,
  resolveAccentDotClass,
  useProviderInstances,
} from "@/features/providers";
import { useStorageQuota } from "@/features/storage";
import { useThreadsQuery, useWorkspacesQuery } from "@/features/workspaces";
import { cn } from "@/lib/utils";
import { useModalScope, useNavigationStore } from "@/state";
import { NativeSessionCandidateRow } from "./NativeSessionCandidateRow";
import { NativeSessionImportReportView } from "./NativeSessionImportReportView";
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
  selectedIds: readonly string[];
  importing: boolean;
  importingCount: number;
  importingCopySessionId: string | null;
  importError: string | null;
  report: ImportNativeSessionsResult | null;
  quotaReadOnly: boolean;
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
  onClearSelection: () => void;
  onImportSelected: () => void;
  onImportAsCopy: (candidate: NativeSessionImportCandidate) => void;
  onJumpToThread: (threadId: string, workspaceId: string | null) => void;
  onBackToList: () => void;
  onClose: () => void;
}

// Left vertical Provider instance selector listing enabled instances with `listNativeSessions` capability.
function ProviderInstanceRail({
  instances,
  selectedInstanceId,
  disabled,
  onSelectInstance,
}: {
  instances: readonly ProviderInstanceState[];
  selectedInstanceId: string | null;
  disabled: boolean;
  onSelectInstance: (instanceId: string) => void;
}) {
  const { t } = useTranslation();

  return (
    <nav
      aria-label={t("sessionImport.providerRailLabel")}
      data-testid="native-session-provider-rail"
      className="flex w-full shrink-0 flex-col gap-1 border-b border-border-subtle pb-3 md:w-52 md:border-r md:border-b-0 md:pr-3 md:pb-0"
    >
      <span className="px-2 py-1 text-ui-xs font-medium text-subtle-foreground">
        {t("sessionImport.providerRailLabel")}
      </span>
      <div className="flex flex-row gap-1 overflow-x-auto md:flex-col md:overflow-y-auto">
        {instances.map((entry) => {
          const isSelected = entry.instance.id === selectedInstanceId;
          return (
            <button
              key={entry.instance.id}
              type="button"
              disabled={disabled}
              aria-pressed={isSelected}
              data-testid={`import-provider-item-${entry.instance.id}`}
              onClick={() => onSelectInstance(entry.instance.id)}
              className={cn(
                "flex shrink-0 cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-2 text-left text-ui-control transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                isSelected
                  ? "border-border-hover bg-selected font-medium text-foreground"
                  : "border-transparent text-muted-foreground hover:bg-surface-hover hover:text-foreground",
              )}
            >
              <span
                className={cn(
                  "size-2 shrink-0 rounded-full",
                  resolveAccentDotClass(
                    entry.instance.accentColor,
                    entry.instance.driver,
                  ),
                )}
              />
              <span className="truncate">{entry.instance.displayName}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}

// Renders top workspace scope, time-range, keyword search, and refresh controls.
function ImportFilterToolbar({
  hasWorkspaceScope,
  scopedWorkspaceName,
  scope,
  timeRange,
  keyword,
  loading,
  importing,
  onChangeScope,
  onChangeTimeRange,
  onChangeKeyword,
  onReload,
}: {
  hasWorkspaceScope: boolean;
  scopedWorkspaceName: string | null;
  scope: SessionImportScope;
  timeRange: SessionImportTimeRange;
  keyword: string;
  loading: boolean;
  importing: boolean;
  onChangeScope: (scope: SessionImportScope) => void;
  onChangeTimeRange: (timeRange: SessionImportTimeRange) => void;
  onChangeKeyword: (keyword: string) => void;
  onReload: () => void;
}) {
  const { t } = useTranslation();

  const scopeOptions: SegmentedControlOption<SessionImportScope>[] = [
    {
      value: "current",
      label: scopedWorkspaceName
        ? `${t("sessionImport.scopeCurrentWorkspace")} (${scopedWorkspaceName})`
        : t("sessionImport.scopeCurrentWorkspace"),
      disabled: !hasWorkspaceScope || importing,
      testId: "import-scope-current",
    },
    {
      value: "all",
      label: t("sessionImport.scopeAllDirectories"),
      disabled: importing,
      testId: "import-scope-all",
    },
  ];

  const timeOptions: SegmentedControlOption<SessionImportTimeRange>[] = [
    {
      value: "all",
      label: t("sessionImport.timeRangeAll"),
      testId: "import-time-all",
    },
    {
      value: "24h",
      label: t("sessionImport.timeRange24h"),
      testId: "import-time-24h",
    },
    {
      value: "7d",
      label: t("sessionImport.timeRange7d"),
      testId: "import-time-7d",
    },
    {
      value: "30d",
      label: t("sessionImport.timeRange30d"),
      testId: "import-time-30d",
    },
  ];

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedControl
          value={scope}
          onValueChange={onChangeScope}
          options={scopeOptions}
          ariaLabel={t("sessionImport.scopeAriaLabel")}
          size="xs"
          testId="import-scope-control"
        />

        <div className="flex items-center gap-1.5">
          <SegmentedControl
            value={timeRange}
            onValueChange={onChangeTimeRange}
            options={timeOptions}
            ariaLabel={t("sessionImport.timeRangeAriaLabel")}
            size="xs"
            testId="import-time-control"
          />
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={loading || importing}
            data-testid="import-refresh-button"
            aria-label={t("sessionImport.refreshAria")}
            onClick={onReload}
            className="text-muted-foreground hover:text-foreground"
          >
            {loading ? <Spinner className="size-3.5" /> : <RefreshCw />}
          </Button>
        </div>
      </div>

      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle-foreground" />
        <Input
          type="search"
          value={keyword}
          disabled={importing}
          data-testid="import-keyword-input"
          aria-label={t("sessionImport.searchAriaLabel")}
          placeholder={t("sessionImport.searchPlaceholder")}
          onChange={(event) => onChangeKeyword(event.target.value)}
          className="h-8 pl-8 text-ui-control"
        />
      </div>
    </div>
  );
}

// Scrollable candidate list with loading, error, empty, and cursor pagination controls.
function ImportCandidatesList({
  visibleCandidates,
  selectedSet,
  nextCursor,
  loading,
  loadingMore,
  loadError,
  quotaReadOnly,
  importing,
  importingCopySessionId,
  locale,
  onReload,
  onLoadMore,
  onToggleSelect,
  onJumpToThread,
  onImportAsCopy,
}: {
  visibleCandidates: readonly NativeSessionImportCandidate[];
  selectedSet: ReadonlySet<string>;
  nextCursor: string | null;
  loading: boolean;
  loadingMore: boolean;
  loadError: string | null;
  quotaReadOnly: boolean;
  importing: boolean;
  importingCopySessionId: string | null;
  locale: string;
  onReload: () => void;
  onLoadMore: () => void;
  onToggleSelect: (nativeSession: string) => void;
  onJumpToThread: (threadId: string, workspaceId: string | null) => void;
  onImportAsCopy: (candidate: NativeSessionImportCandidate) => void;
}) {
  const { t } = useTranslation();

  if (loading) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 py-10 text-muted-foreground">
        <Spinner className="size-4" />
        <span className="text-ui-control">
          {t("sessionImport.loadingSessions")}
        </span>
      </div>
    );
  }

  if (loadError) {
    return (
      <StatusAlert
        tone="destructive"
        icon={<AlertCircle />}
        title={t("sessionImport.loadErrorTitle")}
        description={loadError}
        className="rounded-xl px-4 py-3"
        action={
          <Button type="button" size="xs" variant="outline" onClick={onReload}>
            {t("sessionImport.retryLoadAction")}
          </Button>
        }
      />
    );
  }

  if (visibleCandidates.length === 0) {
    return (
      <EmptyState
        icon={<Download className="size-5" />}
        title={t("sessionImport.emptyListTitle")}
        description={t("sessionImport.emptyListDescription")}
      />
    );
  }

  return (
    <>
      {visibleCandidates.map((candidate) => (
        <NativeSessionCandidateRow
          key={candidate.nativeSession}
          candidate={candidate}
          selected={selectedSet.has(candidate.nativeSession)}
          locale={locale}
          quotaReadOnly={quotaReadOnly}
          importing={importing}
          importingCopy={importingCopySessionId === candidate.nativeSession}
          onToggleSelect={onToggleSelect}
          onJumpExisting={(threadId) => onJumpToThread(threadId, null)}
          onImportAsCopy={onImportAsCopy}
        />
      ))}

      {nextCursor !== null && (
        <div className="flex justify-center pt-1 pb-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loadingMore || importing}
            data-testid="import-load-more-button"
            onClick={onLoadMore}
          >
            {loadingMore && <Spinner data-icon="inline-start" />}
            <span>
              {loadingMore
                ? t("sessionImport.loadingMoreAction")
                : t("sessionImport.loadMoreAction")}
            </span>
          </Button>
        </div>
      )}
    </>
  );
}

// Bottom selection counter, select-all toggle, and batch import submission actions.
function ImportSelectionFooter({
  selectedCount,
  visibleSelectableIds,
  quotaReadOnly,
  importing,
  importingCount,
  onSelectAllVisible,
  onClearSelection,
  onImportSelected,
  onClose,
}: {
  selectedCount: number;
  visibleSelectableIds: readonly string[];
  quotaReadOnly: boolean;
  importing: boolean;
  importingCount: number;
  onSelectAllVisible: (nativeSessions: readonly string[]) => void;
  onClearSelection: () => void;
  onImportSelected: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const allVisibleSelected =
    visibleSelectableIds.length > 0 &&
    selectedCount === visibleSelectableIds.length;

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-3">
      <div className="flex items-center gap-2 text-ui-xs text-muted-foreground">
        <span>
          {t("sessionImport.selectedCountSummary", {
            selected: selectedCount,
            selectable: visibleSelectableIds.length,
          })}
        </span>
        {visibleSelectableIds.length > 0 && !quotaReadOnly && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={importing}
            data-testid="import-select-all-button"
            onClick={() =>
              allVisibleSelected
                ? onClearSelection()
                : onSelectAllVisible(visibleSelectableIds)
            }
          >
            {allVisibleSelected
              ? t("sessionImport.clearSelection")
              : t("sessionImport.selectAllVisible", {
                  count: visibleSelectableIds.length,
                })}
          </Button>
        )}
      </div>

      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={importing}
          onClick={onClose}
        >
          {t("sessionImport.closeAction")}
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={quotaReadOnly || importing || selectedCount === 0}
          data-testid="import-submit-selected-button"
          onClick={onImportSelected}
        >
          {importing ? (
            <>
              <Spinner data-icon="inline-start" />
              <span>
                {t("sessionImport.importingProgress", {
                  count: importingCount,
                })}
              </span>
            </>
          ) : (
            <span>
              {t("sessionImport.importSelectedAction", {
                count: selectedCount,
              })}
            </span>
          )}
        </Button>
      </div>
    </div>
  );
}

// Renders the filter toolbar, status banners, scrollable session list, and selection footer.
function ImportScanWorkspacePane({
  props,
  visibleCandidates,
  selectedSet,
  visibleSelectableIds,
}: {
  props: NativeSessionImportDialogBodyProps;
  visibleCandidates: readonly NativeSessionImportCandidate[];
  selectedSet: ReadonlySet<string>;
  visibleSelectableIds: readonly string[];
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

      {props.quotaReadOnly && (
        <StatusAlert
          tone="warning"
          icon={<AlertTriangle />}
          title={t("sessionImport.quotaBlockedTitle")}
          description={t("sessionImport.quotaBlockedDescription")}
          className="rounded-xl px-3.5 py-2.5"
        />
      )}

      {props.importError && (
        <StatusAlert
          tone="destructive"
          icon={<AlertCircle />}
          title={props.importError}
          className="rounded-xl px-3.5 py-2.5"
        />
      )}

      {props.truncated && props.nextCursor === null && (
        <StatusAlert
          tone="info"
          icon={<Info />}
          title={t("sessionImport.truncatedBannerTitle")}
          description={t("sessionImport.truncatedBannerDescription", {
            count: props.sessions.length,
          })}
          className="rounded-xl px-3.5 py-2.5"
        />
      )}

      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-1">
        <ImportCandidatesList
          visibleCandidates={visibleCandidates}
          selectedSet={selectedSet}
          nextCursor={props.nextCursor}
          loading={props.loading}
          loadingMore={props.loadingMore}
          loadError={props.loadError}
          quotaReadOnly={props.quotaReadOnly}
          importing={props.importing}
          importingCopySessionId={props.importingCopySessionId}
          locale={props.locale}
          onReload={props.onReload}
          onLoadMore={props.onLoadMore}
          onToggleSelect={props.onToggleSelect}
          onJumpToThread={props.onJumpToThread}
          onImportAsCopy={props.onImportAsCopy}
        />
      </div>

      <ImportSelectionFooter
        selectedCount={props.selectedIds.length}
        visibleSelectableIds={visibleSelectableIds}
        quotaReadOnly={props.quotaReadOnly}
        importing={props.importing}
        importingCount={props.importingCount}
        onSelectAllVisible={props.onSelectAllVisible}
        onClearSelection={props.onClearSelection}
        onImportSelected={props.onImportSelected}
        onClose={props.onClose}
      />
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
        .map((item) => item.nativeSession),
    [visibleCandidates],
  );

  if (props.eligibleInstances.length === 0) {
    return (
      <div
        data-testid="native-session-import-empty-instances"
        className="flex flex-1 flex-col items-center justify-center py-8"
      >
        <EmptyState
          icon={<Download className="size-5" />}
          title={t("sessionImport.noEligibleInstancesTitle")}
          description={t("sessionImport.noEligibleInstancesDescription")}
        />
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 md:flex-row">
      <ProviderInstanceRail
        instances={props.eligibleInstances}
        selectedInstanceId={props.selectedInstanceId}
        disabled={props.importing}
        onSelectInstance={props.onSelectInstance}
      />

      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
        {props.report !== null ? (
          <NativeSessionImportReportView
            report={props.report}
            onJumpToThread={props.onJumpToThread}
            onBackToList={props.onBackToList}
            onClose={props.onClose}
          />
        ) : (
          <ImportScanWorkspacePane
            props={props}
            visibleCandidates={visibleCandidates}
            selectedSet={selectedSet}
            visibleSelectableIds={visibleSelectableIds}
          />
        )}
      </div>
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
  const { isReadOnly: quotaReadOnly } = useStorageQuota();
  const selectThread = useNavigationStore((nav) => nav.selectThread);
  const setActiveView = useNavigationStore((nav) => nav.setActiveView);

  useModalScope("native-session-import", state.open);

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
      state.scopedWorkspaceId ??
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
        data-testid="native-session-import-dialog"
        className="flex h-[min(82vh,680px)] max-w-4xl flex-col gap-4 overflow-hidden sm:max-w-4xl"
      >
        <DialogHeader className="shrink-0 pr-8">
          <div className="flex items-center gap-2">
            <Download className="size-5 shrink-0 text-muted-foreground" />
            <AppDialogTitle>{t("sessionImport.dialogTitle")}</AppDialogTitle>
          </div>
          <AppDialogDescription>
            {t("sessionImport.dialogDescription")}
          </AppDialogDescription>
        </DialogHeader>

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
          selectedIds={state.selectedIds}
          importing={state.importing}
          importingCount={state.importingCount}
          importingCopySessionId={state.importingCopySessionId}
          importError={state.importError}
          report={state.report}
          quotaReadOnly={quotaReadOnly}
          locale={i18n.language}
          onSelectInstance={(id) => void state.selectInstance(id)}
          onChangeScope={(next) => void state.setScope(next)}
          onChangeTimeRange={state.setTimeRange}
          onChangeKeyword={state.setKeyword}
          onReload={() => void state.reload()}
          onLoadMore={() => void state.loadMore()}
          onToggleSelect={state.toggleSelectCandidate}
          onSelectAllVisible={state.selectAllCandidates}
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
