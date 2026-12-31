/**
 * Extracted presentational sections for `NativeSessionImportDialog`:
 * provider instance rail, single-row filter toolbar, aligned list selection header,
 * hairline-divided candidates list, and selection footer.
 */

import type { NativeSessionImportCandidate } from "@pamu/contracts";
import { cn } from "cn";
import { AlertCircle, Download, RefreshCw, Search, X } from "lucide-react";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/agent-avatar";
import { Button, Pressable } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import {
  AppCheckbox,
  AppInputGroup,
  AppInputGroupInput,
  AppSelect,
  type AppSelectOption,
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
  sessionCounts?: Readonly<Record<string, number | string>>;
  disabled: boolean;
  onSelectInstance: (instanceId: string) => void;
}) {
  const { t } = useTranslation();

  return (
    <nav
      aria-label={t("sessionImport.providerRailLabel")}
      data-testid="native-session-provider-rail"
      className="flex w-full shrink-0 flex-row gap-1 overflow-x-auto border-b border-border-subtle bg-surface/40 p-2.5 md:w-48 md:flex-col md:overflow-x-visible md:overflow-y-auto md:border-r md:border-b-0"
    >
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
              "flex shrink-0 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
              isSelected
                ? "bg-selected font-medium text-foreground"
                : "text-muted-foreground hover:bg-hover hover:text-foreground",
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
    </nav>
  );
}

// Renders single-row keyword search, conditional workspace scope, time-range dropdown, and refresh trigger.
export function ImportFilterToolbar({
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
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith("zh");

  const scopeOptions: SegmentedControlOption<SessionImportScope>[] = [
    {
      value: "current",
      label: scopedWorkspaceName ? (
        <span className="inline-flex max-w-52 min-w-0 items-center gap-0.5">
          <span className="shrink-0">
            {t("sessionImport.scopeCurrentWorkspace")}
          </span>
          <span className="max-w-32 truncate" title={scopedWorkspaceName}>
            {isZh ? `（${scopedWorkspaceName}）` : ` (${scopedWorkspaceName})`}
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

  const timeOptions: AppSelectOption<SessionImportTimeRange>[] = [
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
    <div className="flex flex-wrap items-center gap-2 border-b border-border-subtle px-4 py-2.5">
      <AppInputGroup className="h-8 min-w-36 flex-1 rounded-lg border-input-border bg-input hover:border-border-hover">
        <InputGroupAddon align="inline-start">
          <Search className="size-3.5 text-subtle-foreground" />
        </InputGroupAddon>
        <AppInputGroupInput
          type="text"
          role="searchbox"
          value={keyword}
          disabled={importing}
          spellCheck={false}
          autoComplete="off"
          data-testid="import-keyword-input"
          aria-label={t("sessionImport.searchAriaLabel")}
          placeholder={t("sessionImport.searchPlaceholder")}
          onChange={(event) => onChangeKeyword(event.target.value)}
          onKeyDown={(event) =>
            handleImeSafeSearchEscape(event, keyword, () => onChangeKeyword(""))
          }
        />
        {keyword.trim().length > 0 && (
          <InputGroupAddon align="inline-end">
            <InputGroupButton
              size="icon-xs"
              aria-label={t("sessionImport.clearSearch")}
              onClick={() => onChangeKeyword("")}
            >
              <X className="size-3" />
            </InputGroupButton>
          </InputGroupAddon>
        )}
      </AppInputGroup>

      <div className="flex flex-wrap items-center gap-2">
        {hasWorkspaceScope && (
          <SegmentedControl
            value={scope}
            onValueChange={onChangeScope}
            options={scopeOptions}
            ariaLabel={t("sessionImport.scopeAriaLabel")}
            variant="recessed"
            size="sm"
            testId="import-scope-control"
          />
        )}

        <AppSelect
          value={timeRange}
          onValueChange={onChangeTimeRange}
          options={timeOptions}
          ariaLabel={t("sessionImport.timeRangeAriaLabel")}
          disabled={importing}
          align="end"
          testId="import-time-control"
          triggerClassName="h-8 w-auto min-w-28 text-sm"
        />

        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={loading || importing}
          data-testid="import-refresh-button"
          aria-label={t("sessionImport.refreshAria")}
          onClick={onReload}
          className="text-muted-foreground hover:text-foreground"
        >
          {loading ? (
            <AppSpinner className="size-3.5" />
          ) : (
            <RefreshCw className="size-3.5" />
          )}
        </Button>
      </div>
    </div>
  );
}

// Slim selection header aligned directly above candidate row checkboxes for visual direct manipulation.
export function ImportListSelectionBar({
  visibleCount,
  visibleSelectableIds,
  visibleSelectedCount,
  hiddenSelectedCount = 0,
  loading,
  loadError,
  importing,
  onSelectAllVisible,
  onDeselectVisible,
  onClearSelection,
}: {
  visibleCount: number;
  visibleSelectableIds: readonly string[];
  visibleSelectedCount: number;
  hiddenSelectedCount?: number;
  loading: boolean;
  loadError: string | null;
  importing: boolean;
  onSelectAllVisible: (nativeSessions: readonly string[]) => void;
  onDeselectVisible?: (nativeSessions: readonly string[]) => void;
  onClearSelection: () => void;
}) {
  const { t } = useTranslation();
  const selectAllId = useId();

  if (loading || loadError || visibleCount === 0) {
    return null;
  }

  const hasSelectable = visibleSelectableIds.length > 0;
  if (!hasSelectable) {
    return null;
  }

  const allVisibleSelected =
    visibleSelectedCount === visibleSelectableIds.length;
  const isIndeterminate = visibleSelectedCount > 0 && !allVisibleSelected;
  const deselectLabel =
    hiddenSelectedCount > 0 && onDeselectVisible
      ? t("sessionImport.deselectVisible")
      : t("sessionImport.clearSelection");
  const actionLabel = allVisibleSelected
    ? deselectLabel
    : t("sessionImport.selectAllVisible", {
        count: visibleSelectableIds.length,
      });
  const toggleAll = () => {
    if (allVisibleSelected) {
      if (onDeselectVisible) {
        onDeselectVisible(visibleSelectableIds);
      } else {
        onClearSelection();
      }
    } else {
      onSelectAllVisible(visibleSelectableIds);
    }
  };

  return (
    <div className="flex items-center gap-3 border-b border-border-subtle/70 px-4 py-2 text-xs text-muted-foreground">
      <AppCheckbox
        id={selectAllId}
        checked={allVisibleSelected}
        indeterminate={isIndeterminate}
        disabled={importing}
        aria-label={actionLabel}
        onCheckedChange={toggleAll}
      />
      <label
        htmlFor={selectAllId}
        data-testid="import-select-all-button"
        className={cn(
          "cursor-pointer select-none text-xs font-medium text-muted-foreground transition-colors hover:text-foreground",
          importing &&
            "cursor-not-allowed opacity-50 hover:text-muted-foreground",
        )}
      >
        {actionLabel}
      </label>
    </div>
  );
}

// Scrollable hairline-divided candidate list with loading, error, empty, and cursor pagination controls.
export function ImportCandidatesList({
  visibleCandidates,
  selectedSet,
  nextCursor,
  loading,
  loadingMore,
  loadError,
  loadMoreError,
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
  loadMoreError?: string | null;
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
      <div className="flex flex-1 flex-col items-center justify-center gap-2 py-12 text-muted-foreground">
        <AppSpinner className="size-4" />
        <span className="text-sm">{t("sessionImport.loadingSessions")}</span>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="p-4">
        <StatusAlert
          tone="destructive"
          icon={<AlertCircle />}
          title={t("sessionImport.loadErrorTitle")}
          description={loadError}
          className="rounded-lg px-4 py-3"
          action={
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={onReload}
            >
              {t("sessionImport.retryLoadAction")}
            </Button>
          }
        />
      </div>
    );
  }

  if (visibleCandidates.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center px-6 py-12">
        <EmptyState
          icon={<Download className="size-5" />}
          title={t("sessionImport.emptyListTitle")}
          description={t("sessionImport.emptyListDescription")}
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col">
      <div className="divide-y divide-border-subtle/70">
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
      </div>

      {loadMoreError && (
        <div className="border-t border-border-subtle/70 px-4 py-2.5">
          <StatusAlert
            tone="destructive"
            density="compact"
            data-testid="import-load-more-error"
            icon={<AlertCircle />}
            title={t("sessionImport.loadErrorTitle")}
            description={loadMoreError}
            action={
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={loadingMore || importing}
                onClick={onLoadMore}
              >
                {t("sessionImport.retryLoadAction")}
              </Button>
            }
          />
        </div>
      )}

      {nextCursor !== null && (
        <div className="flex justify-center border-t border-border-subtle/70 py-3">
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
    </div>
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
  const hiddenSelectedCount = Math.max(
    0,
    totalSelectedCount - visibleSelectedCount,
  );

  return (
    <AppDialogFooter flush={false} className="shrink-0 sm:justify-between">
      <span className="text-sm text-muted-foreground tabular-nums">
        {hiddenSelectedCount > 0
          ? t("sessionImport.selectedCountWithHidden", {
              selected: totalSelectedCount,
              hidden: hiddenSelectedCount,
            })
          : t("sessionImport.selectedCountSummary", {
              selected: visibleSelectedCount,
              selectable: visibleSelectableIds.length,
            })}
      </span>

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
          variant="default"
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
