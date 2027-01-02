/**
 * Card 1 (Service & access) for Settings -> Agents -> Local MCP Service:
 * flat master enable switch, local stdio client selector (`AppSelect`) with read-only monospace
 * config preview, copy action, single filled primary safe-write CTA, and optional HTTP access rows.
 */
import type {
  LocalMcpClientConfigPreview,
  LocalMcpClientTarget,
} from "@pamu/contracts";
import { cn } from "cn";
import { AlertCircle, Check, Copy, Download } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppSelect } from "@/components/FormField";
import {
  matchesSettingsRowSearch,
  SettingsCard,
  SettingsRow,
} from "@/components/SettingsLayout";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { useCopyFeedback } from "@/lib/clipboard";
import { LocalMcpHttpRows } from "./LocalMcpHttpRows";
import {
  type LocalMcpSettingsController,
  ORDERED_LOCAL_MCP_CLIENTS,
} from "./useLocalMcpSettings";

export interface LocalMcpServiceCardProps {
  controller: LocalMcpSettingsController;
  settingsSearch: string;
}

// Renders client target path, setup status, and snippet preview with loading and error states.
function LocalMcpClientPreviewArea({
  clientPreview,
  previewLoading,
  previewError,
  retryPreview,
}: {
  clientPreview: LocalMcpClientConfigPreview | null;
  previewLoading: boolean;
  previewError: string | null;
  retryPreview: () => void;
}) {
  const { t } = useTranslation();

  if (previewError) {
    return (
      <StatusAlert
        tone="destructive"
        density="compact"
        data-testid="local-mcp-preview-error-alert"
        icon={<AlertCircle />}
        title={t("localMcp.previewErrorTitle")}
        description={previewError}
        action={
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="local-mcp-preview-retry-button"
            disabled={previewLoading}
            onClick={retryPreview}
          >
            {t("localMcp.retryAction")}
          </Button>
        }
      />
    );
  }

  if (previewLoading && !clientPreview) {
    return (
      <div
        data-testid="local-mcp-preview-loading"
        className="flex items-center gap-2 rounded-lg border border-border bg-surface-recessed px-3.5 py-3 text-sm text-subtle-foreground"
      >
        <AppSpinner className="size-3.5" />
        <span>{t("localMcp.previewLoading")}</span>
      </div>
    );
  }

  if (!clientPreview) return null;

  return (
    <>
      <div
        data-testid="local-mcp-client-target"
        className="flex flex-wrap items-center justify-between gap-2"
      >
        <span
          data-testid="local-mcp-config-path"
          title={clientPreview.configPath}
          className="min-w-0 truncate font-mono text-sm text-subtle-foreground select-text"
        >
          {t("localMcp.configPathHint", { path: clientPreview.configPath })}
        </span>
        <StatusBadge
          tone={clientPreview.alreadyConfigured ? "success" : "neutral"}
          data-testid="local-mcp-client-configured-status"
          className="shrink-0"
        >
          {clientPreview.alreadyConfigured
            ? t("localMcp.clientAlreadyConfigured")
            : t("localMcp.clientNotConfigured")}
        </StatusBadge>
      </div>
      <pre
        data-testid="local-mcp-client-snippet"
        className="overflow-x-auto rounded-lg border border-border bg-surface-recessed px-3.5 py-2.5 font-mono text-sm leading-relaxed text-foreground select-text"
      >
        <code>{clientPreview.snippet}</code>
      </pre>
    </>
  );
}

// Renders Card 1 (Service & access) with zero collapsibles and a single filled primary write CTA.
export function LocalMcpServiceCard({
  controller,
  settingsSearch,
}: LocalMcpServiceCardProps) {
  const { t } = useTranslation();
  const [snippetCopied, copySnippet] = useCopyFeedback();
  const {
    state,
    selectedClient,
    onSelectClient,
    clientPreview,
    previewLoading,
    previewError,
    retryPreview,
    writeError,
    dismissWriteError,
    busy,
    writingConfig,
    onPatchSettings,
    onWriteClientConfig,
  } = controller;

  const clientOptions: { value: LocalMcpClientTarget; label: string }[] =
    ORDERED_LOCAL_MCP_CLIENTS.map((client) => ({
      value: client,
      label: t(`localMcp.clients.${client}`),
    }));

  const snippetText = clientPreview?.snippet ?? "";
  const clientSetupHighlighted = matchesSettingsRowSearch(settingsSearch, [
    t("localMcp.clientSetupLabel"),
    "antigravity",
    "claude",
    "codex",
    "cursor",
    "client",
    "客户端",
  ]);

  return (
    <SettingsCard
      testId="local-mcp-service-card"
      title={t("localMcp.cardServiceTitle")}
    >
      <SettingsRow
        testId="local-mcp-enable-row"
        label={t("localMcp.enableLabel")}
        description={t("localMcp.enableDescription")}
        controlWidth="auto"
        highlighted={matchesSettingsRowSearch(settingsSearch, [
          t("localMcp.enableLabel"),
          "local mcp",
          "本地",
        ])}
        control={
          <ToggleSwitch
            checked={state.settings.enabled}
            disabled={busy}
            onCheckedChange={(checked) =>
              void onPatchSettings({ enabled: checked })
            }
            ariaLabel={t("localMcp.enableLabel")}
            testId="local-mcp-enable-toggle"
          />
        }
      />

      <div
        data-highlighted={clientSetupHighlighted ? "true" : undefined}
        className={cn(
          "flex flex-col gap-3 px-4 py-3 transition-colors",
          clientSetupHighlighted && "bg-selected",
        )}
      >
        <div className="grid grid-cols-1 items-center gap-4 sm:grid-cols-[minmax(0,1fr)_192px]">
          <div className="min-w-0">
            <div className="text-base font-medium text-foreground">
              {t("localMcp.clientSetupLabel")}
            </div>
            <div className="mt-1 text-sm leading-normal text-pretty text-subtle-foreground">
              {t("localMcp.clientSetupDescription")}
            </div>
          </div>
          <div className="flex w-full items-center justify-end">
            <AppSelect
              value={selectedClient}
              disabled={writingConfig}
              onValueChange={onSelectClient}
              options={clientOptions}
              ariaLabel={t("localMcp.clientSelectAria")}
              testId="local-mcp-client-select"
            />
          </div>
        </div>

        <LocalMcpClientPreviewArea
          clientPreview={clientPreview}
          previewLoading={previewLoading}
          previewError={previewError}
          retryPreview={retryPreview}
        />

        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            size="lg"
            data-testid="local-mcp-copy-config-button"
            disabled={previewLoading || !snippetText || previewError !== null}
            onClick={() => {
              if (snippetText) void copySnippet(snippetText);
            }}
          >
            {snippetCopied ? (
              <Check data-icon="inline-start" className="text-success" />
            ) : (
              <Copy data-icon="inline-start" />
            )}
            {snippetCopied
              ? t("localMcp.copiedAction")
              : t("localMcp.copyConfigAction")}
          </Button>
          <Button
            type="button"
            variant="default"
            size="lg"
            data-testid="local-mcp-write-config-button"
            disabled={
              writingConfig ||
              previewLoading ||
              !clientPreview ||
              previewError !== null
            }
            onClick={() => void onWriteClientConfig()}
          >
            <Download data-icon="inline-start" />
            {writingConfig
              ? t("localMcp.writingConfigAction")
              : t("localMcp.writeConfigAction")}
          </Button>
        </div>

        {writeError && (
          <StatusAlert
            tone="destructive"
            density="compact"
            data-testid="local-mcp-write-error-alert"
            icon={<AlertCircle />}
            title={t("localMcp.writeErrorTitle")}
            description={writeError}
            action={
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={dismissWriteError}
              >
                {t("common.close")}
              </Button>
            }
          />
        )}
      </div>

      <SettingsRow
        testId="local-mcp-http-enable-row"
        label={t("localMcp.httpEnableLabel")}
        description={t("localMcp.httpEnableDescription")}
        controlWidth="auto"
        highlighted={matchesSettingsRowSearch(settingsSearch, [
          t("localMcp.httpEnableLabel"),
          "http",
          "network",
        ])}
        control={
          <ToggleSwitch
            checked={state.settings.httpEnabled}
            disabled={busy || !state.settings.enabled}
            onCheckedChange={(checked) =>
              void onPatchSettings({ httpEnabled: checked })
            }
            ariaLabel={t("localMcp.httpEnableLabel")}
            testId="local-mcp-http-enable-toggle"
          />
        }
      />

      {state.settings.enabled && state.settings.httpEnabled && (
        <LocalMcpHttpRows
          state={state}
          stateLoading={controller.stateLoading}
          settingsSearch={settingsSearch}
          busy={busy}
          portDraft={controller.portDraft}
          portError={controller.portError}
          portDirty={controller.portDirty}
          onPortDraftChange={controller.onPortDraftChange}
          onCommitPort={controller.onCommitPort}
          onPatchSettings={controller.onPatchSettings}
          onRebindFreePort={controller.onRebindFreePort}
          onCopyHttpToken={controller.onCopyHttpToken}
          onRegenerateHttpToken={controller.onRegenerateHttpToken}
        />
      )}
    </SettingsCard>
  );
}
