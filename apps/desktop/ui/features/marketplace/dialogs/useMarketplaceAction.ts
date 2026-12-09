/**
 * Coordinates the Agent Marketplace pre-execution preview, serial install/upgrade/uninstall
 * confirmation lifecycle, throttled streaming progress logs, cancellation, post-install re-probe,
 * and automatic default instance creation (respecting the 64-instance cap).
 */
import type {
  InstallAction,
  InstallationConflictSummary,
  InstallExecutionPreview,
  InstallTaskSummary,
  MarketplaceAgentEntry,
  ProviderInstallProgressEvent,
} from "@pamu/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  cancelProviderInstall,
  isTerminalInstallStage,
  subscribeProviderInstallProgress,
} from "@/agent/installer";
import {
  previewMarketplaceAction,
  startMarketplaceInstall,
  startMarketplaceUninstall,
  startMarketplaceUpgrade,
} from "@/agent/marketplace";
import i18n, { extractErrorMessage } from "@/i18n";
import type { AddAgentToPamuOutcome } from "../useMarketplaceCatalog";

const MAX_RENDERED_LOG_LINES = 200;

export type MarketplacePostInstallOutcome =
  | { kind: "auto_created"; agentName: string; instanceId: string }
  | { kind: "limit_reached"; agentName: string; maxInstances: number }
  | null;

export interface MarketplaceActionDialogState {
  open: boolean;
  entry: MarketplaceAgentEntry | null;
  action: InstallAction;
  loadingPreview: boolean;
  preview: InstallExecutionPreview | null;
  previewError: string | null;
  submitting: boolean;
  submitError: string | null;
  task: InstallTaskSummary | null;
  logLines: string[];
  logTruncated: boolean;
  postUpgradeConflict: InstallationConflictSummary | null;
}

const INITIAL_ACTION_STATE: MarketplaceActionDialogState = {
  open: false,
  entry: null,
  action: "install",
  loadingPreview: false,
  preview: null,
  previewError: null,
  submitting: false,
  submitError: null,
  task: null,
  logLines: [],
  logTruncated: false,
  postUpgradeConflict: null,
};

export interface UseMarketplaceActionParams {
  refreshAgent: (agentId: string) => Promise<MarketplaceAgentEntry | null>;
  addAgentToPamu: (
    entry: MarketplaceAgentEntry,
  ) => Promise<AddAgentToPamuOutcome>;
  recheckInstance: (instanceId: string) => Promise<void>;
  setAgentBusy: (agentId: string, busy: boolean) => void;
  onPostInstallOutcome?: (outcome: MarketplacePostInstallOutcome) => void;
}

// Evaluates whether a preview can proceed to execution (canExecute true and zero missing prerequisites).
export function canConfirmMarketplacePreview(
  preview: InstallExecutionPreview | null,
): boolean {
  if (!preview?.canExecute) return false;
  return preview.prerequisites.every((item) => item.available);
}

// Appends a progress message onto the bounded rendered log tail.
export function appendBoundedInstallerLog(
  lines: readonly string[],
  truncated: boolean,
  message: string | null,
): { logLines: string[]; logTruncated: boolean } {
  if (!message || message.trim().length === 0) {
    return { logLines: [...lines], logTruncated: truncated };
  }
  const appended = [...lines, message];
  if (appended.length > MAX_RENDERED_LOG_LINES) {
    return {
      logLines: appended.slice(appended.length - MAX_RENDERED_LOG_LINES),
      logTruncated: true,
    };
  }
  return { logLines: appended, logTruncated: truncated };
}

// Manages pre-execution preview loading, live serial installer progress, cancellation, and post-install auto-instance creation.
export function useMarketplaceAction({
  refreshAgent,
  addAgentToPamu,
  recheckInstance,
  setAgentBusy,
  onPostInstallOutcome,
}: UseMarketplaceActionParams) {
  const [state, setState] =
    useState<MarketplaceActionDialogState>(INITIAL_ACTION_STATE);
  const stateRef = useRef(state);
  stateRef.current = state;
  const completedTaskIdRef = useRef<string | null>(null);

  // Handles post-completion re-probe and automatic default instance creation on fresh installs.
  const handleTaskCompleted = useCallback(
    async (
      entry: MarketplaceAgentEntry,
      action: InstallAction,
      taskId: string,
    ) => {
      if (completedTaskIdRef.current === taskId) return;
      completedTaskIdRef.current = taskId;
      setAgentBusy(entry.id, false);
      const refreshed = (await refreshAgent(entry.id)) ?? entry;
      if (action === "install") {
        const outcome = await addAgentToPamu(refreshed);
        if (outcome.status === "added") {
          onPostInstallOutcome?.({
            kind: "auto_created",
            agentName: refreshed.name,
            instanceId: outcome.instance.id,
          });
          await recheckInstance(outcome.instance.id);
        } else if (outcome.status === "limit_reached") {
          onPostInstallOutcome?.({
            kind: "limit_reached",
            agentName: refreshed.name,
            maxInstances: outcome.maxInstances,
          });
        } else if (outcome.status === "already_exists") {
          await recheckInstance(outcome.instanceId);
        }
      } else {
        for (const instanceId of refreshed.configuredInstanceIds) {
          await recheckInstance(instanceId);
        }
      }
    },
    [
      addAgentToPamu,
      onPostInstallOutcome,
      recheckInstance,
      refreshAgent,
      setAgentBusy,
    ],
  );

  // Subscribes to live throttled installer progress events for the active dialog task.
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;

    void subscribeProviderInstallProgress(
      (event: ProviderInstallProgressEvent) => {
        if (!active) return;
        const current = stateRef.current;
        if (!current.entry || !current.task) return;
        if (event.taskId !== current.task.taskId) return;

        const nextLogs = appendBoundedInstallerLog(
          current.logLines,
          current.logTruncated,
          event.message,
        );
        const nextTask: InstallTaskSummary = {
          ...current.task,
          stage: event.stage,
          lastMessage: event.message ?? current.task.lastMessage,
          error:
            event.error ??
            (event.stage === "failed" ? event.message : current.task.error),
          manualFallback: event.manualFallback ?? current.task.manualFallback,
          updatedAtMs: event.timestampMs,
        };

        setState((prev) => ({
          ...prev,
          task: nextTask,
          logLines: nextLogs.logLines,
          logTruncated: nextLogs.logTruncated,
          postUpgradeConflict:
            event.postUpgradeConflict ?? prev.postUpgradeConflict,
        }));

        if (isTerminalInstallStage(event.stage)) {
          if (event.stage === "succeeded") {
            void handleTaskCompleted(
              current.entry,
              current.action,
              event.taskId,
            );
          } else {
            setAgentBusy(current.entry.id, false);
          }
        }
      },
    ).then((dispose) => {
      if (active) {
        unlisten = dispose;
      } else {
        dispose();
      }
    });

    return () => {
      active = false;
      unlisten?.();
    };
  }, [handleTaskCompleted, setAgentBusy]);

  // Opens the transparent confirmation dialog and fetches the exact backend command + prerequisite preview.
  const openAction = useCallback(
    async (
      entry: MarketplaceAgentEntry,
      action: InstallAction,
      instanceId?: string | null,
    ) => {
      completedTaskIdRef.current = null;
      setState({
        ...INITIAL_ACTION_STATE,
        open: true,
        entry,
        action,
        loadingPreview: true,
      });
      try {
        const preview = await previewMarketplaceAction({
          agentId: entry.id,
          action,
          instanceId: instanceId ?? null,
        });
        setState((prev) =>
          prev.entry?.id === entry.id && prev.action === action
            ? { ...prev, loadingPreview: false, preview }
            : prev,
        );
      } catch (error) {
        setState((prev) =>
          prev.entry?.id === entry.id && prev.action === action
            ? {
                ...prev,
                loadingPreview: false,
                previewError:
                  extractErrorMessage(error) ||
                  i18n.t("marketplace.actionPreviewFailed"),
              }
            : prev,
        );
      }
    },
    [],
  );

  // Enqueues the confirmed install, upgrade, or uninstall task onto the global serial installer queue.
  const confirmExecution = useCallback(async () => {
    const current = stateRef.current;
    if (
      !current.entry ||
      current.submitting ||
      !canConfirmMarketplacePreview(current.preview)
    ) {
      return;
    }
    const targetEntry = current.entry;
    const action = current.action;
    setState((prev) => ({ ...prev, submitting: true, submitError: null }));
    setAgentBusy(targetEntry.id, true);
    try {
      const params = {
        agentId: targetEntry.id,
        instanceId: targetEntry.configuredInstanceIds[0] ?? null,
      };
      const handle =
        action === "install"
          ? await startMarketplaceInstall(params)
          : action === "upgrade"
            ? await startMarketplaceUpgrade(params)
            : await startMarketplaceUninstall(params);
      const now = Date.now();
      const summary: InstallTaskSummary = {
        taskId: handle.taskId,
        driver: handle.driver,
        targetId: handle.targetId ?? targetEntry.id,
        instanceId: handle.instanceId,
        action: handle.action,
        stage: handle.stage,
        lastMessage: null,
        error: null,
        manualFallback: null,
        startedAtMs: now,
        updatedAtMs: now,
      };
      setState((prev) => ({
        ...prev,
        submitting: false,
        task: summary,
        logLines: [],
        logTruncated: false,
      }));
    } catch (error) {
      setAgentBusy(targetEntry.id, false);
      setState((prev) => ({
        ...prev,
        submitting: false,
        submitError:
          extractErrorMessage(error) || i18n.t("marketplace.actionStartFailed"),
      }));
    }
  }, [setAgentBusy]);

  // Requests cancellation for the active queued or running installer task.
  const cancelExecution = useCallback(async () => {
    const taskId = stateRef.current.task?.taskId;
    if (!taskId) return;
    try {
      await cancelProviderInstall(taskId);
    } catch (error) {
      setState((prev) => ({
        ...prev,
        submitError:
          extractErrorMessage(error) ||
          i18n.t("marketplace.actionCancelFailed"),
      }));
    }
  }, []);

  // Closes the confirmation dialog when idle or after a terminal task outcome.
  const closeDialog = useCallback(() => {
    setState((prev) => {
      if (prev.task && !isTerminalInstallStage(prev.task.stage)) {
        return prev;
      }
      return INITIAL_ACTION_STATE;
    });
  }, []);

  return {
    state,
    openAction,
    confirmExecution,
    cancelExecution,
    closeDialog,
  };
}
