/**
 * Stateful container for Settings -> Data & usage -> Usage.
 * Owns strictly usage analytics: bare heading, optional multi-workspace filter,
 * lifetime + ranged dashboard queries, and unified Refresh (local queries + remote pricing).
 */
import type { UsageDateRange, Workspace } from "@pamu/contracts";
import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Folder, Globe } from "lucide-react";
import { useState } from "react";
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
            triggerClassName="w-52"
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

  const invalidateAllUsage = async () => {
    await queryClient.invalidateQueries({ queryKey: usageQueryKey() });
  };

  // Syncs remote pricing first, then refreshes local usage aggregates once without letting offline pricing block.
  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await syncModelPricing().catch(() => undefined);
      await invalidateAllUsage();
    } finally {
      setRefreshing(false);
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
              onClick={() => void invalidateAllUsage()}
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
        />
      ) : null}
    </div>
  );
}
