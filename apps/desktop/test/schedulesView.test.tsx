/**
 * IPC coverage, pure model, timezone catalog/search bounds, breadcrumb navigation,
 * and SSR/render verification tests for local scheduled tasks.
 * Exercises all 7 `agent_*` scheduled-task commands and `pamu://scheduled-tasks-changed`
 * through `installFakeTauriBridge` for `CHECK_IPC_COVERAGE=1`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  MAX_RICH_PROMPT_SCAN_DEPTH,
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
import { ScheduleEditorSection } from "@/features/schedules/ScheduleEditorSection";
import { ScheduleRunHistoryCard } from "@/features/schedules/ScheduleRunHistoryCard";
import { SchedulesListSection } from "@/features/schedules/SchedulesListSection";
import {
  buildScheduleFromDraft,
  classifyFixedTimeRepeatMode,
  createBlankEditorDraft,
  extractSkillsFromEditorStateJson,
  filterScheduledTasks,
  formatScheduleSummary,
  previewNextRunMs,
  resolveOnceEpochMs,
  SCHEDULE_TEMPLATES,
  taskToEditorDraft,
} from "@/features/schedules/schedulesModel";
import {
  buildTimezonePickerOptions,
  createTimezoneCatalogResolver,
  filterTimezonePickerOptions,
  formatTimezoneTriggerLabel,
  MAX_CACHED_TIMEZONE_CATALOGS,
  SYSTEM_TIMEZONE_OPTION,
} from "@/features/schedules/scheduleTimezones";
import { TitleBar } from "@/features/shell/titlebar/TitleBar";
import i18n from "@/i18n";
import { hasRichDraftTokens, useNavigationStore } from "@/state";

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
  autoRunWorktreeSetup: false,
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

  test("classifies repeat modes, resolves timezone-aware once timestamps, and previews next runs", async () => {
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

    expect(classifyFixedTimeRepeatMode([1, 2, 3, 4, 5, 6, 7])).toBe("daily");
    expect(classifyFixedTimeRepeatMode([1, 2, 3, 4, 5])).toBe("weekdays");
    expect(classifyFixedTimeRepeatMode([1, 3, 5])).toBe("weekly");

    const draft = createBlankEditorDraft({
      workspaceId: "ws-1",
      instanceId: "claude",
      permissionMode: "read_only",
      modelId: null,
      reasoningEffort: null,
    });
    expect(draft.repeatMode).toBe("weekdays");
    const nowMs = new Date(2025, 2, 10, 8, 0, 0).getTime();
    const built = buildScheduleFromDraft(draft, nowMs);
    expect(built).toEqual({
      ok: true,
      schedule: {
        kind: "fixed_time",
        hour: 9,
        minute: 0,
        weekdays: [1, 2, 3, 4, 5],
        timezone: null,
      },
    });
    expect(previewNextRunMs(draft, nowMs)).toBeGreaterThan(nowMs);
    expect(SCHEDULE_TEMPLATES.length).toBe(4);

    // Daily mode maps to all 7 ISO weekdays without manual weekday toggles.
    const dailyBuilt = buildScheduleFromDraft(
      { ...draft, repeatMode: "daily", timeOfDay: "18:00" },
      nowMs,
    );
    expect(dailyBuilt).toEqual({
      ok: true,
      schedule: {
        kind: "fixed_time",
        hour: 18,
        minute: 0,
        weekdays: [1, 2, 3, 4, 5, 6, 7],
        timezone: null,
      },
    });

    // Once mode resolves date + time inside the selected IANA timezone.
    expect(resolveOnceEpochMs("2026-12-28", "09:30", "UTC")).toBe(
      Date.UTC(2026, 11, 28, 9, 30, 0, 0),
    );
    expect(resolveOnceEpochMs("2026-12-28", "17:30", "Asia/Shanghai")).toBe(
      Date.UTC(2026, 11, 28, 9, 30, 0, 0),
    );
    // Non-existent DST spring-forward wall clock (2026-03-08 02:30 in New York) pushes forward to 03:30 EDT (07:30Z).
    expect(resolveOnceEpochMs("2026-03-08", "02:30", "America/New_York")).toBe(
      Date.UTC(2026, 2, 8, 7, 30, 0, 0),
    );
    expect(Number.isNaN(resolveOnceEpochMs("2026-02-31", "09:30", "UTC"))).toBe(
      true,
    );
    expect(buildScheduleFromDraft({ ...draft, timeOfDay: "" }, nowMs)).toEqual({
      ok: false,
      errorKey: "schedules.validationTimeRequired",
    });

    const onceBuilt = buildScheduleFromDraft(
      {
        ...draft,
        repeatMode: "once",
        onceDate: "2026-12-28",
        onceTime: "17:30",
        timezone: "Asia/Shanghai",
      },
      nowMs,
    );
    expect(onceBuilt).toEqual({
      ok: true,
      schedule: {
        kind: "once",
        runAtMs: Date.UTC(2026, 11, 28, 9, 30, 0, 0),
      },
    });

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
    expect(nyDraft.repeatMode).toBe("weekly");
    expect(nyDraft.weekdays).toEqual([1, 3, 5]);
    expect(nyDraft.timezone).toBe("America/New_York");
    const nyBuilt = buildScheduleFromDraft(nyDraft, nowMs);
    expect(nyBuilt.ok).toBe(true);
    if (nyBuilt.ok && nyBuilt.schedule.kind === "fixed_time") {
      expect(nyBuilt.schedule.timezone).toBe("America/New_York");
    }
    expect(previewNextRunMs(nyDraft, nowMs)).toBeGreaterThan(nowMs);
  });

  test("builds searchable IANA timezone catalog, preserves custom zones, and bounds LRU cache", () => {
    const nowMs = Date.UTC(2026, 11, 27, 12, 0, 0);
    const formatSystem = (base: string) => `${base}（系统）`;

    const sysLabel = formatTimezoneTriggerLabel({
      timezone: null,
      locale: "zh-CN",
      formatSystem,
      nowMs,
    });
    expect(sysLabel).toContain("UTC");
    expect(sysLabel).toContain("（系统）");
    expect(
      formatTimezoneTriggerLabel({
        timezone: "UTC",
        locale: "zh-CN",
        formatSystem,
        nowMs,
      }),
    ).toBe("UTC+00:00");

    const resolver = createTimezoneCatalogResolver();
    const options = buildTimezonePickerOptions({
      currentTimezone: "America/Toronto",
      locale: "zh-CN",
      formatSystem,
      nowMs,
      resolver,
    });
    expect(options.pinned.map((p) => p.value)).toEqual([
      SYSTEM_TIMEZONE_OPTION,
      "UTC",
    ]);
    expect(options.zones.some((z) => z.value === "America/Toronto")).toBe(true);
    expect(options.zones.some((z) => z.value.startsWith("Etc/"))).toBe(false);

    // Search matches compact UTC offsets, IANA identifiers, and localized city names.
    const plus8 = filterTimezonePickerOptions(options, "+8");
    expect(plus8.flat.some((opt) => opt.label.startsWith("UTC+08:00"))).toBe(
      true,
    );
    const tokyo = filterTimezonePickerOptions(options, "Asia/Tokyo");
    expect(tokyo.zones.some((opt) => opt.value === "Asia/Tokyo")).toBe(true);
    const beijing = filterTimezonePickerOptions(options, "北京");
    expect(beijing.zones.some((opt) => opt.value === "Asia/Shanghai")).toBe(
      true,
    );

    // Bounded LRU cache holds at most MAX_CACHED_TIMEZONE_CATALOGS (4) buckets and evicts on overflow (5).
    const bounded = createTimezoneCatalogResolver();
    for (let i = 0; i < MAX_CACHED_TIMEZONE_CATALOGS; i += 1) {
      bounded.getCatalog("zh-CN", nowMs + i * 3_600_000);
    }
    expect(bounded.size()).toBe(MAX_CACHED_TIMEZONE_CATALOGS);
    const firstRef = bounded.getCatalog("zh-CN", nowMs);
    for (let i = 1; i <= MAX_CACHED_TIMEZONE_CATALOGS; i += 1) {
      bounded.getCatalog("en-US", nowMs + i * 3_600_000);
    }
    expect(bounded.size()).toBe(MAX_CACHED_TIMEZONE_CATALOGS);
    const recomputedFirst = bounded.getCatalog("zh-CN", nowMs);
    expect(recomputedFirst).not.toBe(firstRef);
  });

  test("renders clean empty state, breadcrumb TitleBar, row-based schedule editor, and populated list", async () => {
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
    expect(emptyHtml).toContain("还没有定时任务");
    expect(emptyHtml).not.toContain("按时间自动执行巡检");
    expect(emptyHtml).not.toContain('aria-label="刷新"');
    expect(emptyHtml).toContain("schedule-template-morning");
    const emptyHeader = emptyHtml.match(/<header[\s\S]*?<\/header>/)?.[0] ?? "";
    expect(emptyHeader).toContain("<h1");
    expect(emptyHeader).not.toContain("<button");
    const emptyCreateTag =
      emptyHtml.match(/<button[^>]*schedules-empty-create-button[^>]*>/)?.[0] ??
      "";
    expect(emptyCreateTag).toContain('data-variant="default"');

    // TitleBar renders `定时任务 › 新建任务` breadcrumb trail for push create/edit views.
    const breadcrumbHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider delay={0}>
          <TitleBar
            breadcrumb={[
              {
                label: "定时任务",
                onSelect: () => {},
                testId: "schedules-breadcrumb-root",
              },
              {
                label: "新建任务",
                testId: "schedules-breadcrumb-current",
              },
            ]}
          />
        </TooltipProvider>
      </I18nextProvider>,
    );
    expect(
      breadcrumbHtml.match(/data-testid="titlebar-breadcrumb"/g)?.length ?? 0,
    ).toBe(1);
    expect(breadcrumbHtml).toContain("schedules-breadcrumb-root");
    expect(breadcrumbHtml).toContain("schedules-breadcrumb-current");
    expect(breadcrumbHtml).toContain('aria-current="page"');

    // Editor renders row-based repeat/date/time/timezone fields without an in-page back link.
    const onceDraft = {
      ...createBlankEditorDraft({
        workspaceId: "ws-1",
        instanceId: "claude",
        permissionMode: "read_only",
        modelId: null,
        reasoningEffort: null,
      }),
      repeatMode: "once" as const,
      onceDate: "2026-12-28",
      onceTime: "22:53",
    };
    const editorHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider delay={0}>
          <ScheduleEditorSection
            draft={onceDraft}
            activeTask={null}
            editorNonce={1}
            detailTab="config"
            runs={[]}
            runsLoading={false}
            formError={null}
            isDirty={true}
            saving={false}
            running={false}
            renderPromptComposer={() => <div>shared-composer</div>}
            onChangeDraft={() => {}}
            onDismissError={() => {}}
            onChangeDetailTab={() => {}}
            onBack={() => {}}
            onSave={() => {}}
            onRunNow={() => {}}
            onOpenThread={() => {}}
          />
        </TooltipProvider>
      </I18nextProvider>,
    );
    expect(editorHtml).not.toContain("schedules-back-button");
    expect(editorHtml).toContain("新建定时任务");
    expect(editorHtml).toContain("schedule-repeat-select");
    expect(editorHtml).toContain("schedule-date-input");
    expect(editorHtml).toContain("schedule-time-input");
    expect(editorHtml).toContain("schedule-timezone-select");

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

    // Re-invoking `openSchedules` while already on `schedules` bumps `schedulesResetNonce`.
    useNavigationStore.getState().setActiveView("home");
    const beforeNonce = useNavigationStore.getState().schedulesResetNonce;
    useNavigationStore.getState().openSchedules();
    expect(useNavigationStore.getState().activeView).toBe("schedules");
    expect(useNavigationStore.getState().schedulesResetNonce).toBe(beforeNonce);
    useNavigationStore.getState().openSchedules();
    expect(useNavigationStore.getState().schedulesResetNonce).toBe(
      beforeNonce + 1,
    );
    useNavigationStore.getState().setActiveView("home");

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

  test("hydrates skill-only richPromptJson in taskToEditorDraft so hasRichDraftTokens stays true", () => {
    const richPromptJson = JSON.stringify({
      root: {
        type: "root",
        children: [
          {
            type: "paragraph",
            children: [
              {
                type: "skill-mention",
                name: "review",
                path: ".claude/skills/review/SKILL.md",
                userInvocationOnly: true,
              },
            ],
          },
        ],
      },
    });
    const skillTask: ScheduledTask = {
      ...SAMPLE_TASK,
      prompt: "",
      richPromptJson,
      references: [],
    };
    const draft = taskToEditorDraft(skillTask);
    expect(draft.composer.richDraft?.skills).toEqual([
      {
        name: "review",
        path: ".claude/skills/review/SKILL.md",
        userInvocationOnly: true,
      },
    ]);
    expect(hasRichDraftTokens(draft.composer.richDraft)).toBe(true);
    expect(extractSkillsFromEditorStateJson("{invalid")).toEqual([]);

    // Depth bound mirrors MAX_RICH_PROMPT_SCAN_DEPTH (32): depth 32 extracts, depth 33 stops.
    const wrapAtDepth = (depth: number): string => {
      let node: Record<string, unknown> = {
        type: "skill-mention",
        name: "$depth-skill",
      };
      for (let i = 0; i < depth; i += 1) {
        node = { root: node };
      }
      return JSON.stringify(node);
    };
    expect(
      extractSkillsFromEditorStateJson(wrapAtDepth(MAX_RICH_PROMPT_SCAN_DEPTH)),
    ).toEqual([
      {
        name: "depth-skill",
        path: null,
        userInvocationOnly: false,
      },
    ]);
    expect(
      extractSkillsFromEditorStateJson(
        wrapAtDepth(MAX_RICH_PROMPT_SCAN_DEPTH + 1),
      ),
    ).toEqual([]);
  });
});
