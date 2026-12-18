/**
 * Stateful container for Settings -> Data & Stats -> Usage Stats.
 * Uses `@tanstack/react-query` for dashboard & runtime-status queries, manages origin filtering,
 * date range, dual tabs (`app-usage | runtime-status`), pricing sync, external CLI scanning,
 * instance re-probing, and `ConfirmDialog` + `useModalScope`-protected local usage reset.
 */
import type {
  PricingSyncStatus,
  RuntimeStatusSnapshot,
  UsageDateRange,
  Workspace,
} from "@pamu/contracts";
import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { cn } from "cn";
import { Check, ChevronDown, Folder, Globe, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { probeProviderInstance } from "@/agent/client";
import {
  getRuntimeStatus,
  getUsageDashboard,
  resetUsageStats,
  subscribeRuntimeQuotaUpdated,
  syncModelPricing,
} from "@/agent/usage";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import { SegmentedControl } from "@/components/SegmentedControl";
import { SettingsCard, SettingsPageHeader } from "@/components/SettingsLayout";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  resolveExistingWorkspaceId,
  type UsageSettingsTab,
  useModalScope,
  useNavigationStore,
  useWorkspacesQuery,
} from "@/state";
import { AppUsageBody } from "./AppUsageBody";
import { RuntimeStatusBody } from "./RuntimeStatusBody";

// Shows the loading placeholder whenever the currently visible usage tab still lacks data.
export function shouldShowUsageTabLoading(params: {
  activeTab: UsageSettingsTab;
  loading: boolean;
  hasDashboard: boolean;
  hasRuntimeStatus: boolean;
}): boolean {
  if (!params.loading) return false;
  return params.activeTab === "app-usage"
    ? !params.hasDashboard
    : !params.hasRuntimeStatus;
}

// Renders the header title, pricing sync button, and sync status pill.
function UsageStatsHeader({
  syncingPricing,
  pricingStatus,
  onSyncPricing,
}: {
  syncingPricing: boolean;
  pricingStatus?: PricingSyncStatus;
  onSyncPricing: () => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      <SettingsPageHeader
        title={t("usage.pageTitle")}
        description={t("usage.pageDescription")}
        actions={
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={syncingPricing}
            onClick={onSyncPricing}
          >
            <RefreshCw
              data-icon="inline-start"
              className={cn(syncingPricing && "animate-spin")}
            />
            {syncingPricing
              ? t("usage.syncingPricing")
              : t("usage.syncPricing")}
          </Button>
        }
      />

      {pricingStatus && (
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge tone="neutral" className="font-normal">
            {pricingStatus.modelCount > 0
              ? t("usage.pricingSyncedModels", {
                  count: pricingStatus.modelCount,
                })
              : t("usage.pricingUnsynced")}
            {pricingStatus.usingCachedFallback
              ? ` · ${t("usage.pricingCachedFallback")}`
              : ""}
          </StatusBadge>
        </div>
      )}
    </>
  );
}

// Renders the dual-view tab bar (`App Usage` / `Runtime Status`) and optional workspace filter dropdown.
function UsageTabToolbar({
  activeTab,
  onTabChange,
  workspaces,
  selectedWorkspaceId,
  onSelectWorkspace,
}: {
  activeTab: UsageSettingsTab;
  onTabChange: (tab: UsageSettingsTab) => void;
  workspaces: readonly Workspace[];
  selectedWorkspaceId: string | null;
  onSelectWorkspace: (workspaceId: string | null) => void;
}) {
  const { t } = useTranslation();
  const selectedWorkspace =
    workspaces.find((ws) => ws.id === selectedWorkspaceId) ?? null;

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle pb-3">
      <SegmentedControl<UsageSettingsTab>
        value={activeTab}
        onValueChange={onTabChange}
        ariaLabel={t("usage.pageTitle")}
        size="sm"
        options={[
          { value: "app-usage", label: t("usage.tabAppUsage") },
          { value: "runtime-status", label: t("usage.tabRuntimeStatus") },
        ]}
      />

      {activeTab === "app-usage" && workspaces.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="usage-workspace-filter"
                aria-label={t("usage.workspaceFilterLabel")}
              />
            }
          >
            {selectedWorkspace ? (
              <Folder data-icon="inline-start" />
            ) : (
              <Globe data-icon="inline-start" />
            )}
            <span className="max-w-44 truncate">
              {selectedWorkspace
                ? selectedWorkspace.name
                : t("usage.workspaceAll")}
            </span>
            <ChevronDown data-icon="inline-end" />
          </DropdownMenuTrigger>
          <AppDropdownMenuContent align="end" className="min-w-48">
            <DropdownMenuGroup>
              <AppDropdownMenuItem
                onClick={() => onSelectWorkspace(null)}
                className="justify-between gap-2"
              >
                <span className="flex items-center gap-2 truncate">
                  <Globe className="size-3.5 text-muted-foreground" />
                  {t("usage.workspaceAll")}
                </span>
                {selectedWorkspaceId === null && (
                  <Check className="size-3.5 text-foreground" />
                )}
              </AppDropdownMenuItem>
              {workspaces.map((ws) => (
                <AppDropdownMenuItem
                  key={ws.id}
                  onClick={() => onSelectWorkspace(ws.id)}
                  className="justify-between gap-2"
                >
                  <span className="flex items-center gap-2 truncate">
                    <Folder className="size-3.5 text-muted-foreground" />
                    <span className="truncate">{ws.name}</span>
                  </span>
                  {selectedWorkspaceId === ws.id && (
                    <Check className="size-3.5 text-foreground" />
                  )}
                </AppDropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          </AppDropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}

// Top-level Settings -> Usage Stats section wiring react-query and backend IPC commands to AppUsageBody & RuntimeStatusBody.
export function UsageStatsSection() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const activeTab = useNavigationStore((s) => s.usageSettingsTab);
  const setUsageSettingsTab = useNavigationStore((s) => s.setUsageSettingsTab);
  const selectThread = useNavigationStore((s) => s.selectThread);
  const openProviderSettings = useNavigationStore(
    (s) => s.openProviderSettings,
  );

  const { workspaces } = useWorkspacesQuery();
  const [dateRange, setDateRange] = useState<UsageDateRange>("30d");
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [syncingPricing, setSyncingPricing] = useState(false);
  const [probingInstanceIds, setProbingInstanceIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const probingRef = useRef<Set<string>>(new Set());
  const [resetDialogOpen, setResetDialogOpen] = useState(false);
  const [resetting, setResetting] = useState(false);

  const effectiveWorkspaceId = resolveExistingWorkspaceId(
    workspaceId,
    workspaces,
  );

  useModalScope("usage-reset-confirm", resetDialogOpen);

  const dashboardQuery = useQuery({
    queryKey: ["usage", "dashboard", dateRange, effectiveWorkspaceId],
    queryFn: () =>
      getUsageDashboard({ dateRange, workspaceId: effectiveWorkspaceId }),
    placeholderData: keepPreviousData,
  });
  const runtimeStatusQuery = useQuery({
    queryKey: ["usage", "runtime-status"],
    queryFn: () => getRuntimeStatus(),
  });

  // Applies throttled passive or refreshed quota-window events into the live Runtime Status cache.
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;
    void subscribeRuntimeQuotaUpdated((event) => {
      if (!active) return;
      queryClient.setQueryData<RuntimeStatusSnapshot>(
        ["usage", "runtime-status"],
        (prev) => {
          if (!prev) return prev;
          let matched = false;
          const instances = prev.instances.map((item) => {
            if (item.instanceId !== event.instanceId) return item;
            matched = true;
            return { ...item, quotaWindows: event.quotaWindows };
          });
          return matched ? { ...prev, instances } : prev;
        },
      );
    }).then((fn) => {
      if (!active) {
        fn();
      } else {
        unlisten = fn;
      }
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [queryClient]);

  const invalidateAllUsage = async () => {
    await queryClient.invalidateQueries({ queryKey: ["usage"] });
  };

  const handleSyncPricing = async () => {
    setSyncingPricing(true);
    setActionError(null);
    try {
      await syncModelPricing();
      await invalidateAllUsage();
    } catch {
      setActionError(t("usage.actionError"));
    } finally {
      setSyncingPricing(false);
    }
  };

  const handleReprobe = async (instanceId: string) => {
    if (probingRef.current.has(instanceId)) return;
    probingRef.current.add(instanceId);
    setProbingInstanceIds(new Set(probingRef.current));
    setActionError(null);
    try {
      await probeProviderInstance(instanceId);
      await queryClient.invalidateQueries({
        queryKey: ["usage", "runtime-status"],
      });
    } catch {
      setActionError(t("usage.actionError"));
    } finally {
      probingRef.current.delete(instanceId);
      setProbingInstanceIds(new Set(probingRef.current));
    }
  };

  const handleConfirmReset = async () => {
    setResetting(true);
    setActionError(null);
    try {
      await resetUsageStats();
      setResetDialogOpen(false);
      await invalidateAllUsage();
    } catch {
      setActionError(t("usage.actionError"));
    } finally {
      setResetting(false);
    }
  };

  const dashboard = dashboardQuery.data ?? null;
  const runtimeStatus = runtimeStatusQuery.data ?? null;
  const activeQuery =
    activeTab === "app-usage" ? dashboardQuery : runtimeStatusQuery;
  const queryError = activeQuery.isError ? t("usage.loadError") : null;
  const loading = activeQuery.isLoading;

  return (
    <div className="flex flex-col gap-5">
      <UsageStatsHeader
        syncingPricing={syncingPricing}
        pricingStatus={dashboard?.pricingStatus ?? runtimeStatus?.pricingStatus}
        onSyncPricing={() => void handleSyncPricing()}
      />

      <UsageTabToolbar
        activeTab={activeTab}
        onTabChange={setUsageSettingsTab}
        workspaces={workspaces}
        selectedWorkspaceId={effectiveWorkspaceId}
        onSelectWorkspace={setWorkspaceId}
      />

      {actionError && (
        <StatusAlert tone="destructive" role="alert" title={actionError} />
      )}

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
      ) : shouldShowUsageTabLoading({
          activeTab,
          loading,
          hasDashboard: dashboard !== null,
          hasRuntimeStatus: runtimeStatus !== null,
        }) ? (
        <SettingsCard
          divided={false}
          className="items-center justify-center p-8 text-center text-sm text-muted-foreground"
        >
          {t("usage.loading")}
        </SettingsCard>
      ) : activeTab === "app-usage" && dashboard ? (
        <AppUsageBody
          snapshot={dashboard}
          dateRange={dateRange}
          onDateRangeChange={setDateRange}
          onOpenThread={(threadId) => selectThread(threadId)}
          onRequestReset={() => setResetDialogOpen(true)}
        />
      ) : activeTab === "runtime-status" && runtimeStatus ? (
        <RuntimeStatusBody
          snapshot={runtimeStatus}
          probingInstanceIds={probingInstanceIds}
          onReprobe={(id) => void handleReprobe(id)}
          onOpenMarketplace={(id) => openProviderSettings(id)}
        />
      ) : null}

      <ConfirmDialog
        open={resetDialogOpen}
        onOpenChange={setResetDialogOpen}
        tone="destructive"
        busy={resetting}
        locked={resetting}
        title={t("usage.resetDialogTitle")}
        description={t("usage.resetDialogDescription")}
        footer={
          <>
            <Button
              type="button"
              variant="outline"
              disabled={resetting}
              onClick={() => setResetDialogOpen(false)}
            >
              {t("usage.resetCancel")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={resetting}
              onClick={() => void handleConfirmReset()}
            >
              {resetting ? t("usage.resetting") : t("usage.resetConfirm")}
            </Button>
          </>
        }
      />
    </div>
  );
}
