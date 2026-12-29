/**
 * Extracted presentational sections for `NativeSessionImportDialog`:
 * provider instance rail, filter toolbar, paginated candidates list, and selection footer.
 */

import type { NativeSessionImportCandidate } from "@pamu/contracts";
import { cn } from "cn";
import { AlertCircle, Download, RefreshCw, Search, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/agent-avatar";
import { Button, Pressable } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import { AppDialogFooter } from "@/components/Overlays";
import {
  SegmentedControl,
  type SegmentedControlOption,
} from "@/components/SegmentedControl";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import type { ProviderInstanceState } from "@/features/providers";
import { handleImeSafeSearchEscape } from "@/lib/ime";
import { NativeSessionCandidateRow } from "./NativeSessionCandidateRow";
import type {
  SessionImportScope,
  SessionImportTimeRange,
} from "./sessionImportModel";

// Left vertical Provider instance selector listing enabled instances with `listNativeSessions` capability.
export function ProviderInstanceRail({
  instances,
  selectedInstanceId,
  sessionCounts,
  disabled,
  onSelectInstance,
}: {
  instances: readonly ProviderInstanceState[];
  selectedInstanceId: string | null;
  sessionCounts?: Readonly<Record<string, number>>;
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
      <span className="px-2 py-1 text-xs font-medium text-subtle-foreground">
        {t("sessionImport.providerRailLabel")}
      </span>
      <div className="flex flex-row gap-1 overflow-x-auto md:flex-col md:overflow-y-auto">
        {instances.map((entry) => {
          const isSelected = entry.instance.id === selectedInstanceId;
          const count = sessionCounts?.[entry.instance.id];
          return (
            <Pressable
              key={entry.instance.id}
              type="button"
              disabled={disabled}
              aria-pressed={isSelected}
              data-testid={`import-provider-item-${entry.instance.id}`}
              onClick={() => onSelectInstance(entry.instance.id)}
              className={cn(
                "flex shrink-0 cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                isSelected
                  ? "border-border-hover bg-selected font-medium text-foreground"
                  : "border-transparent text-muted-foreground hover:bg-surface-hover hover:text-foreground",
              )}
            >
              <AgentAvatar
                color={entry.instance.accentColor}
                providerKind={entry.instance.providerKind}
                state="idle"
                motionPaused={disabled || !entry.instance.enabled}
                className="size-5"
              />
              <span className="min-w-0 flex-1 truncate">
                {entry.instance.displayName}
              </span>
              {count !== undefined && (
                <span className="shrink-0 font-mono text-xs tabular-nums text-subtle-foreground">
                  {count}
                </span>
              )}
            </Pressable>
          );
        })}
      </div>
    </nav>
  );
}

// Renders top workspace scope, time-range, keyword search, select-all, and refresh controls.
export function ImportFilterToolbar({
  hasWorkspaceScope,
  scopedWorkspaceName,
  scope,
  timeRange,
  keyword,
  loading,
  importing,
  visibleSelectableIds,
  visibleSelectedCount,
  onChangeScope,
  onChangeTimeRange,
  onChangeKeyword,
  onSelectAllVisible,
  onClearSelection,
  onReload,
}: {
  hasWorkspaceScope: boolean;
  scopedWorkspaceName: string | null;
  scope: SessionImportScope;
  timeRange: SessionImportTimeRange;
  keyword: string;
  loading: boolean;
  importing: boolean;
  visibleSelectableIds: readonly string[];
  visibleSelectedCount: number;
  onChangeScope: (scope: SessionImportScope) => void;
  onChangeTimeRange: (timeRange: SessionImportTimeRange) => void;
  onChangeKeyword: (keyword: string) => void;
  onSelectAllVisible: (nativeSessions: readonly string[]) => void;
  onClearSelection: () => void;
  onReload: () => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");
  const truncatedWsName =
    scopedWorkspaceName && scopedWorkspaceName.length > 18
      ? `${scopedWorkspaceName.slice(0, 17)}…`
      : scopedWorkspaceName;
  const allVisibleSelected =
    visibleSelectableIds.length > 0 &&
    visibleSelectedCount === visibleSelectableIds.length;

  const scopeOptions: SegmentedControlOption<SessionImportScope>[] = [
    {
      value: "current",
      label: truncatedWsName ? (
        <span className="inline-flex max-w-44 min-w-0 items-center gap-0.5">
          <span className="shrink-0">
            {t("sessionImport.scopeCurrentWorkspace")}
          </span>
          <span className="truncate" title={scopedWorkspaceName ?? undefined}>
            {isZh ? `（${truncatedWsName}）` : ` (${truncatedWsName})`}
          </span>
        </span>
      ) : (
        t("sessionImport.scopeCurrentWorkspace")
      ),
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
            {loading ? <AppSpinner className="size-3.5" /> : <RefreshCw />}
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <AppInputGroup className="h-8 min-w-44 flex-1 rounded-lg border-input-border bg-input hover:border-border-hover">
          <InputGroupAddon align="inline-start">
            <Search className="size-3.5 text-subtle-foreground" />
          </InputGroupAddon>
          <AppInputGroupInput
            type="text"
            value={keyword}
            disabled={importing}
            data-testid="import-keyword-input"
            aria-label={t("sessionImport.searchAriaLabel")}
            placeholder={t("sessionImport.searchPlaceholder")}
            onChange={(event) => onChangeKeyword(event.target.value)}
            onKeyDown={(event) =>
              handleImeSafeSearchEscape(event, keyword, () =>
                onChangeKeyword(""),
              )
            }
          />
          {keyword.trim().length > 0 && (
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                size="icon-xs"
                aria-label={t("marketplace.clearSearch")}
                onClick={() => onChangeKeyword("")}
              >
                <X className="size-3" />
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </AppInputGroup>
        {visibleSelectableIds.length > 0 && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={importing}
            data-testid="import-select-all-button"
            onClick={() =>
              allVisibleSelected
                ? onClearSelection()
                : onSelectAllVisible(visibleSelectableIds)
            }
            className="shrink-0 tabular-nums"
          >
            {allVisibleSelected
              ? t("sessionImport.clearSelection")
              : t("sessionImport.selectAllVisible", {
                  count: visibleSelectableIds.length,
                })}
          </Button>
        )}
      </div>
    </div>
  );
}

// Scrollable candidate list with loading, error, empty, and cursor pagination controls.
export function ImportCandidatesList({
  visibleCandidates,
  selectedSet,
  nextCursor,
  loading,
  loadingMore,
  loadError,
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
        <AppSpinner className="size-4" />
        <span className="text-sm">{t("sessionImport.loadingSessions")}</span>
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
          key={candidate.nativeSessionId}
          candidate={candidate}
          selected={selectedSet.has(candidate.nativeSessionId)}
          locale={locale}
          importing={importing}
          importingCopy={importingCopySessionId === candidate.nativeSessionId}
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
            {loadingMore && <AppSpinner data-icon="inline-start" />}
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

// Bottom selection counter and batch import submission actions.
export function ImportSelectionFooter({
  visibleSelectedCount,
  totalSelectedCount,
  visibleSelectableIds,
  importing,
  importingCount,
  onImportSelected,
  onClose,
}: {
  visibleSelectedCount: number;
  totalSelectedCount: number;
  visibleSelectableIds: readonly string[];
  importing: boolean;
  importingCount: number;
  onImportSelected: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const canImport = !importing && totalSelectedCount > 0;

  return (
    <AppDialogFooter className="shrink-0 sm:justify-between">
      <div className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
        <span>
          {t("sessionImport.selectedCountSummary", {
            selected: visibleSelectedCount,
            selectable: visibleSelectableIds.length,
          })}
        </span>
      </div>

      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="default"
          disabled={importing}
          onClick={onClose}
        >
          {t("sessionImport.closeAction")}
        </Button>
        <Button
          type="button"
          variant={canImport ? "default" : "outline"}
          size="default"
          disabled={!canImport}
          data-testid="import-submit-selected-button"
          onClick={onImportSelected}
        >
          {importing ? (
            <>
              <AppSpinner data-icon="inline-start" />
              <span>
                {t("sessionImport.importingProgress", {
                  count: importingCount,
                })}
              </span>
            </>
          ) : (
            <span className="tabular-nums">
              {t("sessionImport.importSelectedAction", {
                count: totalSelectedCount,
              })}
            </span>
          )}
        </Button>
      </div>
    </AppDialogFooter>
  );
}
