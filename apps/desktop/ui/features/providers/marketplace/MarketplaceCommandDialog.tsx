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
  AppDialogContent,
  AppDialogFooter,
  AppDialogTitle,
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { Dialog } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import {
  getCliGuidanceChannelKey,
  getCliGuidanceTemplateKey,
} from "@/features/providers/cliGuidanceFormat";
import { extractErrorMessage } from "@/i18n";
import { classifyExternalUrl } from "@/lib/externalUrl";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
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
  onRefreshAgent: (agentId: string) => void;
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

// Pure inner body for rendering and testing official-channel command guidance without portal overhead.
export function MarketplaceCommandDialogBody({
  entry,
  action,
  loading,
  guidance,
  error,
  terminalRoot,
  launchedInTerminal,
  onRunInTerminal,
  onOpenExternalUrl,
  onRefresh,
  onClose,
}: {
  entry: MarketplaceAgentEntry;
  action: CliGuidanceAction;
  loading: boolean;
  guidance: CliCommandGuidance | null;
  error: string | null;
  terminalRoot: TerminalExecutionRootRef | null;
  launchedInTerminal: boolean;
  onRunInTerminal: (command: string) => void;
  onOpenExternalUrl: (url: string) => Promise<void>;
  onRefresh: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [copied, copyCommand] = useCopyFeedback();

  const docsUrl = resolveSafeHttpsUrl(
    guidance?.docsUrl ?? entry.website ?? entry.repository,
  );
  const title =
    action === "install"
      ? guidance && !guidance.command
        ? t("marketplace.detailActionDialogWebsiteTitle", { name: entry.name })
        : t("marketplace.detailActionDialogInstallTitle", { name: entry.name })
      : action === "upgrade"
        ? t("marketplace.detailActionDialogUpgradeTitle", { name: entry.name })
        : t("marketplace.detailActionDialogManualUninstallTitle", {
            name: entry.name,
          });

  return (
    <div
      data-testid="marketplace-command-dialog"
      className="flex flex-col gap-4"
    >
      <div className="flex flex-col gap-1">
        <h2 className="text-base font-semibold text-foreground">{title}</h2>
        {guidance && (
          <p className="text-xs text-muted-foreground">
            {t(getCliGuidanceChannelKey(guidance.channelKind))}
          </p>
        )}
      </div>

      {loading && (
        <div className="flex items-center gap-2 rounded-lg border border-border-subtle bg-surface px-3.5 py-4 text-sm text-muted-foreground">
          <Spinner className="size-4" />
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
            <div className="flex flex-col gap-1.5 rounded-lg border border-border-subtle bg-surface p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground">
                  {t("marketplace.detailActionDialogManualCommandLabel")}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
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
                className="overflow-x-auto whitespace-pre-wrap break-all font-mono text-xs text-foreground"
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
        </div>
      )}

      <AppDialogFooter className="sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="marketplace-command-close"
            onClick={onClose}
          >
            {t("marketplace.detailActionDialogClose")}
          </Button>
          {docsUrl && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="marketplace-command-open-docs"
              onClick={() => {
                void onOpenExternalUrl(docsUrl).catch((error) => {
                  appToast.errorFromUnknown(error, "errors.openDocsFailed");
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
            size="sm"
            data-testid="marketplace-command-refresh"
            onClick={onRefresh}
          >
            <RefreshCw data-icon="inline-start" />
            {t("marketplace.detailRefreshAction")}
          </Button>
          {guidance?.command && terminalRoot && (
            <Button
              type="button"
              variant="default"
              size="sm"
              data-testid="marketplace-command-run-terminal"
              onClick={() => {
                if (guidance.command) {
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

  useEffect(() => {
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
    };
  }, [action, entry, onLoadGuidance, open, t]);

  if (!entry) return null;

  const handleRunInTerminal = (command: string) => {
    if (!terminalRoot) return;
    useWorkbenchSyncStore.getState().requestRunInTerminal({
      root: terminalRoot,
      title: entry.name,
      command,
    });
    setLaunchedInTerminal(true);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <AppDialogContent className="max-w-lg">
        <AppDialogTitle className="sr-only">{entry.name}</AppDialogTitle>
        <MarketplaceCommandDialogBody
          entry={entry}
          action={action}
          loading={loading}
          guidance={guidance}
          error={error}
          terminalRoot={terminalRoot}
          launchedInTerminal={launchedInTerminal}
          onRunInTerminal={(command) => void handleRunInTerminal(command)}
          onOpenExternalUrl={onOpenExternalUrl}
          onRefresh={() => {
            onRefreshAgent(entry.id);
            onClose();
          }}
          onClose={onClose}
        />
      </AppDialogContent>
    </Dialog>
  );
}
