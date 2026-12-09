/**
 * React hook managing built-in CLI install plan inspection, serial one-click install/upgrade,
 * throttled live progress logs (`pamu://provider-install-progress`), cancellation, and post-success refresh.
 */

import type {
  InstallerSnapshot,
  InstallPlan,
  InstallTaskHandle,
  InstallTaskSummary,
  ProviderInstallProgressEvent,
} from "@pamu/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  cancelProviderInstall,
  getProviderInstallStatus,
  inspectProviderInstallPlan,
  isTerminalInstallStage,
  startProviderInstall,
  startProviderUpgrade,
  subscribeProviderInstallProgress,
} from "@/agent/installer";
import { extractErrorMessage } from "@/i18n";
import { isBuiltinDriverId } from "../providerDrivers";

const MAX_RENDERED_LOG_LINES = 200;

export interface UseProviderInstallerParams {
  driver: string;
  instanceId: string;
  onCompleted?: (driver: string, instanceId: string | null) => void;
}

// Tracks install plan detection, active/queued/recent tasks, bounded log tail, and cancel controls.
export function useProviderInstaller({
  driver,
  instanceId,
  onCompleted,
}: UseProviderInstallerParams) {
  const supportsInstaller = isBuiltinDriverId(driver);
  const [plan, setPlan] = useState<InstallPlan | null>(null);
  const [isInspectingPlan, setIsInspectingPlan] = useState(false);
  const [snapshot, setSnapshot] = useState<InstallerSnapshot>({
    active: null,
    queued: [],
    recent: null,
    logLines: [],
    logTruncated: false,
  });
  const [actionError, setActionError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const onCompletedRef = useRef(onCompleted);
  onCompletedRef.current = onCompleted;

  const refreshPlan = useCallback(async () => {
    if (!supportsInstaller) {
      setPlan(null);
      return;
    }
    setIsInspectingPlan(true);
    try {
      const next = await inspectProviderInstallPlan({ driver, instanceId });
      setPlan(next);
    } catch {
      setPlan(null);
    } finally {
      setIsInspectingPlan(false);
    }
  }, [driver, instanceId, supportsInstaller]);

  useEffect(() => {
    void refreshPlan();
  }, [refreshPlan]);

  // Hydrate initial installer queue snapshot and subscribe to live throttled progress events.
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;

    void getProviderInstallStatus()
      .then((initial) => {
        if (active) setSnapshot(initial);
      })
      .catch(() => {});

    void subscribeProviderInstallProgress(
      (event: ProviderInstallProgressEvent) => {
        if (!active) return;
        setSnapshot((prev) => applyInstallProgressEvent(prev, event));
        if (event.stage === "succeeded") {
          onCompletedRef.current?.(event.driver, event.instanceId);
          if (event.driver === driver) {
            void refreshPlan();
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
  }, [driver, refreshPlan]);

  // Resolves the most relevant task summary for the currently viewed provider driver/instance.
  const matchingActive =
    snapshot.active && snapshot.active.driver === driver
      ? snapshot.active
      : null;
  const matchingQueued =
    snapshot.queued.find((task) => task.driver === driver) ?? null;
  const matchingRecent =
    !matchingActive &&
    !matchingQueued &&
    snapshot.recent &&
    snapshot.recent.driver === driver
      ? snapshot.recent
      : null;
  const currentTask: InstallTaskSummary | null =
    matchingActive ?? matchingQueued ?? matchingRecent;

  const startInstall = useCallback(async () => {
    if (!supportsInstaller || submitting) return;
    setSubmitting(true);
    setActionError(null);
    try {
      const handle = await startProviderInstall({ driver, instanceId });
      setSnapshot((prev) => applyOptimisticTaskStart(prev, handle));
    } catch (error) {
      setActionError(extractErrorMessage(error) || "Install failed");
    } finally {
      setSubmitting(false);
    }
  }, [driver, instanceId, submitting, supportsInstaller]);

  const startUpgrade = useCallback(async () => {
    if (!supportsInstaller || submitting) return;
    setSubmitting(true);
    setActionError(null);
    try {
      const handle = await startProviderUpgrade({ driver, instanceId });
      setSnapshot((prev) => applyOptimisticTaskStart(prev, handle));
    } catch (error) {
      setActionError(extractErrorMessage(error) || "Upgrade failed");
    } finally {
      setSubmitting(false);
    }
  }, [driver, instanceId, submitting, supportsInstaller]);

  const cancelTask = useCallback(async (taskId: string) => {
    try {
      await cancelProviderInstall(taskId);
    } catch (error) {
      setActionError(extractErrorMessage(error) || "Cancel failed");
    }
  }, []);

  return {
    supportsInstaller,
    plan,
    isInspectingPlan,
    snapshot,
    currentTask,
    logLines: currentTask ? snapshot.logLines : [],
    logTruncated: snapshot.logTruncated,
    actionError,
    submitting,
    refreshPlan,
    startInstall,
    startUpgrade,
    cancelTask,
  };
}

// Applies an optimistic handle returned immediately from startProviderInstall/Upgrade before events stream in.
function applyOptimisticTaskStart(
  prev: InstallerSnapshot,
  handle: InstallTaskHandle,
): InstallerSnapshot {
  const now = Date.now();
  const summary: InstallTaskSummary = {
    taskId: handle.taskId,
    driver: handle.driver,
    targetId: handle.targetId ?? handle.driver,
    instanceId: handle.instanceId,
    action: handle.action,
    stage: handle.stage,
    lastMessage: null,
    error: null,
    manualFallback: null,
    startedAtMs: now,
    updatedAtMs: now,
  };
  if (handle.stage === "queued") {
    const exists = prev.queued.some((t) => t.taskId === handle.taskId);
    return {
      ...prev,
      queued: exists ? prev.queued : [...prev.queued, summary],
    };
  }
  if (prev.active?.taskId === handle.taskId) {
    return prev;
  }
  if (prev.recent?.taskId === handle.taskId) {
    return prev;
  }
  return {
    ...prev,
    active: summary,
    logLines: [],
    logTruncated: false,
  };
}

// Folds one incoming ProviderInstallProgressEvent onto the local installer snapshot with bounded log lines.
export function applyInstallProgressEvent(
  prev: InstallerSnapshot,
  event: ProviderInstallProgressEvent,
): InstallerSnapshot {
  const existing =
    prev.active?.taskId === event.taskId
      ? prev.active
      : (prev.queued.find((t) => t.taskId === event.taskId) ??
        (prev.recent?.taskId === event.taskId ? prev.recent : null));

  const summary: InstallTaskSummary = {
    taskId: event.taskId,
    driver: event.driver,
    targetId: event.targetId ?? existing?.targetId ?? event.driver,
    instanceId: event.instanceId,
    action: event.action,
    stage: event.stage,
    lastMessage: event.message ?? existing?.lastMessage ?? null,
    error: event.error ?? (event.stage === "failed" ? event.message : null),
    manualFallback: event.manualFallback ?? existing?.manualFallback ?? null,
    startedAtMs: existing?.startedAtMs ?? event.timestampMs,
    updatedAtMs: event.timestampMs,
  };

  let nextLogLines = prev.logLines;
  let nextTruncated = prev.logTruncated;
  if (event.stage === "running" && prev.active?.taskId !== event.taskId) {
    nextLogLines = [];
    nextTruncated = false;
  }
  if (event.message && event.message.trim().length > 0) {
    const appended = [...nextLogLines, event.message];
    if (appended.length > MAX_RENDERED_LOG_LINES) {
      nextLogLines = appended.slice(appended.length - MAX_RENDERED_LOG_LINES);
      nextTruncated = true;
    } else {
      nextLogLines = appended;
    }
  }

  if (event.stage === "queued") {
    const remaining = prev.queued.filter((t) => t.taskId !== event.taskId);
    return {
      ...prev,
      queued: [...remaining, summary],
    };
  }

  if (isTerminalInstallStage(event.stage)) {
    return {
      active: prev.active?.taskId === event.taskId ? null : prev.active,
      queued: prev.queued.filter((t) => t.taskId !== event.taskId),
      recent: summary,
      logLines: nextLogLines,
      logTruncated: nextTruncated,
    };
  }

  return {
    active: summary,
    queued: prev.queued.filter((t) => t.taskId !== event.taskId),
    recent: prev.recent,
    logLines: nextLogLines,
    logTruncated: nextTruncated,
  };
}
