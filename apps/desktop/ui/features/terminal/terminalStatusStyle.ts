/**
 * Shared semantic status-to-token styling and localized label formatters for terminal tabs,
 * status pills, inline notices, and exited session banners.
 */

import {
  MAX_ACTIVE_TERMINALS_GLOBAL,
  MAX_TERMINALS_PER_EXECUTION_ROOT,
  TERMINAL_MAX_WRITE_BYTES,
  type TerminalSessionInfo,
} from "@pamu/contracts";
import type { TFunction } from "i18next";
import type { TerminalInlineNotice } from "./terminalStore";
import type { TerminalConnectionState } from "./terminalViewportController";

export interface TerminalStatusTokens {
  dotClass: string;
  badgeClass: string;
}

// Maps one terminal session lifecycle state to semantic dot and badge token classes from App.css.
export function getTerminalStatusTokens(
  session: TerminalSessionInfo,
  isReconnecting: boolean,
): TerminalStatusTokens {
  if (isReconnecting) {
    return {
      dotClass: "bg-info",
      badgeClass: "bg-info-surface text-info-surface-foreground",
    };
  }
  if (session.status === "starting") {
    return {
      dotClass: "bg-info",
      badgeClass: "bg-surface text-muted-foreground",
    };
  }
  if (session.status === "running") {
    return {
      dotClass: "bg-success",
      badgeClass: "bg-success-surface text-success-surface-foreground",
    };
  }
  const hasFailureExit =
    session.status === "error" ||
    Boolean(session.exitSignal) ||
    (session.exitCode !== null && session.exitCode !== 0);
  if (hasFailureExit) {
    return {
      dotClass: "bg-destructive",
      badgeClass: "bg-destructive-surface text-destructive-surface-foreground",
    };
  }
  return {
    dotClass: "bg-muted-foreground",
    badgeClass: "bg-surface text-muted-foreground",
  };
}

// Formats the localized inline notice message for capacity limits, write-size limits, or action errors.
export function formatTerminalNoticeText(
  notice: TerminalInlineNotice,
  t: TFunction,
): string {
  if (notice.kind === "executionRootLimit") {
    return t("terminal.executionRootLimitNotice", {
      limit: MAX_TERMINALS_PER_EXECUTION_ROOT,
    });
  }
  if (notice.kind === "globalLimit") {
    return t("terminal.globalLimitNotice", {
      limit: MAX_ACTIVE_TERMINALS_GLOBAL,
    });
  }
  if (notice.kind === "writeTooLarge") {
    return t("terminal.writeTooLargeNotice", {
      limitKiB: Math.floor(TERMINAL_MAX_WRITE_BYTES / 1024),
    });
  }
  return t("terminal.actionFailedNotice", { message: notice.message });
}

// Formats the compact real-time session status label rendered in the terminal header strip.
export function formatSessionStatusLabel(
  session: TerminalSessionInfo,
  connectionState: TerminalConnectionState,
  t: TFunction,
): string {
  if (connectionState === "reconnecting") {
    return t("terminal.statusReconnecting");
  }
  if (session.status === "starting" || connectionState === "connecting") {
    return t("terminal.statusStarting");
  }
  if (session.status === "running") {
    return t("terminal.statusRunning");
  }
  if (session.status === "error") {
    return t("terminal.statusError");
  }
  if (session.exitCode !== null) {
    return t("terminal.statusExitedCode", { code: session.exitCode });
  }
  if (session.exitSignal) {
    return t("terminal.statusExitedSignal", { signal: session.exitSignal });
  }
  return t("terminal.statusExited");
}

// Formats the exited footer banner preserving exact exit code or termination signal.
export function formatExitedBannerText(
  session: TerminalSessionInfo,
  t: TFunction,
): string {
  if (session.exitCode !== null) {
    return t("terminal.exitedBannerCode", { code: session.exitCode });
  }
  if (session.exitSignal) {
    return t("terminal.exitedBannerSignal", { signal: session.exitSignal });
  }
  return t("terminal.exitedBannerGeneric");
}
