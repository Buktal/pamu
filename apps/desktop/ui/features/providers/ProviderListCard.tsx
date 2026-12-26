/**
 * Single unified flat configured-agents card for Agent Management.
 * Lists every configured agent instance equally without built-in vs custom/extension splits,
 * with live two-eyed animated avatars, model counts, enable switches, and Configure navigation.
 */

import { cn } from "cn";
import { ChevronRight, Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/agent-avatar";
import { Button, Pressable } from "@/components/Button";
import {
  SettingsCard,
  SettingsDashedEmptyState,
} from "@/components/SettingsLayout";
import { AppSpinner } from "@/components/Spinner";
import { StatusBadge } from "@/components/StatusBadge";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import {
  formatProviderVersion,
  readinessBadgeSpec,
} from "./status/providerReadiness";
import type { ProviderInstanceState } from "./status/useProviderInstances";

export interface ProviderListCardProps {
  instances: readonly ProviderInstanceState[];
  atInstanceLimit: boolean;
  onConfigureInstance: (instanceId: string) => void;
  onToggleEnabled: (instanceId: string, enabled: boolean) => void;
  onOpenAddDialog: () => void;
}

// Joins concise single-line metadata (status, version, configured custom model count).
function formatInstanceSummary(params: {
  enabled: boolean;
  statusLabel: string;
  version: string | null;
  customCountLabel: string | null;
}): string {
  const parts: string[] = [params.statusLabel];
  if (params.enabled && params.version) {
    const formatted = formatProviderVersion(params.version);
    if (formatted) parts.push(formatted);
  }
  if (params.customCountLabel) {
    parts.push(params.customCountLabel);
  }
  return parts.join(" · ");
}

// Renders one equal-status flat row inside the unified configured-agents card.
function ProviderListRow({
  entry,
  onConfigure,
  onToggleEnabled,
}: {
  entry: ProviderInstanceState;
  onConfigure: () => void;
  onToggleEnabled: (enabled: boolean) => void;
}) {
  const { t } = useTranslation();
  const badge = readinessBadgeSpec(entry.readiness.kind);
  const customCount = entry.instance.config.customModels.length;
  const summary = formatInstanceSummary({
    enabled: entry.instance.enabled,
    statusLabel: entry.instance.enabled
      ? t(badge.labelKey)
      : t("provider.statusDisabled"),
    version: entry.readiness.version,
    customCountLabel:
      customCount > 0
        ? t("provider.listCustomModelCount", { count: customCount })
        : null,
  });

  return (
    <div
      data-testid={`provider-instance-row-${entry.instance.id}`}
      className="flex min-w-0 items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-hover"
    >
      <Pressable
        type="button"
        onClick={onConfigure}
        className="flex min-w-0 flex-1 items-center gap-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <AgentAvatar
          color={entry.instance.accentColor}
          providerKind={entry.instance.providerKind}
          state={entry.isProbing ? "scanning" : "idle"}
          motionPaused={!entry.instance.enabled}
          className="size-7"
        />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-2">
            <span
              className={cn(
                "truncate text-base font-medium",
                entry.instance.enabled
                  ? "text-foreground"
                  : "text-subtle-foreground",
              )}
            >
              {entry.instance.displayName}
            </span>
            {entry.isDefault && (
              <StatusBadge tone="neutral">
                {t("provider.defaultBadge")}
              </StatusBadge>
            )}
          </div>
          <div className="flex min-w-0 items-center gap-1.5 text-sm text-subtle-foreground">
            {entry.instance.enabled ? (
              entry.isProbing ? (
                <AppSpinner className="size-3 shrink-0" />
              ) : (
                <span
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    badge.dotClass,
                  )}
                />
              )
            ) : (
              <span className="size-1.5 shrink-0 rounded-full bg-subtle-foreground" />
            )}
            <span className="truncate">{summary}</span>
          </div>
        </div>
      </Pressable>

      <div className="flex shrink-0 items-center gap-3">
        <ToggleSwitch
          checked={entry.instance.enabled}
          ariaLabel={t("provider.toggleInstanceEnabled", {
            name: entry.instance.displayName,
          })}
          testId={`provider-list-enable-${entry.instance.id}`}
          onCheckedChange={onToggleEnabled}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid={`provider-configure-${entry.instance.id}`}
          onClick={onConfigure}
        >
          {t("provider.listConfigureAction")}
          <ChevronRight data-icon="inline-end" />
        </Button>
      </div>
    </div>
  );
}

// Renders all configured agent instances in one flat SettingsCard or a dashed empty state.
export function ProviderListCard({
  instances,
  atInstanceLimit,
  onConfigureInstance,
  onToggleEnabled,
  onOpenAddDialog,
}: ProviderListCardProps) {
  const { t } = useTranslation();

  if (instances.length === 0) {
    return (
      <SettingsDashedEmptyState
        testId="provider-list-empty"
        title={t("provider.listEmptyTitle")}
        description={t("provider.listEmptyDescription")}
        action={
          <Button
            type="button"
            variant="default"
            size="lg"
            disabled={atInstanceLimit}
            data-testid="provider-empty-add-button"
            onClick={onOpenAddDialog}
          >
            <Plus data-icon="inline-start" />
            {t("provider.listEmptyAddCta")}
          </Button>
        }
      />
    );
  }

  return (
    <SettingsCard testId="provider-list-card">
      {instances.map((entry) => (
        <ProviderListRow
          key={entry.instance.id}
          entry={entry}
          onConfigure={() => onConfigureInstance(entry.instance.id)}
          onToggleEnabled={(enabled) =>
            onToggleEnabled(entry.instance.id, enabled)
          }
        />
      ))}
    </SettingsCard>
  );
}
