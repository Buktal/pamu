/**
 * Program status row for an agent instance: concise "Ready · v2.1.347" headline when healthy,
 * calm right-aligned update version and copyable command pill when a newer version exists,
 * or localized diagnostics with its install/fix command pill when unavailable.
 */

import type { CliCommandGuidance } from "@pamu/contracts";
import { cn } from "cn";
import type { TFunction } from "i18next";
import { ExternalLink, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppSpinner } from "@/components/Spinner";
import {
  localizeProviderDiagnostic,
  localizeUnavailableReason,
} from "./localizeProviderProbe";
import { ProviderCommandLine } from "./ProviderCommandLine";
import { ProviderOverviewRow, ProviderStateText } from "./ProviderOverviewRow";
import { formatProviderVersion, readinessBadgeSpec } from "./providerReadiness";
import type { ProviderInstanceState } from "./useProviderInstances";

export interface ProviderStatusLineProps {
  active: ProviderInstanceState;
  hostActionsAvailable: boolean;
  guidance: CliCommandGuidance | null;
  latestVersion: string | null;
  onRecheck?: () => void;
  onOpenDocs: () => void;
  onRunGuidance?: () => void;
}

// Builds the concise status headline text without appending optional update banners.
function buildHeadline(
  active: ProviderInstanceState,
  t: TFunction,
): { dotClass: string; text: string } {
  const { readiness, instance } = active;
  if (!instance.enabled) {
    return {
      dotClass: "bg-subtle-foreground",
      text: t("provider.statusDisabled"),
    };
  }
  if (readiness.cliAvailable) {
    const label =
      readiness.kind === "ready"
        ? t("provider.statusReady")
        : t("provider.statusInstalled");
    const parts = [label, formatProviderVersion(readiness.version)].filter(
      Boolean,
    );
    return { dotClass: "bg-success", text: parts.join(" · ") };
  }
  const badge = readinessBadgeSpec(readiness.kind);
  return { dotClass: badge.dotClass, text: t(badge.labelKey) };
}

// Renders the 2-column status row with calm optional update pill or inline problem diagnostics.
export function ProviderStatusLine({
  active,
  hostActionsAvailable,
  guidance,
  latestVersion,
  onRecheck,
  onOpenDocs,
  onRunGuidance,
}: ProviderStatusLineProps) {
  const { t } = useTranslation();
  const { readiness, instance } = active;
  const headline = buildHeadline(active, t);
  const problems = instance.enabled
    ? readiness.diagnostics.filter(
        (diag) => diag.severity === "error" || diag.severity === "warning",
      )
    : [];
  const showReason =
    instance.enabled &&
    !readiness.cliAvailable &&
    problems.length === 0 &&
    readiness.errorReason;
  const isHealthyWithUpdate =
    instance.enabled &&
    readiness.cliAvailable &&
    problems.length === 0 &&
    Boolean(latestVersion);
  const showBrokenGuidance =
    instance.enabled && !isHealthyWithUpdate && Boolean(guidance?.command);
  const showDocsButton =
    hostActionsAvailable &&
    active.meta.supportsDocs &&
    instance.enabled &&
    !readiness.cliAvailable &&
    readiness.kind !== "checking";
  const hasAction = isHealthyWithUpdate || showDocsButton || Boolean(onRecheck);

  return (
    <ProviderOverviewRow
      label={t("provider.statusRowLabel")}
      testId="provider-status-line"
      align={
        problems.length > 0 || showReason || showBrokenGuidance
          ? "start"
          : "center"
      }
      action={
        hasAction ? (
          <>
            {isHealthyWithUpdate && (
              <div
                data-testid={
                  guidance?.command ? "provider-cli-guidance-card" : undefined
                }
                className="flex flex-wrap items-center justify-end gap-2"
              >
                <span className="text-sm text-subtle-foreground">
                  {t("provider.updateAvailable", { version: latestVersion })}
                </span>
                {guidance?.command && (
                  <ProviderCommandLine
                    command={guidance.command}
                    testIdPrefix="provider-cli-guidance"
                    onRun={onRunGuidance}
                  />
                )}
              </div>
            )}
            {showDocsButton && (
              <Button
                type="button"
                variant="outline"
                size="lg"
                onClick={onOpenDocs}
              >
                {t("provider.openDocs")}
                <ExternalLink data-icon="inline-end" />
              </Button>
            )}
            {onRecheck && (
              <Button
                type="button"
                variant="outline"
                size="lg"
                data-testid="provider-recheck-button"
                disabled={active.isProbing || !instance.enabled}
                onClick={onRecheck}
              >
                {active.isProbing ? (
                  <AppSpinner data-icon="inline-start" />
                ) : (
                  <RefreshCw data-icon="inline-start" />
                )}
                {t("provider.recheck")}
              </Button>
            )}
          </>
        ) : undefined
      }
    >
      <ProviderStateText
        dotClass={headline.dotClass}
        spinning={active.isProbing || readiness.kind === "checking"}
        testId="provider-status-badge"
      >
        {headline.text}
      </ProviderStateText>

      {problems.map((diag) => {
        const problem = localizeProviderDiagnostic(diag, t);
        return (
          <p
            key={`${diag.code}-${diag.summary}`}
            data-diagnostic-code={diag.code}
            className={cn(
              "text-sm",
              diag.severity === "error"
                ? "text-destructive-surface-foreground"
                : "text-warning-surface-foreground",
            )}
          >
            {problem.summary}
            {problem.detail && (
              <span className="block break-words [overflow-wrap:anywhere] text-subtle-foreground">
                {problem.detail}
              </span>
            )}
          </p>
        );
      })}
      {showReason && (
        <p className="whitespace-pre-line break-words text-sm text-destructive-surface-foreground">
          {localizeUnavailableReason(readiness.errorReason, t)}
        </p>
      )}
      {instance.enabled &&
        readiness.kind === "cli-missing" &&
        !showBrokenGuidance && (
          <p className="text-sm text-subtle-foreground">
            {t("provider.cliMissingHint")}
          </p>
        )}
      {instance.enabled && readiness.kind === "path-invalid" && (
        <p className="text-sm text-subtle-foreground">
          {t("provider.cliPathInvalidHint")}
        </p>
      )}
      {showBrokenGuidance && guidance?.command && (
        <div data-testid="provider-cli-guidance-card" className="pt-0.5">
          <ProviderCommandLine
            command={guidance.command}
            testIdPrefix="provider-cli-guidance"
            onRun={onRunGuidance}
          />
        </div>
      )}
    </ProviderOverviewRow>
  );
}
