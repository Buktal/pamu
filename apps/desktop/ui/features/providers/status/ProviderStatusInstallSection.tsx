/**
 * Section 1 of the Provider Instance detail panel: live status, resolved path,
 * structured diagnostics (Claude Node/Bridge/CLI, OpenCode 1.x upgrade alert, Pi launchArgs),
 * one-click Install / In-Place Upgrade controls, throttled live log viewer with Cancel,
 * and read-only external package manager manual update guidance.
 */

import type { InstallPlan, InstallTaskSummary } from "@pamu/contracts";
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpCircle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  Info,
  RefreshCw,
  Square,
  Terminal,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { isTerminalInstallStage } from "@/agent/installer";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge, type StatusBadgeTone } from "@/components/StatusBadge";
import { Spinner } from "@/components/ui/spinner";
import type { TranslationKey } from "@/i18n";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { cn } from "@/lib/utils";
import { readinessBadgeSpec } from "./providerReadiness";
import type { ProviderInstanceState } from "./useProviderInstances";

export interface ProviderStatusInstallSectionProps {
  active: ProviderInstanceState;
  hostActionsAvailable: boolean;
  supportsInstaller: boolean;
  plan: InstallPlan | null;
  isInspectingPlan: boolean;
  currentTask: InstallTaskSummary | null;
  logLines: readonly string[];
  logTruncated: boolean;
  installerError: string | null;
  installerSubmitting: boolean;
  onRecheck: () => void;
  onStartInstall: () => void;
  onStartUpgrade: () => void;
  onCancelInstall: (taskId: string) => void;
  onOpenDocs: () => void;
}

// Resolves localized stage pill text and semantic StatusBadge tone for an installer task.
function installStageSpec(stage: InstallTaskSummary["stage"]): {
  labelKey: TranslationKey;
  tone: StatusBadgeTone;
} {
  switch (stage) {
    case "queued":
      return {
        labelKey: "provider.installStageQueued",
        tone: "neutral",
      };
    case "running":
    case "output":
      return {
        labelKey: "provider.installStageRunning",
        tone: "info",
      };
    case "succeeded":
      return {
        labelKey: "provider.installStageSucceeded",
        tone: "success",
      };
    case "cancelled":
      return {
        labelKey: "provider.installStageCancelled",
        tone: "warning",
      };
    case "failed":
      return {
        labelKey: "provider.installStageFailed",
        tone: "destructive",
      };
  }
}

// Renders status diagnostics, one-click install/upgrade actions, live logs, and manual update guidance.
export function ProviderStatusInstallSection({
  active,
  hostActionsAvailable,
  supportsInstaller,
  plan,
  isInspectingPlan,
  currentTask,
  logLines,
  logTruncated,
  installerError,
  installerSubmitting,
  onRecheck,
  onStartInstall,
  onStartUpgrade,
  onCancelInstall,
  onOpenDocs,
}: ProviderStatusInstallSectionProps) {
  const { t } = useTranslation();
  const [copiedPath, copyPath] = useCopyFeedback();
  const [copiedManual, copyManual] = useCopyFeedback();
  const badge = readinessBadgeSpec(active.readiness.kind);

  const errorText = active.readiness.errorReason;

  const taskInFlight =
    currentTask !== null && !isTerminalInstallStage(currentTask.stage);
  const manualGuidance =
    currentTask?.manualFallback ?? plan?.manualGuidance ?? null;
  const stageBadge = currentTask ? installStageSpec(currentTask.stage) : null;

  return (
    <div
      data-testid="provider-status-install-section"
      className="flex flex-col gap-3.5 rounded-xl border border-border-subtle bg-card p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Terminal className="size-4 text-muted-foreground" />
          <h3 className="text-ui-base font-medium text-foreground">
            {t("provider.statusSectionTitle")}
          </h3>
          <span
            data-testid="provider-status-badge"
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-ui-xs font-medium",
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
            <span className="font-mono text-ui-sm tabular-nums text-foreground">
              {active.readiness.version}
            </span>
            {active.readiness.executablePath && (
              <span
                title={active.readiness.executablePath}
                className="truncate font-mono text-ui-xs text-muted-foreground"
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
                  <span className="font-mono text-ui-xs">{diag.detail}</span>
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

      {/* One-click Install / In-Place Upgrade controls for the 5 built-in drivers */}
      {supportsInstaller && (
        <div className="flex flex-col gap-2.5 rounded-lg border border-border-subtle bg-panel p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-ui-control font-medium text-foreground">
                {t("provider.installerTitle")}
              </span>
              <span className="text-ui-xs text-muted-foreground">
                {isInspectingPlan
                  ? t("provider.installerInspecting")
                  : plan
                    ? plan.recommendedAction === "install"
                      ? t("provider.installerChannelInstall", {
                          channel: plan.installChannelLabel,
                        })
                      : plan.recommendedAction === "upgrade"
                        ? t("provider.installerChannelUpgrade", {
                            channel: plan.installChannelLabel,
                          })
                        : t("provider.installerChannelManual", {
                            manager:
                              plan.manualGuidance?.manager ??
                              plan.installChannelLabel,
                          })
                    : t("provider.installerUnavailableHint")}
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              {taskInFlight && currentTask && (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-testid="installer-cancel-button"
                  onClick={() => onCancelInstall(currentTask.taskId)}
                >
                  <Square data-icon="inline-start" className="fill-current" />
                  {t("provider.installCancel")}
                </Button>
              )}

              {plan?.recommendedAction === "install" && (
                <Button
                  type="button"
                  size="xs"
                  data-testid="installer-install-button"
                  disabled={taskInFlight || installerSubmitting}
                  onClick={onStartInstall}
                >
                  {installerSubmitting ? (
                    <Spinner data-icon="inline-start" />
                  ) : (
                    <Download data-icon="inline-start" />
                  )}
                  {t("provider.installOneClick")}
                </Button>
              )}

              {plan?.recommendedAction === "upgrade" && (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-testid="installer-upgrade-button"
                  disabled={taskInFlight || installerSubmitting}
                  onClick={onStartUpgrade}
                >
                  {installerSubmitting ? (
                    <Spinner data-icon="inline-start" />
                  ) : (
                    <ArrowUpCircle data-icon="inline-start" />
                  )}
                  {t("provider.upgradeInPlace")}
                </Button>
              )}
            </div>
          </div>

          {/* Read-only manual update card for Nix / winget / choco / MacPorts / unmanaged installs */}
          {manualGuidance && (
            <div
              data-testid="installer-manual-guidance"
              className="flex flex-col gap-2 rounded-lg border border-warning bg-warning-surface p-3 text-warning-surface-foreground"
            >
              <div className="flex flex-col gap-0.5">
                <span className="text-ui-xs font-medium">
                  {t("provider.manualUpdateTitle", {
                    manager: manualGuidance.manager,
                  })}
                </span>
                <span className="text-ui-xs">{manualGuidance.reason}</span>
              </div>
              <div className="flex items-center justify-between gap-2 rounded-md border border-border-subtle bg-card px-2.5 py-1.5 text-foreground">
                <code className="min-w-0 flex-1 truncate font-mono text-ui-xs">
                  {manualGuidance.command}
                </code>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  data-testid="installer-copy-manual-button"
                  aria-label={
                    copiedManual
                      ? t("provider.copied")
                      : t("provider.copyManualCommand")
                  }
                  onClick={() => void copyManual(manualGuidance.command)}
                  className="shrink-0 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                >
                  {copiedManual ? <Check className="text-success" /> : <Copy />}
                </Button>
              </div>
            </div>
          )}

          {installerError && (
            <StatusAlert
              tone="destructive"
              density="compact"
              description={installerError}
            />
          )}

          {/* Live serial progress drawer + bounded monospace output tail */}
          {currentTask && stageBadge && (
            <div
              data-testid="installer-progress-panel"
              data-install-stage={currentTask.stage}
              className="flex flex-col gap-2 rounded-lg border border-border-subtle bg-card p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <StatusBadge
                  tone={stageBadge.tone}
                  shape="pill"
                  className="border-0 py-0.5"
                >
                  {taskInFlight ? (
                    <Spinner className="size-3" />
                  ) : currentTask.stage === "succeeded" ? (
                    <CheckCircle2 className="size-3" />
                  ) : null}
                  <span>{t(stageBadge.labelKey)}</span>
                </StatusBadge>
                {currentTask.error && (
                  <span className="truncate text-ui-xs text-destructive">
                    {currentTask.error}
                  </span>
                )}
              </div>

              {logLines.length > 0 && (
                <div
                  data-testid="installer-log-output"
                  className="max-h-36 overflow-y-auto rounded-md border border-border-subtle bg-terminal-background px-2.5 py-2 font-mono text-ui-xs text-terminal-foreground"
                >
                  {logTruncated && (
                    <div className="pb-1 text-subtle-foreground">
                      {t("provider.installerLogTruncated")}
                    </div>
                  )}
                  <pre className="m-0 whitespace-pre-wrap break-words font-mono">
                    {logLines.join("\n")}
                  </pre>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
