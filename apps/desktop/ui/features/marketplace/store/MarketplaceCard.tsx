/**
 * Renders a single Agent Marketplace discovery card:
 * official icon or monogram fallback, native/external badge, concise summary,
 * honest local vs latest version status, conflict indicator, and independent per-card action button.
 */
import type { MarketplaceAgentEntry } from "@pamu/contracts";
import {
  AlertTriangle,
  ArrowUpCircle,
  Check,
  Download,
  ExternalLink,
  Plus,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { Spinner } from "@/components/ui/spinner";
import { PROVIDER_DRIVER_CATALOG } from "@/features/providers";
import { cn } from "@/lib/utils";
import {
  type MarketplaceCardPrimaryAction,
  resolveMarketplaceCardAction,
  versionBadgeSpec,
} from "../marketplaceModel";
import { AgentBrandIcon } from "./AgentBrandIcon";

export interface MarketplaceCardProps {
  entry: MarketplaceAgentEntry;
  configuredInstanceIds: readonly string[];
  busy: boolean;
  onOpenDetail: (agentId: string) => void;
  onPrimaryAction: (
    entry: MarketplaceAgentEntry,
    action: MarketplaceCardPrimaryAction,
  ) => void;
}

// Discovery card for one Native or ACP Registry coding agent with independent busy state.
export function MarketplaceCard({
  entry,
  configuredInstanceIds,
  busy,
  onOpenDetail,
  onPrimaryAction,
}: MarketplaceCardProps) {
  const { t } = useTranslation();
  const action = resolveMarketplaceCardAction(entry, configuredInstanceIds);
  const badge = versionBadgeSpec(entry.versionState);
  const versionDetail =
    entry.localVersion && entry.latestVersion
      ? t("marketplace.versionPair", {
          local: entry.localVersion,
          latest: entry.latestVersion,
        })
      : entry.localVersion
        ? t("marketplace.versionLocalLabel", { local: entry.localVersion })
        : entry.latestVersion
          ? t("marketplace.versionRemoteLabel", { latest: entry.latestVersion })
          : null;
  const isAdded = configuredInstanceIds.length > 0;

  const actionButtonVariant =
    action === "install" || action === "upgrade" || action === "add_to_pamu"
      ? "default"
      : "outline";

  const actionLabel = busy
    ? action === "add_to_pamu"
      ? t("marketplace.actionAdding")
      : t("marketplace.actionWorking")
    : action === "install"
      ? t("marketplace.actionInstall")
      : action === "upgrade"
        ? t("marketplace.actionUpgrade")
        : action === "website"
          ? t("marketplace.actionWebsite")
          : action === "add_to_pamu"
            ? t("marketplace.actionAddToPamu")
            : t("marketplace.actionManage");

  const ActionIcon =
    action === "install"
      ? Download
      : action === "upgrade"
        ? ArrowUpCircle
        : action === "website"
          ? ExternalLink
          : action === "add_to_pamu"
            ? Plus
            : Check;

  return (
    <article
      data-testid={`marketplace-card-${entry.id}`}
      data-origin={entry.origin}
      data-version-state={entry.versionState}
      data-busy={busy ? "true" : "false"}
      className="group flex flex-col justify-between gap-3 rounded-xl border border-border-subtle bg-panel p-4 transition-colors hover:border-border-hover"
    >
      <button
        type="button"
        data-testid={`marketplace-card-open-${entry.id}`}
        onClick={() => onOpenDetail(entry.id)}
        className="flex min-w-0 flex-1 items-start gap-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <AgentBrandIcon
          name={entry.name}
          iconUrl={entry.icon}
          origin={entry.origin}
          driver={entry.driver}
        />

        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <h3 className="truncate text-ui-base font-semibold text-foreground">
              {entry.name}
            </h3>
            {entry.origin === "builtin" ? (
              <span
                data-testid={`marketplace-native-badge-${entry.id}`}
                className="inline-flex shrink-0 items-center rounded-md bg-info-surface px-1.5 py-0.5 text-ui-xs font-medium text-info-surface-foreground"
              >
                {t("marketplace.badgeNative")}
              </span>
            ) : (
              <span className="inline-flex shrink-0 items-center rounded-md bg-surface px-1.5 py-0.5 text-ui-xs text-muted-foreground">
                {t("marketplace.badgeExternal")}
              </span>
            )}
            {isAdded && (
              <span className="inline-flex shrink-0 items-center rounded-md bg-success-surface px-1.5 py-0.5 text-ui-xs font-medium text-success-surface-foreground">
                {t("marketplace.badgeAdded")}
              </span>
            )}
          </div>

          <p className="line-clamp-2 text-ui-sm text-muted-foreground">
            {entry.origin === "builtin"
              ? t(PROVIDER_DRIVER_CATALOG[entry.driver].subtitleKey)
              : entry.description}
          </p>

          {entry.brokenReason &&
            entry.versionState === "installed_but_broken" && (
              <p className="line-clamp-1 text-ui-xs text-destructive">
                {entry.brokenReason}
              </p>
            )}
        </div>
      </button>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-3">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span
            data-testid={`marketplace-version-badge-${entry.id}`}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-ui-xs font-medium",
              badge.toneClass,
            )}
          >
            <span className={cn("size-1.5 rounded-full", badge.dotClass)} />
            <span>{t(badge.labelKey)}</span>
          </span>

          {versionDetail && (
            <span className="truncate font-mono text-ui-xs tabular-nums text-subtle-foreground">
              {versionDetail}
            </span>
          )}

          {entry.conflicts.hasConflict && (
            <span
              data-testid={`marketplace-conflict-badge-${entry.id}`}
              className="inline-flex items-center gap-1 rounded-md bg-warning-surface px-1.5 py-0.5 text-ui-xs font-medium text-warning-surface-foreground"
            >
              <AlertTriangle className="size-3 shrink-0" />
              <span>{t("marketplace.badgeConflict")}</span>
            </span>
          )}
        </div>

        <Button
          type="button"
          variant={actionButtonVariant}
          size="xs"
          disabled={busy}
          data-testid={`marketplace-card-action-${entry.id}`}
          data-action-kind={action}
          onClick={() => onPrimaryAction(entry, action)}
          className="shrink-0"
        >
          {busy ? (
            <Spinner data-icon="inline-start" />
          ) : (
            <ActionIcon data-icon="inline-start" />
          )}
          <span>{actionLabel}</span>
        </Button>
      </div>
    </article>
  );
}
