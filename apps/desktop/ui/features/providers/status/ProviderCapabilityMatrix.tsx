/**
 * Honest read-only Capability Matrix displaying all 23 verified runtime capabilities
 * for a Provider Instance, clearly distinguishing negotiated ACP capabilities from static baselines.
 */

import type { ProviderCapabilities, ProviderKind } from "@pamu/contracts";
import { cn } from "cn";
import { Check, HelpCircle, Minus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { buildCapabilityMatrix } from "./providerCapabilitiesModel";

export interface ProviderCapabilityMatrixProps {
  providerKind: ProviderKind;
  capabilities: ProviderCapabilities;
  isNegotiated: boolean;
}

// Renders the 23-item honest capability matrix grid for one provider instance.
export function ProviderCapabilityMatrix({
  providerKind,
  capabilities,
  isNegotiated,
}: ProviderCapabilityMatrixProps) {
  const { t } = useTranslation();
  const { items, awaitingAcpNegotiation } = buildCapabilityMatrix({
    providerKind,
    negotiated: isNegotiated ? capabilities : null,
    providerBaseline: capabilities,
  });

  return (
    <div
      data-testid="provider-capability-matrix"
      className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-card p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <h3 className="text-base font-medium text-foreground">
            {t("provider.capabilityMatrixTitle")}
          </h3>
          <p className="text-xs text-muted-foreground">
            {awaitingAcpNegotiation
              ? t("provider.capabilityAcpPendingHint")
              : isNegotiated
                ? t("provider.capabilityNegotiatedHint")
                : t("provider.capabilityVerifiedHint")}
          </p>
        </div>
        {providerKind === "acp" && (
          <span
            data-testid="capability-matrix-acp-badge"
            className={cn(
              "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium",
              isNegotiated
                ? "bg-success-surface text-success-surface-foreground"
                : "bg-surface text-muted-foreground",
            )}
          >
            {isNegotiated
              ? t("provider.capabilityBadgeNegotiated")
              : t("provider.capabilityBadgeBaseline")}
          </span>
        )}
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {items.map((item) => (
          <div
            key={item.key}
            data-testid={`capability-row-${item.key}`}
            data-capability-state={item.state}
            className="flex items-center justify-between gap-2 rounded-lg border border-border-subtle bg-panel px-3 py-2"
          >
            <span className="truncate text-sm text-foreground">
              {t(item.labelKey)}
            </span>
            {item.state === "supported" ? (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-success-surface px-2 py-0.5 text-xs font-medium text-success-surface-foreground">
                <Check className="size-3" />
                <span>{item.valueLabel ?? t("provider.capSupported")}</span>
              </span>
            ) : item.state === "negotiated-pending" ? (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-surface px-2 py-0.5 text-xs text-muted-foreground">
                <HelpCircle className="size-3" />
                <span>{t("provider.capNegotiatedPending")}</span>
              </span>
            ) : (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-surface px-2 py-0.5 text-xs text-subtle-foreground">
                <Minus className="size-3" />
                <span>{t("provider.capUnsupported")}</span>
              </span>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
