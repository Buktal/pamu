/**
 * Stateful container for Settings -> Data & usage -> Usage.
 * Owns strictly usage analytics: bare heading, optional multi-workspace filter,
 * lifetime + ranged dashboard queries, and non-blocking Refresh (immediate local queries + background remote pricing).
 */
import {
  PRICING_CATALOG_TTL_SECS,
  type PricingSyncStatus,
  type UsageDashboardSnapshot,
  type UsageDateRange,
  type Workspace,
} from "@pamu/contracts";
import {
  keepPreviousData,
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Folder, Globe } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { getUsageDashboard, syncModelPricing } from "@/agent/usage";
import { Button } from "@/components/Button";
import { AppSelect } from "@/components/FormField";
import { SettingsPageHeader } from "@/components/SettingsLayout";
import { StatusAlert } from "@/components/StatusAlert";
import { extractErrorMessage } from "@/i18n";
import {
  resolveExistingWorkspaceId,
  usageQueryKey,
  useWorkspacesQuery,
} from "@/state";
import { UsageDashboardBody } from "./UsageDashboardBody";

const ALL_WORKSPACES_VALUE = "__all__";
const PRICING_CATALOG_TTL_MS = PRICING_CATALOG_TTL_SECS * 1_000;

// Determines whether a manual Refresh should also trigger a background remote pricing catalog sync.
export function shouldSyncModelPricingOnRefresh(
  snapshot: UsageDashboardSnapshot | null,
  nowMs: number = Date.now(),
): boolean {
  if (snapshot === null) return true;
  const { pricingStatus, summary } = snapshot;
  if (pricingStatus.syncedAtMs === null) return true;
  if (pricingStatus.lastError !== null) return true;
  if (summary.cost.unknownCostTurns > 0) return true;
  return nowMs - pricingStatus.syncedAtMs >= PRICING_CATALOG_TTL_MS;
}

// Refreshes local usage dashboard queries immediately while syncing stale or missing pricing in the background.
export async function refreshUsageDashboard({
  queryClient,
  snapshot,
  pricingSyncInFlight,
  syncPricing = syncModelPricing,
  nowMs = Date.now(),
}: {
  queryClient: QueryClient;
  snapshot: UsageDashboardSnapshot | null;
  pricingSyncInFlight: { current: boolean };
  syncPricing?: () => Promise<PricingSyncStatus>;
  nowMs?: number;
}): Promise<void> {
  const invalidateDashboard = () =>
    queryClient.invalidateQueries({
      queryKey: usageQueryKey({ kind: "dashboard" }),
    });

  if (
    !pricingSyncInFlight.current &&
    shouldSyncModelPricingOnRefresh(snapshot, nowMs)
  ) {
    const previousSyncedAtMs = snapshot?.pricingStatus.syncedAtMs ?? null;
    const previousLastError = snapshot?.pricingStatus.lastError ?? null;
    pricingSyncInFlight.current = true;
    void syncPricing()
      .then((status) => {
        const recoveredFromError =
          status.lastError === null && previousLastError !== null;
        const syncedNewerCatalog =
          status.lastError === null &&
          status.syncedAtMs !== null &&
          status.syncedAtMs !== previousSyncedAtMs;
        if (syncedNewerCatalog || recoveredFromError) {
          return invalidateDashboard();
        }
        return undefined;
      })
      .catch(() => undefined)
      .finally(() => {
        pricingSyncInFlight.current = false;
      });
  }

  await invalidateDashboard();
}

// Forces a remote model pricing catalog sync on user Retry and invalidates dashboard usage queries.
export async function retryModelPricingSync({
  queryClient,
  pricingSyncInFlight,
  syncPricing = syncModelPricing,
}: {
  queryClient: QueryClient;
  pricingSyncInFlight: { current: boolean };
  syncPricing?: () => Promise<PricingSyncStatus>;
}): Promise<void> {
  if (pricingSyncInFlight.current) return;
  pricingSyncInFlight.current = true;
  try {
    await syncPricing();
  } catch {
    // Backend records structured error in `pricingStatus.lastError`; refresh dashboard to display it.
  } finally {
    pricingSyncInFlight.current = false;
    await queryClient.invalidateQueries({
      queryKey: usageQueryKey({ kind: "dashboard" }),
    });
  }
}

// Renders the bare page heading and optional workspace filter (shown only with > 1 workspace).
function UsageStatsHeader({
  workspaces,
  selectedWorkspaceId,
  onSelectWorkspace,
}: {
  workspaces: readonly Workspace[];
  selectedWorkspaceId: string | null;
  onSelectWorkspace: (workspaceId: string | null) => void;
}) {
  const { t } = useTranslation();

  return (
    <SettingsPageHeader
      title={t("usage.pageTitle")}
      actions={
        workspaces.length > 1 ? (
          <AppSelect
            value={selectedWorkspaceId ?? ALL_WORKSPACES_VALUE}
            onValueChange={(next) =>
              onSelectWorkspace(next === ALL_WORKSPACES_VALUE ? null : next)
            }
            ariaLabel={t("usage.workspaceFilterLabel")}
            testId="usage-workspace-filter"
            triggerClassName="w-48"
            options={[
              {
                value: ALL_WORKSPACES_VALUE,
                label: t("usage.workspaceAll"),
                icon: <Globe />,
              },
              ...workspaces.map((ws) => ({
                value: ws.id,
                label: ws.name,
                icon: <Folder />,
              })),
            ]}
          />
        ) : undefined
      }
    />
  );
}

// Resolves a localized CommandFailure message (including Pamu Error ID) with an explicit fallback label.
export function resolveUsageErrorMessage(
  error: unknown,
  fallback: string,
): string {
  return extractErrorMessage(error) ?? fallback;
}

// Top-level Settings -> Usage section wiring react-query and usage IPC commands to UsageDashboardBody.
export function UsageStatsSection() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();

  const { workspaces } = useWorkspacesQuery();
  const [dateRange, setDateRange] = useState<UsageDateRange>("7d");
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [retryingPricing, setRetryingPricing] = useState(false);
  const pricingSyncInFlightRef = useRef(false);

  const effectiveWorkspaceId = resolveExistingWorkspaceId(
    workspaceId,
    workspaces,
  );

  const lifetimeQuery = useQuery({
    queryKey: usageQueryKey({
      kind: "dashboard",
      dateRange: "all",
      workspaceId: effectiveWorkspaceId,
    }),
    queryFn: () =>
      getUsageDashboard({
        dateRange: "all",
        workspaceId: effectiveWorkspaceId,
      }),
    placeholderData: keepPreviousData,
  });
  const dashboardQuery = useQuery({
    queryKey: usageQueryKey({
      kind: "dashboard",
      dateRange,
      workspaceId: effectiveWorkspaceId,
    }),
    queryFn: () =>
      getUsageDashboard({ dateRange, workspaceId: effectiveWorkspaceId }),
    placeholderData: keepPreviousData,
  });

  const invalidateDashboardUsage = async () => {
    await queryClient.invalidateQueries({
      queryKey: usageQueryKey({ kind: "dashboard" }),
    });
  };

  // Refreshes local usage aggregates immediately while syncing stale/missing remote pricing in the background.
  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await refreshUsageDashboard({
        queryClient,
        snapshot: lifetimeQuery.data ?? dashboardQuery.data ?? null,
        pricingSyncInFlight: pricingSyncInFlightRef,
      });
    } finally {
      setRefreshing(false);
    }
  };

  // Retries remote pricing catalog sync explicitly from the pricing warning banner.
  const handleRetryPricingSync = async () => {
    setRetryingPricing(true);
    try {
      await retryModelPricingSync({
        queryClient,
        pricingSyncInFlight: pricingSyncInFlightRef,
      });
    } finally {
      setRetryingPricing(false);
    }
  };

  const dashboard = dashboardQuery.data ?? null;
  const lifetimeSnapshot = lifetimeQuery.data ?? null;
  const rawError = lifetimeQuery.isError
    ? lifetimeQuery.error
    : dashboardQuery.isError
      ? dashboardQuery.error
      : null;
  const queryError =
    rawError !== null
      ? resolveUsageErrorMessage(rawError, t("usage.loadError"))
      : null;
  const isInitialLoading =
    (lifetimeQuery.isLoading && lifetimeSnapshot === null) ||
    (dashboardQuery.isLoading && dashboard === null);

  return (
    <div className="flex flex-col gap-6">
      <UsageStatsHeader
        workspaces={workspaces}
        selectedWorkspaceId={effectiveWorkspaceId}
        onSelectWorkspace={setWorkspaceId}
      />

      {queryError ? (
        <StatusAlert
          tone="destructive"
          role="alert"
          title={queryError}
          action={
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void invalidateDashboardUsage()}
            >
              {t("usage.retry")}
            </Button>
          }
        />
      ) : isInitialLoading ? (
        <section className="flex items-center justify-center rounded-xl bg-surface p-8 text-center text-sm text-muted-foreground">
          {t("usage.loading")}
        </section>
      ) : dashboard && lifetimeSnapshot ? (
        <UsageDashboardBody
          lifetimeSnapshot={lifetimeSnapshot}
          snapshot={dashboard}
          dateRange={dateRange}
          onDateRangeChange={setDateRange}
          refreshing={refreshing}
          onRefresh={() => void handleRefresh()}
          retryingPricing={retryingPricing}
          onRetryPricingSync={() => void handleRetryPricingSync()}
        />
      ) : null}
    </div>
  );
}
