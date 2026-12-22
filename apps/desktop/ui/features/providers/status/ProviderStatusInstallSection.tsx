/**
 * Section 1 of the Provider Instance detail panel and Onboarding view:
 * live readiness status, resolved executable path, structured diagnostics
 * (Claude Node/Bridge/CLI, OpenCode 1.x upgrade alert, Pi launchArgs),
 * and read-only official-channel CLI command guidance with one-click copy
 * and optional integrated terminal handoff (ADR 0001).
 */

import type { CliCommandGuidance } from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertCircle,
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  Info,
  RefreshCw,
  Terminal,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import { Spinner } from "@/components/ui/spinner";
import {
  getCliGuidanceChannelKey,
  getCliGuidanceTemplateKey,
} from "@/features/providers/cliGuidanceFormat";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { type TerminalExecutionRootRef, useWorkbenchSyncStore } from "@/state";
import { readinessBadgeSpec } from "./providerReadiness";
import type { ProviderInstanceState } from "./useProviderInstances";

export interface ProviderStatusInstallSectionProps {
  active: ProviderInstanceState;
  hostActionsAvailable: boolean;
  supportsGuidance: boolean;
  guidance: CliCommandGuidance | null;
  loadingGuidance: boolean;
  terminalRoot?: TerminalExecutionRootRef | null;
  onResolveTerminalRoot?: () => Promise<TerminalExecutionRootRef | null>;
  onRecheck: () => void;
  onOpenDocs: () => void;
}

// Renders status diagnostics and read-only official-channel CLI command guidance.
export function ProviderStatusInstallSection({
  active,
  hostActionsAvailable,
  supportsGuidance,
  guidance,
  loadingGuidance,
  terminalRoot = null,
  onResolveTerminalRoot,
  onRecheck,
  onOpenDocs,
}: ProviderStatusInstallSectionProps) {
  const { t } = useTranslation();
  const [copiedPath, copyPath] = useCopyFeedback();
  const [copiedCommand, copyCommand] = useCopyFeedback();
  const [launchedInTerminal, setLaunchedInTerminal] = useState(false);
  const [resolvingTerminal, setResolvingTerminal] = useState(false);
  const badge = readinessBadgeSpec(active.readiness.kind);

  const errorText = active.readiness.errorReason;

  // Opens Pamu's integrated terminal drawer and sends the official CLI command transparently.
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
      title: active.instance.displayName,
      command,
    });
    setLaunchedInTerminal(true);
  };

  return (
    <div
      data-testid="provider-status-install-section"
      className="flex flex-col gap-3.5 rounded-xl border border-border-subtle bg-card p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Terminal className="size-4 text-muted-foreground" />
          <h3 className="text-base font-medium text-foreground">
            {t("provider.statusSectionTitle")}
          </h3>
          <span
            data-testid="provider-status-badge"
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium",
              badge.pillClass,
            )}
          >
            {active.isProbing ? (
              <Spinner className="size-3" />
            ) : (
              <span className={cn("size-1.5 rounded-full", badge.dotClass)} />
            )}
            <span>
              {active.instance.enabled
                ? t(badge.labelKey)
                : t("provider.statusDisabled")}
            </span>
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {hostActionsAvailable && active.meta.supportsDocs && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={onOpenDocs}
              className="text-muted-foreground"
            >
              <span>{t("provider.openDocs")}</span>
              <ExternalLink data-icon="inline-end" />
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={active.isProbing || !active.instance.enabled}
            onClick={onRecheck}
          >
            {active.isProbing ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <RefreshCw data-icon="inline-start" />
            )}
            {active.isProbing ? t("provider.probing") : t("provider.recheck")}
          </Button>
        </div>
      </div>

      {/* Version & resolved binary path */}
      {active.readiness.cliAvailable && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-subtle bg-panel px-3 py-2">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="font-mono text-sm tabular-nums text-foreground">
              {active.readiness.version}
            </span>
            {active.readiness.executablePath && (
              <span
                title={active.readiness.executablePath}
                className="truncate font-mono text-xs text-muted-foreground"
              >
                {active.readiness.executablePath}
              </span>
            )}
          </div>
          {active.readiness.executablePath && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t("provider.copyPath")}
              onClick={() => {
                if (active.readiness.executablePath) {
                  void copyPath(active.readiness.executablePath);
                }
              }}
              className="shrink-0 text-subtle-foreground hover:bg-surface-hover hover:text-foreground"
            >
              {copiedPath ? <Check className="text-success" /> : <Copy />}
            </Button>
          )}
        </div>
      )}

      {/* Structured diagnostics (Claude Node/Bridge/CLI breakdown, OpenCode 1.x upgrade alert, Pi launchArgs) */}
      {active.readiness.diagnostics.length > 0 && (
        <div
          data-testid="provider-diagnostics-list"
          className="flex flex-col gap-1.5"
        >
          {active.readiness.diagnostics.map((diag) => (
            <StatusAlert
              key={`${diag.code}-${diag.summary}`}
              data-diagnostic-code={diag.code}
              tone={
                diag.severity === "error"
                  ? "destructive"
                  : diag.severity === "warning"
                    ? "warning"
                    : "neutral"
              }
              density="compact"
              icon={
                diag.severity === "error" ? (
                  <AlertCircle />
                ) : diag.severity === "warning" ? (
                  <AlertTriangle />
                ) : (
                  <Info className="text-info" />
                )
              }
              title={diag.summary}
              description={
                diag.detail ? (
                  <span className="font-mono text-xs">{diag.detail}</span>
                ) : undefined
              }
              className={
                diag.severity !== "error" && diag.severity !== "warning"
                  ? "bg-panel text-muted-foreground"
                  : undefined
              }
            />
          ))}
        </div>
      )}

      {/* Fallback raw probe error when no structured diagnostic already explains it */}
      {errorText && active.readiness.diagnostics.length === 0 && (
        <StatusAlert
          tone="destructive"
          density="compact"
          icon={<AlertCircle />}
        >
          <p className="min-w-0 flex-1 whitespace-pre-line break-words font-mono">
            {errorText}
          </p>
        </StatusAlert>
      )}

      {/* Official-channel CLI command guidance (copy or run transparently in integrated terminal) */}
      {supportsGuidance && (
        <div
          data-testid="provider-cli-guidance-card"
          className="flex flex-col gap-2.5 rounded-lg border border-border-subtle bg-panel p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-sm font-medium text-foreground">
                {t("provider.installerTitle")}
              </span>
              <span className="text-xs text-muted-foreground">
                {loadingGuidance
                  ? t("provider.installerInspecting")
                  : guidance
                    ? guidance.action === "upgrade"
                      ? t("provider.installerChannelUpgrade", {
                          channel: t(
                            getCliGuidanceChannelKey(guidance.channelKind),
                          ),
                        })
                      : t("provider.installerChannelInstall", {
                          channel: t(
                            getCliGuidanceChannelKey(guidance.channelKind),
                          ),
                        })
                    : t("provider.installerUnavailableHint")}
              </span>
            </div>
          </div>

          {guidance?.command && (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2 rounded-md border border-border-subtle bg-surface px-2.5 py-2">
                <code
                  data-testid="provider-cli-guidance-command"
                  className="min-w-0 flex-1 overflow-x-auto font-mono text-xs text-foreground"
                >
                  {guidance.command}
                </code>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    data-testid="provider-cli-guidance-copy"
                    aria-label={t("provider.copyManualCommand")}
                    onClick={() => {
                      if (guidance.command) {
                        void copyCommand(guidance.command);
                      }
                    }}
                  >
                    {copiedCommand ? (
                      <Check className="text-success" />
                    ) : (
                      <Copy />
                    )}
                  </Button>
                  {(terminalRoot || onResolveTerminalRoot) && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={resolvingTerminal}
                      data-testid="provider-cli-guidance-run-terminal"
                      onClick={() => {
                        if (guidance.command) {
                          void handleRunInTerminal(guidance.command);
                        }
                      }}
                    >
                      <Terminal data-icon="inline-start" />
                      {t("provider.runInTerminal")}
                    </Button>
                  )}
                </div>
              </div>

              <p className="text-xs text-muted-foreground">
                {launchedInTerminal
                  ? t("provider.commandSentToTerminal")
                  : t(getCliGuidanceTemplateKey(guidance.templateKind))}
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
