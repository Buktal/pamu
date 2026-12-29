/**
 * Single-agent detail view (`detail`) inside the Agent Marketplace:
 * - Summary card: icon, description, controlled `https://` website/repository links, one-line
 *   local vs latest version, `outline` install/upgrade/website/add actions, and a `⋯` menu holding
 *   local CLI uninstall guidance (kept strictly separate from removing an account from Pamu).
 * - Configured accounts card: concise status summary rows with a jump button into Agent Management
 *   and delete for any configured account, avoiding any duplicated embedded config form.
 */
import type {
  CliGuidanceAction,
  MarketplaceAgentEntry,
  ProviderInstanceConfig,
} from "@pamu/contracts";
import { cn } from "cn";
import {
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
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/agent/shell";
import { AgentAvatar } from "@/components/agent-avatar";
import { Button } from "@/components/Button";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import { SettingsCard } from "@/components/SettingsLayout";
import { AppSpinner } from "@/components/Spinner";
import { StatusBadge } from "@/components/StatusBadge";
import {
  DropdownMenu,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  PROVIDER_UI_CATALOG,
  type ProviderInstanceState,
  readinessBadgeSpec,
} from "@/features/providers";
import { localizeCliBrokenReason } from "@/i18n";
import { classifyExternalUrl } from "@/lib/externalUrl";
import { appToast } from "@/state";
import { AgentBrandIcon } from "./AgentBrandIcon";
import {
  formatMarketplaceVersionSummary,
  resolveConfiguredInstanceIds,
  resolveMarketplaceCardAction,
  versionBadgeSpec,
} from "./marketplaceModel";

export interface MarketplaceDetailViewProps {
  entry: MarketplaceAgentEntry | null;
  allInstances: readonly ProviderInstanceState[];
  atInstanceLimit: boolean;
  busy: boolean;
  onBackToStore: () => void;
  onOpenManage: (instanceId?: string) => void;
  onRefreshAgent: (agentId: string) => void;
  onTriggerCliAction: (
    entry: MarketplaceAgentEntry,
    action: CliGuidanceAction,
  ) => void;
  onAddToPamu: (entry: MarketplaceAgentEntry) => void;
  onCloneInstance: (entry: MarketplaceAgentEntry) => void;
  onRequestRemoveInstance: (instance: ProviderInstanceConfig) => void;
  onOpenExternalUrl?: (url: string) => Promise<void>;
}

// Filters an external URL strictly to `https://` links permitted for controlled opening.
function resolveSafeHttpsLink(url: string | null | undefined): string | null {
  if (!url) return null;
  const classified = classifyExternalUrl(url);
  if (classified.kind !== "allowed") return null;
  return classified.url.startsWith("https://") ? classified.url : null;
}

// Renders the upper agent metadata card, controlled external HTTPS links, and outline actions.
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
    action: CliGuidanceAction,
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
  const showBadge =
    entry.versionState !== "up_to_date" &&
    entry.versionState !== "not_installed";
  const versionSummary = formatMarketplaceVersionSummary(entry, t);

  return (
    <SettingsCard divided={false} className="gap-4 p-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 flex-1 items-start gap-4">
          <AgentBrandIcon
            name={entry.name}
            iconUrl={entry.icon}
            origin={entry.origin}
            providerKind={entry.providerKind}
            size="lg"
          />
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-semibold tracking-tight text-foreground">
                {entry.name}
              </h1>
              {showBadge && (
                <span
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-xs font-medium",
                    badge.toneClass,
                  )}
                >
                  <span
                    className={cn("size-1.5 rounded-full", badge.dotClass)}
                  />
                  <span>{t(badge.labelKey)}</span>
                </span>
              )}
            </div>
            <p className="text-sm text-muted-foreground">
              {entry.origin === "builtin"
                ? t(PROVIDER_UI_CATALOG[entry.providerKind].subtitleKey)
                : entry.description}
            </p>
            {(versionSummary || !showBadge) && (
              <p
                data-testid="marketplace-detail-version"
                className="font-mono text-xs tabular-nums text-muted-foreground"
              >
                {versionSummary ?? t(badge.labelKey)}
              </p>
            )}
            {entry.brokenReason &&
              entry.versionState === "installed_but_broken" && (
                <p
                  data-testid="marketplace-detail-broken-reason"
                  className="text-sm text-destructive-surface-foreground"
                >
                  {localizeCliBrokenReason(entry.brokenReason, t)}
                </p>
              )}
            {(safeWebsite || safeRepository) && (
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                {safeWebsite && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid="marketplace-detail-website-link"
                    onClick={() => {
                      void onOpenExternalUrl(safeWebsite).catch((error) => {
                        appToast.errorFromUnknown(
                          error,
                          "errors.openExternalUrlFailed",
                        );
                      });
                    }}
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
                    onClick={() => {
                      void onOpenExternalUrl(safeRepository).catch((error) => {
                        appToast.errorFromUnknown(
                          error,
                          "errors.openExternalUrlFailed",
                        );
                      });
                    }}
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
              variant="outline"
              size="lg"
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
              variant="outline"
              size="lg"
              disabled={busy}
              data-testid="marketplace-detail-primary-website"
              onClick={() => onTriggerCliAction(entry, "install")}
            >
              <ExternalLink data-icon="inline-start" />
              {t("marketplace.actionWebsite")}
            </Button>
          )}
          {entry.versionState === "update_available" && (
            <Button
              type="button"
              variant="outline"
              size="lg"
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
              variant="outline"
              size="lg"
              disabled={busy}
              data-testid="marketplace-detail-add-button"
              onClick={() => onAddToPamu(entry)}
            >
              <Plus data-icon="inline-start" />
              {t("marketplace.actionAddToPamu")}
            </Button>
          )}

          {/* Secondary `⋯` menu strictly separating local CLI uninstall from Pamu account removal */}
          {isInstalled && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-lg"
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
                  className="gap-2 text-destructive-surface-foreground focus:text-destructive-surface-foreground"
                >
                  <Trash2 className="size-3.5" />
                  <span>{t("marketplace.detailUninstallCliAction")}</span>
                </AppDropdownMenuItem>
              </AppDropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>
    </SettingsCard>
  );
}

// Renders one concise configured-account summary row with a jump button into Agent Management.
function ConfiguredAccountSummaryRow({
  item,
  onOpenManage,
  onRequestRemove,
}: {
  item: ProviderInstanceState;
  onOpenManage: (instanceId: string) => void;
  onRequestRemove: (instance: ProviderInstanceConfig) => void;
}) {
  const { t } = useTranslation();
  const badge = readinessBadgeSpec(item.readiness.kind);

  return (
    <div
      data-testid={`marketplace-detail-account-${item.instance.id}`}
      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        <AgentAvatar
          color={item.instance.accentColor}
          providerKind={item.instance.providerKind}
          state={item.isProbing ? "scanning" : "idle"}
          motionPaused={!item.instance.enabled}
          className="size-6"
        />
        <span className="truncate text-base font-medium text-foreground">
          {item.instance.displayName}
        </span>
        {item.isDefault && (
          <StatusBadge tone="neutral">{t("provider.defaultBadge")}</StatusBadge>
        )}
        <span className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
          <span
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              item.instance.enabled ? badge.dotClass : "bg-subtle-foreground",
            )}
          />
          <span>
            {item.instance.enabled
              ? t(badge.labelKey)
              : t("provider.statusDisabled")}
          </span>
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          variant="outline"
          size="lg"
          data-testid={`marketplace-detail-manage-${item.instance.id}`}
          onClick={() => onOpenManage(item.instance.id)}
        >
          <SlidersHorizontal data-icon="inline-start" />
          {t("marketplace.actionManage")}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-lg"
          data-testid="delete-instance-button"
          aria-label={t("provider.deleteInstance")}
          onClick={() => onRequestRemove(item.instance)}
          className="text-muted-foreground hover:text-destructive-surface-foreground"
        >
          <Trash2 />
        </Button>
      </div>
    </div>
  );
}

// Single-agent detail view with summary card and concise configured-accounts list linking to manage view.
export function MarketplaceDetailView({
  entry,
  allInstances,
  atInstanceLimit,
  busy,
  onBackToStore,
  onOpenManage,
  onRefreshAgent,
  onTriggerCliAction,
  onAddToPamu,
  onCloneInstance,
  onRequestRemoveInstance,
  onOpenExternalUrl = openExternalUrl,
}: MarketplaceDetailViewProps) {
  const { t } = useTranslation();

  if (!entry) {
    return (
      <div
        data-testid="marketplace-detail-not-found"
        className="mx-auto flex w-full max-w-4xl flex-col gap-4"
      >
        <Button
          type="button"
          variant="ghost"
          size="lg"
          onClick={onBackToStore}
          className="w-fit"
        >
          <ArrowLeft data-icon="inline-start" />
          {t("marketplace.backToStore")}
        </Button>
        <SettingsCard
          divided={false}
          className="items-center gap-2 px-6 py-14 text-center"
        >
          <h2 className="text-base font-semibold text-foreground">
            {t("marketplace.detailNotFoundTitle")}
          </h2>
          <p className="text-sm text-muted-foreground">
            {t("marketplace.detailNotFoundDescription")}
          </p>
        </SettingsCard>
      </div>
    );
  }

  const configuredConfigs = allInstances.map((item) => item.instance);
  const ownedIds = resolveConfiguredInstanceIds(entry, configuredConfigs);
  const ownedInstances = allInstances.filter((item) =>
    ownedIds.includes(item.instance.id),
  );

  return (
    <div
      data-testid={`marketplace-detail-view-${entry.id}`}
      className="mx-auto flex w-full max-w-4xl flex-col gap-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Button
          type="button"
          variant="ghost"
          size="lg"
          data-testid="marketplace-detail-back"
          onClick={onBackToStore}
        >
          <ArrowLeft data-icon="inline-start" />
          {t("marketplace.backToStore")}
        </Button>

        <Button
          type="button"
          variant="outline"
          size="lg"
          disabled={busy}
          data-testid="marketplace-detail-refresh"
          onClick={() => onRefreshAgent(entry.id)}
        >
          {busy ? (
            <AppSpinner data-icon="inline-start" />
          ) : (
            <RefreshCw data-icon="inline-start" />
          )}
          {t("marketplace.detailRefreshAction")}
        </Button>
      </div>

      <MarketplaceDetailHeaderCard
        entry={entry}
        hasConfiguredInstance={ownedInstances.length > 0}
        busy={busy}
        onTriggerCliAction={onTriggerCliAction}
        onAddToPamu={onAddToPamu}
        onOpenExternalUrl={onOpenExternalUrl}
      />

      {/* Concise configured-accounts list linking directly to Agent Management */}
      <section
        data-testid="marketplace-detail-instances-section"
        className="flex flex-col gap-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 px-0.5">
          <h2 className="text-lg font-semibold text-foreground">
            {t("marketplace.detailInstancesTitle", {
              count: ownedInstances.length,
            })}
          </h2>
          {ownedInstances.length > 0 && (
            <Button
              type="button"
              variant="outline"
              size="lg"
              disabled={atInstanceLimit || busy}
              data-testid="marketplace-detail-clone-instance"
              onClick={() => onCloneInstance(entry)}
            >
              <Plus data-icon="inline-start" />
              {t("marketplace.detailCloneInstanceAction")}
            </Button>
          )}
        </div>

        {ownedInstances.length === 0 ? (
          <p className="px-0.5 text-sm text-muted-foreground">
            {t("marketplace.detailInstancesEmpty")}
          </p>
        ) : (
          <SettingsCard>
            {ownedInstances.map((item) => (
              <ConfiguredAccountSummaryRow
                key={item.instance.id}
                item={item}
                onOpenManage={(id) => onOpenManage(id)}
                onRequestRemove={onRequestRemoveInstance}
              />
            ))}
          </SettingsCard>
        )}
      </section>
    </div>
  );
}
