/**
 * One-line sign-in state for an agent instance ("Signed in · account", "Not signed in", or "Unknown")
 * with the single next action: inline buttons in the action slot, a copyable login command only when
 * not signed in, or provider-specific sign-in details passed as children.
 */

import type { TFunction } from "i18next";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  localizeProviderAuthDetail,
  localizeProviderAuthLabel,
} from "./localizeProviderProbe";
import { ProviderCommandLine } from "./ProviderCommandLine";
import { ProviderOverviewRow, ProviderStateText } from "./ProviderOverviewRow";
import type { ProviderInstanceState } from "./useProviderInstances";

export interface ProviderLoginLineProps {
  active: ProviderInstanceState;
  /** Optional inline actions placed on the right end of the single login row. */
  action?: ReactNode;
  /** Optional provider-specific sign-in details replacing the default login command. */
  children?: ReactNode;
}

// Summarizes the sign-in headline, dot tone, and optional muted detail for the current probe.
function summarizeLogin(
  active: ProviderInstanceState,
  t: TFunction,
): { dotClass: string; text: string; detail: string | null } {
  const auth = active.readiness.auth;
  if (auth?.status === "authenticated") {
    const parts = [
      t("provider.authAuthenticated"),
      localizeProviderAuthLabel(auth.label, t),
      auth.account,
    ];
    return {
      dotClass: "bg-success",
      text: parts.filter(Boolean).join(" · "),
      detail: null,
    };
  }
  if (auth?.status === "unauthenticated") {
    return {
      dotClass: "bg-warning",
      text: t("provider.authUnauthenticated"),
      detail: localizeProviderAuthDetail(auth.detail, t),
    };
  }
  return {
    dotClass: "bg-subtle-foreground",
    text: t("provider.authUnknown"),
    detail:
      localizeProviderAuthDetail(auth?.detail, t) ??
      t(active.meta.authUnknownHintKey),
  };
}

// Renders the login row headline, optional right-aligned actions, and the one relevant sign-in block.
export function ProviderLoginLine({
  active,
  action,
  children,
}: ProviderLoginLineProps) {
  const { t } = useTranslation();
  const summary = summarizeLogin(active, t);
  const loginCommand = active.meta.loginCommand;
  const hasCustomFlow = Boolean(action || children);
  const showCommand =
    !hasCustomFlow &&
    loginCommand !== null &&
    active.readiness.auth?.status === "unauthenticated";
  const auth = active.readiness.auth;
  const backendDetail =
    auth && auth.status !== "authenticated" ? auth.detail : null;
  const showDetail =
    Boolean(summary.detail) && (!children || Boolean(backendDetail));

  return (
    <ProviderOverviewRow
      label={t("provider.loginRowLabel")}
      testId="provider-auth-section"
      action={action}
    >
      <ProviderStateText
        dotClass={summary.dotClass}
        testId="provider-auth-state"
      >
        {summary.text}
      </ProviderStateText>
      {showDetail && (
        <p className="text-sm text-muted-foreground">{summary.detail}</p>
      )}
      {showCommand && loginCommand && (
        <div className="flex flex-col gap-1.5">
          <span className="text-sm text-muted-foreground">
            {t(active.meta.loginHintKey)}
          </span>
          <ProviderCommandLine
            command={loginCommand.command}
            testIdPrefix="provider-login"
            copyLabel={t(loginCommand.labelKey)}
          />
        </div>
      )}
      {children}
    </ProviderOverviewRow>
  );
}
