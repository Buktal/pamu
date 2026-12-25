/**
 * One-line program status for an agent instance: a calm "Ready · v2.1.347" headline when healthy,
 * or a concrete problem line with its fix (official install/upgrade command, path hint, or docs link).
 * Healthy-state diagnostics and resolved executable paths are intentionally never rendered.
 */

import type { CliCommandGuidance } from "@pamu/contracts";
import { cn } from "cn";
import type { TFunction } from "i18next";
import { ExternalLink, RefreshCw } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppSpinner } from "@/components/Spinner";
import { type TerminalExecutionRootRef, useWorkbenchSyncStore } from "@/state";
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
  terminalRoot?: TerminalExecutionRootRef | null;
  onResolveTerminalRoot?: () => Promise<TerminalExecutionRootRef | null>;
  onRecheck: () => void;
  onOpenDocs: () => void;
}

// Builds the single status headline text for the current readiness state.
function buildHeadline(
  active: ProviderInstanceState,
  latestVersion: string | null,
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
    const parts = [
      label,
      formatProviderVersion(readiness.version),
      latestVersion
        ? t("provider.updateAvailable", { version: latestVersion })
        : null,
    ].filter(Boolean);
    return { dotClass: "bg-success", text: parts.join(" · ") };
  }
  const badge = readinessBadgeSpec(readiness.kind);
  return { dotClass: badge.dotClass, text: t(badge.labelKey) };
}

// Renders the status row with inline problem lines, fix command, and Re-check action.
export function ProviderStatusLine({
  active,
  hostActionsAvailable,
  guidance,
  latestVersion,
  terminalRoot = null,
  onResolveTerminalRoot,
  onRecheck,
  onOpenDocs,
}: ProviderStatusLineProps) {
  const { t } = useTranslation();
  const [launched, setLaunched] = useState(false);
  const [resolvingTerminal, setResolvingTerminal] = useState(false);
  const { readiness, instance } = active;
  const headline = buildHeadline(active, latestVersion, t);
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
  const showGuidance = instance.enabled && Boolean(guidance?.command);
  const canRunInTerminal = Boolean(terminalRoot || onResolveTerminalRoot);

  // Sends the official command to Pamu's integrated terminal, resolving a workspace root first when needed.
  const handleRunInTerminal = async (command: string) => {
    let targetRoot = terminalRoot;
    if (!targetRoot && onResolveTerminalRoot) {
      setResolvingTerminal(true);
      try {
        targetRoot = await onResolveTerminalRoot();
      } finally {
        setResolvingTerminal(false);
      }
    }
    if (!targetRoot) return;
    useWorkbenchSyncStore.getState().requestRunInTerminal({
      root: targetRoot,
      title: instance.displayName,
      command,
    });
    setLaunched(true);
  };

  return (
    <ProviderOverviewRow
      label={t("provider.statusRowLabel")}
      testId="provider-status-line"
      action={
        <>
          {hostActionsAvailable &&
            active.meta.supportsDocs &&
            instance.enabled &&
            !readiness.cliAvailable &&
            readiness.kind !== "checking" && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={onOpenDocs}
              >
                {t("provider.openDocs")}
                <ExternalLink data-icon="inline-end" />
              </Button>
            )}
          <Button
            type="button"
            variant="outline"
            size="sm"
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
        </>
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
              <span className="block break-words [overflow-wrap:anywhere] text-muted-foreground">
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
        !showGuidance && (
          <p className="text-sm text-muted-foreground">
            {t("provider.cliMissingHint")}
          </p>
        )}
      {instance.enabled && readiness.kind === "path-invalid" && (
        <p className="text-sm text-muted-foreground">
          {t("provider.cliPathInvalidHint")}
        </p>
      )}

      {showGuidance && guidance?.command && (
        <div
          data-testid="provider-cli-guidance-card"
          className="flex flex-col gap-1.5"
        >
          <span className="text-sm text-muted-foreground">
            {launched
              ? t("provider.commandSentToTerminal")
              : guidance.action === "upgrade"
                ? t("provider.upgradeCommandHint")
                : t("provider.installCommandHint")}
          </span>
          <ProviderCommandLine
            command={guidance.command}
            testIdPrefix="provider-cli-guidance"
            runDisabled={resolvingTerminal}
            onRunInTerminal={
              canRunInTerminal
                ? (command) => void handleRunInTerminal(command)
                : undefined
            }
          />
        </div>
      )}
    </ProviderOverviewRow>
  );
}
