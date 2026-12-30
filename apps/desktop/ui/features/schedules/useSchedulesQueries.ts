/**
 * React Query hooks and host change-event subscription for local scheduled tasks.
 */

import type {
  CreateScheduledTaskInput,
  ScheduledTask,
  ScheduledTaskRun,
  UpdateScheduledTaskInput,
} from "@pamu/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import {
  createScheduledTask,
  deleteScheduledTask,
  listScheduledTaskRuns,
  listScheduledTasks,
  onScheduledTasksChanged,
  runScheduledTaskNow,
  setScheduledTaskEnabled,
  updateScheduledTask,
} from "@/agent/client";
import { attachAsyncSubscription } from "@/lib/asyncSubscription";
import { SCHEDULED_TASKS_QUERY_KEY, THREADS_QUERY_KEY } from "@/state";

export { SCHEDULED_TASKS_QUERY_KEY };

// Builds the scoped React Query cache key for one task's run history.
export function scheduledTaskRunsQueryKey(taskId: string) {
  return ["scheduled-task-runs", taskId] as const;
}

// Fetches all persisted scheduled tasks across workspaces.
export function useScheduledTasksQuery(enabled = true) {
  return useQuery<ScheduledTask[]>({
    queryKey: SCHEDULED_TASKS_QUERY_KEY,
    queryFn: () => listScheduledTasks(null),
    enabled,
  });
}

// Fetches run history rows newest first for the currently inspected task.
export function useScheduledTaskRunsQuery(taskId: string | null) {
  return useQuery<ScheduledTaskRun[]>({
    queryKey: taskId
      ? scheduledTaskRunsQueryKey(taskId)
      : ["scheduled-task-runs", "none"],
    queryFn: () => listScheduledTaskRuns(taskId as string),
    enabled: taskId !== null,
  });
}

// Subscribes to `pamu://scheduled-tasks-changed` and invalidates task, run-history, and active thread queries.
export function subscribeScheduledTasksInvalidation(
  queryClient: Pick<ReturnType<typeof useQueryClient>, "invalidateQueries">,
): () => void {
  return attachAsyncSubscription((isActive) =>
    onScheduledTasksChanged((event) => {
      if (!isActive()) return;
      void queryClient.invalidateQueries({
        queryKey: SCHEDULED_TASKS_QUERY_KEY,
      });
      void queryClient.invalidateQueries({
        queryKey: THREADS_QUERY_KEY,
      });
      if (event.taskId) {
        void queryClient.invalidateQueries({
          queryKey: scheduledTaskRunsQueryKey(event.taskId),
        });
      } else {
        void queryClient.invalidateQueries({
          queryKey: ["scheduled-task-runs"],
        });
      }
    }),
  );
}

// Subscribes to `pamu://scheduled-tasks-changed` and invalidates task/run/thread queries on updates.
export function useScheduledTasksSubscription(enabled = true): void {
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!enabled) return;
    return subscribeScheduledTasksInvalidation(queryClient);
  }, [enabled, queryClient]);
}

// Replaces one scheduled task in place while preserving object references and order for all other tasks.
export function patchScheduledTaskInList(
  tasks: readonly ScheduledTask[] | undefined,
  updated: ScheduledTask,
): ScheduledTask[] | undefined {
  if (!tasks) return tasks;
  let changed = false;
  const next = tasks.map((task) => {
    if (task.id !== updated.id) return task;
    changed = true;
    return updated;
  });
  return changed ? next : [...tasks];
}

// Overlays in-flight per-item toggle intents onto query data without disturbing untouched task references.
export function reconcilePendingToggles(
  tasks: readonly ScheduledTask[],
  pendingToggles: ReadonlyMap<string, boolean>,
): readonly ScheduledTask[] {
  if (pendingToggles.size === 0 || tasks.length === 0) return tasks;
  let changed = false;
  const next = tasks.map((task) => {
    const pendingEnabled = pendingToggles.get(task.id);
    if (pendingEnabled === undefined || task.enabled === pendingEnabled) {
      return task;
    }
    changed = true;
    return { ...task, enabled: pendingEnabled };
  });
  return changed ? next : tasks;
}

// Exposes create, update, enable/pause, delete, and manual run mutations with query invalidation.
export function useScheduledTaskMutations() {
  const queryClient = useQueryClient();
  const invalidateAll = (taskId?: string | null) => {
    void queryClient.invalidateQueries({ queryKey: SCHEDULED_TASKS_QUERY_KEY });
    if (taskId) {
      void queryClient.invalidateQueries({
        queryKey: scheduledTaskRunsQueryKey(taskId),
      });
    }
  };

  return {
    createMutation: useMutation({
      mutationFn: (input: CreateScheduledTaskInput) =>
        createScheduledTask(input),
      onSuccess: (created) => invalidateAll(created.id),
    }),
    updateMutation: useMutation({
      mutationFn: (input: UpdateScheduledTaskInput) =>
        updateScheduledTask(input),
      onSuccess: (updated) => invalidateAll(updated.id),
    }),
    toggleMutation: useMutation({
      mutationFn: (params: { taskId: string; enabled: boolean }) =>
        setScheduledTaskEnabled(params),
      onSuccess: (updated) => {
        queryClient.setQueryData<ScheduledTask[]>(
          SCHEDULED_TASKS_QUERY_KEY,
          (prev) => patchScheduledTaskInList(prev, updated),
        );
        void queryClient.invalidateQueries({
          queryKey: scheduledTaskRunsQueryKey(updated.id),
        });
      },
      onError: () => {
        void queryClient.invalidateQueries({
          queryKey: SCHEDULED_TASKS_QUERY_KEY,
        });
      },
    }),
    deleteMutation: useMutation({
      mutationFn: (taskId: string) => deleteScheduledTask(taskId),
      onSuccess: (_ok, taskId) => invalidateAll(taskId),
    }),
    runNowMutation: useMutation({
      mutationFn: (taskId: string) => runScheduledTaskNow(taskId),
      onSuccess: (_runId, taskId) => invalidateAll(taskId),
    }),
  };
}
