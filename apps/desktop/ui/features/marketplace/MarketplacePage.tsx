/**
 * Top-level three-view Agent Marketplace page (`store` / `detail` / `manage`).
 * Unifies discovery cards, single-agent detail workbench (with pre-execution confirmation,
 * secondary safe local CLI uninstall, and 3-way ACP authentication), and multi-account
 * instance management (`ProviderSetupPanel` + Custom Local ACP + Native Session Import).
 */
import type {
  InstallAction,
  MarketplaceAgentEntry,
  ProviderInstanceConfig,
} from "@pamu/contracts";
import { ArrowLeft, Download, Plus, RefreshCw } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { Spinner } from "@/components/ui/spinner";
import {
  DeleteProviderInstanceDialog,
  ProviderSetupPanel,
  useProviderInstances,
} from "@/features/providers";
import { openNativeSessionImportDialog } from "@/features/session-import";
import type { TerminalExecutionRootRef } from "@/features/terminal";
import { useWorkspacesQuery } from "@/features/workspaces";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { type MarketplaceView, useNavigationStore } from "@/state";
import { MarketplaceDetailView } from "./detail";
import {
  MarketplaceActionConfirmDialog,
  type MarketplacePostInstallOutcome,
  useMarketplaceAction,
} from "./dialogs";
import {
  buildMarketplaceInstanceInput,
  type MarketplaceCardPrimaryAction,
  type MarketplaceFilterKey,
  resolveConfiguredInstanceIds,
} from "./marketplaceModel";
import { type MarketplaceStoreBanner, MarketplaceStoreView } from "./store";
import { useMarketplaceCatalog } from "./useMarketplaceCatalog";

export interface MarketplacePageProps {
  viewOverride?: MarketplaceView;
}

// Renders the global instance management view (`manage`) reusing ProviderSetupPanel and native session import.
export function MarketplaceManageView({
  onBackToStore,
}: {
  onBackToStore: () => void;
}) {
  const { t } = useTranslation();
  const { anyProbing, recheckAll } = useProviderInstances();
  const [addInstanceOpen, setAddInstanceOpen] = useState(false);

  return (
    <div
      data-testid="marketplace-manage-view"
      className="mx-auto flex w-full max-w-5xl flex-col gap-5"
    >
      <div className="flex flex-col gap-3">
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

        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="flex flex-col gap-1">
            <h1 className="text-ui-xl font-semibold tracking-tight text-foreground">
              {t("marketplace.manageTitle")}
            </h1>
            <p className="text-ui-sm text-muted-foreground">
              {t("marketplace.manageDescription")}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="marketplace-import-native-sessions-button"
              onClick={() =>
                openNativeSessionImportDialog({ defaultScope: "all" })
              }
            >
              <Download data-icon="inline-start" />
              {t("sessionImport.entryAction")}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={anyProbing}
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
              size="sm"
              data-testid="marketplace-add-instance-button"
              onClick={() => setAddInstanceOpen(true)}
            >
              <Plus data-icon="inline-start" />
              {t("marketplace.addCustomAcpAction")}
            </Button>
          </div>
        </div>
      </div>

      <ProviderSetupPanel
        addDialogOpen={addInstanceOpen}
        onAddDialogOpenChange={setAddInstanceOpen}
      />
    </div>
  );
}

// Three-view Agent Marketplace container mounted inside the main floating shell canvas.
export function MarketplacePage({ viewOverride }: MarketplacePageProps) {
  const { t } = useTranslation();
  const storeView = useNavigationStore((state) => state.marketplaceView);
  const activeView = viewOverride ?? storeView;
  const selectedAgentId = useNavigationStore(
    (state) => state.selectedMarketplaceAgentId,
  );
  const activeWorkspaceId = useNavigationStore(
    (state) => state.activeWorkspaceId,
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
  const [postInstallOutcome, setPostInstallOutcome] =
    useState<MarketplacePostInstallOutcome>(null);
  const [pendingDeleteInstance, setPendingDeleteInstance] =
    useState<ProviderInstanceConfig | null>(null);

  const catalog = useMarketplaceCatalog();
  const providers = useProviderInstances();
  const { workspaces } = useWorkspacesQuery();

  const terminalRoot: TerminalExecutionRootRef | null = useMemo(() => {
    const target =
      workspaces.find((ws) => ws.id === activeWorkspaceId) ??
      workspaces[0] ??
      null;
    if (!target) return null;
    return {
      workspaceId: target.id,
      worktreePath: null,
      rootKey: buildExecutionRootKey(target.id, null),
      workspaceName: target.name,
    };
  }, [activeWorkspaceId, workspaces]);

  const actionController = useMarketplaceAction({
    refreshAgent: catalog.refreshAgent,
    addAgentToPamu: catalog.addAgentToPamu,
    recheckInstance: providers.recheckInstance,
    setAgentBusy: catalog.setAgentBusy,
    onPostInstallOutcome: (outcome) => {
      setPostInstallOutcome(outcome);
      if (outcome?.kind === "limit_reached") {
        setStatusBanner({
          tone: "warning",
          title: t("marketplace.instanceLimitReachedTitle", {
            max: outcome.maxInstances,
          }),
          description: t("marketplace.instanceLimitReachedDescription"),
          showManageLink: true,
        });
      }
    },
  });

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
      const base = buildMarketplaceInstanceInput(entry);
      const existingCount = resolveConfiguredInstanceIds(
        entry,
        catalog.configuredInstances,
      ).length;
      const created = await providers.createInstance({
        ...base,
        displayName: `${entry.name} (${existingCount + 1})`,
      });
      if (created) {
        void providers.recheckInstance(created.id);
      }
    },
    [catalog.configuredInstances, providers],
  );

  // Opens the pre-execution preview & confirmation dialog for install, upgrade, or uninstall.
  const handleTriggerCliAction = useCallback(
    (entry: MarketplaceAgentEntry, action: InstallAction) => {
      setPostInstallOutcome(null);
      void actionController.openAction(entry, action);
    },
    [actionController],
  );

  // Dispatches the single primary button on a discovery card to explicit add, manage, or pre-execution confirm.
  const handleCardPrimaryAction = useCallback(
    (entry: MarketplaceAgentEntry, action: MarketplaceCardPrimaryAction) => {
      if (action === "add_to_pamu") {
        void handleAddAgentToPamu(entry);
        return;
      }
      if (action === "manage") {
        const instanceIds = resolveConfiguredInstanceIds(
          entry,
          catalog.configuredInstances,
        );
        openMarketplace({
          view: "manage",
          instanceId: instanceIds[0],
        });
        return;
      }
      selectMarketplaceAgent(entry.id);
      handleTriggerCliAction(
        entry,
        action === "upgrade" ? "upgrade" : "install",
      );
    },
    [
      catalog.configuredInstances,
      handleAddAgentToPamu,
      handleTriggerCliAction,
      openMarketplace,
      selectMarketplaceAgent,
    ],
  );

  return (
    <div
      data-testid="marketplace-page"
      data-marketplace-view={activeView}
      className="min-h-0 flex-1 overflow-y-auto px-8 pt-4 pb-12"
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
          onFilterChange={setActiveFilter}
          onSearchChange={setSearchQuery}
          onCheckUpdates={() => void catalog.checkUpdates()}
          onRetry={() => void catalog.refetch()}
          onOpenManage={() => setMarketplaceView("manage")}
          onOpenDetail={(agentId) => {
            setPostInstallOutcome(null);
            selectMarketplaceAgent(agentId);
          }}
          onCardPrimaryAction={handleCardPrimaryAction}
          onDismissStatusBanner={() => setStatusBanner(null)}
        />
      )}

      {activeView === "detail" && (
        <MarketplaceDetailView
          entry={selectedEntry}
          allInstances={providers.instances}
          atInstanceLimit={providers.atInstanceLimit}
          hostActionsAvailable={providers.hostActionsAvailable}
          busy={
            selectedEntry ? catalog.busyAgentIds.has(selectedEntry.id) : false
          }
          postInstallOutcome={postInstallOutcome}
          terminalRoot={terminalRoot}
          onBackToStore={() => {
            setPostInstallOutcome(null);
            setMarketplaceView("store");
          }}
          onOpenManage={(instanceId) =>
            openMarketplace({ view: "manage", instanceId })
          }
          onRefreshAgent={(agentId) => void catalog.refreshAgent(agentId)}
          onTriggerCliAction={handleTriggerCliAction}
          onAddToPamu={(entry) => void handleAddAgentToPamu(entry)}
          onCloneInstance={(entry) => void handleCloneInstance(entry)}
          onRequestRemoveInstance={setPendingDeleteInstance}
          onRecheckInstance={providers.recheckInstance}
          onUpdateInstance={providers.updateInstance}
          onToggleInstanceEnabled={providers.toggleInstanceEnabled}
          onSetDefaultInstance={providers.selectDefaultInstance}
          onBrowseExecutable={providers.browseExecutable}
          onBrowseDirectory={providers.browseDirectory}
          onOpenDocs={providers.openDocs}
        />
      )}

      {activeView === "manage" && (
        <MarketplaceManageView
          onBackToStore={() => setMarketplaceView("store")}
        />
      )}

      <MarketplaceActionConfirmDialog
        open={actionController.state.open}
        entry={actionController.state.entry}
        action={actionController.state.action}
        loadingPreview={actionController.state.loadingPreview}
        preview={actionController.state.preview}
        previewError={actionController.state.previewError}
        submitting={actionController.state.submitting}
        submitError={actionController.state.submitError}
        task={actionController.state.task}
        logLines={actionController.state.logLines}
        logTruncated={actionController.state.logTruncated}
        postUpgradeConflict={actionController.state.postUpgradeConflict}
        onConfirm={() => void actionController.confirmExecution()}
        onCancelTask={() => void actionController.cancelExecution()}
        onRefreshAfterWebsite={() => {
          const targetId = actionController.state.entry?.id;
          actionController.closeDialog();
          if (targetId) {
            void catalog.refreshAgent(targetId);
          }
        }}
        onClose={actionController.closeDialog}
      />

      <DeleteProviderInstanceDialog
        instance={pendingDeleteInstance}
        onClose={() => setPendingDeleteInstance(null)}
        onConfirm={providers.deleteInstance}
      />
    </div>
  );
}
