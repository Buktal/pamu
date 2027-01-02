/**
 * Flat optional HTTP access rows rendered inside Local MCP Service Card 1 when HTTP is enabled:
 * inline error alert (strictly on port conflict or startup error), listen scope, numeric port,
 * loopback/LAN endpoint URL row with host guidance, and masked Bearer token copy & confirmed rotate row.
 */
import type {
  LocalMcpHttpBindMode,
  LocalMcpSettingsPatch,
  LocalMcpStateSnapshot,
} from "@pamu/contracts";
import { cn } from "cn";
import type { TFunction } from "i18next";
import { AlertCircle, Check, Copy, RefreshCw } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  ConfirmDialog,
  ConfirmDialogBody,
  type ConfirmDialogBodyProps,
} from "@/components/ConfirmDialog";
import { AppSelect, FormField, FormFieldError } from "@/components/FormField";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import {
  matchesSettingsRowSearch,
  SettingsRow,
} from "@/components/SettingsLayout";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { Input } from "@/components/ui/input";
import { useCopyFeedback } from "@/lib/clipboard";
import { shouldSuppressImeKeyEvent } from "@/lib/ime";
import { formatLocalMcpLanEndpointTemplate } from "./useLocalMcpSettings";

export interface LocalMcpHttpRowsProps {
  state: LocalMcpStateSnapshot;
  stateLoading: boolean;
  settingsSearch: string;
  busy: boolean;
  portDraft: string;
  portError: string | null;
  portDirty: boolean;
  onPortDraftChange: (value: string) => void;
  onCommitPort: () => Promise<void>;
  onPatchSettings: (patch: LocalMcpSettingsPatch) => Promise<void>;
  onRebindFreePort: () => Promise<void>;
  onCopyHttpToken: () => Promise<boolean>;
  onRegenerateHttpToken: () => Promise<void>;
}

// Renders an inline actionable HTTP error alert strictly when the listener failed or port collided.
function LocalMcpHttpErrorBanner({
  state,
  busy,
  onRebindFreePort,
}: Pick<LocalMcpHttpRowsProps, "state" | "busy" | "onRebindFreePort">) {
  const { t } = useTranslation();
  if (state.httpPortInUse === null && state.httpError === null) return null;
  return (
    <div className="px-4 py-3">
      <StatusAlert
        tone="destructive"
        density="compact"
        data-testid="local-mcp-http-error-alert"
        icon={<AlertCircle />}
        title={
          state.httpPortInUse !== null
            ? t("localMcp.httpPortInUseTitle", { port: state.httpPortInUse })
            : t("localMcp.httpErrorTitle")
        }
        description={
          state.httpPortInUse !== null
            ? t("localMcp.httpPortInUseDescription")
            : state.httpError
        }
        action={
          state.httpPortInUse !== null ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="local-mcp-rebind-port-button"
              disabled={busy}
              onClick={() => void onRebindFreePort()}
            >
              {t("localMcp.httpRebindFreePortAction")}
            </Button>
          ) : undefined
        }
      />
    </div>
  );
}

// Builds shared destructive confirmation props for rotating the live HTTP Bearer token.
function buildRegenerateTokenConfirmProps(
  {
    busy,
    onCancel,
    onConfirm,
  }: {
    busy: boolean;
    onCancel: () => void;
    onConfirm: () => Promise<void>;
  },
  t: TFunction,
): ConfirmDialogBodyProps {
  return {
    busy,
    tone: "destructive",
    icon: <RefreshCw />,
    title: t("localMcp.regenerateTokenConfirmTitle"),
    description: t("localMcp.regenerateTokenConfirmDescription"),
    footer: (
      <>
        <Button
          type="button"
          size="default"
          variant="outline"
          disabled={busy}
          data-testid="local-mcp-regenerate-token-cancel"
          onClick={onCancel}
        >
          {t("localMcp.cancelAction")}
        </Button>
        <Button
          type="button"
          size="default"
          variant="destructive"
          disabled={busy}
          data-testid="local-mcp-regenerate-token-confirm"
          onClick={() => void onConfirm()}
        >
          {busy && <AppSpinner data-icon="inline-start" />}
          <span>{t("localMcp.regenerateTokenConfirmAction")}</span>
        </Button>
      </>
    ),
  };
}

// Renders the standalone destructive confirmation body for token rotation copy verification.
export function RegenerateTokenConfirmDialogBody({
  busy,
  onCancel,
  onConfirm,
}: {
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}) {
  const { t } = useTranslation();
  return (
    <ConfirmDialogBody
      {...buildRegenerateTokenConfirmProps({ busy, onCancel, onConfirm }, t)}
    />
  );
}

// Renders the destructive confirmation dialog before rotating the live HTTP Bearer token.
function RegenerateTokenConfirmDialog({
  open,
  busy,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}) {
  const { t } = useTranslation();

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !busy) onCancel();
      }}
      locked={busy}
      closeLabel={t("localMcp.cancelAction")}
      contentTestId="local-mcp-regenerate-token-dialog"
      {...buildRegenerateTokenConfirmProps({ busy, onCancel, onConfirm }, t)}
    />
  );
}

// Renders the endpoint URL (loopback or LAN template) and masked Bearer token copy/confirmed-rotate rows.
function LocalMcpHttpEndpointAndTokenRows({
  state,
  stateLoading,
  settingsSearch,
  busy,
  onCopyHttpToken,
  onRegenerateHttpToken,
}: Pick<
  LocalMcpHttpRowsProps,
  | "state"
  | "stateLoading"
  | "settingsSearch"
  | "busy"
  | "onCopyHttpToken"
  | "onRegenerateHttpToken"
>) {
  const { t } = useTranslation();
  const [urlCopied, copyUrl] = useCopyFeedback();
  const [tokenCopied, copyToken] = useCopyFeedback(1800, onCopyHttpToken);
  const [regenerateDialogOpen, setRegenerateDialogOpen] = useState(false);

  const isLanMode = state.settings.httpBindMode === "lan";
  const lanTemplate = isLanMode
    ? formatLocalMcpLanEndpointTemplate(state)
    : null;
  const copyableEndpoint = isLanMode ? lanTemplate : state.httpUrl;
  const copyUrlLabel = isLanMode
    ? t("localMcp.copyUrlTemplateAction")
    : t("localMcp.copyUrlAction");
  const tokenDisplayText =
    state.httpAuthTokenMasked ??
    (stateLoading && state.hasHttpAuthToken
      ? t("localMcp.httpTokenLoading")
      : state.hasHttpAuthToken
        ? "••••••••"
        : t("localMcp.httpTokenNotGenerated"));

  return (
    <>
      <SettingsRow
        testId="local-mcp-http-url-row"
        label={t("localMcp.httpUrlLabel")}
        description={
          <div className="flex flex-col gap-0.5">
            <span
              data-testid="local-mcp-http-url-value"
              className="block truncate font-mono text-sm text-subtle-foreground select-text"
            >
              {copyableEndpoint ?? t("localMcp.httpUrlDescription")}
            </span>
            {isLanMode && (
              <span
                data-testid="local-mcp-http-url-lan-guidance"
                className="block text-sm text-subtle-foreground"
              >
                {t("localMcp.httpUrlLanGuidance")}
              </span>
            )}
          </div>
        }
        controlWidth="auto"
        highlighted={matchesSettingsRowSearch(settingsSearch, [
          t("localMcp.httpUrlLabel"),
          "url",
          "endpoint",
          "127.0.0.1",
          "lan",
          "wsl",
          "地址",
          "局域网",
        ])}
        control={
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="icon-lg"
                  data-testid="local-mcp-copy-url-button"
                  aria-label={copyUrlLabel}
                  disabled={!copyableEndpoint}
                  onClick={() => {
                    if (copyableEndpoint) void copyUrl(copyableEndpoint);
                  }}
                />
              }
            >
              {urlCopied ? <Check className="text-success" /> : <Copy />}
            </TooltipTrigger>
            <AppTooltipContent side="bottom">
              <span className="text-sm">
                {urlCopied ? t("localMcp.copiedAction") : copyUrlLabel}
              </span>
            </AppTooltipContent>
          </Tooltip>
        }
      />

      <SettingsRow
        testId="local-mcp-http-token-row"
        label={t("localMcp.httpTokenLabel")}
        description={
          <div className="flex flex-col gap-0.5">
            <span
              data-testid="local-mcp-http-token-masked"
              className={cn(
                "block truncate text-sm text-subtle-foreground",
                state.httpAuthTokenMasked && "font-mono",
              )}
            >
              {tokenDisplayText}
            </span>
            <span
              data-testid="local-mcp-http-token-description"
              className="block text-sm text-subtle-foreground"
            >
              {t("localMcp.httpTokenDescription")}
            </span>
          </div>
        }
        controlWidth="auto"
        highlighted={matchesSettingsRowSearch(settingsSearch, [
          t("localMcp.httpTokenLabel"),
          "token",
          "bearer",
          "令牌",
        ])}
        control={
          <>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-lg"
                    data-testid="local-mcp-copy-token-button"
                    aria-label={t("localMcp.copyTokenAction")}
                    disabled={busy || !state.hasHttpAuthToken}
                    onClick={() => void copyToken()}
                  />
                }
              >
                {tokenCopied ? <Check className="text-success" /> : <Copy />}
              </TooltipTrigger>
              <AppTooltipContent side="bottom">
                <span className="text-sm">
                  {tokenCopied
                    ? t("localMcp.copiedAction")
                    : t("localMcp.copyTokenAction")}
                </span>
              </AppTooltipContent>
            </Tooltip>
            <Button
              type="button"
              variant="outline"
              size="lg"
              data-testid="local-mcp-regenerate-token-button"
              disabled={busy}
              onClick={() => setRegenerateDialogOpen(true)}
            >
              <RefreshCw data-icon="inline-start" />
              {t("localMcp.regenerateTokenAction")}
            </Button>
          </>
        }
      />

      <RegenerateTokenConfirmDialog
        open={regenerateDialogOpen}
        busy={busy}
        onCancel={() => setRegenerateDialogOpen(false)}
        onConfirm={async () => {
          await onRegenerateHttpToken();
          setRegenerateDialogOpen(false);
        }}
      />
    </>
  );
}

// Renders flat HTTP listener configuration rows and conditional inline error alerts.
export function LocalMcpHttpRows(props: LocalMcpHttpRowsProps) {
  const { t } = useTranslation();
  const {
    state,
    stateLoading,
    settingsSearch,
    busy,
    portDraft,
    portError,
    portDirty,
    onPortDraftChange,
    onCommitPort,
    onPatchSettings,
    onRebindFreePort,
    onCopyHttpToken,
    onRegenerateHttpToken,
  } = props;

  const bindOptions: { value: LocalMcpHttpBindMode; label: string }[] = [
    { value: "loopback", label: t("localMcp.httpBindLoopback") },
    { value: "lan", label: t("localMcp.httpBindLan") },
  ];

  return (
    <>
      <LocalMcpHttpErrorBanner
        state={state}
        busy={busy}
        onRebindFreePort={onRebindFreePort}
      />

      <SettingsRow
        testId="local-mcp-bind-mode-row"
        label={t("localMcp.httpBindModeLabel")}
        description={t("localMcp.httpBindModeDescription")}
        highlighted={matchesSettingsRowSearch(settingsSearch, [
          t("localMcp.httpBindModeLabel"),
          "bind",
          "loopback",
          "lan",
          "监听",
        ])}
        control={
          <AppSelect
            value={state.settings.httpBindMode}
            disabled={busy}
            onValueChange={(next) =>
              void onPatchSettings({ httpBindMode: next })
            }
            options={bindOptions}
            ariaLabel={t("localMcp.httpBindModeLabel")}
            testId="local-mcp-bind-mode-select"
          />
        }
      />

      <SettingsRow
        testId="local-mcp-port-row"
        label={t("localMcp.httpPortLabel")}
        description={t("localMcp.httpPortDescription")}
        controlWidth="auto"
        highlighted={matchesSettingsRowSearch(settingsSearch, [
          t("localMcp.httpPortLabel"),
          "port",
          "端口",
        ])}
        control={
          <FormField className="items-end gap-1">
            <div className="flex items-center justify-end gap-2">
              <Input
                type="text"
                inputMode="numeric"
                value={portDraft}
                disabled={busy}
                aria-label={t("localMcp.httpPortLabel")}
                aria-invalid={portError !== null || undefined}
                data-testid="local-mcp-port-input"
                onChange={(event) =>
                  onPortDraftChange(event.currentTarget.value)
                }
                onKeyDown={(event) => {
                  if (shouldSuppressImeKeyEvent(event)) return;
                  if (event.key === "Enter" && portDirty) {
                    void onCommitPort();
                  }
                }}
                className="h-8 w-28 text-right font-mono tabular-nums"
              />
              {portDirty && (
                <Button
                  type="button"
                  variant="outline"
                  size="lg"
                  data-testid="local-mcp-port-apply-button"
                  disabled={busy}
                  onClick={() => void onCommitPort()}
                >
                  {t("localMcp.httpPortApplyAction")}
                </Button>
              )}
            </div>
            {portError && (
              <FormFieldError
                data-testid="local-mcp-port-error"
                className="text-right text-xs"
              >
                {portError}
              </FormFieldError>
            )}
          </FormField>
        }
      />

      <LocalMcpHttpEndpointAndTokenRows
        state={state}
        stateLoading={stateLoading}
        settingsSearch={settingsSearch}
        busy={busy}
        onCopyHttpToken={onCopyHttpToken}
        onRegenerateHttpToken={onRegenerateHttpToken}
      />
    </>
  );
}
