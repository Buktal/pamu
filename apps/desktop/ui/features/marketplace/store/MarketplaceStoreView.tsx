/**
 * Renders the Agent Marketplace discovery view (`store`):
 * header with Check Updates + Manage Instances actions, offline cache banner,
 * single-row filter pills + live search input, and `@container` 2-column grouped card grid.
 */
import type {
  MarketplaceAgentEntry,
  MarketplaceCatalogSnapshot,
  ProviderInstanceConfig,
} from "@pamu/contracts";
import {
  AlertTriangle,
  RefreshCw,
  Search,
  SlidersHorizontal,
  WifiOff,
  X,
} from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import { Spinner } from "@/components/ui/spinner";
import type { TranslationKey } from "@/i18n";
import { cn } from "@/lib/utils";
import {
  computeMarketplaceFilterCounts,
  filterMarketplaceEntries,
  groupMarketplaceEntries,
  type MarketplaceCardPrimaryAction,
  type MarketplaceFilterKey,
  resolveConfiguredInstanceIds,
} from "../marketplaceModel";
import { MarketplaceCard } from "./MarketplaceCard";

interface FilterPillDef {
  key: MarketplaceFilterKey;
  labelKey: TranslationKey;
}

const FILTER_PILLS: readonly FilterPillDef[] = [
  { key: "all", labelKey: "marketplace.filterAll" },
  { key: "installed", labelKey: "marketplace.filterInstalled" },
  { key: "upgradeable", labelKey: "marketplace.filterUpgradeable" },
  { key: "builtin", labelKey: "marketplace.filterBuiltin" },
  { key: "external", labelKey: "marketplace.filterExternal" },
];

export interface MarketplaceStoreBanner {
  tone: "info" | "warning" | "error";
  title: string;
  description?: string;
  showManageLink?: boolean;
}

export interface MarketplaceStoreViewProps {
  snapshot: MarketplaceCatalogSnapshot | null;
  configuredInstances: readonly ProviderInstanceConfig[];
  isLoading: boolean;
  isError: boolean;
  isCheckingUpdates: boolean;
  busyAgentIds: ReadonlySet<string>;
  activeFilter: MarketplaceFilterKey;
  searchQuery: string;
  statusBanner: MarketplaceStoreBanner | null;
  onFilterChange: (filter: MarketplaceFilterKey) => void;
  onSearchChange: (query: string) => void;
  onCheckUpdates: () => void;
  onRetry: () => void;
  onOpenManage: () => void;
  onOpenDetail: (agentId: string) => void;
  onCardPrimaryAction: (
    entry: MarketplaceAgentEntry,
    action: MarketplaceCardPrimaryAction,
  ) => void;
  onDismissStatusBanner?: () => void;
}

// Formats a cached timestamp cleanly in the active locale.
function formatCachedTimestamp(
  fetchedAtMs: number | null,
  locale: string,
): string | null {
  if (!fetchedAtMs || !Number.isFinite(fetchedAtMs)) return null;
  try {
    return new Date(fetchedAtMs).toLocaleString(locale, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return null;
  }
}

// Pure Agent Marketplace discovery grid view (exported for deterministic SSR & interaction tests).
export function MarketplaceStoreView({
  snapshot,
  configuredInstances,
  isLoading,
  isError,
  isCheckingUpdates,
  busyAgentIds,
  activeFilter,
  searchQuery,
  statusBanner,
  onFilterChange,
  onSearchChange,
  onCheckUpdates,
  onRetry,
  onOpenManage,
  onOpenDetail,
  onCardPrimaryAction,
  onDismissStatusBanner,
}: MarketplaceStoreViewProps) {
  const { t, i18n } = useTranslation();
  const entries = snapshot?.entries ?? [];

  const counts = useMemo(
    () => computeMarketplaceFilterCounts(entries),
    [entries],
  );
  const filteredEntries = useMemo(
    () => filterMarketplaceEntries(entries, activeFilter, searchQuery),
    [entries, activeFilter, searchQuery],
  );
  const grouped = useMemo(
    () => groupMarketplaceEntries(filteredEntries),
    [filteredEntries],
  );

  const showOfflineBanner = Boolean(
    snapshot && (snapshot.staleOffline || snapshot.registryError),
  );
  const cachedTimeLabel = formatCachedTimestamp(
    snapshot?.fetchedAtMs ?? null,
    i18n.language,
  );

  return (
    <div
      data-testid="marketplace-store-view"
      className="mx-auto flex w-full max-w-5xl flex-col gap-5"
    >
      {/* Marketplace header */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="text-ui-xl font-semibold tracking-tight text-foreground">
            {t("marketplace.title")}
          </h1>
          <p className="text-ui-sm text-muted-foreground">
            {t("marketplace.subtitle")}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isCheckingUpdates || isLoading}
            data-testid="marketplace-check-updates-button"
            onClick={onCheckUpdates}
          >
            {isCheckingUpdates ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <RefreshCw data-icon="inline-start" />
            )}
            <span>
              {isCheckingUpdates
                ? t("marketplace.checkingUpdates")
                : t("marketplace.checkUpdates")}
            </span>
          </Button>

          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="marketplace-open-manage-button"
            onClick={onOpenManage}
          >
            <SlidersHorizontal data-icon="inline-start" />
            <span>{t("marketplace.viewManage")}</span>
          </Button>
        </div>
      </div>

      {/* Offline cache / unreachable registry notice */}
      {showOfflineBanner && (
        <div
          role="status"
          data-testid="marketplace-offline-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border-subtle bg-warning-surface px-4 py-3 text-warning-surface-foreground"
        >
          <div className="flex min-w-0 items-start gap-2.5">
            <WifiOff className="mt-0.5 size-4 shrink-0" />
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-ui-control font-medium">
                {t("marketplace.offlineBannerTitle")}
              </span>
              <span className="text-ui-xs opacity-90">
                {cachedTimeLabel
                  ? t("marketplace.offlineBannerCachedAt", {
                      time: cachedTimeLabel,
                    })
                  : t("marketplace.offlineBannerFallback")}
              </span>
            </div>
          </div>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={isCheckingUpdates}
            onClick={onCheckUpdates}
          >
            {t("marketplace.retry")}
          </Button>
        </div>
      )}

      {/* Action outcome banner (e.g. added to Pamu or 64-instance cap reached) */}
      {statusBanner && (
        <div
          role="status"
          data-testid="marketplace-status-banner"
          className={cn(
            "flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border-subtle px-4 py-3",
            statusBanner.tone === "warning"
              ? "bg-warning-surface text-warning-surface-foreground"
              : statusBanner.tone === "error"
                ? "bg-destructive-surface text-destructive-surface-foreground"
                : "bg-success-surface text-success-surface-foreground",
          )}
        >
          <div className="flex min-w-0 items-start gap-2.5">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-ui-control font-medium">
                {statusBanner.title}
              </span>
              {statusBanner.description && (
                <span className="text-ui-xs opacity-90">
                  {statusBanner.description}
                </span>
              )}
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            {statusBanner.showManageLink && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={onOpenManage}
              >
                {t("marketplace.goToManageInstances")}
              </Button>
            )}
            {onDismissStatusBanner && (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("marketplace.dismissBanner")}
                onClick={onDismissStatusBanner}
              >
                <X className="size-3.5" />
              </Button>
            )}
          </div>
        </div>
      )}

      {/* Single-row filter pills + right-aligned search bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label={t("marketplace.title")}
          className="flex flex-wrap items-center gap-1.5"
        >
          {FILTER_PILLS.map((pill) => {
            const active = activeFilter === pill.key;
            return (
              <button
                key={pill.key}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`marketplace-filter-${pill.key}`}
                onClick={() => onFilterChange(pill.key)}
                className={cn(
                  "inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-ui-control transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  active
                    ? "border-border-hover bg-selected font-medium text-foreground"
                    : "border-transparent bg-surface text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                )}
              >
                <span>{t(pill.labelKey)}</span>
                <span className="font-mono text-ui-xs tabular-nums text-subtle-foreground">
                  {counts[pill.key]}
                </span>
              </button>
            );
          })}
        </div>

        <AppInputGroup className="w-full max-w-xs border-border bg-panel hover:border-border-hover">
          <InputGroupAddon align="inline-start">
            <Search className="size-3.5 text-subtle-foreground" />
          </InputGroupAddon>
          <AppInputGroupInput
            type="text"
            data-testid="marketplace-search-input"
            value={searchQuery}
            onChange={(event) => onSearchChange(event.target.value)}
            placeholder={t("marketplace.searchPlaceholder")}
            aria-label={t("marketplace.searchLabel")}
          />
          {searchQuery.trim().length > 0 && (
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                size="icon-xs"
                aria-label={t("marketplace.clearSearch")}
                onClick={() => onSearchChange("")}
              >
                <X className="size-3" />
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </AppInputGroup>
      </div>

      {/* Main content states */}
      {isLoading ? (
        <div
          data-testid="marketplace-loading"
          className="flex flex-col items-center justify-center gap-3 rounded-xl border border-border-subtle bg-panel py-16 text-muted-foreground"
        >
          <Spinner className="size-5" />
          <span className="text-ui-control">
            {t("marketplace.loadingCatalog")}
          </span>
        </div>
      ) : isError && entries.length === 0 ? (
        <div
          data-testid="marketplace-error"
          className="flex flex-col items-center justify-center gap-3 rounded-xl border border-border-subtle bg-panel py-14 text-center"
        >
          <p className="text-ui-control text-muted-foreground">
            {t("marketplace.loadFailed")}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            {t("marketplace.retry")}
          </Button>
        </div>
      ) : filteredEntries.length === 0 ? (
        <div
          data-testid="marketplace-empty"
          className="flex flex-col items-center justify-center gap-2 rounded-xl border border-border-subtle bg-panel px-6 py-14 text-center"
        >
          <h2 className="text-ui-base font-medium text-foreground">
            {t("marketplace.emptyResultsTitle")}
          </h2>
          <p className="max-w-md text-ui-sm text-muted-foreground">
            {t("marketplace.emptyResultsDescription")}
          </p>
        </div>
      ) : (
        <div className="@container flex flex-col gap-6">
          {grouped.builtin.length > 0 && (
            <section
              data-testid="marketplace-section-builtin"
              className="flex flex-col gap-3"
            >
              <div className="flex flex-col gap-0.5">
                <h2 className="text-ui-base font-semibold text-foreground">
                  {t("marketplace.sectionBuiltinTitle")}
                </h2>
                <p className="text-ui-xs text-muted-foreground">
                  {t("marketplace.sectionBuiltinDescription")}
                </p>
              </div>
              <div className="grid grid-cols-1 gap-3 @2xl:grid-cols-2">
                {grouped.builtin.map((entry) => (
                  <MarketplaceCard
                    key={entry.id}
                    entry={entry}
                    configuredInstanceIds={resolveConfiguredInstanceIds(
                      entry,
                      configuredInstances,
                    )}
                    busy={busyAgentIds.has(entry.id)}
                    onOpenDetail={onOpenDetail}
                    onPrimaryAction={onCardPrimaryAction}
                  />
                ))}
              </div>
            </section>
          )}

          {grouped.external.length > 0 && (
            <section
              data-testid="marketplace-section-external"
              className="flex flex-col gap-3"
            >
              <div className="flex flex-col gap-0.5">
                <h2 className="text-ui-base font-semibold text-foreground">
                  {t("marketplace.sectionExternalTitle")}
                </h2>
                <p className="text-ui-xs text-muted-foreground">
                  {t("marketplace.sectionExternalDescription")}
                </p>
              </div>
              <div className="grid grid-cols-1 gap-3 @2xl:grid-cols-2">
                {grouped.external.map((entry) => (
                  <MarketplaceCard
                    key={entry.id}
                    entry={entry}
                    configuredInstanceIds={resolveConfiguredInstanceIds(
                      entry,
                      configuredInstances,
                    )}
                    busy={busyAgentIds.has(entry.id)}
                    onOpenDetail={onOpenDetail}
                    onPrimaryAction={onCardPrimaryAction}
                  />
                ))}
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
