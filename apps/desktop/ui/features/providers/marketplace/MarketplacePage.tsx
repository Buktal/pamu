/**
 * Top-level three-view Agent Marketplace page (`store` / `detail` / `manage`).
 * Unifies discovery cards, single-agent detail workbench (with pre-execution confirmation,
 * secondary safe local CLI uninstall, and 3-way ACP authentication), and multi-account
 * instance management (`ProviderSetupPanel` + Custom Local ACP).
 */
import type {
  CliGuidanceAction,
  MarketplaceAgentEntry,
  ProviderInstanceConfig,
} from "@pamu/contracts";
import { ArrowLeft, Plus, RefreshCw } from "lucide-react";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { SegmentedControl } from "@/components/SegmentedControl";
import { SettingsPageHeader } from "@/components/SettingsLayout";
import { AppSpinner } from "@/components/Spinner";
import {
  DeleteProviderInstanceDialog,
  ProviderSetupPanel,
  useProviderInstances,
  useProviderTerminalRoot,
} from "@/features/providers";
import { extractErrorMessage } from "@/i18n";
import {
  appToast,
  type MarketplaceView,
  type TerminalExecutionRootRef,
  useNavigationStore,
} from "@/state";
import { MarketplaceCommandDialog } from "./MarketplaceCommandDialog";
import { MarketplaceDetailView } from "./MarketplaceDetailView";
import {
  type MarketplaceStoreBanner,
  MarketplaceStoreView,
} from "./MarketplaceStoreView";
import {
  buildMarketplaceInstanceInput,
  type MarketplaceCardPrimaryAction,
  type MarketplaceFilterKey,
  resolveConfiguredInstanceIds,
} from "./marketplaceModel";
import { useMarketplaceCatalog } from "./useMarketplaceCatalog";

export interface MarketplacePageProps {
  viewOverride?: MarketplaceView;
}

const MARKETPLACE_SCROLL_CLASS =
  "min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-x-none px-4 pt-4 pb-10 lg:px-8";

// Renders the global instance management view (`manage`) reusing ProviderSetupPanel.
export function MarketplaceManageView({
  terminalRoot,
  viewSwitcher,
  onBackToStore,
}: {
  terminalRoot?: TerminalExecutionRootRef | null;
  viewSwitcher?: ReactNode;
  onBackToStore: () => void;
}) {
  const { t } = useTranslation();
  const { instances, anyProbing, recheckAll } = useProviderInstances();
  const editingInstanceId = useNavigationStore(
    (state) => state.editingSettingsInstanceId,
  );
  const isEditingExisting = Boolean(
    editingInstanceId &&
      instances.some((entry) => entry.instance.id === editingInstanceId),
  );
  const [addInstanceOpen, setAddInstanceOpen] = useState(false);

  if (isEditingExisting) {
    return (
      <div
        data-testid="marketplace-manage-view"
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <ProviderSetupPanel
          addDialogOpen={addInstanceOpen}
          onAddDialogOpenChange={setAddInstanceOpen}
          terminalRoot={terminalRoot}
        />
      </div>
    );
  }

  return (
    <div
      data-testid="marketplace-manage-view"
      className={MARKETPLACE_SCROLL_CLASS}
    >
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-6">
        <SettingsPageHeader
          title={
            viewSwitcher ? t("marketplace.title") : t("marketplace.manageTitle")
          }
          actions={
            <>
              <Button
                type="button"
                variant="outline"
                size="lg"
                disabled={anyProbing}
                data-testid="marketplace-recheck-all-button"
                onClick={() => void recheckAll()}
              >
                {anyProbing ? (
                  <AppSpinner data-icon="inline-start" />
                ) : (
                  <RefreshCw data-icon="inline-start" />
                )}
                {t("provider.recheckAll")}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="lg"
                data-testid="marketplace-add-instance-button"
                onClick={() => setAddInstanceOpen(true)}
              >
                <Plus data-icon="inline-start" />
                {t("marketplace.addCustomAcpAction")}
              </Button>
            </>
          }
        />

        {viewSwitcher ?? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="marketplace-manage-back"
            onClick={onBackToStore}
            className="w-fit"
          >
            <ArrowLeft data-icon="inline-start" />
            {t("marketplace.backToStore")}
          </Button>
        )}

        <ProviderSetupPanel
          addDialogOpen={addInstanceOpen}
          onAddDialogOpenChange={setAddInstanceOpen}
          terminalRoot={terminalRoot}
        />
      </div>
    </div>
  );
}

// Renders the two-tab switcher uniting Configured instances and Discover catalog.
function MarketplaceViewTabs({
  activeView,
  onChange,
}: {
  activeView: MarketplaceView;
  onChange: (next: "manage" | "store") => void;
}) {
  const { t } = useTranslation();
  return (
    <SegmentedControl
      value={activeView === "manage" ? "manage" : "store"}
      onValueChange={onChange}
      ariaLabel={t("marketplace.sectionTabsAria")}
      options={[
        {
          value: "manage",
          label: t("marketplace.tabConfigured"),
          testId: "marketplace-open-manage-button",
        },
        {
          value: "store",
          label: t("marketplace.tabDiscover"),
          testId: "marketplace-open-store-button",
        },
      ]}
      className="w-fit"
    />
  );
}

// Builds the create-instance payload for cloning an additional isolated account of an agent.
function resolveClonedInstanceInput(
  entry: MarketplaceAgentEntry,
  configuredInstances: readonly ProviderInstanceConfig[],
) {
  const base = buildMarketplaceInstanceInput(entry);
  const existingCount = resolveConfiguredInstanceIds(
    entry,
    configuredInstances,
  ).length;
  return { ...base, displayName: `${entry.name} (${existingCount + 1})` };
}

// Routes a discovery card's primary CTA to add, manage, or official CLI guidance.
function dispatchMarketplaceCardAction(params: {
  entry: MarketplaceAgentEntry;
  action: MarketplaceCardPrimaryAction;
  configuredInstances: readonly ProviderInstanceConfig[];
  onAdd: (entry: MarketplaceAgentEntry) => void;
  onManage: (instanceId: string | undefined) => void;
  onGuide: (entry: MarketplaceAgentEntry, action: CliGuidanceAction) => void;
}) {
  const { entry, action, configuredInstances, onAdd, onManage, onGuide } =
    params;
  if (action === "add_to_pamu") {
    onAdd(entry);
    return;
  }
  if (action === "manage") {
    const instanceIds = resolveConfiguredInstanceIds(
      entry,
      configuredInstances,
    );
    onManage(instanceIds[0]);
    return;
  }
  onGuide(entry, action === "upgrade" ? "upgrade" : "install");
}

// Three-view Agent Marketplace container mounted inside the main floating shell canvas.
export function MarketplacePage({ viewOverride }: MarketplacePageProps) {
  const { t } = useTranslation();
  const storeView = useNavigationStore((state) => state.marketplaceView);
  const activeView = viewOverride ?? storeView;
  const selectedAgentId = useNavigationStore(
    (state) => state.selectedMarketplaceAgentId,
  );
  const setMarketplaceView = useNavigationStore(
    (state) => state.setMarketplaceView,
  );
  const selectMarketplaceAgent = useNavigationStore(
    (state) => state.selectMarketplaceAgent,
  );
  const openMarketplace = useNavigationStore((state) => state.openMarketplace);
  const runGuardedSettingsNavigation = useNavigationStore(
    (state) => state.runGuardedSettingsNavigation,
  );

  const [activeFilter, setActiveFilter] = useState<MarketplaceFilterKey>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [statusBanner, setStatusBanner] =
    useState<MarketplaceStoreBanner | null>(null);
  const [guidanceDialog, setGuidanceDialog] = useState<{
    entry: MarketplaceAgentEntry;
    action: CliGuidanceAction;
  } | null>(null);
  const [pendingDeleteInstance, setPendingDeleteInstance] =
    useState<ProviderInstanceConfig | null>(null);

  const catalog = useMarketplaceCatalog();
  const providers = useProviderInstances();
  const terminalRoot = useProviderTerminalRoot();

  const selectedEntry = useMemo(
    () =>
      selectedAgentId
        ? (catalog.entries.find((entry) => entry.id === selectedAgentId) ??
          null)
        : null,
    [catalog.entries, selectedAgentId],
  );

  // Handles explicit on-demand addition of an agent to Pamu, surfacing clear 64-instance limit guidance when full.
  const handleAddAgentToPamu = useCallback(
    async (entry: MarketplaceAgentEntry) => {
      const outcome = await catalog.addAgentToPamu(entry);
      if (outcome.status === "added") {
        appToast.success(t("marketplace.addedNotice", { name: entry.name }));
        void providers.recheckInstance(outcome.instance.id);
      } else if (outcome.status === "limit_reached") {
        setStatusBanner({
          tone: "warning",
          title: t("marketplace.instanceLimitReachedTitle", {
            max: outcome.maxInstances,
          }),
          description: t("marketplace.instanceLimitReachedDescription"),
          showManageLink: true,
        });
      } else if (outcome.status === "already_exists") {
        openMarketplace({ view: "manage", instanceId: outcome.instanceId });
      }
    },
    [catalog, openMarketplace, providers, t],
  );

  // Creates an additional isolated account instance for the viewed agent when below the 64-instance cap.
  const handleCloneInstance = useCallback(
    async (entry: MarketplaceAgentEntry) => {
      if (providers.atInstanceLimit) return;
      const created = await providers.createInstance(
        resolveClonedInstanceInput(entry, catalog.configuredInstances),
      );
      if (created) void providers.recheckInstance(created.id);
    },
    [catalog.configuredInstances, providers],
  );

  // Opens the read-only official-channel CLI command guidance dialog for install, upgrade, or uninstall.
  const handleTriggerCliAction = useCallback(
    (entry: MarketplaceAgentEntry, action: CliGuidanceAction) => {
      setGuidanceDialog({ entry, action });
    },
    [],
  );

  // Dispatches the single primary button on a discovery card to explicit add, manage, or pre-execution confirm.
  const handleCardPrimaryAction = useCallback(
    (entry: MarketplaceAgentEntry, action: MarketplaceCardPrimaryAction) =>
      dispatchMarketplaceCardAction({
        entry,
        action,
        configuredInstances: catalog.configuredInstances,
        onAdd: (target) => void handleAddAgentToPamu(target),
        onManage: (instanceId) =>
          openMarketplace({ view: "manage", instanceId }),
        onGuide: (target, cliAction) => {
          handleTriggerCliAction(target, cliAction);
        },
      }),
    [
      catalog.configuredInstances,
      handleAddAgentToPamu,
      handleTriggerCliAction,
      openMarketplace,
    ],
  );

  const handleOpenDetail = useCallback(
    (agentId: string) => {
      selectMarketplaceAgent(agentId);
    },
    [selectMarketplaceAgent],
  );

  const handleSelectMarketplaceView = useCallback(
    (nextView: MarketplaceView) => {
      if (nextView === activeView) return;
      runGuardedSettingsNavigation(() => setMarketplaceView(nextView));
    },
    [activeView, runGuardedSettingsNavigation, setMarketplaceView],
  );

  return (
    <div
      data-testid="marketplace-page"
      data-marketplace-view={activeView}
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      {activeView === "store" && (
        <div className={MARKETPLACE_SCROLL_CLASS}>
          <MarketplaceStoreView
            snapshot={catalog.snapshot}
            configuredInstances={catalog.configuredInstances}
            isLoading={catalog.isLoading}
            isError={catalog.isError}
            isCheckingUpdates={catalog.isCheckingUpdates}
            busyAgentIds={catalog.busyAgentIds}
            activeFilter={activeFilter}
            searchQuery={searchQuery}
            statusBanner={statusBanner}
            viewSwitcher={
              <MarketplaceViewTabs
                activeView={activeView}
                onChange={handleSelectMarketplaceView}
              />
            }
            onFilterChange={setActiveFilter}
            onSearchChange={setSearchQuery}
            onCheckUpdates={() =>
              void catalog.checkUpdates().catch((error) => {
                appToast.error(
                  extractErrorMessage(error) ?? t("marketplace.loadFailed"),
                );
              })
            }
            onRetry={() => void catalog.refetch()}
            onOpenManage={() => handleSelectMarketplaceView("manage")}
            onOpenDetail={handleOpenDetail}
            onCardPrimaryAction={handleCardPrimaryAction}
            onDismissStatusBanner={() => setStatusBanner(null)}
          />
        </div>
      )}

      {activeView === "detail" && (
        <div className={MARKETPLACE_SCROLL_CLASS}>
          <MarketplaceDetailView
            entry={selectedEntry}
            allInstances={providers.instances}
            atInstanceLimit={providers.atInstanceLimit}
            busy={
              selectedEntry ? catalog.busyAgentIds.has(selectedEntry.id) : false
            }
            onBackToStore={() => {
              handleSelectMarketplaceView("store");
            }}
            onOpenManage={(instanceId) =>
              openMarketplace({ view: "manage", instanceId })
            }
            onRefreshAgent={(agentId) =>
              void catalog.refreshAgent(agentId).catch((error) => {
                appToast.error(
                  extractErrorMessage(error) ?? t("marketplace.loadFailed"),
                );
              })
            }
            onTriggerCliAction={handleTriggerCliAction}
            onAddToPamu={(entry) => void handleAddAgentToPamu(entry)}
            onCloneInstance={(entry) => void handleCloneInstance(entry)}
            onRequestRemoveInstance={setPendingDeleteInstance}
          />
        </div>
      )}

      {activeView === "manage" && (
        <MarketplaceManageView
          terminalRoot={terminalRoot}
          viewSwitcher={
            <MarketplaceViewTabs
              activeView={activeView}
              onChange={handleSelectMarketplaceView}
            />
          }
          onBackToStore={() => handleSelectMarketplaceView("store")}
        />
      )}

      <MarketplaceCommandDialog
        open={guidanceDialog !== null}
        entry={guidanceDialog?.entry ?? null}
        action={guidanceDialog?.action ?? "install"}
        terminalRoot={terminalRoot}
        onRefreshAgent={(agentId) => catalog.refreshAgent(agentId)}
        onClose={() => setGuidanceDialog(null)}
      />

      <DeleteProviderInstanceDialog
        instance={pendingDeleteInstance}
        onClose={() => setPendingDeleteInstance(null)}
        onConfirm={providers.deleteInstance}
      />
    </div>
  );
}
