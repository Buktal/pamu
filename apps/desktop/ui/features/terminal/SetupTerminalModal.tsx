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
import { Loader2, RotateCcw, Square, Terminal } from "lucide-react";
import { useRef } from "react";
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
import { Dialog } from "@/components/ui/dialog";
import type { TranslationKey } from "@/i18n";
import {
  type SetupTerminalRequest,
  useSettingsStore,
  useSetupTerminalStore,
} from "@/state";
import { TerminalViewport } from "./TerminalViewport";
import type { TerminalConnectionState } from "./terminalViewportController";
import { useSetupTerminalSession } from "./useSetupTerminalSession";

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

function resolveStatusLabel(
  session: TerminalSessionInfo | null,
  spawning: boolean,
  spawnError: string | null,
  t: TFunction,
): string {
  if (spawning) return t("terminal.statusStarting");
  if (spawnError) return t("terminal.statusError");
  if (!session) return t("terminal.statusStarting");
  if (session.status === "running" || session.status === "starting") {
    return t("terminal.statusRunning");
  }
  if (session.status === "exited") {
    if (session.exitCode !== null) {
      return t("terminal.statusExitedCode", { code: session.exitCode });
    }
    if (session.exitSignal) {
      return t("terminal.statusExitedSignal", { signal: session.exitSignal });
    }
    return t("terminal.statusExited");
  }
  return t("terminal.statusError");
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

export interface SetupTerminalModalContentProps {
  request: SetupTerminalRequest;
  platform: HostPlatform;
  session: TerminalSessionInfo | null;
  spawning: boolean;
  spawnError: string | null;
  stopping: boolean;
  rechecking: boolean;
  onSessionChange: (session: TerminalSessionInfo) => void;
  onConnectionStateChange: (
    state: TerminalConnectionState,
    detail?: { droppedBytes?: number; errorMessage?: string },
  ) => void;
  onClosed: (terminalId: string) => void;
  onStop: () => void;
  onRetry: () => void;
  onClose: () => void;
  onEscapeFocus: () => void;
}

// Renders the header, command bar, terminal/loading/error body, and footer controls inside SetupTerminalModal.
export function SetupTerminalModalContent({
  request,
  platform,
  session,
  spawning,
  spawnError,
  stopping,
  rechecking,
  onSessionChange,
  onConnectionStateChange,
  onClosed,
  onStop,
  onRetry,
  onClose,
  onEscapeFocus,
}: SetupTerminalModalContentProps) {
  const { t } = useTranslation();
  const isRunning =
    session !== null &&
    (session.status === "running" || session.status === "starting");
  const canRetry = !spawning && !isRunning;
  const statusLabel = resolveStatusLabel(session, spawning, spawnError, t);

  return (
    <>
      <AppDialogHeader>
        <div className="flex items-center justify-between gap-3 pr-8">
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
          <span
            data-testid="setup-terminal-status"
            role="status"
            aria-live="polite"
            aria-atomic="true"
            className="shrink-0 rounded-full border border-border bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground"
          >
            {statusLabel}
          </span>
        </div>
        <AppDialogDescription>
          {t("terminal.setupModalDescription")}
        </AppDialogDescription>
      </AppDialogHeader>

      <AppDialogBody className="flex flex-col gap-3">
        <div className="flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-xs">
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

        <div className="relative flex h-[22rem] min-h-[18rem] w-full flex-col overflow-hidden rounded-lg border border-border bg-terminal-background p-2">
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
              onStop={onStop}
              onRestart={onRetry}
            />
          ) : spawning ? (
            <div
              data-testid="setup-terminal-loading"
              className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground"
            >
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              <span>{t("terminal.creatingSession")}</span>
            </div>
          ) : (
            <div
              data-testid="setup-terminal-error"
              role="alert"
              className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center"
            >
              <p className="text-sm font-medium text-destructive">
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

      <AppDialogFooter className="justify-between gap-2">
        <div className="flex items-center gap-2">
          {isRunning && (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid="setup-terminal-stop"
              disabled={stopping}
              onClick={onStop}
            >
              <Square className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("terminal.stop")}</span>
            </Button>
          )}
          {canRetry && (
            <Button
              type="button"
              variant="secondary"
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
          variant="ghost"
          size="sm"
          data-testid="setup-terminal-close"
          onClick={onClose}
        >
          {t("terminal.close")}
        </Button>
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
    stopping,
    rechecking,
    handleSessionChange,
    handleConnectionStateChange,
    handleClosed,
    handleStop,
    handleRetry,
  } = useSetupTerminalSession(request);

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
        className="w-[min(92vw,48rem)] max-w-none"
      >
        <SetupTerminalModalContent
          request={request}
          platform={platform}
          session={session}
          spawning={spawning}
          spawnError={spawnError}
          stopping={stopping}
          rechecking={rechecking}
          onSessionChange={handleSessionChange}
          onConnectionStateChange={handleConnectionStateChange}
          onClosed={handleClosed}
          onStop={() => void handleStop()}
          onRetry={handleRetry}
          onClose={onClose}
          onEscapeFocus={() => {
            focusSetupTerminalControl(dialogRef.current);
          }}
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
