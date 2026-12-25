/**
 * Presentational status banners and empty/creation states for the integrated terminal drawer:
 * inline notices (capacity caps, write-too-large, retryable create errors), resync banner,
 * empty-workspace / creating / start-failure views, and exited / error session footers.
 */

import type { TerminalSessionInfo } from "@pamu/contracts";
import {
  AlertCircle,
  FolderOpen,
  Plus,
  RotateCw,
  SquareTerminal,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import {
  formatExitedBannerText,
  formatTerminalNoticeText,
} from "./terminalStatusStyle";
import type { TerminalInlineNotice } from "./terminalStore";

// Renders the header inline notice bar (capacity caps, write-size limit, or retryable create failure).
export function TerminalInlineNoticeBanner({
  notice,
  onRetryCreate,
  onDismiss,
}: {
  notice: TerminalInlineNotice;
  onRetryCreate?: () => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  const isErrorTone =
    notice.kind === "error" || notice.kind === "writeTooLarge";

  return (
    <StatusAlert
      data-testid="terminal-inline-notice"
      tone={isErrorTone ? "destructive" : "warning"}
      icon={<AlertCircle />}
      description={
        <span className="truncate">{formatTerminalNoticeText(notice, t)}</span>
      }
      action={
        <>
          {notice.retryable && onRetryCreate && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="terminal-notice-retry"
              onClick={onRetryCreate}
            >
              <RotateCw />
              <span>{t("terminal.retryStart")}</span>
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t("terminal.dismissNotice")}
            onClick={onDismiss}
            className="shrink-0"
          >
            <X />
          </Button>
        </>
      }
      className="shrink-0 items-center rounded-none border-0 border-b border-border-subtle px-3 py-1.5"
    />
  );
}

// Renders the high-throughput backpressure resync banner while re-attaching from snapshot.
export function TerminalReconnectingBanner() {
  const { t } = useTranslation();
  return (
    <StatusAlert
      data-testid="terminal-reconnecting-banner"
      tone="info"
      icon={<AppSpinner />}
      description={t("terminal.reconnectingBanner")}
      className="shrink-0 items-center rounded-none border-0 border-b border-border-subtle px-3 py-1.5"
    />
  );
}

// Renders empty-workspace, initial-creating, start-failure retry, or blank-workspace launch states.
export function TerminalEmptyBody({
  hasWorkspace,
  creating,
  creationError,
  onCreateTab,
}: {
  hasWorkspace: boolean;
  creating: boolean;
  creationError: string | null;
  onCreateTab: () => void;
}) {
  const { t } = useTranslation();

  if (!hasWorkspace) {
    return (
      <EmptyState
        compact
        data-testid="terminal-empty-workspace"
        icon={<FolderOpen className="size-4" />}
        title={t("terminal.noWorkspaceTitle")}
        description={t("terminal.noWorkspaceDescription")}
        className="min-h-0 flex-1"
      />
    );
  }

  if (creating) {
    return (
      <div
        data-testid="terminal-creating-state"
        className="flex min-h-0 flex-1 items-center justify-center gap-2 text-sm text-muted-foreground"
      >
        <AppSpinner className="size-4" />
        <span>{t("terminal.creatingSession")}</span>
      </div>
    );
  }

  if (creationError) {
    return (
      <EmptyState
        compact
        data-testid="terminal-creation-error"
        icon={
          <AlertCircle className="size-4 text-destructive-surface-foreground" />
        }
        title={t("terminal.startFailedTitle")}
        description={creationError}
        action={
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="terminal-retry-start"
            onClick={onCreateTab}
          >
            <RotateCw />
            <span>{t("terminal.retryStart")}</span>
          </Button>
        }
        className="min-h-0 flex-1"
      />
    );
  }

  return (
    <EmptyState
      compact
      data-testid="terminal-workspace-no-tabs"
      icon={<SquareTerminal className="size-4" />}
      title={t("terminal.drawerLabel")}
      description={t("terminal.blankWorkspaceHint")}
      action={
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="terminal-launch-first"
          onClick={onCreateTab}
        >
          <Plus />
          <span>{t("terminal.newTab")}</span>
        </Button>
      }
      className="min-h-0 flex-1"
    />
  );
}

// Renders exited-session and session-error footer banners below the active terminal viewport.
export function TerminalSessionFooter({
  session,
  sessionError,
  onRestart,
  onClear,
  onClose,
}: {
  session: TerminalSessionInfo;
  sessionError: string | null;
  onRestart: () => void;
  onClear: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      {session.status === "exited" && (
        <StatusAlert
          data-testid="terminal-exited-banner"
          tone="neutral"
          description={
            <span className="truncate text-muted-foreground">
              {formatExitedBannerText(session, t)}
            </span>
          }
          action={
            <>
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="terminal-exited-restart"
                onClick={onRestart}
              >
                <RotateCw />
                <span>{t("terminal.restart")}</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid="terminal-exited-clear"
                onClick={onClear}
              >
                {t("terminal.clear")}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid="terminal-exited-close"
                onClick={onClose}
              >
                {t("terminal.close")}
              </Button>
            </>
          }
          className="shrink-0 items-center rounded-none border-0 border-t border-border-subtle bg-panel px-3 py-1.5"
        />
      )}

      {sessionError && (
        <StatusAlert
          data-testid="terminal-session-error-banner"
          tone="destructive"
          icon={<AlertCircle />}
          description={<span className="truncate">{sessionError}</span>}
          action={
            <>
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="terminal-error-retry"
                onClick={onRestart}
              >
                <RotateCw />
                <span>{t("terminal.retryStart")}</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid="terminal-error-close"
                onClick={onClose}
              >
                {t("terminal.close")}
              </Button>
            </>
          }
          className="shrink-0 items-center rounded-none border-0 border-t border-border-subtle px-3 py-1.5"
        />
      )}
    </>
  );
}
