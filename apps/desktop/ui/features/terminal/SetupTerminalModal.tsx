/**
 * Reusable embedded setup terminal modal wrapping `TerminalViewport` (with clickable links via
 * `WebLinksAddon`), displaying the official host-resolved command, exposing Stop / Retry / Close
 * controls, and automatically rechecking provider readiness when the setup command exits.
 */
import type {
  HostPlatform,
  SetupTerminalAction,
  TerminalSessionInfo,
} from "@pamu/contracts";
import type { TFunction } from "i18next";
import { AlertCircle, RotateCcw, Square, Terminal } from "lucide-react";
import { useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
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
import { StatusBadge, type StatusBadgeTone } from "@/components/StatusBadge";
import { Dialog } from "@/components/ui/dialog";
import type { TranslationKey } from "@/i18n";
import {
  type SetupTerminalRequest,
  useSettingsStore,
  useSetupTerminalStore,
} from "@/state";
import { TerminalViewport } from "./TerminalViewport";
import type { TerminalConnectionState } from "./terminalViewportController";
import {
  type SetupTerminalSessionSnapshot,
  useSetupTerminalSession,
} from "./useSetupTerminalSession";

export interface SetupTerminalModalProps {
  request: SetupTerminalRequest | null;
  platform: HostPlatform;
  onClose: () => void;
}

const ACTION_TITLE_KEYS: Record<SetupTerminalAction, TranslationKey> = {
  install: "terminal.setupModalTitleInstall",
  upgrade: "terminal.setupModalTitleUpgrade",
  login: "terminal.setupModalTitleLogin",
};

function resolveStatusMeta(
  session: TerminalSessionInfo | null,
  spawning: boolean,
  spawnError: string | null,
  t: TFunction,
): { label: string; tone: StatusBadgeTone } {
  if (spawning) {
    return { label: t("terminal.statusStarting"), tone: "neutral" };
  }
  if (spawnError) {
    return { label: t("terminal.statusError"), tone: "destructive" };
  }
  if (!session) {
    return { label: t("terminal.statusStarting"), tone: "neutral" };
  }
  if (session.status === "starting") {
    return { label: t("terminal.statusStarting"), tone: "neutral" };
  }
  if (session.status === "running") {
    return { label: t("terminal.statusRunning"), tone: "info" };
  }
  if (session.status === "exited") {
    if (session.exitCode !== null) {
      return {
        label: t("terminal.statusExitedCode", { code: session.exitCode }),
        tone: session.exitCode === 0 ? "neutral" : "destructive",
      };
    }
    if (session.exitSignal) {
      return {
        label: t("terminal.statusExitedSignal", { signal: session.exitSignal }),
        tone: "destructive",
      };
    }
    return { label: t("terminal.statusExited"), tone: "neutral" };
  }
  return { label: t("terminal.statusError"), tone: "destructive" };
}

// Moves keyboard focus from the setup terminal viewport to the first enabled modal control.
export function focusSetupTerminalControl(
  dialogEl: HTMLElement | null,
): boolean {
  if (!dialogEl) return false;
  const selectors = [
    '[data-testid="setup-terminal-stop"]:not(:disabled)',
    '[data-testid="setup-terminal-retry"]:not(:disabled)',
    '[data-testid="setup-terminal-close"]:not(:disabled)',
    '[data-slot="dialog-close"]:not(:disabled)',
  ];
  for (const selector of selectors) {
    const target = dialogEl.querySelector<HTMLElement>(selector);
    if (target) {
      target.focus();
      return true;
    }
  }
  return false;
}

export interface SetupTerminalModalPanelProps {
  request: SetupTerminalRequest;
  platform: HostPlatform;
  snapshot: SetupTerminalSessionSnapshot;
  onSessionChange: (updated: TerminalSessionInfo) => void;
  onConnectionStateChange: (state: TerminalConnectionState) => void;
  onClosed: (terminalId: string) => void;
  onStop: () => Promise<void> | void;
  onRetry: () => void;
  onClose: () => void;
  onEscapeFocus?: () => void;
}

// Renders the setup terminal dialog header, terminal surface, inline error/recheck feedback, and footer controls.
export function SetupTerminalModalPanel({
  request,
  platform,
  snapshot,
  onSessionChange,
  onConnectionStateChange,
  onClosed,
  onStop,
  onRetry,
  onClose,
  onEscapeFocus,
}: SetupTerminalModalPanelProps) {
  const { t } = useTranslation();
  const { session, spawning, spawnError, actionError, stopping, rechecking } =
    snapshot;

  const isRunning =
    session !== null &&
    (session.status === "running" || session.status === "starting");
  const canRetry = !spawning && !isRunning;
  const statusMeta = resolveStatusMeta(session, spawning, spawnError, t);

  return (
    <>
      <AppDialogHeader flush>
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <Terminal
              className="h-4 w-4 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
            <AppDialogTitle className="truncate">
              {t(ACTION_TITLE_KEYS[request.action], {
                provider: request.providerName,
              })}
            </AppDialogTitle>
          </div>
          <StatusBadge
            tone={statusMeta.tone}
            data-testid="setup-terminal-status"
            role="status"
            aria-live="polite"
            aria-atomic="true"
            className="shrink-0"
          >
            {statusMeta.label}
          </StatusBadge>
        </div>
        <AppDialogDescription>
          {t("terminal.setupModalDescription")}
        </AppDialogDescription>
      </AppDialogHeader>

      <AppDialogBody className="flex flex-col gap-3 px-5 py-4 [scrollbar-gutter:auto]">
        <div className="flex items-center gap-2 rounded-lg bg-surface-recessed px-3 py-2 text-xs">
          <span className="shrink-0 text-muted-foreground">
            {t("terminal.setupModalCommandLabel")}
          </span>
          <code
            data-testid="setup-terminal-command"
            className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-foreground"
          >
            {request.command}
          </code>
        </div>

        <div className="relative flex h-[min(22rem,48dvh)] min-h-48 w-full flex-col overflow-hidden rounded-lg bg-terminal-background">
          {session ? (
            <TerminalViewport
              key={session.terminalId}
              terminalId={session.terminalId}
              session={session}
              platform={platform}
              autoFocus
              allowEscapeFocusInModal
              onEscapeFocus={onEscapeFocus}
              showClear={false}
              showQuoteSelection={false}
              onSessionChange={onSessionChange}
              onConnectionStateChange={onConnectionStateChange}
              onClosed={onClosed}
              onStop={() => void onStop()}
              onRestart={onRetry}
            />
          ) : spawning ? (
            <div
              data-testid="setup-terminal-loading"
              className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground"
            >
              <AppSpinner className="size-4" />
              <span>{t("terminal.creatingSession")}</span>
            </div>
          ) : (
            <div
              data-testid="setup-terminal-error"
              role="alert"
              className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center"
            >
              <p className="text-sm font-medium text-destructive-surface-foreground">
                {t("terminal.startFailedTitle")}
              </p>
              {spawnError && (
                <p className="max-w-lg text-xs text-muted-foreground">
                  {spawnError}
                </p>
              )}
            </div>
          )}
        </div>

        {actionError && (
          <StatusAlert
            data-testid="setup-terminal-action-error"
            tone="destructive"
            density="compact"
            icon={<AlertCircle />}
            description={t("terminal.setupModalActionError", {
              message: actionError,
            })}
          />
        )}

        {rechecking && (
          <p
            data-testid="setup-terminal-rechecking"
            aria-live="polite"
            className="text-xs text-muted-foreground"
          >
            {t("terminal.setupModalRecheckingNotice")}
          </p>
        )}
      </AppDialogBody>

      <AppDialogFooter flush={false} className="justify-between gap-2">
        <div className="flex w-full items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {isRunning && (
              <Button
                type="button"
                variant="destructive-outline"
                size="sm"
                data-testid="setup-terminal-stop"
                disabled={stopping}
                onClick={() => void onStop()}
              >
                {stopping ? (
                  <AppSpinner data-icon="inline-start" className="size-3.5" />
                ) : (
                  <Square className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>
                  {stopping
                    ? t("terminal.setupModalStopping")
                    : t("terminal.stop")}
                </span>
              </Button>
            )}
            {canRetry && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="setup-terminal-retry"
                onClick={onRetry}
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t("terminal.setupModalRetry")}</span>
              </Button>
            )}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="setup-terminal-close"
            onClick={onClose}
          >
            {t("terminal.close")}
          </Button>
        </div>
      </AppDialogFooter>
    </>
  );
}

// Renders the embedded setup terminal dialog for a provider install, upgrade, or login action.
export function SetupTerminalModal({
  request,
  platform,
  onClose,
}: SetupTerminalModalProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const {
    session,
    spawning,
    spawnError,
    actionError,
    stopping,
    connectionState,
    rechecking,
    handleSessionChange,
    handleConnectionStateChange,
    handleClosed,
    handleStop,
    handleRetry,
  } = useSetupTerminalSession(request);

  const handleEscapeTerminalFocus = useCallback(() => {
    focusSetupTerminalControl(dialogRef.current);
  }, []);

  if (!request) return null;

  return (
    <Dialog
      open={request !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <AppDialogContent
        ref={dialogRef}
        data-testid="setup-terminal-modal"
        className="flex max-h-[85dvh] w-[min(92vw,48rem)] max-w-none flex-col gap-0 overflow-hidden p-0"
      >
        <SetupTerminalModalPanel
          request={request}
          platform={platform}
          snapshot={{
            session,
            spawning,
            spawnError,
            actionError,
            stopping,
            connectionState,
            rechecking,
          }}
          onSessionChange={handleSessionChange}
          onConnectionStateChange={handleConnectionStateChange}
          onClosed={handleClosed}
          onStop={handleStop}
          onRetry={handleRetry}
          onClose={onClose}
          onEscapeFocus={handleEscapeTerminalFocus}
        />
      </AppDialogContent>
    </Dialog>
  );
}

// Connected host mounting `SetupTerminalModal` whenever `useSetupTerminalStore` holds a request.
export function SetupTerminalModalHost() {
  const request = useSetupTerminalStore((state) => state.request);
  const closeSetupTerminal = useSetupTerminalStore(
    (state) => state.closeSetupTerminal,
  );
  const platform = useSettingsStore((state) => state.hostInfo.platform);

  return (
    <SetupTerminalModal
      request={request}
      platform={platform}
      onClose={closeSetupTerminal}
    />
  );
}
