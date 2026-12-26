/**
 * Pure schedule formatting, next-run estimation, filter helpers, form draft conversion,
 * dirty checks, and starter template definitions for `features/schedules`.
 */

import {
  MIN_SCHEDULE_INTERVAL_MS,
  type PermissionMode,
  type ScheduledTask,
  type ScheduledTaskDestinationMode,
  type ScheduledTaskRun,
  type ScheduledTaskSkipReason,
  type ScheduledTaskWorktreeConfig,
  type TaskSchedule,
  type WorkspaceReference,
} from "@pamu/contracts";
import type { TFunction } from "i18next";

export type ScheduleStatusFilter = "all" | "active" | "paused";
export type ScheduleModeTab = "fixed_time" | "interval" | "once";
export type IntervalUnit = "minutes" | "hours" | "days";
export type ScheduleDetailTab = "config" | "history";

export interface ScheduleRichDraft {
  editorStateJson: string | null;
  references: WorkspaceReference[];
}

export interface SchedulePromptComposerValue {
  workspaceId: string | null;
  worktreeConfig: ScheduledTaskWorktreeConfig;
  instanceId: string;
  permissionMode: PermissionMode;
  modelId: string | null;
  reasoningEffort: string | null;
  prompt: string;
  richDraft: ScheduleRichDraft | null;
}

export interface SchedulePromptComposerProps {
  editorKey: string;
  value: SchedulePromptComposerValue;
  placeholder: string;
  ariaLabel: string;
  disabled: boolean;
  errorMessage: string | null;
  onDismissError: () => void;
  onChange: (next: SchedulePromptComposerValue) => void;
}

export interface ScheduleEditorDraft {
  id: string | null;
  title: string;
  enabled: boolean;
  composer: SchedulePromptComposerValue;
  mode: ScheduleModeTab;
  timeOfDay: string;
  weekdays: number[];
  timezone: string | null;
  intervalValue: number;
  intervalUnit: IntervalUnit;
  initialIntervalEveryMs: number | null;
  initialIntervalAnchorMs: number | null;
  onceLocal: string;
  destinationMode: ScheduledTaskDestinationMode;
  gateCommand: string;
}

export interface ScheduleTemplateSpec {
  id: string;
  titleKey:
    | "schedules.templateMorningTitle"
    | "schedules.templateRiskTitle"
    | "schedules.templateReleaseTitle"
    | "schedules.templateDocsTitle";
  descKey:
    | "schedules.templateMorningDesc"
    | "schedules.templateRiskDesc"
    | "schedules.templateReleaseDesc"
    | "schedules.templateDocsDesc";
  promptKey:
    | "schedules.templateMorningPrompt"
    | "schedules.templateRiskPrompt"
    | "schedules.templateReleasePrompt"
    | "schedules.templateDocsPrompt";
  timeOfDay: string;
  weekdays: number[];
  gateCommand: string;
}

export const SCHEDULE_TEMPLATES: readonly ScheduleTemplateSpec[] = [
  {
    id: "morning",
    titleKey: "schedules.templateMorningTitle",
    descKey: "schedules.templateMorningDesc",
    promptKey: "schedules.templateMorningPrompt",
    timeOfDay: "09:00",
    weekdays: [1, 2, 3, 4, 5],
    gateCommand: "",
  },
  {
    id: "risk",
    titleKey: "schedules.templateRiskTitle",
    descKey: "schedules.templateRiskDesc",
    promptKey: "schedules.templateRiskPrompt",
    timeOfDay: "18:00",
    weekdays: [1, 2, 3, 4, 5, 6, 7],
    gateCommand: "",
  },
  {
    id: "release",
    titleKey: "schedules.templateReleaseTitle",
    descKey: "schedules.templateReleaseDesc",
    promptKey: "schedules.templateReleasePrompt",
    timeOfDay: "17:00",
    weekdays: [5],
    gateCommand: "",
  },
  {
    id: "docs",
    titleKey: "schedules.templateDocsTitle",
    descKey: "schedules.templateDocsDesc",
    promptKey: "schedules.templateDocsPrompt",
    timeOfDay: "15:00",
    weekdays: [3],
    gateCommand: "",
  },
];

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

const WEEKDAY_LABEL_KEYS = {
  1: "schedules.weekdayMon",
  2: "schedules.weekdayTue",
  3: "schedules.weekdayWed",
  4: "schedules.weekdayThu",
  5: "schedules.weekdayFri",
  6: "schedules.weekdaySat",
  7: "schedules.weekdaySun",
} as const;

// Zero-pads a two-digit calendar or clock number.
function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

// Formats a local `Date` as an HTML `datetime-local` input string (`YYYY-MM-DDTHH:mm`).
export function formatLocalDateTimeInput(epochMs: number): string {
  const d = new Date(epochMs);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

// Formats a timestamp in compact locale-aware month/day/clock form.
export function formatScheduleTimestamp(
  epochMs: number,
  locale: string,
): string {
  return new Intl.DateTimeFormat(locale, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(epochMs));
}

// Formats a `TaskSchedule` into a single concise localized summary string.
export function formatScheduleSummary(
  schedule: TaskSchedule,
  locale: string,
  t: TFunction,
): string {
  if (schedule.kind === "once") {
    return t("schedules.summaryOnce", {
      time: formatScheduleTimestamp(schedule.runAtMs, locale),
    });
  }
  if (schedule.kind === "interval") {
    if (schedule.everyMs % DAY_MS === 0) {
      return t("schedules.summaryIntervalDays", {
        value: schedule.everyMs / DAY_MS,
      });
    }
    if (schedule.everyMs % HOUR_MS === 0) {
      return t("schedules.summaryIntervalHours", {
        value: schedule.everyMs / HOUR_MS,
      });
    }
    return t("schedules.summaryIntervalMinutes", {
      value: Math.max(1, Math.round(schedule.everyMs / MINUTE_MS)),
    });
  }
  const time = `${pad2(schedule.hour)}:${pad2(schedule.minute)}`;
  const sorted = [...schedule.weekdays].sort((a, b) => a - b);
  if (sorted.length === 7) return t("schedules.summaryEveryDay", { time });
  if (sorted.length === 5 && sorted.every((d, i) => d === i + 1)) {
    return t("schedules.summaryWeekdays", { time });
  }
  const days = sorted
    .map((day) => {
      const key =
        WEEKDAY_LABEL_KEYS[day as keyof typeof WEEKDAY_LABEL_KEYS] ??
        "schedules.weekdayMon";
      return t(key);
    })
    .join(" ");
  return t("schedules.summaryWeekly", { days, time });
}

// Maps an optional skip reason enum to its plain consumer label.
export function formatSkipReason(
  reason: ScheduledTaskSkipReason,
  t: TFunction,
): string {
  switch (reason) {
    case "missed_window":
      return t("schedules.skipMissedWindow");
    case "gate_exit_non_zero":
      return t("schedules.skipGateExitNonZero");
    case "thread_busy":
      return t("schedules.skipThreadBusy");
    case "workspace_unavailable":
      return t("schedules.skipWorkspaceUnavailable");
    case "provider_unavailable":
      return t("schedules.skipProviderUnavailable");
  }
}

// Filters scheduled tasks by keyword, workspace ID, and active/paused status.
export function filterScheduledTasks(
  tasks: readonly ScheduledTask[],
  query: string,
  workspaceId: string,
  statusFilter: ScheduleStatusFilter,
): ScheduledTask[] {
  const needle = query.trim().toLowerCase();
  return tasks.filter((task) => {
    if (workspaceId !== "all" && task.workspaceId !== workspaceId) return false;
    if (statusFilter === "active" && !task.enabled) return false;
    if (statusFilter === "paused" && task.enabled) return false;
    if (!needle) return true;
    return (
      task.title.toLowerCase().includes(needle) ||
      task.prompt.toLowerCase().includes(needle) ||
      task.workspaceName.toLowerCase().includes(needle)
    );
  });
}

// Converts an interval value and unit into milliseconds.
export function intervalToMs(value: number, unit: IntervalUnit): number {
  const safe = Math.max(1, Math.floor(value));
  if (unit === "days") return safe * DAY_MS;
  if (unit === "hours") return safe * HOUR_MS;
  return safe * MINUTE_MS;
}

// Builds a new blank or template-prefilled editor draft.
export function createBlankEditorDraft(defaults: {
  workspaceId: string | null;
  instanceId: string;
  permissionMode: PermissionMode;
  modelId: string | null;
  reasoningEffort: string | null;
  template?: {
    title: string;
    prompt: string;
    timeOfDay: string;
    weekdays: number[];
    gateCommand: string;
  };
}): ScheduleEditorDraft {
  const nowMs = Date.now();
  const onceDefaultMs = nowMs + HOUR_MS;
  return {
    id: null,
    title: defaults.template?.title ?? "",
    enabled: true,
    composer: {
      workspaceId: defaults.workspaceId,
      worktreeConfig: { mode: "workspace_root" },
      instanceId: defaults.instanceId,
      permissionMode: defaults.permissionMode,
      modelId: defaults.modelId,
      reasoningEffort: defaults.reasoningEffort,
      prompt: defaults.template?.prompt ?? "",
      richDraft: null,
    },
    mode: "fixed_time",
    timeOfDay: defaults.template?.timeOfDay ?? "09:00",
    weekdays: defaults.template
      ? [...defaults.template.weekdays]
      : [1, 2, 3, 4, 5],
    timezone: null,
    intervalValue: 60,
    intervalUnit: "minutes",
    initialIntervalEveryMs: null,
    initialIntervalAnchorMs: null,
    onceLocal: formatLocalDateTimeInput(onceDefaultMs),
    destinationMode: "fresh_session",
    gateCommand: defaults.template?.gateCommand ?? "",
  };
}

// Converts an existing persisted `ScheduledTask` into an editable draft state.
export function taskToEditorDraft(task: ScheduledTask): ScheduleEditorDraft {
  let mode: ScheduleModeTab = "fixed_time";
  let timeOfDay = "09:00";
  let weekdays = [1, 2, 3, 4, 5];
  let timezone: string | null = null;
  let intervalValue = 60;
  let intervalUnit: IntervalUnit = "minutes";
  let initialIntervalEveryMs: number | null = null;
  let initialIntervalAnchorMs: number | null = null;
  let onceLocal = formatLocalDateTimeInput(Date.now() + HOUR_MS);

  if (task.schedule.kind === "fixed_time") {
    mode = "fixed_time";
    timeOfDay = `${pad2(task.schedule.hour)}:${pad2(task.schedule.minute)}`;
    weekdays = [...task.schedule.weekdays];
    timezone = task.schedule.timezone;
  } else if (task.schedule.kind === "interval") {
    mode = "interval";
    initialIntervalEveryMs = task.schedule.everyMs;
    initialIntervalAnchorMs = task.schedule.anchorMs;
    if (task.schedule.everyMs % DAY_MS === 0) {
      intervalUnit = "days";
      intervalValue = task.schedule.everyMs / DAY_MS;
    } else if (task.schedule.everyMs % HOUR_MS === 0) {
      intervalUnit = "hours";
      intervalValue = task.schedule.everyMs / HOUR_MS;
    } else {
      intervalUnit = "minutes";
      intervalValue = Math.max(
        1,
        Math.round(task.schedule.everyMs / MINUTE_MS),
      );
    }
  } else {
    mode = "once";
    onceLocal = formatLocalDateTimeInput(task.schedule.runAtMs);
  }

  return {
    id: task.id,
    title: task.title,
    enabled: task.enabled,
    composer: {
      workspaceId: task.workspaceId,
      worktreeConfig: task.worktreeConfig,
      instanceId: task.instanceId,
      permissionMode: task.permissionMode,
      modelId: task.modelId,
      reasoningEffort: task.reasoningEffort,
      prompt: task.prompt,
      richDraft: {
        editorStateJson: task.richPromptJson,
        references: task.references,
      },
    },
    mode,
    timeOfDay,
    weekdays,
    timezone,
    intervalValue,
    intervalUnit,
    initialIntervalEveryMs,
    initialIntervalAnchorMs,
    onceLocal,
    destinationMode: task.destinationMode,
    gateCommand: task.gateCommand ?? "",
  };
}

// Parses and validates a form draft into a `TaskSchedule`, returning a translation key on failure.
export function buildScheduleFromDraft(
  draft: ScheduleEditorDraft,
  nowMs: number,
):
  | { ok: true; schedule: TaskSchedule }
  | {
      ok: false;
      errorKey:
        | "schedules.validationWeekdaysRequired"
        | "schedules.validationOnceFuture"
        | "schedules.validationIntervalMin";
    } {
  if (draft.mode === "fixed_time") {
    if (draft.weekdays.length === 0) {
      return { ok: false, errorKey: "schedules.validationWeekdaysRequired" };
    }
    const [rawH = "9", rawM = "0"] = draft.timeOfDay.split(":");
    const hour = Math.max(0, Math.min(23, Number.parseInt(rawH, 10) || 0));
    const minute = Math.max(0, Math.min(59, Number.parseInt(rawM, 10) || 0));
    return {
      ok: true,
      schedule: {
        kind: "fixed_time",
        hour,
        minute,
        weekdays: [...new Set(draft.weekdays)].sort((a, b) => a - b),
        timezone: draft.timezone,
      },
    };
  }
  if (draft.mode === "interval") {
    const everyMs = intervalToMs(draft.intervalValue, draft.intervalUnit);
    if (everyMs < MIN_SCHEDULE_INTERVAL_MS) {
      return { ok: false, errorKey: "schedules.validationIntervalMin" };
    }
    const preservedAnchor =
      draft.initialIntervalEveryMs === everyMs &&
      draft.initialIntervalAnchorMs !== null
        ? draft.initialIntervalAnchorMs
        : nowMs;
    return {
      ok: true,
      schedule: {
        kind: "interval",
        everyMs,
        anchorMs: preservedAnchor,
      },
    };
  }
  const parsedMs = new Date(draft.onceLocal).getTime();
  if (!Number.isFinite(parsedMs) || (draft.enabled && parsedMs <= nowMs)) {
    return { ok: false, errorKey: "schedules.validationOnceFuture" };
  }
  return {
    ok: true,
    schedule: {
      kind: "once",
      runAtMs: parsedMs,
    },
  };
}

export const SYSTEM_TIMEZONE_OPTION = "__local__";

const COMMON_IANA_TIMEZONES = [
  "UTC",
  "Asia/Shanghai",
  "Asia/Tokyo",
  "Asia/Singapore",
  "Europe/London",
  "Europe/Berlin",
  "America/New_York",
  "America/Chicago",
  "America/Los_Angeles",
] as const;

// Builds deduplicated timezone selector options preserving any locked custom IANA zone.
export function buildTimezoneSelectOptions(
  currentTimezone: string | null,
  systemLabel: string,
): Array<{ value: string; label: string }> {
  const seen = new Set<string>();
  const options: Array<{ value: string; label: string }> = [
    { value: SYSTEM_TIMEZONE_OPTION, label: systemLabel },
  ];
  const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const candidates = [
    ...(localZone ? [localZone] : []),
    ...COMMON_IANA_TIMEZONES,
    ...(currentTimezone ? [currentTimezone] : []),
  ];
  for (const zone of candidates) {
    if (!seen.has(zone)) {
      seen.add(zone);
      options.push({ value: zone, label: zone });
    }
  }
  return options;
}

const WEEKDAY_SHORT_TO_ISO: Readonly<Record<string, number>> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

// Evaluates the next matching `FixedTime` slot inside an explicit IANA timezone using `Intl.DateTimeFormat`.
function previewFixedTimeInTimezone(
  hour: number,
  minute: number,
  weekdays: readonly number[],
  timeZone: string,
  nowMs: number,
): number | null {
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    const readParts = (ms: number) => {
      const parts = formatter.formatToParts(new Date(ms));
      const map: Record<string, string> = {};
      for (const part of parts) {
        map[part.type] = part.value;
      }
      const parsedHour = Number.parseInt(map.hour ?? "0", 10);
      return {
        isoDay: WEEKDAY_SHORT_TO_ISO[map.weekday ?? ""] ?? 0,
        hour: parsedHour === 24 ? 0 : parsedHour,
        minute: Number.parseInt(map.minute ?? "0", 10),
      };
    };
    // Step minute-aligned from the next minute across at most 9 days (12,960 mins) for DST accuracy.
    const startMs = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
    const targetDaySet = new Set(weekdays);
    for (let offsetMin = 0; offsetMin < 9 * 24 * 60; offsetMin += 1) {
      const candidateMs = startMs + offsetMin * MINUTE_MS;
      const p = readParts(candidateMs);
      if (
        targetDaySet.has(p.isoDay) &&
        p.hour === hour &&
        p.minute === minute
      ) {
        return candidateMs;
      }
    }
    return null;
  } catch {
    return null;
  }
}

// Estimates the next trigger epoch ms locally or within the task's locked IANA timezone.
export function previewNextRunMs(
  draft: ScheduleEditorDraft,
  nowMs: number,
): number | null {
  const built = buildScheduleFromDraft(draft, nowMs);
  if (!built.ok) return null;
  const s = built.schedule;
  if (s.kind === "once") return s.runAtMs > nowMs ? s.runAtMs : null;
  if (s.kind === "interval") return nowMs + s.everyMs;
  if (s.timezone) {
    return previewFixedTimeInTimezone(
      s.hour,
      s.minute,
      s.weekdays,
      s.timezone,
      nowMs,
    );
  }
  const base = new Date(nowMs);
  for (let offset = 0; offset < 8; offset += 1) {
    const candidate = new Date(
      base.getFullYear(),
      base.getMonth(),
      base.getDate() + offset,
      s.hour,
      s.minute,
      0,
      0,
    );
    const jsDay = candidate.getDay();
    const isoDay = jsDay === 0 ? 7 : jsDay;
    if (s.weekdays.includes(isoDay) && candidate.getTime() > nowMs) {
      return candidate.getTime();
    }
  }
  return null;
}

// Formats optional token usage and elapsed duration for a run history table cell.
export function formatRunMetrics(run: ScheduledTaskRun, t: TFunction): string {
  const parts: string[] = [];
  if (run.durationMs !== null) {
    const secs = Math.max(0, Math.round(run.durationMs / 1000));
    parts.push(
      secs >= 60
        ? t("schedules.minutesFormat", { count: Math.round(secs / 60) })
        : t("schedules.secondsFormat", { count: secs }),
    );
  }
  if (run.totalTokens !== null) {
    parts.push(
      t("schedules.tokensFormat", {
        count: run.totalTokens.toLocaleString(),
      }),
    );
  }
  return parts.length > 0 ? parts.join(" · ") : "—";
}
