/**
 * Top-level three-view Agent Marketplace page (`store` / `detail` / `manage`).
 * Unifies discovery cards, single-agent detail workbench (with pre-execution confirmation,
 * secondary safe local CLI uninstall, and 3-way ACP authentication), and multi-account
 * instance management (`ProviderSetupPanel` + Custom Local ACP + Native Session Import).
 */
import type {
  CliGuidanceAction,
  MarketplaceAgentEntry,
  ProviderInstanceConfig,
} from "@pamu/contracts";
import { ArrowLeft, Download, Plus, RefreshCw } from "lucide-react";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { SegmentedControl } from "@/components/SegmentedControl";
import { SettingsPageHeader } from "@/components/SettingsLayout";
import { Spinner } from "@/components/ui/spinner";
import {
  DeleteProviderInstanceDialog,
  ProviderSetupPanel,
  useProviderInstances,
  useProviderTerminalRoot,
} from "@/features/providers";
import { openNativeSessionImportDialog } from "@/features/providers/session-import";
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
  onOpenNativeSessionImport?: () => void;
}

// Renders the global instance management view (`manage`) reusing ProviderSetupPanel and native session import.
export function MarketplaceManageView({
  terminalRoot,
  viewSwitcher,
  onBackToStore,
  onOpenNativeSessionImport = openNativeSessionImportDialog,
}: {
  terminalRoot?: TerminalExecutionRootRef | null;
  viewSwitcher?: ReactNode;
  onBackToStore: () => void;
  onOpenNativeSessionImport?: () => void;
}) {
  const { t } = useTranslation();
  const { anyProbing, recheckAll } = useProviderInstances();
  const [addInstanceOpen, setAddInstanceOpen] = useState(false);

  return (
    <div
      data-testid="marketplace-manage-view"
      className="mx-auto flex w-full max-w-4xl flex-col gap-6"
    >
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

      <SettingsPageHeader
        title={t("marketplace.manageTitle")}
        description={t("marketplace.manageDescription")}
        actions={
          <>
            {onOpenNativeSessionImport && (
              <Button
                type="button"
                variant="outline"
                size="lg"
                data-testid="marketplace-import-native-sessions-button"
                onClick={onOpenNativeSessionImport}
              >
                <Download data-icon="inline-start" />
                {t("sessionImport.entryAction")}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="lg"
              disabled={anyProbing}
              data-testid="marketplace-recheck-all-button"
              onClick={() => void recheckAll()}
            >
              {anyProbing ? (
                <Spinner data-icon="inline-start" />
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

      <ProviderSetupPanel
        addDialogOpen={addInstanceOpen}
        onAddDialogOpenChange={setAddInstanceOpen}
        terminalRoot={terminalRoot}
      />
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

// Resolves whether opening a discovery entry navigates to its configured instance or the detail view.
function resolveConfiguredBuiltinInstanceId(
  entries: readonly MarketplaceAgentEntry[],
  configuredInstances: readonly ProviderInstanceConfig[],
  agentId: string,
): string | null {
  const entry = entries.find((item) => item.id === agentId);
  if (entry?.origin !== "builtin") return null;
  const instanceIds = resolveConfiguredInstanceIds(entry, configuredInstances);
  return instanceIds[0] ?? null;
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
export function MarketplacePage({
  viewOverride,
  onOpenNativeSessionImport,
}: MarketplacePageProps) {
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
        setStatusBanner({
          tone: "info",
          title: t("marketplace.addedNotice", { name: entry.name }),
          showManageLink: true,
        });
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
          selectMarketplaceAgent(target.id);
          handleTriggerCliAction(target, cliAction);
        },
      }),
    [
      catalog.configuredInstances,
      handleAddAgentToPamu,
      handleTriggerCliAction,
      openMarketplace,
      selectMarketplaceAgent,
    ],
  );

  const handleOpenDetail = useCallback(
    (agentId: string) => {
      const configuredId = resolveConfiguredBuiltinInstanceId(
        catalog.entries,
        catalog.configuredInstances,
        agentId,
      );
      if (configuredId) {
        openMarketplace({ view: "manage", instanceId: configuredId });
        return;
      }
      selectMarketplaceAgent(agentId);
    },
    [
      catalog.configuredInstances,
      catalog.entries,
      openMarketplace,
      selectMarketplaceAgent,
    ],
  );

  return (
    <div
      data-testid="marketplace-page"
      data-marketplace-view={activeView}
      className="min-h-0 flex-1 overflow-y-auto px-4 pt-4 pb-10 [scrollbar-gutter:stable] lg:px-8"
    >
      {activeView === "store" && (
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
              onChange={setMarketplaceView}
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
          onOpenManage={() => setMarketplaceView("manage")}
          onOpenDetail={handleOpenDetail}
          onCardPrimaryAction={handleCardPrimaryAction}
          onDismissStatusBanner={() => setStatusBanner(null)}
        />
      )}

      {activeView === "detail" && (
        <MarketplaceDetailView
          entry={selectedEntry}
          allInstances={providers.instances}
          atInstanceLimit={providers.atInstanceLimit}
          busy={
            selectedEntry ? catalog.busyAgentIds.has(selectedEntry.id) : false
          }
          onBackToStore={() => {
            setMarketplaceView("store");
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
      )}

      {activeView === "manage" && (
        <MarketplaceManageView
          terminalRoot={terminalRoot}
          viewSwitcher={
            <MarketplaceViewTabs
              activeView={activeView}
              onChange={setMarketplaceView}
            />
          }
          onBackToStore={() => setMarketplaceView("store")}
          onOpenNativeSessionImport={onOpenNativeSessionImport}
        />
      )}

      <MarketplaceCommandDialog
        open={guidanceDialog !== null}
        entry={guidanceDialog?.entry ?? null}
        action={guidanceDialog?.action ?? "install"}
        terminalRoot={terminalRoot}
        onRefreshAgent={(agentId) => void catalog.refreshAgent(agentId)}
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
