/**
 * Account sign-in state row for an agent instance ("Signed in · account", "Not signed in", or
 * combined "Unknown · hint") with an optional right-aligned control and compact copyable login command.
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
  /** Optional custom row label (defaults to `Account`). */
  label?: ReactNode;
  /** Optional right-aligned control or action buttons on the row. */
  action?: ReactNode;
  /** Optional handler launching the host-resolved CLI login command in the setup terminal modal. */
  onRunLogin?: () => void;
  /** Optional provider-specific sign-in details replacing the default login command. */
  children?: ReactNode;
}

// Summarizes the sign-in headline, dot tone, and optional detail for the current probe.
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
  if (auth?.status === "notRequired") {
    const parts = [
      t("provider.authNotRequired"),
      localizeProviderAuthLabel(auth.label, t),
    ];
    return {
      dotClass: "bg-success",
      text: parts.filter(Boolean).join(" · "),
      detail: null,
    };
  }
  const backendDetail = localizeProviderAuthDetail(auth?.detail, t);
  if (auth?.status === "unauthenticated") {
    return {
      dotClass: "bg-warning",
      text: t("provider.authUnauthenticated"),
      detail: backendDetail,
    };
  }
  if (!backendDetail) {
    return {
      dotClass: "bg-subtle-foreground",
      text: `${t("provider.authUnknown")} · ${t(active.meta.authUnknownHintKey)}`,
      detail: null,
    };
  }
  return {
    dotClass: "bg-subtle-foreground",
    text: t("provider.authUnknown"),
    detail: backendDetail,
  };
}

// Renders the 2-column login row headline, optional right control, and compact command or custom flow.
export function ProviderLoginLine({
  active,
  label,
  action,
  onRunLogin,
  children,
}: ProviderLoginLineProps) {
  const { t } = useTranslation();
  const summary = summarizeLogin(active, t);
  const loginCommand = active.meta.loginCommand;
  const hasCustomFlow = Boolean(children);
  const showCommand =
    !hasCustomFlow &&
    loginCommand !== null &&
    active.readiness.auth?.status === "unauthenticated";
  const auth = active.readiness.auth;
  const backendDetail =
    auth && (auth.status === "unauthenticated" || auth.status === "unknown")
      ? auth.detail
      : null;
  const showDetail =
    Boolean(summary.detail) && (!children || Boolean(backendDetail));

  return (
    <ProviderOverviewRow
      label={label ?? t("provider.loginRowLabel")}
      testId="provider-auth-section"
      align={showDetail || showCommand || children ? "start" : "center"}
      action={action}
    >
      <ProviderStateText
        dotClass={summary.dotClass}
        testId="provider-auth-state"
      >
        {summary.text}
      </ProviderStateText>
      {showDetail && (
        <p className="text-sm text-subtle-foreground">{summary.detail}</p>
      )}
      {showCommand && loginCommand && (
        <div className="pt-0.5">
          <ProviderCommandLine
            command={loginCommand.command}
            testIdPrefix="provider-login"
            copyLabel={t(loginCommand.labelKey)}
            onRun={onRunLogin}
          />
        </div>
      )}
      {children}
    </ProviderOverviewRow>
  );
}
