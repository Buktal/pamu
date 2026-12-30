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
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  RefreshCw,
  Search,
  SlidersHorizontal,
  WifiOff,
  X,
} from "lucide-react";
import { type ReactNode, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import {
  SettingsCard,
  SettingsPageHeader,
  SettingsResourceGroupHeader,
} from "@/components/SettingsLayout";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { TranslationKey } from "@/i18n";
import { handleImeSafeSearchEscape } from "@/lib/ime";
import { MarketplaceCard } from "./MarketplaceCard";
import {
  computeMarketplaceFilterCounts,
  filterMarketplaceEntries,
  groupMarketplaceEntries,
  type MarketplaceCardPrimaryAction,
  type MarketplaceFilterKey,
  resolveConfiguredInstanceIds,
} from "./marketplaceModel";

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
  viewSwitcher?: ReactNode;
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

// Renders the Marketplace filter line tabs and IME-safe search bar.
function MarketplaceFilterBar({
  counts,
  activeFilter,
  searchQuery,
  onFilterChange,
  onSearchChange,
}: {
  counts: Record<MarketplaceFilterKey, number>;
  activeFilter: MarketplaceFilterKey;
  searchQuery: string;
  onFilterChange: (filter: MarketplaceFilterKey) => void;
  onSearchChange: (query: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <Tabs
        value={activeFilter}
        onValueChange={(next) => {
          if (typeof next === "string") {
            onFilterChange(next as MarketplaceFilterKey);
          }
        }}
      >
        <TabsList
          variant="line"
          aria-label={t("marketplace.title")}
          className="h-auto flex-wrap gap-4 border-b border-border-subtle bg-transparent p-0"
        >
          {FILTER_PILLS.map((pill) => {
            const showCount = pill.key === "all" || counts[pill.key] > 0;
            return (
              <TabsTrigger
                key={pill.key}
                value={pill.key}
                data-testid={`marketplace-filter-${pill.key}`}
                className="h-auto flex-none gap-1.5 rounded-none border-0 bg-transparent px-1 pb-2 text-sm font-medium text-muted-foreground hover:text-foreground data-active:bg-transparent data-active:text-foreground"
              >
                <span>{t(pill.labelKey)}</span>
                {showCount && (
                  <span className="font-mono text-xs tabular-nums text-subtle-foreground">
                    {counts[pill.key]}
                  </span>
                )}
              </TabsTrigger>
            );
          })}
        </TabsList>
      </Tabs>

      <AppInputGroup className="h-8 w-full max-w-xs rounded-lg border-input-border bg-input hover:border-border-hover">
        <InputGroupAddon align="inline-start">
          <Search className="size-4 text-subtle-foreground" />
        </InputGroupAddon>
        <AppInputGroupInput
          type="text"
          data-testid="marketplace-search-input"
          value={searchQuery}
          onChange={(event) => onSearchChange(event.target.value)}
          onKeyDown={(event) =>
            handleImeSafeSearchEscape(event, searchQuery, () =>
              onSearchChange(""),
            )
          }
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
  );
}

// Renders the responsive 2-column grid of Marketplace discovery cards.
function MarketplaceCardGrid({
  entries,
  configuredInstances,
  busyAgentIds,
  onOpenDetail,
  onCardPrimaryAction,
}: {
  entries: readonly MarketplaceAgentEntry[];
  configuredInstances: readonly ProviderInstanceConfig[];
  busyAgentIds: ReadonlySet<string>;
  onOpenDetail: (agentId: string) => void;
  onCardPrimaryAction: (
    entry: MarketplaceAgentEntry,
    action: MarketplaceCardPrimaryAction,
  ) => void;
}) {
  return (
    <div className="grid grid-cols-1 gap-x-6 gap-y-1 @2xl:grid-cols-2">
      {entries.map((entry) => (
        <MarketplaceCard
          key={entry.id}
          entry={entry}
          configuredInstanceIds={resolveConfiguredInstanceIds(
            entry,
            configuredInstances,
          )}
          busy={busyAgentIds.has(entry.id)}
          showOriginBadge={false}
          onOpenDetail={onOpenDetail}
          onPrimaryAction={onCardPrimaryAction}
        />
      ))}
    </div>
  );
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
  viewSwitcher,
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
    () => filterMarketplaceEntries(entries, activeFilter, searchQuery, t),
    [entries, activeFilter, searchQuery, t],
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
      className="mx-auto flex w-full max-w-4xl flex-col gap-6"
    >
      {/* Marketplace header */}
      <SettingsPageHeader
        title={t("marketplace.title")}
        actions={
          <>
            <Button
              type="button"
              variant="outline"
              size="lg"
              disabled={isCheckingUpdates || isLoading}
              data-testid="marketplace-check-updates-button"
              onClick={onCheckUpdates}
            >
              {isCheckingUpdates ? (
                <AppSpinner data-icon="inline-start" />
              ) : (
                <RefreshCw data-icon="inline-start" />
              )}
              <span>
                {isCheckingUpdates
                  ? t("marketplace.checkingUpdates")
                  : t("marketplace.checkUpdates")}
              </span>
            </Button>

            {!viewSwitcher && (
              <Button
                type="button"
                variant="outline"
                size="lg"
                data-testid="marketplace-open-manage-button"
                onClick={onOpenManage}
              >
                <SlidersHorizontal data-icon="inline-start" />
                <span>{t("marketplace.viewManage")}</span>
              </Button>
            )}
          </>
        }
      />

      {viewSwitcher}

      {/* Offline cache / unreachable registry notice */}
      {showOfflineBanner && (
        <StatusAlert
          tone="warning"
          role="status"
          data-testid="marketplace-offline-banner"
          icon={<WifiOff />}
          title={t("marketplace.offlineBannerTitle")}
          description={
            cachedTimeLabel
              ? t("marketplace.offlineBannerCachedAt", {
                  time: cachedTimeLabel,
                })
              : t("marketplace.offlineBannerFallback")
          }
          action={
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={isCheckingUpdates}
              onClick={onCheckUpdates}
            >
              {t("marketplace.retry")}
            </Button>
          }
        />
      )}

      {/* Action outcome banner (e.g. added to Pamu or 64-instance cap reached) */}
      {statusBanner && (
        <StatusAlert
          tone={
            statusBanner.tone === "warning"
              ? "warning"
              : statusBanner.tone === "error"
                ? "destructive"
                : "success"
          }
          role="status"
          data-testid="marketplace-status-banner"
          icon={
            statusBanner.tone === "warning" ? (
              <AlertTriangle />
            ) : statusBanner.tone === "error" ? (
              <AlertCircle />
            ) : (
              <CheckCircle2 />
            )
          }
          title={statusBanner.title}
          description={statusBanner.description}
          action={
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
          }
        />
      )}

      {/* Single-row filter tabs + right-aligned search bar */}
      <MarketplaceFilterBar
        counts={counts}
        activeFilter={activeFilter}
        searchQuery={searchQuery}
        onFilterChange={onFilterChange}
        onSearchChange={onSearchChange}
      />

      {/* Main content states */}
      {isLoading ? (
        <SettingsCard
          divided={false}
          testId="marketplace-loading"
          className="items-center justify-center gap-3 py-16 text-muted-foreground"
        >
          <AppSpinner className="size-5" />
          <span className="text-sm">{t("marketplace.loadingCatalog")}</span>
        </SettingsCard>
      ) : isError && entries.length === 0 ? (
        <SettingsCard
          divided={false}
          testId="marketplace-error"
          className="items-center justify-center gap-3 py-14 text-center"
        >
          <p className="text-sm text-muted-foreground">
            {t("marketplace.loadFailed")}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            {t("marketplace.retry")}
          </Button>
        </SettingsCard>
      ) : filteredEntries.length === 0 ? (
        <SettingsCard
          divided={false}
          testId="marketplace-empty"
          className="items-center justify-center gap-2 px-6 py-14 text-center"
        >
          <h2 className="text-base font-medium text-foreground">
            {t("marketplace.emptyResultsTitle")}
          </h2>
          <p className="max-w-md text-sm text-muted-foreground">
            {t("marketplace.emptyResultsDescription")}
          </p>
          {(activeFilter !== "all" || searchQuery.trim().length > 0) && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="marketplace-clear-filters"
              onClick={() => {
                onFilterChange("all");
                onSearchChange("");
              }}
              className="mt-2"
            >
              {t("archive.clearFiltersAction")}
            </Button>
          )}
        </SettingsCard>
      ) : (
        <div className="@container flex flex-col gap-6">
          {grouped.builtin.length > 0 && (
            <section
              data-testid="marketplace-section-builtin"
              aria-label={t("marketplace.sectionBuiltinTitle")}
              className="flex flex-col gap-2"
            >
              <SettingsResourceGroupHeader
                title={t("marketplace.sectionBuiltinTitle")}
                count={grouped.builtin.length}
              />
              <MarketplaceCardGrid
                entries={grouped.builtin}
                configuredInstances={configuredInstances}
                busyAgentIds={busyAgentIds}
                onOpenDetail={onOpenDetail}
                onCardPrimaryAction={onCardPrimaryAction}
              />
            </section>
          )}

          {grouped.external.length > 0 && (
            <section
              data-testid="marketplace-section-external"
              aria-label={t("marketplace.sectionExternalTitle")}
              className="flex flex-col gap-3"
            >
              <SettingsResourceGroupHeader
                title={t("marketplace.sectionExternalTitle")}
                count={grouped.external.length}
              />
              <div className="flex flex-col gap-5">
                {grouped.externalDirect.length > 0 && (
                  <div
                    data-testid="marketplace-section-external-direct"
                    className="flex flex-col gap-2"
                  >
                    {grouped.externalWebsite.length > 0 && (
                      <h3 className="flex items-center gap-1.5 text-sm font-medium text-muted-foreground">
                        <span>
                          {t("marketplace.sectionExternalDirectTitle")}
                        </span>
                        <span className="font-mono text-xs font-normal tabular-nums text-subtle-foreground">
                          {grouped.externalDirect.length}
                        </span>
                      </h3>
                    )}
                    <MarketplaceCardGrid
                      entries={grouped.externalDirect}
                      configuredInstances={configuredInstances}
                      busyAgentIds={busyAgentIds}
                      onOpenDetail={onOpenDetail}
                      onCardPrimaryAction={onCardPrimaryAction}
                    />
                  </div>
                )}

                {grouped.externalWebsite.length > 0 && (
                  <div
                    data-testid="marketplace-section-external-website"
                    className="flex flex-col gap-2"
                  >
                    <h3 className="flex items-center gap-1.5 text-sm font-medium text-muted-foreground">
                      <span>
                        {t("marketplace.sectionExternalWebsiteTitle")}
                      </span>
                      <span className="font-mono text-xs font-normal tabular-nums text-subtle-foreground">
                        {grouped.externalWebsite.length}
                      </span>
                    </h3>
                    <MarketplaceCardGrid
                      entries={grouped.externalWebsite}
                      configuredInstances={configuredInstances}
                      busyAgentIds={busyAgentIds}
                      onOpenDetail={onOpenDetail}
                      onCardPrimaryAction={onCardPrimaryAction}
                    />
                  </div>
                )}
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
