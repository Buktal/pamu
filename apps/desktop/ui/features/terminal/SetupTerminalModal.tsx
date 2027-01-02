/**
 * Reusable embedded setup terminal modal wrapping `TerminalViewport` (with clickable links via
 * `WebLinksAddon`), displaying the official host-resolved command, exposing Stop / Retry / Close
 * controls, and automatically rechecking provider readiness when the setup command exits.
 */
import {
  type HostPlatform,
  type SetupTerminalAction,
  TERMINAL_MIN_COLS,
  TERMINAL_MIN_ROWS,
  type TerminalSessionInfo,
} from "@pamu/contracts";
import { clamp } from "es-toolkit";
import type { TFunction } from "i18next";
import { AlertCircle, RotateCcw, Square, Terminal } from "lucide-react";
import { type RefObject, useCallback, useRef } from "react";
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
import {
  readTerminalTypography,
  type TerminalTypographyMetrics,
} from "./terminalTheme";
import type {
  TerminalConnectionState,
  TerminalDimensions,
} from "./terminalViewportController";
import {
  type SetupTerminalSessionSnapshot,
  useSetupTerminalSession,
} from "./useSetupTerminalSession";

const XTERM_HORIZONTAL_PADDING_PX = 20;
const XTERM_VERTICAL_PADDING_PX = 12;
const TERMINAL_MAX_COLS = 1_000;
const TERMINAL_MAX_ROWS = 500;

// Blocks accidental backdrop and Escape dismissal while a setup command PTY is actively running.
export function shouldAllowSetupTerminalDialogClose(
  isRunning: boolean,
  reason?: string,
): boolean {
  if (!isRunning) return true;
  return (
    reason !== "outside-press" &&
    reason !== "escape-key" &&
    reason !== "close-watcher"
  );
}

// Estimates monospace character width in pixels using 2D canvas metrics when available.
function measureMonospaceCellWidth(
  typography: TerminalTypographyMetrics,
): number {
  const fallback = Math.max(6, typography.fontSize * 0.6);
  if (typeof document === "undefined") return fallback;
  try {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) return fallback;
    ctx.font = `${typography.fontSize}px ${typography.fontFamily}`;
    const width = ctx.measureText("W").width;
    return Number.isFinite(width) && width > 2 ? width : fallback;
  } catch {
    return fallback;
  }
}

// Computes valid initial `{ cols, rows }` from a laid-out setup terminal container before spawning PTY.
export function measureSetupTerminalDimensions(
  container: { clientWidth: number; clientHeight: number } | null,
  typography: TerminalTypographyMetrics = readTerminalTypography(),
): TerminalDimensions | null {
  if (!container || container.clientWidth <= 0 || container.clientHeight <= 0) {
    return null;
  }
  const usableWidth = Math.max(
    0,
    container.clientWidth - XTERM_HORIZONTAL_PADDING_PX,
  );
  const usableHeight = Math.max(
    0,
    container.clientHeight - XTERM_VERTICAL_PADDING_PX,
  );
  if (usableWidth <= 0 || usableHeight <= 0) return null;
  const cellWidth = measureMonospaceCellWidth(typography);
  const cellHeight = Math.max(
    10,
    Math.ceil(typography.fontSize * typography.lineHeight),
  );
  const cols = clamp(
    Math.floor(usableWidth / cellWidth),
    TERMINAL_MIN_COLS,
    TERMINAL_MAX_COLS,
  );
  const rows = clamp(
    Math.floor(usableHeight / cellHeight),
    TERMINAL_MIN_ROWS,
    TERMINAL_MAX_ROWS,
  );
  return { cols, rows };
}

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
  viewportContainerRef?: RefObject<HTMLDivElement | null>;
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
  viewportContainerRef,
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

        <div
          ref={viewportContainerRef}
          className="relative flex h-[min(22rem,48dvh)] min-h-48 w-full flex-col overflow-hidden rounded-lg bg-terminal-background"
        >
          {session ? (
            <TerminalViewport
              key={session.terminalId}
              terminalId={session.terminalId}
              session={session}
              platform={platform}
              keepAlive={false}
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
  const viewportContainerRef = useRef<HTMLDivElement | null>(null);
  const measureViewport = useCallback(
    () => measureSetupTerminalDimensions(viewportContainerRef.current),
    [],
  );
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
  } = useSetupTerminalSession(request, measureViewport);

  const handleEscapeTerminalFocus = useCallback(() => {
    focusSetupTerminalControl(dialogRef.current);
  }, []);

  if (!request) return null;

  const isRunning =
    spawning ||
    stopping ||
    (session !== null &&
      (session.status === "running" || session.status === "starting"));

  return (
    <Dialog
      open={request !== null}
      disablePointerDismissal={isRunning}
      onOpenChange={(open, eventDetails) => {
        if (!open) {
          if (
            !shouldAllowSetupTerminalDialogClose(
              isRunning,
              eventDetails?.reason,
            )
          ) {
            eventDetails?.cancel();
            return;
          }
          onClose();
        }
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
          viewportContainerRef={viewportContainerRef}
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
