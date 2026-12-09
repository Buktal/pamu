/**
 * Built-in provider one-click install and in-place upgrade entry points bound to `desktopTransport`.
 * Runtime event guards are re-exported from `./eventGuards`, while domain predicates on
 * `InstallStage` live here so installer consumers keep a single import surface.
 */
import type { InstallStage } from "@pamu/contracts";
import { desktopTransport } from "./desktop";
import {
  isManualUpdateGuidance,
  isProviderInstallProgressEvent,
} from "./eventGuards";

export { isManualUpdateGuidance, isProviderInstallProgressEvent };

// Returns whether an InstallStage represents a completed, failed, or cancelled terminal task state.
export function isTerminalInstallStage(stage: InstallStage): boolean {
  return stage === "succeeded" || stage === "failed" || stage === "cancelled";
}

export const {
  inspectProviderInstallPlan,
  startProviderInstall,
  startProviderUpgrade,
  cancelProviderInstall,
  getProviderInstallStatus,
  subscribeProviderInstallProgress,
} = desktopTransport;
