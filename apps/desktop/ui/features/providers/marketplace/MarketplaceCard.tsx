/**
 * Renders a single Agent Marketplace discovery card:
 * official icon or monogram fallback, native/external badge, concise summary,
 * honest local vs latest version status, and independent per-card action button.
 */
import type { MarketplaceAgentEntry } from "@pamu/contracts";
import { cn } from "cn";
import {
  ArrowUpCircle,
  Check,
  Download,
  ExternalLink,
  Plus,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { AppSpinner } from "@/components/Spinner";
import { PROVIDER_UI_CATALOG } from "@/features/providers";
import { localizeCliBrokenReason } from "@/i18n";
import { AgentBrandIcon } from "./AgentBrandIcon";
import {
  formatMarketplaceVersionSummary,
  type MarketplaceCardPrimaryAction,
  resolveMarketplaceCardAction,
  versionBadgeSpec,
} from "./marketplaceModel";

export interface MarketplaceCardProps {
  entry: MarketplaceAgentEntry;
  configuredInstanceIds: readonly string[];
  busy: boolean;
  showOriginBadge?: boolean;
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
  showOriginBadge = true,
  onOpenDetail,
  onPrimaryAction,
}: MarketplaceCardProps) {
  const { t } = useTranslation();
  const action = resolveMarketplaceCardAction(entry, configuredInstanceIds);
  const badge = versionBadgeSpec(entry.versionState);
  const versionDetail = formatMarketplaceVersionSummary(entry, t);
  const summary =
    entry.origin === "builtin"
      ? t(PROVIDER_UI_CATALOG[entry.providerKind].subtitleKey)
      : entry.description;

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
      className="group flex min-w-0 items-center gap-3 rounded-xl px-2 py-3 transition-colors hover:bg-hover"
    >
      <Pressable
        type="button"
        data-testid={`marketplace-card-open-${entry.id}`}
        onClick={() => onOpenDetail(entry.id)}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <AgentBrandIcon
          name={entry.name}
          iconUrl={entry.icon}
          origin={entry.origin}
          providerKind={entry.providerKind}
        />

        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <h3 className="truncate text-base font-medium leading-snug text-foreground">
              {entry.name}
            </h3>
            <span
              data-testid={`marketplace-version-badge-${entry.id}`}
              title={versionDetail ?? undefined}
              className={cn(
                "inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0 text-xs font-medium",
                badge.toneClass,
              )}
            >
              <span className={cn("size-1.5 rounded-full", badge.dotClass)} />
              <span>{t(badge.labelKey)}</span>
            </span>
            {showOriginBadge && entry.origin === "builtin" ? (
              <span
                data-testid={`marketplace-native-badge-${entry.id}`}
                className="shrink-0 text-xs text-subtle-foreground"
              >
                {t("marketplace.badgeNative")}
              </span>
            ) : null}
          </div>

          <p className="line-clamp-2 text-sm leading-normal text-muted-foreground">
            {entry.brokenReason &&
            entry.versionState === "installed_but_broken" ? (
              <span className="text-destructive-surface-foreground">
                {localizeCliBrokenReason(entry.brokenReason, t)}
              </span>
            ) : (
              summary
            )}
          </p>
        </div>
      </Pressable>

      <div className="flex shrink-0 items-center gap-1.5">
        {entry.versionState === "update_available" &&
          configuredInstanceIds.length > 0 && (
            <Button
              type="button"
              variant="outline"
              size="default"
              disabled={busy}
              data-testid={`marketplace-card-upgrade-${entry.id}`}
              onClick={() => onPrimaryAction(entry, "upgrade")}
              className="shrink-0 px-3"
            >
              <ArrowUpCircle data-icon="inline-start" />
              <span>{t("marketplace.actionUpgrade")}</span>
            </Button>
          )}
        <Button
          type="button"
          variant="outline"
          size="default"
          disabled={busy}
          data-testid={`marketplace-card-action-${entry.id}`}
          data-action-kind={action}
          onClick={() => onPrimaryAction(entry, action)}
          className="shrink-0 px-3"
        >
          {busy ? (
            <AppSpinner data-icon="inline-start" />
          ) : (
            <ActionIcon data-icon="inline-start" />
          )}
          <span>{actionLabel}</span>
        </Button>
      </div>
    </article>
  );
}
