/**
 * IPC coverage, pure model, and SSR/render verification tests for local scheduled tasks.
 * Exercises all 7 `agent_*` scheduled-task commands and `pamu://scheduled-tasks-changed`
 * through `installFakeTauriBridge` for `CHECK_IPC_COVERAGE=1`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  SCHEDULED_TASKS_CHANGED_EVENT,
  type ScheduledTask,
  type ScheduledTaskRun,
  type Workspace,
} from "@pamu/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { installFakeTauriBridge } from "#test/support/fakeTauriBridge";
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
import { TooltipProvider } from "@/components/ui/tooltip";
import { SchedulesView } from "@/features/schedules";
import { ScheduleRunHistoryCard } from "@/features/schedules/ScheduleRunHistoryCard";
import { SchedulesListSection } from "@/features/schedules/SchedulesListSection";
import {
  buildScheduleFromDraft,
  buildTimezoneSelectOptions,
  createBlankEditorDraft,
  filterScheduledTasks,
  formatScheduleSummary,
  previewNextRunMs,
  SCHEDULE_TEMPLATES,
  taskToEditorDraft,
} from "@/features/schedules/schedulesModel";
import i18n from "@/i18n";

const SAMPLE_WORKSPACE: Workspace = {
  id: "ws-1",
  name: "pamu",
  path: "/repo/pamu",
  available: true,
  isGitRepo: true,
  gitBranch: "main",
  defaultInstanceId: "claude",
  defaultModelId: null,
  defaultPermissionMode: "read_only",
  lastOpenedAt: 1_700_000_000_000,
};

const SAMPLE_TASK: ScheduledTask = {
  id: "task-1",
  workspaceId: "ws-1",
  workspaceName: "pamu",
  workspacePath: "/repo/pamu",
  title: "Morning summary",
  prompt: "/review check git diff",
  richPromptJson: null,
  references: [],
  enabled: true,
  lifecycleStatus: "active",
  schedule: {
    kind: "fixed_time",
    hour: 9,
    minute: 0,
    weekdays: [1, 2, 3, 4, 5],
    timezone: "UTC",
  },
  destinationMode: "fresh_session",
  boundThreadId: "thread-1",
  worktreeConfig: { mode: "workspace_root" },
  provider: "claude",
  instanceId: "claude",
  modelId: null,
  reasoningEffort: null,
  permissionMode: "read_only",
  gateCommand: null,
  nextRunAt: 1_700_003_600_000,
  lastRunAt: 1_700_000_000_000,
  lastRunStatus: "succeeded",
  lastRunErrorMessage: null,
  scheduledRunCount: 1,
  manualRunCount: 0,
  createdAt: 1_699_999_000_000,
  updatedAt: 1_700_000_000_000,
};

const SAMPLE_RUN: ScheduledTaskRun = {
  id: "run-1",
  taskId: "task-1",
  triggerKind: "scheduled",
  scheduledAt: 1_700_000_000_000,
  status: "succeeded",
  skipReason: null,
  gateExitCode: 0,
  gateOutput: null,
  errorMessage: null,
  threadId: "thread-1",
  turnId: "turn-1",
  startedAt: 1_700_000_000_000,
  completedAt: 1_700_000_050_000,
  durationMs: 50_000,
  totalTokens: 1_240,
};

let restoreBridge: (() => void) | null = null;

afterEach(() => {
  restoreBridge?.();
  restoreBridge = null;
});

describe("scheduled tasks IPC bindings and model helpers", () => {
  test("dispatches all 7 scheduled-task IPC commands and subscribes to change events", async () => {
    const fake = installFakeTauriBridge({
      handlers: {
        agent_list_scheduled_tasks: () => [SAMPLE_TASK],
        agent_create_scheduled_task: () => SAMPLE_TASK,
        agent_update_scheduled_task: () => SAMPLE_TASK,
        agent_set_scheduled_task_enabled: () => SAMPLE_TASK,
        agent_delete_scheduled_task: () => null,
        agent_run_scheduled_task_now: () => "run-1",
        agent_list_scheduled_task_runs: () => [SAMPLE_RUN],
      },
    });
    restoreBridge = fake.restore;

    const seenEvents: Array<string | null> = [];
    const unlisten = await onScheduledTasksChanged((event) => {
      seenEvents.push(event.taskId);
    });
    fake.emit(SCHEDULED_TASKS_CHANGED_EVENT, { taskId: "task-1" });
    expect(seenEvents).toEqual(["task-1"]);
    unlisten();

    expect(await listScheduledTasks(null)).toEqual([SAMPLE_TASK]);
    const createPayload = {
      workspaceId: "ws-1",
      title: "Morning summary",
      prompt: "/review check git diff",
      richPromptJson: null,
      references: [],
      schedule: SAMPLE_TASK.schedule,
      destinationMode: "fresh_session" as const,
      worktreeConfig: { mode: "workspace_root" as const },
      instanceId: "claude",
      modelId: null,
      reasoningEffort: null,
      permissionMode: "read_only" as const,
      gateCommand: null,
      enabled: true,
    };
    expect(await createScheduledTask(createPayload)).toEqual(SAMPLE_TASK);
    expect(
      await updateScheduledTask({ id: "task-1", ...createPayload }),
    ).toEqual(SAMPLE_TASK);
    expect(
      await setScheduledTaskEnabled({ taskId: "task-1", enabled: false }),
    ).toEqual(SAMPLE_TASK);
    await deleteScheduledTask("task-1");
    expect(await runScheduledTaskNow("task-1")).toBe("run-1");
    expect(await listScheduledTaskRuns("task-1")).toEqual([SAMPLE_RUN]);

    expect(fake.invokes.map((entry) => entry.command)).toEqual([
      "agent_list_scheduled_tasks",
      "agent_create_scheduled_task",
      "agent_update_scheduled_task",
      "agent_set_scheduled_task_enabled",
      "agent_delete_scheduled_task",
      "agent_run_scheduled_task_now",
      "agent_list_scheduled_task_runs",
    ]);
  });

  test("filters tasks, builds schedules, formats summaries, and previews next runs", async () => {
    await i18n.changeLanguage("zh-CN");
    const paused: ScheduledTask = {
      ...SAMPLE_TASK,
      id: "task-2",
      enabled: false,
      title: "Paused job",
    };
    expect(
      filterScheduledTasks([SAMPLE_TASK, paused], "morning", "all", "all").map(
        (t) => t.id,
      ),
    ).toEqual(["task-1"]);
    expect(
      filterScheduledTasks([SAMPLE_TASK, paused], "", "ws-1", "paused").map(
        (t) => t.id,
      ),
    ).toEqual(["task-2"]);
    expect(
      formatScheduleSummary(SAMPLE_TASK.schedule, "zh-CN", i18n.t),
    ).toContain("09:00");

    const draft = createBlankEditorDraft({
      workspaceId: "ws-1",
      instanceId: "claude",
      permissionMode: "read_only",
      modelId: null,
      reasoningEffort: null,
    });
    const nowMs = new Date(2025, 2, 10, 8, 0, 0).getTime();
    const built = buildScheduleFromDraft(draft, nowMs);
    expect(built.ok).toBe(true);
    expect(previewNextRunMs(draft, nowMs)).toBeGreaterThan(nowMs);
    expect(SCHEDULE_TEMPLATES.length).toBe(4);

    // Locked IANA timezone round-trips through editor draft and next-run preview.
    const nyTask: ScheduledTask = {
      ...SAMPLE_TASK,
      schedule: {
        kind: "fixed_time",
        hour: 9,
        minute: 30,
        weekdays: [1, 3, 5],
        timezone: "America/New_York",
      },
    };
    const nyDraft = taskToEditorDraft(nyTask);
    expect(nyDraft.timezone).toBe("America/New_York");
    const nyBuilt = buildScheduleFromDraft(nyDraft, nowMs);
    expect(nyBuilt.ok).toBe(true);
    if (nyBuilt.ok && nyBuilt.schedule.kind === "fixed_time") {
      expect(nyBuilt.schedule.timezone).toBe("America/New_York");
    }
    expect(previewNextRunMs(nyDraft, nowMs)).toBeGreaterThan(nowMs);

    const tzOptions = buildTimezoneSelectOptions("Pacific/Auckland", "System");
    const values = tzOptions.map((opt) => opt.value);
    expect(values).toContain("Pacific/Auckland");
    expect(new Set(values).size).toBe(values.length);
  });

  test("renders empty state templates, populated task rows, run history, and SchedulesView container", async () => {
    await i18n.changeLanguage("zh-CN");
    const emptyHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider delay={0}>
          <SchedulesListSection
            tasks={[]}
            filteredTasks={[]}
            enabledCount={0}
            workspaces={[SAMPLE_WORKSPACE]}
            loading={false}
            refreshing={false}
            showCloseToTrayWarning={false}
            searchQuery=""
            workspaceFilter="all"
            statusFilter="all"
            runningTaskId={null}
            onSearchChange={() => {}}
            onWorkspaceFilterChange={() => {}}
            onStatusFilterChange={() => {}}
            onRefresh={() => {}}
            onCreate={() => {}}
            onCreateFromTemplate={() => {}}
            onEdit={() => {}}
            onToggle={() => {}}
            onRunNow={() => {}}
            onRequestDelete={() => {}}
            onEnableCloseToTray={() => {}}
          />
        </TooltipProvider>
      </I18nextProvider>,
    );
    expect(emptyHtml).toContain("schedules-empty-state");
    expect(emptyHtml).toContain("schedule-template-morning");
    const emptyHeader = emptyHtml.match(/<header[\s\S]*?<\/header>/)?.[0] ?? "";
    expect(emptyHeader).toContain("<h1");
    expect(emptyHeader).not.toContain("<button");
    const emptyCreateTag =
      emptyHtml.match(/<button[^>]*schedules-empty-create-button[^>]*>/)?.[0] ??
      "";
    expect(emptyCreateTag).toContain('data-variant="default"');

    const listHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider delay={0}>
          <SchedulesListSection
            tasks={[SAMPLE_TASK]}
            filteredTasks={[SAMPLE_TASK]}
            enabledCount={1}
            workspaces={[SAMPLE_WORKSPACE]}
            loading={false}
            refreshing={false}
            showCloseToTrayWarning={true}
            searchQuery=""
            workspaceFilter="all"
            statusFilter="all"
            runningTaskId={null}
            onSearchChange={() => {}}
            onWorkspaceFilterChange={() => {}}
            onStatusFilterChange={() => {}}
            onRefresh={() => {}}
            onCreate={() => {}}
            onCreateFromTemplate={() => {}}
            onEdit={() => {}}
            onToggle={() => {}}
            onRunNow={() => {}}
            onRequestDelete={() => {}}
            onEnableCloseToTray={() => {}}
          />
        </TooltipProvider>
      </I18nextProvider>,
    );
    expect(listHtml).toContain("schedules-tray-warning");
    expect(listHtml).toContain("Morning summary");
    expect(listHtml).toContain("schedule-run-now-button");
    const listHeader = listHtml.match(/<header[\s\S]*?<\/header>/)?.[0] ?? "";
    expect(listHeader).toContain("<h1");
    expect(listHeader).not.toContain("<button");
    const listCreateTag =
      listHtml.match(/<button[^>]*schedules-create-button[^>]*>/)?.[0] ?? "";
    expect(listCreateTag).toContain('data-variant="outline"');
    expect(listCreateTag).not.toContain("bg-primary");

    const historyHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ScheduleRunHistoryCard
          runs={[SAMPLE_RUN]}
          loading={false}
          workspaceId="ws-1"
          onOpenThread={() => {}}
        />
      </I18nextProvider>,
    );
    expect(historyHtml).toContain("schedules-open-thread-button");
    expect(historyHtml).toContain("1,240 tokens");

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const viewHtml = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <TooltipProvider delay={0}>
            <SchedulesView
              workspaces={[SAMPLE_WORKSPACE]}
              defaultWorkspaceId="ws-1"
              defaultInstanceId="claude"
              defaultModelId={null}
              defaultReasoningEffort={null}
              renderPromptComposer={() => <div>shared-composer</div>}
              onOpenThread={() => {}}
            />
          </TooltipProvider>
        </I18nextProvider>
      </QueryClientProvider>,
    );
    expect(viewHtml).toContain("schedules-view");

    // Editing an interval task without changing everyMs preserves its original anchorMs.
    const intervalTask: ScheduledTask = {
      ...SAMPLE_TASK,
      schedule: {
        kind: "interval",
        everyMs: 3_600_000,
        anchorMs: 1_700_000_000_000,
      },
    };
    const draft = taskToEditorDraft(intervalTask);
    const builtSame = buildScheduleFromDraft(
      { ...draft, title: "Updated title" },
      1_900_000_000_000,
    );
    expect(builtSame).toEqual({
      ok: true,
      schedule: {
        kind: "interval",
        everyMs: 3_600_000,
        anchorMs: 1_700_000_000_000,
      },
    });
    const builtChanged = buildScheduleFromDraft(
      { ...draft, intervalValue: 2, intervalUnit: "hours" },
      1_900_000_000_000,
    );
    expect(builtChanged).toEqual({
      ok: true,
      schedule: {
        kind: "interval",
        everyMs: 7_200_000,
        anchorMs: 1_900_000_000_000,
      },
    });
  });
});
