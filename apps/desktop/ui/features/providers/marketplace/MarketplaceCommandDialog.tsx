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
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { getMarketplaceCommandGuidance } from "@/agent/marketplace";
import { isDesktopHost, openExternalUrl } from "@/agent/shell";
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
import {
  buildBuiltinSetupTerminalRequest,
  launchSetupTerminal,
} from "@/features/providers/status/providerSetupTerminal";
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

// Shared footer rendering official docs, refresh, and run-in-terminal actions once.
function MarketplaceCommandFooter({
  docsUrl,
  command,
  canRunInTerminal,
  refreshing,
  className,
  onOpenExternalUrl,
  onRefresh,
  onRunInTerminal,
}: {
  docsUrl: string | null;
  command: string | null;
  canRunInTerminal: boolean;
  refreshing: boolean;
  className?: string;
  onOpenExternalUrl: (url: string) => Promise<void>;
  onRefresh: () => void;
  onRunInTerminal: (command: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <AppDialogFooter className={className}>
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
        {command && (
          <Button
            type="button"
            variant={canRunInTerminal ? "default" : "outline"}
            size="default"
            disabled={!canRunInTerminal}
            title={
              !canRunInTerminal
                ? t("provider.noWorkspaceForTerminal")
                : undefined
            }
            data-testid="marketplace-command-run-terminal"
            onClick={() => {
              if (canRunInTerminal) {
                onRunInTerminal(command);
              }
            }}
          >
            <Terminal data-icon="inline-start" />
            {t("provider.runInTerminal")}
          </Button>
        )}
      </div>
    </AppDialogFooter>
  );
}

// Pure inner body for rendering and testing official-channel command guidance without portal overhead.
export function MarketplaceCommandDialogBody({
  entry,
  action,
  loading,
  guidance,
  error,
  terminalRoot,
  canRunInTerminal,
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
  canRunInTerminal?: boolean;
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
  const terminalAvailable = canRunInTerminal ?? Boolean(terminalRoot);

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
                  variant={terminalAvailable ? "ghost" : "default"}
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

          {guidance.command && !terminalAvailable && (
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
              description={t("marketplace.detailRefreshedNotice")}
            />
          )}
        </div>
      )}

      {!omitHeader && (
        <MarketplaceCommandFooter
          docsUrl={docsUrl}
          command={guidance?.command ?? null}
          canRunInTerminal={terminalAvailable}
          refreshing={refreshing}
          className="sm:justify-between"
          onOpenExternalUrl={onOpenExternalUrl}
          onRefresh={onRefresh}
          onRunInTerminal={onRunInTerminal}
        />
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
  const refreshGenRef = useRef(0);

  useEffect(() => {
    refreshGenRef.current += 1;
    setRefreshing(false);
    setRefreshedNotice(false);
    if (!open || !entry) return;
    let cancelled = false;
    setLoading(true);
    setGuidance(null);
    setError(null);
    setLaunchedInTerminal(false);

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
      refreshGenRef.current += 1;
    };
  }, [action, entry, onLoadGuidance, open, t]);

  if (!entry) return null;

  const title = resolveCommandDialogTitle(entry, action, guidance, t);
  const setupTerminalRequest = buildBuiltinSetupTerminalRequest({
    providerKind: entry.providerKind,
    providerName: entry.name,
    action,
    command: guidance?.command,
    hostActionsAvailable: isDesktopHost(),
    onExitRecheck: () => onRefreshAgent(entry.id),
  });
  const canRunInTerminal = Boolean(setupTerminalRequest || terminalRoot);

  const handleRunInTerminal = (command: string) => {
    if (setupTerminalRequest) {
      launchSetupTerminal(setupTerminalRequest);
      onClose();
      return;
    }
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
    const myGen = ++refreshGenRef.current;
    const result = onRefreshAgent(entry.id);
    if (result && typeof (result as Promise<unknown>).then === "function") {
      setRefreshing(true);
      void Promise.resolve(result)
        .then(() => {
          if (refreshGenRef.current === myGen) {
            setRefreshedNotice(true);
          }
        })
        .catch((err) => {
          if (refreshGenRef.current === myGen) {
            appToast.error(
              extractErrorMessage(err) ?? t("marketplace.loadFailed"),
            );
          }
        })
        .finally(() => {
          if (refreshGenRef.current === myGen) {
            setRefreshing(false);
          }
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
      <AppDialogContent className="flex max-h-[85dvh] max-w-lg flex-col gap-4 overflow-hidden">
        <AppDialogHeader>
          <AppDialogTitle>{title}</AppDialogTitle>
          {guidance && (
            <AppDialogDescription>
              {t(getCliGuidanceChannelKey(guidance.channelKind))}
            </AppDialogDescription>
          )}
        </AppDialogHeader>
        <AppDialogBody className="-mx-3 -my-2 flex flex-col gap-4 px-3 py-2 [scrollbar-gutter:auto]">
          <MarketplaceCommandDialogBody
            entry={entry}
            action={action}
            loading={loading}
            guidance={guidance}
            error={error}
            terminalRoot={terminalRoot}
            canRunInTerminal={canRunInTerminal}
            launchedInTerminal={launchedInTerminal}
            refreshing={refreshing}
            refreshedNotice={refreshedNotice}
            omitHeader
            onRunInTerminal={(command) => void handleRunInTerminal(command)}
            onOpenExternalUrl={onOpenExternalUrl}
            onRefresh={handleRefresh}
          />
        </AppDialogBody>

        <MarketplaceCommandFooter
          docsUrl={resolveSafeHttpsUrl(
            guidance?.docsUrl ?? entry.website ?? entry.repository,
          )}
          command={guidance?.command ?? null}
          canRunInTerminal={canRunInTerminal}
          refreshing={refreshing}
          className="shrink-0 sm:justify-between"
          onOpenExternalUrl={onOpenExternalUrl}
          onRefresh={handleRefresh}
          onRunInTerminal={handleRunInTerminal}
        />
      </AppDialogContent>
    </Dialog>
  );
}
