/**
 * IPC coverage, pure model, timezone catalog/search bounds, breadcrumb navigation,
 * and SSR/render verification tests for local scheduled tasks.
 * Exercises all 7 `agent_*` scheduled-task commands and `pamu://scheduled-tasks-changed`
 * through `installFakeTauriBridge` for `CHECK_IPC_COVERAGE=1`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  MAX_RICH_PROMPT_SCAN_DEPTH,
  type ProviderCapabilities,
  type ProviderCatalogSnapshot,
  type ProviderInstanceConfig,
  SCHEDULED_TASKS_CHANGED_EVENT,
  type ScheduledTask,
  type ScheduledTaskRun,
  type Workspace,
} from "@pamu/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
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
import { buildInstanceProviderSettings } from "@/features/providers/providerDescriptorUi";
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
import {
  buildInitialScheduleDraft,
  saveScheduleDraft,
  useSchedulesController,
} from "@/features/schedules/useScheduleEditorState";
import {
  patchScheduledTaskInList,
  reconcilePendingToggles,
  scheduledTaskRunsQueryKey,
  subscribeScheduledTasksInvalidation,
} from "@/features/schedules/useSchedulesQueries";
import {
  applyScheduleWorkspaceSwitch,
  resolveScheduleWorkspaceDefaults,
  type ScheduleProviderInstanceEntry,
} from "@/features/shell/schedules/useScheduleComposerController";
import { TitleBar } from "@/features/shell/titlebar/TitleBar";
import i18n from "@/i18n";
import {
  hasRichDraftTokens,
  providerCatalogQueryKey,
  SCHEDULED_TASKS_QUERY_KEY,
  THREADS_QUERY_KEY,
  useNavigationStore,
  useSettingsStore,
  WORKSPACES_QUERY_KEY,
} from "@/state";
import { DEFAULT_DESKTOP_SETTINGS } from "@/state/settings/desktopSettingsModel";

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

function SchedulesControllerHarness({
  validateComposerBeforeSave,
  onCapture,
}: {
  validateComposerBeforeSave: () => Promise<string | null>;
  onCapture: (ctrl: ReturnType<typeof useSchedulesController>) => void;
}) {
  const ctrl = useSchedulesController({
    defaultWorkspaceId: "ws-1",
    defaultInstanceId: "claude",
    defaultModelId: null,
    defaultReasoningEffort: null,
    validateComposerBeforeSave,
  });
  onCapture(ctrl);
  return null;
}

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
    expect(listHtml).toContain("任务列表");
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
    expect(historyHtml).not.toContain("min-w-[600px]");

    // Run history header title dynamically switches between create, edit, and run history across locales.
    const editDraft = taskToEditorDraft(SAMPLE_TASK);
    const renderEditorHeading = (
      draftArg: typeof editDraft,
      activeTaskArg: ScheduledTask | null,
      detailTab: "config" | "history",
      runsArg: readonly ScheduledTaskRun[] = [],
    ) => {
      const html = renderToStaticMarkup(
        <I18nextProvider i18n={i18n}>
          <TooltipProvider delay={0}>
            <ScheduleEditorSection
              draft={draftArg}
              activeTask={activeTaskArg}
              editorNonce={1}
              detailTab={detailTab}
              runs={runsArg}
              runsLoading={false}
              formError={null}
              isDirty={false}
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
      return {
        html,
        h1: html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/)?.[1] ?? "",
      };
    };

    const longDetailRun: ScheduledTaskRun = {
      ...SAMPLE_RUN,
      id: "run-2",
      status: "failed",
      errorMessage:
        "Error: provider execution timed out while waiting for workspace lock after 120 seconds in /very/long/repository/path/that/should/truncate/cleanly",
    };

    await i18n.changeLanguage("zh-CN");
    expect(renderEditorHeading(onceDraft, null, "config").h1).toBe(
      "新建定时任务",
    );
    expect(renderEditorHeading(editDraft, SAMPLE_TASK, "config").h1).toBe(
      "编辑定时任务",
    );
    const zhHistory = renderEditorHeading(editDraft, SAMPLE_TASK, "history", [
      SAMPLE_RUN,
      longDetailRun,
    ]);
    expect(zhHistory.h1).toBe("运行记录");
    expect(zhHistory.html).not.toContain("编辑定时任务");
    expect(zhHistory.html).toContain("overflow-x-auto");
    expect(zhHistory.html).toContain("max-w-72");
    expect(zhHistory.html).toContain("decoration-dotted");
    expect(zhHistory.html).toContain("max-w-full");
    expect(zhHistory.html).not.toContain("max-w-sm");

    await i18n.changeLanguage("en-US");
    expect(renderEditorHeading(onceDraft, null, "config").h1).toBe(
      "New scheduled task",
    );
    expect(renderEditorHeading(editDraft, SAMPLE_TASK, "config").h1).toBe(
      "Edit scheduled task",
    );
    const enHistory = renderEditorHeading(editDraft, SAMPLE_TASK, "history", [
      SAMPLE_RUN,
      longDetailRun,
    ]);
    expect(enHistory.h1).toBe("Run history");
    expect(enHistory.html).not.toContain("Edit scheduled task");
    await i18n.changeLanguage("zh-CN");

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

  test("remembers permission mode and model per workspace across scheduled task creations, switches, edits, and retired models", async () => {
    const baseCapabilities: Pick<ProviderCapabilities, "modelCatalog"> = {
      modelCatalog: true,
    };
    const makeProviderEntry = (
      id: "claude" | "codex",
      capabilities: Pick<
        ProviderCapabilities,
        "modelCatalog"
      > = baseCapabilities,
    ): ScheduleProviderInstanceEntry => {
      const baseInstance = DEFAULT_DESKTOP_SETTINGS.providerInstances[id];
      if (!baseInstance) {
        throw new Error(`Missing default provider instance: ${id}`);
      }
      const instance: ProviderInstanceConfig = {
        ...baseInstance,
        enabled: true,
        lastPermissionMode: null,
        lastModelId: null,
        lastReasoningEffort: null,
      };
      return { instance, capabilities };
    };

    const claudeEntry = makeProviderEntry("claude");
    const codexEntry = makeProviderEntry("codex");
    const enabledInstances = [claudeEntry, codexEntry];

    const wsA: Workspace = {
      ...SAMPLE_WORKSPACE,
      id: "ws-a",
      name: "alpha",
      path: "/repo/alpha",
      defaultInstanceId: null,
      defaultModelId: null,
      defaultPermissionMode: null,
    };
    const wsB: Workspace = {
      ...SAMPLE_WORKSPACE,
      id: "ws-b",
      name: "beta",
      path: "/repo/beta",
      defaultInstanceId: "codex",
      defaultModelId: "gpt-5.4",
      defaultPermissionMode: "auto_edit",
    };
    const wsC: Workspace = {
      ...SAMPLE_WORKSPACE,
      id: "ws-c",
      name: "gamma",
      path: "/repo/gamma",
      defaultInstanceId: null,
      defaultModelId: null,
      defaultPermissionMode: null,
    };

    const prevSettings = useSettingsStore.getState().settings;
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_DESKTOP_SETTINGS,
        providerInstances: {
          claude: claudeEntry.instance,
          codex: codexEntry.instance,
        },
        workspaceReasoningEfforts: {},
      },
    });

    const fake = installFakeTauriBridge({
      handlers: {
        agent_update_workspace_defaults: () => null,
        shell_update_settings: () => useSettingsStore.getState().settings,
      },
    });
    restoreBridge = () => {
      fake.restore();
      useSettingsStore.setState({ settings: prevSettings });
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData<Workspace[]>(WORKSPACES_QUERY_KEY, [
      wsA,
      wsB,
      wsC,
    ]);

    const resolveDefaultsFromCache = (workspaceId: string | null) => {
      const cachedWorkspaces =
        queryClient.getQueryData<Workspace[]>(WORKSPACES_QUERY_KEY) ?? [];
      const ws = workspaceId
        ? (cachedWorkspaces.find((item) => item.id === workspaceId) ?? null)
        : null;
      return resolveScheduleWorkspaceDefaults({
        workspace: ws,
        fallbackInstance: claudeEntry,
        enabledInstances,
        settings: useSettingsStore.getState().settings,
        queryClient,
      });
    };

    // 1. Initial creation in unconfigured ws-a starts with safe fallback defaults.
    const firstDraft = buildInitialScheduleDraft(
      {
        defaultWorkspaceId: "ws-a",
        defaultInstanceId: "claude",
        defaultModelId: null,
        defaultReasoningEffort: null,
        resolveWorkspaceDefaults: resolveDefaultsFromCache,
      },
      undefined,
      i18n.t,
    );
    expect(firstDraft.composer.permissionMode).toBe("ask");
    expect(firstDraft.composer.modelId).toBeNull();

    // User selects Full Access + claude-opus-4-6 + high effort and creates the scheduled task.
    const createdTask: ScheduledTask = {
      ...SAMPLE_TASK,
      id: "task-created-1",
      workspaceId: "ws-a",
      workspaceName: "alpha",
      workspacePath: "/repo/alpha",
      title: "Nightly audit",
      prompt: "Audit repository",
      instanceId: "claude",
      permissionMode: "full_access",
      modelId: "claude-opus-4-6",
      reasoningEffort: "high",
    };
    const fakeMutations = {
      createMutation: {
        isPending: false,
        mutateAsync: async () => createdTask,
      },
      updateMutation: {
        isPending: false,
        mutateAsync: async () => createdTask,
      },
      toggleMutation: {
        isPending: false,
        mutateAsync: async () => createdTask,
      },
      deleteMutation: { isPending: false, mutateAsync: async () => {} },
      runNowMutation: {
        isPending: false,
        variables: undefined,
        mutateAsync: async () => "run-1",
      },
    } as unknown as Parameters<typeof saveScheduleDraft>[0]["mutations"];

    const createResult = await saveScheduleDraft({
      editorDraft: {
        ...firstDraft,
        title: "Nightly audit",
        composer: {
          ...firstDraft.composer,
          prompt: "Audit repository",
          permissionMode: "full_access",
          modelId: "claude-opus-4-6",
          reasoningEffort: "high",
        },
      },
      mutations: fakeMutations,
      queryClient,
      t: i18n.t,
    });
    expect(createResult.ok).toBe(true);

    // Persisted workspace defaults via IPC and updated React Query cache immediately.
    const defaultsInvokes = fake.invokes.filter(
      (entry) => entry.command === "agent_update_workspace_defaults",
    );
    expect(defaultsInvokes).toHaveLength(1);
    expect(defaultsInvokes[0]?.args).toEqual({
      workspaceId: "ws-a",
      defaultInstanceId: "claude",
      defaultModelId: "claude-opus-4-6",
      defaultPermissionMode: "full_access",
    });

    // Opening a subsequent new scheduled task in ws-a prefills Full Access + claude-opus-4-6 + high.
    const secondDraft = buildInitialScheduleDraft(
      {
        defaultWorkspaceId: "ws-a",
        defaultInstanceId: "claude",
        defaultModelId: null,
        defaultReasoningEffort: null,
        resolveWorkspaceDefaults: resolveDefaultsFromCache,
      },
      undefined,
      i18n.t,
    );
    expect(secondDraft.composer.permissionMode).toBe("full_access");
    expect(secondDraft.composer.modelId).toBe("claude-opus-4-6");
    expect(secondDraft.composer.reasoningEffort).toBe("high");

    // 2. Switching working directories during creation updates defaults to that directory's preferences
    //    or safe fallback defaults (never leaking full_access into unconfigured workspaces).
    const cachedAfterCreate =
      queryClient.getQueryData<Workspace[]>(WORKSPACES_QUERY_KEY) ?? [];
    const switchedToB = applyScheduleWorkspaceSwitch({
      value: secondDraft.composer,
      isEditing: false,
      workspaceId: "ws-b",
      workspaces: cachedAfterCreate,
      fallbackInstance: claudeEntry,
      enabledInstances,
      settings: useSettingsStore.getState().settings,
      queryClient,
    });
    expect(switchedToB.workspaceId).toBe("ws-b");
    expect(switchedToB.instanceId).toBe("codex");
    expect(switchedToB.permissionMode).toBe("auto_edit");
    expect(switchedToB.modelId).toBe("gpt-5.4");

    const switchedToC = applyScheduleWorkspaceSwitch({
      value: secondDraft.composer,
      isEditing: false,
      workspaceId: "ws-c",
      workspaces: cachedAfterCreate,
      fallbackInstance: claudeEntry,
      enabledInstances,
      settings: useSettingsStore.getState().settings,
      queryClient,
    });
    expect(switchedToC.workspaceId).toBe("ws-c");
    expect(switchedToC.permissionMode).toBe("ask");

    const switchedBackToA = applyScheduleWorkspaceSwitch({
      value: switchedToB,
      isEditing: false,
      workspaceId: "ws-a",
      workspaces: cachedAfterCreate,
      fallbackInstance: codexEntry,
      enabledInstances,
      settings: useSettingsStore.getState().settings,
      queryClient,
    });
    expect(switchedBackToA.workspaceId).toBe("ws-a");
    expect(switchedBackToA.instanceId).toBe("claude");
    expect(switchedBackToA.permissionMode).toBe("full_access");
    expect(switchedBackToA.modelId).toBe("claude-opus-4-6");

    // 3. Editing an existing scheduled task preserves its own saved permission mode and model,
    //    even across workspace switches, and saving edits does not overwrite workspace defaults.
    const existingTask: ScheduledTask = {
      ...SAMPLE_TASK,
      id: "task-existing",
      workspaceId: "ws-a",
      instanceId: "claude",
      permissionMode: "read_only",
      modelId: "claude-haiku-4-5",
      reasoningEffort: "low",
    };
    const editDraft = taskToEditorDraft(existingTask);
    expect(editDraft.composer.permissionMode).toBe("read_only");
    expect(editDraft.composer.modelId).toBe("claude-haiku-4-5");
    expect(editDraft.composer.reasoningEffort).toBe("low");

    const editSwitchedWorkspace = applyScheduleWorkspaceSwitch({
      value: editDraft.composer,
      isEditing: true,
      workspaceId: "ws-b",
      workspaces: cachedAfterCreate,
      fallbackInstance: claudeEntry,
      enabledInstances,
      settings: useSettingsStore.getState().settings,
      queryClient,
    });
    expect(editSwitchedWorkspace.workspaceId).toBe("ws-b");
    expect(editSwitchedWorkspace.instanceId).toBe("claude");
    expect(editSwitchedWorkspace.permissionMode).toBe("read_only");
    expect(editSwitchedWorkspace.modelId).toBe("claude-haiku-4-5");
    expect(editSwitchedWorkspace.reasoningEffort).toBe("low");

    const invokeCountBeforeEditSave = fake.invokes.filter(
      (entry) => entry.command === "agent_update_workspace_defaults",
    ).length;
    const editSaveResult = await saveScheduleDraft({
      editorDraft: { ...editDraft, title: "Updated existing task" },
      mutations: fakeMutations,
      queryClient,
      t: i18n.t,
    });
    expect(editSaveResult.ok).toBe(true);
    expect(
      fake.invokes.filter(
        (entry) => entry.command === "agent_update_workspace_defaults",
      ).length,
    ).toBe(invokeCountBeforeEditSave);

    // 4. Previously saved model that is no longer in the provider's model list falls back cleanly to default.
    const wsRetired: Workspace = {
      ...wsA,
      id: "ws-retired",
      path: "/repo/retired",
      defaultInstanceId: "claude",
      defaultModelId: "claude-3-5-retired",
      defaultPermissionMode: "full_access",
    };
    const claudeLaunchSpec = buildInstanceProviderSettings(
      claudeEntry.instance,
    );
    queryClient.setQueryData<ProviderCatalogSnapshot>(
      providerCatalogQueryKey(claudeLaunchSpec, wsRetired.path),
      {
        models: [
          {
            id: "claude-sonnet-4-5",
            displayName: "Claude Sonnet 4.5",
            description: null,
            effortLevels: ["low", "medium", "high"],
            defaultEffort: "medium",
            supportsVision: false,
            contextWindow: null,
          },
        ],
        slashCommands: [],
        fetchedAt: Date.now(),
        stale: false,
        error: null,
      },
    );
    const retiredPreset = resolveScheduleWorkspaceDefaults({
      workspace: wsRetired,
      fallbackInstance: claudeEntry,
      enabledInstances,
      settings: {
        ...useSettingsStore.getState().settings,
        providerInstances: {
          claude: { ...claudeEntry.instance, lastModelId: "also-retired" },
          codex: codexEntry.instance,
        },
        workspaceReasoningEfforts: {
          "ws-retired:claude": "high",
        },
      },
      queryClient,
    });
    expect(retiredPreset.permissionMode).toBe("full_access");
    expect(retiredPreset.modelId).toBeNull();
    expect(retiredPreset.reasoningEffort).toBeNull();

    // Provider without model catalog support also falls back cleanly to null model/effort.
    const noCatalogEntry = makeProviderEntry("claude", {
      ...baseCapabilities,
      modelCatalog: false,
    });
    const noCatalogPreset = resolveScheduleWorkspaceDefaults({
      workspace: wsRetired,
      fallbackInstance: noCatalogEntry,
      enabledInstances: [noCatalogEntry],
      settings: useSettingsStore.getState().settings,
      queryClient,
    });
    expect(noCatalogPreset.permissionMode).toBe("full_access");
    expect(noCatalogPreset.modelId).toBeNull();
    expect(noCatalogPreset.reasoningEffort).toBeNull();
  });

  test("invalidates scheduled tasks, run history, and active sidebar threads on scheduled-tasks-changed events", async () => {
    const fake = installFakeTauriBridge();
    restoreBridge = fake.restore;

    const invalidatedKeys: unknown[] = [];
    const fakeClient = {
      invalidateQueries: async (filters?: { queryKey?: unknown }) => {
        invalidatedKeys.push(filters?.queryKey);
      },
    };
    const dispose = subscribeScheduledTasksInvalidation(fakeClient);
    try {
      await Promise.resolve();
      fake.emit(SCHEDULED_TASKS_CHANGED_EVENT, { taskId: "task-1" });
      expect(invalidatedKeys).toEqual([
        SCHEDULED_TASKS_QUERY_KEY,
        THREADS_QUERY_KEY,
        scheduledTaskRunsQueryKey("task-1"),
      ]);

      invalidatedKeys.length = 0;
      fake.emit(SCHEDULED_TASKS_CHANGED_EVENT, { taskId: null });
      expect(invalidatedKeys).toEqual([
        SCHEDULED_TASKS_QUERY_KEY,
        THREADS_QUERY_KEY,
        ["scheduled-task-runs"],
      ]);

      invalidatedKeys.length = 0;
      dispose();
      fake.emit(SCHEDULED_TASKS_CHANGED_EVENT, { taskId: "task-1" });
      expect(invalidatedKeys).toEqual([]);
    } finally {
      dispose();
    }
  });

  test("patches and reconciles per-item toggles without disturbing sibling task references, order, or switch state", async () => {
    await i18n.changeLanguage("zh-CN");
    const taskA: ScheduledTask = {
      ...SAMPLE_TASK,
      id: "task-a",
      title: "Task A",
      enabled: true,
    };
    const taskB: ScheduledTask = {
      ...SAMPLE_TASK,
      id: "task-b",
      title: "Task B",
      enabled: true,
    };
    const taskC: ScheduledTask = {
      ...SAMPLE_TASK,
      id: "task-c",
      title: "Task C",
      enabled: false,
    };
    const initial = [taskA, taskB, taskC];

    // Optimistic per-item toggle updates only the targeted item and preserves exact references for siblings.
    const pendingAB = new Map<string, boolean>([
      ["task-a", false],
      ["task-b", false],
    ]);
    const reconciled = reconcilePendingToggles(initial, pendingAB);
    expect(reconciled.map((task) => task.id)).toEqual([
      "task-a",
      "task-b",
      "task-c",
    ]);
    expect(reconciled[0]?.enabled).toBe(false);
    expect(reconciled[1]?.enabled).toBe(false);
    expect(reconciled[2]).toBe(taskC);

    // When task-a completes and a concurrent refetch returns stale enabled=true for task-b,
    // task-b retains its in-flight enabled=false intent without flickering back to true.
    const serverTaskA: ScheduledTask = {
      ...taskA,
      enabled: false,
      nextRunAt: null,
      updatedAt: 1_700_005_000_000,
    };
    const patchedAfterA = patchScheduledTaskInList(initial, serverTaskA);
    expect(patchedAfterA?.map((task) => task.id)).toEqual([
      "task-a",
      "task-b",
      "task-c",
    ]);
    expect(patchedAfterA?.[0]).toBe(serverTaskA);
    expect(patchedAfterA?.[1]).toBe(taskB);
    expect(patchedAfterA?.[2]).toBe(taskC);

    const pendingOnlyB = new Map<string, boolean>([["task-b", false]]);
    const afterStaleRefetch = reconcilePendingToggles(
      [serverTaskA, taskB, taskC],
      pendingOnlyB,
    );
    expect(afterStaleRefetch[0]).toBe(serverTaskA);
    expect(afterStaleRefetch[1]?.enabled).toBe(false);
    expect(afterStaleRefetch[2]).toBe(taskC);

    // Clearing task-b's pending intent on error rolls back only task-b while keeping task-a's settled state.
    const afterRollbackB = reconcilePendingToggles(
      [serverTaskA, taskB, taskC],
      new Map(),
    );
    expect(afterRollbackB[0]).toBe(serverTaskA);
    expect(afterRollbackB[1]).toBe(taskB);
    expect(afterRollbackB[1]?.enabled).toBe(true);
    expect(afterRollbackB[2]).toBe(taskC);

    // Per-item togglingTaskIds disables only the targeted row's switch while sibling switches stay interactive.
    const listHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider delay={0}>
          <SchedulesListSection
            tasks={reconciled}
            filteredTasks={reconciled}
            enabledCount={0}
            workspaces={[SAMPLE_WORKSPACE]}
            loading={false}
            refreshing={false}
            showCloseToTrayWarning={false}
            searchQuery=""
            workspaceFilter="all"
            statusFilter="all"
            runningTaskId={null}
            togglingTaskIds={new Set(["task-a"])}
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
    const switchTags =
      listHtml.match(/<span[^>]*data-testid="schedule-toggle-switch"[^>]*>/g) ??
      listHtml.match(
        /<button[^>]*data-testid="schedule-toggle-switch"[^>]*>/g,
      ) ??
      [];
    expect(switchTags.length).toBe(3);
    expect(switchTags[0]).toContain('data-disabled=""');
    expect(switchTags[1]).not.toContain('data-disabled=""');
    expect(switchTags[2]).not.toContain('data-disabled=""');
  });

  test("reflects persisted lastRunStatus=running in list row and disables Run Now even when runningTaskId is null", async () => {
    await i18n.changeLanguage("en-US");
    const runningTask: ScheduledTask = {
      ...SAMPLE_TASK,
      id: "task-running",
      title: "Active audit",
      lastRunStatus: "running",
    };
    const idleTask: ScheduledTask = {
      ...SAMPLE_TASK,
      id: "task-idle",
      title: "Idle audit",
      lastRunStatus: "succeeded",
    };
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider delay={0}>
          <SchedulesListSection
            tasks={[runningTask, idleTask]}
            filteredTasks={[runningTask, idleTask]}
            enabledCount={2}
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
    const runButtons =
      html.match(/<button[^>]*data-testid="schedule-run-now-button"[^>]*>/g) ??
      [];
    expect(runButtons).toHaveLength(2);
    expect(runButtons[0]).toMatch(/\sdisabled(?:=""|\s|>)/);
    expect(runButtons[1]).not.toMatch(/\sdisabled(?:=""|\s|>)/);
    expect(html).toContain("Running");
  });

  test("displays gateOutput preview and errorMessage alongside skipReason in ScheduleRunHistoryCard", async () => {
    await i18n.changeLanguage("en-US");
    const skippedProviderRun: ScheduledTaskRun = {
      ...SAMPLE_RUN,
      id: "run-skip-provider",
      status: "skipped",
      skipReason: "provider_unavailable",
      gateExitCode: null,
      gateOutput: null,
      errorMessage: "Provider instance (claude) is disabled",
      threadId: null,
      turnId: null,
    };
    const skippedGateRun: ScheduledTaskRun = {
      ...SAMPLE_RUN,
      id: "run-skip-gate",
      status: "skipped",
      skipReason: "gate_exit_non_zero",
      gateExitCode: 2,
      gateOutput: "M src/main.rs\nworking tree has uncommitted changes",
      errorMessage: "Pre-check command returned a non-zero exit status",
      threadId: null,
      turnId: null,
    };
    const failedSetupRun: ScheduledTaskRun = {
      ...SAMPLE_RUN,
      id: "run-fail-setup",
      status: "failed",
      skipReason: null,
      gateExitCode: 17,
      gateOutput: "setup-step-1\nmissing lockfile",
      errorMessage: "Worktree setup hook exited with status 17",
      threadId: null,
      turnId: null,
    };

    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ScheduleRunHistoryCard
          runs={[skippedProviderRun, skippedGateRun, failedSetupRun]}
          loading={false}
          workspaceId="ws-1"
          onOpenThread={() => {}}
        />
      </I18nextProvider>,
    );

    // Skipped runs must surface both skipReason label and specific errorMessage.
    expect(html).toContain("Agent unavailable");
    expect(html).toContain("Provider instance (claude) is disabled");
    expect(html).toContain("Pre-check exited non-zero");
    expect(html).toContain("exit 2");
    expect(html).toContain("Pre-check command returned a non-zero exit status");
    // Gate and worktree setup command output must be surfaced cleanly.
    expect(html).toContain("schedules-run-gate-output-preview");
    expect(html).toContain("M src/main.rs");
    expect(html).toContain("setup-step-1");
    expect(html).toContain("Worktree setup hook exited with status 17");
  });

  test("deleting the currently edited task clears transient editor state and discards stale in-flight saves", async () => {
    await i18n.changeLanguage("en-US");
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const prevDocument = Object.getOwnPropertyDescriptor(
      globalThis,
      "document",
    );
    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT;

    const ownerDocument = {
      nodeType: 9,
      defaultView: null,
      activeElement: null,
      addEventListener() {},
      removeEventListener() {},
    };
    const container = {
      nodeType: 1,
      tagName: "DIV",
      nodeName: "DIV",
      ownerDocument,
      childNodes: [],
      firstChild: null,
      lastChild: null,
      textContent: "",
      appendChild() {},
      removeChild() {},
      insertBefore() {},
      addEventListener() {},
      removeEventListener() {},
    } as unknown as Element;

    Object.defineProperty(globalThis, "window", {
      value: { event: undefined, HTMLIFrameElement: class {} },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: ownerDocument,
      configurable: true,
      writable: true,
    });
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;

    let tasksOnHost: ScheduledTask[] = [SAMPLE_TASK];
    const fake = installFakeTauriBridge({
      handlers: {
        agent_list_scheduled_tasks: () => [...tasksOnHost],
        agent_list_scheduled_task_runs: () => [],
        agent_delete_scheduled_task: () => {
          tasksOnHost = [];
          return true;
        },
        agent_update_scheduled_task: () => SAMPLE_TASK,
      },
    });
    restoreBridge = fake.restore;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData<ScheduledTask[]>(SCHEDULED_TASKS_QUERY_KEY, [
      SAMPLE_TASK,
    ]);

    let resolveValidation: ((value: string | null) => void) | null = null;
    let latestCtrl: ReturnType<typeof useSchedulesController> | null = null;
    const validateComposerBeforeSave = () =>
      new Promise<string | null>((resolve) => {
        resolveValidation = resolve;
      });
    const captureController = (
      ctrl: ReturnType<typeof useSchedulesController>,
    ) => {
      latestCtrl = ctrl;
    };

    let root: Root | null = null;
    try {
      root = createRoot(container);
      await act(async () => {
        root?.render(
          <QueryClientProvider client={queryClient}>
            <I18nextProvider i18n={i18n}>
              <SchedulesControllerHarness
                validateComposerBeforeSave={validateComposerBeforeSave}
                onCapture={captureController}
              />
            </I18nextProvider>
          </QueryClientProvider>,
        );
      });

      const getCtrl = () => {
        if (!latestCtrl) throw new Error("controller not mounted");
        return latestCtrl;
      };

      // Open task for edit on history tab, set a formError, and kick off an in-flight save.
      await act(async () => {
        getCtrl().openEdit(SAMPLE_TASK, "history");
      });
      await act(async () => {
        getCtrl().setFormError("stale validation error");
        getCtrl().setPendingDelete(SAMPLE_TASK);
      });
      let savePromise: Promise<void> | undefined;
      await act(async () => {
        savePromise = getCtrl().handleSave();
      });
      expect(getCtrl().saving).toBe(true);
      expect(getCtrl().detailTab).toBe("history");

      // Delete the currently edited task while save validation is still pending.
      await act(async () => {
        await getCtrl().handleConfirmDelete();
      });

      expect(getCtrl().editorDraft).toBeNull();
      expect(getCtrl().formError).toBeNull();
      expect(getCtrl().saving).toBe(false);
      expect(getCtrl().detailTab).toBe("config");

      // When the stale in-flight save resolves, it must be ignored and never reopen or set errors.
      await act(async () => {
        resolveValidation?.("late stale error");
        await savePromise;
      });
      expect(getCtrl().editorDraft).toBeNull();
      expect(getCtrl().formError).toBeNull();
      expect(getCtrl().saving).toBe(false);
    } finally {
      await act(async () => {
        root?.unmount();
      });
      (
        globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
      ).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
      if (prevWindow) {
        Object.defineProperty(globalThis, "window", prevWindow);
      } else {
        delete (globalThis as { window?: unknown }).window;
      }
      if (prevDocument) {
        Object.defineProperty(globalThis, "document", prevDocument);
      } else {
        delete (globalThis as { document?: unknown }).document;
      }
    }
  });
});
