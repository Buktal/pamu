/**
 * Complete single-agent detail workbench (`detail` view) inside the Agent Marketplace:
 * - Upper summary: icon, full description, controlled `https://` website/repository external links,
 *   local vs remote version comparison, active executable path & source badge, multi-location conflict
 *   list (highlighting `shadowedAfterUpgrade`), primary install/upgrade/website/add CTA, and top-right
 *   `⋯` dropdown menu strictly separating "Uninstall local CLI" from "Remove from Pamu".
 * - Lower workbench: owned Pamu instance tabs, Clone/Add Instance, explicit "Remove from Pamu",
 *   3-way standard ACP auth panel (`AcpAuthMethodsPanel`), and embedded `ProviderDetailSection`.
 */
import type {
  InstallAction,
  MarketplaceAgentEntry,
  ProviderInstanceConfig,
  UpdateProviderInstanceInput,
} from "@pamu/contracts";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpCircle,
  Download,
  ExternalLink,
  MoreHorizontal,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/agent/shell";
import { Button } from "@/components/Button";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import {
  DropdownMenu,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import {
  PROVIDER_DRIVER_CATALOG,
  ProviderDetailSection,
  type ProviderInstanceState,
} from "@/features/providers";
import type { TerminalExecutionRootRef } from "@/features/terminal";
import { classifyExternalUrl } from "@/lib/externalUrl";
import { cn } from "@/lib/utils";
import type { MarketplacePostInstallOutcome } from "../dialogs";
import {
  installSourceLabelKey,
  resolveConfiguredInstanceIds,
  resolveMarketplaceCardAction,
  versionBadgeSpec,
} from "../marketplaceModel";
import { AgentBrandIcon } from "../store";
import { AcpAuthMethodsPanel } from "./AcpAuthMethodsPanel";

export interface MarketplaceDetailViewProps {
  entry: MarketplaceAgentEntry | null;
  allInstances: readonly ProviderInstanceState[];
  atInstanceLimit: boolean;
  hostActionsAvailable: boolean;
  busy: boolean;
  postInstallOutcome: MarketplacePostInstallOutcome;
  terminalRoot?: TerminalExecutionRootRef | null;
  onBackToStore: () => void;
  onOpenManage: (instanceId?: string) => void;
  onRefreshAgent: (agentId: string) => void;
  onTriggerCliAction: (
    entry: MarketplaceAgentEntry,
    action: InstallAction,
  ) => void;
  onAddToPamu: (entry: MarketplaceAgentEntry) => void;
  onCloneInstance: (entry: MarketplaceAgentEntry) => void;
  onRequestRemoveInstance: (instance: ProviderInstanceConfig) => void;
  onRecheckInstance: (instanceId: string) => Promise<void>;
  onUpdateInstance: (
    input: UpdateProviderInstanceInput,
  ) => Promise<ProviderInstanceConfig | null>;
  onToggleInstanceEnabled: (
    instanceId: string,
    enabled: boolean,
  ) => Promise<unknown>;
  onSetDefaultInstance: (instanceId: string) => Promise<void>;
  onBrowseExecutable: () => Promise<string | null>;
  onBrowseDirectory: () => Promise<string | null>;
  onOpenDocs: (driverId: string) => Promise<void>;
  onOpenExternalUrl?: (url: string) => Promise<void>;
}

// Filters an external URL strictly to `https://` links permitted for controlled opening.
function resolveSafeHttpsLink(url: string | null | undefined): string | null {
  if (!url) return null;
  const classified = classifyExternalUrl(url);
  if (classified.kind !== "allowed") return null;
  return classified.url.startsWith("https://") ? classified.url : null;
}

// Renders the upper agent metadata panel, external HTTPS links, conflicts, and primary + `⋯` actions.
function MarketplaceDetailHeaderCard({
  entry,
  hasConfiguredInstance,
  busy,
  onTriggerCliAction,
  onAddToPamu,
  onOpenExternalUrl,
}: {
  entry: MarketplaceAgentEntry;
  hasConfiguredInstance: boolean;
  busy: boolean;
  onTriggerCliAction: (
    entry: MarketplaceAgentEntry,
    action: InstallAction,
  ) => void;
  onAddToPamu: (entry: MarketplaceAgentEntry) => void;
  onOpenExternalUrl: (url: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const badge = versionBadgeSpec(entry.versionState);
  const safeWebsite = resolveSafeHttpsLink(entry.website);
  const safeRepository = resolveSafeHttpsLink(entry.repository);
  const primaryAction = resolveMarketplaceCardAction(
    entry,
    hasConfiguredInstance ? ["present"] : [],
  );
  const isInstalled = entry.versionState !== "not_installed";

  const versionSummary =
    entry.localVersion && entry.latestVersion
      ? t("marketplace.versionPair", {
          local: entry.localVersion,
          latest: entry.latestVersion,
        })
      : entry.localVersion
        ? t("marketplace.versionLocalLabel", { local: entry.localVersion })
        : entry.latestVersion
          ? t("marketplace.versionRemoteLabel", { latest: entry.latestVersion })
          : t(badge.labelKey);

  return (
    <div className="flex flex-col gap-4 rounded-xl border border-border-subtle bg-panel p-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 flex-1 items-start gap-4">
          <AgentBrandIcon
            name={entry.name}
            iconUrl={entry.icon}
            origin={entry.origin}
            driver={entry.driver}
            size="lg"
          />
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-ui-xl font-semibold tracking-tight text-foreground">
                {entry.name}
              </h1>
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-ui-xs font-medium",
                  badge.toneClass,
                )}
              >
                <span className={cn("size-1.5 rounded-full", badge.dotClass)} />
                <span>{t(badge.labelKey)}</span>
              </span>
              <span className="rounded-md bg-surface px-2 py-0.5 text-ui-xs text-muted-foreground">
                {t(installSourceLabelKey(entry.source))}
              </span>
            </div>
            <p className="text-ui-sm text-muted-foreground">
              {entry.origin === "builtin"
                ? t(PROVIDER_DRIVER_CATALOG[entry.driver].subtitleKey)
                : entry.description}
            </p>
            {(safeWebsite || safeRepository) && (
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                {safeWebsite && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid="marketplace-detail-website-link"
                    onClick={() => void onOpenExternalUrl(safeWebsite)}
                  >
                    <ExternalLink data-icon="inline-start" />
                    {t("marketplace.detailWebsiteLink")}
                  </Button>
                )}
                {safeRepository && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid="marketplace-detail-repo-link"
                    onClick={() => void onOpenExternalUrl(safeRepository)}
                  >
                    <ExternalLink data-icon="inline-start" />
                    {t("marketplace.detailRepositoryLink")}
                  </Button>
                )}
              </div>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {primaryAction === "install" && (
            <Button
              type="button"
              size="sm"
              disabled={busy}
              data-testid="marketplace-detail-primary-install"
              onClick={() => onTriggerCliAction(entry, "install")}
            >
              <Download data-icon="inline-start" />
              {t("marketplace.actionInstall")}
            </Button>
          )}
          {primaryAction === "website" && (
            <Button
              type="button"
              size="sm"
              disabled={busy}
              data-testid="marketplace-detail-primary-website"
              onClick={() => onTriggerCliAction(entry, "install")}
            >
              <ExternalLink data-icon="inline-start" />
              {t("marketplace.actionWebsite")}
            </Button>
          )}
          {primaryAction === "upgrade" && (
            <Button
              type="button"
              size="sm"
              disabled={busy}
              data-testid="marketplace-detail-primary-upgrade"
              onClick={() => onTriggerCliAction(entry, "upgrade")}
            >
              <ArrowUpCircle data-icon="inline-start" />
              {t("marketplace.actionUpgrade")}
            </Button>
          )}
          {isInstalled && !hasConfiguredInstance && (
            <Button
              type="button"
              variant={primaryAction === "add_to_pamu" ? "default" : "outline"}
              size="sm"
              disabled={busy}
              data-testid="marketplace-detail-add-button"
              onClick={() => onAddToPamu(entry)}
            >
              <Plus data-icon="inline-start" />
              {t("marketplace.actionAddToPamu")}
            </Button>
          )}

          {/* Secondary `⋯` menu strictly separating local CLI uninstall from Pamu instance removal */}
          {isInstalled && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-sm"
                    disabled={busy}
                    data-testid="marketplace-detail-more-menu"
                    aria-label={t("marketplace.detailMoreActionsLabel")}
                  />
                }
              >
                <MoreHorizontal />
              </DropdownMenuTrigger>
              <AppDropdownMenuContent align="end" side="bottom" sideOffset={6}>
                <AppDropdownMenuItem
                  data-testid="marketplace-detail-uninstall-cli"
                  onClick={() => onTriggerCliAction(entry, "uninstall")}
                  className="gap-2 text-destructive focus:text-destructive"
                >
                  <Trash2 className="size-3.5" />
                  <span>{t("marketplace.detailUninstallCliAction")}</span>
                </AppDropdownMenuItem>
              </AppDropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>

      <dl className="grid grid-cols-1 gap-3 border-t border-border-subtle pt-4 sm:grid-cols-3">
        <div className="flex flex-col gap-0.5">
          <dt className="text-ui-xs text-subtle-foreground">
            {t("marketplace.detailOriginLabel")}
          </dt>
          <dd className="text-ui-control font-medium text-foreground">
            {entry.origin === "builtin"
              ? t("marketplace.badgeNative")
              : t("marketplace.badgeExternal")}
          </dd>
        </div>
        <div className="flex flex-col gap-0.5">
          <dt className="text-ui-xs text-subtle-foreground">
            {t("marketplace.detailVersionLabel")}
          </dt>
          <dd className="font-mono text-ui-xs tabular-nums text-foreground">
            {versionSummary}
          </dd>
        </div>
        <div className="flex flex-col gap-0.5">
          <dt className="text-ui-xs text-subtle-foreground">
            {t("marketplace.detailSourceLabel")}
          </dt>
          <dd className="text-ui-control text-foreground">
            {t(installSourceLabelKey(entry.source))}
          </dd>
        </div>
        <div className="flex flex-col gap-0.5 sm:col-span-3">
          <dt className="text-ui-xs text-subtle-foreground">
            {t("marketplace.detailPathLabel")}
          </dt>
          <dd className="break-all font-mono text-ui-xs text-muted-foreground">
            {entry.binaryPath ?? t("marketplace.detailNotDetected")}
          </dd>
        </div>
      </dl>

      {entry.conflicts.hasConflict && (
        <div
          data-testid="marketplace-detail-conflicts"
          data-shadowed={
            entry.conflicts.shadowedAfterUpgrade ? "true" : "false"
          }
          className="flex flex-col gap-2 rounded-lg border border-border-subtle bg-warning-surface p-3.5 text-warning-surface-foreground"
        >
          <div className="flex items-center gap-2 text-ui-control font-medium">
            <AlertTriangle className="size-4 shrink-0" />
            <span>
              {t("marketplace.detailConflictsTitle", {
                count: entry.conflicts.locations.length,
              })}
            </span>
          </div>
          {entry.conflicts.shadowedAfterUpgrade && (
            <p
              data-testid="marketplace-detail-shadowed-warning"
              className="text-ui-xs font-medium"
            >
              {t("marketplace.detailConflictsShadowed")}
            </p>
          )}
          <ul className="flex flex-col gap-1 font-mono text-ui-xs">
            {entry.conflicts.locations.map((loc) => (
              <li
                key={loc.path}
                className={cn(
                  "break-all",
                  loc.isPathDefault && "font-semibold",
                )}
              >
                {loc.isPathDefault ? "* " : "  "}
                {loc.path}
              </li>
            ))}
          </ul>
          {entry.conflicts.truncated && (
            <p className="text-ui-xs opacity-85">
              {t("marketplace.detailConflictsTruncated", {
                count: entry.conflicts.locations.length,
              })}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

// Complete single-agent detail workbench embedding instance switcher, ACP 3-way auth, and ProviderDetailSection.
export function MarketplaceDetailView({
  entry,
  allInstances,
  atInstanceLimit,
  hostActionsAvailable,
  busy,
  postInstallOutcome,
  terminalRoot = null,
  onBackToStore,
  onOpenManage,
  onRefreshAgent,
  onTriggerCliAction,
  onAddToPamu,
  onCloneInstance,
  onRequestRemoveInstance,
  onRecheckInstance,
  onUpdateInstance,
  onToggleInstanceEnabled,
  onSetDefaultInstance,
  onBrowseExecutable,
  onBrowseDirectory,
  onOpenDocs,
  onOpenExternalUrl = openExternalUrl,
}: MarketplaceDetailViewProps) {
  const { t } = useTranslation();
  const [selectedInstanceId, setSelectedInstanceId] = useState<string | null>(
    null,
  );

  if (!entry) {
    return (
      <div
        data-testid="marketplace-detail-not-found"
        className="mx-auto flex w-full max-w-5xl flex-col gap-4"
      >
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onBackToStore}
          className="w-fit"
        >
          <ArrowLeft data-icon="inline-start" />
          {t("marketplace.backToStore")}
        </Button>
        <div className="flex flex-col items-center gap-2 rounded-xl border border-border-subtle bg-panel px-6 py-14 text-center">
          <h2 className="text-ui-base font-semibold text-foreground">
            {t("marketplace.detailNotFoundTitle")}
          </h2>
          <p className="text-ui-sm text-muted-foreground">
            {t("marketplace.detailNotFoundDescription")}
          </p>
        </div>
      </div>
    );
  }

  const configuredConfigs = allInstances.map((item) => item.instance);
  const ownedIds = resolveConfiguredInstanceIds(entry, configuredConfigs);
  const ownedInstances = allInstances.filter((item) =>
    ownedIds.includes(item.instance.id),
  );
  const activeInstance =
    ownedInstances.find((item) => item.instance.id === selectedInstanceId) ??
    ownedInstances[0] ??
    null;

  const showAcpAuthPanel = Boolean(
    activeInstance &&
      activeInstance.instance.driver === "acp" &&
      (activeInstance.readiness.authMethods.length > 0 ||
        activeInstance.readiness.auth?.status === "unauthenticated" ||
        activeInstance.readiness.cliAvailable),
  );

  return (
    <div
      data-testid={`marketplace-detail-view-${entry.id}`}
      className="mx-auto flex w-full max-w-5xl flex-col gap-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="marketplace-detail-back"
          onClick={onBackToStore}
        >
          <ArrowLeft data-icon="inline-start" />
          {t("marketplace.backToStore")}
        </Button>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            data-testid="marketplace-detail-refresh"
            onClick={() => onRefreshAgent(entry.id)}
          >
            {busy ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <RefreshCw data-icon="inline-start" />
            )}
            {t("marketplace.detailRefreshAction")}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onOpenManage(activeInstance?.instance.id)}
          >
            <SlidersHorizontal data-icon="inline-start" />
            {t("marketplace.viewManage")}
          </Button>
        </div>
      </div>

      {/* Post-install automatic default instance creation or 64-cap notice */}
      {postInstallOutcome?.kind === "auto_created" && (
        <StatusAlert
          tone="success"
          density="compact"
          title={t("marketplace.detailAutoAddedNotice", {
            name: postInstallOutcome.agentName,
          })}
          description={
            activeInstance?.readiness.auth?.status === "unauthenticated"
              ? t("marketplace.detailAutoAddAuthHint")
              : undefined
          }
        />
      )}
      {postInstallOutcome?.kind === "limit_reached" && (
        <StatusAlert
          tone="warning"
          density="compact"
          title={t("marketplace.instanceLimitReachedTitle", {
            max: postInstallOutcome.maxInstances,
          })}
          description={t("marketplace.instanceLimitReachedDescription")}
        />
      )}

      <MarketplaceDetailHeaderCard
        entry={entry}
        hasConfiguredInstance={ownedInstances.length > 0}
        busy={busy}
        onTriggerCliAction={onTriggerCliAction}
        onAddToPamu={onAddToPamu}
        onOpenExternalUrl={onOpenExternalUrl}
      />

      {/* Embedded Pamu instances & ACP 3-way auth workbench */}
      <section
        data-testid="marketplace-detail-instances-section"
        className="flex flex-col gap-4 rounded-xl border border-border-subtle bg-panel p-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-ui-base font-semibold text-foreground">
            {t("marketplace.detailInstancesTitle", {
              count: ownedInstances.length,
            })}
          </h2>

          <div className="flex flex-wrap items-center gap-2">
            {ownedInstances.length > 0 && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={atInstanceLimit || busy}
                data-testid="marketplace-detail-clone-instance"
                onClick={() => onCloneInstance(entry)}
              >
                <Plus data-icon="inline-start" />
                {t("marketplace.detailCloneInstanceAction")}
              </Button>
            )}
            {activeInstance && !activeInstance.instance.builtinDefault && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="marketplace-detail-remove-instance"
                onClick={() => onRequestRemoveInstance(activeInstance.instance)}
                className="text-destructive hover:text-destructive"
              >
                <Trash2 data-icon="inline-start" />
                {t("marketplace.detailRemoveFromPamuAction")}
              </Button>
            )}
          </div>
        </div>

        {ownedInstances.length === 0 ? (
          <p className="text-ui-sm text-muted-foreground">
            {t("marketplace.detailInstancesEmpty")}
          </p>
        ) : (
          <>
            {ownedInstances.length > 1 && (
              <div className="flex flex-wrap items-center gap-1.5">
                {ownedInstances.map((item) => {
                  const isSelected =
                    activeInstance?.instance.id === item.instance.id;
                  return (
                    <button
                      key={item.instance.id}
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() => setSelectedInstanceId(item.instance.id)}
                      className={cn(
                        "rounded-lg border px-2.5 py-1 text-ui-xs transition-colors",
                        isSelected
                          ? "border-border-hover bg-selected font-medium text-foreground"
                          : "border-border-subtle bg-surface text-muted-foreground hover:bg-surface-hover",
                      )}
                    >
                      {item.instance.displayName}
                    </button>
                  );
                })}
              </div>
            )}

            {showAcpAuthPanel && activeInstance && (
              <AcpAuthMethodsPanel
                instanceState={activeInstance}
                terminalRoot={terminalRoot}
                onUpdateInstance={onUpdateInstance}
                onRecheck={onRecheckInstance}
              />
            )}

            {activeInstance && (
              <div className="overflow-hidden rounded-lg border border-border-subtle bg-card">
                <ProviderDetailSection
                  key={activeInstance.instance.id}
                  active={activeInstance}
                  hostActionsAvailable={hostActionsAvailable}
                  onRecheck={onRecheckInstance}
                  onUpdate={onUpdateInstance}
                  onToggleEnabled={onToggleInstanceEnabled}
                  onSetDefault={onSetDefaultInstance}
                  onRequestDelete={onRequestRemoveInstance}
                  onBrowseExecutable={onBrowseExecutable}
                  onBrowseDirectory={onBrowseDirectory}
                  onOpenDocs={onOpenDocs}
                />
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
