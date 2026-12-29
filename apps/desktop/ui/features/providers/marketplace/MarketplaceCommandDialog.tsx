/**
 * Read-only official-channel CLI command guidance dialog for the Agent Marketplace (ADR 0001).
 * Displays the official install, upgrade, or uninstall command for copying or running transparently
 * in Pamu's integrated terminal, or links to the official website for standalone binaries.
 */
import type {
  CliCommandGuidance,
  CliGuidanceAction,
  MarketplaceAgentEntry,
} from "@pamu/contracts";
import type { TFunction } from "i18next";
import {
  AlertCircle,
  Check,
  Copy,
  ExternalLink,
  RefreshCw,
  Terminal,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { getMarketplaceCommandGuidance } from "@/agent/marketplace";
import { openExternalUrl } from "@/agent/shell";
import { Button } from "@/components/Button";
import {
  AppDialogBody,
  AppDialogContent,
  AppDialogDescription,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { Dialog } from "@/components/ui/dialog";
import {
  getCliGuidanceChannelKey,
  getCliGuidanceTemplateKey,
} from "@/features/providers/cliGuidanceFormat";
import { extractErrorMessage } from "@/i18n";
import { useCopyFeedback } from "@/lib/clipboard";
import { classifyExternalUrl } from "@/lib/externalUrl";
import {
  appToast,
  type TerminalExecutionRootRef,
  useWorkbenchSyncStore,
} from "@/state";

export interface MarketplaceCommandDialogProps {
  open: boolean;
  entry: MarketplaceAgentEntry | null;
  action: CliGuidanceAction;
  terminalRoot?: TerminalExecutionRootRef | null;
  onRefreshAgent: (agentId: string) => undefined | Promise<unknown>;
  onClose: () => void;
  onLoadGuidance?: (params: {
    agentId: string;
    action: CliGuidanceAction;
  }) => Promise<CliCommandGuidance>;
  onOpenExternalUrl?: (url: string) => Promise<void>;
}

// Filters an external URL strictly to `https://` links permitted for controlled opening.
function resolveSafeHttpsUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const classified = classifyExternalUrl(url);
  if (classified.kind !== "allowed") return null;
  return classified.url.startsWith("https://") ? classified.url : null;
}

// Resolves the localized heading for a read-only CLI command guidance dialog.
function resolveCommandDialogTitle(
  entry: MarketplaceAgentEntry,
  action: CliGuidanceAction,
  guidance: CliCommandGuidance | null,
  t: TFunction,
): string {
  if (action === "install") {
    return guidance && !guidance.command
      ? t("marketplace.detailActionDialogWebsiteTitle", { name: entry.name })
      : t("marketplace.detailActionDialogInstallTitle", { name: entry.name });
  }
  if (action === "upgrade") {
    return t("marketplace.detailActionDialogUpgradeTitle", {
      name: entry.name,
    });
  }
  return t("marketplace.detailActionDialogManualUninstallTitle", {
    name: entry.name,
  });
}

// Pure inner body for rendering and testing official-channel command guidance without portal overhead.
export function MarketplaceCommandDialogBody({
  entry,
  action,
  loading,
  guidance,
  error,
  terminalRoot,
  launchedInTerminal,
  refreshing = false,
  refreshedNotice = false,
  omitHeader = false,
  onRunInTerminal,
  onOpenExternalUrl,
  onRefresh,
}: {
  entry: MarketplaceAgentEntry;
  action: CliGuidanceAction;
  loading: boolean;
  guidance: CliCommandGuidance | null;
  error: string | null;
  terminalRoot: TerminalExecutionRootRef | null;
  launchedInTerminal: boolean;
  refreshing?: boolean;
  refreshedNotice?: boolean;
  omitHeader?: boolean;
  onRunInTerminal: (command: string) => void;
  onOpenExternalUrl: (url: string) => Promise<void>;
  onRefresh: () => void;
}) {
  const { t } = useTranslation();
  const [copied, copyCommand] = useCopyFeedback();

  const docsUrl = resolveSafeHttpsUrl(
    guidance?.docsUrl ?? entry.website ?? entry.repository,
  );
  const title = resolveCommandDialogTitle(entry, action, guidance, t);

  return (
    <div
      data-testid="marketplace-command-dialog"
      className="flex min-h-0 flex-1 flex-col gap-4"
    >
      {!omitHeader && (
        <div className="flex flex-col gap-1">
          <h2 className="text-base font-semibold text-foreground">{title}</h2>
          {guidance && (
            <p className="text-xs text-muted-foreground">
              {t(getCliGuidanceChannelKey(guidance.channelKind))}
            </p>
          )}
        </div>
      )}

      {loading && (
        <div className="flex items-center gap-2 rounded-lg bg-surface-recessed px-3.5 py-4 text-sm text-muted-foreground">
          <AppSpinner className="size-4" />
          <span>{t("provider.installerInspecting")}</span>
        </div>
      )}

      {!loading && error && (
        <StatusAlert
          tone="destructive"
          density="compact"
          icon={<AlertCircle />}
        >
          <span>{error}</span>
        </StatusAlert>
      )}

      {!loading && guidance && (
        <div className="flex flex-col gap-3">
          {guidance.command && (
            <div className="flex flex-col gap-1.5 rounded-lg bg-surface-recessed p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground">
                  {t("marketplace.detailActionDialogManualCommandLabel")}
                </span>
                <Button
                  type="button"
                  variant={terminalRoot ? "ghost" : "default"}
                  size="sm"
                  data-testid="marketplace-command-copy"
                  onClick={() => {
                    if (guidance.command) {
                      void copyCommand(guidance.command);
                    }
                  }}
                >
                  {copied ? (
                    <Check data-icon="inline-start" className="text-success" />
                  ) : (
                    <Copy data-icon="inline-start" />
                  )}
                  {copied
                    ? t("marketplace.detailActionDialogCopied")
                    : t("marketplace.detailActionDialogCopyCommand")}
                </Button>
              </div>
              <pre
                data-testid="marketplace-command-code"
                className="overflow-x-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] font-mono text-xs text-foreground"
              >
                {guidance.command}
              </pre>
            </div>
          )}

          <p className="text-sm text-muted-foreground">
            {launchedInTerminal
              ? t("provider.commandSentToTerminal")
              : t(getCliGuidanceTemplateKey(guidance.templateKind))}
          </p>

          {guidance.command && !terminalRoot && (
            <p
              data-testid="marketplace-command-no-workspace"
              className="text-xs text-muted-foreground"
            >
              {t("provider.noWorkspaceForTerminal")}
            </p>
          )}

          {refreshedNotice && (
            <StatusAlert
              tone="info"
              density="compact"
              data-testid="marketplace-command-refreshed-notice"
              description={t("marketplace.detailRefreshAction")}
            />
          )}
        </div>
      )}

      {!omitHeader && (
        <AppDialogFooter className="sm:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            {docsUrl && (
              <Button
                type="button"
                variant="outline"
                size="default"
                data-testid="marketplace-command-open-docs"
                onClick={() => {
                  void onOpenExternalUrl(docsUrl).catch((error) => {
                    appToast.errorFromUnknown(
                      error,
                      "errors.openExternalUrlFailed",
                    );
                  });
                }}
              >
                <ExternalLink data-icon="inline-start" />
                {t("marketplace.detailActionDialogOpenWebsite")}
              </Button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="default"
              disabled={refreshing}
              data-testid="marketplace-command-refresh"
              onClick={onRefresh}
            >
              {refreshing ? (
                <AppSpinner data-icon="inline-start" />
              ) : (
                <RefreshCw data-icon="inline-start" />
              )}
              {t("marketplace.detailRefreshAction")}
            </Button>
            {guidance?.command && (
              <Button
                type="button"
                variant={terminalRoot ? "default" : "outline"}
                size="default"
                disabled={!terminalRoot}
                title={
                  !terminalRoot
                    ? t("provider.noWorkspaceForTerminal")
                    : undefined
                }
                data-testid="marketplace-command-run-terminal"
                onClick={() => {
                  if (guidance.command && terminalRoot) {
                    onRunInTerminal(guidance.command);
                  }
                }}
              >
                <Terminal data-icon="inline-start" />
                {t("provider.runInTerminal")}
              </Button>
            )}
          </div>
        </AppDialogFooter>
      )}
    </div>
  );
}

// Controlled modal displaying read-only official-channel CLI command guidance.
export function MarketplaceCommandDialog({
  open,
  entry,
  action,
  terminalRoot = null,
  onRefreshAgent,
  onClose,
  onLoadGuidance = getMarketplaceCommandGuidance,
  onOpenExternalUrl = openExternalUrl,
}: MarketplaceCommandDialogProps) {
  const { t } = useTranslation();
  const [loading, setLoading] = useState(false);
  const [guidance, setGuidance] = useState<CliCommandGuidance | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [launchedInTerminal, setLaunchedInTerminal] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshedNotice, setRefreshedNotice] = useState(false);

  useEffect(() => {
    if (!open || !entry) return;
    let cancelled = false;
    setLoading(true);
    setGuidance(null);
    setError(null);
    setLaunchedInTerminal(false);
    setRefreshedNotice(false);

    void onLoadGuidance({ agentId: entry.id, action })
      .then((next) => {
        if (!cancelled) {
          setGuidance(next);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(
            extractErrorMessage(err) || t("marketplace.actionPreviewFailed"),
          );
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [action, entry, onLoadGuidance, open, t]);

  if (!entry) return null;

  const title = resolveCommandDialogTitle(entry, action, guidance, t);

  const handleRunInTerminal = (command: string) => {
    if (!terminalRoot) return;
    useWorkbenchSyncStore.getState().requestRunInTerminal({
      root: terminalRoot,
      title: entry.name,
      command,
    });
    setLaunchedInTerminal(true);
  };

  const handleRefresh = () => {
    if (!entry || refreshing) return;
    setRefreshedNotice(false);
    const result = onRefreshAgent(entry.id);
    if (result && typeof (result as Promise<unknown>).then === "function") {
      setRefreshing(true);
      void Promise.resolve(result)
        .then(() => {
          setRefreshedNotice(true);
        })
        .catch((err) => {
          appToast.error(
            extractErrorMessage(err) ?? t("marketplace.loadFailed"),
          );
        })
        .finally(() => {
          setRefreshing(false);
        });
      return;
    }
    setRefreshedNotice(true);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <AppDialogContent className="flex max-h-[85dvh] flex-col gap-4 overflow-hidden sm:max-w-lg">
        <AppDialogHeader>
          <AppDialogTitle>{title}</AppDialogTitle>
          {guidance && (
            <AppDialogDescription>
              {t(getCliGuidanceChannelKey(guidance.channelKind))}
            </AppDialogDescription>
          )}
        </AppDialogHeader>
        <AppDialogBody className="flex flex-col gap-4">
          <MarketplaceCommandDialogBody
            entry={entry}
            action={action}
            loading={loading}
            guidance={guidance}
            error={error}
            terminalRoot={terminalRoot}
            launchedInTerminal={launchedInTerminal}
            refreshing={refreshing}
            refreshedNotice={refreshedNotice}
            omitHeader
            onRunInTerminal={(command) => void handleRunInTerminal(command)}
            onOpenExternalUrl={onOpenExternalUrl}
            onRefresh={handleRefresh}
          />
        </AppDialogBody>

        <AppDialogFooter className="shrink-0 sm:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            {resolveSafeHttpsUrl(
              guidance?.docsUrl ?? entry.website ?? entry.repository,
            ) && (
              <Button
                type="button"
                variant="outline"
                size="default"
                data-testid="marketplace-command-open-docs"
                onClick={() => {
                  const docsUrl = resolveSafeHttpsUrl(
                    guidance?.docsUrl ?? entry.website ?? entry.repository,
                  );
                  if (!docsUrl) return;
                  void onOpenExternalUrl(docsUrl).catch((err) => {
                    appToast.errorFromUnknown(
                      err,
                      "errors.openExternalUrlFailed",
                    );
                  });
                }}
              >
                <ExternalLink data-icon="inline-start" />
                {t("marketplace.detailActionDialogOpenWebsite")}
              </Button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="default"
              disabled={refreshing}
              data-testid="marketplace-command-refresh"
              onClick={handleRefresh}
            >
              {refreshing ? (
                <AppSpinner data-icon="inline-start" />
              ) : (
                <RefreshCw data-icon="inline-start" />
              )}
              {t("marketplace.detailRefreshAction")}
            </Button>
            {guidance?.command && (
              <Button
                type="button"
                variant={terminalRoot ? "default" : "outline"}
                size="default"
                disabled={!terminalRoot}
                title={
                  !terminalRoot
                    ? t("provider.noWorkspaceForTerminal")
                    : undefined
                }
                data-testid="marketplace-command-run-terminal"
                onClick={() => {
                  if (guidance.command && terminalRoot) {
                    handleRunInTerminal(guidance.command);
                  }
                }}
              >
                <Terminal data-icon="inline-start" />
                {t("provider.runInTerminal")}
              </Button>
            )}
          </div>
        </AppDialogFooter>
      </AppDialogContent>
    </Dialog>
  );
}
